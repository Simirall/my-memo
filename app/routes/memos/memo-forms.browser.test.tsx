import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import AttachmentManager from "@/features/memos/list/attachments/$attachment-manager";
import { SHARE_STORAGE_KEY } from "@/features/sharing/model/share";
import CreateMemoForm from "@/routes/memos/create/-components/$create-memo-form";
import UrlSummaryForm from "@/routes/memos/url-summary/-components/$url-summary-form";
import { render } from "@/tests/browser/render";

const categories = [
  {
    id: "category-1",
    userId: "user-1",
    name: "カテゴリー1",
    createdAt: "2026-08-13 00:00:00",
    updatedAt: "2026-08-13 00:00:00",
  },
  {
    id: "category-2",
    userId: "user-1",
    name: "カテゴリー2",
    createdAt: "2026-08-13 00:00:00",
    updatedAt: "2026-08-13 00:00:00",
  },
] as const;

function mount(node: Parameters<typeof render>[0]) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  render(node, container);
  return container;
}

function dispatchPaste(
  files: ReadonlyArray<File>,
  text?: string,
  target: EventTarget = document.querySelector("form") ?? window,
): ClipboardEvent {
  const clipboard = new DataTransfer();
  for (const file of files) clipboard.items.add(file);
  if (text !== undefined) clipboard.items.add(text, "text/plain");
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
  window.history.replaceState({}, "", "/");
  window.sessionStorage.removeItem(SHARE_STORAGE_KEY);
  vi.restoreAllMocks();
});

