// Fastify control plane: every shared/CONTRACTS.md Part A–E endpoint,
// global auth gate, SSE streaming chat turns, static SPA hosting.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import type { Config } from "./config.js";
import { Db, nowIso, uuid } from "./db.js";
import type { Redactor } from "./redact.js";
import { buildRedactor } from "./redact.js";
import { createSandboxRpc, type SandboxRpc } from "./sandboxRpc.js";
import { createDeepSeekClient, type LlmClient } from "./llm.js";
import {
  SESSION_COOKIE,
  SessionStore,
  LoginRateLimiter,
  verifyPassword,
  cookieHeader,
  clearCookieHeader,
} from "./auth.js";
import { runTurn, registerTurn, cleanupTurn, abortTurn } from "./agentLoop.js";
import type { AgentDeps } from "./agentLoop.js";
import { Scheduler, computeNextRun } from "./scheduler.js";
import { MEMORY_FILES } from "./tools.js";
import { createBrowserRpc, type BrowserRpc } from "./browserRpc.js";
import { BrowserManager } from "./browserManager.js";
import { browserRoutesPlugin } from "./browserRoutes.js";
import { Vault } from "./vault.js";
import {
  decodeBase64Strict,
  getAttachmentRow,
  INLINE_IMAGE_MIMES,
  listAttachmentsForChat,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  sanitizeFilename,
  sniffImage,
  toAttachmentPayload,
  type AttachmentRow,
} from "./attachments.js";

declare module "fastify" {
  interface FastifyRequest {
    sessionId?: string;
  }
}

export interface ChatRow {
  id: string;
  title: string;
  is_main: number;
  last_message_preview: string;
  created_at: string;
  updated_at: string;
}

export interface AppHandle {
  app: FastifyInstance;
  db: Db;
  deps: AgentDeps;
  sessions: SessionStore;
  limiter: LoginRateLimiter;
  scheduler: Scheduler;
  browser: BrowserManager;
  browserRpc: BrowserRpc;
  vault: Vault;
}

export interface BuildOptions {
  sandbox?: SandboxRpc;
  llm?: LlmClient;
  redact?: Redactor;
  logger?: boolean;
  browserRpc?: BrowserRpc;
}

function toChat(row: ChatRow) {
  return {
    id: row.id,
    title: row.title,
    isMain: row.is_main === 1,
    lastMessagePreview: row.last_message_preview,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const PUBLIC_API: Array<{ method: string; url: string }> = [
  { method: "GET", url: "/api/health" },
  { method: "GET", url: "/api/auth/status" },
  { method: "POST", url: "/api/auth/login" },
];

export function buildApp(config: Config, options: BuildOptions = {}): AppHandle {
  const db = new Db(config);
  fs.mkdirSync(config.attachmentsDir, { recursive: true, mode: 0o700 });
  const redact = options.redact ?? buildRedactor();
  const sandbox = options.sandbox ?? createSandboxRpc(config.execdSock);
  const llm =
    options.llm ??
    createDeepSeekClient({
      baseUrl: config.deepseekBaseUrl,
      model: config.deepseekModel,
      apiKey: config.deepseekApiKey,
    });
  const deps: AgentDeps = { db, sandbox, llm, redact, config };
  const sessions = new SessionStore(db, config);
  const limiter = new LoginRateLimiter(config);
  const scheduler = new Scheduler(db, deps);

  // Phase 2 — Browser Use runtime (sidecar RPC + Secure Store + manager).
  const browserRpc = options.browserRpc ?? createBrowserRpc(config.browserSock);
  const vault = new Vault(config.vaultKey, db);
  const browser = new BrowserManager({ db, rpc: browserRpc, sandbox, llm, redact, config, vault });
  deps.browser = browser;

  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 4 * 1024 * 1024,
    trustProxy: true,
  });
  void app.register(fastifyCookie);
  // Register @fastify/websocket at root scope BEFORE the global auth hook so
  // rejected upgrades (401/403) still trigger its onRequest/onResponse socket cleanup.
  void app.register(fastifyWebsocket, { options: { maxPayload: 64 * 1024 } });

function normalizePathname(rawUrl: string): string | null {
  const pathOnly = rawUrl.split("?")[0] ?? "/";
  let decoded = pathOnly;
  for (let i = 0; i < 3; i++) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return null;
    }
    if (next === decoded) break;
    decoded = next;
  }
  return decoded.replace(/\/{2,}/g, "/");
}

