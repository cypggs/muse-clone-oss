# Attachment and task interfaces

## 2. Problem 1 Contract — Left Icon Rail (Spaces Alignment)

- **Frontend (`frontend/src/components/LeftIconRail.tsx`, `frontend/src/App.tsx`)**:
  - **REMOVE** the divider + red `S` (`SOUL.md`), blue `M` (`MEMORY.md`), and `+` (`New side chat`) buttons from `LeftIconRail.tsx`.
  - Default left icon rail displays ONLY the top navigation icons (`Chat`, `Search`, `System Files`, `Scheduled tasks`, `Sandbox Inspector`) and bottom controls (`Theme toggle`, `Menu =`).
  - Zero Spaces section is rendered by default (matching `muse.ai` when the user has created 0 Spaces).
  - `SOUL.md` / `MEMORY.md` / `USER.md` / `IDENTITY.md` remain accessible in **Right Agent Panel → Identity tab**; creating side chats remains in the **Side Chats Drawer (`Side chats +`)**.
  - Spaces creation/editing is intentionally deferred and documented honestly as **Not Replicated** in `README.md`.

---

## 3. Problem 2 Contract — Browser Control Wiring, Routing & UI Alignment

### 3.1 Runtime / Backend

1. **`backend/src/agentLoop.ts`**:
   - **Never replay historical `reasoning_content`** on completed previous turns (`history[]`). Keep `reasoning_content` strictly on intra-turn `iterations[]` assistant tool-call turns (`iterations.push`).
   - **Fix historical tool-call turn ordering**: for each past assistant message `m` with `anchored` tool calls in `history[]`:
     - Emit `{ role: "assistant", content: null, tool_calls: anchored.map(...) }` (NO `reasoning_content`).
     - Emit `{ role: "tool", tool_call_id: tc.id, name: tc.name, content: redact(tc.output ?? "(no output)") }` for each tool call.
     - If `m.content.trim()`, emit a closing `{ role: "assistant", content: redact(m.content) }`.
   - **Tool ordering**: pass `[...BROWSER_TOOL_SPECS, ...TOOL_SPECS]` to `deps.llm.streamChat`.
   - **Authoritative System Prompt (`buildSystemPrompt`)**:
     - Explicitly distinguish:
       1. **Cloud Chromium Browser** (live, enabled sidecar controlled via `browser_task_start`, `browser_windows`, `browser_task_cancel`, `browser_task_answer`): opens real JS-rendered pages, clicks, types/fills forms, scrolls, extracts rendered text/tables, streams Live View `<canvas>`, supports user takeover (`Take control of the browser` / `Done`), pauses with Secure Store / OTP / CAPTCHA cards on login/verification walls, and persists cookies/login state across restarts in its browser profile.
       2. **Headless Linux Sandbox** (`/home/hatch`, no local Chrome/GUI): accessed via `shell_exec`, `read_file`, `write_file`, `list_directory`, `memory_read`, `memory_write`, `schedule_task`.
     - **Runtime Authority Override**: state explicitly that live function tool declarations are authoritative; any earlier chat messages or `MEMORY.md` notes claiming no browser exists refer only to the headless shell sandbox or an older deployment and MUST NEVER be repeated.
     - **Capability Questions**: when asked whether browser control works (e.g. `你的浏览器控制能用吗`, `你能操作浏览器吗`), affirmatively confirm it works and enumerate capabilities (open rendered pages, click, fill forms, screenshot/Live View, human takeover, login/OTP/CAPTCHA pause cards, persistent profile).
     - **Mandatory Web Browsing Routing**: whenever the user asks to open, visit, browse, check trending/hot search, log into, or inspect a webpage/website (e.g., `打开 weibo.com...`, `看微博热搜`, `打开 x.com`), MUST call `browser_task_start` with `goal`, `url`, and a concise human-readable `title`. NEVER use `shell_exec` (`curl`/`wget`/`python`) to fetch or impersonate opening a webpage!
     - **Natural-language cancellation**: when the user asks to stop/cancel an active browser task, call `browser_windows` / `browser_task_cancel`.
   - **Fix `maybeAutoTitle`**: raise `maxTokens` from `20` to `256` (so `deepseek-flash` thinking mode has headroom to emit the actual short title instead of empty content) and sanitize to a clean 2–6 word title.

2. **`backend/src/tools.ts`**:
   - Add optional `title` property (`string`, concise 3–8 word task title for UI card & Right Panel activity, e.g. `"Check Weibo top ten trending topics"`) to `browser_task_start`. Pass `title` into `ctx.browser.startTask(...)`.
   - Update `shell_exec` description to explicitly state: `"Do NOT use shell_exec (curl/wget/python) when the user asks to open, browse, or view a website — always use browser_task_start instead."`
   - Update `permissions.browser.visitWebsites` fallback default to `"allow"` (keeping `"ask"` and `"deny"` fully functional when configured in Settings!).

