// Agent tools (shared/CONTRACTS.md Part B) — control-plane side.
// All filesystem/process effects go through the sandbox UDS; every text that
// comes back is redacted before it is stored, streamed or logged.

import type { SandboxRpc } from "./sandboxRpc.js";
import type { Redactor } from "./redact.js";
import type { Db } from "./db.js";
import { uuid, nowIso } from "./db.js";
import type { Config } from "./config.js";
import type { WebSession } from "./web.js";
import { packGoal } from "./browserDraft.js";
import type { BrowserManager } from "./browserManager.js";

export const MEMORY_FILES = ["SOUL.md", "IDENTITY.md", "USER.md", "MEMORY.md"] as const;
export type MemoryFileName = (typeof MEMORY_FILES)[number];

/** Phase 2 main-agent browser tools (BROWSER_CONTRACTS.md Part G). */
export const BROWSER_TOOL_SPECS = [
  {
    type: "function",
    function: {
      name: "browser_task_start",
      description:
        "Only for interactive use, explicit browser requests, or live rendered pages. Use web_search for public research. Start an asynchronous browser task: the agent opens a real browser window and works on the goal step by step. You will receive a task id; progress appears as a Browser card in chat. You can ask questions, request sign-in help, and finish with a summary.",
      parameters: {
        type: "object",
        properties: {
          goal: { type: "string", description: "Precise instructions. For a long textarea draft put the exact body only in formText." },
          formText: { type: "string", description: "Optional literal draft for a single textarea, preserved verbatim. Never credentials. Combined task limit 4000 UTF-16 units." },
          url: { type: "string", description: "Optional starting URL (http/https)" },
          title: { type: "string", description: "Concise 3-8 word human-readable task title for the UI card and activity feed (e.g. \"Check Weibo top ten trending topics\")" },
        },
        required: ["goal"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_windows",
      description: "List open browser windows with their status, controller and active task.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_task_cancel",
      description: "Cancel a running/queued browser task by id.",
      parameters: {
        type: "object",
        properties: { taskId: { type: "string" } },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "browser_task_answer",
      description:
        "Answer a pending browser task question interaction. Refuses password/OTP interactions (those go through the Secure Store / verification code cards).",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          answer: { type: "string" },
        },
        required: ["taskId", "answer"],
      },
    },
  },
] as const;

export const TOOL_SPECS = [
  {
    type: "function",
    function: {
      name: "shell_exec",
      description:
        "Execute a shell command in the sandbox (isolated process group, 30s default timeout, 64KB output cap). Use for system inspection, computation and file manipulation inside the workspace. Do NOT use shell_exec (curl/wget/python) when the user asks to open, browse, or view a website — use web_search, web_fetch or browser_task_start as appropriate.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "The shell command to run via bash -lc" },
          timeoutSec: { type: "number", description: "Optional timeout in seconds (max 120)" },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a UTF-8 text file from the sandbox (paths must be inside /home/hatch or /tmp/sessions).",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Write (overwrite or append) a text file in the sandbox atomically.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
          mode: { type: "string", enum: ["overwrite", "append"] },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_directory",
      description: "List files and directories inside the sandbox.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "memory_read",
      description: "Read one of the four canonical identity/memory files (SOUL.md, IDENTITY.md, USER.md, MEMORY.md).",
      parameters: {
        type: "object",
        properties: { filename: { type: "string", enum: [...MEMORY_FILES] } },
        required: ["filename"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "memory_write",
      description: "Overwrite one of the four canonical identity/memory files.",
      parameters: {
        type: "object",
        properties: {
          filename: { type: "string", enum: [...MEMORY_FILES] },
          content: { type: "string" },
        },
        required: ["filename", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "schedule_task",
      description: "Create a scheduled task that runs an agent turn periodically (cron or every Nm/Nh).",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          prompt: { type: "string" },
          cronExpr: { type: "string", description: '5-field cron or "every 30m" / "every 2h"' },
        },
        required: ["title", "prompt", "cronExpr"],
      },
    },
  },
] as const;

export interface ToolOutcome {
  modelOutput?: string;
  output: string;
  exitCode?: number | null;
  truncated?: boolean;
  durationMs?: number;
  /** When true, agentLoop runs the Sentinel approval flow before executing. */
  requiresApproval?: boolean;
  command?: string;
}

export interface ToolContext {
  sandbox: SandboxRpc;
  db: Db;
  chatId: string;
  redact: Redactor;
  config?: Config;
  signal?: AbortSignal;
  messageId?: string;
  toolCallId?: string;
  emit?: (event: string, data: unknown) => void;
  source?: "chat" | "cron" | "system";
  browser?: BrowserManager;
  reportPreference?: string;
  web?: WebSession;
}

function asRecord(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export async function runTool(
  name: string,
  rawArgs: string,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  const args = asRecord(rawArgs);
  switch (name) {
    case "web_search":
    case "web_fetch": {
      if (!ctx.web || !ctx.config) return { output: "Web tools unavailable", exitCode: 2 };
      return ctx.web.run(name, args, ctx.config, ctx.redact,
        description => allowVisit(ctx, "Allow DeepSeek web lookup", description), ctx.signal);
    }
    case "shell_exec": {
      const command = str(args.command);
      if (!command) return { output: "shell_exec: missing command", exitCode: 2 };
      // Execution itself is orchestrated by agentLoop (Sentinel gate first).
      return { output: "", requiresApproval: true, command };
    }
    case "read_file": {
      const path = str(args.path);
      if (!path) return { output: "read_file: missing path", exitCode: 2 };
      const res = await ctx.sandbox.readFile({ path, maxBytes: 262144 });
      return {
        output: ctx.redact(
          `--- ${res.path} (${res.sizeBytes} bytes${res.truncated ? ", truncated" : ""}) ---\n${res.content}`,
        ),
        exitCode: 0,
        truncated: res.truncated,
      };
    }
    case "write_file": {
      const path = str(args.path);
      const content = str(args.content);
      if (!path) return { output: "write_file: missing path", exitCode: 2 };
      const mode = args.mode === "append" ? "append" : "overwrite";
      const res = await ctx.sandbox.writeFile({ path, content, mode });
      return { output: `wrote ${res.path} (${res.sizeBytes} bytes, ${mode})`, exitCode: 0 };
    }
    case "list_directory": {
      const path = str(args.path) || "/home/hatch/workspace";
      const res = await ctx.sandbox.listDir({ path });
      const lines = res.entries.map(
        (e) => `${e.isDir ? "d" : "-"} ${String(e.sizeBytes).padStart(10)}  ${e.name}`,
      );
      return { output: lines.length ? lines.join("\n") : "(empty directory)", exitCode: 0 };
    }
    case "memory_read": {
      const filename = str(args.filename);
      if (!(MEMORY_FILES as readonly string[]).includes(filename)) {
        return { output: `memory_read: filename must be one of ${MEMORY_FILES.join(", ")}`, exitCode: 2 };
      }
      const res = await ctx.sandbox.readFile({ path: `/home/hatch/${filename}`, maxBytes: 262144 });
      return { output: ctx.redact(res.content), exitCode: 0, truncated: res.truncated };
    }
    case "memory_write": {
      const filename = str(args.filename);
      const content = str(args.content);
      if (!(MEMORY_FILES as readonly string[]).includes(filename)) {
        return { output: `memory_write: filename must be one of ${MEMORY_FILES.join(", ")}`, exitCode: 2 };
      }
      const res = await ctx.sandbox.writeFile({
        path: `/home/hatch/${filename}`,
        content,
        mode: "overwrite",
      });
      return { output: `updated ${filename} (${res.sizeBytes} bytes)`, exitCode: 0 };
    }
    case "schedule_task": {
      const title = str(args.title);
      const prompt = str(args.prompt);
      const cronExpr = str(args.cronExpr);
      if (!title || !prompt || !cronExpr) {
        return { output: "schedule_task: title, prompt and cronExpr are required", exitCode: 2 };
      }
      const id = uuid();
      ctx.db.run(
        "INSERT INTO scheduled_tasks (id, title, prompt, cron_expr, status, created_at) VALUES (?, ?, ?, ?, 'active', ?)",
        id,
        title.slice(0, 200),
        prompt,
        cronExpr.slice(0, 100),
        nowIso(),
      );
      ctx.db.signal("scheduled_tasks", { id, title });
      return { output: `scheduled task created: ${title.slice(0, 120)} (id ${id})`, exitCode: 0 };
    }
    case "browser_task_start": {
      if (!str(args.goal).trim()) return { output: "browser_task_start: goal is required", exitCode: 2 };
      let goal: string;
      try {
        const instructions = str(args.goal);
        const text = str(args.formText);
        const pref = ctx.reportPreference ? "\n\n[REPLY FORMAT] " + ctx.reportPreference : "";
        const base = packGoal(instructions, text);
        goal = base.length + pref.length <= 4000 ? packGoal(instructions + pref, text) : base;
      } catch (err) {
        return { output: (err as Error).message, exitCode: 2 };
      }
      const url = str(args.url);
      const title = str(args.title);
      if (!ctx.browser) return { output: "browser_task_start: browser runtime is unavailable", exitCode: 2 };
      if (!await allowVisit(ctx, "Allow browser task", "The agent wants to start a browser task: " + goal.slice(0, 300))) {
        return { output: "Browser task denied or approval expired", exitCode: 2 };
      }
      try {
        const task = await ctx.browser.startTask({
          chatId: ctx.chatId,
          messageId: ctx.messageId ?? null,
          goal,
          startUrl: url || undefined,
          title: title || undefined,
          source: ctx.source ?? "chat",
        });
        ctx.emit?.("browser_task_created", { task });
        return {
          output: `Browser task started (id ${task.id}, window ${task.windowId}, status ${task.status}). It runs asynchronously; progress appears in the Browser card.`,
          exitCode: 0,
        };
      } catch (err) {
        return { output: `browser_task_start failed: ${(err as Error).message.slice(0, 300)}`, exitCode: 1 };
      }
    }
    case "browser_windows": {
      if (!ctx.browser) return { output: "browser_windows: browser runtime is unavailable", exitCode: 2 };
      const status = await ctx.browser.sidecarStatus();
      if (!status.sidecarReady) return { output: "Browser service unavailable. Do not claim success.", exitCode: 1 };
      const windows = ctx.browser.listWindows();
      if (windows.length === 0) return { output: "Browser service ready. No open browser windows.", exitCode: 0 };
      const lines = windows.map(
        (w) => `${w.id} [${w.controller}${w.takeoverAllowed ? "" : " cron"}] ${w.hostname || "(blank)"} — ${w.title || w.currentUrl || "new tab"}`,
      );
      return { output: lines.join("\n"), exitCode: 0 };
    }
    case "browser_task_cancel": {
      const taskId = str(args.taskId);
      if (!taskId) return { output: "browser_task_cancel: taskId is required", exitCode: 2 };
      if (!ctx.browser) return { output: "browser_task_cancel: browser runtime is unavailable", exitCode: 2 };
      try {
        const task = await ctx.browser.cancelTask(taskId, { closeWindow: true });
        return { output: `Browser task ${task.id} is now ${task.status}.`, exitCode: 0 };
      } catch (err) {
        return { output: `browser_task_cancel failed: ${(err as Error).message.slice(0, 200)}`, exitCode: 1 };
      }
    }
    case "browser_task_answer": {
      const taskId = str(args.taskId);
      const answer = str(args.answer);
      if (!taskId || !answer) return { output: "browser_task_answer: taskId and answer are required", exitCode: 2 };
      if (!ctx.browser) return { output: "browser_task_answer: browser runtime is unavailable", exitCode: 2 };
      const pending = ctx.browser.getPendingInteraction(taskId);
      if (!pending) return { output: "browser_task_answer: no pending interaction for this task", exitCode: 2 };
      if (pending.kind !== "question") {
        // Password / OTP mode fallback refusal — never accept secrets here.
        return {
          output: `browser_task_answer: refusing to answer a ${pending.kind} interaction via chat (use the Secure Store / verification card instead)`,
          exitCode: 2,
        };
      }
      ctx.browser.resolveInteraction(pending.id, `Answer: ${answer.slice(0, 150)}`);
      ctx.browser.updateTask(taskId, { status: "running", stepLabel: "Answer received" });
      const tp = ctx.browser.getTaskPayload(taskId);
      if (tp) ctx.browser.sseSend("browser_task_updated", { task: tp });
      return { output: "Answer submitted to the browser task.", exitCode: 0 };
    }
    default:
      return { output: `unknown tool: ${name}`, exitCode: 2 };
  }
}

async function allowVisit(ctx: ToolContext, title: string, description: string): Promise<boolean> {
  // Permission gate: visitWebsites (deny > ask > allow).
  const policy = ctx.db.getSetting("permissions.browser.visitWebsites") ?? "allow";
  if (policy === "deny") {
    return false;
  }
  if (policy === "ask") {
    const approvalId = uuid();
    const createdAt = nowIso();
    ctx.db.run(
      `INSERT INTO approvals (id, chat_id, tool_call_id, kind, title, description, risk_level, status, created_at)
       VALUES (?, ?, ?, 'browser_visit', ?, ?, 'medium', 'pending', ?)`,
      approvalId,
      ctx.chatId,
      ctx.toolCallId ?? null,
      title,
      description,
      createdAt,
    );
    ctx.db.signal("approvals", { id: approvalId, status: "pending" });
    if (ctx.toolCallId) {
      ctx.db.run(
        "UPDATE tool_calls SET status = 'awaiting_approval', approval_id = ?, updated_at = ? WHERE id = ?",
        approvalId,
        createdAt,
        ctx.toolCallId,
      );
    }
    ctx.emit?.("approval_required", {
      messageId: ctx.messageId,
      toolCallId: ctx.toolCallId,
      approval: {
        id: approvalId,
        chatId: ctx.chatId,
        toolCallId: ctx.toolCallId ?? null,
        kind: "browser_visit",
        title,
        description,
        riskLevel: "medium",
        status: "pending",
        createdAt,
      },
    });
    const decision = await waitForApproval(ctx, approvalId);
    if (decision !== "allow_once") {
      return false;
    }
  }
  return true;
}

async function waitForApproval(ctx: ToolContext, approvalId: string): Promise<"allow_once" | "denied" | "expired"> {
  const timeoutMs = ctx.config?.approvalTimeoutMs ?? 5 * 60 * 1000;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (ctx.signal?.aborted) return "denied";
    const row = ctx.db.get<{ status: string }>("SELECT status FROM approvals WHERE id = ?", approvalId);
    if (!row) return "denied";
    if (row.status === "allowed_once") return "allow_once";
    if (row.status === "denied") return "denied";
    await new Promise((r) => setTimeout(r, 400));
  }
  ctx.db.run(
    "UPDATE approvals SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'pending'",
    nowIso(),
    approvalId,
  );
  ctx.db.signal("approvals", { id: approvalId, status: "expired" });
  return "expired";
}
