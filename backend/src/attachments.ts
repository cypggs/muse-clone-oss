// Composer attachments (shared/PHASE3_CONTRACTS.md §4.1): ChatAttachment type,
// pure-TS magic-byte image sniffing + dimension parsing, filename sanitizing
// and DB <-> payload mapping. All storage stays private to the control plane
// (attachmentsDir, 0700/0600); sandbox delivery goes through
// sandbox.writeUploadExclusive (O_CREAT|O_EXCL|O_NOFOLLOW inside uploads/).

import type { Db } from "./db.js";

export interface ChatAttachment {
  id: string;
  chatId: string;
  messageId?: string | null;
  kind: "image" | "file";
  filename: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
  sandboxPath?: string | null;
  width?: number | null;
  height?: number | null;
  createdAt: string;
}

export interface AttachmentRow {
  id: string;
  chat_id: string;
  message_id: string | null;
  kind: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  storage_path: string;
  sandbox_path: string | null;
  width: number | null;
  height: number | null;
  sha256: string;
  created_at: string;
}

export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 6;
/** Inline images carried in LLM history (older turns keep text metadata). */
export const MAX_INLINE_IMAGES = 4;

export const INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function toAttachmentPayload(row: AttachmentRow): ChatAttachment {
  return {
    id: row.id,
    chatId: row.chat_id,
    messageId: row.message_id ?? null,
    kind: row.kind === "image" ? "image" : "file",
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    url: `/api/attachments/${row.id}`,
    sandboxPath: row.sandbox_path ?? null,
    width: row.width ?? null,
    height: row.height ?? null,
    createdAt: row.created_at,
  };
}

export function getAttachmentRow(db: Db, id: string): AttachmentRow | undefined {
  return db.get<AttachmentRow>("SELECT * FROM attachments WHERE id = ?", id);
}

export function listAttachmentsForChat(db: Db, chatId: string): AttachmentRow[] {
  return db.all<AttachmentRow>(
    "SELECT * FROM attachments WHERE chat_id = ? ORDER BY created_at ASC",
    chatId,
  );
}

export function attachmentsForMessage(rows: AttachmentRow[], messageId: string): AttachmentRow[] {
  return rows.filter((r) => r.message_id === messageId);
}

/**
 * Link draft (unlinked) attachments to a freshly persisted user message.
 * Only attachments belonging to this chat with message_id IS NULL are valid;
 * silently ignores foreign/already-linked ids. Returns the linked payloads.
 */
export function linkAttachmentsToMessage(
  db: Db,
  chatId: string,
  messageId: string,
  attachmentIds: string[],
): ChatAttachment[] {
  const unique = [...new Set(attachmentIds)].slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
  const linked: ChatAttachment[] = [];
  for (const id of unique) {
    const row = getAttachmentRow(db, id);
    if (!row || row.chat_id !== chatId || row.message_id !== null) continue;
    db.run("UPDATE attachments SET message_id = ? WHERE id = ?", messageId, id);
    linked.push(toAttachmentPayload({ ...row, message_id: messageId }));
  }
  return linked;
}

/** Text metadata describing attachments for the model prompt. */
export function attachmentMetadataText(rows: AttachmentRow[]): string {
  const lines: string[] = [];
  for (const r of rows) {
    if (r.kind === "image") {
      lines.push(
        `[Attached image: ${r.filename}${r.width && r.height ? `, ${r.width}x${r.height}` : ""}, ${r.size_bytes} bytes${r.sandbox_path ? `, sandbox: ${r.sandbox_path}` : ""}]`,
      );
    } else {
      lines.push(
        `[Attached file: ${r.filename} (${r.mime_type}, ${r.size_bytes} bytes) saved in sandbox at ${r.sandbox_path ?? "unavailable"}. Use read_file to inspect it.]`,
      );
    }
  }
  return lines.join("\n");
}

/** basename only; strip path separators / parent refs / control chars. */
export function sanitizeFilename(raw: unknown): string {
  let name = typeof raw === "string" ? raw : "";
  name = name.replace(/\\/g, "/").split("/").pop() ?? "";
  name = name.replace(/[\x00-\x1f\x7f]/g, "").replace(/\.{2,}/g, ".").trim();
  while (name.startsWith(".")) name = name.slice(1);
  if (!name || name === "." || name === "..") return "upload.bin";
  return name.slice(0, 200);
}

export interface SniffResult {
  mime: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  width: number | null;
  height: number | null;
}

/**
 * Strict magic-byte image sniffing — NEVER trust the client mimeType for
 * inline rendering (blocks stored XSS via HTML/SVG masquerading as images).
 * Dimensions are parsed in pure TS when the format is recognized.
 */
export function sniffImage(buf: Buffer): SniffResult | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A; IHDR width/height at bytes 16..24 (BE u32).
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return {
      mime: "image/png",
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  }
  // JPEG: FF D8 FF; scan segments for a Start-Of-Frame marker (C0-CF minus C4/C8/CC).
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) {
        off += 1;
        continue;
      }
      const marker = buf[off + 1]!;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        off += 2;
        continue;
      }
      const len = buf.readUInt16BE(off + 2);
      if (len < 2) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return {
          mime: "image/jpeg",
          height: buf.readUInt16BE(off + 5),
          width: buf.readUInt16BE(off + 7),
        };
      }
      off += 2 + len;
    }
    return { mime: "image/jpeg", width: null, height: null };
  }
  // GIF: "GIF87a" / "GIF89a"; logical screen descriptor LE u16 at bytes 6..10.
  if (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 &&
      buf[3] === 0x38 && (buf[5] === 0x37 || buf[5] === 0x39) && buf[4] === 0x61) {
    return {
      mime: "image/gif",
      width: buf.readUInt16LE(6),
      height: buf.readUInt16LE(8),
    };
  }
  // WEBP: "RIFF" .... "WEBP"; dimensions depend on the VP8 chunk variant.
  if (buf.length >= 30 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
    const fourCc = buf.toString("latin1", 12, 16);
    if (fourCc === "VP8X") {
      // Canvas width/height minus one: 24-bit LE at bytes 24..27 and 27..30.
      return {
        mime: "image/webp",
        width: 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16)),
        height: 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16)),
      };
    }
    if (fourCc === "VP8 " && buf.length >= 30) {
      // Lossy frame: 3-byte tag at 20..23 then 14-bit LE dims at 26..29.
      return {
        mime: "image/webp",
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff,
      };
    }
    if (fourCc === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      return {
        mime: "image/webp",
        width: 1 + (bits & 0x3fff),
        height: 1 + ((bits >> 14) & 0x3fff),
      };
    }
    return { mime: "image/webp", width: null, height: null };
  }
  return null;
}

/** Strict base64 validation (rejects whitespace/garbage the client may add). */
export function decodeBase64Strict(raw: string): Buffer | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) return null;
  return Buffer.from(raw, "base64");
}
