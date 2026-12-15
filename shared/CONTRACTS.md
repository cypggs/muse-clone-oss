# Muse Clone — Shared API & Protocol Contracts

This document is the **single source of truth** for communication between:
1. **Frontend SPA** ↔ **Control Plane Backend** (HTTP JSON + SSE under `/api/*`)
2. **Control Plane Backend** ↔ **Sandbox `hatch-execd`** (NDJSON RPC over Unix Domain Socket `/run/hatch/execd/execd.sock`)

Both teams MUST implement these exact endpoints, field names, and SSE event payloads so integration succeeds on first boot.

---

## Part A: Authentication & Session Security

Session cookie name: `muse_session` (`HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` when `COOKIE_SECURE=true`).

### `GET /api/health` (Public)
Returns liveness without exposing secrets or private user data.
```json
{
  "ok": true,
  "service": "muse-control-plane",
  "sandboxReady": true,
  "timestamp": "2026-12-12T03:00:00.000Z"
}
```

### `GET /api/auth/status` (Public)
```json
{
  "authenticated": true,
  "agentName": "muse"
}
```
When not logged in: `{ "authenticated": false }`.

### `POST /api/auth/login` (Public, rate-limited)
Request:
```json
{ "password": "..." }
```
Responses:
- `200 OK` + `Set-Cookie: muse_session=...`: `{ "ok": true, "authenticated": true }`
- `401 Unauthorized`: `{ "error": "Invalid password" }`
- `429 Too Many Requests`: `{ "error": "Too many login attempts. Please wait." }`

### `POST /api/auth/logout` (Protected)
Invalidates server-side session token, clears cookie.
Response `200 OK`: `{ "ok": true }`

> **ALL endpoints below require a valid `muse_session` cookie; otherwise return `401 { "error": "Unauthorized" }`.**

---

## Part B: Chats & Messages (Main Chat + Side Chats)

### Data Types
```ts
export interface Chat {
  id: string;                 // UUID ("main" is reserved or is_main=true)
  title: string;              // "Main chat" or user/auto-generated title
  isMain: boolean;            // exactly one permanent main chat
  lastMessagePreview: string;
  createdAt: string;          // ISO-8601
  updatedAt: string;          // ISO-8601
}

export interface ToolCallRecord {
  id: string;
  name: string;               // web_search | web_fetch | browser_* | shell_exec | read_file | write_file | list_directory | memory_read | memory_write | schedule_task
  arguments: Record<string, unknown>;
  status: "running" | "awaiting_approval" | "completed" | "error" | "denied";
  output?: string;
  exitCode?: number | null;
  truncated?: boolean;
  durationMs?: number;
  approvalId?: string;
}

export interface ChatMessage {
  id: string;
  chatId: string;
  role: "user" | "assistant" | "system";
  content: string;
  toolCalls?: ToolCallRecord[];
  createdAt: string;
}
```

### Public web tools

The control plane runs synchronous `web_search({query, count?})` and `web_fetch({url})` through the normal tool events. Both honor `permissions.browser.visitWebsites` and use the existing `browser_visit` approval kind when set to ask. Search accepts 1–128 characters and returns up to 8 results (default 5). Fetch accepts a public HTTP(S) URL supplied by the user or returned by search in the current turn.

Successful tool output is a JSON string containing `{sources: Array<{title: string, url: string, date?: string}>}`. On fetch, `truncated` signals a partial page. Search excerpts and fetched body text are transient model inputs. Tool history and SSE contain validated arguments and attribution metadata. Errors use a plain text message. Browser tasks, windows and browser step counters are separate.

### `GET /api/chats?q=<optional search query>`
Lists all chats (Main chat first, then Side chats ordered by `updatedAt DESC`). If `q` is provided, filters by chat title OR full-text match on message contents (matching muse.ai server-side search E608).
```json
{
  "chats": [ /* Chat[] */ ]
}
```

### `POST /api/chats`
Creates a new Side chat.
Request:
```json
{ "title": "Optional title" }
```
Response `201 Created`:
```json
{ "chat": { /* Chat */ } }
```

### `PATCH /api/chats/:id`
Renames a side chat (`{ "title": "New title" }`). Main chat cannot be deleted.
Response `200 OK`: `{ "chat": { /* Chat */ } }`

### `DELETE /api/chats/:id`
Deletes a side chat and its messages. Rejects `400` if `isMain === true`.
Response `200 OK`: `{ "ok": true }`

