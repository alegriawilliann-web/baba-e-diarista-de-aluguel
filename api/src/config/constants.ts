// Single source of truth for enums shared across modules, and the
// multi-country defaults hook: adding a new country/gateway later means
// adding one entry here, not touching schema or route code.

export const ROLES = [
  "admin",
  "cliente_baba",
  "profissional_baba",
  "cliente_diarista",
  "profissional_diarista",
] as const;
export type Role = (typeof ROLES)[number];

export const SERVICE_TYPES = ["baba", "diarista"] as const;
export type ServiceType = (typeof SERVICE_TYPES)[number];

export const PAYMENT_METHODS = ["pix", "credito", "debito", "boleto", "apple_iap"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const BOOKING_STATUSES = ["pendente", "agendado", "recusado", "concluido", "cancelado"] as const;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];

export const SUBSCRIPTION_STATUSES = ["pendente", "processando", "liberado", "vencida"] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

// Dias de tolerância após o vencimento antes do perfil ser bloqueado
// (statusPagamento vira "vencida", some da busca até pagar de novo).
export const MENSALIDADE_GRACE_DAYS = 5;

export const PAYMENT_PROVIDERS = ["mercadopago", "apple"] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

export const PAYMENT_PURPOSES = ["mensalidade", "boost", "booking"] as const;
export type PaymentPurpose = (typeof PAYMENT_PURPOSES)[number];

export const PAYMENT_STATUSES = ["pendente", "processando", "aprovado", "rejeitado", "cancelado", "reembolsado"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const BOOST_STATUSES = ["pendente", "ativo", "expirado"] as const;
export type BoostStatus = (typeof BOOST_STATUSES)[number];

export const REPORT_REASONS = [
  "comportamento_inadequado",
  "cobranca_indevida",
  "perfil_falso",
  "assedio",
  "outro",
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const REPORT_STATUSES = ["aberto", "revisado", "arquivado"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export const VERIFICATION_STATUSES = ["pending", "approved", "rejected"] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export const JOB_STATUSES = ["aberta", "fechada"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const JOB_APPLICATION_STATUSES = ["pendente", "aceita", "recusada"] as const;
export type JobApplicationStatus = (typeof JOB_APPLICATION_STATUSES)[number];

export const TRANSPORTE_OPTIONS = ["carro", "moto", "buscada"] as const;
export type Transporte = (typeof TRANSPORTE_OPTIONS)[number];

export const MENSALIDADE_CENTS = 2990;

// Campanha de lançamento: todo perfil profissional novo (e quem já tinha se
// cadastrado mas nunca pagou) ganha esse período liberado de graça. Depois,
// cai no fluxo normal de mensalidade (com 50% de desconto no 1º mês pago).
// Pra encerrar a campanha, basta trocar pra 0.
export const PERIODO_GRATIS_MESES = 3;

// Assinatura da mensalidade pela App Store (só iPhone). Um grupo de
// assinatura por tipo de perfil no App Store Connect, já que a mesma pessoa
// pode ser babá E diarista e pagar as duas mensalidades separadamente.
export const APPLE_MENSALIDADE_PRODUCTS = {
  baba: "com.babadealuguel.app.mensalidade.baba",
  diarista: "com.babadealuguel.app.mensalidade.diarista",
} as const;

// Validade da Certidão de Antecedentes Criminais (mesmo prazo da própria PF)
// — depois disso o selo CN para de aparecer publicamente e o profissional
// precisa reenviar uma foto atualizada.
export const CERTIDAO_VALIDADE_DIAS = 90;

interface CountryDefaults {
  currency: string;
  locale: string;
  phonePrefix: string;
  paymentProviders: PaymentProvider[];
}

export const COUNTRY_DEFAULTS: Record<string, CountryDefaults> = {
  BR: { currency: "BRL", locale: "pt-BR", phonePrefix: "+55", paymentProviders: ["mercadopago"] },
};

export const DEFAULT_COUNTRY_CODE = "BR";
