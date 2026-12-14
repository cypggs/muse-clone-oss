// Muse Clone control plane entrypoint.

import { loadConfig } from "./config.js";
import { buildApp } from "./app.js";

const config = loadConfig();
const { app, db, scheduler, browser, browserRpc } = buildApp(config);

scheduler.start();

app
  .listen({ host: config.host, port: config.port })
  .then((address) => {
    console.log(`[control-plane] listening on ${address}`);
    console.log(
      `[control-plane] sandbox UDS: ${config.execdSock} | model: ${config.deepseekModel} | db: ${config.dbPath}`,
    );
  })
  .catch((err) => {
    console.error("[control-plane] failed to start:", err);
    process.exit(1);
  });

async function shutdown(signal: string): Promise<void> {
  console.log(`[control-plane] ${signal} received, shutting down`);
  scheduler.stop();
  try {
    await app.close();
  } finally {
    browser.stop();
    browserRpc.close();
    db.close();
    process.exit(0);
  }
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
