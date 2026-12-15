import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

async function loadBundledTsModule(entryPoint) {
  const bundled = await build({
    entryPoints: [entryPoint],
    bundle: true,
    format: "esm",
    platform: "browser",
    write: false,
  });
  const code = bundled.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
  return import(dataUrl);
}

test("switching conversations and delayed sends preserve independent drafts", async () => {
  const { editDraft, attachDraft, clearSentDraft } = await loadBundledTsModule("./src/lib/drafts.ts");
  let drafts = editDraft(new Map(), "main", "private draft");
  drafts = editDraft(drafts, null, "research");
  const sent = drafts.get(null);
  drafts = attachDraft(drafts, "side");
  assert.equal(drafts.has(null), false);
  assert.equal(drafts.get("side"), sent);
  const edited = editDraft(drafts, "side", "research");
  assert.equal(clearSentDraft(edited, "side", sent), edited);
  assert.equal(clearSentDraft(drafts, "side", sent).has("side"), false);
  assert.equal(editDraft(drafts, "side", "").get("main").text, "private draft");
});
