import { createHmac, randomUUID } from "node:crypto";
import { createTestServer, type TestServer } from "@cloudflare/test-server";
import { test as base, expect } from "@playwright/test";
import { bindings } from "cf/config";

const secret = "my-memo-e2e-secret-at-least-32-characters";
const image = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
type Env = Cloudflare.Env;
type Fixtures = {
  appUrl: string;
  env: Env;
  ownerCookie: string;
  otherCookie: string;
  server: TestServer;
};
const sign = (token: string) =>
  `${token}.${createHmac("sha256", secret).update(token).digest("base64")}`;
const seedUser = async (env: Env, id: string) => {
  const now = Math.floor(Date.now() / 1000);
  const token = randomUUID();
  await env.MY_MEMO_D1.batch([
    env.MY_MEMO_D1.prepare(
      "INSERT INTO user (id,name,email,email_verified,role,banned,plan_id,created_at,updated_at) VALUES (?,?,?,1,'user',0,'free',?,?)",
    ).bind(id, id, `${id}@example.com`, now, now),
    env.MY_MEMO_D1.prepare(
      "INSERT INTO session (id,expires_at,token,created_at,updated_at,user_id) VALUES (?,?,?,?,?,?)",
    ).bind(randomUUID(), now + 3_600, token, now, now, id),
  ]);
  return sign(token);
};

const test = base.extend<Fixtures>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright requires fixture arguments to use object destructuring.
  server: async ({}, use) => {
    const server = createTestServer({
      workers: [
        {
          projectDir: ".",
          envOverrides: {
            // E2E からリモートの Workers AI に接続しない。
            AI: bindings.worker({ worker: "e2e-disabled-ai" }),
            BETTER_AUTH_URL: bindings.text("http://localhost"),
            BETTER_AUTH_SECRET: bindings.text(secret),
            GITHUB_CLIENT_ID: bindings.text("e2e-client"),
            GITHUB_CLIENT_SECRET: bindings.text("e2e-client-secret"),
          },
        },
        {
          miniflareConfig: {
            name: "e2e-disabled-ai",
            compatibilityDate: "2026-08-12",
            manifest: {
              mainModule: "index.js",
              modules: {
                "index.js": {
                  type: "esm",
                  contents:
                    'export default { fetch() { throw new Error("Workers AI is disabled in E2E"); } }',
                },
              },
            },
          },
        },
      ],
    });
    await use(server);
    await server.close();
  },
  appUrl: async ({ server }, use) => {
    const { url } = await server.listen();
    await server.getWorker().applyD1Migrations("MY_MEMO_D1");
    await use(url.origin);
  },
  env: async ({ server }, use) => use(await server.getWorker().getEnv<Env>()),
  ownerCookie: async ({ env }, use) => use(await seedUser(env, "owner")),
  otherCookie: async ({ env }, use) => use(await seedUser(env, "other")),
});

