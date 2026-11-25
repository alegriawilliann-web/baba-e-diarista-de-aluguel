import { eq, and, isNull, or, gt, lt, ne } from "drizzle-orm";
import { db } from "../../config/database";
import { payments, paymentEvents, mensalidadeDiscounts } from "./payments.model";
import { professionalProfiles } from "../professionals/professionals.model";
import { users } from "../users/users.model";
import { mercadoPagoProvider } from "./providers/mercadopago";
import { COUNTRY_DEFAULTS, DEFAULT_COUNTRY_CODE, MENSALIDADE_CENTS } from "../../config/constants";
import { addDays, addMonths } from "../../shared/utils/dates";
import { env } from "../../config/env";
import { notify } from "../notifications/notifications.service";
import { NotFoundError, ForbiddenError, ValidationError } from "../../shared/errors";
import type { PaymentProviderAdapter, StatusResult } from "./payments.types";
import type { PaymentMethod, PaymentStatus } from "../../config/constants";

function getProviderForCountry(countryCode: string = DEFAULT_COUNTRY_CODE): PaymentProviderAdapter {
  const config = COUNTRY_DEFAULTS[countryCode] ?? COUNTRY_DEFAULTS[DEFAULT_COUNTRY_CODE]!;
  // Only Mercado Pago exists today; a new country with a different gateway
  // just adds a branch here returning its own adapter — nothing else changes.
  if (config.paymentProviders[0] === "mercadopago") return mercadoPagoProvider;
  throw new Error(`Nenhum gateway de pagamento configurado para o país ${countryCode}`);
}

function mapProviderStatus(status: string): PaymentStatus {
  switch (status) {
    case "approved":
      return "aprovado";
    case "rejected":
      return "rejeitado";
    case "cancelled":
      return "cancelado";
    case "refunded":
    case "charged_back":
      return "reembolsado";
    case "pending":
    case "in_process":
    case "in_mediation":
    case "authorized":
    default:
      return "processando";
  }
}

async function applyApprovedSideEffects(payment: typeof payments.$inferSelect) {
  if (payment.purpose === "mensalidade" && payment.referenceId) {
    // Vencimento no mesmo dia do mês seguinte — não "30 dias" corridos, que
    // derivam pra frente mês a mês. Quem renova antes de vencer não perde os
    // dias que ainda tinha: o mês novo conta a partir do vencimento atual.
    const perfil = await db.query.professionalProfiles.findFirst({ where: eq(professionalProfiles.id, payment.referenceId) });
    const agora = new Date();
    const vencimentoAtual = perfil?.subscriptionExpiresAt ? new Date(perfil.subscriptionExpiresAt) : null;
    const base = perfil?.statusPagamento === "liberado" && vencimentoAtual && vencimentoAtual > agora ? vencimentoAtual : agora;
    await db
      .update(professionalProfiles)
      .set({ statusPagamento: "liberado", subscriptionExpiresAt: addMonths(base, 1) })
      .where(eq(professionalProfiles.id, payment.referenceId));
  }

  if (payment.purpose === "boost" && payment.referenceId) {
    // Import tardio pra evitar qualquer risco de ciclo de import entre os
    // dois módulos — boosts.model já depende de payments.model.
    const { boostPurchases } = await import("../boosts/boosts.model");
    const purchase = await db.query.boostPurchases.findFirst({ where: eq(boostPurchases.id, payment.referenceId) });
    if (purchase) {
      const startedAt = new Date();
      await db
        .update(boostPurchases)
        .set({ status: "ativo", startedAt, expiresAt: addDays(startedAt, purchase.duracaoDias) })
        .where(eq(boostPurchases.id, purchase.id));
    }
  }
}

// Acha o melhor desconto ainda não usado e não vencido pra essa pessoa —
// um desconto com professionalId preenchido só vale pra ESSE perfil (ex:
// boas-vindas da primeira mensalidade de um cadastro específico); com
// professionalId null, vale pra qualquer perfil dela (campanha manual).
async function buscarDescontoAtivo(userId: string, professionalId: string) {
  return db.query.mensalidadeDiscounts.findFirst({
    where: and(
      eq(mensalidadeDiscounts.userId, userId),
      isNull(mensalidadeDiscounts.usedAt),
      or(isNull(mensalidadeDiscounts.expiresAt), gt(mensalidadeDiscounts.expiresAt, new Date())),
      or(isNull(mensalidadeDiscounts.professionalId), eq(mensalidadeDiscounts.professionalId, professionalId))
    ),
    orderBy: (d, { desc }) => [desc(d.percentOff)],
  });
}

