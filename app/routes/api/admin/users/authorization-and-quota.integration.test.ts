import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  currentUtcMonthStart,
  getAppDb,
  getEntitlement,
  getPlanUsage,
  getUsage,
  PLAN_METRICS,
} from "@/features/access-control/authorization";
import {
  insertMemoWithinQuota,
  withAiQuota,
} from "@/features/access-control/quota";
import usersRoute from "./index";

const db = env.MY_MEMO_D1;

async function run(sql: string, ...values: unknown[]) {
  return db
    .prepare(sql)
    .bind(...values)
    .run();
}

function consumeQuota(userId: string, kind: "summary" | "suggestion") {
  return withAiQuota(db, userId, async (reserve) => {
    const reservation = await reserve(kind);
    if (!reservation) return false;
    reservation.consume();
    return true;
  });
}

async function addPlan(
  id: string,
  memoLimit: number | null | undefined,
  aiLimit: number | null | undefined,
) {
  await run(
    "INSERT INTO plans (id, code, name, is_default, is_active) VALUES (?, ?, ?, 0, 1)",
    id,
    id,
    id,
  );
  if (memoLimit !== undefined) {
    await run(
      "INSERT INTO plan_limits (plan_id, metric, limit_value) VALUES (?, 'memo.total', ?)",
      id,
      memoLimit,
    );
  }
  if (aiLimit !== undefined) {
    await run(
      "INSERT INTO plan_limits (plan_id, metric, limit_value) VALUES (?, 'ai_summary.monthly', ?)",
      id,
      aiLimit,
    );
  }
}

async function addUser(
  id: string,
  options: { planId?: string; role?: "user" | "admin" } = {},
) {
  const now = Date.now();
  await run(
    `INSERT INTO user
      (id, name, email, email_verified, role, plan_id, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, ?, ?, ?)`,
    id,
    id,
    `${id}@example.com`,
    options.role ?? "user",
    options.planId ?? "free",
    now,
    now,
  );
}

async function memoCount(userId: string) {
  const row = await db
    .prepare("SELECT COUNT(*) AS count FROM memos WHERE user_id = ?")
    .bind(userId)
    .first<{ count: number }>();
  return Number(row?.count ?? 0);
}

beforeEach(async () => {
  await db.batch([
    db.prepare("DELETE FROM authorization_audit_logs"),
    db.prepare("DELETE FROM usage_counters"),
    db.prepare("DELETE FROM memo_attachments"),
    db.prepare("DELETE FROM memo_tags"),
    db.prepare("DELETE FROM memos"),
    db.prepare("DELETE FROM tags"),
    db.prepare("DELETE FROM categories"),
    db.prepare("DELETE FROM account"),
    db.prepare("DELETE FROM session"),
    db.prepare("DELETE FROM user"),
    db.prepare("DELETE FROM plan_limits WHERE plan_id <> 'free'"),
    db.prepare("DELETE FROM plans WHERE id <> 'free'"),
    db.prepare(
      "UPDATE plan_limits SET limit_value = 100 WHERE plan_id = 'free' AND metric = 'memo.total'",
    ),
    db.prepare(
      "UPDATE plan_limits SET limit_value = 10 WHERE plan_id = 'free' AND metric = 'ai_summary.monthly'",
    ),
    db.prepare(
      "UPDATE plan_limits SET limit_value = 30 WHERE plan_id = 'free' AND metric = 'ai_suggestion.monthly'",
    ),
    db.prepare(
      "UPDATE plan_limits SET limit_value = 524288000 WHERE plan_id = 'free' AND metric = 'attachment.storage_bytes'",
    ),
  ]);
});

