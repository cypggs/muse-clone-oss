// Lightweight scheduled task engine: scans active scheduled_tasks every 30s,
// supports `every Nm` / `every Nh` and standard 5-field cron, and triggers an
// independent background agent turn (writing activities + transcripts).

import type { AgentDeps } from "./agentLoop.js";
import { runTurn } from "./agentLoop.js";
import type { Db } from "./db.js";
import { nowIso } from "./db.js";

const TICK_MS = 30_000;

// ---------------------------------------------------------------------------
// Next-run computation
// ---------------------------------------------------------------------------

function matchField(field: string, value: number, min: number, max: number): boolean {
  for (const part of field.split(",")) {
    const p = part.trim();
    if (!p) continue;
    if (p === "*") return true;
    const stepMatch = p.match(/^(\*|\d+(?:-\d+)?)\/(\d+)$/);
    if (stepMatch) {
      const range = stepMatch[1] ?? "*";
      const step = Number(stepMatch[2]);
      let lo = min;
      let hi = max;
      if (range !== "*") {
        const m = range.match(/^(\d+)(?:-(\d+))?$/);
        if (!m) continue;
        lo = Number(m[1]);
        hi = Number(m[2] ?? m[1]);
      }
      if (value >= lo && value <= hi && (value - lo) % step === 0) return true;
      continue;
    }
    const rangeMatch = p.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      if (value >= Number(rangeMatch[1]) && value <= Number(rangeMatch[2])) return true;
      continue;
    }
    if (/^\d+$/.test(p) && Number(p) === value) return true;
  }
  return false;
}

/** Returns the next run Date after `from`, or null for an invalid expression. */
export function computeNextRun(cronExpr: string, from: Date): Date | null {
  const expr = cronExpr.trim().toLowerCase();
  const every = expr.match(/^every\s+(\d+)\s*([mh])$/);
  if (every) {
    const n = Number(every[1]);
    if (!Number.isFinite(n) || n <= 0) return null;
    const ms = every[2] === "m" ? n * 60_000 : n * 3_600_000;
    return new Date(from.getTime() + ms);
  }

  const fields = expr.split(/\s+/);
  if (fields.length !== 5) return null;
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string];
  if (fields.some((f) => !f)) return null;

  // cron day-of-week: 0 or 7 = Sunday; JS getDay(): 0 = Sunday
  const dowNorm = (d: number) => (d === 7 ? 0 : d);
  // cron fields are interpreted in UTC (deterministic across hosts)
  const probe = new Date(from.getTime());
  probe.setUTCSeconds(0, 0);
  probe.setUTCMinutes(probe.getUTCMinutes() + 1);
  const limit = from.getTime() + 366 * 24 * 3_600_000;
  while (probe.getTime() <= limit) {
    const ok =
      matchField(minF, probe.getUTCMinutes(), 0, 59) &&
      matchField(hourF, probe.getUTCHours(), 0, 23) &&
      matchField(domF, probe.getUTCDate(), 1, 31) &&
      matchField(monF, probe.getUTCMonth() + 1, 1, 12) &&
      matchField(dowF, dowNorm(probe.getUTCDay()), 0, 6);
    if (ok) return probe;
    probe.setUTCMinutes(probe.getUTCMinutes() + 1);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private db: Db,
    private deps: AgentDeps,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  refreshNextRun(taskId: string, cronExpr: string, from = new Date()): void {
    const next = computeNextRun(cronExpr, from);
    this.db.run("UPDATE scheduled_tasks SET next_run_at = ? WHERE id = ?", next?.toISOString() ?? null, taskId);
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const tasks = this.db.all<{ id: string; title: string; prompt: string; cron_expr: string; next_run_at: string | null; last_run_at: string | null }>(
        "SELECT id, title, prompt, cron_expr, next_run_at, last_run_at FROM scheduled_tasks WHERE status = 'active'",
      );
      const now = Date.now();
      for (const task of tasks) {
        const nextAt = task.next_run_at ? Date.parse(task.next_run_at) : NaN;
        if (!Number.isFinite(nextAt)) {
          this.refreshNextRun(task.id, task.cron_expr);
          continue;
        }
        if (now >= nextAt) {
          this.refreshNextRun(task.id, task.cron_expr, new Date());
          void this.runTask(task.id).catch(() => undefined);
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** Manual (`POST /api/tasks/:id/run`) or scheduled trigger. */
  async runTask(taskId: string): Promise<{ ok: boolean; summary?: string; error?: string }> {
    const task = this.db.get<{ id: string; title: string; prompt: string; status: string }>(
      "SELECT id, title, prompt, status FROM scheduled_tasks WHERE id = ?",
      taskId,
    );
    if (!task) return { ok: false, error: "task not found" };
    this.db.run("UPDATE scheduled_tasks SET last_run_at = ? WHERE id = ?", nowIso(), taskId);

    const chatId = this.mainChatId();
    const transcriptPath = `/home/hatch/agents/task-${task.id}/sessions/task-${task.id}.jsonl`;
    const result = await runTurn({
      chatId,
      deps: this.deps,
      persist: false,
      source: "cron",
      activityTitle: `Scheduled task: ${task.title}`,
      userContent: `[scheduled task] ${task.title}\n${task.prompt}`,
      transcriptPath,
    });

    const summary = result.error ?? result.text.slice(0, 300) ?? "";
    this.db.run(
      "UPDATE scheduled_tasks SET last_run_summary = ? WHERE id = ?",
      summary.slice(0, 500),
      taskId,
    );
    this.db.signal("scheduled_tasks", { id: taskId, action: "run", ok: !result.error });
    return result.error ? { ok: false, error: result.error } : { ok: true, summary };
  }

  private mainChatId(): string {
    const row = this.db.get<{ id: string }>("SELECT id FROM chats WHERE is_main = 1 LIMIT 1");
    if (!row) throw new Error("main chat missing");
    return row.id;
  }
}
