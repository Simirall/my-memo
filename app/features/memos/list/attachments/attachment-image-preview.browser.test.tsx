import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "@/tests/browser/render";
import AttachmentManager from "./$attachment-manager";

const attachments = [
  {
    id: "image-1",
    memoId: "memo-1",
    userId: "user-1",
    r2Key: "user-1/memo-1/image-1",
    thumbnailR2Key: "user-1/memo-1/image-1.thumbnail",
    thumbnailContentType: "image/avif",
    thumbnailSizeBytes: 5,
    fileName: "first.png",
    contentType: "image/png",
    sizeBytes: 10,
    mediaWidth: 800,
    mediaHeight: 600,
    etag: "etag-1",
    createdAt: "2026-08-09 00:00:00",
  },
  {
    id: "audio-1",
    memoId: "memo-1",
    userId: "user-1",
    r2Key: "user-1/memo-1/audio-1",
    thumbnailR2Key: null,
    thumbnailContentType: null,
    thumbnailSizeBytes: null,
    fileName: "sound.mp3",
    contentType: "audio/mpeg",
    sizeBytes: 10,
    mediaWidth: null,
    mediaHeight: null,
    etag: "etag-audio",
    createdAt: "2026-08-09 00:00:00",
  },
  {
    id: "image-2",
    memoId: "memo-1",
    userId: "user-1",
    r2Key: "user-1/memo-1/image-2",
    thumbnailR2Key: "user-1/memo-1/image-2.thumbnail",
    thumbnailContentType: "image/avif",
    thumbnailSizeBytes: 5,
    fileName: "second.png",
    contentType: "image/png",
    sizeBytes: 10,
    mediaWidth: 1200,
    mediaHeight: 900,
    etag: "etag-2",
    createdAt: "2026-08-09 00:00:00",
  },
] as const;

const mount = () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  render(
    <AttachmentManager
      initialAttachments={attachments}
      memoId="memo-1"
      readOnly
    />,
    container,
  );
};

const getDialog = () =>
  document.querySelector<HTMLDialogElement>("[data-attachment-image-dialog]");

const getViewport = () =>
  document.querySelector<HTMLElement>("[data-attachment-preview-viewport]");

const previewImage = () =>
  page.getByRole("dialog").getByRole("img", { name: /^(first|second)\.png$/ });

const displayedScale = () => {
  const image = previewImage().element() as HTMLImageElement;
  return image.getBoundingClientRect().width / image.offsetWidth;
};

const zoomInWithWheel = () => {
  const wheel = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    ctrlKey: true,
    deltaY: -100,
  });
  getViewport()?.dispatchEvent(wheel);
  return wheel;
};

const pointer = (
  type: string,
  {
    id = 1,
    pointerType = "touch",
    x,
    y,
  }: { id?: number; pointerType?: "mouse" | "touch"; x: number; y: number },
) =>
  new PointerEvent(type, {
    bubbles: true,
    clientX: x,
    clientY: y,
    pointerId: id,
    pointerType,
  });

afterEach(() => {
  document.body.replaceChildren();
});

