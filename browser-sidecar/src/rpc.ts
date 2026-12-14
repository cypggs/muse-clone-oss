// UDS NDJSON RPC server (shared/BROWSER_CONTRACTS.md Part K envelope):
//   request  { "id": "...", "method": "...", "params": {...} }
//   response { "id": "...", "ok": true, "result": {...} }
//        or  { "id": "...", "ok": false, "error": { "code", "message" } }
//   push     { "event": "...", "windowId": "...", "data": {...} } (no id)
//
// One listening Unix socket, mode 0660, strict per-line cap (4 MiB default),
// sequential request processing per connection. Zero TCP/UDP.

import fs from "node:fs";
import net from "node:net";
import { log } from "./log.js";

export interface RpcErrorShape {
  code: string;
  message: string;
}

export type RpcMethod = (params: Record<string, unknown>, ctx: RpcContext) => Promise<unknown>;

export interface RpcContext {
  /** Push a server event to this connection. */
  push: (event: string, windowId: string, data: Record<string, unknown>) => void;
  /** Called when the connection closes. */
  onClose: (listener: () => void) => void;
  isClosed: () => boolean;
}

export interface RpcServerOptions {
  socketPath: string;
  maxLineBytes: number;
  methods: Map<string, RpcMethod>;
  /** Invoked once per accepted connection (broadcast registry, cleanup). */
  onConnection?: (ctx: RpcContext) => void;
  /** Invoked when any client connection closes. */
  onConnectionClosed?: () => void;
}

export class BrowserError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BrowserError";
  }
}

export function toErrorShape(err: unknown): RpcErrorShape {
  if (err instanceof BrowserError) return { code: err.code, message: err.message };
  if (err instanceof Error && (err as Error & { code?: string }).code === "SSRF_BLOCKED") {
    return { code: "SSRF_BLOCKED", message: err.message.slice(0, 500) };
  }
  if (err instanceof Error) return { code: "EXEC_ERROR", message: err.message.slice(0, 500) };
  return { code: "EXEC_ERROR", message: String(err).slice(0, 500) };
}

interface ClientState {
  socket: net.Socket;
  push: RpcContext["push"];
  closeListeners: Array<() => void>;
  closed: boolean;
}

export function startRpcServer(opts: RpcServerOptions): net.Server {
  fs.mkdirSync(path2dir(opts.socketPath), { recursive: true, mode: 0o770 });
  try {
    fs.unlinkSync(opts.socketPath);
  } catch {
    /* not present */
  }

  // Manual connection tracking (net.Server has no closeAllConnections).
  const liveSockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    liveSockets.add(socket);
    socket.on("close", () => liveSockets.delete(socket));
    const state: ClientState = {
      socket,
      closed: false,
      closeListeners: [],
      push: (event, windowId, data) => {
        if (state.closed) return;
        try {
          socket.write(JSON.stringify({ event, windowId, data }) + "\n");
        } catch {
          state.closed = true;
        }
      },
    };
    opts.onConnection?.({
      push: state.push,
      onClose: (fn) => state.closeListeners.push(fn),
      isClosed: () => state.closed,
    });
    socket.on("close", () => {
      if (state.closed) return;
      state.closed = true;
      for (const fn of state.closeListeners.splice(0)) {
        try {
          fn();
        } catch {
          /* listener cleanup is best-effort */
        }
      }
      opts.onConnectionClosed?.();
    });
    socket.on("error", () => {
      state.closed = true;
    });

    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf-8");
      if (buffer.length > opts.maxLineBytes * 2) {
        // Pathological client — refuse before memory balloons.
        state.push = () => undefined;
        socket.end(JSON.stringify({ id: "", ok: false, error: { code: "EXEC_ERROR", message: "line too long" } }) + "\n");
        socket.destroy();
        return;
      }
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.length > opts.maxLineBytes) {
          socket.write(
            JSON.stringify({ id: "", ok: false, error: { code: "EXEC_ERROR", message: "line exceeds 4 MiB cap" } }) + "\n",
          );
          continue;
        }
        if (!line.trim()) continue;
        void handleLine(line, opts, state);
      }
    });
  });

  // 0660 capability wall: control-plane group dials in, others cannot.
  const oldUmask = process.umask(0o117);
  server.listen(opts.socketPath, () => {
    process.umask(oldUmask);
    try {
      fs.chmodSync(opts.socketPath, 0o660);
    } catch {
      /* best-effort */
    }
    log.info("uds-listening", { socket: opts.socketPath, mode: "0660" });
  });
  // Restore umask even if listen threw synchronously.
  setImmediate(() => process.umask(oldUmask));
  // Polyfill http.Server-style connection teardown for graceful shutdown.
  (server as unknown as { closeAllConnections: () => void }).closeAllConnections = () => {
    for (const socket of liveSockets) socket.destroy();
  };
  return server;
}

async function handleLine(line: string, opts: RpcServerOptions, state: ClientState): Promise<void> {
  let request: { id?: unknown; method?: unknown; params?: unknown };
  try {
    request = JSON.parse(line) as typeof request;
  } catch {
    state.push("error", "", { note: "ignored malformed request line" });
    return;
  }
  const id = typeof request.id === "string" ? request.id : "";
  const method = typeof request.method === "string" ? request.method : "";
  const params = request.params ?? {};
  if (!id || !method || typeof params !== "object" || params === null) {
    writeResponse(state, { id, ok: false, error: { code: "INVALID_PARAMS", message: "request needs id/method/params" } });
    return;
  }
  const handler = opts.methods.get(method);
  if (!handler) {
    writeResponse(state, { id, ok: false, error: { code: "INVALID_PARAMS", message: `unknown method: ${method}` } });
    return;
  }
  const ctx: RpcContext = {
    push: state.push,
    onClose: (fn) => state.closeListeners.push(fn),
    isClosed: () => state.closed,
  };
  try {
    const result = (await handler(params as Record<string, unknown>, ctx)) ?? {};
    writeResponse(state, { id, ok: true, result: result as Record<string, unknown> });
  } catch (err) {
    writeResponse(state, { id, ok: false, error: toErrorShape(err) });
  }
}

function writeResponse(
  state: ClientState,
  response: { id: string; ok: boolean; result?: Record<string, unknown>; error?: RpcErrorShape },
): void {
  if (state.closed) return;
  try {
    state.socket.write(JSON.stringify(response) + "\n");
  } catch {
    state.closed = true;
  }
}

function path2dir(p: string): string {
  const idx = p.lastIndexOf("/");
  return idx <= 0 ? "/" : p.slice(0, idx);
}
