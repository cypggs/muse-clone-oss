// Auth Gate (shared/CONTRACTS.md Part A):
//   * scrypt password verification with constant-time comparison
//   * HMAC-SHA256 signed `muse_session` cookie bound to a server-side
//     auth_sessions row (instant revocation, Devices list, logout)
//   * per-IP login rate limiting (10 failures / 15 min -> 429)

import crypto from "node:crypto";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { nowIso, uuid } from "./db.js";

export const SESSION_COOKIE = "muse_session";

// ---------------------------------------------------------------------------
// scrypt password verification
// ---------------------------------------------------------------------------

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const saltHex = parts[1];
  const keyHex = parts[2];
  if (!saltHex || !keyHex) return false;
  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(saltHex, "hex");
    expected = Buffer.from(keyHex, "hex");
  } catch {
    return false;
  }
  if (salt.length === 0 || expected.length === 0) return false;
  const derived = crypto.scryptSync(password, salt, expected.length);
  return crypto.timingSafeEqual(derived, expected);
}

/** Test/dev helper — produces the `scrypt:<salt>:<key>` hash format. */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, 64);
  return `scrypt:${salt.toString("hex")}:${key.toString("hex")}`;
}

// ---------------------------------------------------------------------------
// Signed session cookie <sessionId>.<hmac-sha256(sessionId)>
// ---------------------------------------------------------------------------

function signature(sessionSecret: string, sessionId: string): string {
  return crypto.createHmac("sha256", sessionSecret).update(sessionId).digest("hex");
}

export function mintCookie(sessionSecret: string, sessionId: string): string {
  return `${sessionId}.${signature(sessionSecret, sessionId)}`;
}

export function parseCookie(
  sessionSecret: string,
  raw: string | undefined,
): string | null {
  if (!raw) return null;
  const dot = raw.lastIndexOf(".");
  if (dot <= 0) return null;
  const sessionId = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  const expected = signature(sessionSecret, sessionId);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return sessionId;
}

export function cookieHeader(cfg: Config, sessionId: string, maxAgeSec: number): string {
  const parts = [
    `${SESSION_COOKIE}=${mintCookie(cfg.sessionSecret, sessionId)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${maxAgeSec}`,
  ];
  if (cfg.cookieSecure) parts.push("Secure");
  return parts.join("; ");
}

export function clearCookieHeader(cfg: Config): string {
  const parts = [`${SESSION_COOKIE}=`, "HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=0"];
  if (cfg.cookieSecure) parts.push("Secure");
  return parts.join("; ");
}

// ---------------------------------------------------------------------------
// Server-side sessions
// ---------------------------------------------------------------------------

export interface SessionInfo {
  id: string;
  userAgent: string;
  createdAt: string;
  lastActiveAt: string;
  current: boolean;
}

export class SessionStore {
  constructor(
    private db: Db,
    private cfg: Config,
  ) {}

  create(userAgent: string): string {
    const id = uuid();
    const t = nowIso();
    this.db.run(
      "INSERT INTO auth_sessions (id, user_agent, created_at, last_active_at) VALUES (?, ?, ?, ?)",
      id,
      userAgent.slice(0, 300),
      t,
      t,
    );
    this.db.signal("auth_sessions", { id, action: "create" });
    return id;
  }

  /** Returns the session id if the cookie is valid and the session live. */
  resolve(rawCookie: string | undefined): string | null {
    const sessionId = parseCookie(this.cfg.sessionSecret, rawCookie);
    if (!sessionId) return null;
    const row = this.db.get<{ id: string; revoked_at: string | null; last_active_at: string }>(
      "SELECT id, revoked_at, last_active_at FROM auth_sessions WHERE id = ?",
      sessionId,
    );
    if (!row || row.revoked_at) return null;
    const lastActive = Date.parse(row.last_active_at);
    if (Date.now() - lastActive > this.cfg.sessionTtlMs) return null;
    // touch last-active at most once a minute
    if (Date.now() - lastActive > 60_000) {
      this.db.run("UPDATE auth_sessions SET last_active_at = ? WHERE id = ?", nowIso(), sessionId);
    }
    return sessionId;
  }

  revoke(id: string): void {
    this.db.run("UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", nowIso(), id);
    this.db.signal("auth_sessions", { id, action: "revoke" });
  }

  list(currentId: string | null): SessionInfo[] {
    const rows = this.db.all<{
      id: string;
      user_agent: string;
      created_at: string;
      last_active_at: string;
      revoked_at: string | null;
    }>(
      "SELECT id, user_agent, created_at, last_active_at, revoked_at FROM auth_sessions WHERE revoked_at IS NULL ORDER BY last_active_at DESC LIMIT 50",
    );
    return rows.map((r) => ({
      id: r.id,
      userAgent: r.user_agent,
      createdAt: r.created_at,
      lastActiveAt: r.last_active_at,
      current: r.id === currentId,
    }));
  }
}

// ---------------------------------------------------------------------------
// Login rate limiter (per-IP sliding window)
// ---------------------------------------------------------------------------

export class LoginRateLimiter {
  private failures = new Map<string, number[]>();

  constructor(private cfg: Config) {}

  /** Throws string "429" when the limit is exceeded. */
  check(ip: string): void {
    const windowStart = Date.now() - this.cfg.loginWindowMs;
    const attempts = (this.failures.get(ip) ?? []).filter((t) => t > windowStart);
    if (attempts.length >= this.cfg.loginMaxFailures) {
      throw new Error("429");
    }
  }

  recordFailure(ip: string): void {
    const windowStart = Date.now() - this.cfg.loginWindowMs;
    const attempts = (this.failures.get(ip) ?? []).filter((t) => t > windowStart);
    attempts.push(Date.now());
    this.failures.set(ip, attempts);
  }

  reset(ip: string): void {
    this.failures.delete(ip);
  }
}
