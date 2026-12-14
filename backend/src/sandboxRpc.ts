// Control Plane -> Sandbox UDS NDJSON RPC client (shared/CONTRACTS.md Part F).
// One short-lived connection per request: request line in, single response
// line out. The socket never leaves the control plane host.

import net from "node:net";

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
  cwd: string;
}

export interface ReadFileResult {
  path: string;
  content: string;
  sizeBytes: number;
  truncated: boolean;
  updatedAt: string;
}

export interface WriteFileResult {
  path: string;
  sizeBytes: number;
  updatedAt: string;
}

export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
  updatedAt: string;
}

export interface SandboxStatus {
  ready: boolean;
  readyTimestamp: string | null;
  handoffEpoch: number;
  listeningPortsCount: number;
  uptimeSec: number;
  bootedAt?: string;
  memoryRssKb: number;
  homeDiskUsedBytes: number;
  artifacts: string[];
  cdcSignals: string[];
}

export interface ResetResult {
  ok: boolean;
  handoffEpoch: number;
  readyTimestamp: string;
}

export class SandboxError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SandboxError";
  }
}

export interface SandboxRpc {
  exec(params: { sessionId: string; command: string; cwd?: string; timeoutSec?: number }): Promise<ExecResult>;
  readFile(params: { path: string; startLine?: number; endLine?: number; maxBytes?: number }): Promise<ReadFileResult>;
  writeFile(params: { path: string; content: string; mode?: "overwrite" | "append" }): Promise<WriteFileResult>;
  /** Symlink-safe exclusive binary write (browser download delivery). */
  writeBinaryExclusive(params: { filenameBase: string; dataBase64: string }): Promise<WriteFileResult>;
  /** Symlink-safe exclusive composer-upload delivery into workspace/uploads. */
  writeUploadExclusive(params: { filenameBase: string; dataBase64: string }): Promise<WriteFileResult>;
  listDir(params: { path: string }): Promise<{ path: string; entries: DirEntry[] }>;
  status(): Promise<SandboxStatus>;
  resetVolatile(): Promise<ResetResult>;
  ping(): Promise<boolean>;
}

let reqCounter = 0;

export function createSandboxRpc(socketPath: string, defaultTimeoutMs = 130_000): SandboxRpc {
  async function rpc<T>(method: string, params: Record<string, unknown>, timeoutMs = defaultTimeoutMs): Promise<T> {
    reqCounter += 1;
    const id = `cp-${process.pid}-${Date.now()}-${reqCounter}`;
    return new Promise<T>((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new SandboxError("SANDBOX_TIMEOUT", `sandbox RPC ${method} timed out`));
        }
      }, timeoutMs);

      socket.on("connect", () => {
        socket.write(JSON.stringify({ id, method, params }) + "\n");
      });
      socket.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new SandboxError("SANDBOX_UNREACHABLE", `cannot reach hatch-execd: ${err.message}`));
        }
      });

      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf-8");
        const nl = buffer.indexOf("\n");
        if (nl === -1) return;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          try {
            const response = JSON.parse(buffer.slice(0, nl)) as {
              ok: boolean;
              result?: T;
              error?: { code: string; message: string };
            };
            if (response.ok) resolve(response.result as T);
            else reject(new SandboxError(response.error?.code ?? "UNKNOWN", response.error?.message ?? "sandbox error"));
          } catch (err) {
            reject(new SandboxError("BAD_RESPONSE", `malformed sandbox response: ${(err as Error).message}`));
          }
        }
      });
      socket.on("close", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new SandboxError("SANDBOX_UNREACHABLE", "hatch-execd closed connection without a response"));
        }
      });
    });
  }

  return {
    exec: (params) => rpc<ExecResult>("exec", { ...params }),
    readFile: (params) => rpc<ReadFileResult>("read_file", { ...params }),
    writeFile: (params) => rpc<WriteFileResult>("write_file", { ...params }),
    writeBinaryExclusive: (params) => rpc<WriteFileResult>("write_binary_exclusive", { ...params }),
    writeUploadExclusive: (params) => rpc<WriteFileResult>("write_upload_exclusive", { ...params }),
    listDir: (params) => rpc<{ path: string; entries: DirEntry[] }>("list_dir", { ...params }),
    status: () => rpc<SandboxStatus>("status", {}),
    resetVolatile: () => rpc<ResetResult>("reset_volatile", {}),
    ping: async () => {
      try {
        await rpc("status", {}, 5000);
        return true;
      } catch {
        return false;
      }
    },
  };
}
