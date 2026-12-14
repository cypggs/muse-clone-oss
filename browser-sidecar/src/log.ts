// Minimal stderr logger. NEVER log credential/OTP payloads, URLs beyond the
// origin, or page content — only operational metadata.

type Level = "info" | "warn" | "error";

function line(level: Level, msg: string, fields?: Record<string, unknown>): void {
  const base = `[muse-browser] ${level} ${msg}`;
  if (fields && Object.keys(fields).length > 0) {
    process.stderr.write(`${base} ${safeJson(fields)}\n`);
  } else {
    process.stderr.write(`${base}\n`);
  }
}

function safeJson(fields: Record<string, unknown>): string {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v === "string" && v.length > 300) out[k] = `${v.slice(0, 300)}…`;
    else out[k] = v;
  }
  try {
    return JSON.stringify(out);
  } catch {
    return "";
  }
}

export const log = {
  info: (msg: string, fields?: Record<string, unknown>) => line("info", msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => line("warn", msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => line("error", msg, fields),
};
