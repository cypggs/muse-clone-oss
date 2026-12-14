// Browser Use integration tests: control plane + real UDS fake sidecar.
// Covers Part H (SSE), Part I (REST), Part J (WS), state machine,
// epoch conflicts, credential flows and startup reconciliation.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import { buildApp, type AppHandle } from "../src/app.js";
import { createMockLlm } from "../src/llm.js";
import { makeTempConfig, login, withTimeout, type TempEnv } from "./helpers.js";
import { startFakeSidecar, type FakeSidecar } from "./fakeSidecar.js";

const PUBLIC_ORIGIN = "https://muse.example.com";

let env: TempEnv;
let app: FastifyInstance;
let handle: AppHandle;
let sidecar: FakeSidecar;
let baseUrl = "";
let cookie = "";
let chatId = "";

function jsonHeaders(): Record<string, string> {
  return { "content-type": "application/json", origin: PUBLIC_ORIGIN, cookie };
}

before(async () => {
  env = makeTempConfig({ publicOrigin: PUBLIC_ORIGIN, approvalTimeoutMs: 3000 });
  sidecar = startFakeSidecar(env.config.browserSock);
  handle = buildApp(env.config, {
    llm: createMockLlm(() => ({
      toolCalls: [
        {
          id: `finish-${Math.random().toString(36).slice(2, 8)}`,
          name: "browser_finish",
          arguments: { summary: "Task done (mock)" },
        },
      ],
    })),
  });
  app = handle.app;
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  baseUrl = address;
  cookie = await login(baseUrl);
  const chats = await (await fetch(`${baseUrl}/api/chats`, { headers: { cookie } })).json() as { chats: Array<{ id: string }> };
  chatId = chats.chats[0]!.id;
});

after(async () => {
  await app.close();
  sidecar.close();
  env.cleanup();
});

test("windows REST: create, list, get, delete", async () => {
  const created = await fetch(`${baseUrl}/api/browser/windows`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ startUrl: "http://example.com" }),
  });
  assert.equal(created.status, 201);
  const { window } = (await created.json()) as { window: { id: string; controller: string; takeoverAllowed: boolean } };
  assert.equal(window.controller, "idle");
  assert.equal(window.takeoverAllowed, true);
  assert.ok(sidecar.windows.has(window.id));

  const list = await (await fetch(`${baseUrl}/api/browser/windows`, { headers: { cookie } })).json() as {
    windows: Array<{ id: string }>;
    sidecarReady: boolean;
  };
  assert.equal(list.sidecarReady, true);
  assert.ok(list.windows.some((w) => w.id === window.id));

  const one = await (await fetch(`${baseUrl}/api/browser/windows/${window.id}`, { headers: { cookie } })).json() as {
    window: { id: string };
  };
  assert.equal(one.window.id, window.id);

  const del = await fetch(`${baseUrl}/api/browser/windows/${window.id}`, { method: "DELETE", headers: jsonHeaders(), body: "{}" });
  assert.equal(del.status, 200);
  assert.equal((await del.json() as { ok: boolean }).ok, true);
  assert.equal(sidecar.windows.has(window.id), false);
});

test("CSRF: state-changing browser routes require the exact origin", async () => {
  const bad = await fetch(`${baseUrl}/api/browser/windows`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://evil.example.com", cookie },
    body: "{}",
  });
  assert.equal(bad.status, 403);
  const none = await fetch(`${baseUrl}/api/browser/windows`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: "{}",
  });
  assert.equal(none.status, 403);
});

