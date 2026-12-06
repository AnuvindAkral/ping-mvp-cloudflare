import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.js" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
  worker: {
    name: "ping-mvp",
    compatibilityDate: "2026-12-03",
    entrypoint,
    workersDev: true,
    triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "404-page",
      runWorkerFirst: ["/api/*", "/unsubscribe/*", "/healthz", "/robots.txt", "/sitemap.xml", "/admin", "/admin/*", "/manage", "/manage/*"],
    },
    observability: { enabled: false },
    env: {
      APP_ENV: bindings.text(mode === "development" ? "development" : "production"),
      PING_PUBLIC_ORIGIN: bindings.text(mode === "development" ? "http://localhost:8787" : "https://ping-mvp.anuvindakral.workers.dev"),
      DB: bindings.d1({ name: "ping-mvp", id: mode === "development" ? "00000000-0000-4000-8000-000000000001" : "f23cc821-624f-4ae5-b0cf-86c0399772c0" }),
      ASSETS: bindings.assets(),
      PING_ADMIN_PASSWORD: bindings.secret(),
      PING_TURNSTILE_SITE_KEY: bindings.secret(),
      PING_TURNSTILE_SECRET_KEY: bindings.secret(),
      PING_GOOGLE_CLIENT_ID: bindings.secret(),
      PING_GOOGLE_CLIENT_SECRET: bindings.secret(),
      PING_DATA_ENCRYPTION_KEY: bindings.secret(),
      READ_LIMITER: bindings.rateLimit({ namespace: "1001", simple: { limit: 120, period: 60 } }),
      WRITE_LIMITER: bindings.rateLimit({ namespace: "1002", simple: { limit: 8, period: 60 } }),
      AUTH_LIMITER: bindings.rateLimit({ namespace: "1003", simple: { limit: 8, period: 60 } }),
      ADMIN_LIMITER: bindings.rateLimit({ namespace: "1004", simple: { limit: 60, period: 60 } }),
      EMAIL_LIMITER: bindings.rateLimit({ namespace: "1005", simple: { limit: 10, period: 60 } }),
    },
  },
}));
