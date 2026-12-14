// Phase 3 (CAS-201) migration v3 tests:
//   - fresh databases land on user_version 3 with attachments table + kind
//   - legacy (v2) databases upgrade: activities kind/browser_task_id columns,
//     attachments table, and permissions.browser.visitWebsites ask -> allow.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Db } from "../src/db.js";
import { makeTempConfig } from "./helpers.js";

test("fresh database: user_version 3, attachments table, visitWebsites allow", () => {
  const env = makeTempConfig();
  try {
    const db = new Db(env.config);
    const version = db.get<{ user_version: number }>("PRAGMA user_version")!.user_version;
    assert.equal(version, 3);
    assert.equal(db.getSetting("permissions.browser.visitWebsites"), "allow");
    assert.equal(db.getSetting("permissions.browser.downloadFiles"), "ask");
    assert.equal(db.getSetting("permissions.browser.fillSavedCredentials"), "ask");
    assert.equal(db.getSetting("permissions.browser.allowCronAutoLogin"), "false");
    const cols = db.all<{ name: string }>("PRAGMA table_info(activities)");
    assert.ok(cols.some((c) => c.name === "kind"));
    assert.ok(cols.some((c) => c.name === "browser_task_id"));
    const table = db.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'attachments'",
    );
    assert.ok(table, "attachments table exists");
    const indexes = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index'");
    assert.ok(indexes.some((i) => i.name === "idx_attachments_message"));
    assert.ok(indexes.some((i) => i.name === "idx_attachments_chat"));
    db.close();
  } finally {
    env.cleanup();
  }
});

test("legacy v2 database upgrades: activities columns, attachments, ask -> allow", () => {
  const env = makeTempConfig();
  try {
    fs.mkdirSync(path.dirname(env.config.dbPath), { recursive: true });
    // Simulate a Phase 2 legacy database: schema present, user_version 2, and
    // the old seeded 'ask' interactive browsing default.
    const raw = new DatabaseSync(env.config.dbPath);
    raw.exec("PRAGMA journal_mode=WAL;");
    raw.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    raw.exec("INSERT INTO settings (key, value) VALUES ('permissions.browser.visitWebsites', 'ask');");
    raw.exec("INSERT INTO settings (key, value) VALUES ('appearance.theme', 'dark');");
    raw.exec("PRAGMA user_version = 2;");
    raw.close();

    const db = new Db(env.config);
    assert.equal(db.get<{ user_version: number }>("PRAGMA user_version")!.user_version, 3);
    assert.equal(db.getSetting("permissions.browser.visitWebsites"), "allow", "legacy ask upgrades to allow");
    assert.equal(db.getSetting("appearance.theme"), "dark", "other settings preserved");
    const cols = db.all<{ name: string }>("PRAGMA table_info(activities)");
    assert.ok(cols.some((c) => c.name === "kind"));
    assert.ok(cols.some((c) => c.name === "browser_task_id"));
    const table = db.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'attachments'",
    );
    assert.ok(table, "attachments table created by v3 migration");
    db.close();
  } finally {
    env.cleanup();
  }
});
