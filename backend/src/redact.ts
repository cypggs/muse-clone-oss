// Credential redactor (authd model): every piece of text that may leave the
// trusted core (tool outputs, SSE payloads, logs) passes through here. Any
// value of a sensitive server-side environment variable is replaced with
// `[credential:redacted]`.

const SENSITIVE_ENV_KEYS = [
  "DEEPSEEK_API_KEY",
  "MUSE_ADMIN_PASSWORD_HASH",
  "MUSE_SESSION_SECRET",
  "MUSE_ADMIN_PASSWORD",
  "MUSE_VAULT_KEY",
  "ADMIN_PASSWORD",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
];

export function buildRedactor(env: NodeJS.ProcessEnv = process.env) {
  const secrets: string[] = [];
  for (const key of SENSITIVE_ENV_KEYS) {
    const value = env[key];
    if (value && value.length >= 6) secrets.push(value);
  }
  // Longest-first so overlapping secrets mask correctly.
  secrets.sort((a, b) => b.length - a.length);

  const pattern =
    secrets.length > 0
      ? new RegExp(secrets.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g")
      : null;

  return function redact(text: unknown): string {
    let out = typeof text === "string" ? text : JSON.stringify(text);
    if (out === undefined) out = String(text);
    if (pattern && secrets.length > 0) {
      out = out.replace(pattern, "[credential:redacted]");
    }
    return out;
  };
}

export type Redactor = ReturnType<typeof buildRedactor>;
