// BrowserManager — authoritative sidecar state for windows, tabs, controller
// epochs, screencast subscribers, downloads and the lazy Chromium lifecycle.
//
// Security invariants (shared/BROWSER_CONTRACTS.md):
//   * chromiumSandbox: true ALWAYS (never --no-sandbox) — verified via status.
//   * ZERO listening ports: --remote-debugging-pipe transport only.
//   * Every mutating RPC validates (actor, epoch) against the window's
//     controller/controlEpoch -> CONTROLLER_CONFLICT on mismatch (P0-3).
//   * Main-frame navigation & redirects pass the 3-layer SSRF check.
//   * Credentials/OTP are filled directly and NEVER logged.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  chromium,
  type BrowserContext,
  type Page,
  type Frame,
  type JSHandle,
  type ElementHandle,
  type CDPSession,
  type Route,
  type WebSocketRoute,
} from "playwright-core";
import type { SidecarConfig } from "./config.js";
import { log } from "./log.js";
import { BrowserError } from "./rpc.js";
import { checkNavigationUrl, checkWebSocketUrl, isPublicIpAddress, SsrfError } from "./ssrf.js";
import { countListeningSockets, readMemoryWatermarks } from "./host.js";

const VIEWPORT_W = 1280;
const VIEWPORT_H = 800;
const MAX_OBSERVE_ELEMENTS = 120;
const SET_CONTROLLER_DRAIN_MS = 5_000;
const EVICTION_IDLE_MS = 60_000;

export interface TabEntry {
  id: string;
  page: Page;
  title: string;
  url: string;
}

interface Subscriber {
  push: (event: string, windowId: string, data: Record<string, unknown>) => void;
  onClose: (fn: () => void) => void;
}

interface DownloadMeta {
  id: string;
  windowId: string;
  storedName: string;
  filename: string;
  sizeBytes: number;
  createdAt: string;
}

interface RefEntry {
  snapshot: JSHandle<FrameSnapshot>;
  index: number;
}

export interface WindowState {
  id: string;
  profileName: string;
  controller: "idle" | "agent" | "user";
  controlEpoch: number;
  controllerSessionId: string | null;
  currentUrl: string;
  hostname: string;
  title: string;
  tabs: TabEntry[];
  activeTabId: string | null;
  lastDialog: string | null;
  httpBasicAuth: boolean;
  warnings: string[];
  createdAt: string;
  lastActivityAt: number;
  inFlight: Set<Promise<unknown>>;
  snapshotRefs: RefEntry[] | null;
  subscribers: Map<number, { sub: Subscriber; params: StreamParams }>;
  screencastSession: CDPSession | null;
  closed: boolean;
}

export interface StreamParams {
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  everyNthFrame?: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class BrowserManager {
  private windows = new Map<string, WindowState>();
  private defaultContext: BrowserContext | null = null;
  private namedContexts = new Map<string, BrowserContext>(); // profileName -> context
  private subscriberSeq = 0;
  private downloads = new Map<string, DownloadMeta>();
  private broadcast: (event: string, windowId: string, data: Record<string, unknown>) => void;
  private launching: Promise<BrowserContext> | null = null;
  private internalPageDepth = 0;

  constructor(private cfg: SidecarConfig) {
    this.broadcast = () => undefined;
  }

  setBroadcast(fn: (event: string, windowId: string, data: Record<string, unknown>) => void): void {
    this.broadcast = fn;
  }

  windowCount(): number {
    return this.windows.size;
  }

  // -------------------------------------------------------------------------
  // Chromium lifecycle (lazy)
  // -------------------------------------------------------------------------

  private async ensureContext(profileName: string): Promise<BrowserContext> {
    if (profileName === "default") {
      if (!this.defaultContext) {
        this.launching ??= this.launchContext(this.cfg.profileDir);
        this.defaultContext = await this.launching;
        this.launching = null;
      }
      return this.defaultContext;
    }
    const safeName = profileName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60);
    let ctx = this.namedContexts.get(safeName);
    if (!ctx) {
      const activeNonDefault = [...this.windows.values()].filter(
        (w) => w.profileName !== "default" && !w.closed,
      );
      if (this.namedContexts.size + activeNonDefault.length >= 1 && !ctx) {
        if (this.namedContexts.size >= 1) {
          throw new BrowserError("RESOURCE_EXHAUSTED", "only one non-default named profile allowed at a time");
        }
      }
      ctx = await this.launchContext(path.join(this.cfg.namedProfileRoot, safeName));
      this.namedContexts.set(safeName, ctx);
      ctx.on("close", () => this.namedContexts.delete(safeName));
    }
    return ctx;
  }

