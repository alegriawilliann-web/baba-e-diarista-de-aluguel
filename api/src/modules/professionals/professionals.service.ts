import { eq, and, gte, lte, ilike, or, isNull, sql, count, notInArray, inArray } from "drizzle-orm";
import { db } from "../../config/database";
import { professionalProfiles, portfolioPosts, teamMembers, follows } from "./professionals.model";
import { users, addresses } from "../users/users.model";
import { userRoles } from "../users/users.model";
import { mensalidadeDiscounts, payments } from "../payments/payments.model";
import { NotFoundError, ForbiddenError, ValidationError, ConflictError } from "../../shared/errors";
import { parsePagination, buildPageMeta } from "../../shared/utils/pagination";
import { MENSALIDADE_GRACE_DAYS, CERTIDAO_VALIDADE_DIAS, PERIODO_GRATIS_MESES } from "../../config/constants";
import { addMonths } from "../../shared/utils/dates";
import type { Role } from "../../config/constants";
import type { CreateProfessionalInput, SearchProfessionalsQuery } from "./professionals.types";

const GRACE_MS = MENSALIDADE_GRACE_DAYS * 24 * 60 * 60 * 1000;
const CERTIDAO_VALIDADE_MS = CERTIDAO_VALIDADE_DIAS * 24 * 60 * 60 * 1000;

function certidaoValida(aprovadaEm: Date | null): boolean {
  return !!aprovadaEm && Date.now() - new Date(aprovadaEm).getTime() < CERTIDAO_VALIDADE_MS;
}

function validateDetails(input: CreateProfessionalInput) {
  const d = input.details as Record<string, unknown>;
  if (input.serviceType === "baba") {
    if (typeof d.experienciaBebe !== "boolean" || typeof d.localTrabalho !== "string") {
      throw new ValidationError("Campos de detalhes obrigatórios para babá ausentes (experienciaBebe, localTrabalho, ...)");
    }
  } else {
    if (typeof d.fazFaxina !== "boolean") {
      throw new ValidationError("Campos de detalhes obrigatórios para diarista ausentes (fazFaxina, ...)");
    }
  }
  if (!input.valorCombinar && !input.precoHoraCents) {
    throw new ValidationError("Informe precoHoraCents ou marque valorCombinar");
  }
}

// Só os campos seguros pra expor publicamente — nunca o CPF (é dado
// pessoal sensível, só o admin precisa dele pra conferir a certidão).
async function fetchApprovedEquipe(professionalIds: string[]) {
  if (professionalIds.length === 0) return new Map<string, { id: string; nome: string; certidaoNegativaUrl: string | null }[]>();
  const rows = await db
    .select({
      id: teamMembers.id, professionalId: teamMembers.professionalId, nome: teamMembers.nome,
      certidaoNegativaFoto: teamMembers.certidaoNegativaFoto, reviewedAt: teamMembers.reviewedAt,
    })
    .from(teamMembers)
    .where(and(inArray(teamMembers.professionalId, professionalIds), eq(teamMembers.status, "approved")));

  const map = new Map<string, { id: string; nome: string; certidaoNegativaUrl: string | null }[]>();
  for (const r of rows) {
    const lista = map.get(r.professionalId) ?? [];
    lista.push({ id: r.id, nome: r.nome, certidaoNegativaUrl: certidaoValida(r.reviewedAt) ? r.certidaoNegativaFoto : null });
    map.set(r.professionalId, lista);
  }
  return map;
}

