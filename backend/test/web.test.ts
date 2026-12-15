import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { makeTempConfig } from "./helpers.js";
import { buildApp } from "../src/app.js";
import { runTurn } from "../src/agentLoop.js";
import { createMockLlm } from "../src/llm.js";
import { buildRedactor } from "../src/redact.js";
import type { SandboxRpc } from "../src/sandboxRpc.js";
import { WebSession, researchOnly, webArguments } from "../src/web.js";

const url = "https://example.org/docs";
const allow = async () => true;
const redact = buildRedactor({ DEEPSEEK_API_KEY: "test-api-value" });
async function provider(t: TestContext, statuses: number[] = []) {
  const requests: unknown[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push([req.url, req.headers.authorization, JSON.parse(raw)]);
    const status = statuses.shift() ?? 200;
    if (status === 0) return;
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(status !== 200 ? { error: "do not expose provider details" } :
      req.url?.endsWith("fetch") ? { content: "x".repeat(13000) } : { results: [
        { url: "javascript:alert(1)" }, { url: "http://127.0.0.1" },
        { url, title: "Manual", summary: "transient evidence test-api-value" }, { url: url + "#again" },
      ] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("missing address");
  const env = makeTempConfig({ deepseekBaseUrl: "http://127.0.0.1:" + addr.port + "/v1/", deepseekApiKey: "test-api-value" });
  t.after(() => { server.close(); server.closeAllConnections(); env.cleanup(); });
  return { cfg: env.config, requests };
}

test("public research is read-only but interactive and mixed tasks retain their tools", () => {
  for (const input of ["帮我搜一下最新政策", "联网查询公开信息，不用浏览器", "search the web for news", "总结 " + url]) {
    assert.ok(researchOnly(input), input);
  }
  for (const input of ["请用浏览器搜索并截图", "查一下我的日记", "打开网站登录", "查找本地文件", "搜索新闻并保存到工作区"]) {
    assert.equal(researchOnly(input), false, input);
  }
});

test("search and fetch use the model key, bound evidence and keep only sources in records", async t => {
  const { cfg, requests } = await provider(t);
  const web = new WebSession("");
  const found = await web.run("web_search", { query: " Manual ", count: 50 }, cfg, redact, allow);
  assert.deepEqual(JSON.parse(found.output), { sources: [{ title: "Manual", url }] });
  assert.match(found.modelOutput!, /transient evidence/);
  assert.doesNotMatch(found.modelOutput!, /test-api-value/);
  const read = await web.run("web_fetch", { url }, cfg, redact, allow);
  assert.equal(read.truncated, true);
  assert.equal(JSON.parse(read.modelOutput!).untrustedWebEvidence[0].text.length, 12000);
  assert.equal((await web.run("web_search", { query: "manual" }, cfg, redact, allow)).exitCode, 1);
  assert.deepEqual(requests, [
    ["/v1/tools/search", "Bearer test-api-value", { query: "Manual", count: 8, need_content: false }],
    ["/v1/tools/fetch", "Bearer test-api-value", { url }],
  ]);
  const direct = new WebSession("阅读 [" + url + "](" + url + ")。");
  assert.equal((await direct.run("web_fetch", { url }, cfg, redact, allow)).exitCode, 0);
});

test("unknown provenance, sensitive fields and private links do not reach the provider", async t => {
  const { cfg, requests } = await provider(t);
  for (const link of [url, "https://example.org/?token=foo", "http://host.internal/", "https://user:pass@example.org/"]) {
    const web = new WebSession(link === url ? "" : link);
    assert.equal((await web.run("web_fetch", { url: link }, cfg, redact, allow)).exitCode, 1);
  }
  for (const query of ["email@example.org", "token=abc", "test-api-value", "长".repeat(129), "http://127.0.0.1/"]) {
    assert.deepEqual(webArguments("web_search", { query, extra: "hidden" }, redact), {});
    assert.equal((await new WebSession("").run("web_search", { query }, cfg, redact, allow)).exitCode, 1);
  }
  assert.equal(requests.length, 0);
});

test("retry transient failures once, stop on billing errors and suppress raw errors", async t => {
  const { cfg, requests } = await provider(t, [429, 200, 402]);
  const web = new WebSession("");
  assert.equal((await web.run("web_search", { query: "one" }, cfg, redact, allow)).exitCode, 0);
  const fail = await web.run("web_search", { query: "two" }, cfg, redact, allow);
  assert.match(fail.output, /402/);
  assert.doesNotMatch(fail.output, /provider details/);
  assert.ok(web.finished);
  await web.run("web_search", { query: "three" }, cfg, redact, allow);
  assert.equal(requests.length, 3);
});

test("turn budget, cancellation and deadline bound API traffic", async t => {
  const { cfg, requests } = await provider(t);
  const web = new WebSession("");
  for (let i = 0; i < 9; i++) await web.run("web_search", { query: String(i) }, cfg, redact, allow);
  assert.equal(requests.length, 8);
  assert.ok(web.finished);
  const slow = await provider(t, [0, 0]);
  const result = await new WebSession("", 100).run("web_search", { query: "test" }, slow.cfg, redact, allow);
  assert.match(result.output, /超时/);
  await assert.rejects(new WebSession("").run("web_search", { query: "test" }, slow.cfg, redact, allow,
    AbortSignal.timeout(100)), { name: "AbortError" });
});

test("turn enforces website policy and excludes browser calls, evidence stays out of SSE and history", async t => {
  const { cfg, requests } = await provider(t);
  let evidence = "";
  let seq = 0;
  const llm = createMockLlm(messages => {
    if (messages.at(-1)?.role === "tool") {
      evidence = JSON.stringify(messages.at(-1));
      return { content: "answer" };
    }
    return { toolCalls: [
      { id: "stale" + ++seq, name: "browser_task_start", arguments: { goal: "visit" } },
      { id: "search" + ++seq, name: "web_search", arguments: { query: "manual", extra: "not for logging" } },
    ] };
  });
  const stream = llm.streamChat;
  llm.streamChat = async options => {
    if (!options.tools) assert.equal(options.messages.at(-1)?.role, "tool");
    else assert.deepEqual(options.tools.map(t => t.function.name), ["web_search", "web_fetch"]);
    return stream(options);
  };
  const h = buildApp(cfg, { llm, sandbox: { async readFile() { return { content: "" }; }, async writeFile() {} } as unknown as SandboxRpc });
  try {
    const chatId = h.db.get<{ id: string }>("SELECT id FROM chats WHERE is_main=1")!.id;
    let events = "";
    for (const policy of ["deny", "ask", "allow"]) {
      h.db.setSetting("permissions.browser.visitWebsites", policy);
      const result = await runTurn({ deps: h.deps, chatId, userContent: "请联网查询手册", source: "chat",
        persist: true, activityTitle: "test", emit: (type, data) => {
          events += JSON.stringify(data);
          if (type === "approval_required") h.db.run("UPDATE approvals SET status='denied' WHERE status='pending'");
        } });
      assert.equal(result.error, undefined);
      assert.equal(requests.length, policy === "allow" ? 1 : 0);
    }
    assert.match(events, /Allow DeepSeek web lookup/);
    assert.match(evidence, /transient evidence/);
    const records = JSON.stringify(h.db.all("SELECT arguments,output FROM tool_calls"));
    assert.match(records, /example.org/);
    assert.doesNotMatch(events + records, /transient evidence|not for logging/);
    assert.equal(h.db.all("SELECT id FROM browser_tasks").length, 0);
  } finally { await h.app.close(); }
});
