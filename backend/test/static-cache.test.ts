// Phase 3 (CAS-201) static hosting cache headers:
//   index.html + SPA fallback -> no-cache, no-store, must-revalidate
//   hashed /assets/*          -> public, max-age=31536000, immutable

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createMockLlm } from "../src/llm.js";
import { makeTempConfig, login, type TempEnv } from "./helpers.js";

let env: TempEnv;
let app: FastifyInstance;
let baseUrl = "";
let cookie = "";

before(async () => {
  env = makeTempConfig();
  const dist = path.join(env.root, "dist");
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), "<html><body>spa</body></html>");
  fs.writeFileSync(path.join(dist, "assets", "app-a1b2c3.js"), "console.log(1)");
  const handle = buildApp(
    { ...env.config, frontendDistDir: dist },
    { llm: createMockLlm(() => ({ content: "ok" })) },
  );
  app = handle.app;
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  baseUrl = address;
  cookie = await login(baseUrl);
});

after(async () => {
  await app.close();
  env.cleanup();
});

test("index.html is served with no-cache headers", async () => {
  const res = await fetch(`${baseUrl}/`, { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-cache, no-store, must-revalidate");
});

test("SPA fallback serves index.html with no-cache headers", async () => {
  const res = await fetch(`${baseUrl}/some/deep/route`, { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-cache, no-store, must-revalidate");
});

test("hashed /assets/* is served immutable", async () => {
  const res = await fetch(`${baseUrl}/assets/app-a1b2c3.js`, { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "public, max-age=31536000, immutable");
});

test("unknown asset outside /assets gets no immutable header", async () => {
  const res = await fetch(`${baseUrl}/favicon.ico`, { headers: { cookie } });
  // Falls back to index.html (SPA) -> no-cache, never immutable.
  assert.equal(res.headers.get("cache-control"), "no-cache, no-store, must-revalidate");
});
