// Shared test helpers: temp config, real hatch-execd spawn, login, SSE parsing.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Config } from "../src/config.js";
import { hashPassword } from "../src/auth.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const TEST_PASSWORD = "test-password-123!";

export interface TempEnv {
  root: string;
  config: Config;
  cleanup(): void;
}

export function makeTempConfig(overrides: Partial<Config> = {}): TempEnv {
  const root = mkdtempSync(path.join(tmpdir(), "muse-cp-test-"));
  const home = path.join(root, "home");
  const resume = path.join(root, "resume");
  const cdc = path.join(root, "cdc");
  const execdDir = path.join(root, "execd");
  for (const d of [home, path.join(home, "workspace"), resume, cdc, execdDir]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(path.join(resume, "handoff-epoch"), "1");
  writeFileSync(path.join(resume, "execution-ready.marker"), new Date().toISOString());
  writeFileSync(path.join(resume, "hotset.manifest"), "# hotset\n");
  const config: Config = {
    port: 0,
    host: "127.0.0.1",
    dbPath: path.join(root, "db", "muse.db"),
    execdSock: path.join(execdDir, "execd.sock"),
    browserSock: path.join(execdDir, "browser.sock"),
    browserDownloadsDir: path.join(root, "browser-downloads"),
    browserThumbnailsDir: path.join(root, "browser-thumbnails"),
    resumeDir: resume,
    cdcDir: cdc,
    attachmentsDir: path.join(root, "attachments"),
    cookieSecure: false,
    passwordHash: hashPassword(TEST_PASSWORD),
    sessionSecret: "a".repeat(64),
    deepseekBaseUrl: "https://api.deepseek.com/v1",
    deepseekModel: "deepseek-flash",
    vaultKey: "v".repeat(48),
    publicOrigin: undefined,
    loginMaxFailures: 10,
    loginWindowMs: 15 * 60 * 1000,
    sessionTtlMs: 30 * 24 * 60 * 60 * 1000,
    approvalTimeoutMs: 5 * 60 * 1000,
    ...overrides,
  };
  return {
    root,
    config,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export interface ExecdProcess {
  proc: ChildProcess;
  stop(): void;
}

/** Spawn the REAL hatch-execd (sandbox/bin) against the temp layout. */
export function spawnExecd(homeDir: string, config: Config, env: NodeJS.ProcessEnv = process.env): ExecdProcess {
  const proc = spawn("python3", [path.resolve(HERE, "../../sandbox/bin/hatch-execd.py")], {
    env: {
      ...env,
      HATCH_EXECD_SOCK: config.execdSock,
      HATCH_RESUME_DIR: config.resumeDir,
      HATCH_HOME_DIR: homeDir,
      HATCH_VOLATILE_DIR: path.join(config.resumeDir, "..", "sessions"),
      HATCH_CDC_DIR: path.join(homeDir, ".hatch-db-change-signals"),
      HATCH_EXECD_TEST_MODE: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    proc,
    stop: () => {
      proc.kill("SIGTERM");
    },
  };
}

export async function waitForSocket(sockPath: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { default: net } = await import("node:net");
      await new Promise<void>((resolve, reject) => {
        const s = net.createConnection(sockPath);
        s.on("connect", () => {
          s.destroy();
          resolve();
        });
        s.on("error", reject);
      });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`socket did not appear: ${sockPath}`);
}

export async function login(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: TEST_PASSWORD }),
  });
  if (!res.ok) throw new Error(`login failed: ${res.status}`);
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) throw new Error("login did not set a cookie");
  return setCookie.split(";")[0];
}

export interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

export function parseSseBlock(block: string): SseEvent | null {
  let event = "";
  let data = "";
  for (const line of block.split("\n")) {
    if (line.startsWith("event: ")) event = line.slice(7);
    else if (line.startsWith("data: ")) data = line.slice(6);
  }
  if (!event) return null;
  try {
    return { event, data: JSON.parse(data) as Record<string, unknown> };
  } catch {
    return { event, data: {} };
  }
}

/** Stateful SSE reader — reuse across an open response (stream stays locked). */
export interface SseReader {
  nextUntil(predicate: (ev: SseEvent) => boolean, events: SseEvent[], timeoutMs?: number): Promise<SseEvent | null>;
  cancel(): void;
}

export function sseReader(response: Response): SseReader {
  if (!response.body) throw new Error("response has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  async function nextUntil(
    predicate: (ev: SseEvent) => boolean,
    events: SseEvent[],
    timeoutMs = 20000,
  ): Promise<SseEvent | null> {
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      void reader.cancel().catch(() => undefined);
    }, timeoutMs);
    try {
      while (!timedOut) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const ev = parseSseBlock(block);
          if (ev) {
            events.push(ev);
            if (predicate(ev)) return ev;
          }
        }
      }
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    nextUntil,
    cancel: () => void reader.cancel().catch(() => undefined),
  };
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
