# My Memo

![My Memo](./docs/toppage.png)

My Memoは、GitHubアカウントで利用する個人向けメモアプリです。
WakuとReactでSSRとRSC遷移を行い、Hono APIとCloudflare WorkersのD1、R2、AIを利用します。
通常のメモ、WebページのAI要約、ファイル添付、カテゴリー、タグ、端末の共有メニューからの取り込みに対応します。

## ローカル開発

`mise install` で Node.js 26、pnpm 12、jactionlint、ShellCheck を準備します。
CI も `mise.toml` の Node.js バージョンを使います。pnpm の更新時は `package.json` の `packageManager` と `mise.toml` の指定を揃えてください。

Cloudflare CLI はプロジェクトの `cf` を使います。開発時に Workers AI へ接続する場合は `pnpm exec cf auth login` で認証します。
ローカルの認証情報は `.dev.vars` に設定します。

```dotenv
BETTER_AUTH_URL=http://localhost:5173
BETTER_AUTH_SECRET=<32文字以上のランダムな値>
GITHUB_CLIENT_ID=<GitHub OAuth AppのClient ID>
GITHUB_CLIENT_SECRET=<GitHub OAuth AppのClient Secret>
```

GitHub OAuth AppのAuthorization callback URLは`http://localhost:5173/api/auth/callback/github`にします。

```powershell
pnpm install
pnpm run cf-typegen
pnpm run db:local:migrate
pnpm run dev
```

`pnpm run preview` は `pnpm run build` で生成した Worker をローカルで起動します。

## 検証

```powershell
pnpm run actionlint
pnpm run test:all
pnpm run build
pnpm exec cf deploy --prebuilt --no-provision --dry-run
pnpm run knip
```

## 文書

- [製品判断](docs/product-decisions.md)
- [運用とデータ変更](docs/operations.md)
- [Route配置規約](app/routes/-README.md)
- [Waku移行の検証と切替手順](docs/waku-migration.md)
