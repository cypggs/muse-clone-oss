# Muse Clone runtime

See [HANDOFF.md](HANDOFF.md) for the full service and browser architecture. This diagram focuses on the shell path. The independent browser service also connects to the control plane over a Unix socket.

## 2. Deployment Topology (`https://agent.example.com`)

```
Browser (HTTPS / TLS 1.3)
   │
   ▼
Nginx (Host 0.0.0.0:443 -> TLS termination, HTTP/2, SSE proxy_buffering off)
   │  http://127.0.0.1:8787 (loopback only)
   ▼
┌──────────────────────────────────────────────────────────┐
│ Control Plane Container (`muse-control-plane`)           │
│ - Auth Gate (scrypt password + HttpOnly signed cookie)   │
│ - Static Frontend SPA (`frontend/dist`)                  │
│ - REST + SSE Streaming API (`/api/*`)                    │
│ - DeepSeek Inference Proxy (`deepseek-flash`, key here!) │
│ - Agent Tool Loop + Sentinel Approval Engine + Scheduler │
│ - SQLite WAL (`/data/control-plane/muse.db`)             │
└───────────────────────────┬──────────────────────────────┘
                            │ Unix Domain Socket ONLY
                            │ /run/hatch/execd/execd.sock (0660)
                            ▼
┌──────────────────────────────────────────────────────────┐
│ Sandbox Container (`muse-sandbox`)                       │
│ - read_only: true rootfs, non-root `hatch` (UID 1000)    │
│ - cap_drop: [ALL], no-new-privileges, pids=256, mem=1g   │
│ - ZERO listening TCP/UDP ports, ZERO secret env vars     │
│ - `/opt/hatch` (RO): `hatch-execd`, `hatch-git-guard`    │
│ - `/home/hatch` (Persistent Vol): MEMORY/USER/SOUL/ws    │
│ - `/run/hatch/resume` (Persistent Island): ready markers │
│ - `/tmp` & `/tmp/sessions/*` (tmpfs): volatile scratch   │
└──────────────────────────────────────────────────────────┘
```

---

## 4. Security Invariants (Non-Negotiable Audit Checklist)

1. **Zero unauthenticated access**: Every `/api/*` endpoint except `GET /api/health`, `GET /api/auth/status`, and `POST /api/auth/login` MUST return `401 Unauthorized` when unauthenticated.
2. **Brute-force protection**: `POST /api/auth/login` rate-limited (e.g. max 10 attempts per 15 min per IP), constant-time password verification via `crypto.scrypt` + `crypto.timingSafeEqual`.
3. **Secret isolation**:
   - `.env` NEVER committed to Git (`.gitignore` + pre-deploy `git log` secret scan).
   - `DEEPSEEK_API_KEY` NEVER sent to frontend, logs, issue comments, or sandbox env.
   - `POST /api/auth/login` never echoes passwords; `GET /api/settings` never returns secrets.
4. **Sandbox hardening**:
   - `read_only: true`, non-root user `hatch`, `cap_drop: [ALL]`, `no-new-privileges:true`, CPU/RAM/PID limits.
   - `ss -tlnp` inside `muse-sandbox` reports 0 listeners.
   - Per-session workspace path validation prevents directory traversal outside `/home/hatch` and `/tmp/sessions/<session-id>`.
   - Command execution enforces hard timeout + process-group kill (`SIGKILL` to pgid) + output byte truncation (64 KB).
5. **Cookie hygiene**: `HttpOnly`, `SameSite=Lax`, `Secure` (when behind HTTPS / `COOKIE_SECURE=true`), signed HMAC-SHA256 session token bound to server-side session table (supports instant invalidation on logout).