3. **`backend/src/db.ts` (Additive Migration v3)**:
   - Seed default `"permissions.browser.visitWebsites": "allow"` (keep `"downloadFiles": "ask"`, `"fillSavedCredentials": "ask"`, `"allowCronAutoLogin": "false"`).
   - Migration v3 (runs once when `PRAGMA user_version < 3`):
     - `ALTER TABLE activities ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat'`
     - `ALTER TABLE activities ADD COLUMN browser_task_id TEXT`
     - Create `attachments` table + indexes (see Section 4.1).
     - Upgrade legacy seeded `permissions.browser.visitWebsites` from `'ask'` to `'allow'` during v3 migration so upgraded instances immediately align with `muse.ai` interactive browsing (users can still change it back to `ask` or `deny` in Settings afterwards).
     - `PRAGMA user_version = 3`.

4. **`backend/src/browserManager.ts` & `backend/src/app.ts`**:
   - **Right Agent Panel Activity Linkage**:
     - `startTask` accepts optional `title?: string` (derives clean short title if omitted, not raw 140-char prompt).
     - On `startTask`: insert a row in `activities` (`id = taskId`, `chat_id = chatId`, `title = taskTitle`, `summary = 'Starting browser task'`, `status = 'running'`, `source = source`, `kind = 'browser_task'`, `browser_task_id = taskId`, `created_at = now`) and emit `this.sseSend("activity_update", { activity })`.
     - On task step/pause/completion/cancellation/failure: update that `activities` row (`status`: `'running'` while active/paused, `'completed'` on completed, `'error'` on failed/cancelled; concise `summary`) and emit `this.sseSend("activity_update", { activity })`.
     - Update `GET /api/activities` in `app.ts` to include `kind` and `browserTaskId` fields on each `ActivityRecord`.
   - **Completion Report Format (`finishTask`)**:
     - When `status === "completed"` and `outcome.summary?.trim()` is non-empty, store and post `outcome.summary.trim()` directly as the assistant report message (NO robotic `"Browser task completed.\n\n"` prefix!). Fallback to `"Browser task completed."` only if summary is empty.
     - Keep `"Browser task cancelled."` / `"Browser task failed: ..."` for cancelled/failed.
   - **Initial Thumbnail**: capture and save an initial thumbnail right after `open_window` / first navigation so `BrowserTaskCard` renders a real preview frame early, and capture a final thumbnail on `browser_finish`.
   - **Static Cache Headers (`backend/src/app.ts`)**:
     - Serve `/index.html` and SPA fallback `index.html` with `Cache-Control: no-cache, no-store, must-revalidate`.
     - Serve hashed `/assets/*` with `Cache-Control: public, max-age=31536000, immutable`.

5. **`backend/src/browserAgent.ts` & `browser-sidecar/src/browser.ts`**:
   - **`browser-sidecar/src/browser.ts`**: Increase `observe()` `textExcerpt` cap from `600` to `2500` chars so JS-rendered pages (including Weibo hot search) are immediately readable in observations.
   - **`browserAgent.ts`**:
     - Enhance subagent system prompt:
       - If the initial page is a JS redirect/interstitial (e.g., `Sina Visitor System` or empty body right after navigation), call `browser_wait(ms: 3500)` and re-observe before treating it as blocked.
       - For Weibo hot search requests: once past visitor pass on `weibo.com`, navigate to `https://s.weibo.com/top/summary` (or extract directly from rendered `weibo.com` hot search list) via `browser_extract_text` so the top 10 items, heat metrics, and tags come strictly from the rendered browser DOM.
       - Format `browser_finish` summaries cleanly in the user's language (concise natural language, timestamp, source URL, structured numbered list/table, noting pinned/sponsored entries separately when applicable).
       - Never claim a page failed without waiting for dynamic JS render; if a real login wall/CAPTCHA blocks access, rely on the pause/takeover/Secure Store flow cleanly.

### 3.2 Frontend UI Alignment

1. **Clean Inline Browser Task Dispatch (`frontend/src/components/ChatWorkspace.tsx`)**:
   - When an assistant message anchors `BrowserTaskCard`(s) (`anchoredTasks.length > 0`), hide redundant completed/running `browser_task_start` raw JSON `ToolCallCard` chips (still show them if `status === "awaiting_approval"` or `status === "error"` or `status === "denied"`!).