  private async launchContext(profileDir: string): Promise<BrowserContext> {
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.cfg.downloadsDir, { recursive: true, mode: 0o700 });
    // Stale singleton lock cleanup (container restarts / hostname changes).
    for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
      try {
        fs.unlinkSync(path.join(profileDir, name));
      } catch {
        /* absent */
      }
    }
    this.hardenPreferences(profileDir);

    const context = await chromium.launchPersistentContext(profileDir, {
      headless: this.cfg.headless,
      chromiumSandbox: true, // P0-2: NEVER --no-sandbox
      acceptDownloads: true,
      serviceWorkers: "block",
      viewport: { width: this.cfg.viewportWidth || VIEWPORT_W, height: this.cfg.viewportHeight || VIEWPORT_H },
      executablePath: this.cfg.executablePath,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      args: [
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--disable-quic",
        "--disable-features=TranslateUI",
        "--no-first-run",
        "--no-default-browser-check",
      ],
    });

    // Layer 3a: intercept ONLY document/navigation requests (subresources keep
    // working: data:/blob: images, HTTP cache stays effective on 2 vCPU).
    await context.route("**/*", async (route: Route) => {
      const request = route.request();
      if (request.resourceType() !== "document") return route.continue();
      try {
        await checkNavigationUrl(request.url());
        return route.continue();
      } catch (err) {
        if (err instanceof SsrfError) {
          const win = this.windowForPage(request.frame()?.page() ?? null);
          if (win) this.pushWindowUpdate(win, { lastError: "SSRF_BLOCKED" });
          log.warn("ssrf-blocked", { url: err.url });
        }
        return route.abort("blockedbyclient");
      }
    });

    // Layer 3b: WebSocket targets validated against the same SSRF checker.
    context.routeWebSocket("**/*", (route: WebSocketRoute) => {
      checkWebSocketUrl(route.url())
        .then(() => route.connectToServer())
        .catch((err) => {
          log.warn("ws-blocked", { url: (err as SsrfError).url ?? route.url() });
          try {
            route.close();
          } catch {
            /* already closed */
          }
        });
    });

    context.on("page", (page) => {
      void this.onNewPage(context, page);
    });
    context.on("close", () => {
      if (context === this.defaultContext) this.defaultContext = null;
      for (const win of this.windows.values()) {
        if (!win.closed) void this.closeWindow(win.id, false);
      }
    });
    context.setDefaultTimeout(10_000);
    context.setDefaultNavigationTimeout(30_000);

    log.info("chromium-launched", { profileDir });
    return context;
  }

  /** Disable built-in password manager & autofill via profile Preferences. */
  private hardenPreferences(profileDir: string): void {
    try {
      const prefDir = path.join(profileDir, "Default");
      fs.mkdirSync(prefDir, { recursive: true, mode: 0o700 });
      const prefPath = path.join(prefDir, "Preferences");
      let prefs: Record<string, unknown> = {};
      try {
        prefs = JSON.parse(fs.readFileSync(prefPath, "utf-8")) as Record<string, unknown>;
      } catch {
        /* fresh profile */
      }
      prefs["credentials_enable_service"] = false;
      prefs["profile.password_manager_enabled"] = false;
      prefs["autofill.profile_enabled"] = false;
      prefs["autofill.credit_card_enabled"] = false;
      fs.writeFileSync(prefPath, JSON.stringify(prefs));
    } catch (err) {
      log.warn("prefs-hardening-failed", { message: (err as Error).message });
    }
  }

  async shutdown(): Promise<void> {
    const ids = [...this.windows.keys()];
    for (const id of ids) await this.closeWindow(id, false).catch(() => undefined);
    const contexts = new Set<BrowserContext>();
    if (this.defaultContext) contexts.add(this.defaultContext);
    for (const ctx of this.namedContexts.values()) contexts.add(ctx);
    for (const ctx of contexts) {
      try {
        await ctx.close(); // flushes profile SQLite / cookies to disk
      } catch {
        /* already dead */
      }
    }
    this.defaultContext = null;
    this.namedContexts.clear();
    log.info("chromium-stopped");
  }

  rendererSandboxed(): boolean {
    // Best-effort verification: renderer processes exist and NO chromium
    // process carries --no-sandbox.
    try {
      let rendererSeen = false;
      let noSandboxSeen = false;
      for (const pid of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(pid)) continue;
        try {
          const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "latin1");
          if (!cmd.includes("chromium") && !cmd.includes("chrome")) continue;
          if (cmd.includes("--type=renderer")) rendererSeen = true;
          if (cmd.includes("--no-sandbox")) noSandboxSeen = true;
        } catch {
          /* process vanished */
        }
      }
      return rendererSeen && !noSandboxSeen;
    } catch {
      return false;
    }
  }

  chromiumRunning(): boolean {
    return this.defaultContext !== null || this.namedContexts.size > 0;
  }

  // -------------------------------------------------------------------------
  // Windows & tabs
  // -------------------------------------------------------------------------

  private async onNewPage(context: BrowserContext, page: Page): Promise<void> {
    if (this.internalPageDepth > 0 || this.windowForPage(page)) {
      return;
    }
    const win = this.windowForContext(context);
    if (!win) {
      // Popup without a known window (should not happen) — close it.
      await page.close().catch(() => undefined);
      return;
    }
    if (win.tabs.length >= this.cfg.maxTabsPerWindow) {
      win.warnings.push("popup exceeded tab limit — closed automatically");
      await page.close().catch(() => undefined);
      this.pushWindowUpdate(win, {});
      return;
    }
    this.attachPageHandlers(win, page);
    const tab: TabEntry = { id: crypto.randomUUID(), page, title: "", url: page.url() };
    win.tabs.push(tab);
    win.activeTabId = tab.id;
    this.pushWindowUpdate(win, {});
  }

  private windowForContext(context: BrowserContext): WindowState | null {
    for (const win of this.windows.values()) {
      if (!win.closed && win.tabs.some((t) => t.page.context() === context)) return win;
    }
    return null;
  }

  private windowForPage(page: Page | null): WindowState | null {
    if (!page) return null;
    for (const win of this.windows.values()) {
      if (!win.closed && win.tabs.some((t) => t.page === page)) return win;
    }
    return null;
  }

  private attachPageHandlers(win: WindowState, page: Page): void {
    page.on("dialog", (dialog) => {
      win.lastDialog = `${dialog.type()}: ${dialog.message().slice(0, 200)}`;
      void dialog.dismiss().catch(() => undefined);
      this.pushWindowUpdate(win, {});
    });
    page.on("filechooser", () => {
      // Uploads are fixed to deny in Phase 2 — dismiss the chooser via Escape.
      void page.keyboard.press("Escape").catch(() => undefined);
    });
    page.on("download", (download) => {
      void this.handleDownload(win, download).catch((err) => {
        log.warn("download-failed", { message: (err as Error).message });
      });
    });
    page.on("crash", () => {
      win.warnings.push("tab crashed");
      log.error("page-crashed", { windowId: win.id });
      this.pushWindowUpdate(win, {});
    });
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) {
        win.currentUrl = page.url();
        win.hostname = hostnameOf(page.url());
        void page
          .title()
          .then((title) => {
            win.title = title;
            const tab = win.tabs.find((t) => t.page === page);
            if (tab) {
              tab.title = title;
              tab.url = page.url();
            }
            this.pushWindowUpdate(win, {});
          })
          .catch(() => undefined);
      }
    });
    void this.attachCdpTripwire(win, page);
  }

  /** Layer 3c: post-facto tripwire on remoteIPAddress for main-frame responses. */
  private async attachCdpTripwire(win: WindowState, page: Page): Promise<void> {
    try {
      const session = await page.context().newCDPSession(page);
      await session.send("Network.enable");
      session.on("Network.responseReceived", (event) => {
        const res = (event as { response?: { remoteIPAddress?: string; status?: number; headers?: Record<string, string> } }).response;
        if (!res) return;
        if (res.status === 401) {
          const wwwAuth = Object.entries(res.headers ?? {}).find(([k]) => k.toLowerCase() === "www-authenticate");
          if (wwwAuth) win.httpBasicAuth = true;
        }
        if (res.remoteIPAddress && !isPublicIpAddress(res.remoteIPAddress)) {
          win.warnings.push(`tripwire: private remoteIPAddress ${res.remoteIPAddress}`);
          log.error("ssrf-tripwire", { windowId: win.id, ip: res.remoteIPAddress });
        }
      });
    } catch {
      /* CDP session best-effort */
    }
  }

  private async handleDownload(win: WindowState, download: import("playwright-core").Download): Promise<void> {
    const id = crypto.randomUUID();
    const storedName = `${id}.bin`;
    const target = path.join(this.cfg.downloadsDir, storedName);
    const tmp = await download.path();
    if (!tmp) throw new BrowserError("EXEC_ERROR", "download has no temp file");
    const stat = fs.statSync(tmp);
    if (stat.size > this.cfg.maxDownloadBytes) {
      fs.rmSync(tmp, { force: true });
      throw new BrowserError("RESOURCE_EXHAUSTED", "download exceeds 50 MiB cap");
    }
    fs.copyFileSync(tmp, target);
    fs.rmSync(tmp, { force: true });
    const meta: DownloadMeta = {
      id,
      windowId: win.id,
      storedName,
      filename: path.basename(download.suggestedFilename() || "download.bin").slice(0, 200),
      sizeBytes: stat.size,
      createdAt: nowIso(),
    };
    this.downloads.set(id, meta);
    this.broadcast("download_completed", win.id, {
      downloadId: id,
      windowId: win.id,
      filename: meta.filename,
      sizeBytes: meta.sizeBytes,
      createdAt: meta.createdAt,
    });
    log.info("download-saved", { id, bytes: stat.size });
  }

  async openWindow(params: { windowId: string; profileName?: string; startUrl?: string }): Promise<Record<string, unknown>> {
    const profileName = (params.profileName ?? "default").slice(0, 60) || "default";
    if (this.windows.size >= this.cfg.maxWindows) {
      throw new BrowserError("RESOURCE_EXHAUSTED", `maxWindows=${this.cfg.maxWindows} reached`);
    }
    const mem = readMemoryWatermarks();
    if (mem.maxBytes > 0 && mem.usedRatio >= this.cfg.memSoftLimitRatio) {
      throw new BrowserError("RESOURCE_EXHAUSTED", "cgroup memory soft watermark reached");
    }
    const context = await this.ensureContext(profileName);
    let page: Page;
    const unusedBlank =
      this.windows.size === 0 &&
      context.pages().length === 1 &&
      !this.windowForPage(context.pages()[0]!) &&
      context.pages()[0]!.url() === "about:blank"
        ? context.pages()[0]!
        : null;
    if (unusedBlank) {
      page = unusedBlank;
    } else {
      this.internalPageDepth += 1;
      try {
        page = await context.newPage();
      } finally {
        this.internalPageDepth -= 1;
      }
    }
    const win: WindowState = {
      id: params.windowId,
      profileName,
      controller: "idle",
      controlEpoch: 1,
      controllerSessionId: null,
      currentUrl: "about:blank",
      hostname: "",
      title: "",
      tabs: [],
      activeTabId: null,
      lastDialog: null,
      httpBasicAuth: false,
      warnings: [],
      createdAt: nowIso(),
      lastActivityAt: Date.now(),
      inFlight: new Set(),
      snapshotRefs: null,
      subscribers: new Map(),
      screencastSession: null,
      closed: false,
    };
    this.attachPageHandlers(win, page);
    const tab: TabEntry = { id: crypto.randomUUID(), page, title: "", url: "about:blank" };
    win.tabs.push(tab);
    win.activeTabId = tab.id;
    this.windows.set(win.id, win);

    if (params.startUrl) {
      const check = await checkNavigationUrl(params.startUrl);
      try {
        await page.goto(check.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      } catch (err) {
        log.warn("start-url-nav-failed", { message: (err as Error).message.slice(0, 200) });
      }
      win.currentUrl = page.url();
      win.hostname = hostnameOf(page.url());
      win.title = await page.title().catch(() => "");
      tab.url = win.currentUrl;
      tab.title = win.title;
    }
    this.pushWindowUpdate(win, {});
    return this.windowResult(win);
  }

  async closeWindow(windowId: string, pushEvent = true): Promise<{ ok: true }> {
    const win = this.windows.get(windowId);
    if (!win) throw new BrowserError("WINDOW_NOT_FOUND", `window not found: ${windowId}`);
    win.closed = true;
    await this.releaseRefs(win);
    await this.stopScreencast(win).catch(() => undefined);
    for (const tab of win.tabs) {
      await tab.page.close().catch(() => undefined);
    }
    win.tabs = [];
    win.subscribers.clear();
    this.windows.delete(windowId);
    // Release named profile contexts when their last window closes.
    if (win.profileName !== "default") {
      const ctx = this.namedContexts.get(win.profileName);
      if (ctx && ![...this.windows.values()].some((w) => w.profileName === win.profileName)) {
        this.namedContexts.delete(win.profileName);
        await ctx.close().catch(() => undefined);
      }
    }
    // Lazy lifecycle: zero windows -> close Chromium to release memory.
    if (this.windows.size === 0) {
      await this.shutdownChromiumOnly();
    }
    if (pushEvent) this.broadcast("window_closed", windowId, { windowId });
    log.info("window-closed", { windowId });
    return { ok: true };
  }

  private async shutdownChromiumOnly(): Promise<void> {
    this.hardenPreferences(this.cfg.profileDir);
    const ctx = this.defaultContext;
    this.defaultContext = null;
    if (ctx) await ctx.close().catch(() => undefined);
    for (const [name, named] of this.namedContexts) {
      this.namedContexts.delete(name);
      await named.close().catch(() => undefined);
    }
    log.info("chromium-idle-shutdown");
  }

  getWindow(windowId: string): WindowState {
    const win = this.windows.get(windowId);
    if (!win || win.closed) throw new BrowserError("WINDOW_NOT_FOUND", `window not found: ${windowId}`);
    return win;
  }

  activeTab(win: WindowState): TabEntry {
    const tab = win.tabs.find((t) => t.id === win.activeTabId) ?? win.tabs[0];
    if (!tab) throw new BrowserError("WINDOW_NOT_FOUND", "window has no tabs");
    return tab;
  }

  /** P0-3 epoch mutex: every mutating RPC passes through here. */
  private guard(win: WindowState, actor: unknown, epoch: unknown): void {
    if (actor !== win.controller || epoch !== win.controlEpoch) {
      throw new BrowserError(
        "CONTROLLER_CONFLICT",
        `actor=${String(actor)} epoch=${String(epoch)} expected controller=${win.controller} epoch=${win.controlEpoch}`,
      );
    }
    win.lastActivityAt = Date.now();
  }

  private trackInFlight<T>(win: WindowState, promise: Promise<T>): Promise<T> {
    win.inFlight.add(promise);
    promise.finally(() => win.inFlight.delete(promise)).catch(() => undefined);
    return promise;
  }

  async setController(params: {
    windowId: string;
    controller: "idle" | "agent" | "user";
    sessionId?: string | null;
  }): Promise<{ controller: string; controlEpoch: number }> {
    const win = this.getWindow(params.windowId);
    // Drain in-flight agent RPCs before handing control over (P0-3).
    const inFlight = [...win.inFlight];
    if (inFlight.length > 0) {
      await Promise.race([Promise.allSettled(inFlight), sleep(SET_CONTROLLER_DRAIN_MS)]);
    }
    win.controller = params.controller;
    win.controlEpoch += 1;
    win.controllerSessionId = params.controller === "user" ? (params.sessionId ?? null) : null;
    win.lastActivityAt = Date.now();
    this.pushWindowUpdate(win, {});
    return { controller: win.controller, controlEpoch: win.controlEpoch };
  }

  private pushWindowUpdate(win: WindowState, extra: Record<string, unknown>): void {
    this.broadcast("window_updated", win.id, { window: { ...this.windowResult(win), ...extra } });
  }

  windowResult(win: WindowState): Record<string, unknown> {
    return {
      id: win.id,
      profileName: win.profileName,
      controller: win.controller,
      controlEpoch: win.controlEpoch,
      controllerSessionId: win.controllerSessionId,
      currentUrl: win.currentUrl,
      hostname: win.hostname,
      title: win.title,
      tabs: win.tabs.map((t) => ({ id: t.id, title: t.title, url: t.url, active: t.id === win.activeTabId })),
      activeTabId: win.activeTabId,
      lastDialog: win.lastDialog,
      httpBasicAuth: win.httpBasicAuth,
      warnings: win.warnings.slice(-10),
      createdAt: win.createdAt,
    };
  }

  // -------------------------------------------------------------------------
  // Navigation & tab actions (epoch-guarded)
  // -------------------------------------------------------------------------

  async navigate(params: {
    windowId: string;
    actor: "agent" | "user";
    epoch: number;
    action: "goto" | "back" | "forward" | "reload";
    url?: string;
  }): Promise<Record<string, unknown>> {
    const win = this.getWindow(params.windowId);
    this.guard(win, params.actor, params.epoch);
    const tab = this.activeTab(win);
    const action = params.action;
    if (action === "goto") {
      if (!params.url) throw new BrowserError("INVALID_PARAMS", "url required for goto");
      const check = await checkNavigationUrl(params.url);
      await this.trackInFlight(
        win,
        tab.page.goto(check.url, { waitUntil: "domcontentloaded", timeout: 30_000 }).then(() => undefined),
      );
    } else if (action === "back") {
      await this.trackInFlight(win, tab.page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 }).then(() => undefined));
    } else if (action === "forward") {
      await this.trackInFlight(
        win,
        tab.page.goForward({ waitUntil: "domcontentloaded", timeout: 15_000 }).then(() => undefined),
      );
    } else {
      await this.trackInFlight(win, tab.page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 }).then(() => undefined));
    }
    win.currentUrl = tab.page.url();
    win.hostname = hostnameOf(tab.page.url());
    win.title = await tab.page.title().catch(() => "");
    tab.url = win.currentUrl;
    tab.title = win.title;
    this.pushWindowUpdate(win, {});
    return {
      url: win.currentUrl,
      title: win.title,
      origin: this.safeOrigin(tab.page),
      tabs: win.tabs.map((t) => ({ id: t.id, title: t.title, url: t.url, active: t.id === win.activeTabId })),
      activeTabId: win.activeTabId,
    };
  }

  private safeOrigin(page: Page): string {
    try {
      return new URL(page.url()).origin;
    } catch {
      return "null";
    }
  }

  async tabsAction(params: {
    windowId: string;
    actor: "agent" | "user";
    epoch: number;
    action: "list" | "new" | "switch" | "close";
    tabId?: string;
    url?: string;
  }): Promise<Record<string, unknown>> {
    const win = this.getWindow(params.windowId);
    this.guard(win, params.actor, params.epoch);
    const mem = readMemoryWatermarks();
    if (params.action === "new") {
      if (win.tabs.length >= this.cfg.maxTabsPerWindow) {
        throw new BrowserError("TAB_LIMIT", `maxTabsPerWindow=${this.cfg.maxTabsPerWindow}`);
      }
      if (mem.maxBytes > 0 && mem.usedRatio >= this.cfg.memSoftLimitRatio) {
        throw new BrowserError("RESOURCE_EXHAUSTED", "cgroup memory soft watermark reached");
      }
      this.internalPageDepth += 1;
      let page: Page;
      try {
        page = await win.tabs[0]!.page.context().newPage();
      } finally {
        this.internalPageDepth -= 1;
      }
      this.attachPageHandlers(win, page);
      const tab: TabEntry = { id: crypto.randomUUID(), page, title: "", url: "about:blank" };
      win.tabs.push(tab);
      win.activeTabId = tab.id;
      if (params.url) {
        const check = await checkNavigationUrl(params.url);
        await page.goto(check.url, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => undefined);
        tab.url = page.url();
        tab.title = await page.title().catch(() => "");
      }
    } else if (params.action === "switch") {
      const tab = win.tabs.find((t) => t.id === params.tabId);
      if (!tab) throw new BrowserError("WINDOW_NOT_FOUND", `tab not found: ${params.tabId ?? ""}`);
      win.activeTabId = tab.id;
      await tab.page.bringToFront().catch(() => undefined);
      await this.retargetScreencast(win);
    } else if (params.action === "close") {
      if (win.tabs.length <= 1) {
        throw new BrowserError("EXEC_ERROR", "cannot close the last tab of a window");
      }
      const tab = win.tabs.find((t) => t.id === params.tabId);
      if (!tab) throw new BrowserError("WINDOW_NOT_FOUND", `tab not found: ${params.tabId ?? ""}`);
      await tab.page.close().catch(() => undefined);
      win.tabs = win.tabs.filter((t) => t.id !== tab.id);
      if (win.activeTabId === tab.id) win.activeTabId = win.tabs[0]?.id ?? null;
      await this.retargetScreencast(win);
    }
    win.currentUrl = this.activeTab(win).page.url();
    win.hostname = hostnameOf(win.currentUrl);
    this.pushWindowUpdate(win, {});
    return {
      tabs: win.tabs.map((t) => ({ id: t.id, title: t.title, url: t.url, active: t.id === win.activeTabId })),
      activeTabId: win.activeTabId,
    };
  }

  // -------------------------------------------------------------------------
  // Observation (Part K #6) — multi-frame scan + signals
  // -------------------------------------------------------------------------

  async observe(params: { windowId: string }): Promise<Record<string, unknown>> {
    const win = this.getWindow(params.windowId);
    const tab = this.activeTab(win);
    const page = tab.page;
    const frames = page.frames();
    const elements: Array<Record<string, unknown>> = [];
    const refs: RefEntry[] = [];
    const signals: Record<string, unknown> = {
      hasPasswordInput: false,
      hasOtpInput: false,
      captchaDetected: false,
      captchaProvider: null,
      httpBasicAuth: win.httpBasicAuth,
    };

    for (const frame of frames) {
      let snapshot: JSHandle<FrameSnapshot> | undefined;
      let scanned: ScannedElement[];
      try {
        snapshot = await frame.evaluateHandle(scanFrameElements, MAX_OBSERVE_ELEMENTS - elements.length);
        scanned = await snapshot.evaluate((s) => s.elements);
        if (!scanned.length) await snapshot.dispose();
      } catch {
        await snapshot?.dispose().catch(() => undefined);
        continue; // detached / cross-origin restrictions — skip frame
      }
      for (const el of scanned) {
        if (elements.length >= MAX_OBSERVE_ELEMENTS) break;
        const ref = `e${elements.length + 1}`;
        refs.push({ snapshot, index: el.index });
        elements.push({
          ref,
          frameOrigin: frameOriginOf(frame.url()),
          role: el.role,
          tag: el.tag,
          text: el.text.slice(0, 140),
          placeholder: el.placeholder || undefined,
          inputType: el.inputType || undefined,
          ariaLabel: el.ariaLabel || undefined,
          href: el.href || undefined,
          checked: el.checked,
          disabled: el.disabled,
          focused: el.focused,
          submit: el.submit,
          textLength: el.textLength,
        });
      }
      // Signals per frame.
      try {
        const scan = await frame.evaluateHandle(frameSignals);
        const sig = await scan.evaluate(result => result.signals).finally(() => scan.dispose());
        if (sig.ambiguousPassword) signals.ambiguousPassword = true;
        if (sig.identifierOnly) {
          signals.identifierOnly = true;
          signals.identifierFrameOrigin = frameOriginOf(frame.url());
        }
        if (sig.password) {
          signals.hasPasswordInput = true;
          signals.passwordFrameOrigin = frameOriginOf(frame.url());
          signals.usernameLabel = sig.usernameLabel || undefined;
          signals.passwordLabel = sig.passwordLabel || undefined;
          signals.usernameSelector = sig.usernameSelector || undefined;
          signals.passwordSelector = sig.passwordSelector || undefined;
        }
        if (sig.otp) {
          signals.hasOtpInput = true;
          signals.otpFrameOrigin = frameOriginOf(frame.url());
          signals.otpSelector = sig.otpSelector || undefined;
        }
        if (sig.captcha && !signals.captchaDetected) {
          signals.captchaDetected = true;
          signals.captchaProvider = sig.captchaProvider ?? undefined;
        }
      } catch {
        /* signal scan best-effort per frame */
      }
    }
    await this.releaseRefs(win);
    win.snapshotRefs = refs;

    let textExcerpt = "";
    try {
      textExcerpt = await page.evaluate(() => document.body?.innerText?.slice(0, 2500) ?? "");
    } catch {
      /* best-effort */
    }
    win.title = await page.title().catch(() => win.title);
    return {
      url: page.url(),
      title: win.title,
      origin: this.safeOrigin(page),
      tabs: win.tabs.map((t) => ({ id: t.id, title: t.title, url: t.url, active: t.id === win.activeTabId })),
      activeTabId: win.activeTabId,
      elements,
      textExcerpt: textExcerpt.slice(0, 2500),
      lastDialog: win.lastDialog,
      signals,
    };
  }

  private async releaseRefs(win: WindowState): Promise<void> {
    const snapshots = new Set(win.snapshotRefs?.map((entry) => entry.snapshot));
    win.snapshotRefs = null;
    await Promise.allSettled([...snapshots].map((snapshot) => snapshot.dispose()));
  }

  // Keep the exact observed node. Rebuilding a selector such as
  // button:nth-of-type(1) can silently click the first button in another form.
  private async resolveTarget(
    win: WindowState,
    params: { ref?: string; selector?: string },
  ): Promise<ElementHandle> {
    if (params.ref) {
      const entry = win.snapshotRefs?.find((_, i) => `e${i + 1}` === params.ref);
      if (entry) {
        const handle = await entry.snapshot.evaluateHandle((s, i) => s.nodes[i]!, entry.index).catch(() => null);
        const el = handle?.asElement();
        if (el && await el.evaluate((node) => node.isConnected).catch(() => false)) return el;
        await handle?.dispose().catch(() => undefined);
      }
      throw new BrowserError("INVALID_PARAMS", "stale element ref — use the latest observation");
    }
    if (params.selector) {
      return this.activeTab(win).page.waitForSelector(params.selector, { strict: true, timeout: 5_000 });
    }
    throw new BrowserError("INVALID_PARAMS", "ref or selector required");
  }

  private async checkTargetOrigin(win: WindowState, target: ElementHandle, expected?: string): Promise<void> {
    if (!expected) return;
    const frame = await target.ownerFrame();
    const page = this.activeTab(win).page;
    if (!frame || frame.page() !== page || this.safeOrigin(page) !== expected || frameOriginOf(frame.url()) !== expected) {
      throw new BrowserError("ORIGIN_MISMATCH", "form target changed origin");
    }
  }

  async click(params: {
    windowId: string;
    actor: "agent" | "user";
    expectedOrigin?: string;
    epoch: number;
    ref?: string;
    selector?: string;
    x?: number;
    y?: number;
  }): Promise<Record<string, unknown>> {
    const win = this.getWindow(params.windowId);
    this.guard(win, params.actor, params.epoch);
    const tab = this.activeTab(win);
    if (typeof params.x === "number" && typeof params.y === "number") {
      await this.trackInFlight(win, tab.page.mouse.click(params.x, params.y));
    } else {
      const target = await this.resolveTarget(win, params);
      try {
        await this.checkTargetOrigin(win, target, params.expectedOrigin);
        this.guard(win, params.actor, params.epoch);
        await this.trackInFlight(win, target.click({ timeout: 5_000 }));
      } finally {
        await target.dispose().catch(() => undefined);
      }
    }
    await sleep(150);
    win.currentUrl = tab.page.url();
    win.hostname = hostnameOf(win.currentUrl);
    win.title = await tab.page.title().catch(() => win.title);
    return { ok: true, url: win.currentUrl, title: win.title };
  }

  async type(params: {
    windowId: string;
    actor: "agent" | "user";
    expectedOrigin?: string;
    epoch: number;
    ref?: string;
    selector?: string;
    text: string;
    clear?: boolean;
    exactDraft?: boolean;
    pressEnter?: boolean;
  }): Promise<Record<string, unknown>> {
    const win = this.getWindow(params.windowId);
    this.guard(win, params.actor, params.epoch);
    const target = await this.resolveTarget(win, params);
    try {
      await this.checkTargetOrigin(win, target, params.expectedOrigin);
      if (await target.evaluate((el) => el instanceof HTMLInputElement && el.type === "password")) {
        throw new BrowserError("PASSWORD_FIELD_BLOCKED", "use fill_credentials for password fields");
      }
      if (params.exactDraft && (!params.clear || !await target.evaluate(
        (el) => el instanceof HTMLTextAreaElement && el.textLength === 0
      ))) throw new BrowserError("EXEC_ERROR", "draft field is no longer empty");
      this.guard(win, params.actor, params.epoch);
      // Replacing a long draft via fill emits one input event and avoids a
      // half-written value if per-character typing exceeds the RPC timeout.
      await this.trackInFlight(win, params.clear
        ? target.fill(params.text, { timeout: 5_000 })
        : target.type(params.text, { timeout: 5_000 }));
      if (params.exactDraft && !await target.evaluate(
        (el, expected) => el instanceof HTMLTextAreaElement && el.value === expected,
        params.text.replace(/\r\n?/g, "\n")
      )) throw new BrowserError("EXEC_ERROR", "draft verification failed");
      if (params.pressEnter) {
        this.guard(win, params.actor, params.epoch);
        await this.trackInFlight(win, target.press("Enter", { timeout: 5_000 }));
      }
    } finally {
      await target.dispose().catch(() => undefined);
    }
    return { ok: true };
  }

  async scroll(params: {
    windowId: string;
    actor: "agent" | "user";
    epoch: number;
    deltaX?: number;
    deltaY?: number;
    position?: "top" | "bottom";
  }): Promise<{ ok: true }> {
    const win = this.getWindow(params.windowId);
    this.guard(win, params.actor, params.epoch);
    const tab = this.activeTab(win);
    await this.trackInFlight(
      win,
      tab.page.evaluate(
        (opts: { dx: number; dy: number; pos?: string }) => {
          if (opts.pos === "top") window.scrollTo(0, 0);
          else if (opts.pos === "bottom") window.scrollTo(0, document.body?.scrollHeight ?? 0);
          else window.scrollBy(opts.dx, opts.dy);
        },
        { dx: params.deltaX ?? 0, dy: params.deltaY ?? 400, pos: params.position },
      ),
    );
    return { ok: true };
  }

  async wait(params: { windowId: string; ms?: number; selector?: string }): Promise<{ ok: true }> {
    const win = this.getWindow(params.windowId);
    const tab = this.activeTab(win);
    if (params.selector) {
      await tab.page.waitForSelector(params.selector, { state: "attached", timeout: 5_000 });
    } else {
      await sleep(Math.min(Math.max(params.ms ?? 500, 0), 10_000));
    }
    return { ok: true };
  }

  async pressKey(params: { windowId: string; actor: "agent" | "user"; epoch: number; key: string }): Promise<{ ok: true }> {
    const win = this.getWindow(params.windowId);
    this.guard(win, params.actor, params.epoch);
    const tab = this.activeTab(win);
    await this.trackInFlight(win, tab.page.keyboard.press(params.key.slice(0, 60)));
    return { ok: true };
  }

  async extractText(params: {
    windowId: string;
    selector?: string;
    maxChars?: number;
  }): Promise<Record<string, unknown>> {
    const win = this.getWindow(params.windowId);
    const tab = this.activeTab(win);
    const maxChars = Math.min(Math.max(params.maxChars ?? 2_000, 100), 20_000);
    const text = params.selector
      ? await tab.page
          .locator(params.selector)
          .innerText({ timeout: 5_000 })
          .catch(() => "")
      : await tab.page.evaluate(() => document.body?.innerText ?? "");
    win.title = await tab.page.title().catch(() => win.title);
    return { url: tab.page.url(), title: win.title, text: text.slice(0, maxChars) };
  }

  async screenshot(params: { windowId: string; quality?: number }): Promise<Record<string, unknown>> {
    const win = this.getWindow(params.windowId);
    const tab = this.activeTab(win);
    const buffer = await tab.page.screenshot({
      type: "jpeg",
      quality: Math.min(Math.max(params.quality ?? 70, 30), 90),
      timeout: 10_000,
    });
    win.title = await tab.page.title().catch(() => win.title);
    return {
      tabId: tab.id,
      format: "jpeg",
      dataBase64: buffer.toString("base64"),
      width: this.cfg.viewportWidth || VIEWPORT_W,
      height: this.cfg.viewportHeight || VIEWPORT_H,
      url: tab.page.url(),
      title: win.title,
    };
  }

  // -------------------------------------------------------------------------
  // Credential / OTP fill (frame-origin bound, never logged)
  // -------------------------------------------------------------------------

  private findFrameByOrigin(win: WindowState, expectedOrigin: string): Frame {
    const tab = this.activeTab(win);
    for (const frame of tab.page.frames()) {
      if (frameOriginOf(frame.url()) === expectedOrigin) return frame;
    }
    throw new BrowserError("ORIGIN_MISMATCH", `no frame with origin ${expectedOrigin}`);
  }

  async fillCredentials(params: {
    windowId: string;
    actor: "agent" | "user";
    epoch: number;
    expectedOrigin: string;
    usernameSelector?: string;
    passwordSelector?: string;
    username: string;
    password: string;
    submit?: boolean;
  }): Promise<Record<string, unknown>> {
    const win = this.getWindow(params.windowId);
    this.guard(win, params.actor, params.epoch);
    const frame = this.findFrameByOrigin(win, params.expectedOrigin);
    // Pin the actual editable nodes. Re-resolving a selector could target a
    // hidden duplicate or a replacement field after an account-step redirect.
    const form = await frame.evaluateHandle(frameSignals).catch(() => null);
    if (!form) throw new BrowserError("LOGIN_FORM_NOT_READY", "Login form changed");
    const handles: JSHandle[] = [form];
    try {
      const passHandle = await form.getProperty("password");
      handles.push(passHandle);
      const pass = passHandle.asElement();
      if (!pass) throw new BrowserError("LOGIN_FORM_NOT_READY", "No editable password field");
      const userHandle = await form.getProperty("usernameInput");
      handles.push(userHandle);
      const user = userHandle.asElement();
      const verify = () => {
        this.guard(win, params.actor, params.epoch);
        if (this.activeTab(win).page !== frame.page() || frameOriginOf(frame.url()) !== params.expectedOrigin) {
          throw new BrowserError("ORIGIN_MISMATCH", "Login page changed");
        }
      };
      verify();
      if (user && params.username) {
        await user.fill(params.username, { timeout: 3000 });
      }
      // Changing the identifier may replace or hide the password field.
      if (!await pass.evaluate(el => el instanceof HTMLInputElement && el.isConnected &&
          el.type === "password" && !el.readOnly && !el.disabled &&
          el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))) {
        throw new BrowserError("LOGIN_FORM_NOT_READY", "Login form changed");
      }
      verify();
      await pass.fill(params.password, { timeout: 3000 });
      if (params.submit) {
        verify();
        const navigation = frame.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 2500 }).catch(() => null);
        await pass.press("Enter", { timeout: 5000 });
        await navigation;
        await sleep(800);
      }
    } catch (err) {
      if (err instanceof BrowserError) throw err;
      // Playwright call logs may include fill arguments. Never forward them.
      throw new BrowserError("LOGIN_FORM_NOT_READY", "Check the login page before retrying");
    } finally {
      await Promise.all(handles.map(h => h.dispose().catch(() => undefined)));
    }
    win.lastActivityAt = Date.now();
    return { filled: true, url: frame.page()?.url() ?? "", title: await frame.page()?.title().catch(() => win.title) ?? win.title };
  }

  async fillOtp(params: {
    windowId: string;
    actor: "agent" | "user";
    epoch: number;
    expectedOrigin: string;
    selector?: string;
    code: string;
    submit?: boolean;
  }): Promise<Record<string, unknown>> {
    const win = this.getWindow(params.windowId);
    this.guard(win, params.actor, params.epoch);
    const frame = this.findFrameByOrigin(win, params.expectedOrigin);
    const code = String(params.code).replace(/[^0-9A-Za-z]/g, "").slice(0, 12); // NEVER log
    const selector = params.selector ?? (await frame.evaluate(detectOtpSelector).catch(() => null));
    if (!selector) throw new BrowserError("EXEC_ERROR", "no OTP field found in origin frame");
    await frame.fill(selector, code, { timeout: 5_000 });
    if (params.submit) {
      const page = frame.page();
      const navPromise = page
        ? page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 8_000 }).catch(() => null)
        : Promise.resolve(null);
      await frame.press(selector, "Enter").catch(() => undefined);
      await Promise.race([navPromise, sleep(2_500)]);
      await sleep(800);
    }
    win.lastActivityAt = Date.now();
    return { filled: true, url: frame.page()?.url() ?? "", title: await frame.page()?.title().catch(() => win.title) ?? win.title };
  }

  // -------------------------------------------------------------------------
  // Live View: CDP screencast (only while subscribers are attached)
  // -------------------------------------------------------------------------

  async subscribeStream(
    params: { windowId: string; quality?: number; maxWidth?: number; maxHeight?: number; everyNthFrame?: number },
    ctx: { push: Subscriber["push"]; onClose: (fn: () => void) => void },
  ): Promise<{ ok: true; subscribers: number }> {
    const win = this.getWindow(params.windowId);
    const id = ++this.subscriberSeq;
    win.subscribers.set(id, { sub: ctx, params });
    ctx.onClose(() => {
      win.subscribers.delete(id);
      void this.maybeStopScreencast(win);
    });
    if (win.subscribers.size === 1) {
      await this.startScreencast(win, params);
    }
    // Push an immediate initial JPEG frame so static pages paint on <canvas>
    // without waiting for the next compositor repaint.
    void this.pushInitialFrame(win, ctx, params.quality ?? 70);
    return { ok: true, subscribers: win.subscribers.size };
  }

  private async pushInitialFrame(win: WindowState, ctx: { push: Subscriber["push"] }, quality: number): Promise<void> {
    try {
      const tab = this.activeTab(win);
      const buf = await tab.page.screenshot({
        type: "jpeg",
        quality: Math.min(Math.max(quality, 30), 90),
        fullPage: false,
      });
      ctx.push("screencast_frame", win.id, {
        tabId: tab.id,
        format: "jpeg",
        dataBase64: buf.toString("base64"),
        width: this.cfg.viewportWidth ?? VIEWPORT_W,
        height: this.cfg.viewportHeight ?? VIEWPORT_H,
        ts: Date.now(),
      });
    } catch {
      /* best-effort initial frame */
    }
  }

  async unsubscribeStream(
    params: { windowId: string },
    ctx: { push: Subscriber["push"] },
  ): Promise<{ ok: true; subscribers: number }> {
    const win = this.getWindow(params.windowId);
    for (const [id, entry] of win.subscribers) {
      if (entry.sub.push === ctx.push) win.subscribers.delete(id);
    }
    await this.maybeStopScreencast(win);
    return { ok: true, subscribers: win.subscribers.size };
  }

  private async startScreencast(win: WindowState, params: StreamParams): Promise<void> {
    const tab = this.activeTab(win);
    const session = await tab.page.context().newCDPSession(tab.page);
    win.screencastSession = session;
    await session.send("Page.enable");
    session.on("Page.screencastFrame", (raw) => {
      const frame = raw as unknown as { data: string; sessionId: number; metadata?: { width?: number; height?: number } };
      void session.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => undefined);
      const data = {
        tabId: tab.id,
        format: "jpeg",
        dataBase64: frame.data,
        width: frame.metadata?.width ?? this.cfg.viewportWidth ?? VIEWPORT_W,
        height: frame.metadata?.height ?? this.cfg.viewportHeight ?? VIEWPORT_H,
        ts: Date.now(),
      };
      for (const { sub } of win.subscribers.values()) {
        sub.push("screencast_frame", win.id, data);
      }
    });
    await session.send("Page.startScreencast", {
      format: "jpeg",
      quality: Math.min(Math.max(params.quality ?? 70, 30), 90),
      maxWidth: params.maxWidth ?? this.cfg.viewportWidth ?? VIEWPORT_W,
      maxHeight: params.maxHeight ?? this.cfg.viewportHeight ?? VIEWPORT_H,
      everyNthFrame: Math.max(params.everyNthFrame ?? 2, 1),
    });
  }

  private async stopScreencast(win: WindowState): Promise<void> {
    const session = win.screencastSession;
    win.screencastSession = null;
    win.subscribers.clear();
    if (session) {
      await session.send("Page.stopScreencast").catch(() => undefined);
      await session.detach().catch(() => undefined);
    }
  }

  private async maybeStopScreencast(win: WindowState): Promise<void> {
    if (win.subscribers.size === 0) {
      const session = win.screencastSession;
      win.screencastSession = null;
      if (session) {
        await session.send("Page.stopScreencast").catch(() => undefined);
        await session.detach().catch(() => undefined);
      }
    }
  }

  private async retargetScreencast(win: WindowState): Promise<void> {
    if (win.subscribers.size === 0) return;
    const params = [...win.subscribers.values()][0]?.params ?? {};
    const session = win.screencastSession;
    win.screencastSession = null;
    if (session) {
      await session.send("Page.stopScreencast").catch(() => undefined);
      await session.detach().catch(() => undefined);
    }
    await this.startScreencast(win, params).catch(() => undefined);
  }

  // -------------------------------------------------------------------------
  // Live View input dispatch (user-controller only; never logged)
  // -------------------------------------------------------------------------

  private async withInputCdpSession<T>(win: WindowState, fn: (session: CDPSession) => Promise<T>): Promise<T> {
    if (win.screencastSession) {
      return await fn(win.screencastSession);
    }
    const tab = this.activeTab(win);
    const ephemeral = await tab.page.context().newCDPSession(tab.page);
    try {
      return await fn(ephemeral);
    } finally {
      await ephemeral.detach().catch(() => undefined);
    }
  }

  async dispatchMouse(params: {
    windowId: string;
    actor: "user";
    epoch: number;
    action: "move" | "down" | "up" | "wheel";
    x: number;
    y: number;
    button?: "left" | "middle" | "right";
    clickCount?: number;
    deltaX?: number;
    deltaY?: number;
    modifiers?: number;
  }): Promise<{ ok: true }> {
    const win = this.getWindow(params.windowId);
    this.guard(win, params.actor, params.epoch);
    const maxW = this.cfg.viewportWidth ?? VIEWPORT_W;
    const maxH = this.cfg.viewportHeight ?? VIEWPORT_H;
    const x = Math.max(0, Math.min(maxW, Math.round(Number(params.x) || 0)));
    const y = Math.max(0, Math.min(maxH, Math.round(Number(params.y) || 0)));
    const modifiers = Number(params.modifiers) || 0;
    const type =
      params.action === "move" ? "mouseMoved"
      : params.action === "down" ? "mousePressed"
      : params.action === "up" ? "mouseReleased"
      : "mouseWheel";
    await this.withInputCdpSession(win, (session) =>
      session.send("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        modifiers,
        button: params.action === "move" || params.action === "wheel" ? "none" : (params.button ?? "left"),
        clickCount: params.action === "down" || params.action === "up" ? (params.clickCount ?? 1) : 0,
        deltaX: params.deltaX ?? 0,
        deltaY: params.deltaY ?? 0,
      }),
    );
    win.lastActivityAt = Date.now();
    return { ok: true };
  }

  async dispatchKey(params: {
    windowId: string;
    actor: "user";
    epoch: number;
    action: "down" | "up" | "char";
    key: string;
    code?: string;
    text?: string;
    modifiers?: number;
  }): Promise<{ ok: true }> {
    const win = this.getWindow(params.windowId);
    this.guard(win, params.actor, params.epoch);
    const key = String(params.key ?? "").slice(0, 60);
    const code = typeof params.code === "string" ? params.code.slice(0, 60) : "";
    const modifiers = Number(params.modifiers) || 0;
    const vk = windowsVirtualKeyCodeFor(key, code);
    const type = params.action === "down" ? "keyDown" : params.action === "up" ? "keyUp" : "char";
    const text =
      params.action === "char"
        ? (params.text ?? "")
        : params.action === "down" && key === "Enter"
          ? "\r"
          : undefined;
    // Map common Ctrl/Cmd editing shortcuts explicitly so macOS Meta shortcuts work inside Linux Chromium.
    const commands =
      params.action === "down" && (modifiers & (2 | 4)) !== 0 && (modifiers & 1) === 0
        ? editingCommandsForShortcut(key)
        : undefined;
    await this.withInputCdpSession(win, (session) =>
      session.send("Input.dispatchKeyEvent", {
        type,
        key,
        code,
        text,
        unmodifiedText: text,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        modifiers,
        ...(commands ? { commands } : {}),
      }),
    );
    win.lastActivityAt = Date.now();
    return { ok: true };
  }

  async dispatchPaste(params: { windowId: string; actor: "user"; epoch: number; text: string }): Promise<{ ok: true }> {
    const win = this.getWindow(params.windowId);
    this.guard(win, params.actor, params.epoch);
    if (typeof params.text !== "string" || params.text.length > 8192) {
      throw new BrowserError("INVALID_PARAMS", "paste text must be ≤ 8192 chars");
    }
    await this.withInputCdpSession(win, (session) =>
      session.send("Input.insertText", { text: params.text }), // never logged
    );
    win.lastActivityAt = Date.now();
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Downloads & status
  // -------------------------------------------------------------------------

  readDownload(params: { downloadId: string; maxBytes?: number }): Record<string, unknown> {
    const meta = this.downloads.get(params.downloadId);
    if (!meta) throw new BrowserError("WINDOW_NOT_FOUND", `download not found: ${params.downloadId}`);
    const target = path.join(this.cfg.downloadsDir, path.basename(meta.storedName));
    const cap = Math.min(Math.max(params.maxBytes ?? 10 * 1024 * 1024, 1), this.cfg.maxDownloadBytes);
    const stat = fs.statSync(target);
    const size = Math.min(stat.size, cap);
    const fd = fs.openSync(target, "r");
    const buffer = Buffer.alloc(size);
    fs.readSync(fd, buffer, 0, size, 0);
    fs.closeSync(fd);
    return {
      downloadId: meta.id,
      filename: meta.filename,
      sizeBytes: stat.size,
      truncated: stat.size > size,
      dataBase64: buffer.toString("base64"),
    };
  }

  listDownloads(): DownloadMeta[] {
    return [...this.downloads.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  status(): Record<string, unknown> {
    const mem = readMemoryWatermarks();
    return {
      ready: true,
      chromiumRunning: this.chromiumRunning(),
      rendererSandboxed: this.rendererSandboxed(),
      openWindowsCount: this.windows.size,
      maxWindows: this.cfg.maxWindows,
      maxTabsPerWindow: this.cfg.maxTabsPerWindow,
      listeningPortsCount: countListeningSockets(),
      memoryCurrentBytes: mem.currentBytes,
      memoryMaxBytes: mem.maxBytes,
      profileDir: this.cfg.profileDir,
    };
  }

  /** Hard-watermark eviction: called by the manager sweep. */
  evictIfNeeded(): { evicted: string | null } {
    const mem = readMemoryWatermarks();
    if (mem.maxBytes === 0 || mem.usedRatio < this.cfg.memHardLimitRatio) return { evicted: null };
    const candidates = [...this.windows.values()]
      .filter((w) => w.controller !== "user" && Date.now() - w.lastActivityAt > EVICTION_IDLE_MS)
      .sort((a, b) => a.lastActivityAt - b.lastActivityAt);
    const victim = candidates[0];
    if (!victim) return { evicted: null };
    void this.closeWindow(victim.id).catch(() => undefined);
    return { evicted: victim.id };
  }
}

function frameOriginOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "null";
  }
}