test("takeover/release: controller epoch mutex + user navigate", async () => {
  const created = await (await fetch(`${baseUrl}/api/browser/windows`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ startUrl: "http://example.com" }),
  })).json() as { window: { id: string } };
  const id = created.window.id;

  const takeover = await fetch(`${baseUrl}/api/browser/windows/${id}/takeover`, { method: "POST", headers: jsonHeaders(), body: "{}" });
  assert.equal(takeover.status, 200);
  const t1 = (await takeover.json()) as { window: { controller: string; controlEpoch: number } };
  assert.equal(t1.window.controller, "user");
  assert.equal(t1.window.controlEpoch, 2); // set_controller increments

  // navigate as the controlling session works
  const nav = await fetch(`${baseUrl}/api/browser/windows/${id}/navigate`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ action: "goto", url: "http://example.com/page" }),
  });
  assert.equal(nav.status, 200);
  const fake = sidecar.windows.get(id)!;
  assert.equal(fake.currentUrl, "http://example.com/page");

  // release switches back to idle and bumps the epoch again
  const release = await fetch(`${baseUrl}/api/browser/windows/${id}/release`, { method: "POST", headers: jsonHeaders(), body: "{}" });
  assert.equal(release.status, 200);
  const r1 = (await release.json()) as { window: { controller: string; controlEpoch: number } };
  assert.equal(r1.window.controller, "idle");
  assert.equal(r1.window.controlEpoch, 3);

  // stale epoch from the user session is now rejected (409)
  const stale = await fetch(`${baseUrl}/api/browser/windows/${id}/navigate`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ action: "goto", url: "http://example.com/other" }),
  });
  assert.equal(stale.status, 409);
  assert.equal(fake.currentUrl, "http://example.com/page");

  await fetch(`${baseUrl}/api/browser/windows/${id}`, { method: "DELETE", headers: jsonHeaders(), body: "{}" });
});

test("WS: auth, CSWSH, hello, input dispatch and takeover gating", async () => {
  const created = await (await fetch(`${baseUrl}/api/browser/windows`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ startUrl: "http://example.com" }),
  })).json() as { window: { id: string } };
  const id = created.window.id;
  const port = new URL(baseUrl).port;
  const url = `ws://127.0.0.1:${port}/api/browser/windows/${id}/stream`;

  const connect = (headers: Record<string, string>) => {
    const ws = new WebSocket(url, { headers });
    const pending: Array<Record<string, unknown>> = [];
    const waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void; timer: NodeJS.Timeout }> = [];
    ws.on("message", (data) => {
      const msg = JSON.parse(String(data)) as Record<string, unknown>;
      let served = false;
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i]!;
        if (w.pred(msg)) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve(msg);
          served = true;
          break;
        }
      }
      if (!served) pending.push(msg);
    });
    const next = (pred: (m: Record<string, unknown>) => boolean, ms = 6000) => {
      const hit = pending.findIndex(pred);
      if (hit >= 0) return Promise.resolve(pending.splice(hit, 1)[0]!);
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === resolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error("ws message timeout"));
        }, ms);
        waiters.push({ pred, resolve, timer });
      });
    };
    return { ws, next };
  };

  try {
    // 1) Unauthenticated upgrade is rejected.
    const unauth = await new Promise<string>((resolve) => {
      const ws = new WebSocket(url);
      const t = setTimeout(() => resolve("timeout"), 4000);
      t.unref();
      const done = (v: string) => { clearTimeout(t); resolve(v); };
      ws.on("open", () => { ws.close(); done("open"); });
      ws.on("error", () => done("error"));
    });
    assert.equal(unauth, "error");

    // 2) Cross-origin upgrade is rejected (CSWSH).
    const badOrigin = await new Promise<string>((resolve) => {
      const ws = new WebSocket(url, { headers: { cookie, origin: "https://evil.example.com" } });
      const t = setTimeout(() => resolve("timeout"), 4000);
      t.unref();
      const done = (v: string) => { clearTimeout(t); resolve(v); };
      ws.on("close", (code) => done(`close:${code}`));
      ws.on("error", () => done("error"));
    });
    assert.ok(badOrigin === "close:4403" || badOrigin === "error", `got ${badOrigin}`);

    // 3) Authenticated same-origin upgrade: hello with viewport contract.
    const c1 = connect({ cookie, origin: PUBLIC_ORIGIN });
    const hello = await c1.next((m) => m["type"] === "hello");
    assert.equal((hello["window"] as { id: string }).id, id);
    assert.deepEqual(hello["viewport"], { width: 1280, height: 800 });

    // Input before takeover -> CONTROLLER_CONFLICT error frame.
    c1.ws.send(JSON.stringify({ type: "mouse", action: "move", x: 10, y: 10 }));
    const conflict = await c1.next((m) => m["type"] === "error");
    assert.equal(conflict["code"], "CONTROLLER_CONFLICT");
    c1.ws.terminate();

    // 4) Takeover, then dispatch mouse/paste through the WS and get pong.
    await fetch(`${baseUrl}/api/browser/windows/${id}/takeover`, { method: "POST", headers: jsonHeaders(), body: "{}" });
    const c2 = connect({ cookie, origin: PUBLIC_ORIGIN });
    await c2.next((m) => m["type"] === "hello");
    c2.ws.send(JSON.stringify({ type: "mouse", action: "move", x: 100, y: 200 }));
    c2.ws.send(JSON.stringify({ type: "paste", text: "hello" }));
    c2.ws.send(JSON.stringify({ type: "ping" }));
    await c2.next((m) => m["type"] === "pong");
    await new Promise((r) => setTimeout(r, 300)); // let dispatch RPCs land
    assert.ok(sidecar.dispatched.some((d) => d.method === "dispatch_mouse"), "dispatch_mouse reached sidecar");

    // 5) Oversized paste is rejected.
    c2.ws.send(JSON.stringify({ type: "paste", text: "x".repeat(9000) }));
    const bigPaste = await c2.next((m) => m["type"] === "error");
    assert.equal(bigPaste["code"], "INVALID_PARAMS");
    c2.ws.terminate();
  } finally {
    await fetch(`${baseUrl}/api/browser/windows/${id}/release`, { method: "POST", headers: jsonHeaders(), body: "{}" });
    await fetch(`${baseUrl}/api/browser/windows/${id}`, { method: "DELETE", headers: jsonHeaders(), body: "{}" });
  }
});

