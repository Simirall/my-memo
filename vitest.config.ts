import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Windows では長い一時パスが原因で Miniflare の D1 初期化に失敗する。
if (process.platform === "win32") {
  const shortTemp = path.join(import.meta.dirname, "node_modules", ".tmp");
  if (shortTemp.length < tmpdir().length) {
    mkdirSync(shortTemp, { recursive: true });
    process.env.TEMP = shortTemp;
  }
}

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "app"),
    },
  },
  plugins: [
    cloudflareTest(async () => ({
      miniflare: {
        compatibilityDate: "2025-11-17",
        compatibilityFlags: ["nodejs_compat"],
        d1Databases: ["MY_MEMO_D1"],
        r2Buckets: ["MY_MEMO_FILES"],
        ratelimits: {
          AI_SUMMARY_LIMITER: {
            namespace_id: "1001",
            simple: { limit: 10, period: 60 },
          },
          AI_SUGGESTION_LIMITER: {
            namespace_id: "1002",
            simple: { limit: 30, period: 60 },
          },
        },
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(
            path.join(import.meta.dirname, "migrations"),
          ),
        },
      },
    })),
  ],
  test: {
    retry: process.env.CI ? 1 : 0,
    include: ["app/**/*.integration.test.ts", "app/**/*.integration.test.tsx"],
    setupFiles: ["./tests/setup/apply-migrations.ts"],
  },
});