### `GET /api/chats/:id/messages?limit=100`
Returns ordered messages (`createdAt ASC`) with embedded `toolCalls`.
```json
{
  "chat": { /* Chat */ },
  "messages": [ /* ChatMessage[] */ ]
}
```

### `DELETE /api/chats/:chatId/messages/:messageId`
Deletes a single user message (matching muse.ai E621).
Response `200 OK`: `{ "ok": true }`

### `POST /api/chats/:id/messages` (SSE Streaming Turn!)
Sends a user message and streams the assistant turn (text deltas + tool calls + Sentinel approval requests + final message) over **Server-Sent Events (`Content-Type: text/event-stream`)**!

Request:
```json
{ "content": "Check disk space and remember my favorite editor is Neovim." }
```

SSE Events (each formatted as `event: <type>\ndata: <json>\n\n`):
1. `user_message`: `{ "message": ChatMessage }`
2. `assistant_start`: `{ "messageId": "uuid", "chatId": "uuid" }`
3. `text_delta`: `{ "messageId": "uuid", "delta": "token text..." }`
4. `tool_start`: `{ "messageId": "uuid", "toolCall": ToolCallRecord }` (`status: "running"`)
5. `approval_required`: `{ "messageId": "uuid", "toolCallId": "uuid", "approval": ApprovalRecord }` (pauses the tool call until the user approves/denies via `POST /api/approvals/:id/decide`!)
6. `tool_result`: `{ "messageId": "uuid", "toolCall": ToolCallRecord }` (`status: "completed" | "error" | "denied"`)
7. `activity_update`: `{ "activity": ActivityRecord }` (optional push so right panel refreshes live)
8. `chat_updated`: `{ "chat": Chat }` (e.g. auto-titled first message of a new side chat!)
9. `done`: `{ "message": ChatMessage, "usage": { "promptTokens": 120, "completionTokens": 85 } }`
10. `error`: `{ "message": "Human-readable error", "code": "MODEL_ERROR | SANDBOX_ERROR | ABORTED" }`

### `POST /api/chats/:id/abort`
Aborts any in-flight generation/tool execution for chat `:id`.
Response `200 OK`: `{ "ok": true }`

---

## Part C: Agent Status, Right Panel (Activity / Approvals / Identity / Scheduled Tasks)

### `GET /api/agent/status`
Powers the Right Agent Panel header and live sandbox status badge.
```json
{
  "agent": {
    "name": "muse",
    "avatarPreset": "muse-default",
    "status": "connected",
    "model": "deepseek-flash"
  },
  "sandbox": {
    "connected": true,
    "ready": true,
    "readyTimestamp": "2026-12-12T03:00:05Z",
    "handoffEpoch": 1,
    "listeningPortsCount": 0,
    "uptimeSec": 142,
    "storage": {
      "immutableLayer": "/opt/hatch (read-only)",
      "persistentHome": "/home/hatch",
      "volatileScratch": "/tmp (tmpfs)"
    }
  },
  "pendingApprovalsCount": 0,
  "activeTasksCount": 2
}
```

### `PATCH /api/agent/identity`
Updates agent display name or avatar preset.
Request: `{ "name"?: string, "avatarPreset"?: string }`
Response `200 OK`: `{ "agent": { ... } }`

### `GET /api/activities?limit=50`
Recent agent activities grouped in Right Panel (`Today`, `Yesterday`, date).
```ts
export interface ActivityRecord {
  id: string;
  chatId?: string | null;
  title: string;       // Short action title (e.g. "Executed shell command", "Updated MEMORY.md")
  summary: string;     // One-line summary
  status: "running" | "completed" | "error";
  source: "chat" | "cron" | "system";
  createdAt: string;
}
```
Response: `{ "activities": ActivityRecord[] }`

### `GET /api/approvals`
Lists pending & historical Sentinel approvals (Approvals tab).
```ts
export interface ApprovalRecord {
  id: string;
  chatId?: string | null;
  toolCallId?: string | null;
  kind: "shell_command" | "file_write" | "egress_domain" | "credential_use";
  title: string;       // e.g. "Run privileged shell command"
  description: string; // Exact command or target shown explicitly to user
  riskLevel: "medium" | "high";
  status: "pending" | "allowed_once" | "denied" | "expired";
  createdAt: string;
  decidedAt?: string | null;
}
```
Response: `{ "approvals": ApprovalRecord[] }`

