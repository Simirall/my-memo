import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "@/tests/browser/render";
import EditMemoForm from "./$edit-memo-form";

const category = {
  id: "category-1",
  userId: "user-1",
  name: "仕事",
  createdAt: "2026-08-02 00:00:00",
  updatedAt: "2026-08-02 00:00:00",
};

const attachment = {
  id: "attachment-1",
  memoId: "memo-1",
  userId: "user-1",
  r2Key: "users/user-1/memos/memo-1/attachment-1",
  thumbnailR2Key: null,
  thumbnailContentType: null,
  thumbnailSizeBytes: null,
  fileName: "資料.txt",
  contentType: "text/plain",
  sizeBytes: 3,
  mediaWidth: null,
  mediaHeight: null,
  etag: "etag-1",
  createdAt: "2026-08-02 00:00:00",
};

function mount(
  content: string | null = "AI本文",
  url: string | null = "https://example.com",
) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  render(
    <EditMemoForm
      availableTags={[
        { id: "tag-1", name: "既存タグ" },
        { id: "tag-2", name: "カテゴリ候補" },
      ]}
      categories={[category]}
      memo={{
        id: "memo-1",
        title: "AIタイトル",
        content,
        url,
        categoryId: category.id,
        isAiSummary: 1,
        tags: [{ id: "tag-1", name: "既存タグ" }],
        attachments: [attachment],
      }}
      returnTo="/"
      tagSuggestions={{
        all: [{ id: "tag-2", name: "カテゴリ候補" }],
        byCategory: {
          "category-1": [{ id: "tag-2", name: "カテゴリ候補" }],
        },
      }}
    />,
    container,
  );
}