function shapeProfile(
  row: {
    profile: typeof professionalProfiles.$inferSelect;
    user: { name: string; email: string; photoUrl: string | null } | null;
    address: { neighborhood: string | null; city: string | null } | null;
  },
  equipe: { id: string; nome: string; certidaoNegativaUrl: string | null }[] = [],
  seguindo = false,
  periodoGratis = false
) {
  const { profile, user, address } = row;
  return {
    id: profile.id,
    name: user?.name ?? "",
    fotoUrl: user?.photoUrl ?? null,
    idade: profile.idade,
    bairro: address?.neighborhood ?? null,
    cidade: address?.city ?? null,
    precoHora: profile.precoHoraCents ? profile.precoHoraCents / 100 : null,
    valorCombinar: profile.valorCombinar,
    rating: Number(profile.rating),
    ratingCount: profile.ratingCount,
    verificada: profile.verificada,
    certidaoNegativaUrl: certidaoValida(profile.certidaoNegativaAprovadaEm) ? profile.certidaoNegativaFoto : null,
    equipe,
    bio: profile.bio,
    disponibilidadeNoite: profile.disponibilidadeNoite,
    disponibilidadeFimDeSemana: profile.disponibilidadeFds,
    transporte: profile.transporte,
    tags: profile.tags,
    breakdown: profile.ratingBreakdown as Record<string, number>,
    agenda: profile.agenda as Record<string, string>,
    formaPagamento: profile.formaPagamento,
    statusPagamento: profile.statusPagamento,
    subscriptionExpiresAt: profile.subscriptionExpiresAt,
    // null = mensalidade em dia; número = dias restantes até o bloqueio
    // automático (0 é o último dia de tolerância).
    diasParaBloquear: diasParaBloquear(profile.statusPagamento, profile.subscriptionExpiresAt),
    seguidores: profile.seguidoresCount,
    seguindo,
    serviceType: profile.serviceType,
    details: profile.details,
    // true = está liberado pelo período grátis de lançamento (nunca pagou);
    // o app mostra "Grátis até <subscriptionExpiresAt>" em vez de mensalidade.
    periodoGratis,
  };
}

const DIA_MS = 24 * 60 * 60 * 1000;

async function jaPagouMensalidade(profileId: string): Promise<boolean> {
  const pago = await db.query.payments.findFirst({
    where: and(eq(payments.purpose, "mensalidade"), eq(payments.referenceId, profileId), inArray(payments.status, ["aprovado", "reembolsado"])),
  });
  return !!pago;
}

// O desconto de 50% vale pro 1º mês PAGO — então precisa durar até depois do
// período grátis (+60 dias de folga pra pessoa decidir).
function validadeDescontoBoasVindas(fimGratis: Date | null): Date {
  return new Date((fimGratis ? fimGratis.getTime() : Date.now()) + (fimGratis ? 60 : 30) * DIA_MS);
}

/** Quem se cadastrou antes da campanha e nunca pagou (perfil travado em
 * "processando"/"pendente") ganha o período grátis na próxima vez que abrir
 * o app — assim não precisa de nenhuma ação manual no banco. */
async function liberarPeriodoGratisSeElegivel(profile: typeof professionalProfiles.$inferSelect) {
  if (PERIODO_GRATIS_MESES <= 0) return profile;
  if (profile.statusPagamento !== "processando" && profile.statusPagamento !== "pendente") return profile;
  if (await jaPagouMensalidade(profile.id)) return profile;

  const fim = addMonths(new Date(), PERIODO_GRATIS_MESES);
  const [atualizado] = await db
    .update(professionalProfiles)
    .set({ statusPagamento: "liberado", subscriptionExpiresAt: fim, updatedAt: new Date() })
    .where(eq(professionalProfiles.id, profile.id))
    .returning();

  const descontoAberto = await db.query.mensalidadeDiscounts.findFirst({
    where: and(eq(mensalidadeDiscounts.professionalId, profile.id), isNull(mensalidadeDiscounts.usedAt)),
  });
  if (descontoAberto) {
    await db.update(mensalidadeDiscounts).set({ expiresAt: validadeDescontoBoasVindas(fim) }).where(eq(mensalidadeDiscounts.id, descontoAberto.id));
  } else {
    await db.insert(mensalidadeDiscounts).values({
      userId: profile.userId, professionalId: profile.id, percentOff: 50,
      motivo: "boas_vindas_primeira_mensalidade", expiresAt: validadeDescontoBoasVindas(fim),
    });
  }
  return atualizado!;
}

function diasParaBloquear(status: string, expiresAt: Date | null): number | null {
  if (status !== "liberado" || !expiresAt) return null;
  const diffMs = Date.now() - new Date(expiresAt).getTime();
  if (diffMs <= 0) return null;
  const diasVencidos = Math.floor(diffMs / (24 * 60 * 60 * 1000));
  return Math.max(0, MENSALIDADE_GRACE_DAYS - diasVencidos);
}