test("SSE /api/events: connected event with sidecar status", async () => {
  const res = await fetch(`${baseUrl}/api/events`, { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const event = await withTimeout(
    (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const idx = buffer.indexOf("\n\n");
        if (idx !== -1) return buffer.slice(0, idx);
      }
      throw new Error("no event");
    })(),
    8000,
    "sse connected",
  );
  assert.match(event, /event: connected/);
  assert.match(event, /"sidecarReady":true/);
  await reader.cancel();
});

test("task lifecycle: start -> subagent completes -> report message", async () => {
  const mgr = handle.browser;
  const task = await mgr.startTask({ chatId, messageId: null, goal: "Check example.com", startUrl: "http://example.com", source: "chat" });
  assert.equal(task.status, "queued");
  // Phase 3: clean derived title (never the raw 140-char prompt).
  assert.equal(task.title, "Check example.com");
  const finalTask = await withTimeout(
    (async () => {
      for (;;) {
        const cur = mgr.getTaskPayload(task.id);
        if (cur && (cur.status === "completed" || cur.status === "failed")) return cur;
        await new Promise((r) => setTimeout(r, 200));
      }
    })(),
    15000,
    "task completion",
  );
  assert.equal(finalTask.status, "completed");
  assert.match(finalTask.summary ?? "", /Task done \(mock\)/);
  const win = sidecar.windows.get(finalTask.windowId);
  assert.ok(!win || win.controller === "idle");
  // Chronological report message anchored in the chat.
  const messages = (await (await fetch(`${baseUrl}/api/chats/${chatId}/messages`, { headers: { cookie } })).json()) as {
    messages: Array<{ kind: string; browserTaskId?: string; content: string }>;
  };
  const report = messages.messages.find((m) => m.kind === "browser_report" && m.browserTaskId === task.id);
  assert.ok(report, "browser_report message exists");
  // Phase 3: the subagent summary is posted DIRECTLY (no robotic
  // "Browser task completed.\n\n" prefix).
  assert.equal(report.content, "Task done (mock)");
  // Phase 3: live activities row with kind browser_task + browserTaskId.
  const acts = (await (await fetch(`${baseUrl}/api/activities`, { headers: { cookie } })).json()) as {
    activities: Array<{ id: string; kind: string; browserTaskId: string | null; status: string }>;
  };
  const act = acts.activities.find((a) => a.id === task.id);
  assert.ok(act, "browser task activity row exists");
  assert.equal(act.kind, "browser_task");
  assert.equal(act.browserTaskId, task.id);
  assert.equal(act.status, "completed");
});

