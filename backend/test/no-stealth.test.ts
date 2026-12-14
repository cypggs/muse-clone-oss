// Dependency policy guard (P1 #15): no CAPTCHA solvers / stealth plugins may
// ever be introduced anywhere in the repository.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BANNED = [
  "playwright-stealth",
  "puppeteer-extra",
  "puppeteer-extra-plugin-stealth",
  "2captcha",
  "@2captcha",
  "anticaptcha",
  "capsolver",
  "capmonster",
  "node-captcha-solver",
];

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../");

function* packageJsonFiles(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".git")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* packageJsonFiles(full);
    } else if (entry.name === "package.json") {
      yield full;
    }
  }
}

test("no stealth/solver dependencies anywhere in the repo", () => {
  const offenders: string[] = [];
  for (const file of packageJsonFiles(REPO_ROOT)) {
    const raw = fs.readFileSync(file, "utf-8");
    for (const banned of BANNED) {
      // match dependency name boundaries
      const re = new RegExp(`"${banned}(@|/|"|:)`, "i");
      if (re.test(raw)) offenders.push(`${path.relative(REPO_ROOT, file)}: ${banned}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("sidecar launches Chromium with the renderer sandbox and without --no-sandbox", () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, "browser-sidecar/src/browser.ts"), "utf-8");
  assert.match(src, /chromiumSandbox:\s*true/);
  // Never passed inside launchPersistentContext args (proc audit helper may inspect cmdline).
  const launchBlock = src.match(/launchPersistentContext\([\s\S]*?\}\);/);
  assert.ok(launchBlock, "launchPersistentContext block found");
  assert.doesNotMatch(launchBlock[0], /["']--no-sandbox["']/);
});
