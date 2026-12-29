import { bindings, type CloudflareConfig, triggers } from "cf/config";

export default {
  worker: {
    name: "my-memo",
    entrypoint: "./app/waku.server.tsx",
    compatibilityDate: "2026-08-12",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    domains: ["my-memo.partial.cc"],
    assets: { htmlHandling: "drop-trailing-slash" },
    env: {
      ASSETS: bindings.assets(),
      MY_MEMO_D1: bindings.d1({
        id: "f34065e0-4ea3-437e-b447-a312b9d4cfc3",
        name: "my_memo_d1",
      }),
      MY_MEMO_FILES: bindings.r2({ name: "my-memo-r2" }),
      AI: bindings.ai(),
      AI_SUMMARY_LIMITER: bindings.rateLimit({
        namespace: "1001",
        simple: { limit: 10, period: 60 },
      }),
      AI_SUGGESTION_LIMITER: bindings.rateLimit({
        namespace: "1002",
        simple: { limit: 30, period: 60 },
      }),
      BETTER_AUTH_URL: bindings.secret(),
      BETTER_AUTH_SECRET: bindings.secret(),
      GITHUB_CLIENT_ID: bindings.secret(),
      GITHUB_CLIENT_SECRET: bindings.secret(),
    },
    triggers: [triggers.scheduled({ schedule: "*/15 * * * *" })],
    observability: {
      enabled: true,
      headSamplingRate: 0.1,
      logs: {
        enabled: true,
        headSamplingRate: 0.1,
        persist: true,
        invocationLogs: false,
      },
      traces: { enabled: true, persist: true, headSamplingRate: 0.01 },
    },
  },
} satisfies CloudflareConfig;
