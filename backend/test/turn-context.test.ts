import test from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";
import { runTurn } from "../src/agentLoop.js";
import { createMockLlm, type LlmMessage } from "../src/llm.js";
import type { SandboxRpc } from "../src/sandboxRpc.js";
import { makeTempConfig } from "./helpers.js";

test("latest 60 messages stay ordered and a scheduled turn gets only its own instruction", async () => {
  const env = makeTempConfig();
  let captured: LlmMessage[] = [];
  const h = buildApp(env.config, {
    llm: createMockLlm(messages => {
      captured = messages.filter(m => m.role !== "system");
      return { content: "ok" };
    }),
    sandbox: { async readFile() { return { content: "" }; }, async writeFile() {} } as unknown as SandboxRpc,
  });
  try {
    const chatId = h.db.get<{ id: string }>("SELECT id FROM chats WHERE is_main=1")!.id;
    for (let i = 0; i < 62; i++) {
      h.db.run("INSERT INTO messages(id,chat_id,role,content,created_at) VALUES (?,?,?,?,?)",
        String(i), chatId, i % 2 ? "assistant" : "user", "old" + i, new Date(0).toISOString());
    }
    const result = await runTurn({ deps: h.deps, chatId, userContent: "current", source: "chat", persist: true, activityTitle: "test" });
    assert.equal(result.error, undefined);
    assert.equal(captured.length, 60);
    assert.equal(captured[0]?.content, "old3");
    assert.equal(captured.at(-2)?.content, "old61");
    assert.equal(captured.at(-1)?.content, "current");
    const id = h.db.get<{ id: string }>("SELECT id FROM scheduled_tasks LIMIT 1")!.id;
    h.db.run("UPDATE scheduled_tasks SET title = ?, prompt = ? WHERE id = ?", "Daily", "scheduled instruction", id);
    const scheduled = await h.scheduler.runTask(id);
    assert.ok(scheduled.ok);
    assert.deepEqual(captured, [{ role: "user", content: "[scheduled task] Daily\nscheduled instruction" }]);
    assert.equal(h.db.get<{ n: number }>("SELECT COUNT(*) n FROM messages WHERE chat_id = ?", chatId)?.n, 64);
  } finally {
    await h.app.close();
    env.cleanup();
  }
});
