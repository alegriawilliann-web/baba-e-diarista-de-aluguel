import { Elysia } from "elysia";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { corsPlugin } from "./shared/plugins/cors.plugin";
import { swaggerPlugin } from "./shared/plugins/swagger.plugin";
import { globalRateLimit } from "./shared/plugins/rate-limit.plugin";
import { errorMiddleware } from "./shared/middleware/error.middleware";
import { loggerMiddleware } from "./shared/middleware/logger.middleware";
import { authRoutes } from "./modules/auth/auth.routes";
import { usersRoutes } from "./modules/users/users.routes";
import { professionalsRoutes } from "./modules/professionals/professionals.routes";
import { bookingsRoutes } from "./modules/bookings/bookings.routes";
import { reviewsRoutes } from "./modules/reviews/reviews.routes";
import { paymentsRoutes, paymentsWebhookRoutes } from "./modules/payments/payments.routes";
import { boostsRoutes } from "./modules/boosts/boosts.routes";
import { notificationsRoutes } from "./modules/notifications/notifications.routes";
import { trustSafetyRoutes } from "./modules/trust-safety/trust-safety.routes";
import { messagesRoutes } from "./modules/messages/messages.routes";
import { verificationsRoutes } from "./modules/verifications/verifications.routes";
import { jobsRoutes } from "./modules/jobs/jobs.routes";
import { pushRoutes } from "./modules/push/push.routes";
import { registrarCliqueDownload, detectarOs } from "./modules/analytics/analytics.service";

// Lida uma vez, no boot, e servida como texto estático — é a mesma página
// referenciada tanto no campo "Política de Privacidade" quanto no campo de
// "link para exclusão de dados" do Play Console (seção 07 da página cobre
// o pedido de exclusão de conta).
const privacyPolicyHtml = readFileSync(join(import.meta.dir, "../public/privacy-policy.html"), "utf-8");
const termsOfUseHtml = readFileSync(join(import.meta.dir, "../public/terms-of-use.html"), "utf-8");
const supportHtml = readFileSync(join(import.meta.dir, "../public/support.html"), "utf-8");
const APP_STORE_URL = "https://apps.apple.com/br/app/id6836100621";
const PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=com.babadealuguel.app";
const baixarHtml = readFileSync(join(import.meta.dir, "../public/baixar.html"), "utf-8");

export const app = new Elysia()
  .use(errorMiddleware)
  .use(loggerMiddleware)
  .use(globalRateLimit(300, 60 * 1000))
  .onAfterHandle({ as: "global" }, ({ set }) => {
    set.headers["x-content-type-options"] = "nosniff";
    set.headers["x-frame-options"] = "DENY";
    set.headers["referrer-policy"] = "no-referrer";
    set.headers["strict-transport-security"] = "max-age=15552000; includeSubDomains";
  })
  .use(corsPlugin)
  .use(swaggerPlugin)
  .get("/health", () => ({ ok: true, service: "baba-de-aluguel-api" }))
  .get("/", () => ({ ok: true, docs: "/docs" }))
  .get("/privacy-policy", () => new Response(privacyPolicyHtml, { headers: { "content-type": "text/html; charset=utf-8" } }))
  .get("/terms-of-use", () => new Response(termsOfUseHtml, { headers: { "content-type": "text/html; charset=utf-8" } }))
  .get("/support", () => new Response(supportHtml, { headers: { "content-type": "text/html; charset=utf-8" } }))
  // Link curto e único pra divulgar (bio do Instagram, WhatsApp, etc.):
  // iPhone vai pra App Store, Android pra Play Store e, no computador, uma
  // página com os dois botões.
  .get("/baixar", ({ set, request, query }) => {
    const userAgent = request.headers.get("user-agent");
    registrarCliqueDownload(userAgent, (query as Record<string, string>)?.origem ?? null).catch(() => {});
    const os = detectarOs(userAgent ?? "");
    if (os === "ios" || os === "android") {
      set.status = 302;
      set.headers.location = os === "ios" ? APP_STORE_URL : PLAY_STORE_URL;
      return "";
    }
    return new Response(baixarHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
  })
  .group("/api", (api) =>
    api
      .use(authRoutes)
      .use(usersRoutes)
      .use(professionalsRoutes)
      .use(bookingsRoutes)
      .use(reviewsRoutes)
      .use(paymentsRoutes)
      .use(paymentsWebhookRoutes)
      .use(boostsRoutes)
      .use(notificationsRoutes)
      .use(trustSafetyRoutes)
      .use(messagesRoutes)
      .use(verificationsRoutes)
      .use(jobsRoutes)
      .use(pushRoutes)
  );
// Each checkpoint adds `.use(xModuleRoutes)` inside the group above.