### `POST /api/approvals/:id/decide`
Explicit structured Sentinel decision (free chat text NEVER grants approval).
Request: `{ "decision": "allow_once" | "deny" }`
Response `200 OK`: `{ "approval": ApprovalRecord }`

### `GET /api/tasks`
Lists scheduled tasks (shown in Right Panel under `N scheduled tasks`).
```ts
export interface ScheduledTask {
  id: string;
  title: string;
  prompt: string;
  cronExpr: string;        // e.g. "0 9 * * *" or "every 30m"
  status: "active" | "paused";
  lastRunAt?: string | null;
  lastRunSummary?: string | null;
  nextRunAt?: string | null;
  createdAt: string;
}
```
Response: `{ "tasks": ScheduledTask[] }`

### `POST /api/tasks`
Creates a scheduled task (`{ "title", "prompt", "cronExpr", "status"?: "active" | "paused" }`).

### `PATCH /api/tasks/:id`
Updates title/prompt/cronExpr/status (`active` / `paused`).

### `POST /api/tasks/:id/run`
Manually triggers one immediate run of a scheduled task.

### `DELETE /api/tasks/:id`
Deletes a scheduled task.

---

## Part D: File Memory (`SOUL.md`, `MEMORY.md`, `USER.md`, `IDENTITY.md`) & Workspace Explorer

### `GET /api/memory`
Returns metadata & contents of the 4 canonical Muse identity/memory files stored persistently in `/home/hatch/`.
```json
{
  "files": [
    { "name": "SOUL.md", "content": "...", "updatedAt": "...", "sizeBytes": 420 },
    { "name": "MEMORY.md", "content": "...", "updatedAt": "...", "sizeBytes": 1280 },
    { "name": "USER.md", "content": "...", "updatedAt": "...", "sizeBytes": 310 },
    { "name": "IDENTITY.md", "content": "...", "updatedAt": "...", "sizeBytes": 240 }
  ]
}
```

### `PUT /api/memory/:filename`
Allowed filenames: `SOUL.md`, `MEMORY.md`, `USER.md`, `IDENTITY.md`.
Request: `{ "content": "..." }`
Response `200 OK`: `{ "file": { "name", "content", "updatedAt", "sizeBytes" } }`

### `GET /api/sandbox/files?path=/home/hatch/workspace`
Lists files/directories inside persistent `/home/hatch` (for Library / System Files view).
```json
{
  "path": "/home/hatch/workspace",
  "entries": [
    { "name": "notes.md", "path": "/home/hatch/workspace/notes.md", "isDir": false, "sizeBytes": 512, "updatedAt": "..." }
  ]
}
```

### `GET /api/sandbox/file?path=/home/hatch/workspace/notes.md`
Reads a UTF-8 text file (capped at 256 KB) from `/home/hatch`.
```json
{ "path": "...", "content": "...", "sizeBytes": 512, "truncated": false }
```

### `GET /api/sandbox/info`
Returns detailed sandbox diagnostics for Settings → Sandbox Inspector:
- Proof artifacts (`execution-ready.marker`, `handoff-epoch`, `hotset.manifest`, `db-clean.proof`)
- Recent CDC signal filenames from `.hatch-db-change-signals/`
- Zero listening TCP ports proof (`listeningPortsCount: 0`)
- Three-tier storage info + disk usage + uptime + container isolation flags

### `POST /api/sandbox/reset`
Resets the volatile sandbox scratch layer (`/tmp/sessions/*`), increments `handoff-epoch`, regenerates `execution-ready.marker`, and preserves `/home/hatch` (memory + workspace + agent transcripts) and Control Plane sessions intact.
Response `200 OK`: `{ "ok": true, "handoffEpoch": 2, "readyTimestamp": "..." }`

---

## Part E: Settings & Preferences

### `GET /api/settings`
```json
{
  "appearance": {
    "theme": "system",
    "accentColor": "terracotta"
  },
  "permissions": {
    "shellApprovalPolicy": "ask_risky",
    "allowedEgressMode": "standard"
  },
  "model": {
    "provider": "DeepSeek",
    "modelId": "deepseek-flash",
    "endpoint": "https://api.deepseek.com/v1",
    "keyIsolatedInControlPlane": true
  },
  "usage": {
    "totalMessages": 42,
    "totalToolCalls": 18,
    "promptTokens": 12400,
    "completionTokens": 6300
  },
  "devices": [
    {
      "id": "session-1",
      "label": "Current Browser Session",
      "userAgent": "...",
      "lastActiveAt": "...",
      "current": true
    }
  ]
}
```
> **SECURITY**: Never return `DEEPSEEK_API_KEY`, password hashes, or raw session tokens!

