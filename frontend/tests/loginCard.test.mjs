import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

const bundle = await build({
  entryPoints: ["./src/components/BrowserInteractionCard.tsx"],
  bundle: true, jsx: "automatic", format: "cjs", platform: "node",
  packages: "external", write: false,
});
const mod = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(
  mod, mod.exports, createRequire(import.meta.url)
);

test("account-first card offers only takeover until an actual password step", () => {
  const render = options => renderToStaticMarkup(createElement(mod.exports.BrowserInteractionCard, {
    takeoverAllowed: true,
    interaction: {
      kind: "login", status: "pending", hostname: "id.example", origin: "https://id.example",
      prompt: "Continue in browser", options, hasSavedCredential: true, savedCredentialId: "fixture",
    },
  }));
  const first = render(["takeover"]);
  assert.match(first, /Continue in browser/);
  assert.match(first, /Take over browser/);
  assert.doesNotMatch(first, /Use saved login|>Add</);
  const next = render(undefined);
  assert.match(next, /Use saved login/);
  assert.match(next, />Add</);
});
