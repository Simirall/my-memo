import { getAttachmentPreviewKind } from "@/features/attachments/model/attachment-constants";

export function getClipboardFiles(
  event: Pick<ClipboardEvent, "clipboardData">,
): File[] {
  return Array.from(event.clipboardData?.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

export function hasSupportedClipboardMedia(
  files: ReadonlyArray<File>,
): boolean {
  return files.some((file) => getAttachmentPreviewKind(file.type) !== null);
}

export function shouldCaptureClipboardPaste(
  event: Pick<ClipboardEvent, "clipboardData" | "target">,
  contentElement: HTMLTextAreaElement | null,
): boolean {
  const isEditable = (element: Element | null) =>
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement ||
    (element instanceof HTMLElement && element.isContentEditable);
  const target = event.target instanceof Element ? event.target : null;
  const active = document.activeElement;

  if (target === contentElement || active === contentElement) return true;
  if (isEditable(target) || isEditable(active)) return false;
  return true;
}