### `PATCH /api/settings`
Updates `appearance` (`theme`: `"light" | "dark" | "system"`, `accentColor`: `"terracotta" | "sky" | "sage" | "lavender" | "rose" | "sand" | "monochrome"`) and/or `permissions` (`shellApprovalPolicy`: `"ask_risky" | "always_ask" | "auto_allow"`).

### `DELETE /api/settings/devices/:id`
Revokes a specific logged-in browser session.

### `GET /api/data/export`
Downloads JSON export of all chats, messages, and memory files (Data controls).

---

## Part F: Control Plane ↔ Sandbox UDS Protocol (`hatch-execd`)

Socket path: `/run/hatch/execd/execd.sock` (Unix Domain Socket, `SOCK_STREAM`, permissions `0660`).
Framing: **One JSON object per line (NDJSON)** — request line → single JSON response line.

### Request Envelope
```json
{
  "id": "req-uuid",
  "method": "exec | read_file | write_file | list_dir | status | reset_volatile",
  "params": { ... }
}
```

### Methods & Params
1. **`exec`**:
   - Params: `{ "sessionId": "uuid", "command": "ls -la", "cwd"?: "/home/hatch/workspace", "timeoutSec"?: 30 }`
   - Behavior:
     - Ensures `/tmp/sessions/<sessionId>` exists; default `cwd` is `/home/hatch/workspace` (or `/tmp/sessions/<sessionId>` if requested).
     - Runs via `bash -lc <command>` inside a new process group (`start_new_session=True`), sanitized env (`HOME=/home/hatch`, `USER=hatch`, `PATH=/opt/hatch/bin:/usr/local/bin:/usr/bin:/bin`, `SESSION_SCRATCH=/tmp/sessions/<sessionId>` — NO parent secrets!).
     - Hard timeout (default 30s, max 120s); kills entire process group on timeout.
     - Truncates combined/separate stdout & stderr at 65,536 bytes with `truncated: true`.
   - Result: `{ "exitCode": 0, "stdout": "...", "stderr": "...", "timedOut": false, "truncated": false, "durationMs": 42, "cwd": "/home/hatch/workspace" }`
2. **`read_file`**:
   - Params: `{ "path": "/home/hatch/MEMORY.md", "startLine"?: 1, "endLine"?: 500, "maxBytes"?: 262144 }`
   - Path MUST resolve inside `/home/hatch` or `/tmp/sessions/`.
   - Result: `{ "path": "...", "content": "...", "sizeBytes": 123, "truncated": false, "updatedAt": "..." }`
3. **`write_file`**:
   - Params: `{ "path": "/home/hatch/MEMORY.md", "content": "...", "mode"?: "overwrite" | "append" }`
   - Path MUST resolve inside `/home/hatch` or `/tmp/sessions/`. Atomic write via temp file + rename.
   - Result: `{ "path": "...", "sizeBytes": 123, "updatedAt": "..." }`
4. **`list_dir`**:
   - Params: `{ "path": "/home/hatch/workspace" }`
   - Path MUST resolve inside `/home/hatch` or `/tmp/sessions/`.
   - Result: `{ "path": "...", "entries": [{ "name", "path", "isDir", "sizeBytes", "updatedAt" }] }`
5. **`status`**:
   - Result: `{ "ready": true, "readyTimestamp": "...", "handoffEpoch": 1, "listeningPortsCount": 0, "uptimeSec": 123, "memoryRssKb": 14000, "homeDiskUsedBytes": ..., "artifacts": ["execution-ready.marker", "handoff-epoch", "hotset.manifest"], "cdcSignals": [...] }`
6. **`reset_volatile`**:
   - Clears `/tmp/sessions/*`, increments `/run/hatch/resume/handoff-epoch`, updates `/run/hatch/resume/execution-ready.marker`.
   - Result: `{ "ok": true, "handoffEpoch": 2, "readyTimestamp": "..." }`

### Response Envelope
Success: `{ "id": "req-uuid", "ok": true, "result": { ... } }`
Error: `{ "id": "req-uuid", "ok": false, "error": { "code": "PATH_FORBIDDEN | NOT_FOUND | EXEC_ERROR", "message": "..." } }`