// Marca o desconto como consumido assim que um pagamento é gerado com ele
// (mesmo que esse Pix específico nunca seja pago), pra não dar pra gerar
// vários Pix com desconto repetidamente.
async function consumirDescontoMensalidade(userId: string, professionalId: string): Promise<{ valor: number; descontoId: string | null }> {
  const desconto = await buscarDescontoAtivo(userId, professionalId);
  if (!desconto) return { valor: MENSALIDADE_CENTS, descontoId: null };

  await db.update(mensalidadeDiscounts).set({ usedAt: new Date() }).where(eq(mensalidadeDiscounts.id, desconto.id));
  return { valor: Math.round((MENSALIDADE_CENTS * (100 - desconto.percentOff)) / 100), descontoId: desconto.id };
}

// Cartão recusado ou erro do Mercado Pago na hora de gerar: o pagamento
// nunca existiu de verdade, então devolve o desconto pra pessoa tentar de novo
// com o mesmo valor (senão ela perdia os 50% da primeira mensalidade).
async function devolverDesconto(descontoId: string | null) {
  if (!descontoId) return;
  await db.update(mensalidadeDiscounts).set({ usedAt: null }).where(eq(mensalidadeDiscounts.id, descontoId));
}

// Só pra mostrar o valor real na tela antes de gerar o pagamento — nunca
// consome o desconto (abrir a tela de pagamento não pode "gastar" o cupom).
export async function previewMensalidadePrice(userId: string, serviceType: "baba" | "diarista") {
  const profile = await resolveOwnProfessional(userId, serviceType);
  const desconto = await buscarDescontoAtivo(userId, profile.id);
  const amountCents = desconto ? Math.round((MENSALIDADE_CENTS * (100 - desconto.percentOff)) / 100) : MENSALIDADE_CENTS;
  return { amountCents, originalAmountCents: MENSALIDADE_CENTS, percentOff: desconto?.percentOff ?? 0 };
}

// Resolve o professional_profiles do PRÓPRIO usuário logado a partir do
// serviceType informado — nunca aceita um professionalId vindo do cliente,
// pra ninguém conseguir pagar a mensalidade de outra pessoa.
async function resolveOwnProfessional(userId: string, serviceType: "baba" | "diarista") {
  const profile = await db.query.professionalProfiles.findFirst({
    where: (p, { eq: eqOp, and: andOp }) => andOp(eqOp(p.userId, userId), eqOp(p.serviceType, serviceType)),
  });
  if (!profile) throw new NotFoundError("Você ainda não tem um perfil profissional desse tipo");
  return profile;
}

export async function createMensalidadePix(userId: string, serviceType: "baba" | "diarista") {
  const profile = await resolveOwnProfessional(userId, serviceType);
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  const email = user!.email;
  const nome = user!.name;
  const { valor, descontoId } = await consumirDescontoMensalidade(userId, profile.id);
  const descricao = valor < MENSALIDADE_CENTS ? "Mensalidade da plataforma (com desconto)" : "Mensalidade da plataforma";

  const [payment] = await db
    .insert(payments)
    .values({
      userId,
      purpose: "mensalidade",
      referenceId: profile.id,
      method: "pix",
      amountCents: valor,
      description: descricao,
      payerEmail: email,
      payerName: nome,
    })
    .returning();

  const provider = getProviderForCountry();
  let result;
  try {
    result = await provider.createPixPayment({
      valorCentavos: valor,
      descricao,
      email,
      nome,
      referenciaExterna: payment!.id,
    });
  } catch (erro) {
    await devolverDesconto(descontoId);
    await db.update(payments).set({ status: "rejeitado", updatedAt: new Date() }).where(eq(payments.id, payment!.id));
    throw erro;
  }

  await db
    .update(payments)
    .set({ providerPaymentId: result.providerPaymentId, status: mapProviderStatus(result.status), updatedAt: new Date() })
    .where(eq(payments.id, payment!.id));

  return { id: payment!.id, status: mapProviderStatus(result.status), qrCodeBase64: result.qrCodeBase64, qrCodeCopiaECola: result.qrCodeCopiaECola, expiraEm: result.expiraEm, amountCents: valor, originalAmountCents: MENSALIDADE_CENTS };
}

