# Browser contracts

## Part G: TypeScript Domain Types

```ts
export type BrowserTaskStatus =
  | "queued"
  | "running"
  | "paused_takeover"
  | "paused_login"
  | "paused_otp"
  | "paused_captcha"
  | "paused_question"
  | "completed"
  | "cancelled"
  | "failed";

export type BrowserController = "idle" | "agent" | "user";

export type BrowserErrorCode =
  | "SSRF_BLOCKED"
  | "PASSWORD_FIELD_BLOCKED"
  | "ORIGIN_MISMATCH"
  | "WINDOW_NOT_FOUND"
  | "CAPTCHA_DETECTED"
  | "CONTROLLER_CONFLICT"
  | "RESOURCE_EXHAUSTED"
  | "TAB_LIMIT"
  | "SIDECAR_UNAVAILABLE"
  | "NAVIGATION_TIMEOUT"
  | "VAULT_UNAVAILABLE"
  | "EXEC_ERROR";

export interface BrowserTabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

export interface ElementRef {
  ref: string;                    // e.g. "e1", "e2" (valid for current observe snapshot)
  frameOrigin: string;            // exact origin of frame owning this element
  role: string;
  tag: string;
  text: string;
  placeholder?: string;
  inputType?: string;
  ariaLabel?: string;
  href?: string;
  checked?: boolean;
  disabled?: boolean;
  focused?: boolean;
  submit?: boolean;              // native submit control bound to a form
  textLength?: number;           // textarea only, UTF-16 length, never the field value
}

export interface BrowserWindow {
  id: string;
  version: number;                // monotonic integer for SSE last-writer-wins
  profileName: string;            // "default" or named profile
  status: "open" | "closed";
  controller: BrowserController;
  controlEpoch: number;           // monotonic integer enforced by sidecar on mutating RPCs
  controllerSessionId: string | null; // auth sessionId that currently holds takeover lock
  takeoverAllowed: boolean;       // false for cron/system-owned windows (UI hides Takeover button)
  currentUrl: string;
  hostname: string;
  title: string;
  tabs: BrowserTabInfo[];
  activeTabId: string | null;
  activeTaskId: string | null;
  lastTaskStatus: BrowserTaskStatus | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;              // ISO-8601 standby auto-close deadline
}

export interface BrowserTaskStep {
  id: string;
  taskId: string;
  stepIndex: number;
  action: string;                 // navigate | click | type | scroll | wait | press_key | tabs | extract_text | observe | pause | finish
  label: string;                  // Human-readable concise step caption
  url?: string;
  status: "running" | "completed" | "error";
  createdAt: string;
}

export type BrowserInteractionKind = "login" | "otp" | "captcha" | "question";
export type BrowserInteractionStatus = "pending" | "resolved" | "cancelled" | "expired";

export interface BrowserInteraction {
  id: string;                     // also serves as question_id
  version: number;                // monotonic integer for SSE last-writer-wins
  taskId: string;
  windowId: string;
  chatId: string;
  messageId: string | null;       // dedicated chronological assistant message (kind="browser_interaction")
  kind: BrowserInteractionKind;
  status: BrowserInteractionStatus;
  title: string;                  // e.g. "Secure Store", "Verification required", "Question"
  prompt: string;                 // e.g. "Sign in to accounts.example.com"
  hostname?: string;              // strictly derived from frame origin (never page text!)
  origin?: string;                // exact frame origin for credential/OTP binding
  usernameLabel?: string;
  passwordLabel?: string;
  vaultAvailable?: boolean;       // false if MUSE_VAULT_KEY unset -> UI hides "Save login" checkbox
  hasSavedCredential?: boolean;
  savedCredentialId?: string;
  savedCredentialLabel?: string;
  options?: string[];             // quick-select choices for kind="question"
  answerSummary?: string;         // NEVER stores plaintext password or OTP!
  expiresAt: string;              // ISO-8601 (default +2h)
  createdAt: string;
  resolvedAt?: string | null;
}

export interface BrowserTask {
  id: string;
  version: number;                // monotonic integer for SSE last-writer-wins
  chatId: string;
  messageId: string | null;       // assistant message that dispatched this task (pre-allocated at turn start)
  windowId: string;
  source: "chat" | "cron" | "system";
  takeoverAllowed: boolean;       // true ONLY when source === "chat"
  title: string;
  goal: string;
  status: BrowserTaskStatus;
  stepLabel: string;              // latest concise progress label for inline chat card
  currentUrl: string;
  hostname: string;
  thumbnailVersion: number;       // increments each step when a new step thumbnail is saved
  summary?: string | null;
  error?: string | null;          // machine/human reason (e.g. "interaction_expired", "browser_crashed", "interrupted")
  steps?: BrowserTaskStep[];
  pendingInteraction?: BrowserInteraction | null;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
}

export interface BrowserDownloadRecord {
  id: string;
  windowId: string;
  taskId: string | null;
  filename: string;
  sizeBytes: number;
  downloadUrl: string;            // "/api/browser/downloads/:id/file" (authenticated)
  sandboxPath: string | null;     // non-null ONLY after safe O_NOFOLLOW delivery to /home/hatch/workspace/downloads
  createdAt: string;
}

export interface SavedCredentialMeta {
  id: string;
  origin: string;
  hostname: string;
  label: string;
  usernameMasked: string;         // e.g. "u***@example.com" — NEVER raw password
  agentPolicy: "ask" | "auto";
  keyVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface BrowserPermissions {
  visitWebsites: "allow" | "ask" | "deny";
  downloadFiles: "allow" | "ask" | "deny";
  uploadFiles: "deny";            // Fixed "deny" in Phase 2 (no upload RPC exposed)
  fillSavedCredentials: "allow" | "ask" | "deny";
}
```

