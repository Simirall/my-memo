import { unstable_createServerEntryAdapter } from "waku/adapter-builders";
import adapter from "waku/adapters/cloudflare";
import { fsRouter } from "waku/router/server";
import { app, scheduled } from "./server";

// Waku rc.6 の Cloudflare 用 buildEnhancer は Wrangler 設定を生成する。
// Worker のリクエスト処理は維持し、静的生成は Waku のビルド処理を直接使う。
const createEntry = unstable_createServerEntryAdapter(
  ({ handlers, processBuild }) => ({
    ...adapter(handlers, {
      middlewareFns: [
        ({ app: worker }) => {
          worker.route("/", app);
          return async (_c, next) => next();
        },
      ],
      handlers: { scheduled },
    }),
    build: processBuild,
    buildEnhancers: [],
  }),
);

export default createEntry(
  fsRouter(import.meta.glob(["./pages/**/*.{tsx,ts}", "!./pages/**/*.test.*"])),
);