export async function createMensalidadeCard(
  userId: string,
  serviceType: "baba" | "diarista",
  input: { token: string; parcelas?: number; issuerId?: string; paymentMethodId: string }
) {
  const profile = await resolveOwnProfessional(userId, serviceType);
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  const email = user!.email;
  const { valor, descontoId } = await consumirDescontoMensalidade(userId, profile.id);
  const descricao = valor < MENSALIDADE_CENTS ? "Mensalidade da plataforma (com desconto)" : "Mensalidade da plataforma";

  const [payment] = await db
    .insert(payments)
    .values({
      userId,
      purpose: "mensalidade",
      referenceId: profile.id,
      method: "credito",
      amountCents: valor,
      description: descricao,
      payerEmail: email,
    })
    .returning();

  const provider = getProviderForCountry();
  let result;
  try {
    result = await provider.createCardPayment({
      valorCentavos: valor,
      descricao,
      email,
      token: input.token,
      parcelas: input.parcelas,
      issuerId: input.issuerId,
      paymentMethodId: input.paymentMethodId,
      referenciaExterna: payment!.id,
    });
  } catch (erro) {
    await devolverDesconto(descontoId);
    await db.update(payments).set({ status: "rejeitado", updatedAt: new Date() }).where(eq(payments.id, payment!.id));
    throw erro;
  }

  const status = mapProviderStatus(result.status);
  if (status === "rejeitado" || status === "cancelado") await devolverDesconto(descontoId);
  const [updated] = await db
    .update(payments)
    .set({ providerPaymentId: result.providerPaymentId, status, updatedAt: new Date() })
    .where(eq(payments.id, payment!.id))
    .returning();

  if (status === "aprovado") await applyApprovedSideEffects(updated!);

  return { id: payment!.id, status, statusDetail: result.statusDetail, amountCents: valor, originalAmountCents: MENSALIDADE_CENTS };
}

export async function getPaymentStatus(userId: string, paymentId: string) {
  const payment = await db.query.payments.findFirst({ where: eq(payments.id, paymentId) });
  if (!payment) throw new NotFoundError("Pagamento não encontrado");
  if (payment.userId !== userId) throw new ForbiddenError();

  if (payment.status === "pendente" || payment.status === "processando") {
    if (payment.providerPaymentId) {
      const provider = getProviderForCountry();
      const fresh = await provider.getPayment(payment.providerPaymentId);
      const status = mapProviderStatus(fresh.status);
      if (status !== payment.status) {
        await atualizarStatusPagamento(payment.id, status);
        return { id: payment.id, status, method: payment.method, amountCents: payment.amountCents };
      }
    }
  }

  return { id: payment.id, status: payment.status, method: payment.method, amountCents: payment.amountCents };
}

export async function handleMercadoPagoWebhook(query: Record<string, string>, body: Record<string, unknown>) {
  const type = query.type ?? (body?.type as string | undefined);
  const providerPaymentId = query["data.id"] ?? ((body?.data as Record<string, unknown>)?.id as string | undefined);
  if (type !== "payment" || !providerPaymentId) return;

  const provider = getProviderForCountry();
  const fresh: StatusResult = await provider.getPayment(providerPaymentId);
  const status = mapProviderStatus(fresh.status);

  const payment = await db.query.payments.findFirst({ where: eq(payments.providerPaymentId, String(providerPaymentId)) });
  if (!payment) return;

  await db.insert(paymentEvents).values({ paymentId: payment.id, eventType: type, payload: { ...body, resolvedStatus: fresh.status } });

  // O Mercado Pago pode reenviar o mesmo evento (ou alguém pode chamar esse
  // webhook público de novo manualmente com um payment.id já aprovado) —
  // sem essa checagem, cada chamada repetida empurraria o vencimento da
  // mensalidade/impulsionamento mais pra frente, de graça. Só aplica os
  // efeitos na transição real de status, nunca em re-confirmações.
  await atualizarStatusPagamento(payment.id, status);
}

