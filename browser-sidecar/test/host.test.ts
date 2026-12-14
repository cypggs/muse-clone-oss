// cgroup v2 memory working-set accounting tests (browser-sidecar/src/host.ts).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readMemoryWatermarks } from "../src/host.js";

test("readMemoryWatermarks subtracts reclaimable inactive_file from memory.current", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-cgroup-test-"));
  try {
    fs.writeFileSync(path.join(dir, "memory.current"), "713424896\n");
    fs.writeFileSync(path.join(dir, "memory.max"), "943718400\n");
    fs.writeFileSync(
      path.join(dir, "memory.stat"),
      "anon 376340480\nfile 316837888\ninactive_file 119140352\nactive_file 180002816\n",
    );
    const wm = readMemoryWatermarks(dir);
    assert.equal(wm.currentBytes, 713424896 - 119140352);
    assert.equal(wm.maxBytes, 943718400);
    assert.ok(wm.usedRatio > 0.62 && wm.usedRatio < 0.64, `unexpected ratio: ${wm.usedRatio}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readMemoryWatermarks falls back cleanly when memory.stat is absent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-cgroup-nostat-"));
  try {
    fs.writeFileSync(path.join(dir, "memory.current"), "500000000\n");
    fs.writeFileSync(path.join(dir, "memory.max"), "1000000000\n");
    const wm = readMemoryWatermarks(dir);
    assert.equal(wm.currentBytes, 500000000);
    assert.equal(wm.usedRatio, 0.5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
