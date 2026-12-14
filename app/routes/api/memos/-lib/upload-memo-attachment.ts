import type { ParsedAttachmentUpload } from "@/features/attachments/server/attachment-upload";
import { putR2ObjectWithKnownLength } from "@/features/attachments/server/r2-upload";
import {
  releaseAttachmentReservation,
  reserveAttachmentUpload,
} from "@/features/attachments/server/upload-reservations";
import { cleanupR2Keys } from "./attachments";

export async function uploadMemoAttachment(
  env: Pick<CloudflareBindings, "MY_MEMO_D1" | "MY_MEMO_FILES">,
  {
    userId,
    memoId,
    upload,
    r2Key,
    mode,
  }: {
    userId: string;
    memoId: string;
    upload: ParsedAttachmentUpload;
    r2Key: string;
    mode: "edit" | "direct";
  },
) {
  const thumbnailR2Key = upload.thumbnail ? `${r2Key}.thumbnail` : null;
  const declaredSize = upload.original.size;
  const reservation = await reserveAttachmentUpload(env.MY_MEMO_D1, {
    userId,
    memoId,
    r2Key,
    thumbnailR2Key,
    sizeBytes: declaredSize,
  });
  if (!reservation) {
    return {
      ok: false,
      status: 409,
      message: "添付容量またはファイル数の上限に達しました。",
    } as const;
  }
  const cleanup = async (reason: "upload" | "size_mismatch" = "upload") => {
    await cleanupR2Keys(
      env.MY_MEMO_FILES,
      [r2Key, thumbnailR2Key].filter((key): key is string => Boolean(key)),
      {
        event:
          mode === "edit"
            ? `memo_edit_attachment_${reason}_cleanup_failed`
            : "memo_attachment_cleanup_failed",
        memoId,
      },
    );
    await releaseAttachmentReservation(env.MY_MEMO_D1, userId, reservation.id);
  };

  let thumbnailObject: R2Object | null = null;
  let object: R2Object;
  try {
    object = await putR2ObjectWithKnownLength(
      env.MY_MEMO_FILES,
      r2Key,
      upload.original.stream(),
      declaredSize,
      {
        httpMetadata: {
          contentType: upload.contentType,
        },
      },
    );
    if (upload.thumbnail && thumbnailR2Key) {
      thumbnailObject = await putR2ObjectWithKnownLength(
        env.MY_MEMO_FILES,
        thumbnailR2Key,
        upload.thumbnail.stream(),
        upload.thumbnail.size,
        { httpMetadata: { contentType: upload.thumbnail.type } },
      );
    }
  } catch (error) {
    await cleanup();
    console.error(
      JSON.stringify({
        event:
          mode === "edit"
            ? "memo_edit_attachment_upload_failed"
            : "memo_attachment_upload_failed",
        memoId,
        errorType: error instanceof Error ? error.name : "UnknownError",
      }),
    );

    return {
      ok: false,
      status: 502,
      message: "ファイルをアップロードできませんでした。",
    } as const;
  }
  if (
    object.size !== declaredSize ||
    (upload.thumbnail && thumbnailObject?.size !== upload.thumbnail.size)
  ) {
    await cleanup("size_mismatch");
    if (mode === "direct")
      console.error(
        JSON.stringify({
          event: "memo_attachment_size_mismatch",
          memoId,
          declaredSize,
          actualSize: object.size,
          thumbnailDeclaredSize: upload.thumbnail?.size,
          thumbnailActualSize: thumbnailObject?.size,
        }),
      );
    return {
      ok: false,
      status: 400,
      message: "ファイルサイズを確認できませんでした。",
    } as const;
  }
  return {
    ok: true,
    reservation,
    object,
    thumbnailR2Key,
    thumbnailObject,
    cleanup,
  } as const;
}
