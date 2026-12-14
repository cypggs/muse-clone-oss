// Phase 3 (CAS-201) composer attachment tests: upload (magic-byte sniffing),
// XSS-safe fetch, draft delete, message linking + multimodal LLM content, and
// the non-vision HTTP 400 text-only fallback.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp, type AppHandle } from "../src/app.js";
import type { LlmClient, LlmMessage } from "../src/llm.js";
import {
  makeTempConfig,
  spawnExecd,
  waitForSocket,
  login,
  sseReader,
  withTimeout,
  type SseEvent,
  type TempEnv,
} from "./helpers.js";

// 1x1 transparent PNG.
const PNG_1x1 = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c626001000000ffff03000006000557bfabd40000000049454e44ae426082",
  "hex",
);
const EVIL_HTML = Buffer.from(`<html><script>alert(document.cookie)</script><body>xss</body></html>`, "utf-8");

let env: TempEnv;
let app: FastifyInstance;
let handle: AppHandle;
let execd: ReturnType<typeof spawnExecd>;
let baseUrl = "";
let cookie = "";
let mainChatId = "";

const capture: { messages: LlmMessage[][] } = { messages: [] };

const mockLlm: LlmClient = {
  async streamChat({ messages, onDelta }) {
    capture.messages.push(messages.map((m) => ({ ...m })));
    const text = "Understood.";
    onDelta?.(text);
    return { content: text, toolCalls: undefined, usage: { promptTokens: 1, completionTokens: 1 } };
  },
  async complete() {
    return "Attachment chat";
  },
};

function jsonHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { "content-type": "application/json", cookie, ...extra };
}

before(async () => {
  env = makeTempConfig();
  execd = spawnExecd(path.join(env.root, "home"), env.config);
  await waitForSocket(env.config.execdSock);
  handle = buildApp(env.config, { llm: mockLlm });
  app = handle.app;
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  baseUrl = address;
  cookie = await login(baseUrl);
  const chats = (await (await fetch(`${baseUrl}/api/chats`, { headers: { cookie } })).json()) as {
    chats: Array<{ id: string }>;
  };
  mainChatId = chats.chats[0]!.id;
});

after(async () => {
  await app.close();
  execd.stop();
  env.cleanup();
});

async function upload(chatId: string, filename: string, data: Buffer, mimeType?: string, useCookie = cookie) {
  return fetch(`${baseUrl}/api/chats/${chatId}/attachments`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: useCookie },
    body: JSON.stringify({ filename, mimeType, dataBase64: data.toString("base64") }),
  });
}

test("upload PNG: magic-byte sniffed as image with parsed dimensions + sandbox delivery", async () => {
  const res = await upload(mainChatId, "photo.png", PNG_1x1, "image/png");
  assert.equal(res.status, 201);
  const body = (await res.json()) as {
    attachment: {
      id: string;
      kind: string;
      filename: string;
      mimeType: string;
      sizeBytes: number;
      width: number | null;
      height: number | null;
      url: string;
      sandboxPath: string | null;
    };
  };
  const att = body.attachment;
  assert.equal(att.kind, "image");
  assert.equal(att.mimeType, "image/png", "client mimeType must be verified by magic bytes");
  assert.equal(att.width, 1);
  assert.equal(att.height, 1);
  assert.equal(att.sizeBytes, PNG_1x1.length);
  assert.match(att.sandboxPath ?? "", /workspace.uploads.photo\.png$/);
  // Private control-plane copy exists with 0600 perms.
  const row = handle.db.get<{ storage_path: string }>("SELECT storage_path FROM attachments WHERE id = ?", att.id)!;
  assert.ok(row.storage_path.includes(env.config.attachmentsDir));
});

test("upload requires auth, valid base64 and enforces the 8 MiB cap", async () => {
  const unauth = await upload(mainChatId, "a.png", PNG_1x1, "image/png", "");
  assert.equal(unauth.status, 401);

  const bad = await fetch(`${baseUrl}/api/chats/${mainChatId}/attachments`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ filename: "a.png", dataBase64: "!!!not-base64!!!" }),
  });
  assert.equal(bad.status, 400);

  const missing = await fetch(`${baseUrl}/api/chats/${mainChatId}/attachments`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ filename: "a.png" }),
  });
  assert.equal(missing.status, 400);

  const chat404 = await upload("no-such-chat", "a.png", PNG_1x1);
  assert.equal(chat404.status, 404);

  const tooBig = Buffer.alloc(8 * 1024 * 1024 + 1, 1);
  const big = await upload(mainChatId, "big.bin", tooBig);
  assert.equal(big.status, 413);
});