describe("プラン設定", () => {
  it("利用量取得でゼロと無制限を区別し、必須上限が一つでも欠ければ設定不備とする", async () => {
    await addPlan("custom", 0, null);
    await run(
      "INSERT INTO plan_limits (plan_id, metric, limit_value) VALUES ('custom', 'ai_suggestion.monthly', 7), ('custom', 'attachment.storage_bytes', NULL)",
    );
    await addUser("custom-user", { planId: "custom" });
    const appDb = getAppDb(env);
    expect(await getPlanUsage(appDb, "custom-user")).toMatchObject({
      planCode: "custom",
      memo: { used: 0, limit: 0 },
      aiSummary: { used: 0, limit: null },
      aiSuggestion: { used: 0, limit: 7 },
      attachmentStorage: { used: 0, limit: null },
    });
    expect(await getPlanUsage(appDb, "missing-user")).toBeNull();

    for (const metric of Object.values(PLAN_METRICS)) {
      await run(
        "DELETE FROM plan_limits WHERE plan_id = 'custom' AND metric = ?",
        metric,
      );
      expect(await getPlanUsage(appDb, "custom-user")).toBeNull();
      await run(
        "INSERT INTO plan_limits (plan_id, metric, limit_value) VALUES ('custom', ?, NULL)",
        metric,
      );
    }
  });

  it("上限が未定義の機能は利用不可とし、NULLの上限は無制限として扱う", async () => {
    await addPlan("missing", undefined, 1);
    await addPlan("unlimited", null, null);
    await addUser("missing-user", { planId: "missing" });
    await addUser("unlimited-user", { planId: "unlimited" });
    const appDb = getAppDb(env);

    expect(
      await getEntitlement(appDb, "missing-user", PLAN_METRICS.memoTotal),
    ).toBeNull();
    expect(
      await getEntitlement(appDb, "unlimited-user", PLAN_METRICS.memoTotal),
    ).toMatchObject({ limit: null, planCode: "unlimited" });
  });
});