### Extension to `ChatMessage` & `ApprovalRecord` (Backward-Compatible)
- `ChatMessage` adds optional fields (Phase 1 clients/messages omit or default `kind: "chat"`):
```ts
export type ChatMessageKind = "chat" | "browser_interaction" | "browser_report";

export interface ChatMessage {
  id: string;
  chatId: string;
  role: "user" | "assistant" | "system";
  kind?: ChatMessageKind;
  content: string;
  toolCalls?: ToolCallRecord[];
  browserTasks?: BrowserTask[];           // tasks anchored to the dispatching message
  browserInteractions?: BrowserInteraction[]; // interaction anchored to a kind="browser_interaction" message
  browserTaskId?: string | null;          // set on kind="browser_report" or "browser_interaction"
  createdAt: string;
}
```
- **Message Anchoring Rule**:
  1. Dispatching assistant message (pre-allocated `assistantMessageId` at turn start) anchors `browserTasks[]` (`BrowserTaskCard`).
  2. Each async interaction (`login` / `otp` / `captcha` / `question`) creates a **new chronological assistant message** (`kind: "browser_interaction"`) at the bottom of the chat stream so the card appears in natural reading order.
  3. Each terminal outcome (`completed`, `failed`, `cancelled`) creates a **new chronological assistant message** (`kind: "browser_report"`) containing the factual report/reason.
  4. Deleting a chat or message cascades cancellation of any active/queued `browser_tasks` anchored to it.
- **Browser Permission Approvals**:
  - When `permissions.browser.visitWebsites === "ask"` or `permissions.browser.downloadFiles === "ask"`, Control Plane reuses Phase 1's **`/api/approvals`** Sentinel flow with `ApprovalRecord.kind` extended to include `"browser_visit" | "browser_download"`!

---

## Part H: Authenticated Workspace SSE Event Bus

> **Auth**: Requires valid `muse_session` cookie (`401` otherwise).

### `GET /api/events` (SSE Stream)
Long-lived authenticated SSE stream pushing asynchronous browser updates across the workspace. Sends `: ping\n\n` every 20s.

