import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.js" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
  worker: {
    name: "ping-mvp",
    compatibilityDate: "2026-12-03",
    entrypoint,
    workersDev: true,
    triggers: [triggers.scheduled({ schedule: "*/15 * * * *" })],
    assets: {
      htmlHandling: "none",
      notFoundHandling: "none",
      runWorkerFirst: ["/api/*"],
    },
    observability: { enabled: false },
    env: {
      APP_ENV: bindings.text(mode === "development" ? "development" : "production"),
      DB: bindings.d1({ name: "ping-mvp", id: mode === "development" ? "00000000-0000-4000-8000-000000000001" : undefined }),
      ASSETS: bindings.assets(),
      PING_ADMIN_PASSWORD: bindings.secret(),
      PING_TURNSTILE_SITE_KEY: bindings.secret(),
      PING_TURNSTILE_SECRET_KEY: bindings.secret(),
      PING_GOOGLE_CLIENT_ID: bindings.secret(),
      PING_GOOGLE_CLIENT_SECRET: bindings.secret(),
      PING_DATA_ENCRYPTION_KEY: bindings.secret(),
      READ_LIMITER: bindings.rateLimit({ namespace: "ping-read-v1", simple: { limit: 120, period: 60 } }),
      WRITE_LIMITER: bindings.rateLimit({ namespace: "ping-write-v1", simple: { limit: 8, period: 60 } }),
      AUTH_LIMITER: bindings.rateLimit({ namespace: "ping-auth-v1", simple: { limit: 8, period: 60 } }),
      ADMIN_LIMITER: bindings.rateLimit({ namespace: "ping-admin-v1", simple: { limit: 60, period: 60 } }),
      EMAIL_LIMITER: bindings.rateLimit({ namespace: "ping-email-v1", simple: { limit: 10, period: 60 } }),
    },
  },
}));