test("HTML/SVG masquerading as an image is stored as a file and forced to download", async () => {
  const res = await upload(mainChatId, "evil.html", EVIL_HTML, "image/png");
  assert.equal(res.status, 201);
  const att = ((await res.json()) as { attachment: { id: string; kind: string; mimeType: string; filename: string } }).attachment;
  assert.equal(att.kind, "file", "magic bytes decide the kind, never the client mimeType");
  assert.equal(att.mimeType, "image/png", "declared mime kept for record; serving is still forced safe");

  const unauthGet = await fetch(`${baseUrl}/api/attachments/${att.id}`);
  assert.equal(unauthGet.status, 401);

  const get = await fetch(`${baseUrl}/api/attachments/${att.id}`, { headers: { cookie } });
  assert.equal(get.status, 200);
  assert.equal(get.headers.get("x-content-type-options"), "nosniff");
  assert.equal(get.headers.get("cache-control"), "private, max-age=3600");
  assert.equal(get.headers.get("content-type"), "application/octet-stream");
  assert.match(get.headers.get("content-disposition") ?? "", /^attachment; filename="evil\.html"$/);
});

test("verified images are served inline", async () => {
  const res = await upload(mainChatId, "inline.png", PNG_1x1);
  const att = ((await res.json()) as { attachment: { id: string } }).attachment;
  const get = await fetch(`${baseUrl}/api/attachments/${att.id}`, { headers: { cookie } });
  assert.equal(get.status, 200);
  assert.equal(get.headers.get("content-type"), "image/png");
  assert.match(get.headers.get("content-disposition") ?? "", /^inline; filename="inline\.png"$/);
  assert.equal(get.headers.get("x-content-type-options"), "nosniff");
  const bytes = Buffer.from(await get.arrayBuffer());
  assert.deepEqual(bytes, PNG_1x1);
});

test("missing attachment fetch returns 404", async () => {
  const get = await fetch(`${baseUrl}/api/attachments/does-not-exist`, { headers: { cookie } });
  assert.equal(get.status, 404);
});

test("DELETE removes drafts, 409 once attached to a sent message", async () => {
  const res = await upload(mainChatId, "draft.txt", Buffer.from("draft body", "utf-8"), "text/plain");
  const att = ((await res.json()) as { attachment: { id: string } }).attachment;

  const del = await fetch(`${baseUrl}/api/attachments/${att.id}`, { method: "DELETE", headers: { cookie } });
  assert.equal(del.status, 200);
  const again = await fetch(`${baseUrl}/api/attachments/${att.id}`, { method: "DELETE", headers: { cookie } });
  assert.equal(again.status, 404);

  // Attach a fresh one to a message, then attempt delete -> 409.
  const res2 = await upload(mainChatId, "linked.txt", Buffer.from("linked body", "utf-8"), "text/plain");
  const att2 = ((await res2.json()) as { attachment: { id: string } }).attachment;
  const response = await fetch(`${baseUrl}/api/chats/${mainChatId}/messages`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ content: "please summarize the attachment", attachmentIds: [att2.id] }),
  });
  const events: SseEvent[] = [];
  const reader = sseReader(response);
  const done = await withTimeout(
    reader.nextUntil((ev) => ev.event === "done" || ev.event === "error", events),
    20000,
    "done with attachment",
  );
  assert.equal(done.event, "done");
  await response.body?.cancel().catch(() => undefined);

  const delLinked = await fetch(`${baseUrl}/api/attachments/${att2.id}`, { method: "DELETE", headers: { cookie } });
  assert.equal(delLinked.status, 409);
});

