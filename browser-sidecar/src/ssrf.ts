// Three-layer SSRF defense (shared/BROWSER_CONTRACTS.md §2.3):
//   Layer 2 — scheme allowlist + hostname denylist + pre-flight DNS check of
//             EVERY resolved address (IPv4 / IPv6 / IPv4-mapped IPv6) against
//             the full blocked-CIDR matrix, with a 30s TTL cache.
//   Layer 3 — main-frame route interception + WebSocket route validation +
//             Chromium hardening flags; CDP remoteIPAddress tripwire.
// Layer 1 (host iptables wall on br-muse-browser) is enforced outside this
// process and is authoritative for packets that escape these checks.

import dns from "node:dns/promises";
import net from "node:net";

export const BLOCKED_CIDRS_V4: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8], // 0.0.0.0/8 (incl. 0.0.0.0)
  [0x0a000000, 8], // 10.0.0.0/8
  [0x64400000, 10], // 100.64.0.0/10 (CGNAT)
  [0x7f000000, 8], // 127.0.0.0/8 (loopback)
  [0xa9fe0000, 16], // 169.254.0.0/16 (link-local / IMDS)
  [0xac100000, 12], // 172.16.0.0/12
  [0xc0a80000, 16], // 192.168.0.0/16
  [0xe0000000, 4], // 224.0.0.0/4 (multicast)
  [0xf0000000, 4], // 240.0.0.0/4 (reserved)
];

/** IPv6 blocked prefixes, full-address byte arrays. */
export const BLOCKED_CIDRS_V6: ReadonlyArray<readonly [string, number]> = [
  ["::", 128], // ::/128 unspecified
  ["::1", 128], // loopback
  ["fe80::", 10], // link-local
  ["fc00::", 7], // ULA
  ["ff00::", 8], // multicast
];

export const HOSTNAME_DENYLIST = new Set([
  "localhost",
  "metadata.google.internal",
]);

const HOSTNAME_DENY_SUFFIXES = [".localhost", ".local", ".internal"];

const DNS_TTL_MS = 30_000;
const dnsCache = new Map<string, { at: number; addresses: string[] }>();

export class SsrfError extends Error {
  readonly code = "SSRF_BLOCKED";
  constructor(readonly url: string) {
    super(`SSRF_BLOCKED: navigation to non-public address rejected: ${redactUrl(url)}`);
    this.name = "SsrfError";
  }
}

function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return "(unparseable)";
  }
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out = (out << 8) | n;
  }
  return out >>> 0;
}

/** Normalize IPv4-mapped IPv6 (::ffff:a.b.c.d or hex ::ffff:7f00:1) to plain IPv4. */
export function normalizeIp(ip: string): string {
  const dotted = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (dotted) return dotted[1]!;
  const hex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hex) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
  }
  return ip;
}

function parseV6(ip: string): bigint | null {
  const normalized = normalizeIp(ip);
  if (net.isIPv4(normalized)) return null;
  if (!net.isIPv6(normalized)) return null;
  // Expand IPv6 to full 8-group form, then to a 128-bit BigInt.
  const [head, tail] = normalized.split("::");
  const headParts = head ? head.split(":") : [];
  const tailParts = tail ? tail.split(":") : [];
  const missing = 8 - headParts.length - tailParts.length;
  if (missing < 0) return null;
  const groups = [
    ...headParts.map((p) => p.padStart(4, "0")),
    ...Array.from({ length: missing }, () => "0000"),
    ...tailParts.map((p) => p.padStart(4, "0")),
  ];
  if (groups.length !== 8) return null;
  try {
    return BigInt(`0x${groups.join("")}`);
  } catch {
    return null;
  }
}

function isBlockedIp(ip: string): boolean {
  const normalized = normalizeIp(ip);
  if (net.isIPv4(normalized)) {
    const value = ipv4ToInt(normalized);
    if (value === null) return true; // unparseable → block
    for (const [base, bits] of BLOCKED_CIDRS_V4) {
      const shift = 32 - bits;
      if ((value >>> shift) === (base >>> shift)) return true;
    }
    return false;
  }
  const value = parseV6(normalized);
  if (value === null) return true;
  // IPv4-mapped IPv6 (::ffff:x.x.x.d, incl. hex-normalized ::ffff:7f00:1)
  // inherits the IPv4 blocked-matrix verdict.
  if (value >> 32n === 0xffffn) {
    const low = Number(value & 0xffffffffn) >>> 0;
    for (const [base, bits] of BLOCKED_CIDRS_V4) {
      const shift = 32 - bits;
      if ((low >>> shift) === (base >>> shift)) return true;
    }
    return false;
  }
  for (const [base, bits] of BLOCKED_CIDRS_V6) {
    const baseValue = parseV6(base);
    if (baseValue === null) continue;
    const shift = BigInt(128 - bits);
    if ((value >> shift) === (baseValue >> shift)) return true;
  }
  return false;
}

function isDeniedHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  if (HOSTNAME_DENYLIST.has(h)) return true;
  for (const suffix of HOSTNAME_DENY_SUFFIXES) {
    if (h.endsWith(suffix)) return true;
  }
  return false;
}

async function resolveAll(hostname: string): Promise<string[]> {
  const cached = dnsCache.get(hostname);
  if (cached && Date.now() - cached.at < DNS_TTL_MS) return cached.addresses;
  const lookedUp = await dns.lookup(hostname, { all: true, verbatim: true });
  const addresses = lookedUp.map((r) => r.address);
  dnsCache.set(hostname, { at: Date.now(), addresses });
  if (dnsCache.size > 512) {
    const oldest = dnsCache.keys().next().value;
    if (oldest) dnsCache.delete(oldest);
  }
  return addresses;
}

export interface NavCheckResult {
  url: string;
  protocol: "http:" | "https:";
  hostname: string;
}

/**
 * Validate a main-frame navigation / redirect target.
 * Only http:/https: are ever allowed (file:, chrome:, javascript:, data:,
 * ftp:, view-source: are all rejected). Every resolved address must be public.
 */
export async function checkNavigationUrl(raw: string): Promise<NavCheckResult> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfError(raw);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SsrfError(raw);
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!hostname) throw new SsrfError(raw);
  if (isDeniedHostname(hostname)) throw new SsrfError(raw);

  if (net.isIPv4(hostname) || net.isIPv6(normalizeIp(hostname))) {
    if (isBlockedIp(hostname)) throw new SsrfError(raw);
    return { url: url.toString(), protocol: url.protocol as "http:" | "https:", hostname };
  }

  const addresses = await resolveAll(hostname);
  if (addresses.length === 0) throw new SsrfError(raw);
  for (const addr of addresses) {
    if (isBlockedIp(addr)) throw new SsrfError(raw);
  }
  return { url: url.toString(), protocol: url.protocol as "http:" | "https:", hostname };
}

/** Synchronous IP check for CDP remoteIPAddress tripwire + WS targets. */
export function isPublicIpAddress(ip: string | undefined | null): boolean {
  if (!ip) return true; // unknown — nothing to trip on
  return !isBlockedIp(ip);
}

/** Validate a WebSocket target URL (ws:/wss: only, public host). */
export async function checkWebSocketUrl(raw: string): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SsrfError(raw);
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new SsrfError(raw);
  // ws://host shares the http host:port authority — validate like navigation.
  const asHttp = `${url.protocol === "ws:" ? "http" : "https"}://${url.host}${url.pathname}${url.search}`;
  await checkNavigationUrl(asHttp);
}
