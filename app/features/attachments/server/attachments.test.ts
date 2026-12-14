import { describe, expect, it } from "vitest";
import { parseAttachmentRange } from "./attachments";

describe("添付ファイルのHTTP Range", () => {
  it.each([
    ["bytes=0-", { offset: 0, length: 10 }],
    ["bytes=2-4", { offset: 2, length: 3 }],
    ["bytes=-3", { offset: 7, length: 3 }],
    ["bytes=10-", null],
    ["bytes=0-1,4-5", null],
  ])("10バイトのファイルの範囲 %s を判定する", (range, expected) => {
    expect(parseAttachmentRange(range, 10)).toEqual(expected);
  });
});