describe("使用量の集計と上限の適用", () => {
  it("現在の使用量を返し、UTC基準で前月のAI使用量を含めない", async () => {
    await addUser("usage-user");
    // 物理リセットはせず、period_startが現在月と一致する行だけを集計する。
    await run(
      "INSERT INTO memos (id, user_id, title, content) VALUES ('memo-1', 'usage-user', 't', 'c')",
    );
    await run(
      `INSERT INTO usage_counters (user_id, metric, period_start, used)
       VALUES ('usage-user', 'ai_summary.monthly', '2000-01-01', 99)`,
    );
    const appDb = getAppDb(env);

    expect(await getUsage(appDb, "usage-user", PLAN_METRICS.memoTotal)).toBe(1);
    expect(
      await getUsage(appDb, "usage-user", PLAN_METRICS.aiSummaryMonthly),
    ).toBe(0);
    expect(await getPlanUsage(appDb, "usage-user")).toMatchObject({
      planCode: "free",
      memo: { used: 1, limit: 100 },
      aiSummary: { used: 0, limit: 10 },
      aiSummaryPeriod: currentUtcMonthStart(),
    });
  });

  it("残り1件のときにメモを同時作成しても成功は1件だけになる", async () => {
    await addPlan("one-memo", 1, 10);
    await addUser("memo-user", { planId: "one-memo" });

    // 上限確認とINSERTが分離されていると、両方が成功する競合を再現する。
    const results = await Promise.all(
      ["a", "b"].map((id) =>
        insertMemoWithinQuota(db, {
          id,
          userId: "memo-user",
          title: id,
          content: id,
          url: null,
          categoryId: null,
          isAiSummary: 0,
        }),
      ),
    );

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await memoCount("memo-user")).toBe(1);
  });

  it("下位プラン変更後も既存メモを保持し、上限未満になるまで新規作成を止める", async () => {
    await addPlan("one-memo", 1, 10);
    await addPlan("unlimited", null, null);
    await addUser("memo-user", { planId: "unlimited" });
    for (const id of ["a", "b"]) {
      expect(
        await insertMemoWithinQuota(db, {
          id,
          userId: "memo-user",
          title: id,
          content: id,
          url: null,
          categoryId: null,
          isAiSummary: 0,
        }),
      ).toBe(true);
    }

    await run("UPDATE user SET plan_id = 'one-memo' WHERE id = 'memo-user'");
    expect(
      await insertMemoWithinQuota(db, {
        id: "c",
        userId: "memo-user",
        title: "c",
        content: "c",
        url: null,
        categoryId: null,
        isAiSummary: 0,
      }),
    ).toBe(false);

    await run("DELETE FROM memos WHERE id = 'a'");
    expect(await memoCount("memo-user")).toBe(1);
    await run("DELETE FROM memos WHERE id = 'b'");
    expect(
      await insertMemoWithinQuota(db, {
        id: "c",
        userId: "memo-user",
        title: "c",
        content: "c",
        url: null,
        categoryId: null,
        isAiSummary: 0,
      }),
    ).toBe(true);
  });

  it("AI要約を同時に予約しても月次の残り回数を超えて確保しない", async () => {
    await addPlan("two-ai", 100, 2);
    await addUser("ai-user", { planId: "two-ai" });

    // AI呼び出し前の予約処理が競合しても、利用枠を超えないことを保証する。
    const results = await Promise.all(
      Array.from({ length: 5 }, () => consumeQuota("ai-user", "summary")),
    );
    expect(results.filter(Boolean)).toHaveLength(2);

    const counter = await db
      .prepare(
        `SELECT used FROM usage_counters
         WHERE user_id = 'ai-user' AND metric = 'ai_summary.monthly' AND period_start = ?`,
      )
      .bind(currentUtcMonthStart())
      .first<{ used: number }>();
    expect(counter?.used).toBe(2);
  });

  it("AIサジェストを同時に予約しても独立した月次上限を超えない", async () => {
    await addUser("suggestion-user");
    await run(
      "UPDATE plan_limits SET limit_value = 2 WHERE plan_id = 'free' AND metric = 'ai_suggestion.monthly'",
    );

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        consumeQuota("suggestion-user", "suggestion"),
      ),
    );

    expect(results.filter(Boolean)).toHaveLength(2);
    expect(
      await getUsage(
        getAppDb(env),
        "suggestion-user",
        PLAN_METRICS.aiSuggestionMonthly,
      ),
    ).toBe(2);
  });

  it("AI要約の上限NULLは無制限とし、上限未定義なら予約を拒否する", async () => {
    await addPlan("unlimited", null, null);
    await addPlan("missing-ai", 100, undefined);
    await addUser("unlimited-user", { planId: "unlimited" });
    await addUser("missing-user", { planId: "missing-ai" });

    const reservations = await Promise.all(
      Array.from({ length: 12 }, () =>
        consumeQuota("unlimited-user", "summary"),
      ),
    );
    expect(reservations.every(Boolean)).toBe(true);
    expect(await consumeQuota("missing-user", "summary")).toBe(false);
  });

  it("月境界を越えて失敗しても予約した月だけを返却する", async () => {
    const userId = "month-boundary-user";
    await addUser(userId, { planId: "free" });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-07-31T23:59:59Z"));
      await withAiQuota(db, userId, async (reserve) => {
        expect(await reserve("summary")).not.toBeNull();
        vi.setSystemTime(new Date("2026-08-01T00:00:01Z"));
        expect(await reserve("suggestion")).not.toBeNull();
        expect(await consumeQuota(userId, "summary")).toBe(true);
      });
    } finally {
      vi.useRealTimers();
    }
    const counters = await db
      .prepare(
        "SELECT metric, period_start, used FROM usage_counters WHERE user_id = ? ORDER BY period_start, metric",
      )
      .bind(userId)
      .all();
    expect(counters.results).toEqual([
      { metric: "ai_suggestion.monthly", period_start: "2026-07-01", used: 0 },
      { metric: "ai_summary.monthly", period_start: "2026-07-01", used: 0 },
      { metric: "ai_summary.monthly", period_start: "2026-08-01", used: 1 },
    ]);
  });

  it("要約分を返せなくても分類分を戻して返却エラーを伝える", async () => {
    const userId = "release-failure";
    await addUser(userId, { planId: "free" });
    await run(`CREATE TRIGGER fail_summary_release BEFORE UPDATE ON usage_counters
 WHEN OLD.user_id = 'release-failure' AND OLD.metric = 'ai_summary.monthly' AND NEW.used < OLD.used
 BEGIN SELECT RAISE(ABORT, 'summary release failed'); END`);
    try {
      await expect(
        withAiQuota(db, userId, async (reserve) => {
          expect(await reserve("summary")).not.toBeNull();
          expect(await reserve("suggestion")).not.toBeNull();
        }),
      ).rejects.toThrow("summary release failed");
      expect(
        await db
          .prepare(
            "SELECT used FROM usage_counters WHERE user_id = ? AND metric = 'ai_suggestion.monthly'",
          )
          .bind(userId)
          .first(),
      ).toEqual({ used: 0 });
    } finally {
      await run("DROP TRIGGER fail_summary_release");
    }
  });
});

