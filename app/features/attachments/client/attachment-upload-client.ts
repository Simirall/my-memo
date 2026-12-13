import {
  type GeneratedThumbnail,
  generateImageThumbnail,
} from "@/features/attachments/client/image-thumbnail";
import { getAttachmentPreviewKind } from "@/features/attachments/model/attachment-constants";
import { buildAttachmentUploadForm } from "@/features/attachments/server/attachment-upload";
import type { AttachmentQuota } from "@/features/attachments/server/attachments";
import type { memoAttachmentsTable } from "@/schema";
import { readMediaDimensions } from "./media-dimensions";

export type PendingAttachmentUpload = {
  file: File;
  dimensions: Awaited<ReturnType<typeof readMediaDimensions>>;
  thumbnail: GeneratedThumbnail | null;
};

export const prepareAttachmentUpload = async (
  file: File,
): Promise<PendingAttachmentUpload> => {
  const kind = getAttachmentPreviewKind(file.type);
  const [dimensions, thumbnail] = await Promise.all([
    readMediaDimensions(file, kind),
    kind === "image" ? generateImageThumbnail(file) : Promise.resolve(null),
  ]);
  return { file, dimensions, thumbnail };
};

export const getAttachmentUploadBody = (pending: PendingAttachmentUpload) =>
  buildAttachmentUploadForm(
    pending.file,
    pending.thumbnail,
    pending.dimensions,
  );

export async function uploadMemoAttachment(
  memoId: string,
  pending: PendingAttachmentUpload,
) {
  try {
    const response = await fetch(`/api/memos/${memoId}/attachments`, {
      method: "POST",
      headers: { Accept: "application/json" },
      body: getAttachmentUploadBody(pending),
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as {
        message?: string;
      } | null;
      return {
        kind: "rejected",
        message: payload?.message ?? "アップロードに失敗しました。",
      } as const;
    }
    const payload = (await response.json()) as {
      attachment?: typeof memoAttachmentsTable.$inferSelect;
      quota?: AttachmentQuota | null;
    };
    return {
      kind: "saved",
      attachment: payload.attachment,
      quota: payload.quota,
    } as const;
  } catch {
    return { kind: "communication-error" } as const;
  }
}