test.beforeEach(async ({ appUrl, ownerCookie, page }) => {
  await page.context().addCookies([
    {
      name: "better-auth.session_token",
      value: ownerCookie,
      url: appUrl,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await page.addInitScript(() => {
    localStorage.setItem("my-memo:legal-consent-at", new Date().toISOString());
    localStorage.setItem("my-memo.install-prompt-dismissed", "1");
  });
});

test.afterEach(async ({ server }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) server.debug();
});

test.setTimeout(60_000);

test("管理者を降格すると既存セッションでも管理画面と権限変更APIを利用できない", async ({
  appUrl,
  env,
  server,
  ownerCookie,
  otherCookie,
}) => {
  const db = env.MY_MEMO_D1;
  await db
    .prepare("UPDATE user SET role = 'admin' WHERE id IN ('owner','other')")
    .run();
  const headers = { Cookie: `better-auth.session_token=${ownerCookie}` };
  const changeRole = (cookie: string, role: string) =>
    server.fetch("/api/admin/users/owner", {
      method: "POST",
      headers: {
        Cookie: `better-auth.session_token=${cookie}`,
        Origin: appUrl,
      },
      body: new URLSearchParams({ role, planId: "free" }),
    });

  const allowed = await server.fetch("/admin/users", { headers });
  expect(allowed.status).toBe(200);
  expect(await allowed.text()).toContain("other@example.com");
  expect((await changeRole(otherCookie, "user")).status).toBe(200);

  const denied = await server.fetch("/admin/users", { headers });
  expect(denied.status).toBe(403);
  expect(await denied.text()).not.toContain("other@example.com");
  const update = await changeRole(ownerCookie, "admin");
  expect(update.status).toBe(403);
  expect(await update.json()).toEqual({ code: "FORBIDDEN" });
  expect(
    await db.prepare("SELECT role FROM user WHERE id = 'owner'").first(),
  ).toEqual({ role: "user" });
});

async function expectLoginRequired(server: TestServer, cookie: string) {
  for (const [path, status] of [
    ["/", 307],
    ["/api/attachments/quota", 302],
  ] as const) {
    const response = await server.fetch(path, {
      headers: { Cookie: cookie },
      redirect: "manual",
    });
    expect(response.status, path).toBe(status);
    expect(response.headers.get("Location"), path).toBe("/login");
  }
}

test("期限切れのセッションではメモ一覧と添付容量APIにアクセスできない", async ({
  server,
  env,
  ownerCookie,
}) => {
  const cookie = `better-auth.session_token=${ownerCookie}`;
  const quota = await server.fetch("/api/attachments/quota", {
    headers: { Cookie: cookie },
  });
  expect(quota.status).toBe(200);
  await env.MY_MEMO_D1.prepare(
    "UPDATE session SET expires_at = unixepoch() - 60 WHERE user_id = 'owner'",
  ).run();
  await expectLoginRequired(server, cookie);
});

test("メモ一覧のページ番号を切り替えると先頭に戻る", async ({
  env,
  page,
  appUrl,
}) => {
  await env.MY_MEMO_D1.prepare(
    `WITH RECURSIVE pages(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM pages WHERE n < 45)
     INSERT INTO memos (id,user_id,title) SELECT 'memo-' || n,'owner','メモ ' || n FROM pages`,
  ).run();
  await page.goto(appUrl);
  const pagination = page.getByRole("navigation", { name: "メモ一覧のページ" });
  const scrollY = () => page.evaluate(() => window.scrollY);
  const next = pagination.getByRole("link", { name: "次のページ" });
  await next.scrollIntoViewIfNeeded();
  expect(await scrollY()).toBeGreaterThan(0);
  await next.click();
  await expect(page).toHaveURL(`${appUrl}/?page=2`);
  await expect.poll(scrollY).toBe(0);

  const previous = pagination.getByRole("link", { name: "前のページ" });
  await previous.scrollIntoViewIfNeeded();
  expect(await scrollY()).toBeGreaterThan(0);
  await previous.click();
  await expect(page).toHaveURL(`${appUrl}/`);
  await expect.poll(scrollY).toBe(0);
});

test("アカウントメニューから設定へ移動するとメニューを閉じる", async ({
  page,
  appUrl,
}) => {
  await page.goto(appUrl);
  await page.getByRole("button", { name: "ユーザーメニューを開く" }).click();
  const settings = page.getByRole("link", { name: "設定", exact: true });
  await settings.click();
  await expect(
    page.getByRole("heading", { name: "アカウント", exact: true }),
  ).toBeVisible();
  await expect(settings).toBeHidden();
});

test("メモ一覧の絞り込み候補がカテゴリーのタブを覆わない", async ({
  env,
  page,
  appUrl,
}) => {
  await env.MY_MEMO_D1.prepare(
    `WITH RECURSIVE pages(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM pages WHERE n < 12)
     INSERT INTO memos (id,user_id,title) SELECT 'memo-' || n,'owner','メモ ' || n FROM pages`,
  ).run();
  await page.setViewportSize({
    width: page.viewportSize()?.width ?? 800,
    height: 440,
  });
  await page.goto(appUrl);
  await page.getByText("並べ替え・絞り込み").click();
  const select = page.getByRole("combobox", { name: "種類" });
  const tabs = page.getByRole("navigation", { name: "メモのカテゴリー" });
  await select.evaluate(async (element) => {
    const animations =
      element.closest("details")?.getAnimations({ subtree: true }) ?? [];
    await Promise.allSettled(animations.map((animation) => animation.finished));
  });
  await expect
    .poll(() =>
      select.evaluate(async (element) => {
        window.scrollBy(0, element.getBoundingClientRect().top - 165);
        await new Promise(requestAnimationFrame);
        return Math.abs(element.getBoundingClientRect().top - 165);
      }),
    )
    .toBeLessThan(2);
  await select.click();
  const option = select.getByRole("option", { name: "通常メモ", exact: true });
  await expect(option).toBeVisible();
  const firstOption = select.getByRole("option", {
    name: "指定なし",
    exact: true,
  });
  const selectBounds = await select.boundingBox();
  const optionBounds = await firstOption.boundingBox();
  if (!selectBounds || !optionBounds)
    throw new Error("絞り込み欄と選択肢が表示されていません。");
  expect(optionBounds.x).toBeGreaterThanOrEqual(selectBounds.x);
  expect(optionBounds.x + optionBounds.width).toBeLessThanOrEqual(
    selectBounds.x + selectBounds.width + 1,
  );
  expect(optionBounds.y - selectBounds.y - selectBounds.height).toBeLessThan(
    32,
  );
  expect(optionBounds.y).toBeGreaterThanOrEqual(
    selectBounds.y + selectBounds.height,
  );
  const tabBounds = await tabs.boundingBox();
  if (!tabBounds) throw new Error("カテゴリーのタブが表示されていません。");
  await expect
    .poll(async () => (await firstOption.boundingBox())?.y ?? -1)
    .toBeGreaterThanOrEqual(tabBounds.y + tabBounds.height);
  await select.evaluate((element, categoryTop) => {
    window.scrollBy(0, element.getBoundingClientRect().top - categoryTop + 36);
  }, tabBounds.y);
  await expect
    .poll(
      async () => (await select.boundingBox())?.y ?? Number.POSITIVE_INFINITY,
    )
    .toBeLessThan(tabBounds.y);
  await expect
    .poll(async () => (await firstOption.boundingBox())?.y ?? -1)
    .toBeGreaterThanOrEqual(tabBounds.y + tabBounds.height);
  await expect
    .poll(
      async () =>
        (await firstOption.boundingBox())?.y ?? Number.POSITIVE_INFINITY,
    )
    .toBeLessThan(tabBounds.y + tabBounds.height + 32);
  const categoryReceivesPointer = await tabs.evaluate(
    (element, x) => {
      const { top, height } = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(x, top + height / 2));
    },
    selectBounds.x + selectBounds.width / 2,
  );
  expect(categoryReceivesPointer).toBe(true);
  await option.click();
  await expect(page).toHaveURL(`${appUrl}/?type=normal`);

  await test.step("残りの種類に切り替え、絞り込みを解除できる", async () => {
    for (const [name, path] of [
      ["リンク付きメモ", "/?type=link"],
      ["AI要約メモ", "/?type=ai"],
      ["指定なし", "/"],
    ]) {
      await select.click();
      await select.getByRole("option", { name, exact: true }).click();
      await expect(page).toHaveURL(`${appUrl}${path}`);
    }
  });
});

test("画面下の添付ファイル絞り込みでも複数の候補を表示して選べる", async ({
  page,
  appUrl,
}) => {
  await page.goto(appUrl);
  await page.getByText("並べ替え・絞り込み").click();
  const select = page.getByRole("combobox", { name: "添付ファイル" });
  const bounds = await select.boundingBox();
  if (!bounds) throw new Error("絞り込み欄が表示されていません。");
  await page.setViewportSize({
    width: page.viewportSize()?.width ?? 800,
    height: Math.ceil(bounds.y + bounds.height + 45),
  });
  await select.click();
  await expect(
    select.getByRole("option", { name: "指定なし", exact: true }),
  ).toBeInViewport({ ratio: 0.99 });
  await expect(
    select.getByRole("option", { name: "あり", exact: true }),
  ).toBeInViewport({ ratio: 0.99 });
  await select.getByRole("option", { name: "なし", exact: true }).click();
  await expect(page).toHaveURL(`${appUrl}/?attachment=without`);
});

test("カテゴリータブはスクロールできる端に応じて表示を変える", async ({
  env,
  page,
  appUrl,
}) => {
  await env.MY_MEMO_D1.prepare(
    `WITH RECURSIVE tabs(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM tabs WHERE n < 12)
     INSERT INTO categories (id,user_id,name,sort_order)
     SELECT 'tab-' || n, 'owner', '長いカテゴリー名 ' || n, n FROM tabs`,
  ).run();
  await page.goto(appUrl);
  const tabs = page.getByRole("navigation", { name: "メモのカテゴリー" });
  const paintedEdges = async () => {
    // 縞模様を下地にして、端で色の差が小さくなるかを測る。
    const screenshot = await tabs.screenshot({
      scale: "css",
      style: `
        [aria-label="メモのカテゴリー"] {
          background: repeating-linear-gradient(black 0 4px, white 4px 8px) !important;
        }
      `,
    });
    return page.evaluate(async (png) => {
      const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes]));
      const { width, height } = bitmap;
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("端の表示を読み取れません。");
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
      const contrast = (x: number) => {
        const pixels = context.getImageData(x, 0, 1, height).data;
        const lightness = Array.from(
          { length: height },
          (_, y) => pixels[y * 4],
        );
        lightness.sort((a, b) => a - b);
        return (
          lightness[Math.floor(height * 0.75)] -
          lightness[Math.floor(height * 0.25)]
        );
      };
      const center = contrast(Math.floor(width / 2));
      if (center < 192)
        throw new Error("タブ中央の測定用背景が表示されていません。");
      return {
        left: contrast(2) < center - 32,
        right: contrast(width - 3) < center - 32,
      };
    }, screenshot.toString("base64"));
  };
  const scrollTo = (fraction: number) =>
    tabs.evaluate(async (element, fraction) => {
      element.scrollTo({
        left: (element.scrollWidth - element.clientWidth) * fraction,
        behavior: "instant",
      });
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    }, fraction);
  await expect
    .poll(() =>
      tabs.evaluate((element) => element.scrollWidth - element.clientWidth),
    )
    .toBeGreaterThan(0);
  await scrollTo(0);
  await expect.poll(paintedEdges).toEqual({ left: false, right: true });

  await scrollTo(0.5);
  await expect.poll(paintedEdges).toEqual({ left: true, right: true });

  await scrollTo(1);
  await expect.poll(paintedEdges).toEqual({ left: true, right: false });
});

