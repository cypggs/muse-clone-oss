// Host introspection: zero-listening-ports audit (/proc/net scan, same
// methodology as hatch-execd) + cgroup v2 memory watermarks.

import fs from "node:fs";

const TCP_LISTEN_STATE = "0A";
// Docker's embedded bridge DNS (127.0.0.11, uid 0) is host-managed; exclude.
const DOCKER_DNS_HEX = (() => {
  const b = [127, 0, 0, 11];
  let out = "";
  for (const n of b) out = n.toString(16).padStart(2, "0") + out;
  return out.toUpperCase();
})();

export function countListeningSockets(procNetDir = "/proc/net"): number {
  let count = 0;
  for (const table of ["tcp", "tcp6", "udp", "udp6"]) {
    let lines: string[];
    try {
      lines = fs.readFileSync(`${procNetDir}/${table}`, "ascii").split("\n").slice(1);
    } catch {
      continue;
    }
    const isTcp = table.startsWith("tcp");
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const local = (parts[1] ?? "").toUpperCase();
      const state = (parts[3] ?? "").toUpperCase();
      const uid = parts[7] ?? "";
      if (local === "00000000:0000" || local === "0:0") continue;
      if (local.startsWith(`${DOCKER_DNS_HEX}:`) && uid === "0") continue;
      if (isTcp) {
        if (state === TCP_LISTEN_STATE) count += 1;
      } else {
        count += 1; // any bound UDP socket
      }
    }
  }
  return count;
}

export interface MemoryWatermarks {
  currentBytes: number;
  maxBytes: number;
  usedRatio: number;
}

/**
 * cgroup v2 working-set ratio: (memory.current - inactive_file) / memory.max.
 * Subtracting reclaimable `inactive_file` page cache matches Docker stats and
 * Kubernetes cgroup v2 working-set accounting so Chromium's cached binaries
 * and page assets do not falsely trip the soft watermark while free RAM exists.
 * Returns zeros when cgroup v2 stats are unavailable.
 */
export function readMemoryWatermarks(cgroupDir = "/sys/fs/cgroup"): MemoryWatermarks {
  let currentBytes = 0;
  let maxBytes = 0;
  try {
    const rawCurrent = Number(fs.readFileSync(`${cgroupDir}/memory.current`, "ascii").trim()) || 0;
    const rawMax = fs.readFileSync(`${cgroupDir}/memory.max`, "ascii").trim();
    maxBytes = rawMax === "max" ? 0 : Number(rawMax) || 0;
    let inactiveFile = 0;
    try {
      const stat = fs.readFileSync(`${cgroupDir}/memory.stat`, "ascii");
      const m = stat.match(/^inactive_file\s+(\d+)/m);
      if (m) inactiveFile = Number(m[1]) || 0;
    } catch {
      /* memory.stat unavailable — fall back to raw memory.current */
    }
    currentBytes = Math.max(0, rawCurrent - inactiveFile);
  } catch {
    /* cgroup v1 / local dev — watermarks disabled */
  }
  return { currentBytes, maxBytes, usedRatio: maxBytes > 0 ? currentBytes / maxBytes : 0 };
}