test("reused window navigates to the requested site before planning", async () => {
  const mgr = handle.browser;
  const prior = mgr.listTasks(chatId, 1)[0]!;
  const url = "https://another.example.org/target";
  const next = await mgr.startTask({ chatId, messageId: null, goal: "Check target", startUrl: url, source: "chat" });
  assert.equal(next.windowId, prior.windowId);
  await withTimeout((async () => {
    while (mgr.getTaskPayload(next.id)?.status !== "completed") await new Promise(r => setTimeout(r, 50));
  })(), 6000, "navigate on reuse");
  assert.equal(sidecar.windows.get(next.windowId)?.currentUrl, url);
  assert.equal(mgr.getTaskPayload(next.id)?.currentUrl, url);
});

test("login interaction: paused_login -> credentials POST injects via sidecar", async () => {
  const mgr = handle.browser;
  const vault = handle.vault;
  // Fresh chat so window reuse from earlier tests cannot skip the login page.
  const newChat = await (await fetch(`${baseUrl}/api/chats`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ title: "login-test" }),
  })).json() as { chat: { id: string } };
  const loginChatId = newChat.chat.id;
  // Fake sidecar flags password fields on URLs containing "login".
  const task = await mgr.startTask({ chatId: loginChatId, messageId: null, goal: "Log in and continue", startUrl: "http://example.com/login", source: "chat" });


  const paused = await withTimeout(
    (async () => {
      for (;;) {
        const cur = mgr.getTaskPayload(task.id);
        if (cur && cur.status === "paused_login") return cur;
        if (cur && (cur.status === "completed" || cur.status === "failed")) throw new Error(`unexpected ${cur.status}`);
        await new Promise((r) => setTimeout(r, 200));
      }
    })(),
    15000,
    "paused_login",
  );
  assert.ok(sidecar.windows.get(task.windowId)?.passwordField);
  assert.equal(paused.status, "paused_login");
  const interaction = mgr.getPendingInteraction(task.id)!;
  assert.equal(interaction.kind, "login");
  assert.equal(interaction.origin, "http://example.com");

  // Submit credentials through the REST layer (zero-logging path).
  const res = await fetch(`${baseUrl}/api/browser/tasks/${task.id}/credentials`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ interactionId: interaction.id, username: "alice@example.com", password: "s3cret-password", save: true }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; interaction: { status: string } };
  assert.equal(body.ok, true);
  assert.equal(body.interaction.status, "resolved");

  // Sidecar received the injection; vault stored it retrievably.
  assert.equal(sidecar.lastFillCredentials?.username, "alice@example.com");
  assert.equal(sidecar.lastFillCredentials?.password, "s3cret-password");
  const savedRows = vault.list().filter((r) => r.origin === "http://example.com");
  assert.equal(savedRows.length, 1);
  const secret = vault.reveal(savedRows[0]!);
  assert.equal(secret.username, "alice@example.com");
  assert.equal(secret.password, "s3cret-password");
  assert.match(savedRows[0]!.username_masked, /a\*\*\*@example\.com/);

  const completed = await withTimeout(
    (async () => {
      for (;;) {
        const cur = mgr.getTaskPayload(task.id);
        if (cur && (cur.status === "completed" || cur.status === "failed")) return cur;
        await new Promise((r) => setTimeout(r, 200));
      }
    })(),
    15000,
    "post-login completion",
  );
  assert.equal(completed.status, "completed");
  // The interaction card is anchored as a chronological browser_interaction message.
  const messages = (await (await fetch(`${baseUrl}/api/chats/${loginChatId}/messages`, { headers: { cookie } })).json()) as {
    messages: Array<{ kind: string; browserTaskId?: string; browserInteractions?: Array<{ id: string }> }>;
  };
  const card = messages.messages.find(
    (m) => m.kind === "browser_interaction" && m.browserInteractions?.some((i) => i.id === interaction.id),
  );
  assert.ok(card, "browser_interaction card message exists");
  await mgr.closeWindow(task.windowId).catch(() => undefined);
});