/** Lazy check-on-read: já que não existe um job em segundo plano rodando
 * periodicamente, o vencimento de verdade (statusPagamento -> "vencida")
 * acontece na primeira vez que o próprio profissional abre o perfil depois
 * do prazo de tolerância esgotado. A busca (searchProfessionals) também
 * filtra pela data diretamente, então ninguém aparece pra outras pessoas
 * mesmo antes dessa atualização "preguiçosa" rodar. */
async function applyExpiryIfNeeded(profile: typeof professionalProfiles.$inferSelect) {
  if (profile.statusPagamento !== "liberado" || !profile.subscriptionExpiresAt) return profile;
  const overdueMs = Date.now() - new Date(profile.subscriptionExpiresAt).getTime();
  if (overdueMs <= GRACE_MS) return profile;

  const [updated] = await db
    .update(professionalProfiles)
    .set({ statusPagamento: "vencida", updatedAt: new Date() })
    .where(eq(professionalProfiles.id, profile.id))
    .returning();
  return updated!;
}

async function fetchProfileRow(where: ReturnType<typeof eq>) {
  const rows = await db
    .select({ profile: professionalProfiles, user: { name: users.name, email: users.email, photoUrl: users.photoUrl }, address: { neighborhood: addresses.neighborhood, city: addresses.city } })
    .from(professionalProfiles)
    .leftJoin(users, eq(professionalProfiles.userId, users.id))
    .leftJoin(addresses, eq(professionalProfiles.addressId, addresses.id))
    .where(where)
    .limit(1);
  return rows[0];
}

export async function createProfessionalProfile(userId: string, input: CreateProfessionalInput) {
  validateDetails(input);

  const existing = await db.query.professionalProfiles.findFirst({
    where: and(eq(professionalProfiles.userId, userId), eq(professionalProfiles.serviceType, input.serviceType)),
  });
  if (existing) throw new ConflictError(`Você já tem um perfil de ${input.serviceType} cadastrado`);

  const role: Role = input.serviceType === "baba" ? "profissional_baba" : "profissional_diarista";
  // Período grátis de lançamento: já nasce liberado, sem cobrança, até a data.
  const fimGratis = PERIODO_GRATIS_MESES > 0 ? addMonths(new Date(), PERIODO_GRATIS_MESES) : null;
  const statusPagamento = fimGratis ? "liberado" : input.formaPagamento === "boleto" ? "pendente" : "processando";

  const profileId = await db.transaction(async (tx) => {
    const [address] = await tx
      .insert(addresses)
      .values({
        userId,
        countryCode: input.endereco.countryCode ?? "BR",
        postalCode: input.endereco.postalCode,
        street: input.endereco.street,
        number: input.endereco.number,
        complement: input.endereco.complement,
        neighborhood: input.endereco.neighborhood,
        city: input.endereco.city,
        region: input.endereco.region,
      })
      .returning();

    const [profile] = await tx
      .insert(professionalProfiles)
      .values({
        userId,
        serviceType: input.serviceType,
        addressId: address!.id,
        idade: input.idade,
        bio: input.bio,
        precoHoraCents: input.valorCombinar ? null : input.precoHoraCents,
        valorCombinar: input.valorCombinar,
        disponibilidadeNoite: input.disponibilidadeNoite ?? false,
        disponibilidadeFds: input.disponibilidadeFds ?? false,
        transporte: input.transporte,
        formaPagamento: input.formaPagamento,
        statusPagamento,
        subscriptionExpiresAt: fimGratis,
        details: input.details,
      })
      .returning();

    const existingRole = await tx.query.userRoles.findFirst({ where: and(eq(userRoles.userId, userId), eq(userRoles.role, role)) });
    if (!existingRole) await tx.insert(userRoles).values({ userId, role });

    return profile!.id;
  });

  // Boas-vindas: 50% de desconto na primeira mensalidade desse cadastro —
  // vale só pra esse perfil específico (ver professionalId em
  // mensalidade_discounts), então alguém que se cadastra como baba E
  // diarista ganha o desconto nas duas. Validade de 30 dias pra não ficar
  // pendurado pra sempre.
  await db.insert(mensalidadeDiscounts).values({
    userId,
    professionalId: profileId,
    percentOff: 50,
    motivo: "boas_vindas_primeira_mensalidade",
    expiresAt: validadeDescontoBoasVindas(fimGratis),
  });

  const row = await fetchProfileRow(eq(professionalProfiles.id, profileId));
  return shapeProfile(row!, [], false, !!fimGratis);
}