**Reconnect & Ordering Contract (Required in Frontend)**:
- Every `BrowserWindow`, `BrowserTask`, and `BrowserInteraction` payload carries monotonic `version`. Clients MUST ignore stale events where `incoming.version < current.version` (last-writer-wins).
- Upon receiving `connected` (both initial connect and every reconnect), the frontend MUST pull a fresh REST snapshot (`GET /api/browser/windows` + `GET /api/browser/tasks?chatId=<activeChatId>`) to recover any events missed during disconnect.
- Because `POST /api/chats/:id/messages` turn SSE and `GET /api/events` may both emit `browser_task_created`, the frontend MUST deduplicate by `task.id`.

Events (`event: <type>\ndata: <json>\n\n`):
1. `connected`: `{ "timestamp": ISO, "sidecarReady": boolean, "vaultAvailable": boolean }`
2. `browser_window_updated`: `{ "window": BrowserWindow }`
3. `browser_window_closed`: `{ "windowId": string }`
4. `browser_task_created`: `{ "task": BrowserTask }`
5. `browser_task_updated`: `{ "task": BrowserTask }`
6. `browser_interaction_created`: `{ "interaction": BrowserInteraction, "message": ChatMessage }`
7. `browser_interaction_updated`: `{ "interaction": BrowserInteraction }`
8. `browser_task_completed`: `{ "task": BrowserTask, "reportMessage": ChatMessage }`
9. `browser_task_failed`: `{ "task": BrowserTask, "reportMessage": ChatMessage }`
10. `browser_task_cancelled`: `{ "task": BrowserTask, "reportMessage"?: ChatMessage }`
11. `browser_download`: `{ "download": BrowserDownloadRecord }`
12. `activity_update`: `{ "activity": ActivityRecord }`

---

## Part I: Browser REST Endpoints (All Protected by `muse_session`)

> **CSRF Protection**: All state-changing `/api/browser/*` routes (`POST`, `PATCH`, `DELETE`) MUST validate the `Origin` header against `MUSE_PUBLIC_ORIGIN` (in production: exact match `https://agent.example.com`; in local dev/test: allow configured origin or localhost; reject mismatch with `403 { "error": "Forbidden origin" }`).
> **Standard Error Status Codes**: `401` unauthenticated, `403` forbidden (wrong origin OR cron takeover denied), `404` not found, `409` conflict (window already taken over by another session OR `CONTROLLER_CONFLICT`), `429` resource/window/tab limit (`RESOURCE_EXHAUSTED` / `TAB_LIMIT`), `503` sidecar unavailable (`SIDECAR_UNAVAILABLE` / `VAULT_UNAVAILABLE`).

### Windows
- `GET /api/browser/windows` → `{ "windows": BrowserWindow[], "sidecarReady": boolean, "chromiumRunning": boolean, "vaultAvailable": boolean }`
- `POST /api/browser/windows` → `{ "profileName"?: string, "startUrl"?: string }` → `201 { "window": BrowserWindow }`
- `GET /api/browser/windows/:windowId` → `{ "window": BrowserWindow }`
- `DELETE /api/browser/windows/:windowId` → closes window (cancels any active/queued task on it) → `{ "ok": true }`
- `GET /api/browser/windows/:windowId/thumbnail` → returns `image/jpeg` latest step thumbnail (`Cache-Control: no-store`, `404` if none yet)
- `POST /api/browser/windows/:windowId/takeover`:
  - Refuses `403` if `!window.takeoverAllowed`; refuses `409` if already held by a different session (`controller === "user" && controllerSessionId !== request.sessionId`).
  - Atomically switches controller in `muse-browser` (`set_controller` increments `controlEpoch` and drains in-flight agent RPC), pauses active task to `paused_takeover`, binds `controllerSessionId = request.sessionId`.
  - Response: `{ "window": BrowserWindow, "task"?: BrowserTask }`