test("account-first login requires takeover, refreshes after Done and handles stale password forms safely", async () => {
  const mgr = handle.browser;
  const origin = "https://identity.example";
  const chat = await (await fetch(baseUrl + "/api/chats", {
    method: "POST", headers: jsonHeaders(), body: JSON.stringify({ title: "account-first" }),
  })).json() as { chat: { id: string } };
  const task = await mgr.startTask({ chatId: chat.chat.id, messageId: null, goal: "Check the account",
    startUrl: origin + "/identifier", source: "chat" });
  const waitForCard = () => withTimeout((async () => {
    while (mgr.getTaskPayload(task.id)?.status !== "paused_login") await new Promise(r => setTimeout(r, 50));
    return mgr.getPendingInteraction(task.id)!;
  })(), 8000, "sign-in card");
  const post = (id: string) => fetch(baseUrl + "/api/browser/tasks/" + task.id + "/credentials?test=1", {
    method: "POST", headers: jsonHeaders(),
    body: JSON.stringify({ interactionId: id, username: "fixture", password: "test-sensitive-value", save: true }),
  });
  const count = () => handle.vault.list().filter(row => row.origin === origin).length;
  try {
    const first = await waitForCard();
    assert.deepEqual(mgr.interactionPayload(first).options, ["takeover"]);
    assert.equal((await post(first.id)).status, 409);
    assert.equal(count(), 0);
    await mgr.takeover(task.windowId, "test-session");
    const win = sidecar.windows.get(task.windowId)!;
    win.currentUrl = origin + "/login";
    win.passwordField = true;
    await mgr.release(task.windowId, "test-session");
    const second = await waitForCard();
    assert.notEqual(first.id, second.id);
    assert.equal(mgr.getInteractionRow(first.id).status, "resolved");
    assert.equal(second.origin, origin);
    win.passwordField = false;
    const stale = await post(second.id);
    assert.equal(stale.status, 409);
    const text = await stale.text();
    assert.match(text, /LOGIN_FORM_NOT_READY/);
    assert.doesNotMatch(text, /test-sensitive-value|Playwright/);
    assert.equal(count(), 0);
    assert.equal(mgr.getTaskRow(task.id).status, "paused_login");
    win.passwordField = true;
    assert.equal((await post(second.id)).status, 200);
    assert.equal(count(), 1);
    assert.equal((await post(second.id)).status, 409);
    assert.equal(count(), 1);
  } finally {
    await mgr.closeWindow(task.windowId).catch(() => undefined);
  }
});

test("startup reconciliation: residual running tasks fail as interrupted", async () => {
  const { BrowserManager } = await import("../src/browserManager.js");
  const { Vault } = await import("../src/vault.js");
  const { createBrowserRpc } = await import("../src/browserRpc.js");
  const { Db, uuid, nowIso } = await import("../src/db.js");
  const tmp = makeTempConfig({ publicOrigin: PUBLIC_ORIGIN });
  const db = new Db(tmp.config);
  const vault = new Vault(tmp.config.vaultKey, db);
  db.run("INSERT OR IGNORE INTO chats (id, title, is_main, last_message_preview, created_at, updated_at) VALUES (?, 'integration', 0, '', ?, ?)",
    chatId, new Date().toISOString(), new Date().toISOString());
  const rpc = createBrowserRpc(env.config.browserSock);
  db.run(
    "INSERT INTO browser_tasks (id, chat_id, window_id, source, title, goal, status, created_at, updated_at) VALUES (?, ?, ?, 'chat', 't', 'g', 'running', ?, ?)",
    uuid(),
    chatId,
    "ghost-window",
    nowIso(),
    nowIso(),
  );
  const mgr = new BrowserManager({
    db,
    rpc,
    sandbox: { writeBinaryExclusive: async () => ({ path: "/x", sizeBytes: 1, updatedAt: "" }) } as never,
    llm: createMockLlm(() => ({ content: "unused" })),
    redact: (s: unknown) => String(s),
    config: tmp.config,
    vault,
  });
  mgr.start();
  await withTimeout(
    (async () => {
      for (;;) {
        const row = db.get<{ status: string; error: string | null }>("SELECT status, error FROM browser_tasks LIMIT 1");
        if (row && row.status === "failed") return row;
        await new Promise((r) => setTimeout(r, 200));
      }
    })(),
    10000,
    "reconciliation",
  ).finally(() => {
    mgr.stop();
    rpc.close();
    tmp.cleanup();
  });
  const row = db.get<{ status: string; error: string | null }>("SELECT status, error FROM browser_tasks LIMIT 1")!;
  assert.equal(row.status, "failed");
  assert.equal(row.error, "interrupted");
});

