// Phase 2 Browser Use routes (shared/BROWSER_CONTRACTS.md):
//   Part H — GET /api/events authenticated SSE event bus
//   Part I — all /api/browser/* REST endpoints
//   Part J — GET /api/browser/windows/:windowId/stream (WebSocket live view)
//
// Security: session auth via the global Fastify hooks, exact Origin
// whitelisting against MUSE_PUBLIC_ORIGIN for every state-changing route and
// the WS upgrade, credential/OTP bodies never echoed on errors, WS input
// accepted only while the session holds the takeover lock.

import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Config } from "./config.js";
import type { SessionStore } from "./auth.js";
import { SESSION_COOKIE } from "./auth.js";
import type { BrowserManager, BrowserWindowPayload } from "./browserManager.js";
import { httpError, mapSidecarError } from "./browserManager.js";
import { BrowserSidecarError } from "./browserRpc.js";
import { log } from "./log.js";
import type { Vault } from "./vault.js";
import type { WebSocket } from "ws";

const PASTE_MAX_CHARS = 8192;
const WS_BUFFER_CAP = 256 * 1024;
const VIEWPORT = { width: 1280, height: 800 };

export interface BrowserRoutesDeps {
  manager: BrowserManager;
  sessions: SessionStore;
  config: Config;
  vault: Vault;
}

/** Exact-match origin whitelist (CSRF on REST, CSWSH on the WS upgrade). */
export function originAllowed(config: Config, request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  if (origin) {
    if (config.publicOrigin) return origin === config.publicOrigin;
    // Local dev default: allow http(s) localhost / 127.0.0.1 / LAN-less test hosts.
    return /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/.test(origin);
  }
  if (config.publicOrigin) {
    // Non-browser agents (tests/curl): only same-origin fetch metadata passes.
    return request.headers["sec-fetch-site"] === "same-origin";
  }
  return true;
}

export function assertOriginAllowed(config: Config, request: FastifyRequest): void {
  if (!originAllowed(config, request)) {
    throw httpError(403, "Forbidden origin");
  }
}