describe("メモ作成フォーム", () => {
  it("タイトルと本文が両方空白ならAI提案を無効にし、どちらかの入力で有効にする", async () => {
    mount(<CreateMemoForm categories={categories} />);
    const suggestion = page.getByRole("button", {
      name: "AIでカテゴリー・タグを提案",
    });
    const title = page.getByRole("textbox", { name: "タイトル" });
    const content = page.getByRole("textbox", { name: "本文" });
    await expect.element(suggestion).toBeDisabled();
    await title.fill("タイトルだけ");
    await expect.element(suggestion).toBeEnabled();
    await title.fill(" ");
    await content.fill("\n ");
    await expect.element(suggestion).toBeDisabled();
    await content.fill("本文だけ");
    await expect.element(suggestion).toBeEnabled();
    await content.fill("");
    await expect.element(suggestion).toBeDisabled();
  });

  it("初期表示から分類を入力でき、初期カテゴリーを保存してAIを呼ばない", async () => {
    const fetchSpy = vi
      .spyOn(window, "fetch")
      .mockResolvedValue(Response.json({ message: "確認用" }, { status: 500 }));
    mount(
      <CreateMemoForm categories={categories} initialCategoryId="category-1" />,
    );
    await expect
      .element(page.getByRole("combobox", { name: "カテゴリー" }))
      .toHaveValue("category-1");
    await expect
      .element(page.getByRole("combobox", { name: "タグ" }))
      .toBeVisible();
    await page.getByRole("textbox", { name: "タイトル" }).fill("任意の分類");
    await page.getByRole("button", { name: "メモを作成" }).click();
    expect(fetchSpy).toHaveBeenCalledOnce();
    const body = fetchSpy.mock.calls[0][1]?.body as FormData;
    expect(body.get("categoryId")).toBe("category-1");
    expect(body.get("tags")).toBe("[]");
    expect(body.get("classificationMode")).toBe("manual");
  });

  it("手動設定のカテゴリー・タグと入力途中の文字を保持して保存する", async () => {
    const fetchSpy = vi
      .spyOn(window, "fetch")
      .mockResolvedValue(Response.json({ message: "確認用" }, { status: 500 }));
    mount(<CreateMemoForm categories={categories} />);
    await page.getByRole("textbox", { name: "タイトル" }).fill("手動分類");
    await page
      .getByRole("combobox", { name: "カテゴリー" })
      .selectOptions("category-2");
    const tags = page.getByRole("combobox", { name: "タグ" });
    await tags.fill("手動タグ");
    await page
      .getByRole("option", { name: "#手動タグを新しいタグとして追加" })
      .click();
    await tags.fill("入力途中");
    await page.getByRole("textbox", { name: "タイトル" }).click();
    await expect
      .element(page.getByRole("button", { name: "手動タグを外す" }))
      .toBeVisible();
    await expect.element(tags).toHaveValue("入力途中");
    await page.getByRole("button", { name: "メモを作成" }).click();
    const body = fetchSpy.mock.calls[0][1]?.body as FormData;
    expect(body.get("categoryId")).toBe("category-2");
    expect(JSON.parse(String(body.get("tags")))).toEqual(["手動タグ"]);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it.each(["manual", "save", "leave"] as const)(
    "AI待機中の%s操作で結果を破棄し二重実行を防ぐ",
    async (operation) => {
      let resolveResponse: ((response: Response) => void) | undefined;
      const fetchSpy = vi
        .spyOn(window, "fetch")
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              resolveResponse = resolve;
            }),
        )
        .mockResolvedValue(
          Response.json({ message: "保存失敗" }, { status: 500 }),
        );
      const container = mount(<CreateMemoForm categories={categories} />);
      await page.getByRole("textbox", { name: "タイトル" }).fill("待機中");
      await page
        .getByRole("button", { name: "AIでカテゴリー・タグを提案" })
        .click();
      await expect
        .element(page.getByRole("button", { name: "判断しています…" }))
        .toBeDisabled();
      if (operation === "manual") {
        await page
          .getByRole("combobox", { name: "カテゴリー" })
          .selectOptions("category-1");
      } else if (operation === "save") {
        await page.getByRole("button", { name: "メモを作成" }).click();
        await expect
          .element(page.getByRole("alert"))
          .toHaveTextContent("保存失敗");
      } else {
        window.dispatchEvent(new Event("pagehide"));
        render(null, container);
      }
      resolveResponse?.(
        Response.json({
          categoryId: "category-2",
          tags: [{ id: "ai", name: "古いタグ" }],
          candidatesLimited: false,
          usage: { used: 1, limit: 30 },
        }),
      );
      if (operation !== "leave") {
        await expect
          .element(page.getByText(/古いサジェスト結果は反映しませんでした/))
          .toBeVisible();
        if (operation === "manual") {
          await expect
            .element(page.getByRole("combobox", { name: "カテゴリー" }))
            .toHaveValue("category-1");
        } else {
          await expect
            .element(page.getByRole("combobox", { name: "カテゴリー" }))
            .toHaveValue("");
        }
        await expect
          .element(page.getByText("#古いタグ"))
          .not.toBeInTheDocument();
      }
      expect(
        fetchSpy.mock.calls.filter(
          ([url]) => url === "/api/memos/suggest-classification",
        ),
      ).toHaveLength(1);
    },
  );

  it("URL要約を手動設定に切り替え、カテゴリー・タグを付けずに送信する", async () => {
    const fetchSpy = vi
      .spyOn(window, "fetch")
      .mockResolvedValue(Response.json({ message: "確認用" }, { status: 500 }));
    mount(<UrlSummaryForm categories={categories} />);
    await page.getByRole("button", { name: "手動で設定する" }).click();
    await page
      .getByRole("textbox", { name: "要約するページのURL" })
      .fill("https://example.com/article");
    await page.getByRole("button", { name: "要約して保存" }).click();
    expect(fetchSpy).toHaveBeenCalledOnce();
    const body = fetchSpy.mock.calls[0][1]?.body as FormData;
    expect(body.get("classificationMode")).toBe("manual");
    expect(body.get("category")).toBe("");
    expect(body.get("tags")).toBe("[]");
  });

  it.each(["ai", "manual"] as const)(
    "URL要約でAI分類を初期選択し、分類方法%sを送信して保存前にAIを呼ばない",
    async (mode) => {
      const fetchSpy = vi
        .spyOn(window, "fetch")
        .mockResolvedValue(
          Response.json({ message: "確認用" }, { status: 500 }),
        );
      mount(
        <UrlSummaryForm
          categories={categories}
          initialCategoryId="category-1"
        />,
      );
      await expect
        .element(page.getByText("要約後にAIで分類します。"))
        .toBeVisible();
      await expect
        .element(page.getByRole("button", { name: "編集", exact: true }))
        .not.toBeInTheDocument();
      if (mode === "manual")
        await page.getByRole("button", { name: "手動で設定する" }).click();
      expect(fetchSpy).not.toHaveBeenCalled();
      await page
        .getByRole("textbox", { name: "要約するページのURL" })
        .fill("https://example.com/article");
      await page.getByRole("button", { name: "要約して保存" }).click();
      expect(fetchSpy).toHaveBeenCalledOnce();
      const body = fetchSpy.mock.calls[0][1]?.body as FormData;
      expect(body.get("classificationMode")).toBe(mode);
      expect(body.get("category")).toBe("category-1");
    },
  );

  it("AIサジェストを既存入力へ追加し自由入力中の文字を保持する", async () => {
    const suggestedTag = { id: "tag-ai", name: "AI候補" };
    const fetchSpy = vi.spyOn(window, "fetch").mockResolvedValue(
      Response.json({
        categoryId: "category-2",
        tags: [suggestedTag],
        candidatesLimited: false,
        usage: { used: 1, limit: 30 },
      }),
    );
    mount(<CreateMemoForm categories={categories} tags={[suggestedTag]} />);

    await page.getByRole("textbox", { name: "タイトル" }).fill("分類するメモ");
    const tagInput = page.getByRole("combobox", { name: "タグ" });
    await tagInput.fill("入力途中");
    await page.getByRole("textbox", { name: "タイトル" }).click();
    await page
      .getByRole("button", { name: "AIでカテゴリー・タグを提案" })
      .click();

    await expect
      .element(page.getByRole("combobox", { name: "カテゴリー" }))
      .toHaveValue("category-2");
    await expect
      .element(page.getByRole("button", { name: "AI候補を外す" }))
      .toBeVisible();
    await expect.element(tagInput).toHaveValue("入力途中");
    await expect.element(page.getByText(/残り29回/)).toBeVisible();
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it("AI提案で既存カテゴリー・タグを保持し再実行できる", async () => {
    const fetchSpy = vi.spyOn(window, "fetch").mockImplementation(async () =>
      Response.json({
        categoryId: null,
        tags: [{ id: "ai-tag", name: "AI追加" }],
        candidatesLimited: false,
        usage: { used: fetchSpy.mock.calls.length, limit: 30 },
      }),
    );
    mount(
      <CreateMemoForm categories={categories} initialCategoryId="category-1" />,
    );
    await page.getByRole("textbox", { name: "タイトル" }).fill("補完のみ");
    await page.getByRole("combobox", { name: "タグ" }).fill("手動タグ");
    await page
      .getByRole("option", { name: "#手動タグを新しいタグとして追加" })
      .click();
    await page.getByRole("textbox", { name: "タイトル" }).click();
    await page
      .getByRole("button", { name: "AIでカテゴリー・タグを提案" })
      .click();
    await expect.element(page.getByText(/残り29回/)).toBeVisible();
    await expect
      .element(page.getByRole("combobox", { name: "カテゴリー" }))
      .toHaveValue("category-1");
    await expect
      .element(page.getByRole("button", { name: "手動タグを外す" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "AI追加を外す" }))
      .toBeVisible();
    expect(JSON.parse(String(fetchSpy.mock.calls[0][1]?.body))).toMatchObject({
      currentCategoryId: "category-1",
      currentTags: ["手動タグ"],
    });
    await page
      .getByRole("button", { name: "AIでカテゴリー・タグを提案" })
      .click();
    await expect.element(page.getByText(/残り28回/)).toBeVisible();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchSpy.mock.calls[1][1]?.body))).toMatchObject({
      currentCategoryId: "category-1",
      currentTags: ["手動タグ", "AI追加"],
    });
    await page.getByRole("button", { name: "AI追加を外す" }).click();
    await expect
      .element(page.getByText("#AI追加", { exact: true }))
      .not.toBeInTheDocument();
  });

  it("AIサジェスト待機中に入力を変更して戻しても古い結果を反映しない", async () => {
    let resolveResponse: ((response: Response) => void) | undefined;
    vi.spyOn(window, "fetch").mockReturnValue(
      new Promise<Response>((resolve) => {
        resolveResponse = resolve;
      }),
    );
    mount(<CreateMemoForm categories={categories} />);

    const title = page.getByRole("textbox", { name: "タイトル" });
    await title.fill("変更前");
    await page
      .getByRole("button", { name: "AIでカテゴリー・タグを提案" })
      .click();
    await title.fill("変更後");
    await title.fill("変更前");
    resolveResponse?.(
      Response.json({
        categoryId: "category-2",
        tags: [],
        candidatesLimited: false,
        usage: { used: 1, limit: 30 },
      }),
    );

    await expect
      .element(page.getByText(/古いサジェスト結果は反映しませんでした/))
      .toBeVisible();
    await expect
      .element(page.getByRole("combobox", { name: "カテゴリー" }))
      .toHaveValue("");
  });

  it("カテゴリーに応じた未入力タグ候補へ切り替え、選択済みタグを保持する", async () => {
    const tag1 = { id: "tag-1", name: "仕事" };
    const tag2 = { id: "tag-2", name: "個人" };
    mount(
      <CreateMemoForm
        categories={categories}
        initialCategoryId="category-1"
        tagSuggestions={{
          all: [tag1, tag2],
          byCategory: { "category-1": [tag1], "category-2": [tag2] },
        }}
        tags={[tag1, tag2]}
      />,
    );

    await page.getByRole("combobox", { name: "タグ" }).click();
    await page.getByRole("option", { name: "#仕事" }).click();
    await page
      .getByRole("combobox", { name: "カテゴリー" })
      .selectOptions("category-2");
    await expect.element(page.getByText("#仕事")).toBeInTheDocument();
    await expect
      .element(page.getByRole("option", { name: "#個人" }))
      .toBeVisible();
  });

  it("AI要約作成でもカテゴリー別の未入力タグ候補を表示する", async () => {
    const tag = { id: "tag-1", name: "仕事" };
    mount(
      <UrlSummaryForm
        categories={categories}
        initialCategoryId="category-1"
        tagSuggestions={{ all: [tag], byCategory: { "category-1": [tag] } }}
        tags={[tag]}
      />,
    );

    await page.getByRole("button", { name: "手動で設定する" }).click();
    await page.getByRole("combobox", { name: "タグ" }).click();
    await expect
      .element(page.getByRole("option", { name: "#仕事" }))
      .toBeVisible();
  });

  it("カテゴリーを初期選択し、変更した保存先を送信する", async () => {
    const fetchSpy = vi
      .spyOn(window, "fetch")
      .mockResolvedValue(Response.json({ message: "確認用" }, { status: 500 }));
    mount(
      <CreateMemoForm categories={categories} initialCategoryId="category-1" />,
    );

    const category = page.getByRole("combobox", { name: "カテゴリー" });
    await expect.element(category).toHaveValue("category-1");
    await category.selectOptions("category-2");
    await page.getByRole("textbox", { name: "タイトル" }).fill("保存先を変更");
    await page.getByRole("button", { name: "メモを作成" }).click();

    const body = fetchSpy.mock.calls[0]?.[1]?.body as FormData;
    expect(body.get("categoryId")).toBe("category-2");
  });

  it("フォーム外にフォーカスがあってもCtrl+Enterで送信する", async () => {
    const outsideButton = document.createElement("button");
    document.body.appendChild(outsideButton);
    const fetchSpy = vi
      .spyOn(window, "fetch")
      .mockResolvedValue(Response.json({ message: "確認用" }, { status: 500 }));
    mount(<CreateMemoForm categories={[]} />);

    await page
      .getByRole("textbox", { name: "タイトル" })
      .fill("ショートカット送信");
    outsideButton.focus();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    pressCtrlEnter(outsideButton);

    await expect.poll(() => fetchSpy.mock.calls.length).toBe(1);
  });

  it("本文を任意としてタイトルだけで送信する", async () => {
    const fetchSpy = vi
      .spyOn(window, "fetch")
      .mockResolvedValue(Response.json({ message: "確認用" }, { status: 500 }));
    mount(<CreateMemoForm categories={[]} />);

    const content = page.getByRole("textbox", { name: "本文" });
    await expect.element(content).not.toBeRequired();
    await page
      .getByRole("textbox", { name: "タイトル" })
      .fill("タイトルだけのメモ");
    await page.getByRole("button", { name: "メモを作成" }).click();

    expect(fetchSpy).toHaveBeenCalledOnce();
    const body = fetchSpy.mock.calls[0]?.[1]?.body as FormData;
    expect(body.get("content")).toBe("");
  });

  it("本文欄にMarkdown入力の案内を表示する", async () => {
    mount(<CreateMemoForm categories={[]} />);

    await expect
      .element(page.getByText("Markdownで入力できます。"))
      .toBeVisible();
    expect(
      document.querySelector("#memo-content")?.getAttribute("aria-describedby"),
    ).toBe("memo-content-help");
  });

  it("本文にメディアを貼り付け、テキストの混在時はメディアだけ追加する", async () => {
    vi.spyOn(window, "fetch").mockResolvedValue(
      Response.json({
        used: 0,
        limit: 524_288_000,
        remaining: 524_288_000,
        maxFileBytes: 26_214_400,
        maxFilesPerMemo: 5,
      }),
    );
    mount(<CreateMemoForm categories={[]} />);

    await page.getByRole("textbox", { name: "本文" }).click();
    const event = dispatchPaste(
      [
        new File(["audio"], "pasted.mp3", { type: "audio/mpeg" }),
        new File(["text"], "pasted.txt", { type: "text/plain" }),
      ],
      "本文には入れない",
    );

    await expect.element(page.getByText("pasted.mp3・5 B")).toBeVisible();
    const status = page.getByRole("status");
    await expect
      .element(status)
      .toHaveTextContent("1件のメディアを追加しました。（非対応形式1件）");
    const statusElement = document.querySelector('[role="status"]');
    const fileInput =
      document.querySelector<HTMLInputElement>("#memo-attachments");
    expect(statusElement?.compareDocumentPosition(fileInput as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(event.defaultPrevented).toBe(true);
    await expect
      .element(page.getByRole("textbox", { name: "本文" }))
      .toHaveValue("");
  });

  it("本文以外にフォーカス中はメディアを貼り付けず、対応メディアがなければ通常貼り付けを妨げない", async () => {
    vi.spyOn(window, "fetch").mockResolvedValue(
      Response.json({
        used: 0,
        limit: 524_288_000,
        remaining: 524_288_000,
        maxFileBytes: 26_214_400,
        maxFilesPerMemo: 5,
      }),
    );
    mount(<CreateMemoForm categories={[]} />);

    await page.getByRole("textbox", { name: "タイトル" }).click();
    const titlePaste = dispatchPaste([
      new File(["audio"], "title.mp3", { type: "audio/mpeg" }),
    ]);
    expect(titlePaste.defaultPrevented).toBe(false);
    await expect
      .element(page.getByText("title.mp3・5 B"))
      .not.toBeInTheDocument();

    const textPaste = dispatchPaste(
      [new File(["text"], "note.txt", { type: "text/plain" })],
      "通常の本文",
    );
    expect(textPaste.defaultPrevented).toBe(false);
  });

  it("フォーカスがない状態でも有効なメディアだけを追加し、貼り付け後に繰り返し追加できる", async () => {
    vi.spyOn(window, "fetch").mockResolvedValue(
      Response.json({
        used: 0,
        limit: 524_288_000,
        remaining: 524_288_000,
        maxFileBytes: 26_214_400,
        maxFilesPerMemo: 5,
      }),
    );
    mount(<CreateMemoForm categories={[]} />);

    await expect
      .element(page.getByRole("textbox", { name: "本文" }))
      .toBeVisible();
    await new Promise((resolve) =>
      requestAnimationFrame(() => resolve(undefined)),
    );
    const file = new File(["audio"], "repeat.mp3", { type: "audio/mpeg" });
    const first = dispatchPaste([file], undefined, window);
    expect(first.clipboardData?.items.length).toBe(1);
    expect(first.clipboardData?.items[0]?.getAsFile()?.type).toBe("audio/mpeg");
    await expect
      .element(page.getByText("repeat.mp3・5 B").first())
      .toBeVisible();
    const second = dispatchPaste([file], undefined, window);
    await expect
      .element(page.getByText("repeat.mp3・5 B").last())
      .toBeVisible();
    expect(first.defaultPrevented).toBe(true);
    expect(second.defaultPrevented).toBe(true);
  });

  it("一覧の再選択で候補を入れ替え、容量内のファイルだけ保存できる", async () => {
    vi.spyOn(window, "fetch").mockImplementation(async () =>
      Response.json({
        used: 0,
        limit: 3,
        remaining: 3,
        maxFileBytes: 10,
        maxFilesPerMemo: 5,
      }),
    );
    mount(<AttachmentManager memoId="memo-1" />);
    const input = page.getByLabelText("追加するファイル");
    await input.upload(new File(["old"], "old.txt"));
    await expect.element(page.getByText("old.txt・3 B")).toBeVisible();
    await input.upload([
      new File(["1234"], "over.txt"),
      new File(["123"], "fits.txt"),
    ]);
    await expect.element(page.getByText("fits.txt・3 B")).toBeVisible();
    await expect
      .element(page.getByText("old.txt・3 B"))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("1件を追加予定にしました。（添付容量超過1件）");
    await expect
      .element(page.getByRole("button", { name: "添付を保存" }))
      .toBeEnabled();
  });

  it("ファイル選択で複数件を選べ、続けて選択しても追加予定を保持する", async () => {
    vi.spyOn(window, "fetch").mockImplementation(async () =>
      Response.json({
        used: 0,
        limit: 524_288_000,
        remaining: 524_288_000,
        maxFileBytes: 26_214_400,
        maxFilesPerMemo: 3,
      }),
    );
    mount(<CreateMemoForm categories={[]} />);

    const input = page.getByLabelText("追加するファイル");
    await input.upload([
      new File(["first"], "first.txt", { type: "text/plain" }),
      new File(["second"], "second.txt", { type: "text/plain" }),
    ]);
    await expect.element(page.getByText("first.txt・5 B")).toBeVisible();
    await expect.element(page.getByText("second.txt・6 B")).toBeVisible();
    await expect.element(input).toHaveValue("");

    await input.upload([
      new File(["third"], "third.txt", { type: "text/plain" }),
      new File(["extra"], "extra.txt"),
    ]);
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("1件を追加予定にしました。（添付件数超過1件）");
    await expect.element(page.getByText("first.txt・5 B")).toBeVisible();
    await expect.element(page.getByText("second.txt・6 B")).toBeVisible();
    await expect.element(page.getByText("third.txt・5 B")).toBeVisible();

    await page.getByRole("button", { name: "取り消す" }).first().click();
    await expect
      .element(page.getByText("first.txt・5 B"))
      .not.toBeInTheDocument();
    await expect.element(page.getByText("second.txt・6 B")).toBeVisible();
  });

  it("再選択した全件が上限超過でも先に追加したファイルを残して作成を送信できる", async () => {
    vi.spyOn(window, "fetch").mockImplementation(async (url) =>
      String(url) === "/api/attachments/quota"
        ? Response.json({
            used: 0,
            limit: 3,
            remaining: 3,
            maxFileBytes: 10,
            maxFilesPerMemo: 1,
          })
        : Response.json({ message: "作成リクエストを受信" }, { status: 400 }),
    );
    mount(<CreateMemoForm categories={[]} />);
    const input = page.getByLabelText("追加するファイル");
    await input.upload(new File(["abc"], "first.txt"));
    await expect.element(page.getByText("first.txt・3 B")).toBeVisible();
    await input.upload(new File(["x"], "extra.txt"));
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("ファイルを追加できませんでした。（添付件数超過1件）");
    await page.getByRole("textbox", { name: "タイトル" }).fill("title");
    await page.getByRole("textbox", { name: "本文" }).fill("content");
    await page.getByRole("button", { name: "メモを作成" }).click();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("作成リクエストを受信");
    await expect.element(page.getByText("first.txt・3 B")).toBeVisible();
  });

  it("メモ件数の上限到達時に入力内容を保持してエラーを通知する", async () => {
    vi.spyOn(window, "fetch").mockResolvedValue(
      Response.json(
        { code: "QUOTA_EXCEEDED", message: "メモの上限（100件）です。" },
        { status: 403 },
      ),
    );
    mount(<CreateMemoForm categories={[]} />);

    const title = page.getByRole("textbox", { name: "タイトル" });
    const content = page.getByRole("textbox", { name: "本文" });
    await title.fill("残してほしいタイトル");
    await content.fill("残してほしい本文");
    await page.getByRole("button", { name: "メモを作成" }).click();

    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("メモの上限（100件）です。");
    await expect.element(title).toHaveValue("残してほしいタイトル");
    await expect.element(content).toHaveValue("残してほしい本文");
  });

  it("メモ作成の送信中はボタンを無効にして二重送信を防ぐ", async () => {
    let resolveResponse: ((response: Response) => void) | undefined;
    vi.spyOn(window, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        }),
    );
    mount(<CreateMemoForm categories={[]} />);

    await page.getByRole("textbox", { name: "タイトル" }).fill("title");
    await page.getByRole("textbox", { name: "本文" }).fill("content");
    await page.getByRole("button", { name: "メモを作成" }).click();
    await expect
      .element(page.getByRole("button", { name: "メモを作成" }))
      .toBeDisabled();

    resolveResponse?.(
      Response.json({ message: "失敗しました。" }, { status: 500 }),
    );
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("失敗しました。");
  });

  it("共有テキストを通常メモの初期値へ復元して一時データを消費する", async () => {
    window.history.replaceState({}, "", "/memos/create?shared=1");
    window.sessionStorage.setItem(
      SHARE_STORAGE_KEY,
      JSON.stringify({
        title: "共有タイトル",
        text: "共有本文\nhttps://example.com/article",
        url: "",
        receivedAt: Date.now(),
      }),
    );
    mount(<CreateMemoForm categories={[]} />);

    await expect
      .element(page.getByRole("textbox", { name: "タイトル" }))
      .toHaveValue("共有タイトル");
    await expect
      .element(page.getByRole("textbox", { name: "本文" }))
      .toHaveValue("共有本文\nhttps://example.com/article");
    await expect
      .element(page.getByRole("textbox", { name: "関連URL" }))
      .toHaveValue("https://example.com/article");
    expect(window.sessionStorage.getItem(SHARE_STORAGE_KEY)).toBeNull();
  });

  it("共有URLを通常メモの初期値へ復元して一時データを消費する", async () => {
    window.history.replaceState({}, "", "/memos/create?shared=1");
    window.sessionStorage.setItem(
      SHARE_STORAGE_KEY,
      JSON.stringify({
        title: "ページタイトル",
        text: "",
        url: "https://example.com/article",
        receivedAt: Date.now(),
      }),
    );
    mount(<CreateMemoForm categories={[]} />);

    await expect
      .element(page.getByRole("textbox", { name: "タイトル" }))
      .toHaveValue("ページタイトル");
    await expect
      .element(page.getByRole("textbox", { name: "本文" }))
      .toHaveValue("");
    await expect
      .element(page.getByRole("textbox", { name: "関連URL" }))
      .toHaveValue("https://example.com/article");
    expect(window.sessionStorage.getItem(SHARE_STORAGE_KEY)).toBeNull();
  });

  it("共有ファイルを一覧表示し、個別に外せる", async () => {
    vi.spyOn(window, "fetch").mockImplementation(async (input) => {
      if (String(input).includes("/files/share-file-1")) {
        return Response.json({
          files: [
            {
              id: "share-file-2",
              fileName: "音声.mp3",
              contentType: "audio/mpeg",
              sizeBytes: 4,
              etag: "etag-2",
              r2Key: "share-staging/share-1/two",
            },
          ],
        });
      }
      return Response.json({
        id: "share-1",
        title: "写真.png",
        text: "写真.png",
        url: null,
        status: "pending",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        prefill: {
          title: "写真.png",
          content: "写真.png",
          titleTruncated: false,
          contentTruncated: false,
        },
        files: [
          {
            id: "share-file-1",
            reservationId: "reservation-1",
            fileName: "写真.png",
            contentType: "image/png",
            sizeBytes: 3,
            etag: "etag-1",
            r2Key: "share-staging/share-1/one",
          },
          {
            id: "share-file-2",
            reservationId: "reservation-2",
            fileName: "音声.mp3",
            contentType: "audio/mpeg",
            sizeBytes: 4,
            etag: "etag-2",
            r2Key: "share-staging/share-1/two",
          },
        ],
      });
    });
    mount(
      <CreateMemoForm
        categories={[]}
        initialValues={{
          title: "写真.png",
          content: "写真.png\n音声.mp3",
          titleTruncated: false,
          contentTruncated: false,
        }}
        shareIntake={{
          id: "share-1",
          title: "写真.png",
          text: "写真.png",
          url: null,
          status: "pending",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          prefill: {
            title: "写真.png",
            content: "写真.png\n音声.mp3",
            titleTruncated: false,
            contentTruncated: false,
          },
          files: [
            {
              id: "share-file-1",
              reservationId: "reservation-1",
              fileName: "写真.png",
              contentType: "image/png",
              sizeBytes: 3,
              etag: "etag-1",
              r2Key: "share-staging/share-1/one",
            },
            {
              id: "share-file-2",
              reservationId: "reservation-2",
              fileName: "音声.mp3",
              contentType: "audio/mpeg",
              sizeBytes: 4,
              etag: "etag-2",
              r2Key: "share-staging/share-1/two",
            },
          ],
        }}
      />,
    );

    await expect.element(page.getByText("写真.png・3 B")).toBeVisible();
    await page.getByRole("button", { name: "外す" }).first().click();
    await expect
      .element(page.getByText("写真.png・3 B"))
      .not.toBeInTheDocument();
    await expect.element(page.getByText("音声.mp3・4 B")).toBeVisible();
    expect(window.fetch).toHaveBeenCalledWith(
      "/api/share-intakes/share-1/files/share-file-1",
      expect.objectContaining({ method: "DELETE" }),
    );
    expect(document.querySelector('input[type="file"]')).toBeNull();
  });

  it("AI要約の月次上限到達時にURLを保持してエラーを通知する", async () => {
    vi.spyOn(window, "fetch").mockResolvedValue(
      Response.json(
        { code: "QUOTA_EXCEEDED", message: "AI要約の今月の上限です。" },
        { status: 403 },
      ),
    );
    mount(<UrlSummaryForm categories={[]} />);

    const url = page.getByRole("textbox", { name: "要約するページのURL" });
    await url.fill("https://example.com/article");
    await page.getByRole("button", { name: "要約して保存" }).click();

    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("AI要約の今月の上限です。");
    await expect.element(url).toHaveValue("https://example.com/article");
  });

  it("AI要約でもカテゴリーを初期選択し、変更した保存先を送信する", async () => {
    const fetchSpy = vi
      .spyOn(window, "fetch")
      .mockResolvedValue(
        Response.json({ message: "AI要約の確認用" }, { status: 500 }),
      );
    mount(
      <UrlSummaryForm categories={categories} initialCategoryId="category-1" />,
    );

    await page.getByRole("button", { name: "手動で設定する" }).click();
    const category = page.getByRole("combobox", { name: "カテゴリー" });
    await expect.element(category).toHaveValue("category-1");
    await category.selectOptions("category-2");
    await page
      .getByRole("textbox", { name: "要約するページのURL" })
      .fill("https://example.com/article");
    await page.getByRole("button", { name: "要約して保存" }).click();

    const body = fetchSpy.mock.calls[0]?.[1]?.body as FormData;
    expect(body.get("category")).toBe("category-2");
    expect(body.get("classificationMode")).toBe("manual");
  });

  it("入力欄にフォーカス中でもCtrl+EnterでAI要約を送信する", async () => {
    const fetchSpy = vi
      .spyOn(window, "fetch")
      .mockResolvedValue(
        Response.json({ message: "AI要約の今月の上限です。" }, { status: 403 }),
      );
    mount(<UrlSummaryForm categories={[]} />);

    const url = page.getByRole("textbox", { name: "要約するページのURL" });
    await url.fill("https://example.com/article");
    await url.click();
    expect(fetchSpy).not.toHaveBeenCalled();
    pressCtrlEnter(document.activeElement ?? window);

    await expect.poll(() => fetchSpy.mock.calls.length).toBe(1);
  });

  it("AI要約の部分応答を画面に表示してストリームエラーを通知する", async () => {
    const encoder = new TextEncoder();
    const events = [
      'event: status\ndata: {"message":"要約を生成しています…"}\n\n',
      'event: chunk\ndata: {"text":"概要"}\n\n',
      'event: chunk\ndata: {"text":"\\n- 要点"}\n\n',
      'event: error\ndata: {"message":"AI要約に失敗しました。"}\n\n',
    ];
    vi.spyOn(window, "fetch").mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            for (const event of events)
              controller.enqueue(encoder.encode(event));
            controller.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream" } },
      ),
    );
    mount(<UrlSummaryForm categories={[]} />);

    await page
      .getByRole("textbox", { name: "要約するページのURL" })
      .fill("https://example.com/article");
    await page.getByRole("button", { name: "要約して保存" }).click();

    await expect.element(page.getByText("概要\n- 要点")).toBeVisible();
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("AI要約に失敗しました。");
  });

  it("共有URLをAI要約フォームの初期値へ復元して一時データを消費する", async () => {
    window.history.replaceState({}, "", "/memos/url-summary?shared=1");
    window.sessionStorage.setItem(
      SHARE_STORAGE_KEY,
      JSON.stringify({
        title: "ページタイトル",
        text: "",
        url: "https://example.com/article",
        receivedAt: Date.now(),
      }),
    );
    mount(<UrlSummaryForm categories={[]} />);

    await expect
      .element(page.getByRole("textbox", { name: "要約するページのURL" }))
      .toHaveValue("https://example.com/article");
    expect(window.sessionStorage.getItem(SHARE_STORAGE_KEY)).toBeNull();
  });
});

