import type { Context } from "hono";

export async function checkAiRateLimit(
  c: Context<{ Bindings: CloudflareBindings }>,
  userId: string,
  kind: "summary" | "suggestion",
) {
  const limiter =
    kind === "summary" ? c.env.AI_SUMMARY_LIMITER : c.env.AI_SUGGESTION_LIMITER;
  const { success } = await limiter.limit({ key: userId });
  if (success) return;
  const label = kind === "summary" ? "AI要約" : "AIサジェスト";
  return c.json(
    {
      message: `${label}のリクエストが集中しています。1分後にもう一度お試しください。`,
    },
    429,
    { "Retry-After": "60" },
  );
}
