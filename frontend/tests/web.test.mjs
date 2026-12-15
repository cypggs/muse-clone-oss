import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

const bundle = await build({
  entryPoints: ["./src/components/ToolCallCard.tsx"],
  bundle: true, jsx: "automatic", format: "cjs", platform: "node",
  packages: "external", write: false,
});
const mod = { exports: {} };
new Function("module", "exports", "require", bundle.outputFiles[0].text)(
  mod, mod.exports, createRequire(import.meta.url)
);

test("web cards show the query, clickable sources and safe text", () => {
  const { ToolCallCard, webSources, WebSources } = mod.exports;
  const output = JSON.stringify({ sources: [
    { title: "Bad", url: "javascript:alert(1)" },
    { title: "Bad", url: "https://user:pass@example.com/" },
    { title: "<script>hello</script>", url: "https://example.com/source", date: "2026-01-01" },
  ] });
  const card = renderToStaticMarkup(createElement(ToolCallCard, {
    toolCall: { name: "web_search", arguments: { count: 5, query: "example topic" }, output, status: "completed", exitCode: 0 },
  }));
  assert.match(card, /Web search.*example topic.*1 source/);
  assert.doesNotMatch(card, /exit 0/);
  const links = renderToStaticMarkup(createElement(WebSources, { sources: webSources(output) }));
  assert.match(links, /href="https:\/\/example.com\/source".*noopener noreferrer/);
  assert.match(links, /&lt;script&gt;.*example.com · 2026-01-01/);
  assert.doesNotMatch(links, /<script>|javascript:|user:pass/);
  assert.deepEqual(webSources("not JSON"), []);
});
