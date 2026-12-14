// muse-browser sidecar entrypoint: UDS RPC server (Part K) + lazy Chromium.
// ZERO TCP/UDP listeners; the only capability surface is the 0660 socket.

import { BrowserManager } from "./browser.js";
import { loadConfig } from "./config.js";
import { log } from "./log.js";
import { createRpcMethods } from "./methods.js";
import { startRpcServer, type RpcContext } from "./rpc.js";

const cfg = loadConfig();
const manager = new BrowserManager(cfg);

// Broadcast registry: events go to every attached control-plane connection.
const connections = new Set<RpcContext["push"]>();
manager.setBroadcast((event, windowId, data) => {
  for (const push of connections) {
    push(event, windowId, data);
  }
});

const methods = createRpcMethods(manager);

const server = startRpcServer({
  socketPath: cfg.sockPath,
  maxLineBytes: cfg.maxLineBytes,
  methods,
  onConnection: (ctx) => {
    connections.add(ctx.push);
    ctx.onClose(() => connections.delete(ctx.push));
  },
  onConnectionClosed: () => undefined,
});

// Memory hard-watermark sweep every 15s.
const sweep = setInterval(() => {
  manager.evictIfNeeded();
}, 15_000);
sweep.unref();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info("shutdown", { signal });
  clearInterval(sweep);
  try {
    await manager.shutdown();
  } finally {
    (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3_000).unref();
  }
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

log.info("muse-browser sidecar ready", {
  socket: cfg.sockPath,
  maxWindows: cfg.maxWindows,
  maxTabsPerWindow: cfg.maxTabsPerWindow,
});
