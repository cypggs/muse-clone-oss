// BrowserManager — Control Plane orchestration for Phase 2 Browser Use.
// Owns: window/task/interaction persistence, the SSE event bus, takeover
// semantics, sidecar event routing, sweeps (expiry / idle TTL / takeover
// inactivity), startup reconciliation, cascade cancellation and the Secure
// Store credential flows. All sidecar I/O goes through BrowserRpc (Part K).

import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { nowIso, uuid } from "./db.js";
import type { Redactor } from "./redact.js";
import type { SandboxRpc } from "./sandboxRpc.js";
import type { LlmClient } from "./llm.js";
import type { BrowserRpc } from "./browserRpc.js";
import { BrowserSidecarError } from "./browserRpc.js";
import { Vault } from "./vault.js";
import { unpackGoal } from "./browserDraft.js";
import { closeWrite } from "./browserWrites.js";
import { log } from "./log.js";

// ---------------------------------------------------------------------------
// Domain types (shared/BROWSER_CONTRACTS.md Part G)
// ---------------------------------------------------------------------------

export type BrowserTaskStatus =
  | "queued"
  | "running"
  | "paused_takeover"
  | "paused_login"
  | "paused_otp"
  | "paused_captcha"
  | "paused_question"
  | "completed"
  | "cancelled"
  | "failed";

export type BrowserController = "idle" | "agent" | "user";
export type BrowserInteractionKind = "login" | "otp" | "captcha" | "question";
export type BrowserInteractionStatus = "pending" | "resolved" | "cancelled" | "expired";