function dispatchPaste(
  files: ReadonlyArray<File>,
  target: EventTarget = document.querySelector("form") ?? window,
): ClipboardEvent {
  const clipboard = new DataTransfer();
  for (const file of files) clipboard.items.add(file);
  const event = new Event("paste", {
    bubbles: true,
    cancelable: true,
  }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", { value: clipboard });
  target.dispatchEvent(event);
  return event;
}

function pressCtrlEnter(target: EventTarget = window) {
  target.dispatchEvent(
    new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      key: "Enter",
    }),
  );
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("メモ編集フォーム", () => {
  it("カテゴリーを外して再提案するときは編集中のメモIDを送る", async () => {
    const fetchMock = vi.spyOn(window, "fetch").mockResolvedValue(
      Response.json({
        categoryId: null,
        tags: [],
        usage: { used: 1, limit: 30 },
      }),
    );
    mount();
    await page.getByRole("combobox", { name: "カテゴリー" }).selectOptions("");
    await page
      .getByRole("button", { name: "AIでカテゴリー・タグを提案" })
      .click();
    await expect.element(page.getByText(/残り29回/)).toBeVisible();
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
      memoId: "memo-1",
      currentCategoryId: null,
    });
  });

  it("フォーム外にフォーカスがあってもCtrl+Enterで更新する", async () => {
    const outsideButton = document.createElement("button");
    document.body.appendChild(outsideButton);
    const fetchMock = vi
      .spyOn(window, "fetch")
      .mockResolvedValue(
        Response.json({ message: "テスト用エラー" }, { status: 400 }),
      );
    mount();

    await page
      .getByRole("textbox", { name: "タイトル" })
      .fill("ショートカット更新");
    outsideButton.focus();
    pressCtrlEnter(outsideButton);

    await expect.poll(() => fetchMock.mock.calls.length).toBe(1);
  });

  it("本文なしのメモを空欄で表示しNULLとして更新する", async () => {
    const fetchMock = vi
      .spyOn(window, "fetch")
      .mockResolvedValue(
        Response.json({ message: "テスト用エラー" }, { status: 400 }),
      );
    mount(null);

    const content = page.getByRole("textbox", { name: "本文" });
    await expect.element(content).toHaveValue("");
    await expect.element(content).not.toBeRequired();
    await page.getByRole("textbox", { name: "タイトル" }).fill("更新タイトル");
    await page.getByRole("button", { name: "更新" }).click();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/memos/memo-1",
      expect.objectContaining({
        method: "PATCH",
        body: expect.stringContaining('"content":null'),
      }),
    );
  });

  it("本文欄にMarkdown入力の案内を表示する", async () => {
    mount();

    await expect
      .element(page.getByText("Markdownで入力できます。"))
      .toBeVisible();
    expect(
      document
        .querySelector("#edit-memo-content")
        ?.getAttribute("aria-describedby"),
    ).toBe("edit-memo-content-help");
  });

  it("既存添付の容量を二重計上せずメディアを貼り付けられる", async () => {
    vi.spyOn(window, "fetch").mockResolvedValue(
      Response.json({
        used: 3,
        limit: 7,
        remaining: 4,
        maxFileBytes: 26_214_400,
        maxFilesPerMemo: 5,
      }),
    );
    mount();

    await new Promise((resolve) =>
      requestAnimationFrame(() => resolve(undefined)),
    );
    const event = dispatchPaste(
      [new File(["ab"], "pasted.mp3", { type: "audio/mpeg" })],
      window,
    );

    await expect.element(page.getByText("pasted.mp3・2 B")).toBeVisible();
    expect(event.defaultPrevented).toBe(true);
  });

  it("AI要約メモの編集画面でフォーカスなしのメディア貼り付けを追加予定にする", async () => {
    vi.spyOn(window, "fetch").mockResolvedValue(
      Response.json({
        used: 3,
        limit: 524_288_000,
        remaining: 524_287_997,
        maxFileBytes: 26_214_400,
        maxFilesPerMemo: 5,
      }),
    );
    mount();

    await expect.element(page.getByText("✨ AI要約")).toBeVisible();
    await new Promise((resolve) =>
      requestAnimationFrame(() => resolve(undefined)),
    );
    const event = dispatchPaste(
      [new File(["audio"], "pasted.mp3", { type: "audio/mpeg" })],
      window,
    );

    await expect.element(page.getByText("pasted.mp3・5 B")).toBeVisible();
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("1件のメディアを追加しました。");
    expect(event.defaultPrevented).toBe(true);
  });

  it("AIラベルと既存のメモ項目・添付を初期表示する", async () => {
    mount();

    await expect.element(page.getByText("✨ AI要約")).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "タイトル" }))
      .toHaveValue("AIタイトル");
    await expect
      .element(page.getByRole("textbox", { name: "本文" }))
      .toHaveValue("AI本文");
    await expect
      .element(page.getByRole("textbox", { name: "関連URL" }))
      .toHaveValue("https://example.com");
    await expect
      .element(page.getByRole("combobox", { name: "カテゴリー" }))
      .toHaveValue("category-1");
    await expect.element(page.getByText("資料.txt")).toBeVisible();
  });

  it("AI要約の再生成前に消費回数を確認しキャンセルできる", async () => {
    const fetchMock = vi.spyOn(window, "fetch");
    mount();

    const regenerateButton = page.getByRole("button", { name: "再生成" });
    await regenerateButton.click();

    const dialog = page.getByRole("dialog", { name: "AI要約の再生成" });
    await expect.element(dialog).toBeVisible();
    await expect
      .element(page.getByText("再要約しますか？AI要約回数を1消費します。"))
      .toBeVisible();
    await dialog
      .getByRole("button", { name: "キャンセル", exact: true })
      .click();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(regenerateButton.element());
  });

  it("保存済みURLがないAI要約では再生成を無効にする", async () => {
    mount("AI本文", null);

    await expect
      .element(page.getByRole("button", { name: "再生成" }))
      .toBeDisabled();
    await expect
      .element(page.getByText("再生成には保存済みの関連URLが必要です。"))
      .toBeVisible();
  });

  it("再生成した本文だけを反映し他の未保存編集を保持する", async () => {
    let resolveResponse: ((response: Response) => void) | undefined;
    const response = new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    });
    const fetchMock = vi.spyOn(window, "fetch").mockReturnValue(response);
    mount();
    await page
      .getByRole("textbox", { name: "タイトル" })
      .fill("未保存タイトル");
    await page
      .getByRole("textbox", { name: "関連URL" })
      .fill("https://draft.example.com");
    await page.getByRole("textbox", { name: "本文" }).fill("未保存本文");

    await page.getByRole("button", { name: "再生成" }).click();
    await page.getByRole("button", { name: "再要約する" }).click();

    const loadingButton = page.getByRole("button", {
      name: "再要約しています…",
    });
    await expect.element(loadingButton).toBeDisabled();
    await expect
      .element(page.getByRole("button", { name: "更新" }))
      .toBeDisabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveResponse?.(Response.json({ content: "新しいAI要約" }));

    await expect
      .element(page.getByRole("textbox", { name: "本文" }))
      .toHaveValue("新しいAI要約");
    await expect
      .element(page.getByRole("textbox", { name: "タイトル" }))
      .toHaveValue("未保存タイトル");
    await expect
      .element(page.getByRole("textbox", { name: "関連URL" }))
      .toHaveValue("https://draft.example.com");
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("AI要約を再生成しました。");
  });

  it("再生成失敗時は旧本文を保持して再操作できる", async () => {
    vi.spyOn(window, "fetch").mockResolvedValue(
      Response.json(
        { message: "AI要約の今月の上限に達しています。" },
        { status: 403 },
      ),
    );
    mount();

    await page.getByRole("button", { name: "再生成" }).click();
    await page.getByRole("button", { name: "再要約する" }).click();

    await expect
      .element(page.getByRole("textbox", { name: "本文" }))
      .toHaveValue("AI本文");
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("AI要約の今月の上限に達しています。");
    await expect
      .element(page.getByRole("button", { name: "再生成" }))
      .toBeEnabled();
  });

  it("タグと添付の変更を更新前の下書きとして保持する", async () => {
    vi.spyOn(window, "fetch").mockResolvedValue(
      Response.json({
        used: 3,
        limit: 100,
        remaining: 97,
        maxFileBytes: 26_214_400,
        maxFilesPerMemo: 5,
      }),
    );
    mount();

    await page.getByRole("combobox", { name: "タグ" }).click();
    await expect
      .element(page.getByRole("option", { name: "#カテゴリ候補" }))
      .toBeVisible();
    await page.getByRole("textbox", { name: "タイトル" }).click();
    await page.getByRole("button", { name: "既存タグを外す" }).click();
    await page.getByPlaceholder("タグを入力").fill("新規タグ");
    await page.getByText("#新規タグを新しいタグとして追加").click();
    await expect.element(page.getByText("#新規タグ")).toBeVisible();
  });

  it("タグ候補を選択でき、ファイルを続けて追加予定にできる", async () => {
    vi.spyOn(window, "fetch").mockResolvedValue(
      Response.json({
        used: 3,
        limit: 100,
        remaining: 97,
        maxFileBytes: 26_214_400,
        maxFilesPerMemo: 5,
      }),
    );
    mount();

    await page.getByRole("button", { name: "既存タグを外す" }).click();
    await page.getByPlaceholder("タグを入力").fill("既存");
    await page.getByText("#既存タグ").click();
    await expect.element(page.getByText("#既存タグ")).toBeVisible();

    const input = page.getByLabelText("追加するファイル");
    await input.upload(
      new File(["first"], "first.txt", { type: "text/plain" }),
    );
    await expect.element(page.getByText(/first\.txt/)).toBeVisible();
    await expect.element(input).toHaveValue("");

    await input.upload([
      new File(["x".repeat(93)], "over.txt"),
      new File(["second"], "second.txt", { type: "text/plain" }),
    ]);
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("1件を追加予定にしました。（添付容量超過1件）");
    await expect.element(page.getByText(/first\.txt/)).toBeVisible();
    await expect.element(page.getByText(/second\.txt/)).toBeVisible();
    await expect.element(page.getByText("追加予定")).toBeVisible();
    await expect.element(page.getByText("更新時にアップロード")).toBeVisible();
  });

  it("編集内容を更新APIへ送信する", async () => {
    const fetchMock = vi
      .spyOn(window, "fetch")
      .mockResolvedValue(
        Response.json({ message: "テスト用エラー" }, { status: 400 }),
      );
    mount();

    await page.getByRole("textbox", { name: "本文" }).fill("変更後の本文");
    await page.getByRole("button", { name: "更新" }).click();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/memos/memo-1",
      expect.objectContaining({
        method: "PATCH",
        body: expect.stringContaining('"content":"変更後の本文"'),
      }),
    );
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("テスト用エラー");
  });

  it("キャンセルは戻り先へのリンクとして動作する", async () => {
    mount();

    await expect
      .element(page.getByRole("link", { name: "キャンセル" }))
      .toHaveAttribute("href", "/");
  });

  it("未保存の変更がある場合は破棄確認を表示し、キャンセルできる", async () => {
    mount();
    await page.getByRole("textbox", { name: "本文" }).fill("変更後の本文");
    const cancelLink = page.getByRole("link", { name: "キャンセル" });

    await cancelLink.click();

    const dialog = page.getByRole("dialog", { name: "変更破棄の確認" });
    await expect.element(dialog).toBeVisible();
    await expect
      .element(page.getByText("未保存の変更を破棄しますか？"))
      .toBeVisible();
    await expect
      .element(dialog.getByRole("button", { name: "キャンセル", exact: true }))
      .toHaveFocus();

    await dialog
      .getByRole("button", { name: "キャンセル", exact: true })
      .click();
    expect(document.activeElement).toBe(cancelLink.element());
  });
});
