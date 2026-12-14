// Phase 3 (CAS-201) history replay + system prompt + tool ordering tests.
// Verifies:
//  1. Cross-turn reasoning_content is NEVER replayed into streamChat.
//  2. Historical tool-call turns emit valid OpenAI chains:
//     assistant(content:null, tool_calls) -> tool x N -> assistant(final).
//  3. Tools are passed as [...BROWSER_TOOL_SPECS, ...TOOL_SPECS].
//  4. buildSystemPrompt declares browser authority + mandatory routing.
//  5. maybeAutoTitle uses maxTokens 256 (deepseek-flash thinking headroom).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import type { LlmMessage, LlmToolSpec } from "../src/llm.js";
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

const capture: {
  messages?: LlmMessage[];
  tools?: LlmToolSpec[];
  maxTokens?: number;
} = {};

const llm = {
  async streamChat({ messages, tools, onDelta }: { messages: LlmMessage[]; tools?: LlmToolSpec[]; onDelta?: (d: string) => void }) {
    const last = messages[messages.length - 1]!;
    const lastText = typeof last.content === "string" ? last.content : "";
    // Second user turn (history contains a tool message): capture and answer.
    if (!capture.messages && last.role === "user" && messages.some((m) => m.role === "tool")) {
      capture.messages = messages.map((m) => ({ ...m }));
      capture.tools = tools?.map((t) => ({ ...t }));
      onDelta?.("Second turn done.");
      return {
        content: "Second turn done.",
        toolCalls: undefined,
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    }
    // First turn: request a shell command WITH stale reasoning content that
    // must never be replayed back into history on the next turn.
    if (last.role === "user") {
      return {
        content: "",
        toolCalls: [
          {
            id: "tc-echo-1",
            type: "function" as const,
            function: { name: "shell_exec", arguments: JSON.stringify({ command: "echo hi" }) },
          },
        ],
        reasoningContent: "STALE_REASONING claiming no browser, shell_exec only",
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    }
    // Post-tool iteration of the first turn -> final content.
    onDelta?.("First turn done.");
    return {
      content: "First turn done.",
      toolCalls: undefined,
      reasoningContent: "INTRA_TURN_REASONING",
      usage: { promptTokens: 1, completionTokens: 1 },
    };
  },
  async complete({ maxTokens }: { maxTokens?: number }) {
    capture.maxTokens = maxTokens;
    return "Echo check";
  },
};

before(async () => {
  env = makeTempConfig();
  execd = spawnExecd(path.join(env.root, "home"), env.config);
  await waitForSocket(env.config.execdSock);
  const handle = buildApp(env.config, { llm });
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
  return ((await res.json()) as { chat: { id: string } }).chat.id;
}

async function postAndWaitDone(chatId: string, content: string): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  const response = await fetch(`${baseUrl}/api/chats/${chatId}/messages`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ content }),
  });
  const reader = sseReader(response);
  const done = await withTimeout(
    reader.nextUntil((ev) => ev.event === "done" || ev.event === "error", events),
    20000,
    `done for ${content}`,
  );
  assert.ok(done, `events: ${events.map((e) => e.event).join(",")}`);
  assert.equal(done.event, "done");
  await response.body?.cancel().catch(() => undefined);
  return events;
}

test("history replay: no cross-turn reasoning_content, valid tool-call chain, browser tools first", async () => {
  const chatId = await newChat();
  await postAndWaitDone(chatId, "please run echo hi");
  await postAndWaitDone(chatId, "second question");

  assert.ok(capture.messages, "second turn must have been captured");
  assert.ok(capture.tools, "tools must have been captured");

  // 3. Tool ordering: browser specs first, then the shell/file tools.
  const names = capture.tools.map((t) => t.function.name);
  assert.deepEqual(names.slice(0, 4), [
    "browser_task_start",
    "browser_windows",
    "browser_task_cancel",
    "browser_task_answer",
  ]);
  assert.ok(names.includes("shell_exec"));
  assert.ok(names.indexOf("browser_task_start") < names.indexOf("shell_exec"));

  const [system, ...rest] = capture.messages;

  // 4. Authoritative system prompt.
  const sysText = String(system?.content ?? "");
  assert.match(sysText, /Browser runtime check: unavailable/);
  assert.match(sysText, /browser_task_start/);
  assert.match(sysText, /AUTHORITATIVE/);
  assert.match(sysText, /MUST call browser_task_start/);
  assert.match(sysText, /NEVER use shell_exec \(curl\/wget\/python\)/);
  assert.match(sysText, /MEMORY\.md.*no Chrome/s);

  // 1. No historical reasoning_content anywhere in the replayed history.
  for (const m of rest) {
    assert.equal(
      (m as { reasoning_content?: unknown }).reasoning_content,
      undefined,
      `reasoning_content leaked on role=${m.role}`,
    );
  }

  // 2. Valid chain: assistant(content:null, tool_calls) -> tool -> assistant(final).
  const tcIndex = rest.findIndex((m) => Array.isArray(m.tool_calls) && m.tool_calls.length > 0);
  assert.ok(tcIndex >= 0, "historical assistant tool-call turn exists");
  const callMsg = rest[tcIndex]!;
  assert.equal(callMsg.role, "assistant");
  assert.equal(callMsg.content, null, "tool-call assistant message must carry content:null");
  assert.equal(callMsg.tool_calls![0]!.function.name, "shell_exec");
  const toolMsg = rest[tcIndex + 1]!;
  assert.equal(toolMsg.role, "tool");
  assert.equal(toolMsg.tool_call_id, callMsg.tool_calls![0]!.id);
  assert.match(String(toolMsg.content), /hi/);
  const finalMsg = rest[tcIndex + 2]!;
  assert.equal(finalMsg.role, "assistant");
  assert.equal(finalMsg.content, "First turn done.");
  assert.equal(finalMsg.tool_calls, undefined, "closing assistant must not carry tool_calls");
  // ...and no stray duplicate assistant(final) after that.
  assert.notEqual(rest[tcIndex + 3]?.role === "assistant" && rest[tcIndex + 3]?.tool_calls === undefined, true);

  // 5. Auto-title headroom for deepseek-flash thinking mode.
  assert.equal(capture.maxTokens, 256, "maybeAutoTitle must use maxTokens 256");
});