test("SSRとRSCの所有者分離を維持し、nonce付きCSPで内部遷移できる", async ({
  browser,
  env,
  page,
  server,
  appUrl,
  ownerCookie,
  otherCookie,
  isMobile,
}) => {
  await env.MY_MEMO_D1.batch([
    env.MY_MEMO_D1.prepare(
      "INSERT INTO memos (id,user_id,title,content) VALUES ('owner-ssr','owner','所有者だけのメモ','サーバーで描画する本文')",
    ),
    env.MY_MEMO_D1.prepare(
      "INSERT INTO memos (id,user_id,title,content) VALUES ('other-ssr','other','別所有者のメモ','別所有者の本文')",
    ),
  ]);
  const cookie = (token: string) => ({
    Cookie: `better-auth.session_token=${token}`,
  });
  if (!isMobile) {
    const anonymous = await server.fetch("/", { redirect: "manual" });
    expect(anonymous.status).toBe(307);
    expect(anonymous.headers.get("Location")).toBe("/login");
    const denied = await server.fetch("/admin/users", {
      headers: cookie(ownerCookie),
    });
    expect(denied.status).toBe(403);
    const deniedBody = await denied.text();
    expect(deniedBody).toContain("このページを表示する権限がありません。");
    expect(deniedBody).not.toContain("owner@example.com");
    await env.MY_MEMO_D1.prepare(
      "UPDATE user SET role = 'admin' WHERE id = 'other'",
    ).run();
    const allowed = await server.fetch("/admin/users", {
      headers: cookie(otherCookie),
    });
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toContain("owner@example.com");
    const inaccessibleMemo = await server.fetch("/memos/other-ssr/edit", {
      headers: cookie(ownerCookie),
    });
    expect(inaccessibleMemo.status).toBe(404);
    expect(await inaccessibleMemo.text()).toContain("ページが見つかりません");
    const response = await server.fetch("/", { headers: cookie(ownerCookie) });
    const html = await response.text();
    expect(html).toContain("サーバーで描画する本文");
    expect(html).not.toContain("別所有者の本文");
    const nonce = response.headers
      .get("Content-Security-Policy")
      ?.match(/'nonce-([^']+)'/)?.[1];
    expect(nonce).toBeTruthy();
    expect(html).toContain(`nonce="${nonce}"`);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");

    await test.step("JavaScriptが無効な場合は案内だけを表示する", async () => {
      const context = await browser.newContext({
        javaScriptEnabled: false,
        storageState: await page.context().storageState(),
      });
      try {
        const withoutScripts = await context.newPage();
        await withoutScripts.goto(appUrl);
        await expect(
          withoutScripts
            .getByRole("alert")
            .filter({ hasText: "JavaScript が必要" }),
        ).toBeVisible();
        const memo = withoutScripts.getByText("サーバーで描画する本文", {
          exact: true,
        });
        await expect(memo).toHaveCount(1);
        await expect(memo).toBeHidden();
      } finally {
        await context.close();
      }
    });
    await page.emulateMedia({ colorScheme: "light" });
    await page.addInitScript(() => {
      localStorage.setItem("my-memo.theme", "dark");
      const observeTheme = () => {
        if (
          document.documentElement &&
          getComputedStyle(document.documentElement).colorScheme === "dark"
        ) {
          Reflect.set(window, "savedThemeAppliedAt", performance.now());
          return;
        }
        requestAnimationFrame(observeTheme);
      };
      requestAnimationFrame(observeTheme);
    });
  }
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript(() => {
    const violations: string[] = [];
    Reflect.set(window, "migrationCspViolations", violations);
    window.addEventListener("securitypolicyviolation", (event) =>
      violations.push(event.effectiveDirective),
    );
  });
  const rscRequests: string[] = [];
  page.on("response", (res) => {
    if (new URL(res.url()).pathname.startsWith("/RSC/"))
      rscRequests.push(res.url());
  });
  await page.goto(`${appUrl}/`);
  if (!isMobile) {
    await expect(page.getByText("JavaScript が必要")).toBeHidden();
    await test.step("保存済みテーマを最初の描画までに適用する", async () => {
      await expect
        .poll(() =>
          page.evaluate(() => {
            const appliedAt = Reflect.get(window, "savedThemeAppliedAt");
            const firstPaint = performance.getEntriesByName("first-paint")[0];
            return (
              typeof appliedAt === "number" &&
              firstPaint !== undefined &&
              appliedAt <= firstPaint.startTime
            );
          }),
        )
        .toBe(true);
    });
    await test.step("Service Workerが登録され、このページを制御する", async () => {
      await expect
        .poll(() =>
          page.evaluate(() => navigator.serviceWorker.controller !== null),
        )
        .toBe(true);
    });
  }
  await expect(
    page.getByRole("heading", { name: "所有者だけのメモ" }),
  ).toBeVisible();
  await page.evaluate(() => {
    Object.assign(window, { migrationDocument: "preserved" });
  });
  let resumeNavigation = () => {};
  const navigationGate = new Promise<void>((resolve) => {
    resumeNavigation = resolve;
  });
  await page.route("**/RSC/**", async (route) => {
    if (route.request().url().includes("owner-ssr")) await navigationGate;
    await route.continue();
  });
  const navigationRequest = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return (
      url.pathname.startsWith("/RSC/") && url.pathname.includes("owner-ssr")
    );
  });
  try {
    await page.getByRole("link", { name: "編集", exact: true }).click();
    await navigationRequest;
    await expect(
      page.getByRole("heading", { name: "所有者だけのメモ" }),
    ).toBeVisible();
    await expect(page).toHaveURL(`${appUrl}/`);
    await expect(
      page.getByRole("textbox", { name: "タイトル", exact: true }),
    ).not.toBeVisible();
  } finally {
    resumeNavigation();
  }
  await expect(
    page.getByRole("textbox", { name: "タイトル", exact: true }),
  ).toHaveValue("所有者だけのメモ");
  expect(
    await page.evaluate(() => Reflect.get(window, "migrationDocument")),
  ).toBe("preserved");
  const rsc = rscRequests.find((url) => url.includes("owner-ssr"));
  expect(rsc).toBeTruthy();
  const rscPath =
    new URL(rsc as string).pathname + new URL(rsc as string).search;
  if (!isMobile) {
    const ownerRsc = await server.fetch(rscPath, {
      headers: cookie(ownerCookie),
    });
    expect(ownerRsc.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await ownerRsc.text()).toContain("所有者だけのメモ");
    for (const headers of [cookie(otherCookie), {}]) {
      const result = await server.fetch(rscPath, { headers });
      expect(await result.text()).not.toContain("所有者だけのメモ");
    }
    await Promise.all(
      Array.from({ length: 6 }, async (_, index) => {
        const owner = index % 2 === 0;
        const result = await server.fetch("/", {
          headers: cookie(owner ? ownerCookie : otherCookie),
        });
        const body = await result.text();
        expect(body).toContain(
          owner ? "サーバーで描画する本文" : "別所有者の本文",
        );
        expect(body).not.toContain(
          owner ? "別所有者の本文" : "サーバーで描画する本文",
        );
      }),
    );
  }
  await page.getByRole("link", { name: "My Memo", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "所有者だけのメモ" }),
  ).toBeVisible();
  await page.goBack();
  await expect(
    page.getByRole("textbox", { name: "タイトル", exact: true }),
  ).toHaveValue("所有者だけのメモ");
  expect(pageErrors).toEqual([]);
  expect(
    await page.evaluate(() => Reflect.get(window, "migrationCspViolations")),
  ).toEqual([]);
});