describe("メモ一覧の画像拡大プレビュー", () => {
  it("画像をクリックしてファイル名と画像枚数を表示し、閉じた後にフォーカスを戻す", async () => {
    mount();
    const opener = page.getByRole("button", {
      name: "画像「first.png」を拡大表示",
    });
    expect(opener.element().querySelector("img")).toHaveAttribute(
      "src",
      "/api/attachments/image-1?variant=thumbnail",
    );
    expect(
      document.querySelector("[data-attachment-preview-image]"),
    ).not.toHaveAttribute("src");
    await opener.click();

    await expect.element(page.getByRole("dialog")).toBeVisible();
    await expect.element(page.getByText("first.png").last()).toBeVisible();
    await expect.element(page.getByText("1 / 2")).toBeVisible();
    expect(
      document.querySelector("[data-attachment-preview-image]"),
    ).toHaveAttribute("src", "/api/attachments/image-1?preview=1");
    const modalBox = getDialog()?.querySelector<HTMLElement>(".modal-box");
    if (modalBox) modalBox.style.transition = "opacity 500ms";

    await page
      .getByRole("button", { name: "画像プレビューを閉じる" })
      .first()
      .click();
    expect(getDialog()?.open).toBe(false);
    expect(
      document.querySelector("[data-attachment-preview-image]"),
    ).toHaveAttribute("src", "/api/attachments/image-1?preview=1");
    await expect
      .poll(() =>
        document
          .querySelector("[data-attachment-preview-image]")
          ?.hasAttribute("src"),
      )
      .toBe(false);
    expect(document.activeElement).toBe(opener.element());
  });

  it("閉じた後に別画像を開くときは新しい画像を描画してからモーダルを表示する", async () => {
    mount();
    await page
      .getByRole("button", { name: "画像「first.png」を拡大表示" })
      .click();
    const dialog = getDialog();
    dialog?.close();
    await expect
      .poll(() => document.activeElement?.getAttribute("aria-label"))
      .toBe("画像「first.png」を拡大表示");

    const sourcesAtOpen: Array<string | null> = [];
    const originalShowModal = dialog?.showModal.bind(dialog);
    if (dialog && originalShowModal) {
      dialog.showModal = () => {
        sourcesAtOpen.push(
          dialog
            .querySelector("[data-attachment-preview-image]")
            ?.getAttribute("src") ?? null,
        );
        originalShowModal();
      };
    }

    await page
      .getByRole("button", { name: "画像「second.png」を拡大表示" })
      .click();

    await expect.element(page.getByRole("dialog")).toBeVisible();
    expect(sourcesAtOpen).toEqual(["/api/attachments/image-2?preview=1"]);
  });

  it("同じメモの画像を切り替えると等倍に戻り、端では次の画像に進めない", async () => {
    mount();
    await page
      .getByRole("button", { name: "画像「first.png」を拡大表示" })
      .click();

    await expect
      .element(page.getByRole("button", { name: "前へ" }))
      .toBeDisabled();
    zoomInWithWheel();
    await expect.poll(displayedScale).toBeGreaterThan(1);
    await page.getByRole("button", { name: "次へ" }).click();
    await expect.element(page.getByText("2 / 2")).toBeVisible();
    await expect.poll(displayedScale).toBeCloseTo(1);
    await expect
      .element(page.getByRole("button", { name: "次へ" }))
      .toBeDisabled();
    expect(
      document.querySelector("[data-attachment-preview-image]"),
    ).toHaveAttribute("src", "/api/attachments/image-2?preview=1");

    getDialog()?.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "ArrowLeft" }),
    );
    await expect.element(page.getByText("1 / 2")).toBeVisible();
  });

  it("ホイールとモバイルのダブルタップで拡大する", async () => {
    mount();
    await page
      .getByRole("button", { name: "画像「first.png」を拡大表示" })
      .click();
    const viewport = getViewport();
    const wheel = zoomInWithWheel();
    expect(wheel.defaultPrevented).toBe(true);
    await expect.poll(displayedScale).toBeGreaterThan(1);

    viewport?.dispatchEvent(pointer("pointerdown", { x: 100, y: 100 }));
    viewport?.dispatchEvent(pointer("pointerup", { x: 100, y: 100 }));
    viewport?.dispatchEvent(pointer("pointerdown", { x: 100, y: 100 }));
    viewport?.dispatchEvent(pointer("pointerup", { x: 100, y: 100 }));
    await expect.poll(displayedScale).toBeCloseTo(1);
    viewport?.dispatchEvent(pointer("pointerdown", { x: 100, y: 100 }));
    viewport?.dispatchEvent(pointer("pointerup", { x: 100, y: 100 }));
    viewport?.dispatchEvent(pointer("pointerdown", { x: 100, y: 100 }));
    viewport?.dispatchEvent(pointer("pointerup", { x: 100, y: 100 }));
    await expect.poll(displayedScale).toBeGreaterThan(1);
  });

  it("初期表示をcontainにし、画像の標準ドラッグよりプレビュー操作を優先する", async () => {
    mount();
    await page
      .getByRole("button", { name: "画像「first.png」を拡大表示" })
      .click();
    const viewport = getViewport();
    const image = document.querySelector<HTMLImageElement>(
      "[data-attachment-preview-image]",
    );

    expect(getComputedStyle(image as HTMLImageElement).objectFit).toBe(
      "contain",
    );
    expect(image?.draggable).toBe(false);
    expect(
      image?.dispatchEvent(
        new DragEvent("dragstart", { bubbles: true, cancelable: true }),
      ),
    ).toBe(false);
    expect(
      viewport?.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          cancelable: true,
          clientX: 100,
          clientY: 100,
          pointerId: 1,
          pointerType: "mouse",
        }),
      ),
    ).toBe(false);
  });

  it("PCでは画像領域のシングルクリックで閉じる", async () => {
    mount();
    await page
      .getByRole("button", { name: "画像「first.png」を拡大表示" })
      .click();
    const viewport = getViewport();

    viewport?.dispatchEvent(
      pointer("pointerdown", {
        pointerType: "mouse",
        x: 100,
        y: 100,
      }),
    );
    viewport?.dispatchEvent(
      pointer("pointerup", { pointerType: "mouse", x: 100, y: 100 }),
    );
    viewport?.dispatchEvent(new MouseEvent("click", { bubbles: true }));

    expect(getDialog()?.open).toBe(false);
  });

  it("モバイルのタップとPCのドラッグ終了では閉じない", async () => {
    mount();
    await page
      .getByRole("button", { name: "画像「first.png」を拡大表示" })
      .click();
    const viewport = getViewport();

    viewport?.dispatchEvent(pointer("pointerdown", { x: 100, y: 100 }));
    viewport?.dispatchEvent(pointer("pointerup", { x: 100, y: 100 }));
    viewport?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(getDialog()?.open).toBe(true);

    viewport?.dispatchEvent(
      pointer("pointerdown", {
        pointerType: "mouse",
        x: 100,
        y: 100,
      }),
    );
    viewport?.dispatchEvent(
      pointer("pointermove", {
        pointerType: "mouse",
        x: 150,
        y: 100,
      }),
    );
    viewport?.dispatchEvent(
      pointer("pointerup", { pointerType: "mouse", x: 150, y: 100 }),
    );
    viewport?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(getDialog()?.open).toBe(true);
  });

  it("pointercancelでは画像切替やモーダル終了を確定しない", async () => {
    mount();
    await page
      .getByRole("button", { name: "画像「first.png」を拡大表示" })
      .click();
    const viewport = getViewport();
    Object.defineProperty(viewport, "clientWidth", {
      configurable: true,
      value: 500,
    });
    Object.defineProperty(viewport, "clientHeight", {
      configurable: true,
      value: 500,
    });

    const horizontalOffset = () =>
      new DOMMatrixReadOnly(
        getComputedStyle(previewImage().element()).transform,
      ).m41;
    const initialOffset = horizontalOffset();
    viewport?.dispatchEvent(pointer("pointerdown", { x: 400, y: 250 }));
    viewport?.dispatchEvent(pointer("pointermove", { x: 200, y: 250 }));
    await expect.poll(horizontalOffset).toBeLessThan(initialOffset);
    viewport?.dispatchEvent(pointer("pointercancel", { x: 200, y: 250 }));

    expect(getDialog()?.open).toBe(true);
    await expect.element(page.getByText("1 / 2")).toBeVisible();
    await expect.poll(horizontalOffset).toBeCloseTo(initialOffset);
  });

  it("等倍の横スワイプで画像を切り替える", async () => {
    mount();
    await page
      .getByRole("button", { name: "画像「first.png」を拡大表示" })
      .click();
    const viewport = getViewport();
    Object.defineProperty(viewport, "clientWidth", {
      configurable: true,
      value: 500,
    });
    Object.defineProperty(viewport, "clientHeight", {
      configurable: true,
      value: 500,
    });

    viewport?.dispatchEvent(pointer("pointerdown", { x: 400, y: 250 }));
    viewport?.dispatchEvent(pointer("pointermove", { x: 250, y: 250 }));
    viewport?.dispatchEvent(pointer("pointerup", { x: 250, y: 250 }));

    await expect.element(page.getByText("2 / 2")).toBeVisible();
  });

  it("等倍の短い縦ドラッグでは戻り、20パーセント以上なら閉じる", async () => {
    mount();
    await page
      .getByRole("button", { name: "画像「first.png」を拡大表示" })
      .click();
    const viewport = getViewport();
    Object.defineProperty(viewport, "clientWidth", {
      configurable: true,
      value: 500,
    });
    Object.defineProperty(viewport, "clientHeight", {
      configurable: true,
      value: 500,
    });

    viewport?.dispatchEvent(pointer("pointerdown", { x: 250, y: 200 }));
    viewport?.dispatchEvent(pointer("pointermove", { x: 250, y: 250 }));
    viewport?.dispatchEvent(pointer("pointerup", { x: 250, y: 250 }));
    expect(getDialog()?.open).toBe(true);

    viewport?.dispatchEvent(pointer("pointerdown", { x: 250, y: 200 }));
    viewport?.dispatchEvent(pointer("pointermove", { x: 250, y: 320 }));
    viewport?.dispatchEvent(pointer("pointerup", { x: 250, y: 320 }));
    expect(getDialog()?.open).toBe(false);
  });

  it("ピンチを3倍までに制限し、拡大時の縦操作を閉じる操作にしない", async () => {
    mount();
    await page
      .getByRole("button", { name: "画像「first.png」を拡大表示" })
      .click();
    const viewport = getViewport();
    Object.defineProperty(viewport, "clientWidth", {
      configurable: true,
      value: 500,
    });
    Object.defineProperty(viewport, "clientHeight", {
      configurable: true,
      value: 500,
    });

    viewport?.dispatchEvent(pointer("pointerdown", { id: 1, x: 100, y: 200 }));
    viewport?.dispatchEvent(pointer("pointerdown", { id: 2, x: 200, y: 200 }));
    viewport?.dispatchEvent(pointer("pointermove", { id: 2, x: 500, y: 200 }));
    await expect.poll(displayedScale).toBeCloseTo(3, 1);
    viewport?.dispatchEvent(pointer("pointerup", { id: 2, x: 500, y: 200 }));
    viewport?.dispatchEvent(pointer("pointerup", { id: 1, x: 100, y: 400 }));
    expect(getDialog()?.open).toBe(true);
  });

  it("画像の読み込みに失敗してもモーダルを閉じて再表示できる", async () => {
    mount();
    const opener = page.getByRole("button", {
      name: "画像「first.png」を拡大表示",
    });
    await opener.click();
    document
      .querySelector("[data-attachment-preview-image]")
      ?.dispatchEvent(new Event("error"));
    expect(getDialog()?.open).toBe(true);

    getDialog()?.close();
    await opener.click();
    await expect.element(page.getByRole("dialog")).toBeVisible();
  });
});
