import path from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "waku/config";

export default defineConfig({
  srcDir: "app",
  // Waku の出力先を Cloudflare Build Output の bundle / assets に揃える。
  distDir: ".cloudflare/output/v1/workers/default",
  unstable_adapter: "waku/adapters/cloudflare",
  vite: {
    // ローカル DB やトレースの更新で Waku のルート型生成と CSS HMR が走るのを防ぐ。
    server: { watch: { ignored: ["**/.wrangler/state/**"] } },
    resolve: { alias: { "@": path.resolve(import.meta.dirname, "app") } },
    environments: {
      rsc: {
        optimizeDeps: { include: ["hono/tiny"] },
        build: { rolldownOptions: { platform: "neutral" } },
      },
      ssr: {
        optimizeDeps: { include: ["waku > rsc-html-stream/server"] },
        build: { rolldownOptions: { platform: "neutral" } },
      },
    },
    plugins: [
      tailwindcss(),
      cloudflare({
        // 移行前のローカル D1 と R2 を引き続き使う。
        persistState: { path: ".wrangler/state" },
        // ビルド時の静的生成はローカルで完結させ、開発時は Workers AI に接続する。
        remoteBindings:
          !process.env.CI && process.env.NODE_ENV === "development",
        viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
        inspectorPort: false,
      }),
    ],
  },
});
