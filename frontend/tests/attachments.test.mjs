import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

async function loadBundledTsModule(entryPoint) {
  const bundled = await build({
    entryPoints: [entryPoint],
    bundle: true,
    format: "esm",
    platform: "browser",
    write: false,
  });
  const code = bundled.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
  return import(dataUrl);
}

const attachmentsMod = await loadBundledTsModule("./src/lib/attachments.ts");
const apiMod = await loadBundledTsModule("./src/lib/api.ts");

const {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  addPendingAttachment,
  arrayBufferToBase64,
  canSendComposerMessage,
  inferAttachmentKind,
  markPendingAttachmentReady,
  normalizeUploadFilename,
  removePendingAttachment,
  validateIncomingFiles,
} = attachmentsMod;

const { api } = apiMod;

test("inferAttachmentKind & normalizeUploadFilename classify supported images vs files safely", () => {
  assert.equal(inferAttachmentKind("image/png", "shot.png"), "image");
  assert.equal(inferAttachmentKind("image/webp", "photo"), "image");
  assert.equal(inferAttachmentKind("", "diagram.JPG"), "image");
  // SVG/HTML must be treated as downloadable file chips, never inline images
  assert.equal(inferAttachmentKind("image/svg+xml", "xss.svg"), "file");
  assert.equal(inferAttachmentKind("text/html", "page.html"), "file");
  assert.equal(inferAttachmentKind("text/plain", "notes.txt"), "file");

  assert.equal(
    normalizeUploadFilename({ name: "report.md", type: "text/markdown" }, 0),
    "report.md"
  );
  assert.equal(
    normalizeUploadFilename({ name: "image.png", type: "image/png" }, 0),
    "pasted-image.png"
  );
  assert.equal(
    normalizeUploadFilename({ name: "", type: "image/jpeg" }, 1),
    "pasted-image-2.jpg"
  );
});

test("validateIncomingFiles enforces 8 MiB per-file limit, non-empty check, and max 6 per message", () => {
  assert.equal(MAX_ATTACHMENT_BYTES, 8 * 1024 * 1024);
  assert.equal(MAX_ATTACHMENTS_PER_MESSAGE, 6);

  const validImg = { name: "ui.png", size: 120_000, type: "image/png" };
  const emptyFile = { name: "empty.txt", size: 0, type: "text/plain" };
  const tooLarge = {
    name: "huge.bin",
    size: MAX_ATTACHMENT_BYTES + 1,
    type: "application/octet-stream",
  };

  const res1 = validateIncomingFiles([validImg, emptyFile, tooLarge], 0);
  assert.equal(res1.accepted.length, 1);
  assert.equal(res1.accepted[0].name, "ui.png");
  assert.equal(res1.errors.length, 2);
  assert.match(res1.errors[0], /empty file/i);
  assert.match(res1.errors[1], /8 MB/i);

  // Max 6 attachments cap when 5 already exist
  const res2 = validateIncomingFiles(
    [
      { name: "a.txt", size: 10, type: "text/plain" },
      { name: "b.txt", size: 10, type: "text/plain" },
    ],
    5
  );
  assert.equal(res2.accepted.length, 1);
  assert.equal(res2.accepted[0].name, "a.txt");
  assert.equal(res2.errors.length, 1);
  assert.match(res2.errors[0], /up to 6 files/i);
});

test("arrayBufferToBase64 encodes large multi-chunk binary buffers without stack overflow", () => {
  // 150 KB buffer (> 0x8000 chunk size)
  const raw = new Uint8Array(150_000);
  for (let i = 0; i < raw.length; i++) {
    raw[i] = i % 251;
  }
  const encoded = arrayBufferToBase64(raw.buffer);
  assert.equal(encoded, Buffer.from(raw).toString("base64"));
});

