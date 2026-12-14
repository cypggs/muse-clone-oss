// Auth Gate tests (CONTRACTS Part A): global 401 gate, scrypt login/logout,
// per-IP rate limiting (429), session revocation via Devices.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { makeTempConfig, login, TEST_PASSWORD, type TempEnv } from "./helpers.js";

let env: TempEnv;
let app: FastifyInstance;
let baseUrl = "";

before(async () => {
  env = makeTempConfig();
  const handle = buildApp(env.config, {});
  app = handle.app;
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  baseUrl = address;
});

after(async () => {
  await app.close();
  env.cleanup();
});

test("public endpoints are reachable without a session", async () => {
  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  const body = (await health.json()) as { ok: boolean; service: string };
  assert.equal(body.ok, true);
  assert.equal(body.service, "muse-control-plane");

  const status = await fetch(`${baseUrl}/api/auth/status`);
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { authenticated: false });
});

test("every protected /api/* endpoint returns 401 without a session", async () => {
  for (const path of ["/api/chats", "/api/activities", "/api/approvals", "/api/tasks", "/api/settings", "/api/memory", "/api/sandbox/info", "/api/data/export"]) {
    const res = await fetch(`${baseUrl}${path}`);
    assert.equal(res.status, 401, `${path} should be 401, got ${res.status}`);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "Unauthorized");
  }
  const post = await fetch(`${baseUrl}/api/chats`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(post.status, 401);
  const logout = await fetch(`${baseUrl}/api/auth/logout`, { method: "POST" });
  assert.equal(logout.status, 401);

  // Percent-encoding, case, and double-slash bypass resistance (Opus 5.5 audit)
  for (const bypassPath of [
    "/%61pi/chats",
    "/a%70i/chats",
    "/%61pi/sandbox/info",
    "/%61pi/settings",
    "/%61pi/memory",
    "/%61pi/data/export",
    "/%2561pi/chats",
    "//api/chats",
    "/API/chats",
    "/api/%63hats",
  ]) {
    const res = await fetch(`${baseUrl}${bypassPath}`);
    assert.equal(res.status, 401, `${bypassPath} must be 401, got ${res.status}`);
  }
  const badPct = await fetch(`${baseUrl}/%ZZpi/chats`);
  assert.equal(badPct.status, 400);
});

test("wrong password -> 401; correct scrypt password -> cookie session", async () => {
  const bad = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "not-the-password" }),
  });
  assert.equal(bad.status, 401);
  assert.deepEqual(await bad.json(), { error: "Invalid password" });

  const good = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: TEST_PASSWORD }),
  });
  assert.equal(good.status, 200);
  const setCookie = good.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /muse_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Path=\//);
  const body = (await good.json()) as { ok: boolean; authenticated: boolean };
  assert.deepEqual(body, { ok: true, authenticated: true });

  const status = await fetch(`${baseUrl}/api/auth/status`, { headers: { cookie: setCookie.split(";")[0] } });
  const statusBody = (await status.json()) as { authenticated: boolean; agentName?: string };
  assert.equal(statusBody.authenticated, true);
  assert.equal(statusBody.agentName, "muse");

  // cookie is signed: tampering must fail
  const tampered = setCookie.split(";")[0] + "x";
  const tamperedStatus = await fetch(`${baseUrl}/api/auth/status`, { headers: { cookie: tampered } });
  assert.deepEqual(await tamperedStatus.json(), { authenticated: false });
});


test("logout revokes the session server-side (instant invalidation)", async () => {
  const cookie = await login(baseUrl);
  const authed = await fetch(`${baseUrl}/api/chats`, { headers: { cookie } });
  assert.equal(authed.status, 200);

  const out = await fetch(`${baseUrl}/api/auth/logout`, { method: "POST", headers: { cookie } });
  assert.equal(out.status, 200);
  const clearCookie = out.headers.get("set-cookie") ?? "";
  assert.match(clearCookie, /Max-Age=0/);

  const after1 = await fetch(`${baseUrl}/api/chats`, { headers: { cookie } });
  assert.equal(after1.status, 401);
});

test("Devices list + single-session revocation", async () => {
  const cookieA = await login(baseUrl);
  const cookieB = await login(baseUrl);

  const settings = await fetch(`${baseUrl}/api/settings`, { headers: { cookie: cookieA } });
  const body = (await settings.json()) as {
    devices: Array<{ id: string; current: boolean; lastActiveAt: string }>;
  };
  assert.ok(body.devices.length >= 2, "two sessions should be listed");
  const current = body.devices.find((d) => d.current);
  assert.ok(current, "current session flagged");
  const other = body.devices.find((d) => !d.current);
  assert.ok(other, "other session listed");

  // revoke the other session
  const revoke = await fetch(`${baseUrl}/api/settings/devices/${other!.id}`, {
    method: "DELETE",
    headers: { cookie: cookieA },
  });
  assert.equal(revoke.status, 200);

  const revoked = await fetch(`${baseUrl}/api/chats`, { headers: { cookie: cookieB } });
  assert.equal(revoked.status, 401, "revoked session must be rejected immediately");
  const stillGood = await fetch(`${baseUrl}/api/chats`, { headers: { cookie: cookieA } });
  assert.equal(stillGood.status, 200);
});

test("login rate limit: 10 failures / 15min -> 429", async () => {
  // (a successful login resets the window, so burn the full allowance here)
  for (let i = 0; i < 10; i++) {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: `wrong-${i}` }),
    });
    assert.equal(res.status, 401);
  }
  const limited = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: TEST_PASSWORD }),
  });
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: "Too many login attempts. Please wait." });
});