- `POST /api/browser/windows/:windowId/release`:
  - Only the session holding takeover (or admin fallback when forced) releases control (`set_controller` increments `controlEpoch` back to `"agent"` or `"idle"`).
  - Signals paused task to run a mandatory fresh `observe()` before continuing.
  - Response: `{ "window": BrowserWindow, "task"?: BrowserTask }`
- `POST /api/browser/windows/:windowId/navigate`:
  - Allowed ONLY when `window.controller === "user"` AND `window.controllerSessionId === request.sessionId` (otherwise `409`).
  - Request: `{ "action": "goto" | "back" | "forward" | "reload", "url"?: string }` (SSRF-checked!)
  - Response: `{ "window": BrowserWindow }`
- `POST /api/browser/windows/:windowId/tabs`:
  - Allowed ONLY when `window.controller === "user"` AND `window.controllerSessionId === request.sessionId` (otherwise `409`).
  - Request: `{ "action": "new" | "switch" | "close", "tabId"?: string, "url"?: string }`
  - Response: `{ "window": BrowserWindow }`

### Tasks & Interactions
- `GET /api/browser/tasks?chatId=<optional>&limit=50` → `{ "tasks": BrowserTask[] }`
- `GET /api/browser/tasks/:taskId` → `{ "task": BrowserTask, "steps": BrowserTaskStep[], "interactions": BrowserInteraction[] }`
- `POST /api/browser/tasks/:taskId/cancel` → `{ "closeWindow"?: boolean }` (default `true`) → `{ "task": BrowserTask }`
- A pending login with `options: ["takeover"]` requires manual control (e.g. account-first screen with a hidden password). Never offer Add, saved credentials or autofill here. Done closes this card and re-observes. An editable password step gets its own origin-bound login interaction. Use Settings → Secure Store → Add login to save independently.
- Stale or unready forms on either credential route return `409 LOGIN_FORM_NOT_READY` with fixed guidance. A failed fill rolls back the newly created login only. Do not log or echo exception text.
- `POST /api/browser/tasks/:taskId/credentials` (**Secure Store entry — ZERO logging, ZERO chat/model exposure!**):
  - Request: `{ "interactionId": string, "username": string, "password": string, "save"?: boolean, "label"?: string, "agentPolicy"?: "ask" | "auto" }`
  - If `save === true` and `!vaultAvailable`, returns `503 { "error": "Secure Store vault key not configured", "code": "VAULT_UNAVAILABLE" }`.
  - Calls sidecar `fill_credentials` bound to exact `interaction.origin` (password frame origin!) and current `controlEpoch`; marks interaction `resolved` (`answerSummary: "Submitted via Secure Store"`); resumes subagent with fresh `observe()`.
  - Response: `{ "ok": true, "interaction": BrowserInteraction }`
- `POST /api/browser/tasks/:taskId/credentials/use-saved`:
  - Request: `{ "interactionId": string, "credentialId": string }`
  - Decrypts single-blob AES-256-GCM payload inside Control Plane (verifies exact `cred.origin === interaction.origin`), injects via `fill_credentials`, resumes subagent.
  - Response: `{ "ok": true, "interaction": BrowserInteraction }`
- `POST /api/browser/tasks/:taskId/otp` (**One-time code — NEVER persisted in DB/chat/LLM!**):
  - Request: `{ "interactionId": string, "code": string }`
  - Calls sidecar `fill_otp` bound to `interaction.origin`; marks interaction `resolved` (`answerSummary: "Verification code submitted"`); resumes subagent.
  - Response: `{ "ok": true, "interaction": BrowserInteraction }`
- `POST /api/browser/tasks/:taskId/answer`:
  - Request: `{ "interactionId": string, "answer": string }` (answers `kind="question"`; refuses if `interaction.kind !== "question"`).
  - Response: `{ "ok": true, "interaction": BrowserInteraction }`

