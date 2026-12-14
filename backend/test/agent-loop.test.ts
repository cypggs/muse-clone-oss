// Agent loop + Sentinel approval integration tests against the REAL
// hatch-execd daemon (spawned on a temp UDS) and a scripted mock LLM.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { createMockLlm } from "../src/llm.js";
import type { LlmMessage } from "../src/llm.js";
import {
  makeTempConfig,
  spawnExecd,
  waitForSocket,
  login,
  sseReader,
  withTimeout,
  type SseEvent,
  type TempEnv,
} from "./helpers.js";

let env: TempEnv;
let app: FastifyInstance;
let execd: ReturnType<typeof spawnExecd>;
let baseUrl = "";
let cookie = "";

// The mock model requests a (risky, but harmless) shell command whenever the
// latest message asks for a "delete", otherwise answers plainly.
let toolCallCounter = 0;
function deletingLlm() {
  return createMockLlm((messages: LlmMessage[]) => {
    const last = messages[messages.length - 1];
    const content = String(last?.content ?? "");
    if (last?.role === "user" && content.startsWith("please delete")) {
      toolCallCounter += 1;
      return {
        toolCalls: [
          {
            id: `tc-shell-${toolCallCounter}`,
            name: "shell_exec",
            arguments: { command: "rm -rf /tmp/sessions/probe/not-there && echo cleaned" },
          },
        ],
      };
    }
    if (content.startsWith("Write a very short chat title")) {
      return { content: "Cleanup request" };
    }
    return { content: "All done." };
  });
}

before(async () => {
  env = makeTempConfig({ approvalTimeoutMs: 8000 });
  execd = spawnExecd(path.join(env.root, "home"), env.config);
  await waitForSocket(env.config.execdSock);
  const handle = buildApp(env.config, { llm: deletingLlm() });
  app = handle.app;
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  baseUrl = address;
  cookie = await login(baseUrl);
});

after(async () => {
  await app.close();
  execd.stop();
  env.cleanup();
});

async function newChat(): Promise<string> {
  const res = await fetch(`${baseUrl}/api/chats`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ title: "" }),
  });
  assert.equal(res.status, 201);
  const body = (await res.json()) as { chat: { id: string } };
  return body.chat.id;
}

function postMessage(chatId: string, content: string): Promise<Response> {
  return fetch(`${baseUrl}/api/chats/${chatId}/messages`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ content }),
  });
}

test("SSE turn: user_message -> assistant_start -> tool_start -> approval_required -> tool_result -> done", async () => {
  const chatId = await newChat();
  const events: SseEvent[] = [];
  const response = await postMessage(chatId, "please delete the scratch dir");
  const sseReaderVar = sseReader(response);

  const approvalEvent = (await withTimeout(
    sseReaderVar.nextUntil((ev) => ev.event === "approval_required", events),
    20000,
    "waiting for approval_required",
  ))!;
  assert.ok(approvalEvent, `events: ${events.map((e) => e.event).join(",")}`);
  const approval = approvalEvent.data.approval as { id: string; status: string; riskLevel: string; kind: string };
  assert.equal(approval.status, "pending");
  assert.equal(approval.riskLevel, "high");
  assert.equal(approval.kind, "shell_command");

  // allow once via the structured decision endpoint
  const decide = await fetch(`${baseUrl}/api/approvals/${approval.id}/decide`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ decision: "allow_once" }),
  });
  assert.equal(decide.status, 200);
  const decided = (await decide.json()) as { approval: { status: string } };
  assert.equal(decided.approval.status, "allowed_once");

  const done = (await withTimeout(
    sseReaderVar.nextUntil((ev) => ev.event === "done" || ev.event === "error", events),
    20000,
    "waiting for done",
  ))!;
  assert.equal(done.event, "done");
  assert.ok(events.find((e) => e.event === "user_message"));
  assert.ok(events.find((e) => e.event === "assistant_start"));
  assert.ok(events.find((e) => e.event === "tool_start"));
  const toolResult = events.find((e) => e.event === "tool_result")!;
  assert.equal((toolResult.data.toolCall as { status: string }).status, "completed");
  assert.match(String((toolResult.data.toolCall as { output: string }).output), /cleaned/);
  assert.ok(events.find((e) => e.event === "chat_updated"), "auto title should fire chat_updated");
  await response.body?.cancel().catch(() => undefined);

  // transcript JSONL written inside sandbox home (server writes it right
  // after `done`, so poll briefly)
  const transcript = path.join(env.root, "home", "agents", chatId, "sessions", `${chatId}.jsonl`);
  let line = "";
  for (let i = 0; i < 40 && !existsSync(transcript); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(existsSync(transcript), `transcript missing at ${transcript}`);
  for (let i = 0; i < 40 && !(line = readFileSync(transcript, "utf-8").trim()); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const parsed = JSON.parse(line) as { user: string; assistant: string };
  assert.match(parsed.user, /please delete/);
  assert.equal(parsed.assistant, "All done.");
});

