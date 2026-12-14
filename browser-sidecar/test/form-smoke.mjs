// Run after npm run build in the Chromium sidecar image with an isolated
// profile and --network none. No website, credentials or LLM required.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserManager } from "../dist/browser.js";
import { loadConfig } from "../dist/config.js";

test("snapshot refs select the exact node, including duplicate buttons and textareas", async () => {
  const dir = await mkdtemp(join(tmpdir(), "form-"));
  const manager = new BrowserManager({
    ...loadConfig(), profileDir: join(dir, "profile"), downloadsDir: join(dir, "downloads"),
  });
  const windowId = "test";
  try {
    await manager.openWindow({ windowId });
    const page = manager.activeTab(manager.getWindow(windowId)).page;
    await page.setContent(`
      <nav><button onclick="wrong++">Exit</button></nav>
      <div><textarea placeholder="Note"></textarea></div>
      <div><textarea placeholder="Note" oninput="document.querySelector('main button').disabled=false"></textarea></div>
      <main><button disabled onclick="saved.push(document.querySelectorAll('textarea')[1].value)">Save</button></main>
      <input type="password"><script>var wrong=0, saved=[];</script>
    `);
    const { controlEpoch: epoch } = await manager.setController({ windowId, controller: "agent" });
    const ctx = { windowId, actor: "agent", epoch };
    const observe = async () => (await manager.observe({ windowId })).elements;
    const before = await observe();
    assert.equal(before[3].disabled, true);
    await assert.rejects(manager.type({ ...ctx, ref: "e3", text: "blocked", expectedOrigin: "https://different.example" }), { code: "ORIGIN_MISMATCH" });
    const text = "合成测试内容🌿\n第二行\n".repeat(80);
    await manager.type({ ...ctx, ref: "e3", clear: true, exactDraft: true, text });
    await assert.rejects(manager.type({ ...ctx, ref: "e3", clear: true, exactDraft: true, text: "overwrite" }), /no longer empty/);
    const after = await observe();
    assert.equal(after[1].textLength, 0);
    assert.equal(after[2].textLength, text.length);
    assert.equal(after[2].focused, true);
    assert.equal(after[3].disabled, false);
    assert.equal(after[4].textLength, undefined);
    assert.ok(!JSON.stringify(after).includes("合成测试内容"));
    await assert.rejects(manager.type({ ...ctx, ref: "e5", text }), { code: "PASSWORD_FIELD_BLOCKED" });
    await manager.click({ ...ctx, ref: "e4" });
    await page.evaluate(() => {
      const button = document.querySelector("main button");
      button.replaceWith(button.cloneNode(true));
    });
    await assert.rejects(manager.click({ ...ctx, ref: "e4" }), { code: "INVALID_PARAMS" });
    assert.deepEqual(await page.evaluate(() => ({ saved, wrong })), { saved: [text], wrong: 0 });
  } finally {
    await manager.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("identifier-first login never fills a hidden password and rechecks the actual field", async () => {
  const dir = await mkdtemp(join(tmpdir(), "login-"));
  const manager = new BrowserManager({
    ...loadConfig(), profileDir: join(dir, "profile"), downloadsDir: join(dir, "downloads"),
  });
  const windowId = "login";
  const expectedOrigin = "https://login.example";
  try {
    await manager.openWindow({ windowId });
    const page = manager.activeTab(manager.getWindow(windowId)).page;
    await page.route(expectedOrigin + "/**", route => route.fulfill({ contentType: "text/html",
      body: '<form><input type="text" name="identifier" autocomplete="username"><input hidden type="password" name="pwd"></form>' }));
    await page.goto(expectedOrigin);
    const { controlEpoch: epoch } = await manager.setController({ windowId, controller: "agent" });
    const params = { windowId, actor: "agent", epoch, expectedOrigin, username: "example", password: "fixture" };
    const observed = (await manager.observe({ windowId })).signals;
    const failure = await manager.fillCredentials(params).then(() => "unexpected success", e => e.code || e.name);
    assert.deepEqual([observed.hasPasswordInput, observed.identifierOnly, failure], [false, true, "LOGIN_FORM_NOT_READY"]);
    assert.deepEqual(await page.locator("input").evaluateAll(inputs => inputs.map(i => i.value)), ["", ""]);
    await page.evaluate(() => {
      document.querySelector("form").insertAdjacentHTML("beforeend", '<input type="password" name="pwd">');
    });
    const second = (await manager.observe({ windowId })).signals;
    assert.equal(second.hasPasswordInput, true);
    assert.ok(!second.identifierOnly);
    await assert.rejects(manager.fillCredentials({ ...params, expectedOrigin: "https://other.example" }), { code: "ORIGIN_MISMATCH" });
    await manager.fillCredentials(params);
    assert.deepEqual(await page.locator("input").evaluateAll(inputs => inputs.map(i => i.value)), ["example", "", "fixture"]);
    await page.setContent('<input type="password" readonly><input type="password" disabled><input type="password" style="opacity:0">');
    assert.equal((await manager.observe({ windowId })).signals.hasPasswordInput, false);
    await assert.rejects(manager.fillCredentials(params), { code: "LOGIN_FORM_NOT_READY" });
  } finally {
    await manager.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
