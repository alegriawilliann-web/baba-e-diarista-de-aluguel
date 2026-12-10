import { t } from "elysia";

export const updateMeBody = t.Object({
  name: t.Optional(t.String({ minLength: 2, maxLength: 150 })),
  phone: t.Optional(t.String()),
  photoUrl: t.Optional(t.String()),
});

export const broadcastNoticeBody = t.Object({
  texto: t.String({ minLength: 5, maxLength: 300 }),
});

export const grantClientRoleBody = t.Object({
  serviceType: t.Union([t.Literal("baba"), t.Literal("diarista")]),
  bairro: t.String({ minLength: 2, maxLength: 100 }),
  cidade: t.String({ minLength: 2, maxLength: 100 }),
  uf: t.Optional(t.String({ maxLength: 2 })),
  quantidadeFilhos: t.Optional(t.Integer({ minimum: 0, maximum: 20 })),
});

export const updateClientProfileBody = t.Object({
  bairro: t.Optional(t.String({ minLength: 2, maxLength: 100 })),
  cidade: t.Optional(t.String({ maxLength: 100 })),
  uf: t.Optional(t.String({ maxLength: 2 })),
  quantidadeFilhos: t.Optional(t.Integer({ minimum: 0, maximum: 20 })),
});

export const trustedContactBody = t.Object({
  nome: t.String({ minLength: 2, maxLength: 150 }),
  telefone: t.String({ minLength: 8, maxLength: 20 }),
  relacao: t.String({ minLength: 2, maxLength: 60 }),
});

export const trustedContactUpdateBody = t.Object({
  nome: t.Optional(t.String({ minLength: 2, maxLength: 150 })),
  telefone: t.Optional(t.String({ minLength: 8, maxLength: 20 })),
  relacao: t.Optional(t.String({ minLength: 2, maxLength: 60 })),
});

export const roleUpdateBody = t.Object({
  roles: t.Array(t.String()),
});

export const shareProfileBody = t.Object({
  targetUserId: t.String({ format: "uuid" }),
  nome: t.String({ minLength: 1, maxLength: 150 }),
  professionalId: t.Optional(t.String({ format: "uuid" })),
});
