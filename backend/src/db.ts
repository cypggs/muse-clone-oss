// SQLite WAL persistence layer (node:sqlite, zero native dependencies).
// - Auto schema creation + WAL mode on open.
// - Seeds the single permanent Main chat, default settings and two paused
//   sample scheduled tasks.
// - Emits file-based CDC change signals into the CDC dir and refreshes
//   db-clean.proof in the resume dir on every key mutation
//   (ARCHITECTURE.md pillar 5).

import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";

export function nowIso(): string {
  return new Date().toISOString();
}

export function uuid(): string {
  return crypto.randomUUID();
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  is_main INTEGER NOT NULL DEFAULT 0,
  last_message_preview TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  reasoning_content TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, created_at);
CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  name TEXT NOT NULL,
  arguments TEXT NOT NULL,
  status TEXT NOT NULL,
  output TEXT,
  exit_code INTEGER,
  truncated INTEGER,
  duration_ms INTEGER,
  approval_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tool_calls_message ON tool_calls(message_id);
CREATE INDEX IF NOT EXISTS idx_tool_calls_chat ON tool_calls(chat_id, created_at);
CREATE TABLE IF NOT EXISTS activities (
  id TEXT PRIMARY KEY,
  chat_id TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activities_created ON activities(created_at);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  chat_id TEXT,
  tool_call_id TEXT,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE TABLE IF NOT EXISTS scheduled_tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  cron_expr TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  last_run_at TEXT,
  last_run_summary TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  user_agent TEXT,
  created_at TEXT NOT NULL,
  last_active_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS usage_stats (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL DEFAULT 0
);

-- ---------------------------------------------------------------------------
-- Phase 2 (browser use) — additive-only migrations, versioned via
-- PRAGMA user_version. Never alters or drops Phase 1 tables/columns.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS browser_windows (
  id TEXT PRIMARY KEY,
  profile_name TEXT NOT NULL DEFAULT 'default',
  status TEXT NOT NULL DEFAULT 'open',
  controller TEXT NOT NULL DEFAULT 'idle',
  control_epoch INTEGER NOT NULL DEFAULT 1,
  controller_session_id TEXT,
  takeover_allowed INTEGER NOT NULL DEFAULT 1,
  current_url TEXT NOT NULL DEFAULT '',
  hostname TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  tabs_json TEXT NOT NULL DEFAULT '[]',
  active_task_id TEXT,
  last_task_status TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS browser_tasks (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  message_id TEXT,
  window_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'chat',
  takeover_allowed INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL DEFAULT '',
  goal TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  step_label TEXT NOT NULL DEFAULT '',
  current_url TEXT NOT NULL DEFAULT '',
  hostname TEXT NOT NULL DEFAULT '',
  thumbnail_version INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  error TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  steps_count INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_browser_tasks_chat ON browser_tasks(chat_id, created_at);
CREATE TABLE IF NOT EXISTS browser_writes (
  fingerprint TEXT PRIMARY KEY,
  task_id TEXT NOT NULL UNIQUE REFERENCES browser_tasks(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK(state IN ('pending','sent','verified','unknown')),
  updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS browser_task_steps (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES browser_tasks(id) ON DELETE CASCADE,
  step_index INTEGER NOT NULL,
  action TEXT NOT NULL,
  label TEXT NOT NULL,
  url TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_browser_steps_task ON browser_task_steps(task_id, step_index);
CREATE TABLE IF NOT EXISTS browser_interactions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES browser_tasks(id) ON DELETE CASCADE,
  window_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  title TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  hostname TEXT,
  origin TEXT,
  username_label TEXT,
  password_label TEXT,
  vault_available INTEGER,
  has_saved_credential INTEGER,
  saved_credential_id TEXT,
  saved_credential_label TEXT,
  options_json TEXT,
  answer_summary TEXT,
  captcha_attempts INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_browser_interactions_task ON browser_interactions(task_id, created_at);
CREATE TABLE IF NOT EXISTS secure_credentials (
  id TEXT PRIMARY KEY,
  origin TEXT NOT NULL,
  hostname TEXT NOT NULL,
  label TEXT NOT NULL,
  username_masked TEXT NOT NULL,
  payload_enc BLOB NOT NULL,
  iv BLOB NOT NULL,
  auth_tag BLOB NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  agent_policy TEXT NOT NULL DEFAULT 'ask',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_secure_credentials_origin_label ON secure_credentials(origin, label);
CREATE TABLE IF NOT EXISTS browser_downloads (
  id TEXT PRIMARY KEY,
  window_id TEXT NOT NULL,
  task_id TEXT,
  filename TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  sandbox_path TEXT,
  created_at TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- Phase 3 (CAS-201) — composer attachments + browser-task activity linkage.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  storage_path TEXT NOT NULL,
  sandbox_path TEXT,
  width INTEGER,
  height INTEGER,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);
CREATE INDEX IF NOT EXISTS idx_attachments_chat ON attachments(chat_id, created_at);
`;

export class Db {
  readonly sqlite: DatabaseSync;
  private cdcSeq = 0;

  constructor(readonly cfg: Config) {
    const dir = path.dirname(cfg.dbPath);
    fs.mkdirSync(dir, { recursive: true });
    this.sqlite = new DatabaseSync(cfg.dbPath);
    this.sqlite.exec("PRAGMA journal_mode=WAL;");
    this.sqlite.exec("PRAGMA foreign_keys=ON;");
    this.sqlite.exec("PRAGMA busy_timeout=5000;");
    this.sqlite.exec(SCHEMA);
    this.migrate();
    this.seed();
    this.writeDbCleanProof("startup");
  }

  /** Incremental additive migrations, versioned via PRAGMA user_version. */
  private migrate(): void {
    let current = (this.sqlite.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (current < 2) {
      // v2 — Phase 2 browser use: messages anchoring columns (additive).
      for (const ddl of [
        "ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat'",
        "ALTER TABLE messages ADD COLUMN browser_task_id TEXT",
        "ALTER TABLE messages ADD COLUMN browser_interaction_id TEXT",
        "CREATE INDEX IF NOT EXISTS idx_messages_kind ON messages(chat_id, kind, created_at)",
      ]) {
        try {
          this.sqlite.exec(ddl);
        } catch {
          /* column/index already exists */
        }
      }
      current = 2;
    }
    if (current < 3) {
      // v3 — Phase 3 (CAS-201): live browser-task activities + composer
      // attachments + interactive browsing default aligned with muse.ai.
      for (const ddl of [
        "ALTER TABLE activities ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat'",
        "ALTER TABLE activities ADD COLUMN browser_task_id TEXT",
        "CREATE INDEX IF NOT EXISTS idx_activities_browser_task ON activities(browser_task_id)",
      ]) {
        try {
          this.sqlite.exec(ddl);
        } catch {
          /* column/index already exists */
        }
      }
      // Legacy seeded instances default interactive browsing to "ask" —
      // upgrade them to "allow" (users can still change it in Settings).
      this.sqlite.exec(
        "UPDATE settings SET value = 'allow' WHERE key = 'permissions.browser.visitWebsites' AND value = 'ask'",
      );
      current = 3;
    }
    this.sqlite.exec(`PRAGMA user_version = ${current}`);
  }

  // -- generic helpers ------------------------------------------------------

  run(sql: string, ...params: unknown[]) {
    return this.sqlite.prepare(sql).run(...(params as never[]));
  }

  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | undefined {
    return this.sqlite.prepare(sql).get(...(params as never[])) as T | undefined;
  }

  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
    return this.sqlite.prepare(sql).all(...(params as never[])) as T[];
  }

  // -- file-based CDC ---------------------------------------------------------

  /** Emit `<table>.<epoch_ms>.<seq>.<hash16>` change signal + refresh proof. */
  signal(table: string, payload: unknown): void {
    this.cdcSeq += 1;
    const epoch = Date.now();
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    const hash = crypto.createHash("sha256").update(body ?? "").digest("hex").slice(0, 16);
    const name = `${table}.${epoch}.${this.cdcSeq}.${hash}`;
    try {
      fs.mkdirSync(this.cfg.cdcDir, { recursive: true });
      fs.writeFileSync(path.join(this.cfg.cdcDir, name), String(body ?? "").slice(0, 4096));
    } catch {
      /* CDC dir not mounted (local dev) — persistence itself is unaffected */
    }
    this.writeDbCleanProof(table);
  }

  writeDbCleanProof(reason: string): void {
    try {
      fs.mkdirSync(this.cfg.resumeDir, { recursive: true });
      const chats = (this.get<{ n: number }>("SELECT COUNT(*) AS n FROM chats")?.n ?? 0);
      const messages = (this.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages")?.n ?? 0);
      fs.writeFileSync(
        path.join(this.cfg.resumeDir, "db-clean.proof"),
        JSON.stringify(
          {
            checkedAt: nowIso(),
            reason,
            dbPath: this.cfg.dbPath,
            journalMode: "wal",
            chats,
            messages,
          },
          null,
          2,
        ),
      );
    } catch {
      /* resume dir not mounted (local dev) */
    }
  }

  // -- seeds ------------------------------------------------------------------

  private seed(): void {
    if (!this.get("SELECT id FROM chats WHERE is_main = 1 LIMIT 1")) {
      const t = nowIso();
      this.run(
        "INSERT INTO chats (id, title, is_main, last_message_preview, created_at, updated_at) VALUES (?, ?, 1, '', ?, ?)",
        uuid(),
        "Main chat",
        t,
        t,
      );
      this.signal("chats", { seed: "main" });
    }
    const defaults: Record<string, string> = {
      "appearance.theme": "system",
      "appearance.accentColor": "terracotta",
      "permissions.shellApprovalPolicy": "ask_risky",
      "permissions.allowedEgressMode": "standard",
      "permissions.browser.visitWebsites": "allow",
      "permissions.browser.downloadFiles": "ask",
      "permissions.browser.fillSavedCredentials": "ask",
      "permissions.browser.allowCronAutoLogin": "false",
      "agent.name": "muse",
      "agent.avatarPreset": "muse-default",
    };
    for (const [key, value] of Object.entries(defaults)) {
      if (!this.get("SELECT key FROM settings WHERE key = ?", key)) {
        this.run("INSERT INTO settings (key, value) VALUES (?, ?)", key, value);
      }
    }
    if (this.get<{ n: number }>("SELECT COUNT(*) AS n FROM scheduled_tasks")?.n === 0) {
      const t = nowIso();
      const samples = [
        {
          title: "Morning briefing",
          prompt: "Give me a short morning briefing: check the workspace, then summarize anything notable.",
          cronExpr: "0 9 * * *",
        },
        {
          title: "Weekly memory review",
          prompt: "Review MEMORY.md and USER.md: suggest 3 concrete updates based on recent conversations.",
          cronExpr: "0 18 * * 0",
        },
      ];
      for (const s of samples) {
        this.run(
          "INSERT INTO scheduled_tasks (id, title, prompt, cron_expr, status, created_at) VALUES (?, ?, ?, ?, 'paused', ?)",
          uuid(),
          s.title,
          s.prompt,
          s.cronExpr,
          t,
        );
      }
      this.signal("scheduled_tasks", { seed: "samples" });
    }
  }

  // -- settings ---------------------------------------------------------------

  getSetting(key: string): string | undefined {
    return this.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key)?.value;
  }

  setSetting(key: string, value: string): void {
    this.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
    this.signal("settings", { key, value });
  }

  // -- usage --------------------------------------------------------------------

  bumpUsage(key: string, delta: number): void {
    this.run(
      "INSERT INTO usage_stats (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = value + excluded.value",
      key,
      delta,
    );
  }

  getUsage(): Record<string, number> {
    const rows = this.all<{ key: string; value: number }>("SELECT key, value FROM usage_stats");
    const out: Record<string, number> = {
      totalMessages: 0,
      totalToolCalls: 0,
      promptTokens: 0,
      completionTokens: 0,
    };
    for (const r of rows) out[r.key] = r.value;
    return out;
  }

  close(): void {
    this.sqlite.close();
  }
}