export async function searchProfessionals(query: SearchProfessionalsQuery, callerUserId?: string) {
  const { page, limit, offset } = parsePagination(query);
  const graceCutoff = new Date(Date.now() - GRACE_MS);
  const conditions = [
    eq(professionalProfiles.serviceType, query.serviceType),
    eq(professionalProfiles.statusPagamento, "liberado"),
    // Some da busca assim que o prazo de tolerância acaba, mesmo que a
    // atualização "preguiçosa" do status (ver applyExpiryIfNeeded) ainda não
    // tenha rodado pra esse profissional específico.
    or(isNull(professionalProfiles.subscriptionExpiresAt), gte(professionalProfiles.subscriptionExpiresAt, graceCutoff))!,
  ];

  if (callerUserId) {
    // Import tardio pra não criar uma dependência estática entre os dois
    // módulos além do necessário — só usado quando há um usuário logado.
    const { blockedProfessionalIds } = await import("../trust-safety/trust-safety.service");
    const blocked = await blockedProfessionalIds(callerUserId);
    if (blocked.length > 0) conditions.push(notInArray(professionalProfiles.id, blocked));
  }

  if (query.bairro) conditions.push(ilike(addresses.neighborhood, `%${query.bairro}%`));
  if (query.cidade) conditions.push(ilike(addresses.city, `%${query.cidade}%`));
  if (query.minRating) conditions.push(gte(professionalProfiles.rating, String(query.minRating)));
  if (query.priceMin) conditions.push(gte(professionalProfiles.precoHoraCents, Number(query.priceMin) * 100));
  if (query.priceMax) conditions.push(lte(professionalProfiles.precoHoraCents, Number(query.priceMax) * 100));
  if (query.q) {
    conditions.push(or(ilike(users.name, `%${query.q}%`), ilike(professionalProfiles.bio, `%${query.q}%`))!);
  }

  const where = and(...conditions);

  const [rows, [{ total }]] = await Promise.all([
    db
      .select({ profile: professionalProfiles, user: { name: users.name, email: users.email, photoUrl: users.photoUrl }, address: { neighborhood: addresses.neighborhood, city: addresses.city } })
      .from(professionalProfiles)
      .leftJoin(users, eq(professionalProfiles.userId, users.id))
      .leftJoin(addresses, eq(professionalProfiles.addressId, addresses.id))
      .where(where)
      .orderBy(sql`${professionalProfiles.rating} desc`)
      .limit(limit)
      .offset(offset),
    db.select({ total: count() }).from(professionalProfiles).leftJoin(addresses, eq(professionalProfiles.addressId, addresses.id)).leftJoin(users, eq(professionalProfiles.userId, users.id)).where(where),
  ]);

  const equipeMap = await fetchApprovedEquipe(rows.map((r) => r.profile.id));

  let seguindoIds = new Set<string>();
  if (callerUserId && rows.length > 0) {
    const minhasSeguidas = await db.query.follows.findMany({
      where: and(eq(follows.followerUserId, callerUserId), inArray(follows.followeeProfessionalId, rows.map((r) => r.profile.id))),
    });
    seguindoIds = new Set(minhasSeguidas.map((f) => f.followeeProfessionalId));
  }

  return {
    data: rows.map((r) => shapeProfile(r, equipeMap.get(r.profile.id) ?? [], seguindoIds.has(r.profile.id))),
    meta: buildPageMeta(total, page, limit),
  };
}

export async function getProfessionalById(id: string, callerUserId?: string) {
  const row = await fetchProfileRow(eq(professionalProfiles.id, id));
  if (!row) throw new NotFoundError("Profissional não encontrado");
  const equipeMap = await fetchApprovedEquipe([row.profile.id]);
  let seguindo = false;
  if (callerUserId) {
    const existente = await db.query.follows.findFirst({
      where: and(eq(follows.followerUserId, callerUserId), eq(follows.followeeProfessionalId, id)),
    });
    seguindo = !!existente;
  }
  return shapeProfile(row, equipeMap.get(row.profile.id) ?? [], seguindo);
}

