import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import attachmentsRoute from "./attachments/index";
import memosRoute from "./memos/index";

const validAvifThumbnail = "\0\0\0\x18ftypavif";

const db = env.MY_MEMO_D1;

async function run(sql: string, ...values: unknown[]) {
  return db
    .prepare(sql)
    .bind(...values)
    .run();
}

async function addUser(id: string, planId = "free") {
  const now = Date.now();
  await run(
    `INSERT INTO user
      (id, name, email, email_verified, role, plan_id, created_at, updated_at)
     VALUES (?, ?, ?, 1, 'user', ?, ?, ?)`,
    id,
    id,
    `${id}@example.com`,
    planId,
    now,
    now,
  );
}

async function addMemo(id: string, userId: string) {
  await run(
    "INSERT INTO memos (id, user_id, title, content) VALUES (?, ?, ?, ?)",
    id,
    userId,
    id,
    id,
  );
}

function appForUser(userId: string) {
  const app = new Hono<{ Bindings: CloudflareBindings }>();
  app.use("*", async (c, next) => {
    c.set("user", { id: userId } as never);
    c.set("session", null);
    await next();
  });
  app.route("/api/memos", memosRoute);
  app.route("/api/attachments", attachmentsRoute);
  return app;
}

function aiSummaryEnv(
  summary = "再生成した本文",
  markdownError = false,
  onRun?: () => Promise<void>,
) {
  const encoder = new TextEncoder();
  return {
    ...env,
    MY_MEMO_FILES: env.MY_MEMO_FILES,
    AI: {
      toMarkdown: vi
        .fn()
        .mockResolvedValue(
          markdownError
            ? [{ format: "error" }]
            : [{ format: "markdown", data: "title: 記事\n本文" }],
        ),
      run: vi.fn().mockImplementation(async () => {
        await onRun?.();
        return new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ response: summary })}\n\n`,
              ),
            );
            controller.close();
          },
        });
      }),
    },
  } as unknown as CloudflareBindings;
}

function attachmentForm(
  name: string,
  type: string,
  contents: string,
  dimensions?: { width: number; height: number },
) {
  const form = new FormData();
  form.set("original", new File([contents], name, { type }));
  if (type.startsWith("image/")) {
    form.set(
      "thumbnail",
      new File([validAvifThumbnail], `${name}.thumbnail.avif`, {
        type: "image/avif",
      }),
    );
  }
  if (dimensions) {
    form.set("mediaWidth", String(dimensions.width));
    form.set("mediaHeight", String(dimensions.height));
  }
  return form;
}

beforeEach(async () => {
  await db.batch([
    db.prepare("DELETE FROM r2_deletion_jobs"),
    db.prepare("DELETE FROM memo_attachments"),
    db.prepare("DELETE FROM link_preview_cache"),
    db.prepare("DELETE FROM memos"),
    db.prepare("DELETE FROM user"),
    db.prepare(
      "UPDATE plan_limits SET limit_value = 100 WHERE plan_id = 'free' AND metric = 'memo.total'",
    ),
    db.prepare(
      "UPDATE plan_limits SET limit_value = 10 WHERE plan_id = 'free' AND metric = 'ai_summary.monthly'",
    ),
    db.prepare(
      "UPDATE plan_limits SET limit_value = 524288000 WHERE plan_id = 'free' AND metric = 'attachment.storage_bytes'",
    ),
  ]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("JavaScript必須のメモAPI", () => {
  it("メモ作成はAcceptに関係なく成功JSONを返す", async () => {
    await addUser("create-json-user");

    const response = await appForUser("create-json-user").fetch(
      new Request("https://example.test/api/memos/create", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          title: "JSONで作成",
          content: "本文",
          tags: "",
        }),
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(await response.json()).toMatchObject({ memoId: expect.any(String) });
  });

  it("URL付きメモはOGPを保存してから成功し取得失敗でもメモを残す", async () => {
    await addUser("create-ogp-user");
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('<meta property="og:title" content="同期OGP">', {
          headers: { "content-type": "text/html" },
        }),
      )
      .mockResolvedValueOnce(new Response("error", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const app = appForUser("create-ogp-user");

    for (const [title, url] of [
      ["取得成功", "https://example.com/success"],
      ["取得失敗", "https://example.com/failure"],
    ]) {
      const response = await app.fetch(
        new Request("https://example.test/api/memos/create", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ title, url, content: "", tags: "" }),
        }),
        env,
      );
      expect(response.status).toBe(200);
    }

    expect(
      await db
        .prepare(
          "SELECT normalized_url, title, status FROM link_preview_cache ORDER BY normalized_url",
        )
        .all(),
    ).toMatchObject({
      results: [
        {
          normalized_url: "https://example.com/failure",
          title: null,
          status: "failed",
        },
        {
          normalized_url: "https://example.com/success",
          title: "同期OGP",
          status: "ready",
        },
      ],
    });
    await expect(
      db
        .prepare("SELECT COUNT(*) AS count FROM memos WHERE user_id = ?")
        .bind("create-ogp-user")
        .first(),
    ).resolves.toEqual({ count: 2 });
  });

  it("タイトルだけで作成し空白だけの本文をNULLとして更新する", async () => {
    const userId = "nullable-content-user";
    await addUser(userId);
    const app = appForUser(userId);

    const created = await app.fetch(
      new Request("https://example.test/api/memos/create", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          title: "タイトルだけのメモ",
          content: "",
          url: "",
          tags: "",
        }),
      }),
      env,
    );
    expect(created.status).toBe(200);
    const { memoId } = (await created.json()) as { memoId: string };
    expect(
      await db
        .prepare("SELECT content, url FROM memos WHERE id = ?")
        .bind(memoId)
        .first<{ content: string | null; url: string | null }>(),
    ).toEqual({ content: null, url: null });

    const updated = await app.fetch(
      new Request(`https://example.test/api/memos/${memoId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "更新後もタイトルだけ",
          content: " \t\n　",
          tags: [],
          deleteAttachmentIds: [],
          stagedAttachments: [],
        }),
      }),
      env,
    );
    expect(updated.status).toBe(200);
    expect(
      await db
        .prepare("SELECT content FROM memos WHERE id = ?")
        .bind(memoId)
        .first<{ content: string | null }>(),
    ).toEqual({ content: null });
  });

  it("メモ作成の業務失敗はAcceptに関係なくcodeとmessageのJSONを返す", async () => {
    await addUser("create-quota-user");
    await run(
      "UPDATE plan_limits SET limit_value = 0 WHERE plan_id = 'free' AND metric = 'memo.total'",
    );

    const response = await appForUser("create-quota-user").fetch(
      new Request("https://example.test/api/memos/create", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          title: "作成できないメモ",
          content: "本文",
          tags: "",
        }),
      }),
      env,
    );

    expect(response.status).toBe(403);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(await response.json()).toMatchObject({
      code: "QUOTA_EXCEEDED",
      message: expect.any(String),
    });
  });

  it("URL要約はSSE以外のリクエストを明示的に拒否する", async () => {
    await addUser("url-non-sse-user");

    const response = await appForUser("url-non-sse-user").fetch(
      new Request("https://example.test/api/memos/url", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          url: "https://example.com/article",
          tags: "",
        }),
      }),
      env,
    );

    expect(response.status).toBe(406);
    expect(await response.json()).toEqual({
      code: "SSE_REQUIRED",
      message: "URL要約にはSSEに対応したリクエストが必要です。",
    });
  });

  it("URL要約の業務失敗はSSEのerrorイベントで返す", async () => {
    await addUser("url-sse-user");
    await run(
      "UPDATE plan_limits SET limit_value = 0 WHERE plan_id = 'free' AND metric = 'memo.total'",
    );

    const response = await appForUser("url-sse-user").fetch(
      new Request("https://example.test/api/memos/url", {
        method: "POST",
        headers: {
          Accept: "text/event-stream",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          url: "https://example.com/article",
          tags: "",
        }),
      }),
      env,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    expect(await response.text()).toContain(
      'event: error\ndata: {"code":"QUOTA_EXCEEDED"',
    );
  });

  it("AI変換に失敗した場合は予約した月次利用回数を戻す", async () => {
    await addUser("url-ai-error-user");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("<html><title>題名</title><body>本文</body></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      ),
    );
    const testEnv = {
      ...env,
      MY_MEMO_FILES: env.MY_MEMO_FILES,
      AI: {
        toMarkdown: vi.fn().mockResolvedValue([{ format: "error" }]),
      },
    } as unknown as CloudflareBindings;

    const response = await appForUser("url-ai-error-user").fetch(
      new Request("https://example.test/api/memos/url", {
        method: "POST",
        headers: {
          Accept: "text/event-stream",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          url: "https://example.com/article",
          tags: "",
        }),
      }),
      testEnv,
    );

    expect(await response.text()).toContain(
      'event: error\ndata: {"code":"AI_SUMMARY_ERROR"',
    );
    expect(
      await db
        .prepare(
          "SELECT used FROM usage_counters WHERE user_id = ? AND metric = 'ai_summary.monthly'",
        )
        .bind("url-ai-error-user")
        .first<{ used: number }>(),
    ).toEqual({ used: 0 });
  });

  it.each([
    [
      "OGPあり",
      '<meta property="og:title" content="再利用OGP"><body>本文</body>',
      "ready",
      "再利用OGP",
    ],
    ["OGPなし", "<html><body>本文</body></html>", "failed", null],
  ])(
    "AI要約は取得済みHTMLの%sを保存しOGP欠落でも完了する",
    async (_case, html, status, title) => {
      const userId = `url-${status}-user`;
      await addUser(userId);
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(html, {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const encoder = new TextEncoder();
      const testEnv = {
        ...env,
        MY_MEMO_FILES: env.MY_MEMO_FILES,
        AI: {
          toMarkdown: vi
            .fn()
            .mockResolvedValue([
              { format: "markdown", data: "title: 記事\n本文" },
            ]),
          run: vi.fn().mockResolvedValue(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  encoder.encode('data: {"response":"要約本文"}\n\n'),
                );
                controller.close();
              },
            }),
          ),
        },
      } as unknown as CloudflareBindings;

      const response = await appForUser(userId).fetch(
        new Request("https://example.test/api/memos/url", {
          method: "POST",
          headers: {
            Accept: "text/event-stream",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            url: "https://example.com/article",
            tags: "",
          }),
        }),
        testEnv,
      );

      expect(await response.text()).toContain("event: complete");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(
        await db
          .prepare(
            "SELECT title, status FROM link_preview_cache WHERE normalized_url = ?",
          )
          .bind("https://example.com/article")
          .first(),
      ).toEqual({ title, status });
    },
  );

  it("URL要約と再生成は同じ制限を使い、超過時はストリーム開始前に拒否する", async () => {
    const id = "summary-limited";
    await addUser(id);
    await addMemo("limited-memo", id);
    await run(
      "UPDATE memos SET url = ?, is_ai_summary = 1 WHERE id = ?",
      "https://example.com/article",
      "limited-memo",
    );
    for (let i = 0; i < 10; i++)
      await env.AI_SUMMARY_LIMITER.limit({ key: id });
    const app = appForUser(id);
    for (const req of [
      new Request("https://example.test/api/memos/url", {
        method: "POST",
        headers: { Accept: "text/event-stream" },
        body: new URLSearchParams({
          url: "https://example.com/article",
          tags: "",
          classificationMode: "ai",
        }),
      }),
      new Request(
        "https://example.test/api/memos/limited-memo/regenerate-summary",
        { method: "POST" },
      ),
    ]) {
      const res = await app.fetch(req, env);
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("60");
      expect(await res.json()).toMatchObject({
        message: expect.stringContaining("1分後"),
      });
    }
    expect(
      await db
        .prepare(
          "SELECT used FROM usage_counters WHERE user_id = ? AND metric = 'ai_summary.monthly'",
        )
        .bind(id)
        .first(),
    ).toBeNull();
  });
  it("AI要約を再生成して本文だけを更新し月次利用回数を1消費する", async () => {
    await addUser("regenerate-owner");
    await addMemo("regenerate-memo", "regenerate-owner");
    await run(
      `UPDATE memos
       SET title = '元タイトル', content = '元本文', url = ?, is_ai_summary = 1
       WHERE id = ?`,
      "https://example.com/article",
      "regenerate-memo",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("<html><body>記事本文</body></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      ),
    );

    const response = await appForUser("regenerate-owner").fetch(
      new Request(
        "https://example.test/api/memos/regenerate-memo/regenerate-summary",
        { method: "POST" },
      ),
      aiSummaryEnv(),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ content: "再生成した本文" });
    expect(
      await db
        .prepare(
          `SELECT title, content, url, is_ai_summary
           FROM memos WHERE id = ?`,
        )
        .bind("regenerate-memo")
        .first(),
    ).toEqual({
      title: "元タイトル",
      content: "再生成した本文",
      url: "https://example.com/article",
      is_ai_summary: 1,
    });
    expect(
      await db
        .prepare(
          `SELECT used FROM usage_counters
           WHERE user_id = ? AND metric = 'ai_summary.monthly'`,
        )
        .bind("regenerate-owner")
        .first(),
    ).toEqual({ used: 1 });
  });

  it("AI要約の再生成は所有者と対象条件と月次上限を検証する", async () => {
    await addUser("regenerate-guard-owner");
    await addUser("regenerate-guard-other");
    await addMemo("regenerate-guard-memo", "regenerate-guard-owner");
    const url =
      "https://example.test/api/memos/regenerate-guard-memo/regenerate-summary";
    const ownerApp = appForUser("regenerate-guard-owner");

    const unauthenticatedApp = new Hono<{ Bindings: CloudflareBindings }>();
    unauthenticatedApp.route("/api/memos", memosRoute);
    const unauthenticatedResponse = await unauthenticatedApp.fetch(
      new Request(url, { method: "POST" }),
      env,
    );
    expect(unauthenticatedResponse.status).toBe(401);

    const otherResponse = await appForUser("regenerate-guard-other").fetch(
      new Request(url, { method: "POST" }),
      env,
    );
    expect(otherResponse.status).toBe(404);

    const normalMemoResponse = await ownerApp.fetch(
      new Request(url, { method: "POST" }),
      env,
    );
    expect(normalMemoResponse.status).toBe(409);

    await run(
      "UPDATE memos SET is_ai_summary = 1 WHERE id = ?",
      "regenerate-guard-memo",
    );
    const noUrlResponse = await ownerApp.fetch(
      new Request(url, { method: "POST" }),
      env,
    );
    expect(noUrlResponse.status).toBe(409);

    await run(
      "UPDATE memos SET url = ? WHERE id = ?",
      "https://example.com/article",
      "regenerate-guard-memo",
    );
    await run(
      "UPDATE plan_limits SET limit_value = 0 WHERE plan_id = 'free' AND metric = 'ai_summary.monthly'",
    );
    const quotaResponse = await ownerApp.fetch(
      new Request(url, { method: "POST" }),
      env,
    );
    expect(quotaResponse.status).toBe(403);
    expect(
      await db
        .prepare("SELECT content FROM memos WHERE id = ?")
        .bind("regenerate-guard-memo")
        .first(),
    ).toEqual({ content: "regenerate-guard-memo" });
  });

  it("AI要約の生成中に本文が更新された場合は上書きせず月次利用回数を戻す", async () => {
    await addUser("regenerate-conflict-owner");
    await addMemo("regenerate-conflict-memo", "regenerate-conflict-owner");
    await run(
      "UPDATE memos SET content = '元本文', url = ?, is_ai_summary = 1 WHERE id = ?",
      "https://example.com/article",
      "regenerate-conflict-memo",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("<html><body>記事本文</body></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      ),
    );
    const testEnv = aiSummaryEnv("再生成した本文", false, async () => {
      await run(
        "UPDATE memos SET content = '別タブの本文' WHERE id = ?",
        "regenerate-conflict-memo",
      );
    });

    const response = await appForUser("regenerate-conflict-owner").fetch(
      new Request(
        "https://example.test/api/memos/regenerate-conflict-memo/regenerate-summary",
        { method: "POST" },
      ),
      testEnv,
    );

    expect(response.status).toBe(409);
    expect(
      await db
        .prepare("SELECT content FROM memos WHERE id = ?")
        .bind("regenerate-conflict-memo")
        .first(),
    ).toEqual({ content: "別タブの本文" });
    expect(
      await db
        .prepare(
          `SELECT used FROM usage_counters
           WHERE user_id = ? AND metric = 'ai_summary.monthly'`,
        )
        .bind("regenerate-conflict-owner")
        .first(),
    ).toEqual({ used: 0 });
  });

  it.each(["URL取得", "AI変換", "空要約", "DB更新"])(
    "%s失敗では旧本文を保持して予約した月次利用回数を戻す",
    async (failure) => {
      const userId = `regenerate-failure-${failure}`;
      const memoId = `memo-${failure}`;
      await addUser(userId);
      await addMemo(memoId, userId);
      await run(
        "UPDATE memos SET content = '元本文', url = ?, is_ai_summary = 1 WHERE id = ?",
        "https://example.com/article",
        memoId,
      );
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          failure === "URL取得"
            ? new Response("error", { status: 500 })
            : new Response("<html><body>記事本文</body></html>", {
                headers: { "content-type": "text/html; charset=utf-8" },
              }),
        ),
      );
      const testEnv = aiSummaryEnv(
        failure === "空要約" ? "" : "新本文",
        failure === "AI変換",
      );
      if (failure === "DB更新") {
        // 生成成功後のD1失敗を再現し、本文とクォータの補償を確認する。
        await run(
          `CREATE TRIGGER reject_regenerated_summary
           BEFORE UPDATE OF content ON memos
           BEGIN SELECT RAISE(ABORT, 'test update failure'); END`,
        );
      }

      try {
        const response = await appForUser(userId).fetch(
          new Request(
            `https://example.test/api/memos/${memoId}/regenerate-summary`,
            { method: "POST" },
          ),
          testEnv,
        );
        expect(response.status).toBe(502);
        expect(
          await db
            .prepare("SELECT content FROM memos WHERE id = ?")
            .bind(memoId)
            .first(),
        ).toEqual({ content: "元本文" });
        expect(
          await db
            .prepare(
              `SELECT used FROM usage_counters
               WHERE user_id = ? AND metric = 'ai_summary.monthly'`,
            )
            .bind(userId)
            .first(),
        ).toEqual({ used: 0 });
      } finally {
        if (failure === "DB更新") {
          await run("DROP TRIGGER reject_regenerated_summary");
        }
      }
    },
  );
});

