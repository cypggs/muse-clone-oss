# Control Plane Backend (`backend/`)

Implements `shared/CONTRACTS.md` (Parts A–E) and connects to `sandbox/` exclusively over UDS `/run/hatch/execd/execd.sock` (Part F).

## Stack

- **Node.js 22 + TypeScript (ESM, NodeNext)** — `npm run build` compiles `src/` → `dist/`
- **Fastify 5** + `@fastify/cookie` + `@fastify/static` (+ optional SPA hosting via `FRONTEND_DIST_DIR`)
- **SQLite WAL via the built-in `node:sqlite`** (zero native dependencies)

## Layout

```text
src/
  index.ts        entrypoint: listen + scheduler start + graceful shutdown
  config.ts       env-driven configuration (secrets read ONLY here)
  app.ts          Fastify app: global auth gate + every Part A–E route
  auth.ts         scrypt verify, HMAC-signed muse_session cookie, sessions,
                  per-IP login rate limit (10 fails / 15 min -> 429)
  db.ts           SQLite WAL layer: schema, seeds (Main chat, settings, sample
                  tasks), file-based CDC signals + db-clean.proof
  agentLoop.ts    DeepSeek tool loop (max 12 iters), SSE event emission,
                  Sentinel approval pauses, abort, auto-title, transcripts
  llm.ts          OpenAI-compatible DeepSeek streaming client (+ test mock)
  sentinel.ts     risky-shell classification + policy matrix
                  (ask_risky / always_ask / auto_allow)
  tools.ts        the 7 tools: shell_exec, read_file, write_file,
                  list_directory, memory_read, memory_write, schedule_task
  scheduler.ts  30s tick; `every Nm/Nh` + 5-field cron; background agent turns
  sandboxRpc.ts   UDS NDJSON client (one connection per request)
  redact.ts       credential redactor ([credential:redacted])
test/             node:test suites (see below)
```

## Security invariants

1. Every `/api/*` except `GET /api/health`, `GET /api/auth/status`, `POST /api/auth/login` returns **401** unauthenticated.
2. `DEEPSEEK_API_KEY` / password hash / session secret never leave the control plane: not in sandbox env, SSE payloads, logs, or API responses.
3. Reasoning models: `reasoning_content` is captured per turn, persisted in `messages.reasoning_content`, and echoed back (required by DeepSeek thinking mode); tool calls are re-anchored to their assistant message in history.
4. Tool output and every SSE payload flow through the redactor.

## Tests

```bash
npm install
npm test        # 16 tests: auth gate (401/scrypt/logout/rate-limit/devices),
                # full SSE tool loop vs a REAL spawned hatch-execd
                # (approval allow/deny/auto_allow/always_ask, abort),
                # Sentinel patterns, credential redaction, CDC signal format,
                # cron math
```

## Docker

`backend/Dockerfile` is a multi-stage build whose context is the **repo root**:

- backend deps (`npm ci`) → compile (`tsc`) → prune dev deps
- **frontend stage builds `frontend/dist` when a `package.json` is present and is skipped gracefully otherwise** — the image builds cleanly both before and after the frontend PR merges.
- final image runs as the non-root `node` user (UID 1000, matches `docker-compose.yml`).

```bash
docker compose build sandbox control-plane
```