// ---------------------------------------------------------------------------
// In-page scanning functions (evaluate()-serialized; must be self-contained)
// ---------------------------------------------------------------------------

interface ScannedElement {
  index: number;
  role: string;
  tag: string;
  text: string;
  placeholder: string;
  inputType: string;
  ariaLabel: string;
  href: string;
  checked: boolean;
  disabled: boolean;
  focused: boolean;
  submit: boolean;
  textLength?: number;
}

interface FrameSnapshot {
  elements: ScannedElement[];
  nodes: HTMLElement[];
}

function scanFrameElements(limit: number): FrameSnapshot {
  const INTERACTIVE = new Set([
    "a", "button", "input", "textarea", "select", "label", "summary", "option",
  ]);
  const ROLES = new Set(["button", "link", "textbox", "checkbox", "radio", "combobox", "menuitem", "tab", "switch", "searchbox"]);
  const out: ScannedElement[] = [];
  const els = document.querySelectorAll<HTMLElement>("a, button, input, textarea, select, label, summary, option, [role], [contenteditable='true'], [onclick]");
  const nodes: HTMLElement[] = [];
  for (const el of Array.from(els)) {
    if (out.length >= limit) break;
    const rect = el.getBoundingClientRect();
    const visible = rect.width > 0 && rect.height > 0 && rect.bottom >= 0 && rect.right >= 0 && rect.top <= (window.innerHeight + 200) && rect.left <= (window.innerWidth + 200);
    if (!visible) continue;
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role") ?? "";
    const interactive = INTERACTIVE.has(tag) || ROLES.has(role) || el.getAttribute("contenteditable") === "true" || el.hasAttribute("onclick");
    if (!interactive) continue;
    nodes.push(el);
    out.push({
      index: out.length,
      role: role || (tag === "a" ? "link" : tag === "button" ? "button" : tag === "input" ? "textbox" : ""),
      tag,
      text: el instanceof HTMLTextAreaElement ? "" : (el.innerText ?? el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 140),
      placeholder: el.getAttribute("placeholder") ?? "",
      inputType: el instanceof HTMLInputElement ? (el.getAttribute("type") ?? "text") : "",
      ariaLabel: el.getAttribute("aria-label") ?? "",
      href: el instanceof HTMLAnchorElement ? el.href : "",
      checked: el instanceof HTMLInputElement ? el.checked : false,
      disabled: el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true",
      focused: document.activeElement === el,
      submit: (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) && !!el.form && el.type === "submit",
      textLength: el instanceof HTMLTextAreaElement ? el.textLength : undefined,
    });
  }
  return { elements: out, nodes };
}