test("activity_update SSE: live browser task activity transitions running -> completed", async () => {
  const mgr = handle.browser;
  // Subscribe to the global event bus BEFORE starting the task.
  const res = await fetch(`${baseUrl}/api/events`, { headers: { cookie } });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const updates: Array<{ kind: string; status: string; browserTaskId: string | null; title: string }> = [];
  let sawCompleted = false;

  const task = await mgr.startTask({
    chatId,
    messageId: null,
    goal: "Observe the activity feed",
    title: "Check activity feed",
    startUrl: "http://example.com",
    source: "chat",
  });
  assert.equal(task.title, "Check activity feed");

  try {
    await withTimeout(
      (async () => {
        while (!sawCompleted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const block = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            let event = "";
            let data = "";
            for (const line of block.split("\n")) {
              if (line.startsWith("event: ")) event = line.slice(7);
              else if (line.startsWith("data: ")) data = line.slice(6);
            }
            if (event !== "activity_update" || !data) continue;
            const parsed = JSON.parse(data) as {
              activity: { kind: string; status: string; browserTaskId: string | null; title: string };
            };
            if (parsed.activity.browserTaskId !== task.id) continue;
            updates.push(parsed.activity);
            if (parsed.activity.status === "completed") sawCompleted = true;
          }
        }
      })(),
      20000,
      "activity_update completed",
    );
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  assert.ok(sawCompleted, `updates: ${JSON.stringify(updates)}`);
  assert.ok(
    updates.some((u) => u.status === "running"),
    "running activity_update seen",
  );
  assert.ok(updates.every((u) => u.kind === "browser_task"));
});

test("cron tasks never allow takeover", async () => {
  const mgr = handle.browser;
  const task = await mgr.startTask({ chatId, messageId: null, goal: "cron probe", source: "cron" });
  assert.equal(task.takeoverAllowed, false);
  const win = mgr.getWindowPayload(task.windowId)!;
  assert.equal(win.takeoverAllowed, false);
  await assert.rejects(mgr.takeover(task.windowId, "session-x"), /not allowed/i);
  await mgr.cancelTask(task.id, { closeWindow: true });
  assert.equal(mgr.getTaskPayload(task.id)!.status, "cancelled");
});

test("cancelTask broadcasts browser_interaction_updated for pending interactions", async () => {
  const mgr = handle.browser;
  const newChat = await (await fetch(`${baseUrl}/api/chats`, {
    method: "POST",
    headers: jsonHeaders(),
    body: JSON.stringify({ title: "cancel-interaction-test" }),
  })).json() as { chat: { id: string } };
  const cancelChatId = newChat.chat.id;

  const task = await mgr.startTask({
    chatId: cancelChatId,
    messageId: null,
    goal: "Open login and get cancelled",
    startUrl: "http://example.com/login",
    source: "chat",
  });
  await withTimeout(
    (async () => {
      for (;;) {
        const cur = mgr.getTaskPayload(task.id);
        if (cur && cur.status === "paused_login") return cur;
        await new Promise((r) => setTimeout(r, 100));
      }
    })(),
    15000,
    "paused_login before cancel",
  );
  const pending = mgr.getPendingInteraction(task.id)!;
  assert.equal(pending.status, "pending");

  // Subscribe to SSE before cancelling so we catch the live interaction update.
  const res = await fetch(`${baseUrl}/api/events`, { headers: { cookie } });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawCancelledInteraction = false;

  await mgr.cancelTask(task.id, { closeWindow: true, reason: "user_cancelled" });

  try {
    await withTimeout(
      (async () => {
        while (!sawCancelledInteraction) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const block = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            let event = "";
            let data = "";
            for (const line of block.split("\n")) {
              if (line.startsWith("event: ")) event = line.slice(7);
              else if (line.startsWith("data: ")) data = line.slice(6);
            }
            if (event !== "browser_interaction_updated" || !data) continue;
            const parsed = JSON.parse(data) as { interaction: { id: string; status: string } };
            if (parsed.interaction.id === pending.id && parsed.interaction.status === "cancelled") {
              sawCancelledInteraction = true;
            }
          }
        }
      })(),
      10000,
      "browser_interaction_updated cancelled",
    );
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  assert.ok(sawCancelledInteraction, "expected live browser_interaction_updated with status=cancelled");
});