2. **Right Agent Panel Live Linkage (`frontend/src/App.tsx`, `RightAgentPanel.tsx`, `types/contracts.ts`)**:
   - Subscribe to `activity_update` inside the global `/api/events` SSE switch in `App.tsx`, upserting `evt.data.activity` into `activities` state (by `id`, newest first) so browser task activities appear and update live in Right Panel `Today` with the globe icon and open `ActivityDetailModal` (`SUBAGENT 01` step log + Summary) on click.
   - Ensure Right Panel avatar displays live working indicator + `⌘ Browsing <hostname>` (or task title) whenever a browser task is `running` or `queued`, and switches cleanly to paused/idle when paused/completed.
3. **Live View Open/Close Polish (`frontend/src/App.tsx`, `BrowserLiveViewPanel.tsx`)**:
   - Clicking `Open browser` / `Open preview` / card thumbnail opens the 66% right split pane, hides standard Right Panel, shows center mini-avatar in chat header with active task badge.
   - Clicking `✕` closes Live View and restores Right Agent Panel; when all open windows close (`browser_window_closed`), Live View closes cleanly.
4. **Settings Default Alignment (`frontend/src/components/SettingsModal.tsx`)**:
   - Set `DEFAULT_BROWSER_PERMISSIONS.visitWebsites` to `"allow"` (matching backend default).

---

## 4. Problem 3 Contract — Composer `+` Image & File Upload (Multimodal + Sandbox)

### 4.1 Data Model & API

1. **SQLite Schema (Migration v3 in `backend/src/db.ts`)**:
   ```sql
   CREATE TABLE IF NOT EXISTS attachments (
     id TEXT PRIMARY KEY,
     chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
     message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
     kind TEXT NOT NULL,           -- 'image' | 'file'
     filename TEXT NOT NULL,       -- sanitized display filename
     mime_type TEXT NOT NULL,      -- verified MIME for images; safe MIME for files
     size_bytes INTEGER NOT NULL,
     storage_path TEXT NOT NULL,   -- private control-plane path (0600)
     sandbox_path TEXT,            -- /home/hatch/workspace/uploads/<safeName>
     width INTEGER,
     height INTEGER,
     sha256 TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);
   CREATE INDEX IF NOT EXISTS idx_attachments_chat ON attachments(chat_id, created_at);
   ```

2. **Config (`backend/src/config.ts`)**:
   - `attachmentsDir: env.MUSE_ATTACHMENTS_DIR ?? "./data/control-plane/attachments"` (created with mode `0700`; files written `0600`).

3. **Sandbox Safe Upload RPC (`sandbox/bin/hatch-execd.py` & `backend/src/sandboxRpc.ts`)**:
   - Add `write_upload_exclusive` RPC method (parallel to `write_binary_exclusive`, strictly writing inside `/home/hatch/workspace/uploads/` with `O_CREAT | O_EXCL | O_NOFOLLOW`, max 8 MiB decoded):
     - Preserves readable filename + extension (`notes.txt`, `report.csv`, `photo.png`); only appends short random suffix before extension if a file of that name already exists (e.g. `notes-a1b2c3.txt`) so `read_file` works cleanly and never follows symlinks or overwrites existing files!
   - Expose `sandbox.writeUploadExclusive({ filenameBase, dataBase64 })` in `backend/src/sandboxRpc.ts`.

4. **Shared Type `ChatAttachment`**:
   ```ts
   export interface ChatAttachment {
     id: string;
     chatId: string;
     messageId?: string | null;
     kind: "image" | "file";
     filename: string;
     mimeType: string;
     sizeBytes: number;
     url: string;                 // "/api/attachments/:id"
     sandboxPath?: string | null; // "/home/hatch/workspace/uploads/..."
     width?: number | null;
     height?: number | null;
     createdAt: string;
   }
   ```
   - `ChatMessage` adds `attachments?: ChatAttachment[]`.

