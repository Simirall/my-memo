import { expect, it, vi } from "vitest";
import { MAX_ANONYMOUS_SHARE_BYTES, parseBoundedBody } from "./share/receive";

it("申告サイズのない本文は受信中に上限を超えた時点で読み取りを止める", async () => {
  const cancel = vi.fn();
  const encoder = new TextEncoder();
  const prefix =
    '--test\r\nContent-Disposition: form-data; name="text"\r\n\r\n';
  const chunks = [
    encoder.encode(
      prefix + "a".repeat(MAX_ANONYMOUS_SHARE_BYTES - prefix.length),
    ),
    encoder.encode("b"),
    encoder.encode("\r\n--test--\r\n"),
  ];
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const next = chunks.shift();
        if (next) controller.enqueue(next);
        else controller.close();
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
  const request = new Request("https://example.test/share", {
    method: "POST",
    body,
    headers: { "Content-Type": "multipart/form-data; boundary=test" },
    duplex: "half",
  } as RequestInit & { duplex: "half" });

  await expect(
    parseBoundedBody(request, MAX_ANONYMOUS_SHARE_BYTES),
  ).rejects.toMatchObject({ status: 413 });
  expect(cancel).toHaveBeenCalledOnce();
  expect(chunks).toHaveLength(1);
});
