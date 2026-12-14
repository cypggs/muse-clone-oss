import type { ChatAttachment } from "../types/contracts";

export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024; // 8 MiB client cap
export const MAX_ATTACHMENTS_PER_MESSAGE = 6;
export const IMAGE_ACCEPT_TYPES =
  "image/png,image/jpeg,image/webp,image/gif";

const SUPPORTED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export interface PendingAttachment {
  localId: string;
  chatId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  kind: "image" | "file";
  status: "uploading" | "ready";
  previewUrl?: string;
  attachment?: ChatAttachment;
}

export function inferAttachmentKind(
  mimeType?: string | null,
  filename?: string | null
): "image" | "file" {
  const normMime = (mimeType || "").trim().toLowerCase();
  if (SUPPORTED_IMAGE_MIMES.has(normMime)) {
    return "image";
  }
  const normName = (filename || "").trim().toLowerCase();
  if (/\.(png|jpe?g|webp|gif)$/.test(normName)) {
    return "image";
  }
  return "file";
}

export function normalizeUploadFilename(
  file: { name?: string | null; type?: string | null },
  index = 0
): string {
  const rawName = (file.name || "").trim();
  if (rawName && rawName !== "image.png" && rawName !== "blob") {
    return rawName;
  }

  const mime = (file.type || "").trim().toLowerCase();
  let ext = "bin";
  if (mime === "image/png") ext = "png";
  else if (mime === "image/jpeg") ext = "jpg";
  else if (mime === "image/webp") ext = "webp";
  else if (mime === "image/gif") ext = "gif";
  else if (mime === "text/plain") ext = "txt";

  const prefix = mime.startsWith("image/") ? "pasted-image" : "upload";
  const suffix = index > 0 ? `-${index + 1}` : "";
  return `${prefix}${suffix}.${ext}`;
}

export function validateIncomingFiles<
  T extends { name?: string | null; size: number; type?: string | null },
>(
  files: T[],
  existingCount: number
): { accepted: T[]; errors: string[] } {
  const accepted: T[] = [];
  const errors: string[] = [];

  if (existingCount >= MAX_ATTACHMENTS_PER_MESSAGE) {
    return {
      accepted,
      errors: [
        `You can attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files per message.`,
      ],
    };
  }

  let hitCountCap = false;

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const displayName = normalizeUploadFilename(file, i);

    if (file.size <= 0) {
      errors.push(`Cannot attach empty file "${displayName}".`);
      continue;
    }

    if (file.size > MAX_ATTACHMENT_BYTES) {
      errors.push(`"${displayName}" exceeds the 8 MB file size limit.`);
      continue;
    }

    if (existingCount + accepted.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
      if (!hitCountCap) {
        errors.push(
          `You can attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files per message.`
        );
        hitCountCap = true;
      }
      continue;
    }

    accepted.push(file);
  }

  return { accepted, errors };
}

/**
 * Chunked ArrayBuffer -> Base64 encoder safe up to 8 MiB+ without call-stack overflow.
 */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(""));
}

export function canSendComposerMessage(
  draft: string,
  pendingAttachments: PendingAttachment[],
  isStreaming: boolean
): boolean {
  if (isStreaming) return false;
  if (pendingAttachments.some((item) => item.status === "uploading")) {
    return false;
  }
  const hasText = draft.trim().length > 0;
  const hasReadyAttachment = pendingAttachments.some(
    (item) => item.status === "ready" && Boolean(item.attachment?.id)
  );
  return hasText || hasReadyAttachment;
}

export function addPendingAttachment(
  prev: Record<string, PendingAttachment[]>,
  item: PendingAttachment
): Record<string, PendingAttachment[]> {
  const current = prev[item.chatId] ?? [];
  return {
    ...prev,
    [item.chatId]: [...current, item],
  };
}

export function markPendingAttachmentReady(
  prev: Record<string, PendingAttachment[]>,
  chatId: string,
  localId: string,
  uploaded: ChatAttachment
): Record<string, PendingAttachment[]> {
  const current = prev[chatId];
  if (!current || current.length === 0) return prev;
  const idx = current.findIndex((p) => p.localId === localId);
  if (idx < 0) return prev;

  const nextList = [...current];
  nextList[idx] = {
    ...current[idx],
    kind: uploaded.kind,
    filename: uploaded.filename || current[idx].filename,
    mimeType: uploaded.mimeType || current[idx].mimeType,
    sizeBytes: uploaded.sizeBytes ?? current[idx].sizeBytes,
    status: "ready",
    previewUrl: undefined,
    attachment: uploaded,
  };
  return {
    ...prev,
    [chatId]: nextList,
  };
}

export function removePendingAttachment(
  prev: Record<string, PendingAttachment[]>,
  chatId: string,
  localId: string
): {
  next: Record<string, PendingAttachment[]>;
  removed: PendingAttachment | null;
} {
  const current = prev[chatId];
  if (!current || current.length === 0) {
    return { next: prev, removed: null };
  }
  const target = current.find((p) => p.localId === localId) ?? null;
  if (!target) {
    return { next: prev, removed: null };
  }
  const filtered = current.filter((p) => p.localId !== localId);
  const next = { ...prev };
  if (filtered.length > 0) {
    next[chatId] = filtered;
  } else {
    delete next[chatId];
  }
  return { next, removed: target };
}
