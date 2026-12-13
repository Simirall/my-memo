import {
  getAttachmentPreviewKind,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MEMO,
} from "@/features/attachments/model/attachment-constants";
import type { AttachmentQuota } from "@/features/attachments/server/attachments";
import {
  type PendingAttachmentUpload,
  prepareAttachmentUpload,
} from "./attachment-upload-client";

type AttachmentRejectionReason =
  | "unsupported"
  | "file-size"
  | "file-count"
  | "quota"
  | "dimensions";

export type AttachmentRejection = {
  file: File;
  reason: AttachmentRejectionReason;
};

type SelectionOptions = {
  source: "picker" | "clipboard";
  quota: Pick<
    AttachmentQuota,
    "remaining" | "maxFilesPerMemo" | "maxFileBytes"
  >;
  attachments?: readonly { id: string; sizeBytes: number }[];
  deletedAttachmentIds?: readonly string[];
  pending?: readonly { file: File }[];
};

export async function selectAttachments(
  files: readonly File[],
  {
    source,
    quota,
    attachments = [],
    deletedAttachmentIds = [],
    pending = [],
  }: SelectionOptions,
) {
  const accepted: PendingAttachmentUpload[] = [];
  const rejected: AttachmentRejection[] = [];
  const maxFiles = Math.min(quota.maxFilesPerMemo, MAX_ATTACHMENTS_PER_MEMO);
  const maxFileBytes = Math.min(quota.maxFileBytes, MAX_ATTACHMENT_BYTES);
  let count = pending.length;
  let remaining = quota.remaining ?? Infinity;
  for (const attachment of attachments) {
    if (deletedAttachmentIds.includes(attachment.id))
      remaining += attachment.sizeBytes;
    else count++;
  }
  for (const { file } of pending) remaining -= file.size;

  for (const file of files) {
    if (
      source === "clipboard" &&
      getAttachmentPreviewKind(file.type) === null
    ) {
      rejected.push({ file, reason: "unsupported" });
    } else if (file.size > maxFileBytes) {
      rejected.push({ file, reason: "file-size" });
    } else if (count >= maxFiles) {
      rejected.push({ file, reason: "file-count" });
    } else if (file.size > remaining) {
      rejected.push({ file, reason: "quota" });
    } else {
      try {
        accepted.push(await prepareAttachmentUpload(file));
        count++;
        remaining -= file.size;
      } catch {
        rejected.push({ file, reason: "dimensions" });
      }
    }
  }
  const details = formatAttachmentRejections(rejected);
  const message = accepted.length
    ? source === "clipboard"
      ? `${accepted.length}件のメディアを追加しました。`
      : `${accepted.length}件を追加予定にしました。`
    : source === "clipboard"
      ? "貼り付けたメディアを追加できませんでした。"
      : "ファイルを追加できませんでした。";
  return {
    accepted,
    rejected,
    status: details ? `${message}（${details}）` : message,
  };
}

function formatAttachmentRejections(
  rejected: ReadonlyArray<AttachmentRejection>,
): string {
  const counts = new Map<AttachmentRejectionReason, number>();
  for (const { reason } of rejected) {
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  const labels: ReadonlyArray<readonly [AttachmentRejectionReason, string]> = [
    ["unsupported", "非対応形式"],
    ["file-size", "ファイルサイズ超過"],
    ["file-count", "添付件数超過"],
    ["quota", "添付容量超過"],
    ["dimensions", "寸法確認失敗"],
  ];
  return labels
    .flatMap(([reason, label]) => {
      const count = counts.get(reason);
      return count ? [`${label}${count}件`] : [];
    })
    .join("、");
}
