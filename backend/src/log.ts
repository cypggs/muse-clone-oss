// Minimal stderr logger for the control plane (never logs secrets; the
// redactor handles credential patterns — this only carries metadata).

type Level = "info" | "warn" | "error";

function line(level: Level, msg: string, fields?: Record<string, unknown>): void {
  const base = `[muse-control-plane] ${level} ${msg}`;
  if (fields && Object.keys(fields).length > 0) {
    let out: string;
    try {
      out = JSON.stringify(fields);
    } catch {
      out = "";
    }
    process.stderr.write(`${base} ${out}\n`);
  } else {
    process.stderr.write(`${base}\n`);
  }
}

export const log = {
  info: (msg: string, fields?: Record<string, unknown>) => line("info", msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => line("warn", msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => line("error", msg, fields),
};