describe.each(["通信失敗", "サーバー拒否"])("添付の2件目で%s", (failure) => {
  async function selectThreeFiles() {
    const sent: string[] = [];
    vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/attachments/quota"))
        return Response.json({
          used: 0,
          remaining: 100,
          limit: 100,
          maxFileBytes: 100,
          maxFilesPerMemo: 5,
        });
      if (url.endsWith("/api/memos/create"))
        return Response.json({ memoId: "memo-1" });
      if (!url.endsWith("/api/memos/memo-1/attachments")) throw new Error(url);
      if (!(init?.body instanceof FormData))
        throw new Error("FormData が必要です");
      const file = init.body.get("original");
      if (!(file instanceof File)) throw new Error("原本が必要です");
      sent.push(file.name);
      if (file.name === "b.txt") {
        if (failure === "通信失敗") throw new TypeError("offline");
        return Response.json({ message: "容量不足" }, { status: 409 });
      }
      return Response.json({
        attachment: {
          id: file.name,
          fileName: file.name,
          contentType: "text/plain",
          sizeBytes: 1,
        },
      });
    });
    await page
      .getByLabelText("追加するファイル")
      .upload(
        ["a.txt", "b.txt", "c.txt"].map(
          (name) => new File(["x"], name, { type: "text/plain" }),
        ),
      );
    await expect.element(page.getByText("c.txt・1 B")).toBeVisible();
    return sent;
  }
  it("作成は後続を送り失敗分だけ再試行する", async () => {
    mount(<CreateMemoForm categories={[]} />);
    await page.getByRole("textbox", { name: "タイトル" }).fill("添付");
    const sent = await selectThreeFiles();
    await page.getByRole("button", { name: "メモを作成" }).click();
    const retry = page.getByRole("button", { name: "残りの添付を再試行" });
    await expect.element(retry).toBeEnabled();
    expect(sent).toEqual(["a.txt", "b.txt", "c.txt"]);
    await retry.click();
    await expect.element(retry).toBeEnabled();
    expect(sent).toEqual(["a.txt", "b.txt", "c.txt", "b.txt"]);
  });
  it("一覧は通信失敗時だけ停止し選択を解除する", async () => {
    mount(<AttachmentManager memoId="memo-1" />);
    const sent = await selectThreeFiles();
    const save = page.getByRole("button", { name: "添付を保存" });
    await save.click();
    const interrupted = failure === "通信失敗";
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent(
        interrupted
          ? "通信に失敗しました。もう一度お試しください。"
          : "b.txt: 容量不足",
      );
    expect(sent).toEqual(
      interrupted ? ["a.txt", "b.txt"] : ["a.txt", "b.txt", "c.txt"],
    );
    await expect.element(save).not.toBeInTheDocument();
    await expect
      .element(page.getByLabelText("追加するファイル"))
      .toHaveValue("");
  });
});