function frameSignals() {
  const inputs = Array.from(document.querySelectorAll<HTMLInputElement>("input"));
  const editable = inputs.filter(input =>
    !input.matches(":disabled, [readonly]") &&
    !input.closest('[inert], [aria-hidden="true"]') &&
    input.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    input.offsetWidth > 0 && input.offsetHeight > 0);
  const passwords = editable.filter(input => input.type === "password");
  const password = passwords.length === 1 ? passwords[0]! : null;
  const identifiers = editable.filter(input =>
    ["text", "email", "tel"].includes(input.type) && (!password || password.form === input.form));
  const usernameInput = identifiers.find(input =>
    input.type === "email" || /username|email|identifier|account|login|user/i.test(
      [input.autocomplete, input.name, input.id].join(" "))) ??
    (identifiers.length === 1 ? identifiers[0]! : null);
  const identifierOnly = !password && !!usernameInput && !passwords.length &&
    (inputs.some(input => input.type === "password") || usernameInput.autocomplete === "username");
  const labelFor = (el: Element | null): string => {
    if (!el) return "";
    const id = el.getAttribute("id");
    if (id) {
      const label = document.querySelector(`label[for="${CSS.escape(id)}"]`);
      if (label) return (label.textContent ?? "").trim().slice(0, 80);
    }
    const parent = el.closest("label");
    if (parent) return (parent.textContent ?? "").trim().slice(0, 80);
    return (el.getAttribute("placeholder") ?? "").slice(0, 80) || (el.getAttribute("aria-label") ?? "").slice(0, 80);
  };
  const selectorFor = (el: Element | null): string => {
    if (!el) return "";
    const type = el.getAttribute("type");
    const name = el.getAttribute("name");
    if (el.id) return `#${CSS.escape(el.id)}`;
    if (name) return `input[name="${CSS.escape(name)}"]`;
    if (type) return `input[type="${type}"]`;
    return "input";
  };
  const otp = editable.find(input => input.type !== "password" && input.matches(
    'input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[maxlength="6"], input[maxlength="8"]',
  )) ?? null;
  let captcha = false;
  let captchaProvider = "";
  const iframes = Array.from(document.querySelectorAll("iframe"));
  for (const frame of iframes) {
    const src = (frame.getAttribute("src") ?? "").toLowerCase();
    const rect = frame.getBoundingClientRect();
    const visible = rect.width > 50 && rect.height > 40 && rect.bottom > 0 && rect.right > 0;
    if (!visible) continue;
    for (const [marker, provider] of [
      ["recaptcha", "recaptcha"],
      ["hcaptcha", "hcaptcha"],
      ["challenges.cloudflare.com", "turnstile"],
      ["geetest", "geetest"],
    ] as const) {
      if (src.includes(marker)) {
        captcha = true;
        captchaProvider = provider;
      }
    }
  }
  if (!captcha) {
    const el = document.querySelector<HTMLElement>("[class*='captcha' i], [id*='captcha' i]");
    if (el) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 50 && rect.height > 40) {
        captcha = true;
        captchaProvider = "unknown";
      }
    }
  }
  const signals = {
    password: !!password,
    identifierOnly,
    ambiguousPassword: passwords.length > 1,
    usernameLabel: labelFor(usernameInput),
    passwordLabel: labelFor(password),
    usernameSelector: selectorFor(usernameInput),
    passwordSelector: selectorFor(password),
    otp: !!otp,
    otpSelector: selectorFor(otp),
    captcha,
    captchaProvider,
  };
  return { signals, password, usernameInput };
}