function isPublicApiRoute(method: string, pathname: string): boolean {
  return PUBLIC_API.some((p) => p.method === method && pathname === p.url);
}

  // ---------------------------------------------------------------------
  // Global auth gate (defense in depth):
  //   1) onRequest: decode & normalize raw URL (blocks /%61pi/*, //api/*, /API/*)
  //   2) preHandler: enforce against Fastify's matched routeOptions.url so no
  //      router normalization or encoding trick can ever reach a protected route.
  // ---------------------------------------------------------------------
  app.addHook("onRequest", async (request, reply) => {
    const normalized = normalizePathname(request.raw.url ?? "/");
    if (normalized === null) {
      await reply.code(400).send({ error: "Malformed URL" });
      return;
    }
    const lower = normalized.toLowerCase();
    if (!lower.startsWith("/api/") && lower !== "/api") return;
    if (isPublicApiRoute(request.method, normalized)) return;
    const sessionId = sessions.resolve(request.cookies[SESSION_COOKIE]);
    if (!sessionId) {
      await reply.code(401).send({ error: "Unauthorized" });
      return;
    }
    request.sessionId = sessionId;
  });

  app.addHook("preHandler", async (request, reply) => {
    const matched = request.routeOptions?.url;
    if (!matched || !matched.startsWith("/api/")) return;
    if (isPublicApiRoute(request.method, matched)) return;
    const sessionId = request.sessionId ?? sessions.resolve(request.cookies[SESSION_COOKIE]);
    if (!sessionId) {
      await reply.code(401).send({ error: "Unauthorized" });
      return;
    }
    request.sessionId = sessionId;
  });

  // Sanitized error handler: credential/OTP bodies are NEVER echoed back,
  // and no validation detail leaks for browser write routes (P1 #9).
  app.setErrorHandler((err: unknown, request, reply) => {
    const error = err as { statusCode?: number; message?: string; code?: string };
    const status = error.statusCode ?? 500;
    const route = request.routeOptions.url ?? request.raw.url?.split("?")[0] ?? "";
    const sensitive = /^\/api\/browser\/(?:tasks\/[^/]+\/)?(?:credentials|otp)(?:\/|$)/.test(route);
    if (sensitive) {
      // Never forward or log exception text, which may include form values.
      if (error.code === "LOGIN_FORM_NOT_READY" || error.code === "ORIGIN_MISMATCH" ||
          error.code === "CONTROLLER_CONFLICT") {
        return reply.code(409).send({
          code: "LOGIN_FORM_NOT_READY",
          error: "Check the sign-in page. Take over the browser, continue to the password step, then click Done. You can also save a login separately in Settings.",
        });
      }
      return reply.code(status >= 500 ? 500 : status).send({
        error: status >= 500 ? "Secure entry failed. Check the browser and Secure Store before retrying." : "Request rejected",
      });
    }
    if (status >= 500) {
      logError("request-error", { url: request.raw.url, message: redact(error.message ?? String(err)).slice(0, 300) });
    }
    return reply.code(status).send({
      error: error.message ? redact(error.message).slice(0, 300) : "Internal error",
      code: error.code,
    });
  });

  function logError(msg: string, fields: Record<string, unknown>): void {
    if (options.logger) app.log.error(fields, msg);
  }

  // ======================================================================
  // Part A — Auth
  // ======================================================================

  app.get("/api/health", async () => {
    let sandboxReady = false;
    try {
      const st = await sandbox.status();
      sandboxReady = st.ready && st.listeningPortsCount === 0;
    } catch {
      sandboxReady = false;
    }
    return { ok: true, service: "muse-control-plane", sandboxReady, timestamp: nowIso() };
  });

  app.get("/api/auth/status", async (request) => {
    const sessionId = sessions.resolve(request.cookies[SESSION_COOKIE]);
    if (!sessionId) return { authenticated: false };
    const name = db.getSetting("agent.name") ?? "muse";
    return { authenticated: true, agentName: name };
  });

  app.post("/api/auth/login", async (request, reply) => {
    try {
      limiter.check(request.ip);
    } catch {
      return reply.code(429).send({ error: "Too many login attempts. Please wait." });
    }
    if (!config.passwordHash) {
      return reply.code(503).send({ error: "Authentication is not configured" });
    }
    const { password } = (request.body ?? {}) as { password?: string };
    if (!password || !verifyPassword(password, config.passwordHash)) {
      limiter.recordFailure(request.ip);
      return reply.code(401).send({ error: "Invalid password" });
    }
    limiter.reset(request.ip);
    const sessionId = sessions.create(String(request.headers["user-agent"] ?? "unknown"));
    void reply.header("set-cookie", cookieHeader(config, sessionId, Math.floor(config.sessionTtlMs / 1000)));
    return { ok: true, authenticated: true };
  });

  app.post("/api/auth/logout", async (request, reply) => {
    if (request.sessionId) {
      sessions.revoke(request.sessionId);
      browser.closeWsForSession(request.sessionId);
    }
    void reply.header("set-cookie", clearCookieHeader(config));
    return { ok: true };
  });

  // ======================================================================
  // Part B — Chats & Messages
  // ======================================================================

  app.get("/api/chats", async (request) => {
    const { q } = request.query as { q?: string };
    const needle = `%${(q ?? "").trim()}%`;
    const hasQuery = q && q.trim().length > 0;
    const rows = db.all<ChatRow & { relevance?: number }>(
      `SELECT DISTINCT c.id, c.title, c.is_main, c.last_message_preview, c.created_at, c.updated_at
       FROM chats c LEFT JOIN messages m ON m.chat_id = c.id
       WHERE (? = 0 OR c.title LIKE ? OR m.content LIKE ?)
       ORDER BY c.is_main DESC, c.updated_at DESC
       LIMIT 200`,
      hasQuery ? 1 : 0,
      needle,
      needle,
    );
    return { chats: rows.map(toChat) };
  });

  app.post("/api/chats", async (request, reply) => {
    const { title } = (request.body ?? {}) as { title?: string };
    const t = nowIso();
    const row: ChatRow = {
      id: uuid(),
      title: (title ?? "").trim().slice(0, 120) || "New chat",
      is_main: 0,
      last_message_preview: "",
      created_at: t,
      updated_at: t,
    };
    db.run(
      "INSERT INTO chats (id, title, is_main, last_message_preview, created_at, updated_at) VALUES (?, ?, 0, '', ?, ?)",
      row.id,
      row.title,
      row.created_at,
      row.updated_at,
    );
    db.signal("chats", { id: row.id, action: "create" });
    return reply.code(201).send({ chat: toChat(row) });
  });

  app.patch("/api/chats/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const { title } = (request.body ?? {}) as { title?: string };
    if (!title?.trim()) return reply.code(400).send({ error: "title is required" });
    const existing = db.get<ChatRow>("SELECT * FROM chats WHERE id = ?", id);
    if (!existing) return reply.code(404).send({ error: "Chat not found" });
    db.run("UPDATE chats SET title = ?, updated_at = ? WHERE id = ?", title.trim().slice(0, 120), nowIso(), id);
    db.signal("chats", { id, action: "rename" });
    const row = db.get<ChatRow>("SELECT * FROM chats WHERE id = ?", id)!;
    return { chat: toChat(row) };
  });

  app.delete("/api/chats/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = db.get<ChatRow>("SELECT * FROM chats WHERE id = ?", id);
    if (!existing) return reply.code(404).send({ error: "Chat not found" });
    if (existing.is_main) return reply.code(400).send({ error: "Main chat cannot be deleted" });
    browser.cancelTasksForChat(id);
    const attachmentPaths = db
      .all<{ storage_path: string }>("SELECT storage_path FROM attachments WHERE chat_id = ?", id)
      .map((r) => r.storage_path);
    db.run("DELETE FROM chats WHERE id = ?", id);
    for (const p of attachmentPaths) fs.rmSync(p, { force: true });
    db.signal("chats", { id, action: "delete" });
    return { ok: true };
  });

  app.get("/api/chats/:id/messages", async (request, reply) => {
    const { id } = request.params as { id: string };
    const { limit } = request.query as { limit?: string };
    const chat = db.get<ChatRow>("SELECT * FROM chats WHERE id = ?", id);
    if (!chat) return reply.code(404).send({ error: "Chat not found" });
    const cap = Math.min(Math.max(Number(limit ?? 100) || 100, 1), 500);
    const attachmentRows = listAttachmentsForChat(db, id);
    const attachmentsByMessage = new Map<string, AttachmentRow[]>();
    for (const a of attachmentRows) {
      if (!a.message_id) continue;
      const list = attachmentsByMessage.get(a.message_id) ?? [];
      list.push(a);
      attachmentsByMessage.set(a.message_id, list);
    }
    const messages = db.all<{ id: string; role: string; content: string; kind: string; browser_task_id: string | null; browser_interaction_id: string | null; created_at: string }>(
      "SELECT id, role, content, kind, browser_task_id, browser_interaction_id, created_at FROM messages WHERE chat_id = ? ORDER BY created_at ASC LIMIT ?",
      id,
      cap,
    );
    const toolRows = db.all<{
      id: string;
      message_id: string;
      name: string;
      arguments: string;
      status: string;
      output: string | null;
      exit_code: number | null;
      truncated: number | null;
      duration_ms: number | null;
      approval_id: string | null;
    }>("SELECT * FROM tool_calls WHERE chat_id = ?", id);
    const byMessage = new Map<string, Array<Record<string, unknown>>>();
    for (const tc of toolRows) {
      const list = byMessage.get(tc.message_id) ?? [];
      list.push({
        id: tc.id,
        name: tc.name,
        arguments: JSON.parse(tc.arguments || "{}") as Record<string, unknown>,
        status: tc.status,
        output: tc.output ? redact(tc.output) : undefined,
        exitCode: tc.exit_code,
        truncated: tc.truncated === 1 || undefined,
        durationMs: tc.duration_ms ?? undefined,
        approvalId: tc.approval_id ?? undefined,
      });
      byMessage.set(tc.message_id, list);
    }
    return {
      chat: toChat(chat),
      messages: messages.map((m) => {
        // Anchor browser tasks (dispatching message) and interactions.
        const anchoredTasks = db.all<import("./browserManager.js").TaskRow>(
          "SELECT * FROM browser_tasks WHERE message_id = ?",
          m.id,
        );
        const taskPayloads = anchoredTasks.map((t) => {
          const full = browser.getTaskPayload(t.id);
          return full ? { ...full, steps: undefined } : null;
        }).filter((t): t is NonNullable<typeof t> => t !== null);
        const interactionPayload = m.browser_interaction_id
          ? (() => {
              const row = db.get<import("./browserManager.js").InteractionRow>(
                "SELECT * FROM browser_interactions WHERE id = ?",
                m.browser_interaction_id,
              );
              return row ? browser.interactionPayload(row) : null;
            })()
          : null;
        return {
          id: m.id,
          chatId: id,
          role: m.role,
          kind: m.kind,
          content: redact(m.content),
          toolCalls: byMessage.get(m.id),
          browserTasks: taskPayloads.length ? taskPayloads : undefined,
          browserInteractions: interactionPayload ? [interactionPayload] : undefined,
          browserTaskId: m.browser_task_id ?? undefined,
          attachments: attachmentsByMessage.has(m.id)
            ? attachmentsByMessage.get(m.id)!.map(toAttachmentPayload)
            : undefined,
          createdAt: m.created_at,
        };
      }),
    };
  });

  app.delete("/api/chats/:chatId/messages/:messageId", async (request, reply) => {
    const { chatId, messageId } = request.params as { chatId: string; messageId: string };
    const existing = db.get("SELECT id FROM messages WHERE id = ? AND chat_id = ?", messageId, chatId);
    if (!existing) return reply.code(404).send({ error: "Message not found" });
    browser.cancelTasksForMessage(messageId);
    const attachmentPaths = db
      .all<{ storage_path: string }>(
        "SELECT storage_path FROM attachments WHERE message_id = ? AND chat_id = ?",
        messageId,
        chatId,
      )
      .map((r) => r.storage_path);
    db.run("DELETE FROM messages WHERE id = ?", messageId);
    for (const p of attachmentPaths) fs.rmSync(p, { force: true });
    db.signal("messages", { id: messageId, action: "delete" });
    return { ok: true };
  });

  // ----------------------------------------------------------------------
  // Phase 3 (CAS-201) — composer attachments (upload / fetch / delete)
  // ----------------------------------------------------------------------

  app.post("/api/chats/:id/attachments", { bodyLimit: 16 * 1024 * 1024 }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const chat = db.get<ChatRow>("SELECT * FROM chats WHERE id = ?", id);
    if (!chat) return reply.code(404).send({ error: "Chat not found" });
    const body = (request.body ?? {}) as { filename?: string; mimeType?: string; dataBase64?: string };
    if (typeof body.dataBase64 !== "string" || body.dataBase64.length === 0) {
      return reply.code(400).send({ error: "dataBase64 is required" });
    }
    const data = decodeBase64Strict(body.dataBase64);
    if (!data || data.length === 0) {
      return reply.code(400).send({ error: "dataBase64 must be valid base64" });
    }
    if (data.length > MAX_ATTACHMENT_BYTES) {
      return reply.code(413).send({ error: "Attachment exceeds the 8 MiB limit" });
    }
    const filename = sanitizeFilename(body.filename);
    // Magic-byte sniffing decides image vs file — NEVER trust client mimeType
    // for inline rendering (blocks stored XSS via HTML/SVG masquerades).
    const sniffed = sniffImage(data);
    const kind: "image" | "file" = sniffed ? "image" : "file";
    const mimeType =
      sniffed?.mime ??
      (typeof body.mimeType === "string" && body.mimeType.trim()
        ? body.mimeType.trim().slice(0, 100)
        : "application/octet-stream");

    const attachmentId = uuid();
    const storagePath = path.join(config.attachmentsDir, attachmentId);
    fs.writeFileSync(storagePath, data, { mode: 0o600 });

    // Deliver into the sandbox uploads dir (O_CREAT|O_EXCL|O_NOFOLLOW):
    // REQUIRED for files, best-effort for images (vision still works from
    // the control-plane copy when the sandbox is unreachable).
    let sandboxPath: string | null = null;
    try {
      const written = await sandbox.writeUploadExclusive({
        filenameBase: filename,
        dataBase64: data.toString("base64"),
      });
      sandboxPath = written.path;
    } catch (err) {
      if (kind === "file") {
        fs.rmSync(storagePath, { force: true });
        return reply.code(502).send({ error: `Sandbox upload delivery failed: ${(err as Error).message.slice(0, 200)}` });
      }
    }

    const now = nowIso();
    const sha256 = crypto.createHash("sha256").update(data).digest("hex");
    db.run(
      `INSERT INTO attachments (id, chat_id, message_id, kind, filename, mime_type, size_bytes, storage_path, sandbox_path, width, height, sha256, created_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      attachmentId,
      id,
      kind,
      filename,
      mimeType,
      data.length,
      storagePath,
      sandboxPath,
      sniffed?.width ?? null,
      sniffed?.height ?? null,
      sha256,
      now,
    );
    db.signal("attachments", { id: attachmentId, chatId: id, kind });
    const row = getAttachmentRow(db, attachmentId)!;
    return reply.code(201).send({ attachment: toAttachmentPayload(row) });
  });

  app.get("/api/attachments/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = getAttachmentRow(db, id);
    if (!row) return reply.code(404).send({ error: "Attachment not found" });
    let data: Buffer;
    try {
      data = fs.readFileSync(row.storage_path);
    } catch {
      return reply.code(404).send({ error: "Attachment not found" });
    }
    const safeName = sanitizeFilename(row.filename).replace(/"/g, "");
    void reply.header("X-Content-Type-Options", "nosniff");
    void reply.header("Cache-Control", "private, max-age=3600");
    // Inline ONLY for magic-byte-verified raster images; everything else
    // (HTML/SVG/JS/...) is forced to a download (stored-XSS block).
    if (row.kind === "image" && INLINE_IMAGE_MIMES.has(row.mime_type)) {
      const sniffed = sniffImage(data);
      if (sniffed && sniffed.mime === row.mime_type) {
        void reply.header("Content-Type", row.mime_type);
        void reply.header("Content-Disposition", `inline; filename="${safeName}"`);
        return reply.send(data);
      }
    }
    void reply.header("Content-Type", "application/octet-stream");
    void reply.header("Content-Disposition", `attachment; filename="${safeName}"`);
    return reply.send(data);
  });

  app.delete("/api/attachments/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = getAttachmentRow(db, id);
    if (!row) return reply.code(404).send({ error: "Attachment not found" });
    if (row.message_id !== null) {
      return reply.code(409).send({ error: "Attachment is already linked to a sent message" });
    }
    db.run("DELETE FROM attachments WHERE id = ?", id);
    fs.rmSync(row.storage_path, { force: true });
    db.signal("attachments", { id, action: "delete" });
    return { ok: true };
  });

  app.post("/api/chats/:id/messages", async (request, reply) => {
    const { id } = request.params as { id: string };
    const chat = db.get<ChatRow>("SELECT * FROM chats WHERE id = ?", id);
    if (!chat) return reply.code(404).send({ error: "Chat not found" });
    const { content, attachmentIds } = (request.body ?? {}) as { content?: string; attachmentIds?: string[] };
    // Validate attachment ids: must be draft rows (message_id IS NULL) that
    // belong to this chat; max 6 per message.
    const requested = Array.isArray(attachmentIds)
      ? [...new Set(attachmentIds.filter((x): x is string => typeof x === "string"))].slice(0, MAX_ATTACHMENTS_PER_MESSAGE)
      : [];
    const validAttachmentIds: string[] = [];
    for (const attId of requested) {
      const row = getAttachmentRow(db, attId);
      if (row && row.chat_id === id && row.message_id === null) validAttachmentIds.push(attId);
    }
    if (requested.length > 0 && validAttachmentIds.length !== requested.length) {
      return reply.code(400).send({ error: "Invalid, already-linked, or cross-chat attachment id" });
    }
    if (!content?.trim() && validAttachmentIds.length === 0) {
      return reply.code(400).send({ error: "content or at least one valid attachment is required" });
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const emit = (event: string, data: unknown) => {
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const controller = registerTurn(id);
    // Abort only on a PREMATURE response close (client disconnect) — not on
    // normal completion (Node fires `close` on the request message as soon
    // as the POST body is consumed, so we must watch the response instead).
    const onClose = () => {
      if (!reply.raw.writableFinished) controller.abort();
    };
    reply.raw.on("close", onClose);
    try {
      await runTurn({
        chatId: id,
        deps,
        signal: controller.signal,
        emit,
        persist: true,
        source: "chat",
        activityTitle: "Chat turn",
        userContent: content ?? "",
        attachmentIds: validAttachmentIds,
        transcriptPath: `/home/hatch/agents/${id}/sessions/${id}.jsonl`,
      });
    } finally {
      reply.raw.off("close", onClose);
      cleanupTurn(id, controller);
      reply.raw.end();
    }
  });

  app.post("/api/chats/:id/abort", async (request) => {
    const { id } = request.params as { id: string };
    abortTurn(id);
    return { ok: true };
  });

  // ======================================================================
  // Part C — Agent status / activities / approvals / tasks
  // ======================================================================

  app.get("/api/agent/status", async () => {
    const name = db.getSetting("agent.name") ?? "muse";
    const avatar = db.getSetting("agent.avatarPreset") ?? "muse-default";
    let sandboxInfo: Record<string, unknown>;
    try {
      const st = await sandbox.status();
      sandboxInfo = {
        connected: true,
        ready: st.ready,
        readyTimestamp: st.readyTimestamp,
        handoffEpoch: st.handoffEpoch,
        listeningPortsCount: st.listeningPortsCount,
        uptimeSec: st.uptimeSec,
      };
    } catch {
      sandboxInfo = {
        connected: false,
        ready: false,
        readyTimestamp: null,
        handoffEpoch: 0,
        listeningPortsCount: -1,
        uptimeSec: 0,
      };
    }
    const pendingApprovalsCount =
      db.get<{ n: number }>("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'")?.n ?? 0;
    const activeTasksCount =
      db.get<{ n: number }>("SELECT COUNT(*) AS n FROM scheduled_tasks WHERE status = 'active'")?.n ?? 0;
    return {
      agent: { name, avatarPreset: avatar, status: sandboxInfo.connected ? "connected" : "disconnected", model: config.deepseekModel },
      sandbox: {
        ...sandboxInfo,
        storage: {
          immutableLayer: "/opt/hatch (read-only)",
          persistentHome: "/home/hatch",
          volatileScratch: "/tmp (tmpfs)",
        },
      },
      pendingApprovalsCount,
      activeTasksCount,
    };
  });

  app.patch("/api/agent/identity", async (request, reply) => {
    const { name, avatarPreset } = (request.body ?? {}) as { name?: string; avatarPreset?: string };
    if (typeof name === "string" && name.trim()) db.setSetting("agent.name", name.trim().slice(0, 60));
    if (typeof avatarPreset === "string" && avatarPreset.trim()) {
      db.setSetting("agent.avatarPreset", avatarPreset.trim().slice(0, 60));
    }
    const agent = {
      name: db.getSetting("agent.name") ?? "muse",
      avatarPreset: db.getSetting("agent.avatarPreset") ?? "muse-default",
    };
    if (!name?.trim() && !avatarPreset?.trim()) return reply.code(400).send({ error: "name or avatarPreset required" });
    return { agent };
  });

  app.get("/api/activities", async (request) => {
    const { limit } = request.query as { limit?: string };
    const cap = Math.min(Math.max(Number(limit ?? 50) || 50, 1), 200);
    const rows = db.all<{ id: string; chat_id: string | null; title: string; summary: string; status: string; source: string; kind: string; browser_task_id: string | null; created_at: string }>(
      "SELECT id, chat_id, title, summary, status, source, kind, browser_task_id, created_at FROM activities ORDER BY created_at DESC LIMIT ?",
      cap,
    );
    return {
      activities: rows.map((r) => ({
        id: r.id,
        chatId: r.chat_id,
        title: r.title,
        summary: redact(r.summary),
        status: r.status,
        source: r.source,
        kind: r.kind,
        browserTaskId: r.browser_task_id,
        createdAt: r.created_at,
      })),
    };
  });

  app.get("/api/approvals", async () => {
    const rows = db.all<{
      id: string;
      chat_id: string | null;
      tool_call_id: string | null;
      kind: string;
      title: string;
      description: string;
      risk_level: string;
      status: string;
      created_at: string;
      decided_at: string | null;
    }>("SELECT * FROM approvals ORDER BY created_at DESC LIMIT 100");
    return {
      approvals: rows.map((r) => ({
        id: r.id,
        chatId: r.chat_id,
        toolCallId: r.tool_call_id,
        kind: r.kind,
        title: r.title,
        description: redact(r.description),
        riskLevel: r.risk_level,
        status: r.status,
        createdAt: r.created_at,
        decidedAt: r.decided_at,
      })),
    };
  });

  app.post("/api/approvals/:id/decide", async (request, reply) => {
    const { id } = request.params as { id: string };
    const { decision } = (request.body ?? {}) as { decision?: string };
    if (decision !== "allow_once" && decision !== "deny") {
      return reply.code(400).send({ error: "decision must be allow_once or deny" });
    }
    const row = db.get<{ status: string }>("SELECT status FROM approvals WHERE id = ?", id);
    if (!row) return reply.code(404).send({ error: "Approval not found" });
    if (row.status === "pending") {
      // decision "allow_once" -> status "allowed_once" (contract enum)
      const status = decision === "allow_once" ? "allowed_once" : "denied";
      db.run("UPDATE approvals SET status = ?, decided_at = ? WHERE id = ?", status, nowIso(), id);
      db.signal("approvals", { id, status });
    }
    const updated = db.get("SELECT * FROM approvals WHERE id = ?", id)!;
    return {
      approval: {
        id: updated.id as string,
        chatId: updated.chat_id as string | null,
        toolCallId: updated.tool_call_id as string | null,
        kind: updated.kind as string,
        title: updated.title as string,
        description: redact(String(updated.description)),
        riskLevel: updated.risk_level as string,
        status: updated.status as string,
        createdAt: updated.created_at as string,
        decidedAt: updated.decided_at as string | null,
      },
    };
  });

  app.get("/api/tasks", async () => {
    const rows = db.all<{
      id: string;
      title: string;
      prompt: string;
      cron_expr: string;
      status: string;
      last_run_at: string | null;
      last_run_summary: string | null;
      next_run_at: string | null;
      created_at: string;
    }>("SELECT * FROM scheduled_tasks ORDER BY created_at ASC");
    return {
      tasks: rows.map((r) => ({
        id: r.id,
        title: r.title,
        prompt: r.prompt,
        cronExpr: r.cron_expr,
        status: r.status,
        lastRunAt: r.last_run_at,
        lastRunSummary: r.last_run_summary ? redact(r.last_run_summary) : null,
        nextRunAt: r.next_run_at,
        createdAt: r.created_at,
      })),
    };
  });

  app.post("/api/tasks", async (request, reply) => {
    const body = (request.body ?? {}) as { title?: string; prompt?: string; cronExpr?: string; status?: string };
    if (!body.title?.trim() || !body.prompt?.trim() || !body.cronExpr?.trim()) {
      return reply.code(400).send({ error: "title, prompt and cronExpr are required" });
    }
    if (computeNextRun(body.cronExpr, new Date()) === null) {
      return reply.code(400).send({ error: "cronExpr must be 5-field cron or 'every Nm'/'every Nh'" });
    }
    const id = uuid();
    const status = body.status === "paused" ? "paused" : "active";
    db.run(
      "INSERT INTO scheduled_tasks (id, title, prompt, cron_expr, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      body.title.trim().slice(0, 200),
      body.prompt.trim(),
      body.cronExpr.trim().slice(0, 100),
      status,
      nowIso(),
    );
    db.signal("scheduled_tasks", { id, action: "create" });
    scheduler.refreshNextRun(id, body.cronExpr.trim());
    const row = db.get("SELECT * FROM scheduled_tasks WHERE id = ?", id)!;
    return reply.code(201).send({
      task: {
        id: row.id as string,
        title: row.title as string,
        prompt: row.prompt as string,
        cronExpr: row.cron_expr as string,
        status: row.status as string,
        lastRunAt: row.last_run_at as string | null,
        lastRunSummary: row.last_run_summary as string | null,
        nextRunAt: row.next_run_at as string | null,
        createdAt: row.created_at as string,
      },
    });
  });

  app.patch("/api/tasks/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = db.get<{ id: string }>("SELECT id FROM scheduled_tasks WHERE id = ?", id);
    if (!existing) return reply.code(404).send({ error: "Task not found" });
    const body = (request.body ?? {}) as { title?: string; prompt?: string; cronExpr?: string; status?: string };
    const current = db.get<{ title: string; prompt: string; cron_expr: string; status: string }>(
      "SELECT title, prompt, cron_expr, status FROM scheduled_tasks WHERE id = ?",
      id,
    )!;
    const title = body.title?.trim().slice(0, 200) ?? current.title;
    const prompt = body.prompt?.trim() ?? current.prompt;
    const cronExpr = body.cronExpr?.trim().slice(0, 100) ?? current.cron_expr;
    const status = body.status === "paused" || body.status === "active" ? body.status : current.status;
    if (body.cronExpr && computeNextRun(cronExpr, new Date()) === null) {
      return reply.code(400).send({ error: "cronExpr must be 5-field cron or 'every Nm'/'every Nh'" });
    }
    db.run("UPDATE scheduled_tasks SET title = ?, prompt = ?, cron_expr = ?, status = ? WHERE id = ?", title, prompt, cronExpr, status, id);
    db.signal("scheduled_tasks", { id, action: "update" });
    scheduler.refreshNextRun(id, cronExpr);
    const row = db.get("SELECT * FROM scheduled_tasks WHERE id = ?", id)!;
    return {
      task: {
        id: row.id as string,
        title: row.title as string,
        prompt: row.prompt as string,
        cronExpr: row.cron_expr as string,
        status: row.status as string,
        lastRunAt: row.last_run_at as string | null,
        lastRunSummary: row.last_run_summary as string | null,
        nextRunAt: row.next_run_at as string | null,
        createdAt: row.created_at as string,
      },
    };
  });

  app.post("/api/tasks/:id/run", async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = db.get<{ id: string }>("SELECT id FROM scheduled_tasks WHERE id = ?", id);
    if (!existing) return reply.code(404).send({ error: "Task not found" });
    void scheduler.runTask(id).catch(() => undefined);
    return { ok: true };
  });

  app.delete("/api/tasks/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = db.get<{ id: string }>("SELECT id FROM scheduled_tasks WHERE id = ?", id);
    if (!existing) return reply.code(404).send({ error: "Task not found" });
    db.run("DELETE FROM scheduled_tasks WHERE id = ?", id);
    db.signal("scheduled_tasks", { id, action: "delete" });
    return { ok: true };
  });

  // ======================================================================
  // Part D — Memory files & sandbox explorer
  // ======================================================================

  app.get("/api/memory", async (request, reply) => {
    let reachable = true;
    const files = await Promise.all(
      MEMORY_FILES.map(async (name) => {
        try {
          const res = await sandbox.readFile({ path: `/home/hatch/${name}`, maxBytes: 262144 });
          return { name, content: redact(res.content), updatedAt: res.updatedAt, sizeBytes: res.sizeBytes };
        } catch (err) {
          if ((err as { code?: string }).code === "SANDBOX_UNREACHABLE") reachable = false;
          return { name, content: "", updatedAt: nowIso(), sizeBytes: 0 };
        }
      }),
    );
    if (!reachable) return reply.code(503).send({ error: "Sandbox is unreachable" });
    return { files };
  });

  app.put("/api/memory/:filename", async (request, reply) => {
    const { filename } = request.params as { filename: string };
    if (!(MEMORY_FILES as readonly string[]).includes(filename)) {
      return reply.code(400).send({ error: `filename must be one of ${MEMORY_FILES.join(", ")}` });
    }
    const { content } = (request.body ?? {}) as { content?: string };
    if (typeof content !== "string") return reply.code(400).send({ error: "content is required" });
    const written = await sandbox.writeFile({ path: `/home/hatch/${filename}`, content, mode: "overwrite" });
    const file = { name: filename, content, updatedAt: written.updatedAt, sizeBytes: written.sizeBytes };
    return { file };
  });

  app.get("/api/sandbox/files", async (request) => {
    const { path: p } = request.query as { path?: string };
    const target = p?.trim() || "/home/hatch/workspace";
    const res = await sandbox.listDir({ path: target });
    return {
      path: res.path,
      entries: res.entries.map((e) => ({
        name: e.name,
        path: e.path,
        isDir: e.isDir,
        sizeBytes: e.sizeBytes,
        updatedAt: e.updatedAt,
      })),
    };
  });

  app.get("/api/sandbox/file", async (request) => {
    const { path: p } = request.query as { path?: string };
    if (!p) return { error: "path is required" };
    const res = await sandbox.readFile({ path: p, maxBytes: 262144 });
    return { path: res.path, content: redact(res.content), sizeBytes: res.sizeBytes, truncated: res.truncated };
  });

  app.get("/api/sandbox/info", async () => {
    let st: Awaited<ReturnType<SandboxRpc["status"]>>;
    let connected = true;
    try {
      st = await sandbox.status();
    } catch {
      connected = false;
      st = {
        ready: false,
        readyTimestamp: null,
        handoffEpoch: 0,
        listeningPortsCount: -1,
        uptimeSec: 0,
        memoryRssKb: 0,
        homeDiskUsedBytes: 0,
        artifacts: [],
        cdcSignals: [],
      };
    }
    return {
      connected,
      ready: st.ready,
      readyTimestamp: st.readyTimestamp,
      handoffEpoch: st.handoffEpoch,
      listeningPortsCount: st.listeningPortsCount,
      uptimeSec: st.uptimeSec,
      memoryRssKb: st.memoryRssKb,
      homeDiskUsedBytes: st.homeDiskUsedBytes,
      artifacts: st.artifacts,
      cdcSignals: st.cdcSignals,
      isolation: {
        readOnlyRootfs: true,
        nonRootUid: 1000,
        zeroInboundTcp: connected ? st.listeningPortsCount === 0 : false,
        udsSocketPath: config.execdSock,
        credentialsInSandbox: false,
        gitGuardActive: true,
      },
      storage: {
        immutableLayer: "/opt/hatch (read-only)",
        persistentHome: "/home/hatch",
        volatileScratch: "/tmp (tmpfs)",
      },
    };
  });

  app.post("/api/sandbox/reset", async () => {
    const res = await sandbox.resetVolatile();
    return { ok: true, handoffEpoch: res.handoffEpoch, readyTimestamp: res.readyTimestamp };
  });

  // ======================================================================
  // Part E — Settings, devices, export
  // ======================================================================

  const settingsResponse = (sessionId: string | null) => {
    const devices = sessions.list(sessionId).map((d) => ({
      id: d.id,
      label: d.current ? "Current Browser Session" : "Browser Session",
      userAgent: d.userAgent,
      lastActiveAt: d.lastActiveAt,
      current: d.current,
    }));
    return {
      appearance: {
        theme: db.getSetting("appearance.theme") ?? "system",
        accentColor: db.getSetting("appearance.accentColor") ?? "terracotta",
      },
      permissions: {
        shellApprovalPolicy: db.getSetting("permissions.shellApprovalPolicy") ?? "ask_risky",
        allowedEgressMode: db.getSetting("permissions.allowedEgressMode") ?? "standard",
        browser: {
          visitWebsites: (db.getSetting("permissions.browser.visitWebsites") ?? "allow") as "allow" | "ask" | "deny",
          downloadFiles: (db.getSetting("permissions.browser.downloadFiles") ?? "ask") as "allow" | "ask" | "deny",
          uploadFiles: "deny" as const, // fixed in Phase 2
          fillSavedCredentials: (db.getSetting("permissions.browser.fillSavedCredentials") ?? "ask") as "allow" | "ask" | "deny",
        },
      },
      model: {
        provider: "DeepSeek",
        modelId: config.deepseekModel,
        endpoint: config.deepseekBaseUrl,
        keyIsolatedInControlPlane: true,
      },
      usage: db.getUsage(),
      devices,
    };
  };

  app.get("/api/settings", async (request) => settingsResponse(request.sessionId ?? null));

  const THEMES = new Set(["light", "dark", "system"]);
  const ACCENTS = new Set(["terracotta", "sky", "sage", "lavender", "rose", "sand", "monochrome"]);

  app.patch("/api/settings", async (request, reply) => {
    const body = (request.body ?? {}) as {
      appearance?: { theme?: string; accentColor?: string };
      permissions?: {
        shellApprovalPolicy?: string;
        allowedEgressMode?: string;
        browser?: {
          visitWebsites?: string;
          downloadFiles?: string;
          uploadFiles?: string;
          fillSavedCredentials?: string;
        };
      };
    };
    if (body.appearance?.theme !== undefined) {
      if (!THEMES.has(body.appearance.theme)) return reply.code(400).send({ error: "invalid theme" });
      db.setSetting("appearance.theme", body.appearance.theme);
    }
    if (body.appearance?.accentColor !== undefined) {
      if (!ACCENTS.has(body.appearance.accentColor)) {
        return reply.code(400).send({ error: "invalid accentColor" });
      }
      db.setSetting("appearance.accentColor", body.appearance.accentColor);
    }
    if (body.permissions?.shellApprovalPolicy !== undefined) {
      if (!["ask_risky", "always_ask", "auto_allow"].includes(body.permissions.shellApprovalPolicy)) {
        return reply.code(400).send({ error: "invalid shellApprovalPolicy" });
      }
      db.setSetting("permissions.shellApprovalPolicy", body.permissions.shellApprovalPolicy);
    }
    if (body.permissions?.allowedEgressMode !== undefined) {
      db.setSetting("permissions.allowedEgressMode", body.permissions.allowedEgressMode.slice(0, 40));
    }
    if (body.permissions?.browser) {
      const b = body.permissions.browser;
      for (const [key, setting] of [
        ["visitWebsites", b.visitWebsites],
        ["downloadFiles", b.downloadFiles],
        ["fillSavedCredentials", b.fillSavedCredentials],
      ] as const) {
        if (setting !== undefined) {
          if (!["allow", "ask", "deny"].includes(setting)) {
            return reply.code(400).send({ error: `invalid browser permission: ${key}` });
          }
          db.setSetting(`permissions.browser.${key}`, setting);
        }
      }
      // uploadFiles is fixed to "deny" in Phase 2 — accepted but ignored.
    }
    const settings = settingsResponse(request.sessionId ?? null);
    return settings;
  });

  app.delete("/api/settings/devices/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const row = db.get<{ id: string; revoked_at: string | null }>(
      "SELECT id, revoked_at FROM auth_sessions WHERE id = ?",
      id,
    );
    if (!row || row.revoked_at) return reply.code(404).send({ error: "Device not found" });
    sessions.revoke(id);
    browser.closeWsForSession(id);
    return { ok: true };
  });

  app.get("/api/data/export", async () => {
    const chats = db.all("SELECT * FROM chats ORDER BY created_at ASC");
    const messages = db.all("SELECT * FROM messages ORDER BY created_at ASC");
    let memoryFiles: unknown[] = [];
    try {
      memoryFiles = await Promise.all(
        MEMORY_FILES.map(async (name) => {
          const res = await sandbox.readFile({ path: `/home/hatch/${name}`, maxBytes: 262144 });
          return { name, content: res.content, updatedAt: res.updatedAt, sizeBytes: res.sizeBytes };
        }),
      );
    } catch {
      memoryFiles = [];
    }
    return {
      exportedAt: nowIso(),
      service: "muse-control-plane",
      chats,
      messages,
      memoryFiles,
    };
  });

  // ======================================================================
  // Static SPA hosting (optional) + 404 handling
  // ======================================================================

  const distDir = config.frontendDistDir;
  const distExists = distDir ? fs.existsSync(path.join(distDir, "index.html")) : false;
  if (distDir && distExists) {
    // cacheControl:false stops @fastify/static from emitting its own
    // Cache-Control — the onSend hook below owns the policy.
    void app.register(fastifyStatic, { root: distDir, prefix: "/", cacheControl: false });
    // Cache policy: hashed build assets are immutable forever; index.html and
    // every SPA-fallback HTML response must never be cached across deploys.
    app.addHook("onSend", async (request, reply) => {
      const pathname = (request.raw.url ?? "").split("?")[0] ?? "";
      const lower = pathname.toLowerCase();
      if (lower.startsWith("/api/") || lower === "/api") return;
      if (pathname.startsWith("/assets/")) {
        reply.header("Cache-Control", "public, max-age=31536000, immutable");
      } else {
        reply.header("Cache-Control", "no-cache, no-store, must-revalidate");
      }
    });
  }

  app.setNotFoundHandler((request, reply) => {
    const normalized = normalizePathname(request.raw.url ?? "/");
    if (normalized === null) {
      return reply.code(400).send({ error: "Malformed URL" });
    }
    if (normalized.toLowerCase().startsWith("/api/") || normalized.toLowerCase() === "/api") {
      return reply.code(404).send({ error: "Not Found" });
    }
    if (distExists && request.method === "GET") {
      return reply.sendFile("index.html");
    }
    return reply.code(404).send({ error: "Not Found" });
  });

  // ======================================================================
  // Phase 2 — browser use routes (Parts H/I/J) + runtime start
  // ======================================================================

  browser.start();
  app.addHook("preClose", async () => {
    browser.stop();
    browserRpc.close();
  });
  app.addHook("onClose", async () => {
    browser.stop();
    browserRpc.close();
  });
  void app.register(browserRoutesPlugin({ manager: browser, sessions, config, vault }));

  return { app, db, deps, sessions, limiter, scheduler, browser, browserRpc, vault };
}
