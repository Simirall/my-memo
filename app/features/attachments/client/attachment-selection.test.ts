import { describe, expect, it, vi } from "vitest";
import { selectAttachments } from "./attachment-selection";

vi.mock("./attachment-upload-client", () => ({
  prepareAttachmentUpload: async (file: File) => {
    if (file.name === "broken.png") throw new Error("寸法取得失敗");
    return { file, dimensions: null, thumbnail: null };
  },
}));

describe("添付の追加", () => {
  it("既存の画像・音声・動画プレビュー形式を受け付ける", async () => {
    const selected = await selectAttachments(
      [
        new File(["image"], "image.png", { type: "image/png" }),
        new File(["audio"], "audio.mp3", { type: "audio/mpeg" }),
        new File(["video"], "video.mp4", { type: "video/mp4" }),
      ],
      {
        source: "clipboard",
        quota: {
          maxFilesPerMemo: 5,
          maxFileBytes: 10,
          remaining: 20,
        },
      },
    );

    expect(selected.accepted.map(({ file }) => file.name)).toEqual([
      "image.png",
      "audio.mp3",
      "video.mp4",
    ]);
    expect(selected.rejected).toHaveLength(0);
  });

  it("対応形式を順番に追加し、非対応形式と上限超過を理由付きで返す", async () => {
    const selected = await selectAttachments(
      [
        new File(["a"], "audio.mp3", { type: "audio/mpeg" }),
        new File(["b"], "note.txt", { type: "text/plain" }),
        new File(["123456"], "large.mp3", { type: "audio/mpeg" }),
        new File(["c"], "last.mp3", { type: "audio/mpeg" }),
      ],
      {
        source: "clipboard",
        quota: {
          maxFilesPerMemo: 2,
          maxFileBytes: 5,
          remaining: 10,
        },
      },
    );

    expect(selected.accepted.map(({ file }) => file.name)).toEqual([
      "audio.mp3",
      "last.mp3",
    ]);
    expect(selected.rejected.map(({ reason }) => reason)).toEqual([
      "unsupported",
      "file-size",
    ]);
    expect(selected.status).toContain("非対応形式1件、ファイルサイズ超過1件");
  });

  it("既存候補の件数と容量を含めて後続メディアを除外する", async () => {
    const selected = await selectAttachments(
      [new File(["1234"], "next.mp3", { type: "audio/mpeg" })],
      {
        source: "clipboard",
        pending: [{ file: new File(["12345"], "queued") }],
        quota: {
          maxFilesPerMemo: 5,
          maxFileBytes: 10,
          remaining: 8,
        },
      },
    );

    expect(selected.accepted).toHaveLength(0);
    expect(selected.rejected[0]?.reason).toBe("quota");
  });

  it.each(["picker", "clipboard"] as const)(
    "%s で削除予定分を戻し、容量超過や寸法取得失敗で枠を消費しない",
    async (source) => {
      const image = (name: string, data: string) =>
        new File([data], name, { type: "image/png" });
      const result = await selectAttachments(
        [
          image("over.png", "1234"),
          image("broken.png", "123"),
          image("fits.png", "123"),
          image("extra.png", "1"),
        ],
        {
          source,
          quota: { remaining: 1, maxFilesPerMemo: 3, maxFileBytes: 4 },
          attachments: [
            { id: "keep", sizeBytes: 10 },
            { id: "remove", sizeBytes: 3 },
          ],
          deletedAttachmentIds: ["remove"],
          pending: [{ file: image("pending.png", "1") }],
        },
      );
      expect(result.accepted.map(({ file }) => file.name)).toEqual([
        "fits.png",
      ]);
      expect(result.rejected.map(({ reason }) => reason)).toEqual([
        "quota",
        "dimensions",
        "file-count",
      ]);
    },
  );

  it("ファイル選択では残容量が無制限なら一般ファイルも受け入れる", async () => {
    const result = await selectAttachments(
      [new File(["abc"], "doc.pdf", { type: "application/pdf" })],
      {
        source: "picker",
        quota: { remaining: null, maxFilesPerMemo: 1, maxFileBytes: 3 },
      },
    );
    expect(result.accepted).toHaveLength(1);
  });
});
