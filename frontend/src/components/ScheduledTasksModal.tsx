import { useEffect, useState, type FormEvent } from "react";
import {
  Bell,
  Clock,
  Pause,
  Pencil,
  Play,
  Plus,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import type { ScheduledTask } from "../types/contracts";
import { formatRelativeAgo } from "../lib/format";

interface ScheduledTasksModalProps {
  open: boolean;
  initialShowCreate?: boolean;
  tasks: ScheduledTask[];
  onClose: () => void;
  onCreateTask: (payload: {
    title: string;
    prompt: string;
    cronExpr: string;
    status: "active" | "paused";
  }) => Promise<void>;
  onToggleTaskStatus: (task: ScheduledTask) => Promise<void>;
  onRunTaskNow: (taskId: string) => Promise<void>;
  onDeleteTask: (taskId: string) => Promise<void>;
  onDraftEditInChat: (task: ScheduledTask) => void;
}

export function ScheduledTasksModal({
  open,
  initialShowCreate = false,
  tasks,
  onClose,
  onCreateTask,
  onToggleTaskStatus,
  onRunTaskNow,
  onDeleteTask,
  onDraftEditInChat,
}: ScheduledTasksModalProps) {
  const [showCreate, setShowCreate] = useState(initialShowCreate);
  const [title, setTitle] = useState("");
  const [cronExpr, setCronExpr] = useState("0 9 * * *");
  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setShowCreate(initialShowCreate);
    }
  }, [open, initialShowCreate]);

  if (!open) return null;

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !prompt.trim() || !cronExpr.trim() || submitting)
      return;
    setSubmitting(true);
    try {
      await onCreateTask({
        title: title.trim(),
        prompt: prompt.trim(),
        cronExpr: cronExpr.trim(),
        status: "active",
      });
      setTitle("");
      setPrompt("");
      setCronExpr("0 9 * * *");
      setShowCreate(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-[min(640px,95vw)] max-h-[85dvh] rounded-[24px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="px-6 py-4 border-b border-[var(--fill-divider)] flex items-center justify-between">
          <div>
            <h2 className="text-[17px] font-semibold text-[var(--text-primary)]">
              Scheduled tasks
            </h2>
            <p className="text-[12.5px] text-[var(--text-secondary)]">
              Recurring background runs executed on muse&apos;s dedicated
              sandbox
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowCreate((v) => !v)}
              className="h-8 px-3.5 rounded-full bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] text-[13px] font-medium inline-flex items-center gap-1.5 hover:opacity-90 transition"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New task</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="w-8 h-8 rounded-full bg-[var(--bg-secondary)] flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-4">
          {showCreate && (
            <form
              onSubmit={handleCreate}
              className="rounded-[18px] bg-[var(--bg-secondary)] border border-[var(--fill-divider)] p-4 space-y-3"
            >
              <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                Create scheduled task
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[12px] text-[var(--text-secondary)] mb-1">
                    Task title
                  </label>
                  <input
                    type="text"
                    required
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="Daily workspace health check"
                    className="w-full h-9 px-3 rounded-[10px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] text-[13.5px] outline-none"
                  />
                </div>

                <div>
                  <label className="block text-[12px] text-[var(--text-secondary)] mb-1">
                    Schedule (cron or interval)
                  </label>
                  <input
                    type="text"
                    required
                    value={cronExpr}
                    onChange={(e) => setCronExpr(e.target.value)}
                    placeholder="0 9 * * * or every 30m"
                    className="w-full h-9 px-3 rounded-[10px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] font-mono text-[13px] outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[12px] text-[var(--text-secondary)] mb-1">
                  Agent prompt
                </label>
                <textarea
                  rows={2}
                  required
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder="Check disk space in /home/hatch and write a concise summary to MEMORY.md"
                  className="w-full p-3 rounded-[10px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] text-[13.5px] outline-none resize-none"
                />
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowCreate(false)}
                  className="h-8 px-3.5 rounded-full text-[13px] text-[var(--text-secondary)] hover:bg-black/5 dark:hover:bg-white/10"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="h-8 px-4 rounded-full bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] text-[13px] font-medium hover:opacity-90 disabled:opacity-40"
                >
                  {submitting ? "Creating..." : "Create task"}
                </button>
              </div>
            </form>
          )}

          {tasks.length === 0 ? (
            <div className="py-12 text-center text-[13.5px] text-[var(--text-tertiary)]">
              No scheduled tasks configured yet. Click{" "}
              <strong className="text-[var(--text-primary)]">New task</strong>{" "}
              or ask muse in chat to schedule one.
            </div>
          ) : (
            <div className="space-y-2.5">
              {tasks.map((task) => (
                <div
                  key={task.id}
                  className="rounded-[16px] bg-[var(--bg-secondary)] p-4 flex items-start justify-between gap-3"
                >
                  <div className="flex items-start gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-full bg-[var(--fill-primary)] border border-[var(--fill-divider)] flex items-center justify-center text-[var(--text-secondary)] shrink-0">
                      {task.cronExpr.includes("every") ? (
                        <Clock className="w-4 h-4" />
                      ) : (
                        <Bell className="w-4 h-4" />
                      )}
                    </div>

                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-[14px] font-semibold text-[var(--text-primary)]">
                          {task.title}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
                            task.status === "active"
                              ? "bg-emerald-500/15 text-[var(--text-success)]"
                              : "bg-black/5 dark:bg-white/10 text-[var(--text-secondary)]"
                          }`}
                        >
                          {task.status === "active" ? "Active" : "Paused"}
                        </span>
                        <span className="text-[12px] font-mono text-[var(--text-tertiary)]">
                          {task.cronExpr}
                        </span>
                      </div>

                      <div className="text-[13px] text-[var(--text-secondary)] mt-1 break-words">
                        {task.prompt}
                      </div>

                      {task.lastRunAt && (
                        <div className="text-[11.5px] text-[var(--text-tertiary)] mt-1">
                          Last run {formatRelativeAgo(task.lastRunAt)}
                          {task.lastRunSummary
                            ? ` · ${task.lastRunSummary}`
                            : ""}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      title={
                        task.status === "active" ? "Pause task" : "Resume task"
                      }
                      onClick={() => void onToggleTaskStatus(task)}
                      className="p-2 rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-primary)] transition"
                    >
                      {task.status === "active" ? (
                        <Pause className="w-4 h-4" />
                      ) : (
                        <Play className="w-4 h-4" />
                      )}
                    </button>

                    <button
                      type="button"
                      title="Run immediately"
                      disabled={runningId === task.id}
                      onClick={async () => {
                        setRunningId(task.id);
                        try {
                          await onRunTaskNow(task.id);
                        } finally {
                          setRunningId(null);
                        }
                      }}
                      className="p-2 rounded-full text-[var(--text-secondary)] hover:text-[var(--hatch-accent)] hover:bg-[var(--fill-primary)] transition"
                    >
                      <Zap className="w-4 h-4" />
                    </button>

                    <button
                      type="button"
                      title="Edit via chat message (Muse T1)"
                      onClick={() => {
                        onClose();
                        onDraftEditInChat(task);
                      }}
                      className="p-2 rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-primary)] transition"
                    >
                      <Pencil className="w-4 h-4" />
                    </button>

                    <button
                      type="button"
                      title="Delete task"
                      onClick={() => void onDeleteTask(task.id)}
                      className="p-2 rounded-full text-[var(--text-secondary)] hover:text-[var(--text-destructive)] hover:bg-[var(--fill-primary)] transition"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