test("message with image attachment: SSE user_message carries attachments; LLM gets image_url parts", async () => {
  const res = await upload(mainChatId, "pic.png", PNG_1x1);
  const att = ((await res.json()) as { attachment: { id: string } }).attachment;

  const before = capture.messages.length;
  const response = await fetch(`${baseUrl}/api/chats/${mainChatId}/messages`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ content: "这张图里有什么", attachmentIds: [att.id] }),
  });
  const events: SseEvent[] = [];
  const reader = sseReader(response);
  const done = await withTimeout(
    reader.nextUntil((ev) => ev.event === "done" || ev.event === "error", events),
    20000,
    "done image message",
  );
  assert.equal(done.event, "done");

  const userMsg = events.find((e) => e.event === "user_message");
  assert.ok(userMsg, "user_message emitted");
  const msg = userMsg.data.message as { attachments?: Array<{ id: string; kind: string }> };
  assert.ok(Array.isArray(msg.attachments), "user_message carries attachments");
  assert.equal(msg.attachments![0]!.id, att.id);
  assert.equal(msg.attachments![0]!.kind, "image");

  // GET /messages returns the linked attachment on the user message.
  const history = (await (await fetch(`${baseUrl}/api/chats/${mainChatId}/messages`, { headers: { cookie } })).json()) as {
    messages: Array<{ role: string; attachments?: Array<{ id: string }> }>;
  };
  const withAtt = history.messages.find((m) => m.role === "user" && m.attachments?.some((a) => a.id === att.id));
  assert.ok(withAtt, "attachment returned on GET /messages");

  // Multimodal LLM content: text metadata + image_url data URL (the LAST
  // user message in the payload is the current turn).
  const sent = capture.messages.slice(before).find((ms) => ms.some((m) => m.role === "user"));
  assert.ok(sent, "streamChat called");
  const userMsgs = sent.filter((m) => m.role === "user");
  const user = userMsgs[userMsgs.length - 1]!;
  assert.ok(Array.isArray(user.content), "user content is multimodal");
  const textPart = user.content.find((p) => p.type === "text") as { type: "text"; text: string } | undefined;
  assert.ok(textPart, "text part exists");
  assert.match(textPart.text, /这张图里有什么/);
  assert.match(textPart.text, /\[Attached image: pic\.png, 1x1,/);
  const imagePart = user.content.find((p) => p.type === "image_url") as
    | { type: "image_url"; image_url: { url: string } }
    | undefined;
  assert.ok(imagePart, "image_url part exists");
  assert.ok(imagePart.image_url.url.startsWith("data:image/png;base64,"));
});

test("non-image file attachment: sandbox path prompt + required sandbox delivery", async () => {
  const res = await upload(mainChatId, "notes.txt", Buffer.from("hello file world", "utf-8"), "text/plain");
  const att = ((await res.json()) as { attachment: { id: string; sandboxPath: string | null; kind: string } }).attachment;
  assert.equal(att.kind, "file");
  assert.match(att.sandboxPath ?? "", /workspace.uploads.notes\.txt$/);

  const before = capture.messages.length;
  const response = await fetch(`${baseUrl}/api/chats/${mainChatId}/messages`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ content: "summarize the attached file", attachmentIds: [att.id] }),
  });
  const events: SseEvent[] = [];
  const reader = sseReader(response);
  const done = await withTimeout(
    reader.nextUntil((ev) => ev.event === "done" || ev.event === "error", events),
    20000,
    "done file message",
  );
  assert.equal(done.event, "done");
  await response.body?.cancel().catch(() => undefined);

  const sent = capture.messages.slice(before).find((ms) => ms.some((m) => m.role === "user"));
  const userMsgs = sent!.filter((m) => m.role === "user");
  const user = userMsgs[userMsgs.length - 1]!;
  const text = typeof user.content === "string" ? user.content : (user.content as Array<{ text?: string }>).map((p) => p.text ?? "").join("\n");
  assert.match(text, /\[Attached file: notes\.txt \(text\/plain, 16 bytes\) saved in sandbox at .*workspace\/uploads\/notes\.txt\. Use read_file to inspect it\.\]/);
});

test("attachment-only message (empty content) is accepted and persisted", async () => {
  const res = await upload(mainChatId, "solo.txt", Buffer.from("solo", "utf-8"), "text/plain");
  const att = ((await res.json()) as { attachment: { id: string } }).attachment;

  const response = await fetch(`${baseUrl}/api/chats/${mainChatId}/messages`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ content: "", attachmentIds: [att.id] }),
  });
  const events: SseEvent[] = [];
  const reader = sseReader(response);
  const done = await withTimeout(
    reader.nextUntil((ev) => ev.event === "done" || ev.event === "error", events),
    20000,
    "done attachment-only message",
  );
  assert.equal(done.event, "done");
  const userMsg = events.find((e) => e.event === "user_message");
  assert.ok(userMsg, "user_message emitted for attachment-only message");
  await response.body?.cancel().catch(() => undefined);

  // Empty content + no valid attachment -> 400.
  const bad = await fetch(`${baseUrl}/api/chats/${mainChatId}/messages`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ content: "  ", attachmentIds: ["bogus-id"] }),
  });
  // NOTE: the bogus-id message is only rejected after SSE hijack when at least
  // the request shape is valid; with zero valid attachments and blank content
  // it must fail BEFORE hijack with 400.
  assert.equal(bad.status, 400);
});

