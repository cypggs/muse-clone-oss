// Control Plane -> Browser Sidecar UDS NDJSON client (Part K consumer).
//   * One persistent connection with request-id multiplexing.
//   * Server-pushed events (screencast_frame / window_updated /
//     window_closed / download_completed) routed to registered handlers.
//   * 4 MiB max line cap + strict shape validation — sidecar output is
//     UNTRUSTED and must never crash or confuse the control plane.
//   * Automatic reconnect with backoff; availability surfaced as
//     sidecarReady for graceful Phase 1-style degradation.

import net from "node:net";
import { log } from "./log.js";

export class BrowserSidecarError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BrowserSidecarError";
  }
}

export interface SidecarEvent {
  event: string;
  windowId: string;
  data: Record<string, unknown>;
}

export type SidecarEventHandler = (ev: SidecarEvent) => void;

const MAX_LINE = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;

let seq = 0;

export class BrowserRpc {
  private socket: net.Socket | null = null;
  private connecting: Promise<void> | null = null;
  private buffer = "";
  private pending = new Map<string, { resolve: (v: never) => void; reject: (e: unknown) => void; timer: NodeJS.Timeout }>();
  private eventHandlers = new Set<SidecarEventHandler>();
  private deliberatelyClosed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(private socketPath: string) {}

  onEvent(handler: SidecarEventHandler): () => void {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  /** Fire-and-forget event emission (used before connection exists). */
  private emit(ev: SidecarEvent): void {
    for (const h of this.eventHandlers) {
      try {
        h(ev);
      } catch (err) {
        log.error("browser-event-handler-error", { message: (err as Error).message });
      }
    }
  }

  get connected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  async connect(): Promise<void> {
    if (this.deliberatelyClosed) {
      throw new BrowserSidecarError("SIDECAR_UNAVAILABLE", "browser RPC client closed");
    }
    if (this.connected) return;
    this.connecting ??= this.openSocket().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private openSocket(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.socketPath);
      const onError = (err: Error) => {
        cleanup();
        reject(new BrowserSidecarError("SIDECAR_UNAVAILABLE", `cannot reach browser sidecar: ${err.message}`));
      };
      const onConnect = () => {
        cleanup();
        this.socket = socket;
        this.buffer = "";
        log.info("browser-sidecar-connected", { socket: this.socketPath });
        this.emit({ event: "_connected", windowId: "", data: {} });
        resolve();
      };
      const cleanup = () => {
        socket.off("error", onError);
        socket.off("connect", onConnect);
      };
      socket.on("connect", onConnect);
      socket.on("error", onError);
      socket.on("data", (chunk) => this.onData(chunk));
      socket.on("close", () => this.onClose());
      socket.on("error", () => undefined); // swallow post-connect errors
    });
  }

  private onClose(): void {
    if (this.socket) {
      this.socket = null;
      this.failAllPending(new BrowserSidecarError("SIDECAR_UNAVAILABLE", "browser sidecar connection closed"));
      this.emit({ event: "_disconnected", windowId: "", data: {} });
      if (!this.deliberatelyClosed) this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => {
        this.scheduleReconnect();
      });
    }, 2_000);
    this.reconnectTimer.unref();
  }

  private failAllPending(err: unknown): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString("utf-8");
    if (this.buffer.length > MAX_LINE * 2) {
      log.error("browser-sidecar-line-flood", {});
      this.socket?.destroy();
      return;
    }
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (!line.trim()) continue;
      if (line.length > MAX_LINE) {
        log.error("browser-sidecar-oversized-line", { bytes: line.length });
        continue;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue; // untrusted: skip malformed lines
      }
      if (typeof msg["id"] === "string" && "ok" in msg) {
        const p = this.pending.get(msg["id"]);
        if (p) {
          this.pending.delete(msg["id"]);
          clearTimeout(p.timer);
          if (msg["ok"] === true) {
            p.resolve((msg["result"] ?? {}) as never);
          } else {
            const err = (msg["error"] ?? {}) as { code?: string; message?: string };
            p.reject(new BrowserSidecarError(err.code ?? "EXEC_ERROR", (err.message ?? "sidecar error").slice(0, 300)));
          }
        }
      } else if (typeof msg["event"] === "string") {
        this.emit({
          event: msg["event"],
          windowId: typeof msg["windowId"] === "string" ? msg["windowId"] : "",
          data: (msg["data"] ?? {}) as Record<string, unknown>,
        });
      }
    }
  }

  async call<T = Record<string, unknown>>(method: string, params: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    await this.connect().catch((err) => {
      throw new BrowserSidecarError("SIDECAR_UNAVAILABLE", (err as Error).message);
    });
    seq += 1;
    const id = `cp-${process.pid}-${Date.now()}-${seq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BrowserSidecarError("SIDECAR_UNAVAILABLE", `sidecar RPC ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: never) => void,
        reject,
        timer,
      });
      try {
        this.socket!.write(JSON.stringify({ id, method, params }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /** Fire-and-forget connect attempt; returns sidecar readiness. */
  async ping(): Promise<boolean> {
    try {
      await this.connect();
      const st = await this.call<Record<string, unknown>>("status", {}, 5_000);
      return st["ready"] === true;
    } catch {
      return false;
    }
  }

  close(): void {
    this.deliberatelyClosed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.failAllPending(new BrowserSidecarError("SIDECAR_UNAVAILABLE", "browser RPC client closed"));
    this.socket?.destroy();
    this.socket = null;
  }
}

export function createBrowserRpc(socketPath: string): BrowserRpc {
  return new BrowserRpc(socketPath);
}
