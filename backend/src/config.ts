// Central configuration — everything is env-driven (docker-compose.yml / .env).
// Secrets are read ONLY here and never leave the control plane.

import crypto from "node:crypto";

export interface Config {
  port: number;
  host: string;
  dbPath: string;
  execdSock: string;
  browserSock: string;
  browserDownloadsDir: string;
  browserThumbnailsDir: string;
  resumeDir: string;
  cdcDir: string;
  /** Private control-plane storage for composer uploads (dir 0700 / files 0600). */
  attachmentsDir: string;
  frontendDistDir?: string;
  cookieSecure: boolean;
  /** scrypt:<salt_hex>:<derived_key_hex> — absent means login is disabled. */
  passwordHash?: string;
  sessionSecret: string;
  deepseekBaseUrl: string;
  deepseekModel: string;
  deepseekApiKey?: string;
  /** Dedicated Secure Store key (>=32 bytes). NEVER falls back to sessionSecret. */
  vaultKey?: string;
  /** Exact public origin for browser CSRF/CSWSH whitelisting. */
  publicOrigin?: string;
  loginMaxFailures: number;
  loginWindowMs: number;
  sessionTtlMs: number;
  approvalTimeoutMs: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const sessionSecret =
    env.MUSE_SESSION_SECRET && env.MUSE_SESSION_SECRET.length >= 32
      ? env.MUSE_SESSION_SECRET
      : crypto.randomBytes(32).toString("hex");
  if (!env.MUSE_SESSION_SECRET) {
    console.warn(
      "[config] MUSE_SESSION_SECRET unset — generated an ephemeral secret; sessions reset on restart",
    );
  }
  return {
    port: Number(env.PORT ?? 8787),
    host: env.HOST ?? "0.0.0.0",
    dbPath: env.DB_PATH ?? "./data/control-plane/muse.db",
    execdSock: env.HATCH_EXECD_SOCK ?? "/run/hatch/execd/execd.sock",
    browserSock: env.HATCH_BROWSER_SOCK ?? "/run/hatch/browser/browser.sock",
    browserDownloadsDir: env.MUSE_BROWSER_DOWNLOADS_DIR ?? "./data/browser-downloads",
    browserThumbnailsDir: env.MUSE_BROWSER_THUMBNAILS_DIR ?? "./data/control-plane/browser-thumbnails",
    resumeDir: env.HATCH_RESUME_DIR ?? "/run/hatch/resume",
    cdcDir: env.HATCH_CDC_DIR ?? "/home/hatch/.hatch-db-change-signals",
    attachmentsDir: env.MUSE_ATTACHMENTS_DIR ?? "./data/control-plane/attachments",
    frontendDistDir: env.FRONTEND_DIST_DIR || undefined,
    cookieSecure: (env.COOKIE_SECURE ?? "false") === "true",
    passwordHash: env.MUSE_ADMIN_PASSWORD_HASH || undefined,
    sessionSecret,
    deepseekBaseUrl: env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com/v1",
    deepseekModel: env.DEEPSEEK_MODEL ?? "deepseek-flash",
    deepseekApiKey: env.DEEPSEEK_API_KEY || undefined,
    vaultKey: env.MUSE_VAULT_KEY && env.MUSE_VAULT_KEY.length >= 32 ? env.MUSE_VAULT_KEY : undefined,
    publicOrigin: env.MUSE_PUBLIC_ORIGIN || undefined,
    loginMaxFailures: Number(env.LOGIN_MAX_FAILURES ?? 10),
    loginWindowMs: Number(env.LOGIN_WINDOW_MS ?? 15 * 60 * 1000),
    sessionTtlMs: Number(env.SESSION_TTL_MS ?? 30 * 24 * 60 * 60 * 1000),
    approvalTimeoutMs: Number(env.APPROVAL_TIMEOUT_MS ?? 5 * 60 * 1000),
  };
}