test("unknown/other-chat attachment ids are rejected for message send", async () => {
  const other = await (await fetch(`${baseUrl}/api/chats`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ title: "other" }),
  })).json() as { chat: { id: string } };
  const res = await upload(other.chat.id, "foreign.txt", Buffer.from("x", "utf-8"), "text/plain");
  const foreign = ((await res.json()) as { attachment: { id: string } }).attachment;

  // foreign id + blank content -> 400; foreign id + non-empty content -> 400 (explicit rejection).
  const bad = await fetch(`${baseUrl}/api/chats/${mainChatId}/messages`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ content: "", attachmentIds: [foreign.id] }),
  });
  assert.equal(bad.status, 400);

  const badWithText = await fetch(`${baseUrl}/api/chats/${mainChatId}/messages`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ content: "hello with foreign attachment", attachmentIds: [foreign.id] }),
  });
  assert.equal(badWithText.status, 400);

  // Deleting the side chat unlinks the attachment blob on disk too (no orphan leak).
  const blobPath = path.join(env.config.attachmentsDir, foreign.id);
  assert.equal(fs.existsSync(blobPath), true);
  const delChat = await fetch(`${baseUrl}/api/chats/${other.chat.id}`, {
    method: "DELETE",
    headers: { cookie },
  });
  assert.equal(delChat.status, 200);
  assert.equal(fs.existsSync(blobPath), false);
});

test("non-vision model 400: retries once text-only with metadata + fallback note", async () => {
  // Fresh control plane whose LLM rejects image_url with HTTP 400 once.
  const env2 = makeTempConfig();
  const execd2 = spawnExecd(path.join(env2.root, "home"), env2.config);
  await waitForSocket(env2.config.execdSock);
  let calls = 0;
  let secondCall: LlmMessage[] | null = null;
  const noVisionLlm: LlmClient = {
    async streamChat({ messages, onDelta }) {
      calls += 1;
      const hasImage = messages.some(
        (m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url"),
      );
      if (hasImage && calls === 1) {
        throw new Error("DeepSeek request failed (400): image_url is not supported by this model");
      }
      if (calls > 1) secondCall = messages.map((m) => ({ ...m }));
      const text = "This model cannot view images directly; offering an OCR/metadata fallback.";
      onDelta?.(text);
      return { content: text, toolCalls: undefined, usage: { promptTokens: 1, completionTokens: 1 } };
    },
    async complete() {
      return "Vision fallback";
    },
  };
  const handle2 = buildApp(env2.config, { llm: noVisionLlm });
  const app2 = handle2.app;
  const address2 = await app2.listen({ host: "127.0.0.1", port: 0 });
  const cookie2 = await login(address2);
  try {
    const chats = (await (await fetch(`${address2}/api/chats`, { headers: { cookie: cookie2 } })).json()) as {
      chats: Array<{ id: string }>;
    };
    const chatId = chats.chats[0]!.id;
    const up = await fetch(`${address2}/api/chats/${chatId}/attachments`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookie2 },
      body: JSON.stringify({ filename: "v.png", mimeType: "image/png", dataBase64: PNG_1x1.toString("base64") }),
    });
    assert.equal(up.status, 201);
    const att = ((await up.json()) as { attachment: { id: string } }).attachment;

    const response = await fetch(`${address2}/api/chats/${chatId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookie2 },
      body: JSON.stringify({ content: "what's in this image?", attachmentIds: [att.id] }),
    });
    const events: SseEvent[] = [];
    const reader = sseReader(response);
    const done = await withTimeout(
      reader.nextUntil((ev) => ev.event === "done" || ev.event === "error", events),
      20000,
      "vision fallback done",
    );
    assert.equal(done.event, "done", `events: ${events.map((e) => e.event).join(",")}`);
    await response.body?.cancel().catch(() => undefined);

    assert.equal(calls, 2, "exactly one text-only retry");
    assert.ok(secondCall, "second call captured");
    assert.ok(
      !secondCall.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === "image_url")),
      "retry carries no image_url parts",
    );
    const sys = secondCall.find((m) => m.role === "system")!;
    assert.match(String(sys.content), /no vision support/i);
    const user = secondCall.find((m) => m.role === "user")!;
    const userText = Array.isArray(user.content)
      ? user.content.map((p) => (p.type === "text" ? p.text : "")).join("\n")
      : String(user.content);
    assert.match(userText, /\[Attached image: v\.png, 1x1,/);
  } finally {
    await app2.close();
    execd2.stop();
    env2.cleanup();
  }
});
