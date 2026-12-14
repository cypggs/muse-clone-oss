import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Db } from "../src/db.js";
import { makeTempConfig } from "./helpers.js";
import { reserveDraft, markWrite, closeWrite } from "../src/browserWrites.js";
import { createDeepSeekClient } from "../src/llm.js";

test("lost submission response survives restart and blocks a second dispatch", () => {
  const env = makeTempConfig();
  let db = new Db(env.config);
  try {
    for (const id of ["a", "b", "c"]) db.run(
      "INSERT INTO browser_tasks(id,chat_id,window_id,created_at,updated_at) VALUES (?, 'c', 'w', '', '')", id,
    );
    const site = "https://example.org";
    assert.equal(reserveDraft(db, "a", site, "draft"), true);
    assert.equal(reserveDraft(db, "b", site, "draft"), false);
    assert.equal(closeWrite(db, "a"), false);
    assert.equal(reserveDraft(db, "b", site, "draft"), true);
    markWrite(db, "b", "sent");
    assert.throws(() => markWrite(db, "b", "sent"));
    db.close();
    db = new Db(env.config);
    assert.equal(closeWrite(db, "b"), true);
    assert.equal(reserveDraft(db, "c", site, "draft"), false);
    assert.equal(db.get("SELECT state FROM browser_writes WHERE task_id='b'")?.state, "unknown");
    assert.equal(reserveDraft(db, "c", site, "different"), true);
    markWrite(db, "c", "sent");
    markWrite(db, "c", "verified");
    assert.equal(closeWrite(db, "c"), false);
    assert.equal(reserveDraft(db, "a", site, "different"), false);
  } finally { db.close(); env.cleanup(); }
});

test("model stream timeouts, incomplete tool streams, CRLF and user cancellation", async () => {
  const server = http.createServer((req, res) => {
    const mode = req.url?.split("/")[1];
    res.writeHead(200, {"content-type":"text/event-stream"});
    if (mode === "first") return res.flushHeaders();
    if (mode === "cut") {
      return res.end('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"write_file"}}]}}]}\n\n');
    }
    res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\r\n\r\n');
    if (mode === "done") res.end("data: [DONE]\r\n\r\n");
  });
  await new Promise<void>(r => server.listen(0,"127.0.0.1",r));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const ask = (mode: string, signal?: AbortSignal) => createDeepSeekClient({
      baseUrl: `http://127.0.0.1:${addr.port}/${mode}`, model: "fixture", apiKey: "test",
      firstTokenMs: mode === "first" ? 120 : 3000,
      idleMs: mode === "idle" ? 120 : 3000, totalMs: mode === "total" ? 180 : 6000,
    }).streamChat({messages:[], signal});
    assert.equal((await ask("done")).content, "ok");
    for (const [mode, reason] of [["first","first_token_timeout"],["idle","idle_timeout"],["total","total_timeout"],["cut","stream_interrupted"]]) {
      await assert.rejects(ask(mode!), new RegExp("model_" + reason));
    }
    await assert.rejects(ask("first",AbortSignal.abort()), {name:"AbortError"});
  } finally { server.closeAllConnections(); server.close(); }
});

import { formattedLine, reportPreference } from "../src/browserReport.js";

test("delegation transmits only a bounded reply template, accepts one matching data row", () => {
  const pref = reportPreference("测试草稿内容保持私密。请只用一行回答「商品｜数量｜单位」。");
  assert.ok(!pref.includes("草稿内容"));
  assert.equal(formattedLine("盘点完成\n苹果|3|个", pref), "苹果｜3｜个");
  assert.equal(formattedLine("商品｜数量｜单位", pref), undefined);
  assert.equal(formattedLine("苹果｜3", pref), undefined);
  assert.equal(formattedLine("请核实\n详细说明", ""), "请核实\n详细说明");
  assert.ok(!reportPreference("只回一行「密码｜123456」").includes("123456"));
});