// A virada pra "aprovado" é feita num UPDATE condicional (só se ainda não
// estava aprovado), então mesmo se o webhook e a consulta de status do app
// chegarem ao mesmo tempo, só um deles aplica os efeitos (um mês só).
async function atualizarStatusPagamento(paymentId: string, status: PaymentStatus) {
  if (status !== "aprovado") {
    await db.update(payments).set({ status, updatedAt: new Date() }).where(eq(payments.id, paymentId));
    return;
  }
  const [virou] = await db
    .update(payments)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(payments.id, paymentId), ne(payments.status, "aprovado")))
    .returning();
  if (virou) await applyApprovedSideEffects(virou);
}

export async function getPublicKey() {
  if (!env.MP_PUBLIC_KEY) throw new ValidationError("MP_PUBLIC_KEY não configurada no servidor");
  return env.MP_PUBLIC_KEY;
}

// Roda periodicamente (ver server.ts) — lembra quem gerou o Pix da
// mensalidade e ainda não pagou depois de 6h, já que o Pix do Mercado
// Pago expira. `reminderSentAt` garante um único lembrete por Pix gerado,
// mesmo com o job rodando a cada 30min.
export async function enviarLembretesPagamentoPendente() {
  const seisHorasAtras = new Date(Date.now() - 6 * 60 * 60 * 1000);
  const pendentes = await db.query.payments.findMany({
    where: and(
      eq(payments.purpose, "mensalidade"),
      eq(payments.method, "pix"),
      eq(payments.status, "processando"),
      isNull(payments.reminderSentAt),
      lt(payments.createdAt, seisHorasAtras)
    ),
  });

  for (const pagamento of pendentes) {
    const perfil = pagamento.referenceId ? await db.query.professionalProfiles.findFirst({ where: eq(professionalProfiles.id, pagamento.referenceId) }) : undefined;
    const valorFormatado = (pagamento.amountCents / 100).toFixed(2).replace(".", ",");
    const atividade = perfil?.serviceType === "diarista" ? "diarista" : "babá";

    await notify({
      userId: pagamento.userId,
      tipo: "lembrete_pagamento",
      texto: `O Pix da sua mensalidade de ${atividade} (R$ ${valorFormatado}) ainda não foi pago e pode expirar em breve. Finalize agora pra liberar seu perfil e começar a receber contratações!`,
    });

    await db.update(payments).set({ reminderSentAt: new Date() }).where(eq(payments.id, pagamento.id));
  }

  return { lembretesEnviados: pendentes.length };
}

// Usado pelo módulo boosts (checkpoint seguinte) para não duplicar a lógica
// de criação de pagamento — mesma tabela `payments`, purpose diferente.
export async function createGenericPixPayment(userId: string, opts: { purpose: "boost" | "booking"; referenceId: string; amountCents: number; description: string; email: string; nome?: string; method: PaymentMethod }) {
  const [payment] = await db
    .insert(payments)
    .values({
      userId,
      purpose: opts.purpose,
      referenceId: opts.referenceId,
      method: opts.method,
      amountCents: opts.amountCents,
      description: opts.description,
      payerEmail: opts.email,
      payerName: opts.nome,
    })
    .returning();

  const provider = getProviderForCountry();
  const result = await provider.createPixPayment({
    valorCentavos: opts.amountCents,
    descricao: opts.description,
    email: opts.email,
    nome: opts.nome,
    referenciaExterna: payment!.id,
  });

  await db
    .update(payments)
    .set({ providerPaymentId: result.providerPaymentId, status: mapProviderStatus(result.status), updatedAt: new Date() })
    .where(eq(payments.id, payment!.id));

  return { id: payment!.id, status: mapProviderStatus(result.status), qrCodeBase64: result.qrCodeBase64, qrCodeCopiaECola: result.qrCodeCopiaECola };
}