test("未保存編集では内部リンクと履歴移動の取り消しを保持し、保存後は確認せず戻る", async ({
  env,
  page,
  appUrl,
}) => {
  await env.MY_MEMO_D1.prepare(
    "INSERT INTO memos (id,user_id,title,content) VALUES ('dirty-memo','owner','離脱確認のメモ','保存済みの本文')",
  ).run();
  await page.goto(`${appUrl}/`);
  await page.getByRole("link", { name: "編集", exact: true }).click();
  const title = page.getByRole("textbox", { name: "タイトル", exact: true });
  await expect(title).toHaveValue("離脱確認のメモ");
  const editUrl = page.url();
  await page.getByRole("link", { name: "My Memo", exact: true }).click();
  await expect(page).toHaveURL(`${appUrl}/`);
  await page.goBack();
  await expect(page).toHaveURL(editUrl);
  await title.fill("未保存のタイトル");
  const dismissConfirmation = () =>
    new Promise<void>((resolve) => {
      page.once("dialog", async (dialog) => {
        expect(dialog.type()).toBe("confirm");
        await dialog.dismiss();
        resolve();
      });
    });
  let dismissed = dismissConfirmation();
  await page.getByRole("link", { name: "My Memo", exact: true }).click();
  await dismissed;
  await expect(page).toHaveURL(editUrl);
  await expect(title).toHaveValue("未保存のタイトル");

  for (const direction of ["back", "forward", "back"] as const) {
    dismissed = dismissConfirmation();
    await page.evaluate((direction) => history[direction](), direction);
    await dismissed;
    await expect(page).toHaveURL(editUrl);
    await expect(title).toHaveValue("未保存のタイトル");
  }

  page.once("dialog", (dialog) => dialog.accept());
  await page.evaluate(() => history.back());
  await expect(page).toHaveURL(`${appUrl}/`);
  await expect(
    page.getByRole("heading", { name: "離脱確認のメモ", exact: true }),
  ).toBeVisible();
  await page.goForward();
  await expect(title).toHaveValue("離脱確認のメモ");
  await title.fill("保存するタイトル");

  const unexpectedDialogs: string[] = [];
  page.on("dialog", async (dialog) => {
    unexpectedDialogs.push(dialog.message());
    await dialog.dismiss();
  });
  await page.getByRole("button", { name: "更新", exact: true }).click();
  await expect(page).toHaveURL(`${appUrl}/`);
  await expect(
    page.getByRole("heading", { name: "保存するタイトル", exact: true }),
  ).toBeVisible();
  expect(unexpectedDialogs).toEqual([]);
});