// Composto por (followerUserId, followeeProfessionalId) — inserir/apagar de
// novo não quebra nada (onConflictDoNothing / delete sem match), por isso só
// ajusta o contador denormalizado quando a linha realmente muda.
export async function followProfessional(userId: string, professionalId: string) {
  const profile = await db.query.professionalProfiles.findFirst({ where: eq(professionalProfiles.id, professionalId) });
  if (!profile) throw new NotFoundError("Profissional não encontrado");
  if (profile.userId === userId) throw new ValidationError("Você não pode seguir seu próprio perfil");

  const inserted = await db.insert(follows).values({ followerUserId: userId, followeeProfessionalId: professionalId }).onConflictDoNothing().returning();
  if (inserted.length > 0) {
    await db
      .update(professionalProfiles)
      .set({ seguidoresCount: sql`${professionalProfiles.seguidoresCount} + 1` })
      .where(eq(professionalProfiles.id, professionalId));
  }
  return { seguindo: true };
}

export async function unfollowProfessional(userId: string, professionalId: string) {
  const deleted = await db
    .delete(follows)
    .where(and(eq(follows.followerUserId, userId), eq(follows.followeeProfessionalId, professionalId)))
    .returning();
  if (deleted.length > 0) {
    await db
      .update(professionalProfiles)
      .set({ seguidoresCount: sql`greatest(${professionalProfiles.seguidoresCount} - 1, 0)` })
      .where(eq(professionalProfiles.id, professionalId));
  }
  return { seguindo: false };
}

export async function getMyProfile(userId: string, serviceType: "baba" | "diarista") {
  const row = await fetchProfileRow(and(eq(professionalProfiles.userId, userId), eq(professionalProfiles.serviceType, serviceType))!);
  if (!row) throw new NotFoundError("Você ainda não tem um perfil profissional desse tipo");
  const profile = await applyExpiryIfNeeded(await liberarPeriodoGratisSeElegivel(row.profile));
  const equipeMap = await fetchApprovedEquipe([profile.id]);
  const periodoGratis = profile.statusPagamento === "liberado" && !(await jaPagouMensalidade(profile.id));
  return shapeProfile({ ...row, profile }, equipeMap.get(profile.id) ?? [], false, periodoGratis);
}

async function loadOwnProfileByServiceType(userId: string, serviceType: "baba" | "diarista") {
  const profile = await db.query.professionalProfiles.findFirst({
    where: and(eq(professionalProfiles.userId, userId), eq(professionalProfiles.serviceType, serviceType)),
  });
  if (!profile) throw new NotFoundError("Você ainda não tem um perfil profissional desse tipo");
  return profile;
}

export async function updateMyProfile(userId: string, serviceType: "baba" | "diarista", input: Record<string, unknown>) {
  const profile = await loadOwnProfileByServiceType(userId, serviceType);
  const { bairro, cidade, details, ...resto } = input as { bairro?: string; cidade?: string; details?: Record<string, unknown> };

  // `bairro`/`cidade` vivem em `addresses`, não em `professional_profiles` —
  // sem isso, editar o bairro pelo app nunca persistia (só mudava na tela).
  if (bairro !== undefined || cidade !== undefined) {
    const patch = { ...(bairro !== undefined ? { neighborhood: bairro } : {}), ...(cidade !== undefined ? { city: cidade } : {}) };
    if (profile.addressId) {
      await db.update(addresses).set(patch).where(eq(addresses.id, profile.addressId));
    } else {
      const [address] = await db.insert(addresses).values({ userId, postalCode: "", street: "", city: cidade || "", neighborhood: bairro }).returning();
      await db.update(professionalProfiles).set({ addressId: address!.id }).where(eq(professionalProfiles.id, profile.id));
    }
  }

  await db
    .update(professionalProfiles)
    .set({
      ...resto,
      // Mescla em vez de substituir — `details` guarda campos que divergem
      // entre baba/diarista (ver professionals.types.ts) e a edição manda só
      // o que mudou, nunca o objeto inteiro.
      ...(details ? { details: { ...(profile.details as Record<string, unknown>), ...details } } : {}),
      updatedAt: new Date(),
    } as never)
    .where(eq(professionalProfiles.id, profile.id));

  const row = await fetchProfileRow(eq(professionalProfiles.id, profile.id));
  const equipeMap = await fetchApprovedEquipe([profile.id]);
  return shapeProfile(row!, equipeMap.get(profile.id) ?? []);
}