export interface BrowserWindowPayload {
  id: string;
  version: number;
  profileName: string;
  status: "open" | "closed";
  controller: BrowserController;
  controlEpoch: number;
  controllerSessionId: string | null;
  takeoverAllowed: boolean;
  currentUrl: string;
  hostname: string;
  title: string;
  tabs: Array<{ id: string; title: string; url: string; active: boolean }>;
  activeTabId: string | null;
  activeTaskId: string | null;
  lastTaskStatus: BrowserTaskStatus | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface BrowserTaskPayload {
  id: string;
  version: number;
  chatId: string;
  messageId: string | null;
  windowId: string;
  source: "chat" | "cron" | "system";
  takeoverAllowed: boolean;
  title: string;
  goal: string;
  status: BrowserTaskStatus;
  stepLabel: string;
  currentUrl: string;
  hostname: string;
  thumbnailVersion: number;
  summary?: string | null;
  error?: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
}

export interface BrowserInteractionPayload {
  id: string;
  version: number;
  taskId: string;
  windowId: string;
  chatId: string;
  messageId: string | null;
  kind: BrowserInteractionKind;
  status: BrowserInteractionStatus;
  title: string;
  prompt: string;
  hostname?: string;
  origin?: string;
  usernameLabel?: string;
  passwordLabel?: string;
  vaultAvailable?: boolean;
  hasSavedCredential?: boolean;
  savedCredentialId?: string;
  savedCredentialLabel?: string;
  options?: string[];
  answerSummary?: string;
  expiresAt: string;
  createdAt: string;
  resolvedAt?: string | null;
}

export interface WindowRow {
  id: string;
  profile_name: string;
  status: string;
  controller: string;
  control_epoch: number;
  controller_session_id: string | null;
  takeover_allowed: number;
  current_url: string;
  hostname: string;
  title: string;
  tabs_json: string;
  active_task_id: string | null;
  last_task_status: string | null;
  version: number;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaskRow {
  id: string;
  chat_id: string;
  message_id: string | null;
  window_id: string;
  source: string;
  takeover_allowed: number;
  title: string;
  goal: string;
  status: string;
  step_label: string;
  current_url: string;
  hostname: string;
  thumbnail_version: number;
  summary: string | null;
  error: string | null;
  version: number;
  steps_count: number;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface InteractionRow {
  id: string;
  task_id: string;
  window_id: string;
  chat_id: string;
  message_id: string | null;
  kind: string;
  status: string;
  title: string;
  prompt: string;
  hostname: string | null;
  origin: string | null;
  username_label: string | null;
  password_label: string | null;
  vault_available: number | null;
  has_saved_credential: number | null;
  saved_credential_id: string | null;
  saved_credential_label: string | null;
  options_json: string | null;
  answer_summary: string | null;
  captcha_attempts: number;
  version: number;
  expires_at: string | null;
  created_at: string;
  resolved_at: string | null;
}

const NON_TERMINAL: BrowserTaskStatus[] = ["queued", "running", "paused_takeover", "paused_login", "paused_otp", "paused_captcha", "paused_question"];
const PAUSED: BrowserTaskStatus[] = ["paused_takeover", "paused_login", "paused_otp", "paused_captcha", "paused_question"];

/** Derive a clean short task title (never the raw 140-char prompt). */
export function deriveTaskTitle(goal: string): string {
  const words = goal.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  return (words.slice(0, 8).join(" ") || "Browser task").slice(0, 80);
}

const INTERACTION_TTL_MS = 2 * 60 * 60 * 1000;
const TAKEOVER_INACTIVITY_MS = 15 * 60 * 1000;
const WINDOW_IDLE_TTL_MS = 30 * 60 * 1000;
const USER_WINDOW_HARD_CAP_MS = 60 * 60 * 1000;
const DOWNLOAD_SYNC_CAP_BYTES = 10 * 1024 * 1024;

function isTerminal(status: string): boolean {
  return status === "completed" || status === "cancelled" || status === "failed";
}

interface SseClient {
  sessionId: string;
  send: (event: string, data: unknown) => void;
}

export interface BrowserManagerDeps {
  db: Db;
  rpc: BrowserRpc;
  sandbox: SandboxRpc;
  llm: LlmClient;
  redact: Redactor;
  config: Config;
  vault: Vault;
}

export class BrowserManager {
  private sseClients = new Set<SseClient>();
  private sweeps: NodeJS.Timeout[] = [];
  private runningLoops = new Map<string, { cancel: () => void }>();
  private lastInputAt = new Map<string, number>();
  private userSince = new Map<string, number>();
  private unsubscribeRpc: (() => void) | null = null;
  private thumbnailsReady = false;

  constructor(readonly deps: BrowserManagerDeps) {}

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  start(): void {
    fs.mkdirSync(this.deps.config.browserThumbnailsDir, { recursive: true });
    this.thumbnailsReady = true;
    this.unsubscribeRpc = this.deps.rpc.onEvent((ev) => void this.onSidecarEvent(ev));
    void this.deps.rpc.connect().catch(() => undefined);

    const every = (ms: number, fn: () => void) => {
      const t = setInterval(fn, ms);
      t.unref();
      this.sweeps.push(t);
    };
    every(20_000, () => this.sweepInteractions());
    every(30_000, () => this.sweepTakeover());
    every(60_000, () => this.sweepWindows());
    every(30_000, () => void this.reconcileSidecar());
    void this.startupReconciliation();
  }

  stop(): void {
    for (const t of this.sweeps) clearInterval(t);
    this.sweeps = [];
    this.unsubscribeRpc?.();
    for (const [, loop] of this.runningLoops) loop.cancel();
    this.runningLoops.clear();
    for (const entry of [...this.wsSockets]) {
      try {
        if (entry.terminate) {
          entry.terminate();
        } else {
          entry.close(1001, "Server shutting down");
        }
      } catch {
        /* ignore */
      }
    }
    this.wsSockets.clear();
  }

  get vault(): Vault {
    return this.deps.vault;
  }

  // -------------------------------------------------------------------------
  // Live View WS session registry (closed on logout / device revocation)
  // -------------------------------------------------------------------------

  private wsSockets = new Set<{
    sessionId: string;
    close: (code?: number, reason?: string) => void;
    terminate?: () => void;
  }>();

  registerWsSocket(
    sessionId: string,
    socket: { close: (code?: number, reason?: string) => void; terminate?: () => void },
  ): () => void {
    const entry = {
      sessionId,
      close: socket.close.bind(socket),
      terminate: socket.terminate ? socket.terminate.bind(socket) : undefined,
    };
    this.wsSockets.add(entry);
    return () => this.wsSockets.delete(entry);
  }

  closeWsForSession(sessionId: string): void {
    for (const entry of this.wsSockets) {
      if (entry.sessionId === sessionId) {
        try {
          entry.close(4401, "Session revoked");
        } catch {
          /* already closed */
        }
        this.wsSockets.delete(entry);
      }
    }
  }

  /** Boot reconciliation: residual non-terminal tasks fail as interrupted. */
  private async startupReconciliation(): Promise<void> {
    const db = this.deps.db;
    const stale = db.all<TaskRow>(
      `SELECT * FROM browser_tasks WHERE status IN ('queued','running','paused_takeover','paused_login','paused_otp','paused_captcha','paused_question')`,
    );
    for (const task of stale) {
      const uncertain = closeWrite(db, task.id);
      db.run("UPDATE browser_windows SET active_task_id=NULL WHERE active_task_id=?", task.id);
      this.updateTask(task.id, {
        status: "failed",
        error: uncertain ? "write_unknown" : "interrupted",
        completedAt: nowIso(),
      });
      const payload = this.getTaskPayload(task.id);
      if (payload) {
        const report = this.appendReportMessage(payload.chatId, payload.id, uncertain ? "服务重启，无法确认提交结果。请核对页面，勿重复提交。" : `Browser task interrupted by server restart.`, "interrupted");
        this.sseSend("browser_task_failed", { task: payload, reportMessage: report });
      }
    }
    // Open windows: verify liveness against the sidecar; adopt or close.
    const windows = db.all<WindowRow>("SELECT * FROM browser_windows WHERE status = 'open'");
    for (const win of windows) {
      try {
        await this.deps.rpc.call("observe", { windowId: win.id }, 5_000);
      } catch (err) {
        if (err instanceof BrowserSidecarError && err.code === "WINDOW_NOT_FOUND") {
          this.closeWindowRow(win.id);
        }
        /* otherwise sidecar is down — leave for a later sweep */
      }
    }
  }

  private async reconcileSidecar(): Promise<void> {
    if (!this.deps.rpc.connected) return;
    // The agent owns the ref snapshot while acting. A periodic observe
    // must not replace it between a model decision and its click.
    for (const win of this.deps.db.all<WindowRow>("SELECT * FROM browser_windows WHERE status = 'open' AND active_task_id IS NULL")) {
      try {
        await this.deps.rpc.call("observe", { windowId: win.id }, 5_000);
      } catch (err) {
        if (err instanceof BrowserSidecarError && err.code === "WINDOW_NOT_FOUND") {
          this.handleSidecarLoss(win.id);
        }
      }
    }
  }

  private handleSidecarLoss(windowId: string): void {
    this.closeWindowRow(windowId);
    const tasks = this.deps.db.all<TaskRow>(
      "SELECT * FROM browser_tasks WHERE window_id = ? AND status IN ('queued','running','paused_takeover','paused_login','paused_otp','paused_captcha','paused_question')",
      windowId,
    );
    for (const task of tasks) {
      const uncertain = closeWrite(this.deps.db, task.id);
      this.updateTask(task.id, { status: "failed", error: uncertain ? "write_unknown" : "browser_crashed", completedAt: nowIso() });
      const payload = this.getTaskPayload(task.id);
      if (payload) {
        const report = this.appendReportMessage(payload.chatId, task.id, uncertain ? "浏览器断开，提交结果未知。请核对页面，勿重复提交。" : "Browser task failed: the browser crashed or was lost.", "browser_crashed");
        this.sseSend("browser_task_failed", { task: payload, reportMessage: report });
      }
    }
    this.sseSend("browser_window_closed", { windowId });
  }

  private async onSidecarEvent(ev: { event: string; windowId: string; data: Record<string, unknown> }): Promise<void> {
    if (ev.event === "window_updated") {
      const w = ev.data["window"] as Record<string, unknown> | undefined;
      if (!w) return;
      const db = this.deps.db;
      const row = db.get<WindowRow>("SELECT * FROM browser_windows WHERE id = ?", ev.windowId);
      if (!row || row.status !== "open") return;
      db.run(
        `UPDATE browser_windows SET controller = ?, control_epoch = ?, controller_session_id = ?,
           current_url = ?, hostname = ?, title = ?, tabs_json = ?, version = version + 1, updated_at = ?
         WHERE id = ?`,
        String(w["controller"] ?? row.controller),
        Number(w["controlEpoch"] ?? row.control_epoch),
        (w["controllerSessionId"] as string | null) ?? null,
        String(w["currentUrl"] ?? row.current_url).slice(0, 2048),
        String(w["hostname"] ?? row.hostname).slice(0, 300),
        String(w["title"] ?? row.title).slice(0, 300),
        JSON.stringify(w["tabs"] ?? JSON.parse(row.tabs_json)),
        nowIso(),
        ev.windowId,
      );
      const payload = this.getWindowPayload(ev.windowId);
      if (payload) this.sseSend("browser_window_updated", { window: payload });
    } else if (ev.event === "window_closed") {
      this.closeWindowRow(ev.windowId);
      this.sseSend("browser_window_closed", { windowId: ev.windowId });
    } else if (ev.event === "download_completed") {
      this.handleDownloadCompleted(ev.data);
    }
    // screencast_frame events are consumed by the WS proxy directly.
  }

  // -------------------------------------------------------------------------
  // SSE bus (Part H)
  // -------------------------------------------------------------------------

  subscribe(sessionId: string, send: (event: string, data: unknown) => void): () => void {
    const client: SseClient = { sessionId, send };
    this.sseClients.add(client);
    return () => this.sseClients.delete(client);
  }

  sseSend(event: string, data: unknown): void {
    for (const client of this.sseClients) {
      try {
        client.send(event, data);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  async sidecarStatus(): Promise<{ sidecarReady: boolean; chromiumRunning: boolean; vaultAvailable: boolean }> {
    const status = await this.deps.rpc.call<Record<string, unknown>>("status", {}, 2_000).catch(() => null);
    return {
      sidecarReady: status?.["ready"] === true,
      chromiumRunning: status?.["chromiumRunning"] === true,
      vaultAvailable: this.deps.vault.available,
    };
  }

  // -------------------------------------------------------------------------
  // Windows
  // -------------------------------------------------------------------------

  private closeWindowRow(id: string): void {
    this.deps.db.run("UPDATE browser_windows SET status = 'closed', version = version + 1, updated_at = ? WHERE id = ?", nowIso(), id);
  }

  windowPayload(row: WindowRow): BrowserWindowPayload {
    let tabs: BrowserWindowPayload["tabs"] = [];
    try {
      const parsed = JSON.parse(row.tabs_json) as Array<Record<string, unknown>>;
      tabs = parsed.map((t) => ({
        id: String(t["id"] ?? ""),
        title: String(t["title"] ?? ""),
        url: String(t["url"] ?? ""),
        active: t["active"] === true,
      }));
    } catch {
      /* keep empty */
    }
    return {
      id: row.id,
      version: row.version,
      profileName: row.profile_name,
      status: row.status === "open" ? "open" : "closed",
      controller: row.controller as BrowserController,
      controlEpoch: row.control_epoch,
      controllerSessionId: row.controller_session_id,
      takeoverAllowed: row.takeover_allowed === 1,
      currentUrl: row.current_url,
      hostname: row.hostname,
      title: row.title,
      tabs,
      activeTabId: tabs.find((t) => t.active)?.id ?? tabs[0]?.id ?? null,
      activeTaskId: row.active_task_id,
      lastTaskStatus: (row.last_task_status as BrowserTaskStatus | null) ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at ?? row.created_at,
    };
  }

  getWindowPayload(id: string): BrowserWindowPayload | null {
    const row = this.deps.db.get<WindowRow>("SELECT * FROM browser_windows WHERE id = ?", id);
    return row ? this.windowPayload(row) : null;
  }

  listWindows(): BrowserWindowPayload[] {
    return this.deps.db
      .all<WindowRow>("SELECT * FROM browser_windows WHERE status = 'open' ORDER BY created_at ASC")
      .map((row) => this.windowPayload(row));
  }

  async createWindow(params: {
    profileName?: string;
    startUrl?: string;
    takeoverAllowed: boolean;
  }): Promise<BrowserWindowPayload> {
    const id = uuid();
    const now = nowIso();
    const expiresAt = new Date(Date.now() + WINDOW_IDLE_TTL_MS).toISOString();
    const res = await this.deps.rpc.call<{ window: Record<string, unknown> }>("open_window", {
      windowId: id,
      profileName: params.profileName ?? "default",
      startUrl: params.startUrl,
    });
    void res;
    this.deps.db.run(
      `INSERT INTO browser_windows (id, profile_name, status, controller, control_epoch, takeover_allowed,
         current_url, hostname, title, tabs_json, version, expires_at, created_at, updated_at)
       VALUES (?, ?, 'open', 'idle', 1, ?, '', '', '', '[]', 1, ?, ?, ?)`,
      id,
      params.profileName ?? "default",
      params.takeoverAllowed ? 1 : 0,
      expiresAt,
      now,
      now,
    );
    await this.refreshWindowFromSidecar(id);
    const payload = this.getWindowPayload(id)!;
    this.sseSend("browser_window_updated", { window: payload });
    return payload;
  }

  private async refreshWindowFromSidecar(id: string): Promise<void> {
    try {
      const obs = await this.deps.rpc.call<Record<string, unknown>>("observe", { windowId: id }, 8_000);
      const db = this.deps.db;
      const row = db.get<WindowRow>("SELECT * FROM browser_windows WHERE id = ?", id);
      if (!row) return;
      db.run(
        `UPDATE browser_windows SET current_url = ?, hostname = ?, title = ?, tabs_json = ?, updated_at = ? WHERE id = ?`,
        String(obs["url"] ?? "").slice(0, 2048),
        hostnameOf(String(obs["url"] ?? "")),
        String(obs["title"] ?? "").slice(0, 300),
        JSON.stringify(obs["tabs"] ?? []),
        nowIso(),
        id,
      );
    } catch {
      /* keep DB state */
    }
  }

  async closeWindow(id: string): Promise<void> {
    try {
      await this.deps.rpc.call("close_window", { windowId: id }, 10_000);
    } catch (err) {
      if (!(err instanceof BrowserSidecarError)) throw err;
    }
    // Cancel any non-terminal tasks anchored to this window.
    const tasks = this.deps.db.all<TaskRow>(
      "SELECT * FROM browser_tasks WHERE window_id = ? AND status IN ('queued','running','paused_takeover','paused_login','paused_otp','paused_captcha','paused_question')",
      id,
    );
    for (const task of tasks) {
      await this.cancelTask(task.id, { closeWindow: false, reason: "window_closed" });
    }
    this.closeWindowRow(id);
    this.sseSend("browser_window_closed", { windowId: id });
  }

  private getWindowRow(id: string): WindowRow {
    const row = this.deps.db.get<WindowRow>("SELECT * FROM browser_windows WHERE id = ?", id);
    if (!row) throw new Error("WINDOW_NOT_FOUND");
    return row;
  }

  async takeover(windowId: string, sessionId: string): Promise<{ window: BrowserWindowPayload; task?: BrowserTaskPayload }> {
    const row = this.getWindowRow(windowId);
    if (row.status !== "open") throw httpError(404, "Window not found");
    if (row.takeover_allowed !== 1) throw httpError(403, "Takeover is not allowed for this window");
    if (row.controller === "user" && row.controller_session_id && row.controller_session_id !== sessionId) {
      throw httpError(409, "Window is already taken over by another session");
    }
    const res = await this.deps.rpc.call<{ controller: string; controlEpoch: number }>("set_controller", {
      windowId,
      controller: "user",
      sessionId,
    });
    this.deps.db.run(
      "UPDATE browser_windows SET controller = 'user', control_epoch = ?, controller_session_id = ?, version = version + 1, updated_at = ? WHERE id = ?",
      res.controlEpoch,
      sessionId,
      nowIso(),
      windowId,
    );
    this.userSince.set(windowId, Date.now());
    this.lastInputAt.set(windowId, Date.now());

    let taskPayload: BrowserTaskPayload | undefined;
    const task = this.deps.db.get<TaskRow>(
      "SELECT * FROM browser_tasks WHERE window_id = ? AND status = 'running' ORDER BY updated_at DESC LIMIT 1",
      windowId,
    );
    if (task) {
      this.updateTask(task.id, { status: "paused_takeover", stepLabel: "Paused — user takeover" });
      taskPayload = this.getTaskPayload(task.id) ?? undefined;
      if (taskPayload) this.sseSend("browser_task_updated", { task: taskPayload });
    }
    const window = this.getWindowPayload(windowId)!;
    this.sseSend("browser_window_updated", { window });
    return { window, task: taskPayload };
  }

  async release(windowId: string, sessionId: string, opts?: { force?: boolean }): Promise<{ window: BrowserWindowPayload; task?: BrowserTaskPayload }> {
    const row = this.getWindowRow(windowId);
    if (row.status !== "open") throw httpError(404, "Window not found");
    if (row.controller !== "user") return { window: this.windowPayload(row) };
    if (!opts?.force && row.controller_session_id !== sessionId) {
      throw httpError(409, "Only the controlling session can release this window");
    }
    const activeTask = this.deps.db.get<TaskRow>(
      "SELECT * FROM browser_tasks WHERE window_id = ? AND status IN ('running','paused_takeover','paused_login','paused_otp','paused_captcha','paused_question','queued') ORDER BY updated_at DESC LIMIT 1",
      windowId,
    );
    const next: BrowserController = activeTask && activeTask.status !== "cancelled" ? "agent" : "idle";
    const res = await this.deps.rpc.call<{ controller: string; controlEpoch: number }>("set_controller", {
      windowId,
      controller: next,
      sessionId: null,
    });
    this.deps.db.run(
      "UPDATE browser_windows SET controller = ?, control_epoch = ?, controller_session_id = NULL, version = version + 1, updated_at = ? WHERE id = ?",
      next,
      res.controlEpoch,
      nowIso(),
      windowId,
    );
    this.userSince.delete(windowId);
    this.lastInputAt.delete(windowId);

    let taskPayload: BrowserTaskPayload | undefined;
    if (activeTask && PAUSED.includes(activeTask.status as BrowserTaskStatus)) {
      if (activeTask.status === "paused_login") {
        const pending = this.getPendingInteraction(activeTask.id);
        if (pending?.kind === "login") this.resolveInteraction(pending.id, "Browser control returned. Checking the page.");
      }
      // Captcha re-check accounting happens on resume inside the agent loop.
      this.updateTask(activeTask.id, { status: "running", stepLabel: "Resuming after user release" });
      taskPayload = this.getTaskPayload(activeTask.id) ?? undefined;
      if (taskPayload) this.sseSend("browser_task_updated", { task: taskPayload });
      this.kickQueue(windowId);
    }
    const window = this.getWindowPayload(windowId)!;
    this.sseSend("browser_window_updated", { window });
    return { window, task: taskPayload };
  }

  async userNavigate(windowId: string, sessionId: string, action: "goto" | "back" | "forward" | "reload", url?: string): Promise<BrowserWindowPayload> {
    const row = this.getWindowRow(windowId);
    this.assertUserController(row, sessionId);
    try {
      await this.deps.rpc.call("navigate", { windowId, actor: "user", epoch: row.control_epoch, action, url }, 35_000);
    } catch (err) {
      throw mapSidecarError(err);
    }
    await this.refreshWindowFromSidecar(windowId);
    this.touchWindow(windowId);
    const payload = this.getWindowPayload(windowId)!;
    this.sseSend("browser_window_updated", { window: payload });
    return payload;
  }

  async userTabs(windowId: string, sessionId: string, action: "new" | "switch" | "close", tabId?: string, url?: string): Promise<BrowserWindowPayload> {
    const row = this.getWindowRow(windowId);
    this.assertUserController(row, sessionId);
    try {
      await this.deps.rpc.call("tabs", { windowId, actor: "user", epoch: row.control_epoch, action, tabId, url }, 35_000);
    } catch (err) {
      throw mapSidecarError(err);
    }
    await this.refreshWindowFromSidecar(windowId);
    this.touchWindow(windowId);
    const payload = this.getWindowPayload(windowId)!;
    this.sseSend("browser_window_updated", { window: payload });
    return payload;
  }

  private assertUserController(row: WindowRow, sessionId: string): void {
    if (row.status !== "open") throw httpError(404, "Window not found");
    if (row.controller !== "user" || row.controller_session_id !== sessionId) {
      throw httpError(409, "Window is not under your control", "CONTROLLER_CONFLICT");
    }
  }

  noteUserInput(windowId: string): void {
    this.lastInputAt.set(windowId, Date.now());
  }

  private touchWindow(windowId: string): void {
    this.deps.db.run(
      "UPDATE browser_windows SET expires_at = ?, updated_at = ? WHERE id = ?",
      new Date(Date.now() + WINDOW_IDLE_TTL_MS).toISOString(),
      nowIso(),
      windowId,
    );
  }

  // -------------------------------------------------------------------------
  // Tasks
  // -------------------------------------------------------------------------

  taskPayload(row: TaskRow): BrowserTaskPayload {
    return {
      id: row.id,
      version: row.version,
      chatId: row.chat_id,
      messageId: row.message_id,
      windowId: row.window_id,
      source: row.source as BrowserTaskPayload["source"],
      takeoverAllowed: row.takeover_allowed === 1,
      title: row.title,
      goal: row.goal,
      status: row.status as BrowserTaskPayload["status"],
      stepLabel: row.step_label,
      currentUrl: row.current_url,
      hostname: row.hostname,
      thumbnailVersion: row.thumbnail_version,
      summary: row.summary,
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
    };
  }

  getTaskPayload(id: string): BrowserTaskPayload | null {
    const row = this.deps.db.get<TaskRow>("SELECT * FROM browser_tasks WHERE id = ?", id);
    return row ? this.taskPayload(row) : null;
  }

  getTaskRow(id: string): TaskRow {
    const row = this.deps.db.get<TaskRow>("SELECT * FROM browser_tasks WHERE id = ?", id);
    if (!row) throw httpError(404, "Task not found");
    return row;
  }

  listTasks(chatId?: string, limit = 50): BrowserTaskPayload[] {
    const rows = chatId
      ? this.deps.db.all<TaskRow>("SELECT * FROM browser_tasks WHERE chat_id = ? ORDER BY created_at DESC LIMIT ?", chatId, limit)
      : this.deps.db.all<TaskRow>("SELECT * FROM browser_tasks ORDER BY created_at DESC LIMIT ?", limit);
    return rows.map((r) => this.taskPayload(r));
  }

  updateTask(id: string, patch: Partial<{
    status: BrowserTaskStatus;
    stepLabel: string;
    currentUrl: string;
    hostname: string;
    thumbnailVersion: number;
    summary: string | null;
    error: string | null;
    completedAt: string;
    startedAt: string;
  }>): void {
    const sets: string[] = ["version = version + 1", "updated_at = ?"];
    const params: unknown[] = [nowIso()];
    const put = (col: string, val: unknown) => {
      sets.push(`${col} = ?`);
      params.push(val);
    };
    if (patch.status !== undefined) put("status", patch.status);
    if (patch.stepLabel !== undefined) put("step_label", patch.stepLabel.slice(0, 200));
    if (patch.currentUrl !== undefined) put("current_url", patch.currentUrl.slice(0, 2048));
    if (patch.hostname !== undefined) put("hostname", patch.hostname.slice(0, 300));
    if (patch.thumbnailVersion !== undefined) put("thumbnail_version", patch.thumbnailVersion);
    if (patch.summary !== undefined) put("summary", patch.summary);
    if (patch.error !== undefined) put("error", patch.error);
    if (patch.completedAt !== undefined) put("completed_at", patch.completedAt);
    if (patch.startedAt !== undefined) put("started_at", patch.startedAt);
    params.push(id);
    this.deps.db.run(`UPDATE browser_tasks SET ${sets.join(", ")} WHERE id = ?`, ...params);
    this.deps.db.signal("browser_tasks", { id, status: patch.status });
    if (patch.status !== undefined) {
      this.deps.db.run("UPDATE browser_windows SET last_task_status = ?, updated_at = ? WHERE id = ?", patch.status, nowIso(), this.getTaskRow(id).window_id);
    }
    // Right Agent Panel linkage: keep the live activities row in sync on
    // every step/pause/completion/cancellation/failure.
    this.syncTaskActivity(id);
  }

  /**
   * Upsert the live `activities` row for a browser task (id = taskId,
   * kind = 'browser_task', browser_task_id = taskId) and broadcast
   * activity_update. Status: 'running' while active/paused, 'completed' on
   * completion, 'error' on failed/cancelled.
   */
  private syncTaskActivity(taskId: string): void {
    try {
      const row = this.deps.db.get<TaskRow>("SELECT * FROM browser_tasks WHERE id = ?", taskId);
      if (!row) return;
      const status = isTerminal(row.status)
        ? row.status === "completed"
          ? "completed"
          : "error"
        : "running";
      const summary = this.deps.redact(
        row.status === "queued"
          ? "Starting browser task"
          : row.error ?? (row.step_label || "Browser task"),
      ).slice(0, 500);
      this.deps.db.run(
        `INSERT INTO activities (id, chat_id, title, summary, status, source, created_at, kind, browser_task_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'browser_task', ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, summary = excluded.summary, status = excluded.status`,
        taskId,
        row.chat_id,
        row.title.slice(0, 200),
        summary,
        status,
        row.source,
        row.created_at,
        taskId,
      );
      this.deps.db.signal("activities", { id: taskId, status });
      const activity = this.deps.db.get<{ id: string; chat_id: string | null; title: string; summary: string; status: string; source: string; kind: string; browser_task_id: string | null; created_at: string }>(
        "SELECT id, chat_id, title, summary, status, source, kind, browser_task_id, created_at FROM activities WHERE id = ?",
        taskId,
      );
      if (activity) {
        this.sseSend("activity_update", {
          activity: {
            id: activity.id,
            chatId: activity.chat_id,
            title: activity.title,
            summary: activity.summary,
            status: activity.status,
            source: activity.source,
            kind: activity.kind,
            browserTaskId: activity.browser_task_id,
            createdAt: activity.created_at,
          },
        });
      }
    } catch {
      /* activities are best-effort */
    }
  }

  /** Best-effort screenshot -> chat card thumbnail for a task. */
  private async captureThumbnail(taskId: string): Promise<void> {
    try {
      const row = this.getTaskRow(taskId);
      const shot = await this.deps.rpc.call<Record<string, unknown>>("screenshot", { windowId: row.window_id, quality: 60 }, 15_000);
      this.saveThumbnail(taskId, String(shot["dataBase64"] ?? ""));
    } catch {
      /* thumbnails are best-effort */
    }
  }

  addStep(taskId: string, stepIndex: number, action: string, label: string, url?: string): void {
    this.deps.db.run(
      "INSERT INTO browser_task_steps (id, task_id, step_index, action, label, url, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'running', ?)",
      uuid(),
      taskId,
      stepIndex,
      action.slice(0, 40),
      this.deps.redact(label).slice(0, 200),
      url ? url.slice(0, 2048) : null,
      nowIso(),
    );
    this.deps.db.run("UPDATE browser_tasks SET steps_count = steps_count + 1, version = version + 1, updated_at = ? WHERE id = ?", nowIso(), taskId);
  }

  completeStep(taskId: string, stepIndex: number, status: "completed" | "error"): void {
    this.deps.db.run(
      "UPDATE browser_task_steps SET status = ? WHERE task_id = ? AND step_index = ?",
      status,
      taskId,
      stepIndex,
    );
  }

  listSteps(taskId: string): Array<Record<string, unknown>> {
    return this.deps.db
      .all("SELECT * FROM browser_task_steps WHERE task_id = ? ORDER BY step_index ASC", taskId)
      .map((s) => ({
        id: (s as { id: string }).id,
        taskId,
        stepIndex: (s as { step_index: number }).step_index,
        action: (s as { action: string }).action,
        label: (s as { label: string }).label,
        url: (s as { url: string | null }).url ?? undefined,
        status: (s as { status: string }).status,
        createdAt: (s as { created_at: string }).created_at,
      }));
  }

  async startTask(params: {
    chatId: string;
    messageId: string | null;
    goal: string;
    startUrl?: string;
    title?: string;
    source: "chat" | "cron" | "system";
  }): Promise<BrowserTaskPayload> {
    const db = this.deps.db;
    const id = uuid();
    const now = nowIso();
    const takeoverAllowed = params.source === "chat";
    if (params.startUrl && !/^https?:\/\//i.test(params.startUrl)) throw new Error("An HTTP(S) starting URL is required");
    if (params.goal.length > 4000) throw new Error("Browser goal too long");
    const { instructions, formText } = unpackGoal(params.goal);
    if (formText && !params.startUrl) throw new Error("Include the explicit target URL when supplying a draft");
    const taskTitle = (params.title ?? "").trim().slice(0, 140) || deriveTaskTitle(instructions);

    // Reuse a free open window for this chat when possible (STRICTLY matching
    // takeoverAllowed so cron/system tasks never inherit a takeover-capable
    // chat window!). Navigate under the task's controller epoch, including
    // on reuse, before the model can inspect or act on the previous site.
    let windowRow = db.get<WindowRow>(
      `SELECT w.* FROM browser_windows w
       WHERE w.status = 'open' AND w.takeover_allowed = ? AND w.controller != 'user'
         AND w.active_task_id IS NULL
         AND EXISTS (SELECT 1 FROM browser_tasks t WHERE t.window_id = w.id AND t.chat_id = ?)
       ORDER BY w.updated_at DESC LIMIT 1`,
      takeoverAllowed ? 1 : 0,
      params.chatId,
    );
    if (!windowRow) {
      const window = await this.createWindow({ takeoverAllowed });
      windowRow = this.getWindowRow(window.id);
    }

    db.run(
      `INSERT INTO browser_tasks (id, chat_id, message_id, window_id, source, takeover_allowed, title, goal, status, step_label, current_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'Queued', ?, ?, ?)`,
      id,
      params.chatId,
      params.messageId,
      windowRow.id,
      params.source,
      takeoverAllowed ? 1 : 0,
      taskTitle,
      params.goal,
      params.startUrl ?? "",
      now,
      now,
    );
    db.run("UPDATE browser_windows SET active_task_id = ?, updated_at = ? WHERE id = ?", id, nowIso(), windowRow.id);
    // Live Right-Agent-Panel activity row for this browser task.
    this.syncTaskActivity(id);
    const payload = this.getTaskPayload(id)!;
    this.sseSend("browser_task_created", { task: payload });
    void this.kickQueue(windowRow.id);
    return payload;
  }

  /** Serialize task execution per window: queued -> running. */
  async kickQueue(windowId: string): Promise<void> {
    const db = this.deps.db;
    const win = db.get<WindowRow>("SELECT * FROM browser_windows WHERE id = ?", windowId);
    if (!win || win.status !== "open") return;
    const active = db.get<TaskRow>(
      "SELECT * FROM browser_tasks WHERE window_id = ? AND status = 'running' LIMIT 1",
      windowId,
    );
    if (active) return; // one active task per window
    const queued = db.get<TaskRow>(
      "SELECT * FROM browser_tasks WHERE window_id = ? AND status = 'queued' ORDER BY created_at ASC LIMIT 1",
      windowId,
    );
    if (!queued) return;
    if (win.controller === "user") return; // wait for release

    try {
      const res = await this.deps.rpc.call<{ controller: string; controlEpoch: number }>("set_controller", {
        windowId,
        controller: "agent",
        sessionId: null,
      });
      db.run(
        "UPDATE browser_windows SET controller = 'agent', control_epoch = ?, controller_session_id = NULL, version = version + 1, updated_at = ? WHERE id = ?",
        res.controlEpoch,
        nowIso(),
        windowId,
      );
    } catch (err) {
      log.error("kick-queue-set-controller-failed", { message: (err as Error).message });
      this.finishTask(queued.id, { status: "failed", error: "browser_unavailable" });
      db.run("UPDATE browser_windows SET active_task_id=NULL WHERE active_task_id=?", queued.id);
      return;
    }
    this.updateTask(queued.id, { status: "running", startedAt: nowIso(), stepLabel: "Starting" });
    const payload = this.getTaskPayload(queued.id)!;
    this.sseSend("browser_task_updated", { task: payload });
    this.runTaskLoop(queued.id, windowId);
    // Initial thumbnail shortly after start / first navigation so the chat
    // card renders a real preview frame early.
    const thumbTimer = setTimeout(() => void this.captureThumbnail(queued.id), 2_500);
    thumbTimer.unref?.();
  }

  private runTaskLoop(taskId: string, windowId: string): void {
    if (this.runningLoops.has(taskId)) return;
    const controller = new AbortController();
    this.runningLoops.set(taskId, { cancel: () => controller.abort() });
    void this.runLoop(taskId, windowId, controller.signal)
      .catch((err) => {
        log.error("browser-task-loop-error", { taskId, message: (err as Error).message });
        const row = this.getTaskPayload(taskId);
        if (row && !isTerminal(row.status)) {
          this.updateTask(taskId, { status: "failed", error: "internal_error", completedAt: nowIso() });
          const report = this.appendReportMessage(row.chatId, taskId, `Browser task failed: internal error.`, "internal_error");
          this.sseSend("browser_task_failed", { task: this.getTaskPayload(taskId), reportMessage: report });
        }
      })
      .finally(() => {
        closeWrite(this.deps.db, taskId);
        this.runningLoops.delete(taskId);
        this.deps.db.run("UPDATE browser_windows SET active_task_id = NULL WHERE id = ? AND active_task_id = ?", windowId, taskId);
        void (async () => {
          await this.kickQueue(windowId);
          const remaining = this.deps.db.get<{ n: number }>(
            `SELECT COUNT(*) AS n FROM browser_tasks WHERE window_id = ? AND status IN ('queued','running','paused_takeover','paused_login','paused_otp','paused_captcha','paused_question')`,
            windowId,
          );
          const win = this.deps.db.get<WindowRow>("SELECT * FROM browser_windows WHERE id = ?", windowId);
          if (win && win.status === "open" && win.controller === "agent" && (remaining?.n ?? 0) === 0) {
            try {
              const res = await this.deps.rpc.call<{ controlEpoch: number }>("set_controller", {
                windowId,
                controller: "idle",
                sessionId: null,
              });
              this.deps.db.run(
                "UPDATE browser_windows SET controller = 'idle', control_epoch = ?, controller_session_id = NULL, version = version + 1, updated_at = ? WHERE id = ?",
                res.controlEpoch,
                nowIso(),
                windowId,
              );
              const payload = this.getWindowPayload(windowId);
              if (payload) this.sseSend("browser_window_updated", { window: payload });
            } catch {
              /* sidecar hiccup — reconcile sweep will recover */
            }
          }
        })();
      });
  }

  private async runLoop(taskId: string, windowId: string, signal: AbortSignal): Promise<void> {
    const { runBrowserSubagent } = await import("./browserAgent.js");
    await runBrowserSubagent(this, taskId, windowId, signal);
  }

  /** Called by the subagent when it reaches a terminal state. */
  finishTask(taskId: string, outcome: { status: "completed" | "failed" | "cancelled"; summary?: string; error?: string }): void {
    const row = this.getTaskRow(taskId);
    if (isTerminal(row.status)) return;
    if (closeWrite(this.deps.db, taskId) && outcome.status !== "cancelled") {
      outcome = { status: "failed", error: "write_unknown" };
    }
    const status = outcome.status;
    // Final thumbnail for the chat card (best-effort, window still open).
    void this.captureThumbnail(taskId);
    this.updateTask(taskId, {
      status,
      summary: outcome.summary ?? null,
      error: outcome.error ?? null,
      completedAt: nowIso(),
      stepLabel: status === "completed" ? "Completed" : status === "cancelled" ? "Cancelled" : "Failed",
    });
    const payload = this.getTaskPayload(taskId)!;
    // Completion report: post the subagent summary directly (NO robotic
    // "Browser task completed.\n\n" prefix) — fallback only when empty.
    const failureMessages: Record<string, string> = {
      browser_unavailable: "浏览器服务暂不可用，本次任务未启动。",
      write_unknown: "已尝试提交，无法确认是否保存。已停止自动操作，请核对页面，避免重复提交。",
      duplicate_draft: "同一站点已有相同草稿的提交记录或任务。已阻止重复写入，请先核对。",
      origin_changed: "目标站点发生变化，已停止填写。请检查浏览器中的网址。",
      model_timeout: "等待模型响应超时，已释放任务。请先核对页面状态。",
      draft_conflict: "无法安全确认草稿内容，已停止。请接管浏览器核对输入框，避免覆盖已有内容。",
      no_progress: "页面多次没有变化，已停止。请接管浏览器检查当前页面。",
      repeated_action: "已停止重复操作。请先核对页面上的保存结果，避免重复提交。",
      unverified_result: "无法确认任务已完成。请先核对页面结果，再决定是否重试。",
      step_limit: "已达到操作步数上限。请先核对页面结果，避免重复提交。",
      invalid_tool_arguments: "浏览器操作参数不完整，已停止。请先核对页面结果。",
    };
    const text =
      status === "completed"
        ? outcome.summary?.trim() || "Browser task completed."
        : status === "cancelled"
          ? `Browser task cancelled.${outcome.error ? ` (${outcome.error})` : ""}`
          : failureMessages[outcome.error ?? ""] ?? `Browser task failed: ${outcome.error ?? "unknown error"}`;
    const report = this.appendReportMessage(payload.chatId, taskId, text, outcome.error ?? status);
    if (status === "completed") {
      this.sseSend("browser_task_completed", { task: payload, reportMessage: report });
    } else if (status === "cancelled") {
      this.sseSend("browser_task_cancelled", { task: payload, reportMessage: report });
    } else {
      this.sseSend("browser_task_failed", { task: payload, reportMessage: report });
    }
  }

  async cancelTask(taskId: string, opts: { closeWindow?: boolean; reason?: string } = {}): Promise<BrowserTaskPayload> {
    const row = this.getTaskRow(taskId);
    if (isTerminal(row.status)) return this.taskPayload(row);
    // Cancel pending interaction(s) first and broadcast live SSE updates so
    // inline Secure Store / Takeover / OTP cards transition immediately.
    const pendingInteractionIds = this.deps.db
      .all<{ id: string }>(
        "SELECT id FROM browser_interactions WHERE task_id = ? AND status = 'pending'",
        taskId,
      )
      .map((r) => r.id);
    if (pendingInteractionIds.length > 0) {
      this.deps.db.run(
        "UPDATE browser_interactions SET status = 'cancelled', resolved_at = ?, version = version + 1 WHERE task_id = ? AND status = 'pending'",
        nowIso(),
        taskId,
      );
      for (const intId of pendingInteractionIds) {
        const updated = this.deps.db.get<InteractionRow>(
          "SELECT * FROM browser_interactions WHERE id = ?",
          intId,
        );
        if (updated) {
          this.sseSend("browser_interaction_updated", {
            interaction: this.interactionPayload(updated),
          });
        }
      }
    }
    this.runningLoops.get(taskId)?.cancel();
    const closeWindow = opts.closeWindow ?? true;
    this.finishTask(taskId, { status: "cancelled", error: opts.reason });
    const windowRow = this.getWindowRow(row.window_id);
    if (closeWindow && windowRow.status === "open" && windowRow.controller !== "user") {
      await this.closeWindow(row.window_id).catch(() => undefined);
    } else if (windowRow.status === "open") {
      void this.release(row.window_id, windowRow.controller_session_id ?? "", { force: true }).catch(() => undefined);
    }
    return this.getTaskPayload(taskId)!;
  }

  cancelTasksForChat(chatId: string): void {
    const tasks = this.deps.db.all<TaskRow>(
      "SELECT id FROM browser_tasks WHERE chat_id = ? AND status IN ('queued','running','paused_takeover','paused_login','paused_otp','paused_captcha','paused_question')",
      chatId,
    );
    for (const t of tasks) void this.cancelTask(t.id, { closeWindow: false, reason: "chat_deleted" });
  }

  cancelTasksForMessage(messageId: string): void {
    const tasks = this.deps.db.all<TaskRow>(
      "SELECT id FROM browser_tasks WHERE message_id = ? AND status IN ('queued','running','paused_takeover','paused_login','paused_otp','paused_captcha','paused_question')",
      messageId,
    );
    for (const t of tasks) void this.cancelTask(t.id, { closeWindow: false, reason: "message_deleted" });
  }

  // -------------------------------------------------------------------------
  // Interactions (Part G / Part I)
  // -------------------------------------------------------------------------

  interactionPayload(row: InteractionRow): BrowserInteractionPayload {
    let options: string[] | undefined;
    if (row.options_json) {
      try {
        const parsed = JSON.parse(row.options_json) as unknown;
        if (Array.isArray(parsed)) options = parsed.map(String);
      } catch {
        /* ignore */
      }
    }
    return {
      id: row.id,
      version: row.version,
      taskId: row.task_id,
      windowId: row.window_id,
      chatId: row.chat_id,
      messageId: row.message_id,
      kind: row.kind as BrowserInteractionKind,
      status: row.status as BrowserInteractionStatus,
      title: row.title,
      prompt: row.prompt,
      hostname: row.hostname ?? undefined,
      origin: row.origin ?? undefined,
      usernameLabel: row.username_label ?? undefined,
      passwordLabel: row.password_label ?? undefined,
      vaultAvailable: row.vault_available === null ? undefined : row.vault_available === 1,
      hasSavedCredential: row.has_saved_credential === null ? undefined : row.has_saved_credential === 1,
      savedCredentialId: row.saved_credential_id ?? undefined,
      savedCredentialLabel: row.saved_credential_label ?? undefined,
      options,
      answerSummary: row.answer_summary ?? undefined,
      expiresAt: row.expires_at ?? row.created_at,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at,
    };
  }

  getInteractionRow(id: string): InteractionRow {
    const row = this.deps.db.get<InteractionRow>("SELECT * FROM browser_interactions WHERE id = ?", id);
    if (!row) throw httpError(404, "Interaction not found");
    return row;
  }

  getPendingInteraction(taskId: string): InteractionRow | undefined {
    return this.deps.db.get<InteractionRow>(
      "SELECT * FROM browser_interactions WHERE task_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
      taskId,
    );
  }

  /** Create a pending interaction + chronological assistant message. */
  createInteraction(params: {
    taskId: string;
    windowId: string;
    chatId: string;
    kind: BrowserInteractionKind;
    title: string;
    prompt: string;
    hostname?: string;
    origin?: string;
    usernameLabel?: string;
    passwordLabel?: string;
    options?: string[];
    vaultAvailable?: boolean;
    hasSavedCredential?: boolean;
    savedCredentialId?: string;
    savedCredentialLabel?: string;
  }): BrowserInteractionPayload {
    const id = uuid();
    const now = nowIso();
    const expiresAt = new Date(Date.now() + INTERACTION_TTL_MS).toISOString();
    // Supersede any existing pending interaction of the same kind on this task so
    // releasing takeover or re-observing never stacks duplicate cards.
    const stalePending = this.deps.db.all<InteractionRow>(
      "SELECT * FROM browser_interactions WHERE task_id = ? AND kind = ? AND status = 'pending'",
      params.taskId,
      params.kind,
    );
    for (const old of stalePending) {
      this.deps.db.run(
        "UPDATE browser_interactions SET status = 'cancelled', resolved_at = ?, version = version + 1 WHERE id = ?",
        now,
        old.id,
      );
      const updatedOld = this.deps.db.get<InteractionRow>("SELECT * FROM browser_interactions WHERE id = ?", old.id);
      if (updatedOld) {
        this.sseSend("browser_interaction_updated", { interaction: this.interactionPayload(updatedOld) });
      }
    }
    this.deps.db.run(
      `INSERT INTO browser_interactions (id, task_id, window_id, chat_id, kind, status, title, prompt,
         hostname, origin, username_label, password_label, options_json, vault_available, has_saved_credential,
         saved_credential_id, saved_credential_label, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      params.taskId,
      params.windowId,
      params.chatId,
      params.kind,
      params.title.slice(0, 120),
      params.prompt.slice(0, 500),
      params.hostname ?? null,
      params.origin ?? null,
      params.usernameLabel ?? null,
      params.passwordLabel ?? null,
      params.options ? JSON.stringify(params.options.slice(0, 8)) : null,
      params.vaultAvailable === undefined ? null : params.vaultAvailable ? 1 : 0,
      params.hasSavedCredential === undefined ? null : params.hasSavedCredential ? 1 : 0,
      params.savedCredentialId ?? null,
      params.savedCredentialLabel ?? null,
      expiresAt,
      now,
    );
    const messageId = uuid();
    this.deps.db.run(
      "INSERT INTO messages (id, chat_id, role, kind, content, browser_task_id, browser_interaction_id, created_at) VALUES (?, ?, 'assistant', 'browser_interaction', '', ?, ?, ?)",
      messageId,
      params.chatId,
      params.taskId,
      id,
      now,
    );
    this.deps.db.run("UPDATE browser_interactions SET message_id = ? WHERE id = ?", messageId, id);
    this.deps.db.signal("messages", { id: messageId, chatId: params.chatId, kind: "browser_interaction" });
    const row = this.getInteractionRow(id);
    const payload = this.interactionPayload(row);
    const message = {
      id: messageId,
      chatId: params.chatId,
      role: "assistant",
      kind: "browser_interaction",
      content: "",
      browserTaskId: params.taskId,
      browserInteractionId: id,
      browserInteractions: [payload],
      createdAt: now,
    };
    this.sseSend("browser_interaction_created", { interaction: payload, message });
    return payload;
  }

  resolveInteraction(id: string, summary: string): BrowserInteractionPayload {
    this.deps.db.run(
      "UPDATE browser_interactions SET status = 'resolved', answer_summary = ?, resolved_at = ?, version = version + 1 WHERE id = ?",
      summary.slice(0, 200),
      nowIso(),
      id,
    );
    const row = this.getInteractionRow(id);
    const payload = this.interactionPayload(row);
    this.sseSend("browser_interaction_updated", { interaction: payload });
    return payload;
  }

  listInteractions(taskId: string): BrowserInteractionPayload[] {
    return this.deps.db
      .all<InteractionRow>("SELECT * FROM browser_interactions WHERE task_id = ? ORDER BY created_at ASC", taskId)
      .map((row) => this.interactionPayload(row));
  }

  /** Append a chronological browser_report assistant message. */
  appendReportMessage(chatId: string, taskId: string, content: string, reason: string): Record<string, unknown> {
    const id = uuid();
    const now = nowIso();
    const text = this.deps.redact(content).slice(0, 8000);
    this.deps.db.run(
      "INSERT INTO messages (id, chat_id, role, kind, content, browser_task_id, created_at) VALUES (?, ?, 'assistant', 'browser_report', ?, ?, ?)",
      id,
      chatId,
      text,
      taskId,
      now,
    );
    this.deps.db.signal("messages", { id, chatId, kind: "browser_report" });
    this.deps.db.run("UPDATE chats SET last_message_preview = ?, updated_at = ? WHERE id = ?", text.slice(0, 120), now, chatId);
    return {
      id,
      chatId,
      role: "assistant",
      kind: "browser_report",
      content: text,
      browserTaskId: taskId,
      createdAt: now,
      reason,
    };
  }

  // -------------------------------------------------------------------------
  // Sweeps
  // -------------------------------------------------------------------------

  private sweepInteractions(): void {
    const now = nowIso();
    const expired = this.deps.db.all<InteractionRow>(
      "SELECT * FROM browser_interactions WHERE status = 'pending' AND expires_at < ?",
      now,
    );
    for (const row of expired) {
      this.deps.db.run(
        "UPDATE browser_interactions SET status = 'expired', resolved_at = ?, version = version + 1 WHERE id = ?",
        nowIso(),
        row.id,
      );
      const payload = this.interactionPayload(this.getInteractionRow(row.id));
      this.sseSend("browser_interaction_updated", { interaction: payload });
      const task = this.deps.db.get<TaskRow>("SELECT * FROM browser_tasks WHERE id = ?", row.task_id);
      if (task && task.status === `paused_${row.kind === "question" ? "question" : row.kind === "captcha" ? "captcha" : row.kind === "otp" ? "otp" : "login"}`) {
        this.updateTask(task.id, { status: "failed", error: "interaction_expired", completedAt: nowIso() });
        const tp = this.getTaskPayload(task.id)!;
        const report = this.appendReportMessage(tp.chatId, task.id, "Browser task failed: the requested interaction expired (2h limit).", "interaction_expired");
        this.sseSend("browser_task_failed", { task: tp, reportMessage: report });
      }
    }
  }

  private sweepTakeover(): void {
    for (const [windowId, last] of this.lastInputAt) {
      const row = this.deps.db.get<WindowRow>("SELECT * FROM browser_windows WHERE id = ?", windowId);
      if (!row || row.status !== "open" || row.controller !== "user") {
        this.lastInputAt.delete(windowId);
        this.userSince.delete(windowId);
        continue;
      }
      const since = this.userSince.get(windowId) ?? last;
      const hardCap = Date.now() - since > USER_WINDOW_HARD_CAP_MS;
      if (Date.now() - last > TAKEOVER_INACTIVITY_MS || hardCap) {
        void this.release(windowId, row.controller_session_id ?? "", { force: true }).catch(() => undefined);
      }
    }
  }

  private sweepWindows(): void {
    const now = nowIso();
    const rows = this.deps.db.all<WindowRow>(
      "SELECT * FROM browser_windows WHERE status = 'open' AND expires_at IS NOT NULL AND expires_at < ?",
      now,
    );
    for (const row of rows) {
      if (row.controller === "user") {
        const since = this.userSince.get(row.id);
        if (since && Date.now() - since < USER_WINDOW_HARD_CAP_MS) continue;
      }
      void this.closeWindow(row.id).catch(() => undefined);
    }
  }

  // -------------------------------------------------------------------------
  // Credentials & downloads
  // -------------------------------------------------------------------------

  findCredentialForOrigin(origin: string): { row: import("./vault.js").SavedCredentialRow } | null {
    const row = this.deps.db.get<import("./vault.js").SavedCredentialRow>(
      "SELECT * FROM secure_credentials WHERE origin = ? ORDER BY updated_at DESC LIMIT 1",
      origin,
    );
    return row ? { row } : null;
  }

  private async handleDownloadCompleted(data: Record<string, unknown>): Promise<void> {
    const id = String(data["downloadId"] ?? "");
    const windowId = String(data["windowId"] ?? "");
    if (!id) return;
    const filename = String(data["filename"] ?? "download.bin").slice(0, 200);
    const sizeBytes = Number(data["sizeBytes"] ?? 0) || 0;
    const task = this.deps.db.get<TaskRow>(
      "SELECT * FROM browser_tasks WHERE window_id = ? AND status NOT IN ('completed','cancelled','failed') ORDER BY updated_at DESC LIMIT 1",
      windowId,
    );
    this.deps.db.run(
      "INSERT INTO browser_downloads (id, window_id, task_id, filename, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      windowId,
      task?.id ?? null,
      filename,
      sizeBytes,
      nowIso(),
    );
    this.deps.db.signal("browser_downloads", { id, filename });
    const record = {
      id,
      windowId,
      taskId: task?.id ?? null,
      filename,
      sizeBytes,
      downloadUrl: `/api/browser/downloads/${id}/file`,
      sandboxPath: null,
      createdAt: nowIso(),
    };
    this.sseSend("browser_download", { download: record });

    // Optional sandbox delivery (downloadFiles permission).
    const policy = this.deps.db.getSetting("permissions.browser.downloadFiles") ?? "ask";
    if (policy === "allow") {
      await this.deliverDownloadToSandbox(id, filename).catch((err) => {
        log.warn("download-sandbox-delivery-failed", { message: (err as Error).message });
      });
    }
  }

  async deliverDownloadToSandbox(downloadId: string, filename: string): Promise<string | null> {
    const res = await this.deps.rpc.call<Record<string, unknown>>("read_download", { downloadId, maxBytes: DOWNLOAD_SYNC_CAP_BYTES }, 30_000);
    const dataBase64 = String(res["dataBase64"] ?? "");
    const written = await this.deps.sandbox.writeBinaryExclusive({
      filenameBase: filename,
      dataBase64,
    });
    this.deps.db.run("UPDATE browser_downloads SET sandbox_path = ? WHERE id = ?", written.path, downloadId);
    this.deps.db.signal("browser_downloads", { id: downloadId, sandboxPath: written.path });
    const record = this.getDownload(downloadId);
    if (record) this.sseSend("browser_download", { download: record });
    return written.path;
  }

  listDownloads(): Array<Record<string, unknown>> {
    return this.deps.db
      .all<Record<string, unknown>>("SELECT * FROM browser_downloads ORDER BY created_at DESC LIMIT 100")
      .map((r) => ({
        id: r["id"],
        windowId: r["window_id"],
        taskId: r["task_id"],
        filename: r["filename"],
        sizeBytes: r["size_bytes"],
        downloadUrl: `/api/browser/downloads/${r["id"]}/file`,
        sandboxPath: r["sandbox_path"],
        createdAt: r["created_at"],
      }));
  }

  getDownload(id: string): Record<string, unknown> | null {
    const r = this.deps.db.get<Record<string, unknown>>("SELECT * FROM browser_downloads WHERE id = ?", id);
    if (!r) return null;
    return {
      id: r["id"],
      windowId: r["window_id"],
      taskId: r["task_id"],
      filename: r["filename"],
      sizeBytes: r["size_bytes"],
      downloadUrl: `/api/browser/downloads/${r["id"]}/file`,
      sandboxPath: r["sandbox_path"],
      createdAt: r["created_at"],
    };
  }

  // -------------------------------------------------------------------------
  // Thumbnails
  // -------------------------------------------------------------------------

  saveThumbnail(taskId: string, dataBase64: string): number | null {
    if (!this.thumbnailsReady) return null;
    try {
      const row = this.getTaskRow(taskId);
      const version = row.thumbnail_version + 1;
      const file = path.join(this.deps.config.browserThumbnailsDir, `${taskId}.jpg`);
      fs.writeFileSync(file, Buffer.from(dataBase64, "base64"));
      this.updateTask(taskId, { thumbnailVersion: version });
      return version;
    } catch {
      return null;
    }
  }

  thumbnailPath(taskId: string): string | null {
    const file = path.join(this.deps.config.browserThumbnailsDir, `${taskId}.jpg`);
    return fs.existsSync(file) ? file : null;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

export interface HttpErrorShape extends Error {
  statusCode: number;
  code?: string;
}

export function httpError(statusCode: number, message: string, code?: string): HttpErrorShape {
  const err = new Error(message) as HttpErrorShape;
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

export function mapSidecarError(err: unknown): HttpErrorShape {
  if (err instanceof BrowserSidecarError) {
    switch (err.code) {
      case "WINDOW_NOT_FOUND":
        return httpError(404, err.message, err.code);
      case "LOGIN_FORM_NOT_READY":
      case "ORIGIN_MISMATCH":
      case "CONTROLLER_CONFLICT":
        return httpError(409, err.message, err.code);
      case "RESOURCE_EXHAUSTED":
        return httpError(429, err.message, err.code);
      case "TAB_LIMIT":
        return httpError(429, err.message, err.code);
      case "SIDECAR_UNAVAILABLE":
        return httpError(503, err.message, err.code);
      case "VAULT_UNAVAILABLE":
        return httpError(503, err.message, err.code);
      case "SSRF_BLOCKED":
        return httpError(400, err.message, err.code);
      default:
        return httpError(500, err.message, err.code);
    }
  }
  if ((err as HttpErrorShape)?.statusCode) return err as HttpErrorShape;
  return httpError(500, (err as Error)?.message ?? "browser error");
}