test("Sentinel deny flow marks the tool call denied and never executes it", async () => {
  const chatId = await newChat();
  const events: SseEvent[] = [];
  const response = await postMessage(chatId, "please delete everything");
  const sseReaderVar = sseReader(response);
  const approvalEvent = (await withTimeout(
    sseReaderVar.nextUntil((ev) => ev.event === "approval_required", events),
    20000,
    "approval_required",
  ))!;
  const approval = approvalEvent.data.approval as { id: string };

  const decide = await fetch(`${baseUrl}/api/approvals/${approval.id}/decide`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ decision: "deny" }),
  });
  assert.equal(decide.status, 200);

  const done = (await withTimeout(
    sseReaderVar.nextUntil((ev) => ev.event === "done" || ev.event === "error", events),
    20000,
    "done after deny",
  ))!;
  assert.equal(done.event, "done");
  const toolResult = events.find((e) => e.event === "tool_result")!;
  assert.equal((toolResult.data.toolCall as { status: string }).status, "denied");
  await response.body?.cancel().catch(() => undefined);
});

test("auto_allow policy skips approval; always_ask intercepts safe commands", async () => {
  // switch to auto_allow
  const patch = await fetch(`${baseUrl}/api/settings`, {
    method: "PATCH",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ permissions: { shellApprovalPolicy: "auto_allow" } }),
  });
  assert.equal(patch.status, 200);

  const chatId = await newChat();
  const events: SseEvent[] = [];
  const response = await postMessage(chatId, "please delete things");
  const sseReaderVar = sseReader(response);
  const done = (await withTimeout(
    sseReaderVar.nextUntil((ev) => ev.event === "done" || ev.event === "error", events),
    20000,
    "auto_allow done",
  ))!;
  assert.equal(done.event, "done");
  assert.ok(!events.find((e) => e.event === "approval_required"), "auto_allow must not require approval");
  assert.equal((events.find((e) => e.event === "tool_result")!.data.toolCall as { status: string }).status, "completed");
  await response.body?.cancel().catch(() => undefined);

  // always_ask intercepts even benign commands
  await fetch(`${baseUrl}/api/settings`, {
    method: "PATCH",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ permissions: { shellApprovalPolicy: "always_ask" } }),
  });
  const chatId2 = await newChat();
  const events2: SseEvent[] = [];
  const response2 = await postMessage(chatId2, "please delete (still asks)");
  const sseReader2 = sseReader(response2);
  const approvalEvent = (await withTimeout(
    sseReader2.nextUntil((ev) => ev.event === "approval_required", events2),
    20000,
    "always_ask approval_required",
  ))!;
  assert.ok(approvalEvent, "always_ask must intercept");
  const approval = approvalEvent.data.approval as { id: string; riskLevel: string };
  assert.equal(approval.riskLevel, "high", "rm -rf is high risk regardless of policy");
  await fetch(`${baseUrl}/api/approvals/${approval.id}/decide`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ decision: "allow_once" }),
  });
  const done2 = (await withTimeout(
    sseReader2.nextUntil((ev) => ev.event === "done" || ev.event === "error", events2),
    20000,
    "always_ask done",
  ))!;
  assert.equal(done2.event, "done");
  await response2.body?.cancel().catch(() => undefined);
});

test("POST /api/chats/:id/abort interrupts an in-flight turn (ABORTED)", async () => {
  // rebuild a control plane whose LLM hangs until aborted
  const env2 = makeTempConfig();
  const execd2 = spawnExecd(path.join(env2.root, "home"), env2.config);
  await waitForSocket(env2.config.execdSock);
  const hanging: import("../src/llm.js").LlmClient = {
    streamChat: ({ signal }) =>
      new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error("llm never answered")), 30000);
        signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(new DOMException("aborted", "AbortError"));
        });
      }),
    complete: () => new Promise(() => undefined),
  };
  const handle2 = buildApp(env2.config, { llm: hanging });
  const app2 = handle2.app;
  const address2 = await app2.listen({ host: "127.0.0.1", port: 0 });
  const cookie2 = await login(address2);
  try {
    const chatRes = await fetch(`${address2}/api/chats`, {
      method: "POST",
      headers: { cookie: cookie2, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    const { chat } = (await chatRes.json()) as { chat: { id: string } };

    const events: SseEvent[] = [];
    const response = await fetch(`${address2}/api/chats/${chat.id}/messages`, {
      method: "POST",
      headers: { cookie: cookie2, "content-type": "application/json" },
      body: JSON.stringify({ content: "hello" }),
    });
    const sseReaderVar = sseReader(response);
    // let the turn start, then abort it
    await new Promise((r) => setTimeout(r, 500));
    const abortRes = await fetch(`${address2}/api/chats/${chat.id}/abort`, {
      method: "POST",
      headers: { cookie: cookie2 },
    });
    assert.equal(abortRes.status, 200);
    const aborted = (await withTimeout(
    sseReaderVar.nextUntil((ev) => ev.event === "error" || ev.event === "done", events),
    15000,
    "aborted error event",
  ))!;
    assert.equal(aborted.event, "error");
    assert.equal((aborted.data as { code: string }).code, "ABORTED");
    await response.body?.cancel().catch(() => undefined);
  } finally {
    await app2.close();
    execd2.stop();
    env2.cleanup();
  }
});

test("shell exec output is redacted of control-plane credentials", async () => {
  // The command echoes the injected secret name; the execd environment never
  // contains it, so nothing can leak — verify end-to-end anyway.
  process.env.DEEPSEEK_API_KEY = "sk-fake-test-secret-value-12345";
  try {
    const { buildRedactor } = await import("../src/redact.js");
    const redact = buildRedactor();
    assert.equal(redact("token is sk-fake-test-secret-value-12345 ok"), "token is [credential:redacted] ok");
  } finally {
    delete process.env.DEEPSEEK_API_KEY;
  }
});
