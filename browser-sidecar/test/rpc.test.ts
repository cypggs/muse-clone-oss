// UDS NDJSON protocol tests: envelope, schema discipline, 4 MiB line cap,
// 0660 socket permissions, multi-request per connection.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { startRpcServer, type RpcContext } from "../src/rpc.js";
import { countListeningSockets } from "../src/host.js";

const sockPath = path.join(os.tmpdir(), `muse-browser-rpc-test-${process.pid}.sock`);

const server = startRpcServer({
  socketPath: sockPath,
  maxLineBytes: 4 * 1024 * 1024,
  methods: new Map([
    ["echo", async (params) => ({ echoed: params["value"] ?? null })],
    ["boom", async () => ({ fail: true, error: { code: "EXEC_ERROR", message: "boom" } })],
    ["thrower", async () => {
      throw new Error("kaboom");
    }],
    ["stream_sub", (params, ctx: RpcContext) => {
      ctx.push("screencast_frame", String(params["windowId"] ?? "w1"), { fake: true });
      return { ok: true, subscribers: 1 };
    }],
  ]),
  onConnection: (ctx) => ctx.onClose(() => undefined),
});
after(() => {
  server.closeAllConnections();
  server.close();
  server.unref();
});

function rpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    let buffer = "";
    socket.on("connect", () => {
      socket.write(JSON.stringify({ id: "t1", method, params }) + "\n");
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      const nl = buffer.indexOf("\n");
      if (nl !== -1) {
        socket.destroy();
        try {
          resolve(JSON.parse(buffer.slice(0, nl)) as T);
        } catch (err) {
          reject(err);
        }
      }
    });
    socket.on("error", reject);
  });
}

test("socket created with 0660 perms", () => {
  const st = fs.statSync(sockPath);
  assert.ok(st.isSocket());
  // eslint-disable-next-line no-bitwise
  assert.equal(st.mode & 0o777, 0o660);
});

test("request/response envelope", async () => {
  const res = await rpc<{ id: string; ok: boolean; result: { echoed: string } }>("echo", { value: "hi" });
  assert.equal(res.id, "t1");
  assert.equal(res.ok, true);
  assert.equal(res.result.echoed, "hi");
});

test("unknown method -> INVALID_PARAMS", async () => {
  const res = await rpc<{ ok: boolean; error: { code: string } }>("nope", {});
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "INVALID_PARAMS");
});

test("thrown errors become EXEC_ERROR shapes", async () => {
  const res = await rpc<{ ok: boolean; error: { code: string; message: string } }>("thrower", {});
  assert.equal(res.ok, false);
  assert.equal(res.error.code, "EXEC_ERROR");
  assert.match(res.error.message, /kaboom/);
});

test("oversized lines are rejected (4 MiB cap)", async () => {
  const res = await new Promise<{ ok: boolean; error: { code: string; message: string } }>((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    let buffer = "";
    socket.on("connect", () => {
      socket.write(JSON.stringify({ id: "big", method: "echo", params: { value: "x".repeat(5 * 1024 * 1024) } }) + "\n");
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      const nl = buffer.indexOf("\n");
      if (nl !== -1) {
        socket.destroy();
        resolve(JSON.parse(buffer.slice(0, nl)) as never);
      }
    });
    socket.on("error", reject);
  });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /4 MiB/);
});

test("server-pushed events arrive on the same connection", async () => {
  const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    let buffer = "";
    const events: Array<Record<string, unknown>> = [];
    socket.on("connect", () => {
      socket.write(JSON.stringify({ id: "s1", method: "stream_sub", params: { windowId: "win-9" } }) + "\n");
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (msg["event"]) events.push(msg);
        else if (msg["id"] === "s1") resolve({ response: msg, events });
      }
    });
    socket.on("error", reject);
    setTimeout(() => reject(new Error("timeout")), 5000);
  });
  const events = result["events"] as Array<Record<string, unknown>>;
  assert.equal(events.length, 1);
  assert.equal(events[0]!["event"], "screencast_frame");
  assert.equal(events[0]!["windowId"], "win-9");
});

test("listening-socket audit parses /proc/net tables", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "procnet-"));
  fs.writeFileSync(
    path.join(dir, "tcp"),
    "sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n" +
      "0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12345\n" +
      "1: 00000000:006F 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12346\n",
  );
  fs.writeFileSync(path.join(dir, "tcp6"), "sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n");
  fs.writeFileSync(path.join(dir, "udp"), "sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n");
  fs.writeFileSync(path.join(dir, "udp6"), "sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n");
  // Two listeners; the uid-0 127.0.0.11 DNS-style entry is excluded.
  fs.writeFileSync(
    path.join(dir, "udp"),
    "sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n" +
      "0: 0B00007F:0035 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 9\n" +
      "1: 00000000:0045 00000000:0000 07 00000000:00000000 00:00000000 00000000  1000        0 11\n",
  );
  // Two TCP listeners + one real UDP bound socket; the uid-0 127.0.0.11
  // DNS-style entry is excluded.
  assert.equal(countListeningSockets(dir), 3);
  fs.rmSync(dir, { recursive: true, force: true });
});
