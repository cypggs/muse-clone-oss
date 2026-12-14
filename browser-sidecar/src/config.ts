// Sidecar configuration — env-driven (docker-compose.yml). ZERO secrets are
// ever read here: the sidecar must remain safe to expose via UDS only.

export interface SidecarConfig {
  /** UDS control socket (NDJSON RPC, 0660). */
  sockPath: string;
  /** Persistent Chromium profile dir. */
  profileDir: string;
  /** Private download dir (UUID filenames, never shared with the sandbox). */
  downloadsDir: string;
  /** Directory where named (non-default) profiles live. */
  namedProfileRoot: string;
  maxWindows: number;
  maxTabsPerWindow: number;
  /** Memory watermark ratios (cgroup v2 memory.current / memory.max). */
  memSoftLimitRatio: number;
  memHardLimitRatio: number;
  /** Per-download size cap. */
  maxDownloadBytes: number;
  /** NDJSON max line length (both directions guard). */
  maxLineBytes: number;
  /** Launch headless (no X server in the container). */
  headless: boolean;
  viewportWidth: number;
  viewportHeight: number;
  /** Optional executable override for host-side smoke tests. */
  executablePath?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SidecarConfig {
  const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : d;
  };
  return {
    sockPath: env.HATCH_BROWSER_SOCK ?? "/run/hatch/browser/browser.sock",
    profileDir: env.BROWSER_PROFILE_DIR ?? "/data/browser-profile",
    downloadsDir: env.BROWSER_DOWNLOADS_DIR ?? "/data/browser-downloads",
    namedProfileRoot: env.BROWSER_NAMED_PROFILE_ROOT ?? "/data/browser-profiles",
    maxWindows: Math.min(num(env.BROWSER_MAX_WINDOWS, 2), 4),
    maxTabsPerWindow: Math.min(num(env.BROWSER_MAX_TABS, 3), 6),
    memSoftLimitRatio: Math.min(num(env.BROWSER_MEM_SOFT_RATIO, 0.75), 0.95),
    memHardLimitRatio: Math.min(num(env.BROWSER_MEM_HARD_RATIO, 0.9), 0.98),
    maxDownloadBytes: num(env.BROWSER_MAX_DOWNLOAD_BYTES, 50 * 1024 * 1024),
    maxLineBytes: num(env.BROWSER_MAX_LINE_BYTES, 4 * 1024 * 1024),
    headless: (env.BROWSER_HEADLESS ?? "true") !== "false",
    viewportWidth: num(env.BROWSER_VIEWPORT_WIDTH, 1280),
    viewportHeight: num(env.BROWSER_VIEWPORT_HEIGHT, 800),
    executablePath: env.BROWSER_CHROMIUM_PATH || undefined,
  };
}