describe("添付ファイル管理", () => {
  it("添付保存後にファイル選択を解除して成功通知を自動で消す", async () => {
    vi.spyOn(window, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/attachments/quota") {
        return Response.json({
          used: 0,
          limit: 524_288_000,
          remaining: 524_288_000,
          maxFileBytes: 26_214_400,
          maxFilesPerMemo: 5,
        });
      }
      return Response.json({
        attachment: {
          id: "attachment-1",
          memoId: "memo-1",
          userId: "user-1",
          r2Key: "user-1/memo-1/attachment-1",
          fileName: "sample.mp3",
          contentType: "audio/mpeg",
          sizeBytes: 3,
          mediaWidth: null,
          mediaHeight: null,
          etag: "etag-1",
          createdAt: new Date().toISOString(),
        },
        quota: {
          used: 3,
          limit: 524_288_000,
          remaining: 524_287_997,
          maxFileBytes: 26_214_400,
          maxFilesPerMemo: 5,
        },
      });
    });
    mount(
      <AttachmentManager
        initialAttachments={[
          {
            id: "audio-1",
            memoId: "memo-1",
            userId: "user-1",
            r2Key: "user-1/memo-1/audio-1",
            thumbnailR2Key: null,
            thumbnailContentType: null,
            thumbnailSizeBytes: null,
            fileName: "sample.mp3",
            contentType: "audio/mpeg",
            sizeBytes: 3,
            mediaWidth: null,
            mediaHeight: null,
            etag: "etag-audio",
            createdAt: new Date().toISOString(),
          },
          {
            id: "video-1",
            memoId: "memo-1",
            userId: "user-1",
            r2Key: "user-1/memo-1/video-1",
            thumbnailR2Key: null,
            thumbnailContentType: null,
            thumbnailSizeBytes: null,
            fileName: "sample.mp4",
            contentType: "video/mp4",
            sizeBytes: 3,
            mediaWidth: 1920,
            mediaHeight: 1080,
            etag: "etag-video",
            createdAt: new Date().toISOString(),
          },
        ]}
        memoId="memo-1"
      />,
    );
    expect(
      Array.from(
        document.querySelectorAll<HTMLMediaElement>("audio, video"),
      ).map((media) => media.volume),
    ).toEqual([0.25, 0.25]);
    const audio = document.querySelector<HTMLAudioElement>("audio");
    const video = document.querySelector<HTMLVideoElement>("video");
    expect((audio as HTMLAudioElement & { loading?: string })?.loading).toBe(
      "lazy",
    );
    expect((video as HTMLVideoElement & { loading?: string })?.loading).toBe(
      "lazy",
    );
    expect(video?.preload).toBe("metadata");
    expect(video?.width).toBe(1920);
    expect(video?.height).toBe(1080);

    const input =
      document.querySelector<HTMLInputElement>('input[type="file"]');
    expect(input).not.toBeNull();
    const transfer = new DataTransfer();
    transfer.items.add(new File(["abc"], "sample.mp3", { type: "audio/mpeg" }));
    if (input) {
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }

    await expect
      .element(page.getByRole("button", { name: "添付を保存" }))
      .toBeEnabled();
    await page.getByRole("button", { name: "添付を保存" }).click();

    const status = page.getByRole("status");
    await expect.element(status).toHaveTextContent("1件の添付を保存しました。");
    expect(input?.value).toBe("");

    await expect.element(status).not.toBeInTheDocument();
  });
});