5. **Authenticated HTTP Endpoints (`backend/src/app.ts`)**:
   - **`POST /api/chats/:id/attachments`** (route `bodyLimit: 16 * 1024 * 1024`):
     - Body (JSON): `{ filename: string, mimeType?: string, dataBase64: string }`
     - Validates `chatId` exists (`404`), `dataBase64` valid & non-empty (`400`), decoded byte length `<= 8 * 1024 * 1024` (`413`).
     - Sanitizes `filename` (basename only, strip path separators/`..`/control chars, fallback `"upload.bin"`).
     - **Magic-byte image sniffing** (NEVER trust client `mimeType` for inline rendering!):
       - PNG (`89 50 4E 47 0D 0A 1A 0A`) → `image/png`
       - JPEG (`FF D8 FF`) → `image/jpeg`
       - GIF (`GIF87a` / `GIF89a`) → `image/gif`
       - WEBP (`RIFF....WEBP`) → `image/webp`
       - Parse `width` & `height` in pure TS when recognized.
     - Saves raw bytes privately under `config.attachmentsDir/<id>` (`0600`).
     - Delivers into sandbox `/home/hatch/workspace/uploads/` via `sandbox.writeUploadExclusive` (for all files AND images — best-effort for images so vision still works even if sandbox copy skips, required for `kind === "file"`).
     - Returns `201 Created`: `{ attachment: ChatAttachment }`.
   - **`GET /api/attachments/:id`** (authenticated via `muse_session` cookie):
     - Returns `404` if missing.
     - Always sets `X-Content-Type-Options: nosniff` and `Cache-Control: private, max-age=3600`.
     - If `kind === "image"` and `mime_type` is one of `image/png`, `image/jpeg`, `image/gif`, `image/webp`: sets `Content-Type: <mime_type>` and `Content-Disposition: inline`.
     - Otherwise (ALL non-image files, including HTML/SVG/JS): forces `Content-Type: application/octet-stream` and `Content-Disposition: attachment; filename="<safeName>"` to prevent stored XSS!
   - **`DELETE /api/attachments/:id`** (authenticated):
     - Deletes an unlinked draft attachment (`message_id IS NULL`) from DB and private storage; returns `200 { ok: true }` (or `409` if already attached to a sent message).
   - **`POST /api/chats/:id/messages`**:
     - Body: `{ content?: string, attachmentIds?: string[] }`.
     - Accepts if `content?.trim()` is non-empty OR `attachmentIds` has `>= 1` valid unlinked attachments belonging to `chatId` (max 6 attachments per message).
     - Links `attachments` to the newly created `userMessageId`, returns them on SSE `user_message` event and on `GET /api/chats/:id/messages`.

6. **Multimodal LLM Integration (`backend/src/llm.ts`, `backend/src/agentLoop.ts`)**:
   - Extend `LlmMessage.content` to `string | LlmContentPart[] | null` where:
     ```ts
     export type LlmContentPart =
       | { type: "text"; text: string }
       | { type: "image_url"; image_url: { url: string } };
     ```
   - When building user messages for `llm.streamChat`:
     - If the message has `image` attachments: build `LlmContentPart[]` containing `{ type: "text", text }` (user prompt + `[Attached image: <filename>, <WxH>, <sizeBytes> bytes, sandbox: <sandboxPath>]`) plus `{ type: "image_url", image_url: { url: "data:<mimeType>;base64,..." } }` for each image (cap inline images in history to the 4 most recent images so context stays lean; older turns keep text metadata).
     - If the message has `file` attachments: append `[Attached file: <filename> (<mimeType>, <sizeBytes> bytes) saved in sandbox at <sandboxPath>. Use read_file to inspect it.]` to the text content.
   - **Vision Fallback**: if upstream LLM rejects `image_url` with HTTP 400 (model lacks vision), retry once with text-only content including full image metadata + sandbox path and an explicit note instructing the assistant to tell the user the configured model does not support direct image vision and offer metadata/Python/OCR inspection via sandbox. (With live `deepseek-flash` = `DeepSeek-V4.1-Flash`, `input_modalities: ["text", "image"]` succeeds natively.)

### 4.2 Frontend Upload UX

1. **`frontend/src/types/contracts.ts` & `frontend/src/lib/api.ts`**:
   - Add `ChatAttachment` interface and `attachments?: ChatAttachment[]` on `ChatMessage`.
   - Add `api.uploadChatAttachment(chatId, { filename, mimeType, dataBase64 })`, `api.deleteAttachment(id)`, and extend `api.streamMessage(chatId, content, handlers, attachmentIds?)`.
   - Add `activity_update` to `WorkspaceSSEEvent` union.
2. **`frontend/src/components/ChatWorkspace.tsx`**:
   - **COMPLETELY REMOVE** `QUICK_DRAFT_ITEMS`, `DRAFT IN CHAT`, and `insertDraft`!
   - Clicking `+` (`aria-label="Attach file"`, `title="Attach image or file"`) opens a clean compact 2-item upload menu (or triggers hidden `<input type="file">`):
     - `Upload image` (`accept="image/png,image/jpeg,image/webp,image/gif"`)
     - `Upload file` (`accept="*/*"`)
   - Support **paste image** from clipboard (`onPaste`) and **drag-and-drop** onto the composer pill.
   - Enforce client-side 8 MiB file cap with clear inline error toast/banner if exceeded or upload fails.
   - Display pending attachments cleanly inside the composer above the textarea (image thumbnail or file chip with filename, formatted size, upload spinner, and `×` remove button).
   - Enable Send when `draft.trim()` OR `readyAttachments.length > 0` (and no upload in flight).
   - Render `msg.attachments` on user messages cleanly (aligned to `muse.ai` screenshot):
     - Image attachments: rounded clickable thumbnails (`<img src={att.url} alt={att.filename} />`) with a lightweight click-to-zoom lightbox modal.
     - File attachments: clean file pill with icon, filename, size, and download link (`att.url`).

---
