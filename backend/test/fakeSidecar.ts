// Minimal in-memory fake of the browser sidecar UDS protocol (Part K),
// enforcing the same controller/epoch mutex semantics as the real sidecar.
// Lets control-plane integration tests run without Chromium.

import net from "node:net";
import fs from "node:fs";
import path from "node:path";

interface FakeWindow {
  id: string;
  profileName: string;
  controller: "idle" | "agent" | "user";
  controlEpoch: number;
  controllerSessionId: string | null;
  currentUrl: string;
  title: string;
  tabs: Array<{ id: string; title: string; url: string; active: boolean }>;
  activeTabId: string | null;
  passwordField: boolean; // test hook: pretend page has a password input
}

export interface FakeSidecar {
  socketPath: string;
  windows: Map<string, FakeWindow>;
  close(): void;
  lastFillCredentials: { expectedOrigin: string; username: string; password: string } | null;
  dispatched: Array<{ method: string; params: Record<string, unknown> }>;
}

export function startFakeSidecar(socketPath: string): FakeSidecar {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  try {
    fs.unlinkSync(socketPath);
  } catch {
    /* absent */
  }
  const windows = new Map<string, FakeWindow>();
  const state: FakeSidecar = {
    socketPath,
    windows,
    lastFillCredentials: null,
    dispatched: [],
    close() {
      server.close();
      for (const s of sockets) s.destroy();
    },
  };
  const sockets = new Set<net.Socket>();

  const err = (code: string, message: string) => ({ code, message });
  const getWin = (id: string) => {
    const w = windows.get(id);
    if (!w) throw Object.assign(new Error(`window not found: ${id}`), { rpcError: err("WINDOW_NOT_FOUND", "window not found") });
    return w;
  };
  const guard = (w: FakeWindow, actor: unknown, epoch: unknown) => {
    if (actor !== w.controller || epoch !== w.controlEpoch) {
      throw Object.assign(new Error("CONTROLLER_CONFLICT"), { rpcError: err("CONTROLLER_CONFLICT", "actor/epoch mismatch") });
    }
  };

  const methods: Record<string, (p: Record<string, unknown>) => Record<string, unknown>> = {
    status: () => ({
      ready: true,
      chromiumRunning: windows.size > 0,
      rendererSandboxed: true,
      openWindowsCount: windows.size,
      maxWindows: 2,
      maxTabsPerWindow: 3,
      listeningPortsCount: 0,
      memoryCurrentBytes: 100 * 1024 * 1024,
      memoryMaxBytes: 900 * 1024 * 1024,
      profileDir: "/tmp/fake-profile",
    }),
    open_window: (p) => {
      const id = String(p["windowId"]);
      const tabId = `tab-${windows.size + 1}`;
      const w: FakeWindow = {
        id,
        profileName: String(p["profileName"] ?? "default"),
        controller: "idle",
        controlEpoch: 1,
        controllerSessionId: null,
        currentUrl: String(p["startUrl"] ?? "about:blank"),
        title: "",
        tabs: [{ id: tabId, title: "", url: String(p["startUrl"] ?? "about:blank"), active: true }],
        activeTabId: tabId,
        passwordField: String(p["startUrl"] ?? "").includes("login"),
      };
      windows.set(id, w);
      return {
        window: {
          id: w.id,
          profileName: w.profileName,
          controller: w.controller,
          controlEpoch: w.controlEpoch,
          currentUrl: w.currentUrl,
          hostname: "",
          title: w.title,
          tabs: w.tabs,
          activeTabId: w.activeTabId,
        },
      };
    },
    close_window: (p) => {
      getWin(String(p["windowId"]));
      windows.delete(String(p["windowId"]));
      return { ok: true };
    },
    set_controller: (p) => {
      const w = getWin(String(p["windowId"]));
      w.controller = p["controller"] as FakeWindow["controller"];
      w.controlEpoch += 1;
      w.controllerSessionId = w.controller === "user" ? (String(p["sessionId"] ?? "") || null) : null;
      return { controller: w.controller, controlEpoch: w.controlEpoch };
    },
    navigate: (p) => {
      const w = getWin(String(p["windowId"]));
      guard(w, p["actor"], p["epoch"]);
      if (p["action"] === "goto") w.currentUrl = String(p["url"]);
      w.passwordField = w.currentUrl.includes("login");
      w.title = "Fake page";
      w.tabs = w.tabs.map((t) => (t.id === w.activeTabId ? { ...t, url: w.currentUrl, title: w.title } : t));
      return {
        url: w.currentUrl,
        title: w.title,
        origin: safeOrigin(w.currentUrl),
        tabs: w.tabs,
        activeTabId: w.activeTabId,
      };
    },
    observe: (p) => {
      const w = getWin(String(p["windowId"]));
      const signals: Record<string, unknown> = {
        hasPasswordInput: w.passwordField,
        identifierOnly: w.currentUrl.endsWith("/identifier"),
        hasOtpInput: false,
        captchaDetected: false,
        captchaProvider: null,
        httpBasicAuth: false,
      };
      if (w.passwordField) signals.passwordFrameOrigin = safeOrigin(w.currentUrl);
      return {
        url: w.currentUrl,
        title: w.title,
        origin: safeOrigin(w.currentUrl),
        tabs: w.tabs,
        activeTabId: w.activeTabId,
        elements: [],
        textExcerpt: "",
        lastDialog: null,
        signals,
      };
    },
    click: (p) => {
      const w = getWin(String(p["windowId"]));
      guard(w, p["actor"], p["epoch"]);
      state.dispatched.push({ method: "click", params: p });
      return { ok: true, url: w.currentUrl, title: w.title };
    },
    type: (p) => {
      const w = getWin(String(p["windowId"]));
      guard(w, p["actor"], p["epoch"]);
      if (w.passwordField && p["selector"] === 'input[type="password"]') {
        throw Object.assign(new Error("PASSWORD_FIELD_BLOCKED"), { rpcError: err("PASSWORD_FIELD_BLOCKED", "use fill_credentials") });
      }
      return { ok: true };
    },
    scroll: (p) => {
      const w = getWin(String(p["windowId"]));
      guard(w, p["actor"], p["epoch"]);
      return { ok: true };
    },
    wait: () => ({ ok: true }),
    press_key: (p) => {
      const w = getWin(String(p["windowId"]));
      guard(w, p["actor"], p["epoch"]);
      return { ok: true };
    },
    tabs: (p) => {
      const w = getWin(String(p["windowId"]));
      guard(w, p["actor"], p["epoch"]);
      return { tabs: w.tabs, activeTabId: w.activeTabId };
    },
    extract_text: (p) => {
      const w = getWin(String(p["windowId"]));
      return { url: w.currentUrl, title: w.title, text: "fake text" };
    },
    screenshot: (p) => {
      const w = getWin(String(p["windowId"]));
      return {
        tabId: w.activeTabId,
        format: "jpeg",
        dataBase64: Buffer.from("fake-jpeg-bytes").toString("base64"),
        width: 1280,
        height: 800,
        url: w.currentUrl,
        title: w.title,
      };
    },
    fill_credentials: (p) => {
      const w = getWin(String(p["windowId"]));
      guard(w, p["actor"], p["epoch"]);
      const expectedOrigin = String(p["expectedOrigin"]);
      if (safeOrigin(w.currentUrl) !== expectedOrigin) {
        throw Object.assign(new Error("ORIGIN_MISMATCH"), { rpcError: err("ORIGIN_MISMATCH", "no frame with origin") });
      }
      if (!w.passwordField) {
        throw Object.assign(new Error("Not ready"), {
          rpcError: err("LOGIN_FORM_NOT_READY", "Simulated private Playwright trace: " + String(p["password"])),
        });
      }
      state.lastFillCredentials = {
        expectedOrigin,
        username: String(p["username"]),
        password: String(p["password"]),
      };
      // Simulate login submission moving past the password wall.
      w.passwordField = false;
      w.currentUrl = `${expectedOrigin}/dashboard`;
      return { filled: true, url: w.currentUrl, title: w.title };
    },
    fill_otp: (p) => {
      const w = getWin(String(p["windowId"]));
      guard(w, p["actor"], p["epoch"]);
      return { filled: true, url: w.currentUrl, title: w.title };
    },
    subscribe_stream: (p) => {
      getWin(String(p["windowId"]));
      return { ok: true, subscribers: 1 };
    },
    unsubscribe_stream: (p) => {
      getWin(String(p["windowId"]));
      return { ok: true, subscribers: 0 };
    },
    dispatch_mouse: (p) => {
      const w = getWin(String(p["windowId"]));
      guard(w, p["actor"], p["epoch"]);
      state.dispatched.push({ method: "dispatch_mouse", params: { x: p["x"], y: p["y"] } });
      return { ok: true };
    },
    dispatch_key: (p) => {
      const w = getWin(String(p["windowId"]));
      guard(w, p["actor"], p["epoch"]);
      return { ok: true };
    },
    dispatch_paste: (p) => {
      const w = getWin(String(p["windowId"]));
      guard(w, p["actor"], p["epoch"]);
      return { ok: true };
    },
    read_download: () => ({
      downloadId: "dl-1",
      filename: "file.txt",
      sizeBytes: 4,
      truncated: false,
      dataBase64: Buffer.from("data").toString("base64"),
    }),
  };

  const safeWrite = (socket: net.Socket, payload: string) => {
    if (!socket.destroyed && socket.writable) {
      socket.write(payload);
    }
  };

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {
      sockets.delete(socket);
    });
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        let req: { id?: string; method?: string; params?: Record<string, unknown> };
        try {
          req = JSON.parse(line) as typeof req;
        } catch {
          continue;
        }
        const { id, method, params } = req;
        const handler = methods[method ?? ""];
        if (!handler) {
          safeWrite(socket, JSON.stringify({ id, ok: false, error: { code: "INVALID_PARAMS", message: "unknown method" } }) + "\n");
          continue;
        }
        try {
          const result = handler(params ?? {});
          safeWrite(socket, JSON.stringify({ id, ok: true, result }) + "\n");
        } catch (e) {
          const rpcError = (e as { rpcError?: { code: string; message: string } }).rpcError ?? {
            code: "EXEC_ERROR",
            message: (e as Error).message,
          };
          safeWrite(socket, JSON.stringify({ id, ok: false, error: rpcError }) + "\n");
        }
      }
    });
  });
  server.listen(socketPath);
  fs.chmodSync(socketPath, 0o660);
  return state;
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "null";
  }
}