describe("添付ファイルAPI", () => {
  it("画像・動画の寸法不足と音声への寸法指定を拒否する", async () => {
    await addUser("dimension-owner");
    await addMemo("dimension-memo", "dimension-owner");
    const app = appForUser("dimension-owner");
    const missing = await app.fetch(
      new Request("https://example.test/api/memos/dimension-memo/attachments", {
        method: "POST",
        headers: {
          "Content-Type": "image/png",
          "X-File-Size": "1",
          "X-File-Name": "image.png",
        },
        body: "x",
      }),
      env,
    );
    expect(missing.status).toBe(400);

    const audio = await app.fetch(
      new Request("https://example.test/api/memos/dimension-memo/attachments", {
        method: "POST",
        headers: {
          "Content-Type": "audio/mpeg",
          "X-File-Size": "1",
          "X-File-Name": "audio.mp3",
          "X-Media-Width": "1",
          "X-Media-Height": "1",
        },
        body: "x",
      }),
      env,
    );
    expect(audio.status).toBe(400);
  });

  describe.each(["attachments", "edit-attachments"])(
    "%s の添付予約",
    (route) => {
      it.each([
        ...(route === "attachments"
          ? [["記録直前に予約失効", 409] as const]
          : []),
        ["成功", 200],
        ["サムネイルのサイズ不一致", 400],
        ["サムネイル書き込み失敗", 502],
      ] as const)(
        "%s 後のファイルと予約を確認する",
        async (scenario, status) => {
          await addUser("upload-owner");
          await addMemo("upload-memo", "upload-owner");
          const bucket = env.MY_MEMO_FILES;
          const keys: string[] = [];
          const files = {
            async put(
              key: string,
              body: ReadableStream,
              options: R2PutOptions,
            ) {
              const object = await bucket.put(key, body, options);
              keys.push(key);
              if (key.endsWith(".thumbnail")) {
                if (status === 409) {
                  await run(
                    "UPDATE attachment_upload_reservations SET expires_at = ? WHERE thumbnail_r2_key = ?",
                    new Date(0).toISOString(),
                    key,
                  );
                }
                if (status === 502)
                  throw new Error("サムネイル保存中の通信失敗");
                if (status === 400) return { size: object.size + 1 };
              }
              return object;
            },
            delete: bucket.delete.bind(bucket),
          };
          const response = await appForUser("upload-owner").fetch(
            new Request(`https://example.test/api/memos/upload-memo/${route}`, {
              method: "POST",
              headers: { "X-Edit-Id": "edit-1" },
              body: attachmentForm("image.png", "image/png", "abcdef", {
                width: 1,
                height: 1,
              }),
            }),
            {
              MY_MEMO_D1: db,
              MY_MEMO_FILES: files,
            } as unknown as CloudflareBindings,
          );
          expect(response.status, scenario).toBe(status);
          expect(keys).toHaveLength(2);
          for (const key of keys)
            expect(Boolean(await bucket.head(key))).toBe(status === 200);
          const reservation = await db
            .prepare(
              "SELECT id FROM attachment_upload_reservations WHERE memo_id = 'upload-memo' AND status = 'pending'",
            )
            .first();
          expect(Boolean(reservation)).toBe(
            status === 200 && route === "edit-attachments",
          );
          const saved = await db
            .prepare(
              "SELECT id FROM memo_attachments WHERE memo_id = 'upload-memo'",
            )
            .first();
          expect(Boolean(saved)).toBe(
            status === 200 && route === "attachments",
          );
        },
      );
    },
  );

  it.each([
    ["画像.png", "image/png", ""],
    ["document.html", "text/html", "?preview=1"],
  ])(
    "%s の取得時はインライン表示せずダウンロードさせる（%s%s）",
    async (name, type, query) => {
      await addUser("api-owner");
      await addMemo("api-memo", "api-owner");
      const app = appForUser("api-owner");
      const upload = await app.fetch(
        new Request("https://example.test/api/memos/api-memo/attachments", {
          method: "POST",
          headers: { Accept: "application/json" },
          body: attachmentForm(
            name,
            type,
            "data",
            type === "image/png" ? { width: 1, height: 1 } : undefined,
          ),
        }),
        env,
      );
      expect(upload.status).toBe(200);
      const { attachment } = (await upload.json()) as {
        attachment: { id: string };
      };
      const download = await app.fetch(
        new Request(
          `https://example.test/api/attachments/${attachment.id}${query}`,
        ),
        env,
      );
      expect(download.status).toBe(200);
      expect(download.headers.get("Content-Type")).toBe(type);
      expect(download.headers.get("Content-Disposition")).toMatch(
        /^attachment;/,
      );
      expect(download.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(download.headers.get("Cache-Control")).toBe("private, no-store");
      expect(download.headers.get("Cross-Origin-Resource-Policy")).toBe(
        "same-origin",
      );
      expect(new Uint8Array(await download.arrayBuffer())).toEqual(
        new TextEncoder().encode("data"),
      );
    },
  );

  it("R2実サイズを記録し、所有者だけがRange付きでプレビューできる", async () => {
    await addUser("api-owner");
    await addUser("api-other");
    await addMemo("api-memo", "api-owner");
    const ownerApp = appForUser("api-owner");

    const upload = await ownerApp.fetch(
      new Request("https://example.test/api/memos/api-memo/attachments", {
        method: "POST",
        headers: { Accept: "application/json" },
        body: attachmentForm("画像.png", "image/png", "abcdef", {
          width: 1,
          height: 1,
        }),
      }),
      env,
    );
    expect(upload.status).toBe(200);
    const uploaded = (await upload.json()) as {
      attachment: {
        id: string;
        sizeBytes: number;
        r2Key: string;
        thumbnailR2Key: string;
        mediaWidth: number;
        mediaHeight: number;
      };
    };
    expect(uploaded.attachment.sizeBytes).toBe(6);
    expect(uploaded.attachment.mediaWidth).toBe(1);
    expect(uploaded.attachment.mediaHeight).toBe(1);

    const thumbnail = await ownerApp.fetch(
      new Request(
        `https://example.test/api/attachments/${uploaded.attachment.id}?variant=thumbnail`,
      ),
      env,
    );
    expect(thumbnail.status).toBe(200);
    expect(thumbnail.headers.get("Content-Type")).toBe("image/avif");
    expect(thumbnail.headers.get("Content-Disposition")).toMatch(/^inline;/);
    expect(thumbnail.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(thumbnail.headers.get("Cache-Control")).toBe("private, no-store");
    expect(thumbnail.headers.get("Cross-Origin-Resource-Policy")).toBe(
      "same-origin",
    );
    expect(new TextDecoder().decode(await thumbnail.arrayBuffer())).toBe(
      validAvifThumbnail,
    );

    const notModified = await ownerApp.fetch(
      new Request(
        `https://example.test/api/attachments/${uploaded.attachment.id}?variant=thumbnail`,
        { headers: { "If-None-Match": thumbnail.headers.get("ETag") ?? "" } },
      ),
      env,
    );
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("Cache-Control")).toBe("private, no-store");
    expect(notModified.headers.get("Cross-Origin-Resource-Policy")).toBe(
      "same-origin",
    );

    const preview = await ownerApp.fetch(
      new Request(
        `https://example.test/api/attachments/${uploaded.attachment.id}?preview=1`,
        { headers: { Range: "bytes=0-2" } },
      ),
      env,
    );
    expect(preview.status).toBe(206);
    expect(preview.headers.get("Content-Type")).toBe("image/png");
    expect(preview.headers.get("Content-Disposition")).toMatch(/^inline;/);
    expect(preview.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(preview.headers.get("Content-Range")).toBe("bytes 0-2/6");
    expect(preview.headers.get("Cache-Control")).toBe("private, no-store");
    expect(preview.headers.get("Cross-Origin-Resource-Policy")).toBe(
      "same-origin",
    );
    expect(new TextDecoder().decode(await preview.arrayBuffer())).toBe("abc");

    const suffixPreview = await ownerApp.fetch(
      new Request(
        `https://example.test/api/attachments/${uploaded.attachment.id}?preview=1`,
        { headers: { Range: "bytes=-2" } },
      ),
      env,
    );
    expect(suffixPreview.status).toBe(206);
    expect(suffixPreview.headers.get("Content-Range")).toBe("bytes 4-5/6");
    expect(new TextDecoder().decode(await suffixPreview.arrayBuffer())).toBe(
      "ef",
    );

    const invalidRange = await ownerApp.fetch(
      new Request(
        `https://example.test/api/attachments/${uploaded.attachment.id}?preview=1`,
        { headers: { Range: "bytes=6-" } },
      ),
      env,
    );
    expect(invalidRange.status).toBe(416);
    expect(invalidRange.headers.get("Content-Range")).toBe("bytes */6");
    expect(invalidRange.headers.get("Cache-Control")).toBe("private, no-store");
    expect(invalidRange.headers.get("Cross-Origin-Resource-Policy")).toBe(
      "same-origin",
    );

    const other = await appForUser("api-other").fetch(
      new Request(
        `https://example.test/api/attachments/${uploaded.attachment.id}`,
      ),
      env,
    );
    expect(other.status).toBe(404);

    const deleted = await ownerApp.fetch(
      new Request(
        `https://example.test/api/attachments/${uploaded.attachment.id}`,
        { method: "DELETE" },
      ),
      env,
    );
    expect(deleted.status).toBe(200);
    const quotaResponse = await ownerApp.fetch(
      new Request("https://example.test/api/attachments/quota"),
      env,
    );
    expect(await quotaResponse.json()).toMatchObject({ used: 0 });
    expect(await env.MY_MEMO_FILES.head(uploaded.attachment.r2Key)).toBeNull();
    expect(
      await env.MY_MEMO_FILES.head(uploaded.attachment.thumbnailR2Key),
    ).toBeNull();

    const secondUpload = await ownerApp.fetch(
      new Request("https://example.test/api/memos/api-memo/attachments", {
        method: "POST",
        headers: { Accept: "application/json" },
        body: attachmentForm(
          "second.bin",
          "application/octet-stream",
          "second",
        ),
      }),
      env,
    );
    const second = (await secondUpload.json()) as {
      attachment: { r2Key: string };
    };
    const deletedMemo = await ownerApp.fetch(
      new Request("https://example.test/api/memos/delete/api-memo", {
        method: "POST",
      }),
      env,
    );
    expect(deletedMemo.status).toBe(302);
    expect(await env.MY_MEMO_FILES.head(second.attachment.r2Key)).toBeNull();
  });

  it("容量超過時はD1へ記録せずR2オブジェクトを補償削除する", async () => {
    await run(
      "INSERT INTO plans (id, code, name, is_default, is_active) VALUES ('api-tiny', 'api-tiny', 'api-tiny', 0, 1)",
    );
    await run(
      "INSERT INTO plan_limits (plan_id, metric, limit_value) VALUES ('api-tiny', 'attachment.storage_bytes', 3)",
    );
    await addUser("api-tiny-user", "api-tiny");
    await addMemo("api-tiny-memo", "api-tiny-user");

    const response = await appForUser("api-tiny-user").fetch(
      new Request("https://example.test/api/memos/api-tiny-memo/attachments", {
        method: "POST",
        headers: { Accept: "application/json" },
        body: attachmentForm(
          "too-large.bin",
          "application/octet-stream",
          "1234",
        ),
      }),
      env,
    );
    expect(response.status).toBe(409);
    const objects = await env.MY_MEMO_FILES.list({
      prefix: "users/api-tiny-user/memos/api-tiny-memo/",
    });
    expect(objects.objects).toHaveLength(0);
  });

  it("メモ本体・タグ・カテゴリ・添付を一括更新し、AI生成フラグを保持する", async () => {
    await addUser("edit-owner");
    await addUser("edit-other");
    await addMemo("edit-memo", "edit-owner");
    await run(
      "INSERT INTO categories (id, user_id, name) VALUES (?, ?, ?)",
      "edit-category",
      "edit-owner",
      "編集カテゴリ",
    );

    const ownerApp = appForUser("edit-owner");
    const originalUpload = await ownerApp.fetch(
      new Request("https://example.test/api/memos/edit-memo/attachments", {
        method: "POST",
        body: attachmentForm("old.txt", "text/plain", "old"),
      }),
      env,
    );
    const originalPayload = (await originalUpload.json()) as {
      attachment: { id: string; r2Key: string };
    };

    const stagedResponse = await ownerApp.fetch(
      new Request("https://example.test/api/memos/edit-memo/edit-attachments", {
        method: "POST",
        headers: { "X-Edit-Id": "edit-request-1" },
        body: attachmentForm("new.txt", "text/plain", "new"),
      }),
      env,
    );
    expect(stagedResponse.status).toBe(200);
    const stagedPayload = (await stagedResponse.json()) as {
      attachment: {
        token: string;
        fileName: string;
        contentType: string;
        sizeBytes: number;
        thumbnailToken: null;
        thumbnailContentType: null;
        thumbnailSizeBytes: null;
        etag: string;
      };
    };

    await run("UPDATE memos SET is_ai_summary = 1 WHERE id = ?", "edit-memo");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response('<meta property="og:title" content="編集OGP">', {
          headers: { "content-type": "text/html" },
        }),
      ),
    );
    const updated = await ownerApp.fetch(
      new Request("https://example.test/api/memos/edit-memo", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "更新タイトル",
          content: "更新本文",
          url: "https://example.test/updated",
          categoryId: "edit-category",
          tags: ["更新タグ"],
          deleteAttachmentIds: [originalPayload.attachment.id],
          stagedAttachments: [stagedPayload.attachment],
        }),
      }),
      env,
    );
    expect(updated.status).toBe(200);

    const savedMemo = await db
      .prepare("SELECT * FROM memos WHERE id = ?")
      .bind("edit-memo")
      .first<{
        title: string;
        content: string;
        url: string;
        category_id: string;
        is_ai_summary: number;
      }>();
    expect(savedMemo).toMatchObject({
      title: "更新タイトル",
      content: "更新本文",
      url: "https://example.test/updated",
      category_id: "edit-category",
      is_ai_summary: 1,
    });
    await expect(
      db
        .prepare(
          "SELECT title, status FROM link_preview_cache WHERE normalized_url = ?",
        )
        .bind("https://example.test/updated")
        .first(),
    ).resolves.toEqual({ title: "編集OGP", status: "ready" });
    expect(
      await db
        .prepare(
          "SELECT name FROM tags INNER JOIN memo_tags ON memo_tags.tag_id = tags.id WHERE memo_tags.memo_id = ?",
        )
        .bind("edit-memo")
        .first<{ name: string }>(),
    ).toEqual({ name: "更新タグ" });
    expect(
      await env.MY_MEMO_FILES.head(originalPayload.attachment.r2Key),
    ).toBeNull();
    expect(
      await env.MY_MEMO_FILES.head(stagedPayload.attachment.token),
    ).not.toBeNull();

    const forbidden = await appForUser("edit-other").fetch(
      new Request("https://example.test/api/memos/edit-memo", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "不正更新",
          content: "不正更新",
          tags: [],
          deleteAttachmentIds: [],
          stagedAttachments: [],
        }),
      }),
      env,
    );
    expect(forbidden.status).toBe(404);
  });

  it("更新の検証に失敗した場合は本体を変更せず確定前添付も削除する", async () => {
    await addUser("atomic-owner");
    await addUser("atomic-other");
    await addMemo("atomic-memo", "atomic-owner");
    await run(
      "INSERT INTO categories (id, user_id, name) VALUES (?, ?, ?)",
      "other-category",
      "atomic-other",
      "他ユーザーカテゴリ",
    );
    const ownerApp = appForUser("atomic-owner");
    const stagedResponse = await ownerApp.fetch(
      new Request(
        "https://example.test/api/memos/atomic-memo/edit-attachments",
        {
          method: "POST",
          headers: { "X-Edit-Id": "atomic-request-1" },
          body: attachmentForm("atomic.txt", "text/plain", "data"),
        },
      ),
      env,
    );
    const stagedPayload = (await stagedResponse.json()) as {
      attachment: {
        token: string;
        fileName: string;
        contentType: string;
        sizeBytes: number;
        thumbnailToken: null;
        thumbnailContentType: null;
        thumbnailSizeBytes: null;
        etag: string;
      };
    };
    const response = await ownerApp.fetch(
      new Request("https://example.test/api/memos/atomic-memo", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "保存してはいけないタイトル",
          content: "保存してはいけない本文",
          categoryId: "other-category",
          tags: [],
          stagedAttachments: [stagedPayload.attachment],
          deleteAttachmentIds: [],
        }),
      }),
      env,
    );
    expect(response.status).toBe(400);
    const memo = await db
      .prepare("SELECT title, content FROM memos WHERE id = ?")
      .bind("atomic-memo")
      .first<{ title: string; content: string }>();
    expect(memo).toEqual({ title: "atomic-memo", content: "atomic-memo" });
    expect(
      await env.MY_MEMO_FILES.head(stagedPayload.attachment.token),
    ).toBeNull();
  });

  it("更新時に未検証のサムネイルキーを削除しない", async () => {
    await addUser("unsafe-key-owner");
    await addMemo("unsafe-key-memo", "unsafe-key-owner");
    const protectedKey = "users/another-user/memos/memo-1/protected-thumbnail";
    await env.MY_MEMO_FILES.put(protectedKey, "protected");

    const ownerApp = appForUser("unsafe-key-owner");
    const stagedResponse = await ownerApp.fetch(
      new Request(
        "https://example.test/api/memos/unsafe-key-memo/edit-attachments",
        {
          method: "POST",
          headers: { "X-Edit-Id": "unsafe-key-request" },
          body: attachmentForm("unsafe.txt", "text/plain", "data"),
        },
      ),
      env,
    );
    const stagedPayload = (await stagedResponse.json()) as {
      attachment: {
        token: string;
        fileName: string;
        contentType: string;
        sizeBytes: number;
        thumbnailToken: string | null;
        thumbnailContentType: "image/webp" | null;
        thumbnailSizeBytes: number | null;
        etag: string;
      };
    };

    const response = await ownerApp.fetch(
      new Request("https://example.test/api/memos/unsafe-key-memo", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "更新しない",
          content: "更新しない",
          tags: [],
          deleteAttachmentIds: [],
          stagedAttachments: [
            {
              ...stagedPayload.attachment,
              contentType: "image/png",
              mediaWidth: 1,
              mediaHeight: 1,
              thumbnailToken: protectedKey,
              thumbnailContentType: "image/webp",
              thumbnailSizeBytes: 9,
            },
          ],
        }),
      }),
      env,
    );

    expect(response.status).toBe(400);
    expect(await env.MY_MEMO_FILES.head(protectedKey)).not.toBeNull();
    expect(
      await env.MY_MEMO_FILES.head(stagedPayload.attachment.token),
    ).toBeNull();
  });
});