### Secure Store, Downloads & Permissions
- `GET /api/browser/credentials` → `{ "credentials": SavedCredentialMeta[], "vaultAvailable": boolean }` (ZERO plaintext passwords!)
- `POST /api/browser/credentials` → `{ "origin": string, "label": string, "username": string, "password": string, "agentPolicy"?: "ask" | "auto" }` → `201 { "credential": SavedCredentialMeta }` (or `503` if vault unavailable)
- `PATCH /api/browser/credentials/:id` → `{ "label"?: string, "agentPolicy"?: "ask" | "auto" }` → `{ "credential": SavedCredentialMeta }`
- `DELETE /api/browser/credentials/:id` → `{ "ok": true }`
- `GET /api/browser/downloads` → `{ "downloads": BrowserDownloadRecord[] }`
- `GET /api/browser/downloads/:id/file` → streams file from private download dir (`Content-Disposition: attachment; filename="..."`, `X-Content-Type-Options: nosniff`)
- `GET /api/settings` & `PATCH /api/settings`: extended with `permissions.browser: BrowserPermissions` (`uploadFiles` always coerced to `"deny"`).

---

## Part J: Authenticated Live View WebSocket Protocol

### Endpoint: `GET /api/browser/windows/:windowId/stream` (via `@fastify/websocket`)
- **Authentication**: Runs through Fastify's existing `onRequest`/`preHandler` `muse_session` cookie hooks (NEVER raw `server.on("upgrade")`). Unauthenticated upgrades get `401`.
- **Origin Whitelist**: Exact match against `MUSE_PUBLIC_ORIGIN` (otherwise `403`).
- **Session Recheck & Limits**: Rechecks `sessions.resolve` every 60s; closes immediately on logout/revocation; `maxPayload: 65536` (64 KiB); `paste.text` max 8,192 chars; drops incoming frames if `ws.bufferedAmount > 262144`.
- **Coordinate & Modifier Convention**:
  - Viewport is fixed at **`1280 × 800` CSS pixels**. Client maps canvas pointer coordinates into `[0..1280, 0..800]`.
  - `modifiers` uses **CDP bitmask**: `Alt = 1`, `Ctrl = 2`, `Meta = 4`, `Shift = 8`.
- **Server → Client Messages (JSON)**:
  - `{ "type": "hello", "window": BrowserWindow, "viewport": { "width": 1280, "height": 800 } }`
  - `{ "type": "frame", "tabId": string, "format": "jpeg", "data": "<base64>", "width": 1280, "height": 800, "ts": number }`
  - `{ "type": "window_updated", "window": BrowserWindow }`
  - `{ "type": "window_closed", "windowId": string }`
  - `{ "type": "error", "code": BrowserErrorCode, "message": string }`
- **Client → Server Messages (JSON — ignored unless `window.controller === "user"` AND `window.controllerSessionId === sessionId`)**:
  - `{ "type": "mouse", "action": "move" | "down" | "up" | "wheel", "x": number, "y": number, "button"?: "left" | "middle" | "right", "clickCount"?: number, "deltaX"?: number, "deltaY"?: number, "modifiers"?: number }`
  - `{ "type": "key", "action": "down" | "up" | "char", "key": string, "code"?: string, "text"?: string, "modifiers"?: number }`
  - `{ "type": "paste", "text": string }`
  - `{ "type": "ping" }` → server replies `{ "type": "pong" }`

---

## Part K: Control Plane ↔ Browser Sidecar UDS Protocol

Socket path: `/run/hatch/browser/browser.sock` (`SOCK_STREAM`, mode `0660`, NDJSON framing, max line **4 MiB**).

### Envelopes
- Request: `{ "id": "req-uuid", "method": "...", "params": { ... } }`
- Response: `{ "id": "req-uuid", "ok": true, "result": { ... } }` or `{ "id": "req-uuid", "ok": false, "error": { "code": BrowserErrorCode, "message": "..." } }`
- Server-pushed Stream Event (no `id`): `{ "event": "screencast_frame" | "window_updated" | "window_closed" | "download_completed", "windowId": string, "data": { ... } }`

