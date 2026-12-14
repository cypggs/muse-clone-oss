// SSRF defense matrix (shared/BROWSER_CONTRACTS.md §2.3 Layer 2/3).
// Offline: literal IPs, IPv4-mapped IPv6, hostname denylist, scheme blocklist.

import { test } from "node:test";
import assert from "node:assert/strict";
import { checkNavigationUrl, checkWebSocketUrl, isPublicIpAddress, normalizeIp, SsrfError } from "../src/ssrf.js";

const BLOCKED_URLS = [
  "http://127.0.0.1/", // loopback
  "http://127.0.0.1:8080/admin",
  "http://localhost/",
  "http://foo.localhost/",
  "http://app.local/",
  "http://db.internal/",
  "http://metadata.google.internal/",
  "http://0.0.0.0/",
  "http://10.0.0.1/",
  "http://10.255.255.255/",
  "http://100.64.0.1/", // CGNAT
  "http://100.127.255.255/",
  "http://169.254.169.254/latest/meta-data", // IMDS
  "http://169.254.1.1/",
  "http://172.16.0.1/",
  "http://172.31.255.255/",
  "http://192.168.1.1/",
  "http://224.0.0.1/",
  "http://240.0.0.1/",
  "http://[::1]/",
  "http://[::ffff:127.0.0.1]/", // IPv4-mapped loopback
  "http://[::ffff:10.0.0.5]/", // IPv4-mapped private
  "http://[fe80::1]/", // link-local
  "http://[fd00::1]/", // ULA
  "http://[::]/", // unspecified
  "file:///etc/passwd",
  "chrome://settings",
  "chrome-extension://abc/options.html",
  "javascript:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "ftp://example.com/file",
  "view-source:https://example.com",
  "http://", // unparseable
];

for (const url of BLOCKED_URLS) {
  test(`SSRF blocked: ${url}`, async () => {
    await assert.rejects(checkNavigationUrl(url), SsrfError);
  });
}

test("normalizeIp maps IPv4-mapped IPv6", () => {
  assert.equal(normalizeIp("::ffff:192.168.1.1"), "192.168.1.1");
  assert.equal(normalizeIp("::FFFF:8.8.8.8"), "8.8.8.8");
  assert.equal(normalizeIp("2001:db8::1"), "2001:db8::1");
});

test("isPublicIpAddress tripwire matrix", () => {
  assert.equal(isPublicIpAddress("93.184.215.14"), true); // example.com
  assert.equal(isPublicIpAddress("8.8.8.8"), true);
  assert.equal(isPublicIpAddress("10.1.2.3"), false);
  assert.equal(isPublicIpAddress("169.254.169.254"), false);
  assert.equal(isPublicIpAddress("::ffff:192.168.0.1"), false);
  assert.equal(isPublicIpAddress("fe80::99"), false);
  assert.equal(isPublicIpAddress(undefined), true);
  assert.equal(isPublicIpAddress(null), true);
});

test("checkWebSocketUrl blocks private ws targets", async () => {
  await assert.rejects(checkWebSocketUrl("ws://127.0.0.1:9000/socket"), SsrfError);
  await assert.rejects(checkWebSocketUrl("http://example.com/socket"), SsrfError);
});

test("public literal IPs pass (no DNS needed)", async () => {
  const r = await checkNavigationUrl("http://93.184.215.14/page");
  assert.equal(r.hostname, "93.184.215.14");
});