test("設定内の遷移で現在地を更新し、モバイルメニューを閉じる", async ({
  page,
  appUrl,
  isMobile,
}) => {
  await page.goto(`${appUrl}/settings/categories`);
  await page.evaluate(() =>
    Object.assign(window, { settingsDocument: "preserved" }),
  );
  if (isMobile) await page.getByLabel("設定メニューを開く").click();
  await page
    .getByRole("navigation", { name: "設定", exact: true })
    .getByRole("link", { name: "タグ", exact: true })
    .click();
  await expect(page).toHaveURL(`${appUrl}/settings/tags`);
  await expect(
    page.getByRole("heading", { name: "タグ", exact: true }),
  ).toBeVisible();
  await expect(page.locator("#settings-drawer")).not.toBeChecked();
  if (isMobile) await page.getByLabel("設定メニューを開く").click();
  const menu = page.getByRole("navigation", { name: "設定", exact: true });
  await expect(
    menu.getByRole("link", { name: "タグ", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await expect(
    menu.getByRole("link", { name: "カテゴリー", exact: true }),
  ).not.toHaveAttribute("aria-current", "page");
  await menu.getByRole("link", { name: "カテゴリー", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "カテゴリー", exact: true }),
  ).toBeVisible();
  await expect(page.locator("#settings-drawer")).not.toBeChecked();
  expect(
    await page.evaluate(() => Reflect.get(window, "settingsDocument")),
  ).toBe("preserved");
});

test("退会処理中の画面制限はHTTPとRSC遷移の両方で適用する", async ({
  env,
  page,
  server,
  appUrl,
  ownerCookie,
  isMobile,
}) => {
  await env.MY_MEMO_D1.prepare(
    "INSERT INTO memos (id,user_id,title,content) VALUES ('deleting-memo','owner','退会制限の対象','本文')",
  ).run();
  await page.goto(`${appUrl}/`);
  await expect(
    page.getByRole("heading", { name: "退会制限の対象" }),
  ).toBeVisible();
  await env.MY_MEMO_D1.prepare(
    "INSERT INTO account_deletion_requests (id,user_id,receipt_hash,status) VALUES ('deleting','owner','receipt-hash','failed')",
  ).run();
  if (!isMobile) {
    const response = await server.fetch("/", {
      headers: { Cookie: `better-auth.session_token=${ownerCookie}` },
      redirect: "manual",
    });
    expect(response.status).toBe(307);
    expect(response.headers.get("Location")).toBe("/settings/account");
  }
  await page.getByRole("link", { name: "編集", exact: true }).click();
  await expect(page).toHaveURL(`${appUrl}/settings/account`);
  await expect(
    page.getByRole("heading", { name: "退会制限の対象" }),
  ).not.toBeVisible();
});

test("タグ保存後はRSCで再取得し、絞り込み結果と候補へ反映する", async ({
  env,
  page,
  appUrl,
}) => {
  await env.MY_MEMO_D1.prepare(
    "INSERT INTO memos (id,user_id,title,content) VALUES ('tag-refresh','owner','タグ更新対象','本文')",
  ).run();
  await page.goto(`${appUrl}/`);
  await expect(async () => {
    await page
      .getByRole("button", { name: "タグを編集: タグ更新対象" })
      .click();
    await expect(page.getByRole("dialog")).toBeVisible();
  }).toPass();
  await page.getByRole("dialog").getByRole("combobox").fill("新しいタグ");
  await page
    .getByRole("option", { name: "#新しいタグを新しいタグとして追加" })
    .click();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(
    page.getByRole("link", { name: "#新しいタグ", exact: true }),
  ).toBeVisible();
  await page.getByRole("link", { name: "#新しいタグ", exact: true }).click();
  await expect(page).toHaveURL(/\?tag=/);
  await expect(
    page.getByRole("link", { name: "編集", exact: true }),
  ).toHaveAttribute("href", /returnTo=%2F%3Ftag%3D/);
  await page.getByRole("button", { name: "タグを編集: タグ更新対象" }).click();
  await page.getByRole("button", { name: "新しいタグを外す" }).click();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(
    page.getByText("条件に一致するメモはありません。"),
  ).toBeVisible();
});

test("テキスト共有は本文をURLへ出さず受付から作成画面へ復元する", async ({
  page,
  appUrl,
}) => {
  await page.goto(`${appUrl}/`);
  await page.evaluate(() => {
    const form = document.createElement("form");
    form.action = "/share";
    form.method = "post";
    for (const [name, value] of Object.entries({
      title: "共有タイトル",
      text: '<script>alert("共有本文")</script>',
    })) {
      const input = document.createElement("input");
      input.name = name;
      input.value = value;
      form.appendChild(input);
    }
    document.body.appendChild(form);
    form.submit();
  });
  await expect(page).toHaveURL(/\/memos\/create\?shared=1$/);
  await expect(
    page.getByRole("textbox", { name: "タイトル", exact: true }),
  ).toHaveValue("共有タイトル");
  await expect(
    page.getByRole("textbox", { name: "本文", exact: true }),
  ).toHaveValue('<script>alert("共有本文")</script>');
  expect(page.url()).not.toContain("共有本文");
});

test("一括入力で失敗行だけ再試行し、全件保存後にトップへ戻る", async ({
  env,
  page,
  appUrl,
}) => {
  await env.MY_MEMO_D1.prepare(
    "INSERT INTO categories (id,user_id,name) VALUES ('bulk-work','owner','仕事')",
  ).run();
  await page.goto(`${appUrl}/`);
  await page
    .getByRole("button", { name: "作成メニューを開く", exact: true })
    .click();
  await page.getByRole("link", { name: "メモを一括作成", exact: true }).click();
  const first = page.getByRole("row", { name: "メモ1", exact: true });
  await first.getByLabel("タイトル（必須）").fill("移行メモ1");
  await first.getByLabel("タイトル（必須）").press("Tab");
  await expect(first.getByLabel("本文", { exact: true })).toBeFocused();
  await page.keyboard.type("元のメモ本文");
  await first
    .getByLabel("カテゴリー", { exact: true })
    .selectOption("bulk-work");
  await first
    .getByRole("combobox", { name: "タグ", exact: true })
    .fill("移行タグ");
  await first
    .getByRole("option", {
      name: "#移行タグを新しいタグとして追加",
      exact: true,
    })
    .click();
  await page.getByRole("button", { name: "行を追加", exact: true }).click();
  const second = page.getByRole("row", { name: "メモ2", exact: true });
  await second.getByLabel("本文", { exact: true }).fill("未保存の本文");
  await page.getByRole("button", { name: "まとめて保存", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(
    "メモ2: タイトルを入力してください",
  );
  await expect(first.getByLabel("タイトル（必須）")).toBeDisabled();
  await expect(second.getByLabel("本文", { exact: true })).toHaveValue(
    "未保存の本文",
  );
  await second.getByLabel("タイトル（必須）").fill("移行メモ2");
  await page.getByRole("button", { name: "まとめて保存", exact: true }).click();
  await expect(page).toHaveURL(`${appUrl}/`);
  expect(
    await env.MY_MEMO_D1.prepare(
      "SELECT COUNT(*) AS count FROM memos WHERE user_id='owner'",
    ).first(),
  ).toEqual({ count: 2 });
  expect(
    await env.MY_MEMO_D1.prepare(
      "SELECT COUNT(*) AS count FROM memo_tags mt JOIN tags t ON t.id=mt.tag_id WHERE t.user_id='owner' AND t.name='移行タグ'",
    ).first(),
  ).toEqual({ count: 1 });
  await page.goto(`${appUrl}/memos/create/bulk`);
  await expect(first.getByLabel("タイトル（必須）")).toHaveValue("");
  await expect(second).toHaveCount(0);
});

test("一括入力のタグ候補は狭い画面でも全候補を選択できる", async ({
  env,
  page,
  appUrl,
}) => {
  await env.MY_MEMO_D1.prepare(
    "INSERT INTO memos (id,user_id,title) VALUES ('suggestions','owner','候補の元メモ')",
  ).run();
  const statements = [];
  for (let index = 0; index < 10; index++) {
    const id = `suggestion-${index}`;
    statements.push(
      env.MY_MEMO_D1.prepare(
        "INSERT INTO tags (id,user_id,name) VALUES (?,'owner',?)",
      ).bind(id, `候補${index}`),
    );
    statements.push(
      env.MY_MEMO_D1.prepare(
        "INSERT INTO memo_tags (memo_id,tag_id) VALUES ('suggestions',?)",
      ).bind(id),
    );
  }
  await env.MY_MEMO_D1.batch(statements);
  const width = page.viewportSize()?.width ?? 1059;
  await page.setViewportSize({ width, height: 700 });
  await page.goto(`${appUrl}/memos/create/bulk`);
  const firstInput = page.getByRole("combobox", { name: "タグ", exact: true });
  const menu = page.getByRole("listbox");
  await firstInput.click();
  await expect(menu).toBeVisible();
  const firstInputBounds = await firstInput.boundingBox();
  if (!firstInputBounds) throw new Error("タグ入力が表示されていません。");
  await expect
    .poll(async () => (await menu.boundingBox())?.y ?? -1)
    .toBeGreaterThanOrEqual(firstInputBounds.y + firstInputBounds.height);
  await firstInput.blur();
  await expect(menu).toBeHidden();

  await page.setViewportSize({ width, height: 400 });
  for (let index = 1; index < 10; index++)
    await page.getByRole("button", { name: "行を追加", exact: true }).click();
  const lowerRow = page.getByRole("row", { name: "メモ8", exact: true });
  const input = lowerRow.getByRole("combobox", { name: "タグ", exact: true });
  await input.evaluate((element) => {
    window.scrollBy(
      0,
      element.getBoundingClientRect().bottom - innerHeight + 144,
    );
  });
  await input.click();
  await expect(menu).toBeVisible();
  const bounds = await menu.boundingBox();
  const inputBounds = await input.boundingBox();
  if (!bounds || !inputBounds)
    throw new Error("タグ入力と候補が表示されていません。");
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(inputBounds.y);
  const first = await menu
    .getByRole("option", { name: "#候補0", exact: true })
    .boundingBox();
  const second = await menu
    .getByRole("option", { name: "#候補1", exact: true })
    .boundingBox();
  if (!first || !second) throw new Error("タグ候補が表示されていません。");
  expect(second.x).toBeCloseTo(first.x);
  expect(second.y).toBeGreaterThanOrEqual(first.y + first.height);
  expect(bounds.height).toBeGreaterThanOrEqual(144);
  await page.getByRole("option", { name: "#候補9", exact: true }).click();
  await expect(
    lowerRow.getByRole("button", { name: "候補9を外す", exact: true }),
  ).toBeVisible();
});

test("GitHub認証で新規・再ログイン・ログアウト・不正stateを処理する", async ({
  env,
  page,
  server,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium-desktop");
  await page.context().clearCookies();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url === "https://github.com/login/oauth/access_token") {
      return Response.json({
        access_token: "fixed-token",
        token_type: "bearer",
        scope: "read:user,user:email",
      });
    }
    if (request.url === "https://api.github.com/user") {
      return Response.json({
        id: 12345,
        login: "octocat",
        name: "Octo Cat",
        email: null,
        avatar_url: "https://example.test/avatar.png",
      });
    }
    if (request.url === "https://api.github.com/user/emails") {
      return Response.json([
        { email: "octocat@example.com", primary: true, verified: true },
      ]);
    }
    throw new Error(`未定義の外部通信です: ${request.method} ${request.url}`);
  };

  const startLogin = async () => {
    const response = await server.fetch("/api/auth/sign-in/social", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
      },
      body: JSON.stringify({ provider: "github", callbackURL: "/" }),
    });
    expect(response.status).toBe(200);
    const { url } = (await response.json()) as { url: string };
    return {
      state: new URL(url).searchParams.get("state"),
      cookie: response.headers
        .getSetCookie()
        .map((value) => value.split(";", 1)[0])
        .join("; "),
    };
  };
  const finishLogin = (state: string | null, cookie: string) =>
    server.fetch(`/api/auth/callback/github?code=fixed-code&state=${state}`, {
      headers: { Cookie: cookie },
      redirect: "manual",
    });

  try {
    const first = await startLogin();
    const callback = await finishLogin(first.state, first.cookie);
    expect(callback.status).toBe(302);
    expect(
      await env.MY_MEMO_D1.prepare(
        "SELECT name,email,plan_id FROM user WHERE email=?",
      )
        .bind("octocat@example.com")
        .first(),
    ).toEqual({
      name: "Octo Cat",
      email: "octocat@example.com",
      plan_id: "free",
    });
    expect(
      await env.MY_MEMO_D1.prepare(
        "SELECT COUNT(*) AS count FROM account WHERE provider_id='github'",
      ).first(),
    ).toEqual({ count: 1 });

    const sessionCookie = callback.headers
      .getSetCookie()
      .map((value) => value.split(";", 1)[0])
      .join("; ");
    const quota = await server.fetch("/api/attachments/quota", {
      headers: { Cookie: sessionCookie },
    });
    expect(quota.status).toBe(200);
    const logout = await server.fetch("/api/auth/sign-out", {
      method: "POST",
      headers: {
        Cookie: sessionCookie,
        Origin: "http://localhost",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(logout.status).toBe(200);
    expect(
      await env.MY_MEMO_D1.prepare(
        "SELECT COUNT(*) AS count FROM session WHERE user_id=(SELECT id FROM user WHERE email=?)",
      )
        .bind("octocat@example.com")
        .first(),
    ).toEqual({ count: 0 });

    await expectLoginRequired(server, sessionCookie);
    const second = await startLogin();
    expect((await finishLogin(second.state, second.cookie)).status).toBe(302);
    expect(
      await env.MY_MEMO_D1.prepare(
        "SELECT COUNT(*) AS count FROM user WHERE email=?",
      )
        .bind("octocat@example.com")
        .first(),
    ).toEqual({ count: 1 });
    expect(
      (await finishLogin("invalid", "")).headers.get("location"),
    ).toContain("error=state_mismatch");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("カテゴリー付きメモと添付を作成・再表示・編集・削除できる", async ({
  appUrl,
  env,
  otherCookie,
  ownerCookie,
  page,
  server,
}) => {
  await page.goto(`${appUrl}/settings/categories`);
  await page.getByLabel("カテゴリー名").fill("仕事");
  await page.getByRole("button", { name: "追加" }).click();
  await expect(page.getByRole("link", { name: "仕事" }).last()).toBeVisible();
  await page.goto(`${appUrl}/memos/create`);
  await page.waitForLoadState("networkidle");
  await page.locator("#memo-title").fill("通しテストのメモ");
  await page.locator("#memo-content").fill("作成した本文");
  await page.getByLabel("カテゴリー").selectOption({ label: "仕事" });
  await page.getByLabel("タグ").fill("確認用");
  await page.getByLabel("タグ").press("Enter");
  await page
    .getByLabel("追加するファイル")
    .setInputFiles({ name: "pixel.png", mimeType: "image/png", buffer: image });
  await expect(page.getByText("pixel.png", { exact: false })).toBeVisible();
  const formState = await page
    .locator('form[action="/api/memos/create"]')
    .evaluate((form: HTMLFormElement) => ({
      valid: form.checkValidity(),
      invalid: [...form.querySelectorAll(":invalid")].map((field) => ({
        name: (field as HTMLInputElement).name,
        value: (field as HTMLInputElement).value,
      })),
      values: [...new FormData(form)].map(([name, value]) => [
        name,
        typeof value === "string" ? value : value.name,
      ]),
    }));
  expect(formState).toMatchObject({ valid: true, invalid: [] });
  await page
    .locator('form[action="/api/memos/create"]')
    .evaluate((form: HTMLFormElement) => form.requestSubmit());
  await expect(
    page.getByRole("heading", { name: "通しテストのメモ" }),
  ).toBeVisible();
  await expect(
    page.getByText("作成した本文").filter({ visible: true }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "仕事" }).last()).toBeVisible();
  await expect(page.getByRole("link", { name: "確認用" })).toBeVisible();
  await expect(
    page.getByRole("link", { name: "pixel.png", exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "通しテストのメモ" }),
  ).toBeVisible();

  const memo = await env.MY_MEMO_D1.prepare(
    "SELECT id FROM memos WHERE user_id='owner'",
  ).first<{ id: string }>();
  expect(memo).not.toBeNull();
  const file = await env.MY_MEMO_D1.prepare(
    "SELECT id,r2_key,file_name FROM memo_attachments WHERE memo_id=?",
  )
    .bind(memo?.id)
    .first<{ id: string; r2_key: string; file_name: string }>();
  expect(file?.file_name).toBe("pixel.png");
  expect(await env.MY_MEMO_FILES.get(file?.r2_key ?? "")).not.toBeNull();
  await page.goto(`${appUrl}/settings/files`);
  await page
    .getByRole("combobox", { name: "カテゴリー" })
    .selectOption("uncategorized");
  await expect(page.getByText("ファイルはまだありません。")).toBeVisible();
  await page.getByRole("combobox", { name: "カテゴリー" }).selectOption("");
  await page
    .getByRole("button", { name: "ファイル「pixel.png」の詳細を表示" })
    .click();
  await expect(
    page.getByRole("dialog").getByRole("heading", { name: "pixel.png" }),
  ).toBeVisible();
  const editPath = `/memos/${memo?.id}/edit`;
  await page.getByRole("link", { name: "メモを開く" }).click();
  await expect(page).toHaveURL(
    `${appUrl}${editPath}?returnTo=${encodeURIComponent("/settings/files")}`,
  );
  await expect(
    page.getByRole("textbox", { name: "タイトル", exact: true }),
  ).toHaveValue("通しテストのメモ");
  await page.getByRole("link", { name: "My Memo", exact: true }).click();
  expect(
    (
      await server.fetch(editPath, {
        headers: { Cookie: `better-auth.session_token=${ownerCookie}` },
      })
    ).status,
  ).toBe(200);
  const otherHeaders = { Cookie: `better-auth.session_token=${otherCookie}` };
  expect((await server.fetch(editPath, { headers: otherHeaders })).status).toBe(
    404,
  );
  expect(
    (
      await server.fetch(`/api/attachments/${file?.id}`, {
        headers: { Cookie: `better-auth.session_token=${otherCookie}` },
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await server.fetch(`/api/memos/${memo?.id}`, {
        method: "PATCH",
        headers: {
          ...otherHeaders,
          "Content-Type": "application/json",
          Origin: appUrl,
        },
        body: JSON.stringify({
          title: "他人による変更",
          content: "変更",
          tags: [],
          deleteAttachmentIds: [],
          stagedAttachments: [],
        }),
      })
    ).status,
  ).toBe(404);
  expect(
    await env.MY_MEMO_D1.prepare("SELECT title FROM memos WHERE id=?")
      .bind(memo?.id)
      .first(),
  ).toEqual({ title: "通しテストのメモ" });

  await page.getByRole("link", { name: "編集" }).click();
  await page.waitForLoadState("networkidle");
  await page.locator("#edit-memo-content").fill("編集後の本文");
  await page.locator("#edit-memo-title").fill("編集後のメモ");
  await page.getByRole("button", { name: "更新", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "編集後のメモ" }),
  ).toBeVisible();
  await expect(
    page.getByText("編集後の本文").filter({ visible: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "メモ「編集後のメモ」を削除" })
    .click();
  await page.getByRole("button", { name: "削除", exact: true }).click();
  await expect(page.getByRole("heading", { name: "編集後のメモ" })).toHaveCount(
    0,
  );
  await server
    .getWorker()
    .scheduled({ cron: "*/15 * * * *", scheduledTime: new Date() });
  expect(
    await env.MY_MEMO_D1.prepare("SELECT id FROM memos WHERE id=?")
      .bind(memo?.id)
      .first(),
  ).toBeNull();
  expect(await env.MY_MEMO_FILES.get(file?.r2_key ?? "")).toBeNull();
});