export async function listMyPortfolio(userId: string) {
  const profile = await loadOwnProfileByServiceType(userId, "diarista");
  return db.query.portfolioPosts.findMany({
    where: eq(portfolioPosts.professionalId, profile.id),
    orderBy: (p, { asc }) => [asc(p.ordem), asc(p.createdAt)],
  });
}

export async function addPortfolioPost(userId: string, input: { cor?: string; legenda?: string; url?: string; marcado?: string }) {
  const profile = await loadOwnProfileByServiceType(userId, "diarista");
  const [{ total }] = await db.select({ total: count() }).from(portfolioPosts).where(eq(portfolioPosts.professionalId, profile.id));
  const [row] = await db.insert(portfolioPosts).values({ professionalId: profile.id, ordem: total, ...input }).returning();
  return row;
}

export async function deletePortfolioPost(userId: string, postId: string) {
  const profile = await loadOwnProfileByServiceType(userId, "diarista");
  const post = await db.query.portfolioPosts.findFirst({ where: eq(portfolioPosts.id, postId) });
  if (!post || post.professionalId !== profile.id) throw new NotFoundError("Post não encontrado");

  await db.delete(portfolioPosts).where(eq(portfolioPosts.id, postId));
  return { ok: true };
}

// Reordenar manda a lista inteira de ids na ordem desejada (mais simples que
// mover um de cada vez) -- a posição de cada id na lista vira o novo "ordem".
export async function reorderPortfolio(userId: string, orderedIds: string[]) {
  const profile = await loadOwnProfileByServiceType(userId, "diarista");
  const posts = await db.query.portfolioPosts.findMany({ where: eq(portfolioPosts.professionalId, profile.id) });
  const idsValidos = new Set(posts.map((p) => p.id));
  if (orderedIds.some((id) => !idsValidos.has(id))) throw new ForbiddenError();

  await Promise.all(orderedIds.map((id, index) => db.update(portfolioPosts).set({ ordem: index }).where(eq(portfolioPosts.id, id))));
  return { ok: true };
}


/** Roda periodicamente (ver server.ts): avisa 7 dias antes do fim do período
 * grátis que a mensalidade vai começar. Um aviso só por perfil — usa a
 * própria tabela de notificações pra saber se já mandou. */
export async function avisarFimPeriodoGratis() {
  const agora = new Date();
  const emSeteDias = new Date(agora.getTime() + 7 * DIA_MS);
  const perfis = await db.query.professionalProfiles.findMany({
    where: and(
      eq(professionalProfiles.statusPagamento, "liberado"),
      gte(professionalProfiles.subscriptionExpiresAt, agora),
      lte(professionalProfiles.subscriptionExpiresAt, emSeteDias)
    ),
  });

  const { notifications } = await import("../notifications/notifications.model");
  const { notify } = await import("../notifications/notifications.service");
  let enviados = 0;
  for (const perfil of perfis) {
    if (await jaPagouMensalidade(perfil.id)) continue;
    const tipo = `fim_gratis_${perfil.serviceType}`;
    const jaAvisou = await db.query.notifications.findFirst({ where: and(eq(notifications.userId, perfil.userId), eq(notifications.tipo, tipo)) });
    if (jaAvisou) continue;
    const data = new Date(perfil.subscriptionExpiresAt!).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
    const atividade = perfil.serviceType === "diarista" ? "diarista" : "babá";
    await notify({
      userId: perfil.userId,
      tipo,
      texto: `Seu período grátis como ${atividade} termina em ${data}. Depois, a mensalidade é R$ 29,90/mês — e o 1º mês pago sai com 50% de desconto. Assine pelo app para continuar aparecendo nas buscas.`,
    });
    enviados++;
  }
  return { enviados };
}