describe("管理者によるユーザー権限管理", () => {
  function adminApp(user: { id: string } | null) {
    const app = new Hono<{ Bindings: CloudflareBindings }>();
    app.use("*", async (c, next) => {
      c.set("user", user as never);
      c.set("session", null);
      await next();
    });
    app.route("/", usersRoute);
    return app;
  }

  function updateRequest(
    targetId: string,
    role: string,
    planId = "free",
    acceptJson = true,
  ) {
    return new Request(`https://example.test/${targetId}`, {
      method: "POST",
      headers: {
        ...(acceptJson ? { Accept: "application/json" } : {}),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ role, planId }),
    });
  }

  it("未認証ユーザーと一般ユーザーからの権限変更を拒否する", async () => {
    await addUser("member");
    await addUser("target");

    expect(
      (await adminApp(null).fetch(updateRequest("target", "admin"), env))
        .status,
    ).toBe(401);
    expect(
      (
        await adminApp({ id: "member" }).fetch(
          updateRequest("target", "admin"),
          env,
        )
      ).status,
    ).toBe(403);
  });

  it("権限とプランを変更し、変更前後の値を監査ログへ1件記録する", async () => {
    await addPlan("pro", 1000, 100);
    await addUser("actor", { role: "admin" });
    await addUser("target");

    const response = await adminApp({ id: "actor" }).fetch(
      updateRequest("target", "admin", "pro"),
      env,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });

    const target = await db
      .prepare("SELECT role, plan_id FROM user WHERE id = 'target'")
      .first<{ role: string; plan_id: string }>();
    const audit = await db
      .prepare(
        "SELECT actor_user_id, target_user_id, action, previous_value, current_value FROM authorization_audit_logs",
      )
      .first<Record<string, string>>();
    expect(target).toEqual({ role: "admin", plan_id: "pro" });
    expect(audit).toMatchObject({
      actor_user_id: "actor",
      target_user_id: "target",
      action: "user_access_changed",
      previous_value: JSON.stringify({ role: "user", planId: "free" }),
      current_value: JSON.stringify({ role: "admin", planId: "pro" }),
    });
  });

  it("成功時はAcceptヘッダーがなくてもJSONを返す", async () => {
    await addUser("actor", { role: "admin" });
    await addUser("target");

    const response = await adminApp({ id: "actor" }).fetch(
      updateRequest("target", "admin", "free", false),
      env,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(await response.json()).toEqual({ ok: true });
  });

  it("最後の管理者は降格させず、失敗した変更を監査ログに残さない", async () => {
    await addUser("only-admin", { role: "admin" });

    const response = await adminApp({ id: "only-admin" }).fetch(
      updateRequest("only-admin", "user"),
      env,
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "LAST_ADMIN" });
    expect(
      await db
        .prepare("SELECT role FROM user WHERE id = 'only-admin'")
        .first("role"),
    ).toBe("admin");
    expect(
      await db
        .prepare("SELECT COUNT(*) AS count FROM authorization_audit_logs")
        .first("count"),
    ).toBe(0);
  });
});