function detectOtpSelector(): string | null {
  const otp = document.querySelector<HTMLInputElement>(
    'input[autocomplete="one-time-code"], input[name*="otp" i], input[id*="otp" i], input[maxlength="6"], input[maxlength="8"]',
  );
  if (!otp) return null;
  if (otp.id) return `#${CSS.escape(otp.id)}`;
  const name = otp.getAttribute("name");
  if (name) return `input[name="${CSS.escape(name)}"]`;
  return "input[maxlength='6']";
}

const SPECIAL_VIRTUAL_KEY_CODES: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Pause: 19,
  CapsLock: 20,
  Escape: 27,
  " ": 32,
  Space: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  Meta: 91,
  ContextMenu: 93,
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
};

/** Maps DOM key/code to Chromium CDP `windowsVirtualKeyCode` so editing & navigation keys work natively. */
export function windowsVirtualKeyCodeFor(key: string, code = ""): number {
  if (SPECIAL_VIRTUAL_KEY_CODES[key] !== undefined) {
    return SPECIAL_VIRTUAL_KEY_CODES[key]!;
  }
  if (code === "Space") return 32;
  if (key.length === 1) {
    const upper = key.toUpperCase().charCodeAt(0);
    if ((upper >= 65 && upper <= 90) || (upper >= 48 && upper <= 57)) {
      return upper;
    }
  }
  if (/^Key([A-Z])$/.test(code)) {
    return code.charCodeAt(3);
  }
  if (/^Digit([0-9])$/.test(code)) {
    return code.charCodeAt(5);
  }
  return 0;
}

export function editingCommandsForShortcut(key: string): string[] | undefined {
  switch (key.toLowerCase()) {
    case "a":
      return ["selectAll"];
    case "c":
      return ["copy"];
    case "x":
      return ["cut"];
    case "z":
      return ["undo"];
    case "y":
      return ["redo"];
    default:
      return undefined;
  }
}
