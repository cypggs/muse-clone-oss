import { test } from "node:test";
import assert from "node:assert/strict";
import { runBrowserSubagent } from "../src/browserAgent.js";
import type { BrowserManager } from "../src/browserManager.js";
import { packGoal, unpackGoal } from "../src/browserDraft.js";
import type { LlmClient } from "../src/llm.js";

const action = (name: string, args: object = {}) => ({
  id: name, type: "function" as const, function: { name: "browser_" + name, arguments: JSON.stringify(args) },
});
const finish = action("finish", { summary: "Verified one new entry", success: true });

async function run(turns: ReturnType<typeof action>[][], login = false, unchanged = false, draft = "", lost = false, goal = "test") {
  const prompts: string[] = [];
  const methods: string[] = [];
  let outcome: { status: string; error?: string } | undefined;
  let length = 0;
  let typed = "";
  let finalTools: string[] = [];
  let submits = 0;
  let offeredObserve = false;
  const llm: Pick<LlmClient, "streamChat"> = {
    async streamChat({ messages, tools }) {
      finalTools = tools!.map(t => t.function.name);
      offeredObserve ||= !!tools?.some(t => t.function.name === "browser_observe");
      prompts.push(messages.map(m => m.content).join("\n"));
      return { content: "no action", toolCalls: turns.shift() ?? [], usage: { promptTokens: 1, completionTokens: 1 } };
    },
  };
  const manager = {
    deps: {
      db: { run: () => ({ changes: 1 }), get: () => ({ control_epoch: 2 }), getSetting: (key: string) => key.endsWith("allowCronAutoLogin") ? "true" : "allow" },
      llm, redact: (s: string) => s,
      rpc: { async call(method: string, p: { text?: string }) {
        methods.push(method);
        if (method === "type") {
          typed = p.text!;
          length = typed.length;
        }
        if (method === "click") { submits++; length = 0; if (lost) throw Error("disconnected"); }
        if (method === "observe") return {
          url: "https://example.com/", signals: { hasPasswordInput: login },
          elements: [
            { ref: "e1", tag: "textarea", textLength: length, placeholder: "Draft", focused: length > 0 },
            { ref: "e2", tag: "button", ariaLabel: "Save", disabled: !length },
            ...(!unchanged && submits ? [{ ref: "e3", tag: "button", text: "Undo" }] : []),
          ], textExcerpt: submits && !unchanged ? "共16篇日记\nnew entry " + draft.trim() : "共15篇日记\nform",
        };
        if (method === "fill_credentials" && methods.length > 4) throw Error("loop");
        return {};
      } },
    },
    getTaskRow: () => ({ goal: packGoal(goal, draft), status: "running", source: "system", takeover_allowed: 0 }),
    findCredentialForOrigin: () => ({ row: { agent_policy: "auto" } }),
    vault: { reveal: () => ({ username: "fixture", password: "fixture" }) },
    finishTask: (_: string, o: typeof outcome) => { outcome = o; },
    addStep() {}, updateTask() {}, completeStep() {}, getTaskPayload() {}, saveThumbnail() {},
  };
  await runBrowserSubagent(manager as unknown as BrowserManager, "test", "window", new AbortController().signal);
  return { prompts, methods, outcome, submits, offeredObserve, typed, finalTools };
}

test("one action per fresh snapshot, no draft echo, no redundant observe tool", async () => {
  const r = await run([
    [action("type", { ref: "e1", text: "private", clear: true }), action("click", { ref: "e2" })],
    [action("click", { ref: "e2" }), finish], [finish],
  ]);
  assert.equal(r.offeredObserve, false);
  assert.equal(r.submits, 1);
  assert.match(r.prompts[0]!, /placeholder="Draft".*textLength=0/);
  assert.match(r.prompts[0]!, /label="Save" disabled/);
  assert.match(r.prompts[1]!, /focused textLength=7/);
  assert.doesNotMatch(r.prompts[1]!, /private|disabled|new entry/);
  assert.match(r.prompts[2]!, /new entry/);
  assert.match(r.prompts[2]!, /CLICK HISTORY.*"Save" .*before .*after/s);
  assert.ok(!r.finalTools.includes("browser_extract_text"));
  assert.match(r.prompts[2]!, /before \{"Save":1\} \| after \{"Save":1,"Undo":1\}/);
  assert.equal(r.outcome?.status, "completed");
});

test("stagnant polling stops early and missing or negative results cannot succeed", async () => {
  const stalled = await run(Array(40).fill([action("wait", { ms: 100 })]));
  assert.equal(stalled.outcome?.error, "no_progress");
  assert.equal(stalled.prompts.length, 4);
  assert.equal((await run([[], []])).outcome?.status, "failed");
  assert.equal((await run([[action("finish", { success: false, summary: "not saved" })]])).outcome?.status, "failed");
  assert.equal((await run([[action("type")]])).methods.includes("type"), false);
});

test("do not issue an identical click twice against unchanged state", async () => {
  const click = action("click", { ref: "e2" });
  const r = await run([[click], [click]], false, true);
  assert.equal(r.outcome?.error, "repeated_action");
  assert.equal(r.submits, 1);
});

test("persistent sign-in page gets only one automatic fill", async () => {
  const r = await run([], true);
  assert.equal(r.methods.filter(m => m === "fill_credentials").length, 1);
  assert.equal(r.outcome?.error, "needs_user_action");
});

test("literal drafts survive verbatim, including newlines, and finish after readback", async () => {
  const text = "合成内容🌿\n".repeat(100);
  assert.equal(unpackGoal(packGoal("test", text)).formText, text);
  assert.throws(() => packGoal("test", "x".repeat(4000)), /exceed/);
  const type = action("type", { ref: "e1", text: "{{FORM_TEXT}}" });
  const r = await run([[type], [action("click", { ref: "e2" })], [finish]], false, false, text);
  assert.equal(r.typed, text);
  assert.ok(!r.prompts[0]!.includes(text));
  assert.deepEqual(r.finalTools, ["browser_finish"]);
  assert.match(r.prompts[2]!, /15 -> 16/);
  assert.equal(r.outcome?.status, "completed");
  const repeat = await run([[type], [type]], false, false, text);
  assert.equal(repeat.outcome?.error, "draft_conflict");
  assert.equal(repeat.methods.filter(m => m === "type").length, 1);
  const partial = await run([[action("type", { ref: "e1", text: "partial" })]], false, false, text);
  assert.equal(partial.typed, "");
  assert.equal(partial.outcome?.error, "draft_conflict");
});

test("write RPC timeout does not replay submit or claim success", async () => {
  const type = action("type", { ref: "e1", text: "{{FORM_TEXT}}" });
  const click = action("click", { ref: "e2", submit: true });
  const r = await run([[type], [click], [click], [finish]], false, false, "test draft", true);
  assert.equal(r.submits, 1);
  assert.equal(r.outcome?.error, "write_unknown");
  const noProof = await run([[type], [click], [finish]], false, true, "test draft");
  assert.equal(noProof.outcome?.status, "failed");
});

test("format recovery can only finish, never issue another click", async () => {
  const goal = "Read inventory\n\n[REPLY FORMAT] Return exactly one line. Field template: 名称｜数量";
  const r = await run([
    [action("click", {ref:"e2"})], [finish], [action("finish", {summary:"苹果|2"})],
  ], false, false, "", false, goal);
  assert.equal(r.submits, 1);
  assert.deepEqual(r.finalTools, ["browser_finish"]);
  assert.equal(r.outcome?.status, "completed");
});