test("pending attachment state helpers & canSendComposerMessage gate sending while uploading", () => {
  let state = {};
  const pending1 = {
    localId: "loc-1",
    chatId: "chat-main",
    filename: "photo.png",
    mimeType: "image/png",
    sizeBytes: 2048,
    kind: "image",
    status: "uploading",
  };

  state = addPendingAttachment(state, pending1);
  assert.equal(state["chat-main"].length, 1);

  // Disabled while uploading even if draft has text!
  assert.equal(
    canSendComposerMessage("这张图里有什么", state["chat-main"], false),
    false
  );

  const serverAtt = {
    id: "att-1",
    chatId: "chat-main",
    kind: "image",
    filename: "photo.png",
    mimeType: "image/png",
    sizeBytes: 2048,
    url: "/api/attachments/att-1",
    sandboxPath: "/home/hatch/workspace/uploads/photo.png",
    width: 800,
    height: 600,
    createdAt: "2026-12-12T14:45:00Z",
  };

  state = markPendingAttachmentReady(state, "chat-main", "loc-1", serverAtt);
  assert.equal(state["chat-main"][0].status, "ready");
  assert.equal(state["chat-main"][0].attachment.id, "att-1");

  // Enabled with empty draft when at least 1 attachment is ready (and not streaming)
  assert.equal(canSendComposerMessage("", state["chat-main"], false), true);
  assert.equal(canSendComposerMessage("", state["chat-main"], true), false);

  // Removing cleans up chat bucket
  const removedRes = removePendingAttachment(state, "chat-main", "loc-1");
  assert.equal(removedRes.removed.localId, "loc-1");
  assert.equal(removedRes.next["chat-main"], undefined);
  assert.equal(canSendComposerMessage("   ", [], false), false);
  assert.equal(canSendComposerMessage("hello", [], false), true);
});

test("api.uploadChatAttachment, api.deleteAttachment, and api.streamMessage match Phase 3 HTTP contracts", async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (String(url).endsWith("/attachments") && init?.method === "POST") {
      return new Response(
        JSON.stringify({
          attachment: {
            id: "att-99",
            chatId: "chat-1",
            kind: "file",
            filename: "notes.txt",
            mimeType: "text/plain",
            sizeBytes: 12,
            url: "/api/attachments/att-99",
            sandboxPath: "/home/hatch/workspace/uploads/notes.txt",
            createdAt: "2026-12-12T14:50:00Z",
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } }
      );
    }
    if (String(url).startsWith("/api/attachments/") && init?.method === "DELETE") {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (String(url).endsWith("/messages") && init?.method === "POST") {
      const ssePayload =
        'event: user_message\ndata: {"message":{"id":"m-u1","chatId":"chat-1","role":"user","content":"Summarize","createdAt":"2026-12-12T14:50:01Z"}}\n\n' +
        'event: done\ndata: {"message":{"id":"m-a1","chatId":"chat-1","role":"assistant","content":"Summary ready.","createdAt":"2026-12-12T14:50:02Z"}}\n\n';
      return new Response(ssePayload, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  try {
    const uploaded = await api.uploadChatAttachment("chat-1", {
      filename: "notes.txt",
      mimeType: "text/plain",
      dataBase64: "SGVsbG8gd29ybGQh",
    });
    assert.equal(uploaded.id, "att-99");
    assert.equal(calls[0].url, "/api/chats/chat-1/attachments");
    assert.equal(calls[0].init.credentials, "include");
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      filename: "notes.txt",
      mimeType: "text/plain",
      dataBase64: "SGVsbG8gd29ybGQh",
    });

    const events = [];
    await api.streamMessage(
      "chat-1",
      "Summarize",
      (evt) => events.push(evt.type),
      ["att-99"]
    );
    assert.deepEqual(events, ["user_message", "done"]);
    assert.equal(calls[1].url, "/api/chats/chat-1/messages");
    assert.deepEqual(JSON.parse(calls[1].init.body), {
      content: "Summarize",
      attachmentIds: ["att-99"],
    });

    const delRes = await api.deleteAttachment("att-99");
    assert.equal(delRes.ok, true);
    assert.equal(calls[2].url, "/api/attachments/att-99");
    assert.equal(calls[2].init.method, "DELETE");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