export function browserRoutesPlugin(deps: BrowserRoutesDeps) {
  return async function browserRoutes(app: FastifyInstance): Promise<void> {
  const { manager, sessions, config, vault } = deps;

  // Origin check for ALL state-changing /api/browser/* routes (Part I CSRF).
  app.addHook("preHandler", async (request, reply) => {
    const url = request.routeOptions?.url ?? "";
    if (!url.startsWith("/api/browser/")) return;
    if (request.method === "GET" || request.method === "HEAD") return;
    try {
      assertOriginAllowed(config, request);
    } catch (err) {
      const e = err as { statusCode?: number; message?: string };
      await reply.code(e.statusCode ?? 403).send({ error: e.message ?? "Forbidden origin" });
    }
  });

  // -------------------------------------------------------------------------
  // Part H — authenticated SSE event bus
  // -------------------------------------------------------------------------

  app.get("/api/events", async (request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const send = (event: string, data: unknown) => {
      try {
        reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        /* closed */
      }
    };
    const status = await manager.sidecarStatus();
    send("connected", { timestamp: new Date().toISOString(), sidecarReady: status.sidecarReady, vaultAvailable: status.vaultAvailable });
    const unsubscribe = manager.subscribe(String(request.sessionId ?? ""), send);
    const ping = setInterval(() => {
      try {
        reply.raw.write(`: ping\n\n`);
      } catch {
        clearInterval(ping);
      }
    }, 20_000);
    ping.unref();
    const cleanup = () => {
      clearInterval(ping);
      unsubscribe();
      try {
        if (!reply.raw.writableEnded) reply.raw.end();
      } catch {
        /* ignore */
      }
    };
    const unregisterSse = manager.registerWsSocket(String(request.sessionId ?? ""), {
      close: () => cleanup(),
    });
    reply.raw.on("close", () => {
      unregisterSse();
      cleanup();
    });
  });

  // -------------------------------------------------------------------------
  // Part I — Windows
  // -------------------------------------------------------------------------

  app.get("/api/browser/windows", async () => {
    const status = await manager.sidecarStatus();
    return {
      windows: manager.listWindows(),
      sidecarReady: status.sidecarReady,
      chromiumRunning: status.chromiumRunning,
      vaultAvailable: status.vaultAvailable,
    };
  });

  app.post("/api/browser/windows", async (request, reply) => {
    const body = (request.body ?? {}) as { profileName?: string; startUrl?: string };
    try {
      const window = await manager.createWindow({ profileName: body.profileName, startUrl: body.startUrl, takeoverAllowed: true });
      return reply.code(201).send({ window });
    } catch (err) {
      throw mapSidecarError(err);
    }
  });

  app.get("/api/browser/windows/:windowId", async (request, reply) => {
    const { windowId } = request.params as { windowId: string };
    const window = manager.getWindowPayload(windowId);
    if (!window || window.status !== "open") return reply.code(404).send({ error: "Window not found" });
    return { window };
  });

  app.delete("/api/browser/windows/:windowId", async (request, reply) => {
    const { windowId } = request.params as { windowId: string };
    try {
      await manager.closeWindow(windowId);
      return { ok: true };
    } catch (err) {
      throw mapSidecarError(err);
    }
  });

  app.get("/api/browser/windows/:windowId/thumbnail", async (request, reply) => {
    const { windowId } = request.params as { windowId: string };
    const fs = await import("node:fs");
    const win = manager.getWindowPayload(windowId);
    if (!win) return reply.code(404).send({ error: "Window not found" });
    // Latest task thumbnail for this window.
    const task = manager
      .listTasks(undefined, 50)
      .find((t) => t.windowId === windowId && t.thumbnailVersion > 0);
    const file = task ? manager.thumbnailPath(task.id) : null;
    if (!file) return reply.code(404).send({ error: "No thumbnail yet" });
    void fs;
    const data = (await import("node:fs")).readFileSync(file);
    return reply
      .header("content-type", "image/jpeg")
      .header("cache-control", "no-store")
      .send(data);
  });

  app.post("/api/browser/windows/:windowId/takeover", async (request, reply) => {
    const { windowId } = request.params as { windowId: string };
    try {
      const result = await manager.takeover(windowId, String(request.sessionId));
      return result;
    } catch (err) {
      throw mapSidecarError(err);
    }
  });

  app.post("/api/browser/windows/:windowId/release", async (request, reply) => {
    const { windowId } = request.params as { windowId: string };
    const body = (request.body ?? {}) as { force?: boolean };
    try {
      const result = await manager.release(windowId, String(request.sessionId), { force: body.force === true });
      return result;
    } catch (err) {
      throw mapSidecarError(err);
    }
  });

  app.post("/api/browser/windows/:windowId/navigate", async (request, reply) => {
    const { windowId } = request.params as { windowId: string };
    const body = (request.body ?? {}) as { action?: string; url?: string };
    if (!body.action || !["goto", "back", "forward", "reload"].includes(body.action)) {
      return reply.code(400).send({ error: "action must be goto|back|forward|reload" });
    }
    try {
      const window = await manager.userNavigate(windowId, String(request.sessionId), body.action as never, body.url);
      return { window };
    } catch (err) {
      throw mapSidecarError(err);
    }
  });

  app.post("/api/browser/windows/:windowId/tabs", async (request, reply) => {
    const { windowId } = request.params as { windowId: string };
    const body = (request.body ?? {}) as { action?: string; tabId?: string; url?: string };
    if (!body.action || !["new", "switch", "close"].includes(body.action)) {
      return reply.code(400).send({ error: "action must be new|switch|close" });
    }
    try {
      const window = await manager.userTabs(windowId, String(request.sessionId), body.action as never, body.tabId, body.url);
      return { window };
    } catch (err) {
      throw mapSidecarError(err);
    }
  });

  // -------------------------------------------------------------------------
  // Part I — Tasks & interactions
  // -------------------------------------------------------------------------

  app.get("/api/browser/tasks", async (request) => {
    const { chatId, limit } = request.query as { chatId?: string; limit?: string };
    return { tasks: manager.listTasks(chatId, Math.min(Math.max(Number(limit ?? 50) || 50, 1), 100)) };
  });

  app.get("/api/browser/tasks/:taskId", async (request, reply) => {
    const { taskId } = request.params as { taskId: string };
    const task = manager.getTaskPayload(taskId);
    if (!task) return reply.code(404).send({ error: "Task not found" });
    return { task, steps: manager.listSteps(taskId), interactions: manager.listInteractions(taskId) };
  });

  app.post("/api/browser/tasks/:taskId/cancel", async (request, reply) => {
    const { taskId } = request.params as { taskId: string };
    const body = (request.body ?? {}) as { closeWindow?: boolean };
    try {
      const task = await manager.cancelTask(taskId, { closeWindow: body.closeWindow ?? true });
      return { task };
    } catch (err) {
      throw mapSidecarError(err);
    }
  });

  function pendingLogin(taskId: string, interactionId: string) {
    const interaction = manager.getInteractionRow(interactionId);
    if (interaction.task_id !== taskId || interaction.status !== "pending" || interaction.kind !== "login" ||
        manager.getTaskRow(taskId).status !== "paused_login" ||
        manager.getWindowPayload(interaction.window_id)?.controller !== "agent" ||
        manager.interactionPayload(interaction).options?.includes("takeover")) {
      throw httpError(409, "Login form unavailable", "LOGIN_FORM_NOT_READY");
    }
    return interaction;
  }

  app.post("/api/browser/tasks/:taskId/credentials", async (request, reply) => {
    // Secure Store entry — request body is NEVER logged or echoed.
    const { taskId } = request.params as { taskId: string };
    const body = (request.body ?? {}) as {
      interactionId?: string;
      username?: string;
      password?: string;
      save?: boolean;
      label?: string;
      agentPolicy?: string;
    };
    try {
      if (!body.interactionId || typeof body.username !== "string" || typeof body.password !== "string") {
        throw httpError(400, "interactionId, username and password are required");
      }
      const interaction = pendingLogin(taskId, body.interactionId);
      const origin = interaction.origin;
      if (!origin) throw httpError(400, "Interaction has no bound origin");

      let saved: { id: string } | null = null;
      if (body.save === true) {
        if (!vault.available) {
          return reply.code(503).send({ error: "Secure Store vault key not configured", code: "VAULT_UNAVAILABLE" });
        }
        saved = vault.save({
          origin,
          label: body.label?.slice(0, 120) || hostnameOfOrigin(origin),
          username: body.username,
          password: body.password,
          agentPolicy: body.agentPolicy === "auto" ? "auto" : "ask",
        });
      }

      const win = manager.getWindowPayload(interaction.window_id);
      await manager.deps.rpc
        .call("fill_credentials", {
          windowId: interaction.window_id,
          actor: "agent",
          epoch: win?.controlEpoch ?? 1,
          expectedOrigin: origin,
          username: body.username,
          password: body.password,
          submit: true,
        })
        .catch((err) => {
          if (saved) vault.delete(saved.id);
          throw err;
        });

      manager.resolveInteraction(interaction.id, "Submitted via Secure Store");
      manager.updateTask(taskId, { status: "running", stepLabel: "Credentials submitted" });
      const tp = manager.getTaskPayload(taskId);
      if (tp) manager.sseSend("browser_task_updated", { task: tp });
      const updated = manager.getInteractionRow(interaction.id);
      return { ok: true, interaction: manager.interactionPayload(updated) };
    } catch (err) {
      throw mapSidecarError(err);
    }
  });

  app.post("/api/browser/tasks/:taskId/credentials/use-saved", async (request, reply) => {
    const { taskId } = request.params as { taskId: string };
    const body = (request.body ?? {}) as { interactionId?: string; credentialId?: string };
    try {
      if (!body.interactionId || !body.credentialId) throw httpError(400, "interactionId and credentialId are required");
      const interaction = pendingLogin(taskId, body.interactionId);
      const row = vault.get(body.credentialId);
      if (!row) throw httpError(404, "Saved credential not found");
      if (row.origin !== interaction.origin) throw httpError(403, "Credential origin does not match", "ORIGIN_MISMATCH");
      const secret = vault.reveal(row);
      const win = manager.getWindowPayload(interaction.window_id);
      await manager.deps.rpc.call("fill_credentials", {
        windowId: interaction.window_id,
        actor: "agent",
        epoch: win?.controlEpoch ?? 1,
        expectedOrigin: row.origin,
        username: secret.username,
        password: secret.password,
        submit: true,
      });
      secret.password = "";
      manager.resolveInteraction(interaction.id, "Used saved login");
      manager.updateTask(taskId, { status: "running", stepLabel: "Saved credentials submitted" });
      const tp = manager.getTaskPayload(taskId);
      if (tp) manager.sseSend("browser_task_updated", { task: tp });
      return { ok: true, interaction: manager.interactionPayload(manager.getInteractionRow(interaction.id)) };
    } catch (err) {
      throw mapSidecarError(err);
    }
  });

  app.post("/api/browser/tasks/:taskId/otp", async (request, reply) => {
    // One-time code — NEVER persisted in DB/chat/LLM logs.
    const { taskId } = request.params as { taskId: string };
    const body = (request.body ?? {}) as { interactionId?: string; code?: string };
    try {
      if (!body.interactionId || typeof body.code !== "string" || !body.code.trim()) {
        throw httpError(400, "interactionId and code are required");
      }
      const interaction = manager.getInteractionRow(body.interactionId);
      if (interaction.task_id !== taskId || interaction.status !== "pending" || interaction.kind !== "otp") {
        throw httpError(409, "Interaction is not a pending OTP request");
      }
      const origin = interaction.origin;
      if (!origin) throw httpError(400, "Interaction has no bound origin");
      const code = body.code.replace(/[^0-9A-Za-z]/g, "").slice(0, 12);
      const win = manager.getWindowPayload(interaction.window_id);
      await manager.deps.rpc.call("fill_otp", {
        windowId: interaction.window_id,
        actor: "agent",
        epoch: win?.controlEpoch ?? 1,
        expectedOrigin: origin,
        code,
        submit: true,
      });
      manager.resolveInteraction(interaction.id, "Verification code submitted");
      manager.updateTask(taskId, { status: "running", stepLabel: "Code submitted" });
      const tp = manager.getTaskPayload(taskId);
      if (tp) manager.sseSend("browser_task_updated", { task: tp });
      return { ok: true, interaction: manager.interactionPayload(manager.getInteractionRow(interaction.id)) };
    } catch (err) {
      throw mapSidecarError(err);
    }
  });

  app.post("/api/browser/tasks/:taskId/answer", async (request, reply) => {
    const { taskId } = request.params as { taskId: string };
    const body = (request.body ?? {}) as { interactionId?: string; answer?: string };
    try {
      if (!body.interactionId || typeof body.answer !== "string") {
        throw httpError(400, "interactionId and answer are required");
      }
      const interaction = manager.getInteractionRow(body.interactionId);
      if (interaction.task_id !== taskId || interaction.status !== "pending") {
        throw httpError(409, "Interaction is not pending");
      }
      if (interaction.kind !== "question") {
        throw httpError(400, "Only question interactions accept free-text answers");
      }
      manager.resolveInteraction(interaction.id, `Answer: ${body.answer.slice(0, 150)}`);
      manager.updateTask(taskId, { status: "running", stepLabel: "Answer received" });
      const tp = manager.getTaskPayload(taskId);
      if (tp) manager.sseSend("browser_task_updated", { task: tp });
      return { ok: true, interaction: manager.interactionPayload(manager.getInteractionRow(interaction.id)) };
    } catch (err) {
      throw mapSidecarError(err);
    }
  });

  // -------------------------------------------------------------------------
  // Part I — Secure Store, downloads, permissions
  // -------------------------------------------------------------------------

  app.get("/api/browser/credentials", async () => ({
    credentials: vault.list().map((row) => ({
      id: row.id,
      origin: row.origin,
      hostname: row.hostname,
      label: row.label,
      usernameMasked: row.username_masked,
      agentPolicy: row.agent_policy === "auto" ? "auto" : "ask",
      keyVersion: row.key_version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
    vaultAvailable: vault.available,
  }));

  app.post("/api/browser/credentials", async (request, reply) => {
    const body = (request.body ?? {}) as {
      origin?: string;
      label?: string;
      username?: string;
      password?: string;
      agentPolicy?: string;
    };
    if (!body.origin || typeof body.username !== "string" || typeof body.password !== "string") {
      return reply.code(400).send({ error: "origin, username and password are required" });
    }
    if (!vault.available) {
      return reply.code(503).send({ error: "Secure Store vault key not configured", code: "VAULT_UNAVAILABLE" });
    }
    try {
      const origin = new URL(body.origin).origin;
      const saved = vault.save({
        origin,
        label: body.label?.slice(0, 120) || hostnameOfOrigin(origin),
        username: body.username,
        password: body.password,
        agentPolicy: body.agentPolicy === "auto" ? "auto" : "ask",
      });
      const row = vault.get(saved.id)!;
      return reply.code(201).send({
        credential: {
          id: row.id,
          origin: row.origin,
          hostname: row.hostname,
          label: row.label,
          usernameMasked: row.username_masked,
          agentPolicy: row.agent_policy === "auto" ? "auto" : "ask",
          keyVersion: row.key_version,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        },
      });
    } catch {
      return reply.code(400).send({ error: "origin must be a valid http(s) origin" });
    }
  });

  app.patch("/api/browser/credentials/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { label?: string; agentPolicy?: string };
    const row = vault.update(id, { label: body.label, agentPolicy: body.agentPolicy === "auto" ? "auto" : body.agentPolicy === "ask" ? "ask" : undefined });
    if (!row) return reply.code(404).send({ error: "Credential not found" });
    return {
      credential: {
        id: row.id,
        origin: row.origin,
        hostname: row.hostname,
        label: row.label,
        usernameMasked: row.username_masked,
        agentPolicy: row.agent_policy === "auto" ? "auto" : "ask",
        keyVersion: row.key_version,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
    };
  });

  app.delete("/api/browser/credentials/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!vault.delete(id)) return reply.code(404).send({ error: "Credential not found" });
    return { ok: true };
  });

  app.get("/api/browser/downloads", async () => ({ downloads: manager.listDownloads() }));

  app.get("/api/browser/downloads/:id/file", async (request, reply) => {
    const { id } = request.params as { id: string };
    const record = manager.getDownload(id);
    if (!record) return reply.code(404).send({ error: "Download not found" });
    try {
      const res = await manager.deps.rpc.call<Record<string, unknown>>("read_download", { downloadId: id }, 60_000);
      const data = Buffer.from(String(res["dataBase64"] ?? ""), "base64");
      const filename = String(record["filename"] ?? "download.bin").replace(/["\\\r\n]/g, "_");
      return reply
        .header("content-type", "application/octet-stream")
        .header("content-disposition", `attachment; filename="${filename}"`)
        .header("x-content-type-options", "nosniff")
        .send(data);
    } catch (err) {
      throw mapSidecarError(err);
    }
  });

  // -------------------------------------------------------------------------
  // Part J — Live View WebSocket (@fastify/websocket registered at root app)
  // -------------------------------------------------------------------------

  // Per-window screencast refcount across WS viewers.
  const streamRefcounts = new Map<string, number>();
  const wsSets = new Map<string, Set<WebSocket>>();
  const forwardFrame = (ev: { event: string; windowId: string; data: Record<string, unknown> }, sockets: Set<WebSocket>) => {
    if (ev.event !== "screencast_frame") return;
    const payload = JSON.stringify({
      type: "frame",
      tabId: String(ev.data["tabId"] ?? ""),
      format: "jpeg",
      data: String(ev.data["dataBase64"] ?? ""),
      width: ev.data["width"] ?? VIEWPORT.width,
      height: ev.data["height"] ?? VIEWPORT.height,
      ts: ev.data["ts"] ?? Date.now(),
    });
    for (const ws of sockets) {
      if (ws.readyState !== ws.OPEN) continue;
      if (ws.bufferedAmount > WS_BUFFER_CAP) continue; // latest-frame-only backpressure
      ws.send(payload);
    }
  };

  app.get(
    "/api/browser/windows/:windowId/stream",
    {
      websocket: true,
    },
    (socket: WebSocket, request: FastifyRequest) => {
      void (async () => {
        const { windowId } = request.params as { windowId: string };
        const sessionId = String(request.sessionId ?? "");

        // CSWSH defense: exact origin match on the upgrade itself.
        if (!originAllowed(config, request)) {
          socket.close(4403, "Forbidden origin");
          return;
        }
        const window = manager.getWindowPayload(windowId);
        if (!window || window.status !== "open") {
          socket.close(4404, "Window not found");
          return;
        }
        const unregisterWs = manager.registerWsSocket(sessionId, socket);
        const sendJson = (obj: Record<string, unknown>) => {
          if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(obj));
        };
        sendJson({ type: "hello", window: window as unknown as Record<string, unknown>, viewport: VIEWPORT });

        // Register the input handler BEFORE any await so early client frames
        // are never swallowed by the ws stream.
        socket.on("message", (raw: Buffer) => {
          let parsed: Record<string, unknown> | null = null;
          try {
            parsed = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
          } catch {
            parsed = null;
          }
          if (parsed?.["type"] === "ping") {
            sendJson({ type: "pong" });
            return;
          }
          void handleWsMessage(manager, windowId, sessionId, raw).catch((err) => {
            const code = (err as BrowserSidecarError).code ?? "EXEC_ERROR";
            sendJson({ type: "error", code, message: (err as Error).message.slice(0, 200) });
          });
        });

        const existing = streamRefcounts.get(windowId) ?? 0;
        streamRefcounts.set(windowId, existing + 1);
        const set = wsSets.get(windowId) ?? new Set<WebSocket>();
        set.add(socket);
        wsSets.set(windowId, set);

        // Session recheck every 60s + immediate close on revocation.
        const recheck = setInterval(() => {
          if (!sessions.resolve(request.cookies[SESSION_COOKIE])) {
            socket.close(4401, "Session revoked");
          }
        }, 60_000);
        recheck.unref();

        const singleSet = new Set<WebSocket>([socket]);
        const offEvents = manager.deps.rpc.onEvent((ev) => {
          if (ev.windowId !== windowId) return;
          forwardFrame(ev, singleSet);
          if (ev.event === "window_updated") {
            const w = manager.getWindowPayload(windowId);
            if (w) sendJson({ type: "window_updated", window: w as unknown as Record<string, unknown> });
          } else if (ev.event === "window_closed") {
            sendJson({ type: "window_closed", windowId });
          }
        });

        let cleanedUp = false;
        const cleanupSocket = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          clearInterval(recheck);
          offEvents();
          unregisterWs();
          const cur = wsSets.get(windowId);
          cur?.delete(socket);
          const remaining = (streamRefcounts.get(windowId) ?? 1) - 1;
          streamRefcounts.set(windowId, Math.max(remaining, 0));
          if (remaining <= 0) {
            streamRefcounts.delete(windowId);
            wsSets.delete(windowId);
            void manager.deps.rpc.call("unsubscribe_stream", { windowId }).catch(() => undefined);
          }
        };
        socket.on("close", cleanupSocket);

        if (existing === 0) {
          await manager.deps.rpc
            .call("subscribe_stream", { windowId, quality: 70, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height, everyNthFrame: 2 })
            .catch(() => undefined);
          if (socket.readyState !== socket.OPEN) {
            cleanupSocket();
          }
        }
      })().catch((err) => {
        log.error("browser-ws-setup-error", { message: (err as Error).message });
        try {
          socket.close(1011, "internal error");
        } catch {
          /* already closed */
        }
      });
    },
  );
  };
}

async function handleWsMessage(
  manager: BrowserManager,
  windowId: string,
  sessionId: string,
  raw: Buffer,
): Promise<void> {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
  } catch {
    return; // ignore malformed frames
  }
  const type = msg["type"];
  if (type === "ping") return; // pong handled by ws lib; explicit no-op
  const window = manager.getWindowPayload(windowId);
  if (!window) throw new BrowserSidecarError("WINDOW_NOT_FOUND", "Window not found");
  if (window.controller !== "user" || window.controllerSessionId !== sessionId) {
    throw new BrowserSidecarError("CONTROLLER_CONFLICT", "Input is only accepted while you control the browser");
  }
  manager.noteUserInput(windowId);
  const epoch = window.controlEpoch;

  if (type === "mouse") {
    const action = msg["action"];
    if (!["move", "down", "up", "wheel"].includes(String(action))) return;
    await manager.deps.rpc.call("dispatch_mouse", {
      windowId,
      actor: "user",
      epoch,
      action,
      x: Number(msg["x"]) || 0,
      y: Number(msg["y"]) || 0,
      button: ["left", "middle", "right"].includes(String(msg["button"])) ? msg["button"] : "left",
      clickCount: Number(msg["clickCount"]) || 1,
      deltaX: Number(msg["deltaX"]) || 0,
      deltaY: Number(msg["deltaY"]) || 0,
      modifiers: Number(msg["modifiers"]) || 0,
    });
    return;
  }
  if (type === "key") {
    const action = String(msg["action"]);
    if (!["down", "up", "char"].includes(action)) return;
    await manager.deps.rpc.call("dispatch_key", {
      windowId,
      actor: "user",
      epoch,
      action,
      key: String(msg["key"] ?? "").slice(0, 60),
      code: typeof msg["code"] === "string" ? msg["code"].slice(0, 60) : undefined,
      text: typeof msg["text"] === "string" ? msg["text"].slice(0, 8) : undefined,
      modifiers: Number(msg["modifiers"]) || 0,
    });
    return;
  }
  if (type === "paste") {
    const text = String(msg["text"] ?? "");
    if (text.length > PASTE_MAX_CHARS) {
      throw new BrowserSidecarError("INVALID_PARAMS", "paste text must be ≤ 8192 chars");
    }
    await manager.deps.rpc.call("dispatch_paste", { windowId, actor: "user", epoch, text });
    return;
  }
}

function hostnameOfOrigin(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return "";
  }
}

export type { BrowserWindowPayload };