### Methods
1. `status`: `{ ready, chromiumRunning, rendererSandboxed, openWindowsCount, maxWindows, maxTabsPerWindow, listeningPortsCount, memoryCurrentBytes, memoryMaxBytes, profileDir }`
2. `open_window`: `{ windowId, profileName, startUrl? }` → `{ window: { id, profileName, controller, controlEpoch, currentUrl, hostname, title, tabs, activeTabId } }`
3. `close_window`: `{ windowId }` → `{ ok: true }`
4. `set_controller`: `{ windowId, controller: "idle" | "agent" | "user", sessionId?: string | null }` → atomically switches controller, increments `controlEpoch`, drains/aborts any in-flight agent RPC → `{ controller, controlEpoch }`
5. `navigate`: `{ windowId, actor: "agent" | "user", epoch: number, action: "goto" | "back" | "forward" | "reload", url? }` → `{ url, title, origin, tabs, activeTabId }`
6. `observe`: `{ windowId }` → `{ url, title, origin, tabs, activeTabId, elements: ElementRef[], textExcerpt, lastDialog?: string | null, signals: { hasPasswordInput, identifierOnly?, identifierFrameOrigin?, ambiguousPassword?, passwordFrameOrigin?, usernameLabel?, passwordLabel?, usernameSelector?, passwordSelector?, hasOtpInput, otpFrameOrigin?, otpSelector?, captchaDetected, captchaProvider?, httpBasicAuth? } }`
7. `click`: `{ windowId, actor, epoch, ref?, selector?, x?, y?, expectedOrigin? }` → `{ ok: true, url, title }`
8. `type`: `{ windowId, actor, epoch, ref?, selector?, text, clear?, pressEnter?, exactDraft?, expectedOrigin? }` → rejects with **`PASSWORD_FIELD_BLOCKED`** if target is `input[type="password"]`! With `exactDraft`, require an empty textarea and verify the full replacement locally.
9. `scroll`: `{ windowId, actor, epoch, deltaX?, deltaY?, position?: "top" | "bottom" }` → `{ ok: true }`
10. `wait`: `{ windowId, ms?, selector? }` → `{ ok: true }`
11. `press_key`: `{ windowId, actor, epoch, key }` → `{ ok: true }`
12. `tabs`: `{ windowId, actor, epoch, action: "list" | "new" | "switch" | "close", tabId?, url? }` → `{ tabs, activeTabId }`
13. `extract_text`: `{ windowId, selector?, maxChars? }` → `{ url, title, text }` (never reads password input values)
14. `screenshot`: `{ windowId, quality? }` → `{ tabId, format: "jpeg", dataBase64, width, height, url, title }`
15. `fill_credentials`: `{ windowId, actor, epoch, expectedOrigin, usernameSelector?, passwordSelector?, username, password, submit? }` → locates frame matching `expectedOrigin` (rejects `ORIGIN_MISMATCH` if absent), uses the unique visible editable password node (selector hints cannot override it), rechecks origin and controller before filling, then submits if requested → `{ filled: true, url, title }`
16. `fill_otp`: `{ windowId, actor, epoch, expectedOrigin, selector?, code, submit? }` → locates frame matching `expectedOrigin`, uses the unique visible editable password node (selector hints cannot override it), rechecks origin and controller before filling, then submits if requested → `{ filled: true, url, title }`
17. `subscribe_stream` / `unsubscribe_stream`: `{ windowId, quality?, maxWidth?, maxHeight?, everyNthFrame? }` → starts/stops CDP `Page.startScreencast` ONLY while >= 1 subscriber is attached
18. `dispatch_mouse` / `dispatch_key` / `dispatch_paste`: `{ windowId, actor: "user", epoch: number, ... }` → enforces `controller === "user"` + `epoch` match before forwarding to CDP `Input.*` (never logged!)
19. `read_download`: `{ downloadId, maxBytes? }` → returns base64 file chunk from private `/data/browser-downloads` so Control Plane can safely deliver to sandbox via `execd` without shared mounts
