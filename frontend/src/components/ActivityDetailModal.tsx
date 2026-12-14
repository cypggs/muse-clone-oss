import { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Globe,
  Loader2,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import { extractHostnameSafe } from "../lib/browserEvents";
import { formatClockTime } from "../lib/format";
import type {
  ActivityRecord,
  BrowserInteraction,
  BrowserTask,
  BrowserTaskStep,
} from "../types/contracts";
import { MarkdownContent } from "./MarkdownContent";

interface ActivityDetailModalProps {
  open: boolean;
  activity: ActivityRecord | null;
  task: BrowserTask | null;
  isWindowOpen?: boolean;
  onClose: () => void;
  onOpenLiveView?: (windowId: string, taskId: string) => void;
}

function getStatusBadge(
  task: BrowserTask | null,
  activity: ActivityRecord | null
): { label: string; className: string } {
  const status = task?.status ?? activity?.status ?? "completed";
  if (status === "completed") {
    return {
      label: "Complete",
      className:
        "bg-emerald-500/15 text-[#16A34A] dark:text-emerald-400",
    };
  }
  if (status === "running" || status === "queued") {
    return {
      label: status === "queued" ? "Queued" : "Working",
      className: "bg-sky-500/15 text-[#0084FF] dark:text-sky-400",
    };
  }
  if (typeof status === "string" && status.startsWith("paused_")) {
    return {
      label: "Paused",
      className: "bg-amber-500/15 text-[#D97706] dark:text-amber-400",
    };
  }
  if (status === "cancelled") {
    return {
      label: "Cancelled",
      className:
        "bg-black/[0.06] dark:bg-white/[0.08] text-[var(--text-secondary)]",
    };
  }
  return {
    label: "Failed",
    className: "bg-red-500/15 text-[var(--text-destructive)]",
  };
}

function isObservationStep(action: string): boolean {
  const lower = action.toLowerCase();
  return (
    lower === "observe" ||
    lower === "navigate" ||
    lower === "extract_text" ||
    lower === "screenshot"
  );
}

export function ActivityDetailModal({
  open,
  activity,
  task,
  isWindowOpen = false,
  onClose,
  onOpenLiveView,
}: ActivityDetailModalProps) {
  const [detailTask, setDetailTask] = useState<BrowserTask | null>(task);
  const [steps, setSteps] = useState<BrowserTaskStep[]>(task?.steps ?? []);
  const [interactions, setInteractions] = useState<BrowserInteraction[]>([]);
  const [loading, setLoading] = useState(false);

  const resolvedTaskId =
    task?.id ||
    activity?.browserTaskId ||
    activity?.taskId ||
    (activity?.kind === "browser_task" ? activity.id : null) ||
    null;

  useEffect(() => {
    setDetailTask(task);
    setSteps(task?.steps ?? []);
    if (!task) {
      setInteractions([]);
    }
  }, [task, activity?.id]);

  useEffect(() => {
    if (!open || !resolvedTaskId) return;
    let cancelled = false;
    setLoading(true);
    api
      .getBrowserTask(resolvedTaskId)
      .then((res) => {
        if (cancelled) return;
        setDetailTask(res.task);
        setSteps(res.steps);
        setInteractions(res.interactions);
      })
      .catch(() => {
        // fallback to in-memory task data
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, resolvedTaskId, task?.version]);

  if (!open || (!activity && !detailTask)) return null;

  const activeTask = detailTask ?? task;
  const title =
    activeTask?.title?.trim() ||
    activity?.title?.trim() ||
    "Browser task details";

  const badge = getStatusBadge(activeTask, activity);

  const summaryText =
    activeTask?.summary?.trim() ||
    activity?.summary?.trim() ||
    (activeTask?.error
      ? `Task ended with error: ${activeTask.error}`
      : activeTask?.stepLabel?.trim() || activeTask?.goal?.trim() || "");

  const terminalStatus = activeTask?.status ?? activity?.status ?? "completed";
  const isTerminalDone = terminalStatus === "completed";
  const isTerminalError =
    terminalStatus === "failed" || terminalStatus === "error";
  const isTerminalCancelled = terminalStatus === "cancelled";

  const hostname = activeTask
    ? extractHostnameSafe(activeTask.hostname, activeTask.currentUrl)
    : "";

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-[min(860px,96vw)] h-[min(600px,88dvh)] rounded-[24px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-[0_24px_64px_rgba(0,0,0,0.2)] flex flex-col overflow-hidden"
      >
        {/* Top Header aligned to reference screenshot `10-activity-subagent-modal.png` */}
        <div className="px-6 pt-5 pb-4 border-b border-[var(--fill-divider)] flex items-start justify-between gap-4 shrink-0">
          <div className="min-w-0">
            <span
              className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11.5px] font-semibold ${badge.className}`}
            >
              {badge.label}
            </span>
            <h2 className="mt-2 text-[19px] font-semibold tracking-tight text-[var(--text-primary)] leading-snug">
              {title}
            </h2>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close activity detail"
            className="w-8 h-8 rounded-full bg-[var(--bg-secondary)] flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Split Body: Left SUBAGENT Timeline | Right Summary */}
        <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
          {/* Left Timeline Pane */}
          <div className="w-full md:w-[290px] max-h-[42%] md:max-h-none shrink-0 border-b md:border-b-0 md:border-r border-[var(--fill-divider)] overflow-y-auto p-4 space-y-3">
            {/* Top Main Lifecycle Milestones */}
            <div className="space-y-2">
              <div className="px-2.5 py-1 flex items-center gap-2.5 text-[13px] text-[var(--text-secondary)]">
                <span className="w-4 h-4 flex items-center justify-center shrink-0">
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--text-tertiary)]" />
                </span>
                <span>Started</span>
              </div>

              {activeTask && (
                <div className="px-2.5 py-1 flex items-start gap-2.5 text-[13px] text-[var(--text-secondary)] leading-snug">
                  <CheckCircle2 className="w-4 h-4 text-[var(--text-tertiary)] shrink-0 mt-0.5" />
                  <span>
                    Launched subagent to{" "}
                    {(activeTask.title || activeTask.goal || "browse page")
                      .charAt(0)
                      .toLowerCase() +
                      (
                        activeTask.title ||
                        activeTask.goal ||
                        "browse page"
                      ).slice(1)}
                  </span>
                </div>
              )}

              {/* Highlighted Current / Final Milestone Pill */}
              <div className="px-2.5 py-2 rounded-[10px] bg-[var(--bg-secondary)] flex items-center gap-2.5 text-[13px] font-medium text-[var(--text-primary)]">
                {isTerminalDone ? (
                  <span className="w-4 h-4 rounded-full bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] flex items-center justify-center shrink-0">
                    <CheckCircle2 className="w-3 h-3" />
                  </span>
                ) : isTerminalError ? (
                  <AlertCircle className="w-4 h-4 text-[var(--text-destructive)] shrink-0" />
                ) : isTerminalCancelled ? (
                  <AlertCircle className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
                ) : (
                  <Loader2 className="w-4 h-4 text-[#0084FF] animate-spin shrink-0" />
                )}
                <span>
                  {isTerminalDone
                    ? "Completed"
                    : isTerminalCancelled
                      ? "Cancelled"
                      : isTerminalError
                        ? "Failed"
                        : "In progress"}
                </span>
              </div>
            </div>

            {/* SUBAGENT 01 Step-by-Step Audit Trail */}
            {activeTask && (
              <>
                <div className="h-px bg-[var(--fill-divider)] my-2" />

                <div className="px-1 text-[11px] font-bold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                  SUBAGENT 01
                </div>

                {loading && steps.length === 0 ? (
                  <div className="py-4 flex items-center gap-2 px-2 text-[12.5px] text-[var(--text-tertiary)]">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Loading subagent steps...</span>
                  </div>
                ) : steps.length === 0 ? (
                  <div className="px-2 py-2 text-[12.5px] text-[var(--text-tertiary)]">
                    {activeTask.stepLabel || "No recorded steps yet."}
                  </div>
                ) : (
                  <div className="relative pl-1 space-y-3">
                    {steps.map((step, idx) => {
                      const isLast = idx === steps.length - 1;
                      const obs = isObservationStep(step.action);
                      return (
                        <div
                          key={step.id || `${step.stepIndex}-${idx}`}
                          className="relative flex items-start gap-2.5 text-[12.5px] leading-snug"
                        >
                          {!isLast && (
                            <span className="absolute left-[7.5px] top-5 bottom-[-12px] w-px bg-[var(--fill-divider)]" />
                          )}

                          <span className="mt-0.5 shrink-0 bg-[var(--fill-primary)] z-10">
                            {step.status === "running" ? (
                              <Loader2 className="w-4 h-4 text-[#0084FF] animate-spin" />
                            ) : step.status === "error" ? (
                              <AlertCircle className="w-4 h-4 text-[var(--text-destructive)]" />
                            ) : obs ? (
                              <Globe className="w-4 h-4 text-[var(--text-secondary)]" />
                            ) : (
                              <CheckCircle2 className="w-4 h-4 text-[var(--text-tertiary)]" />
                            )}
                          </span>

                          <div className="min-w-0 flex-1">
                            <div className="text-[var(--text-primary)] break-words">
                              {step.label}
                            </div>
                            {step.createdAt && (
                              <div className="text-[11px] text-[var(--text-tertiary)] mt-0.5">
                                {formatClockTime(step.createdAt)}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>

          {/* Right Summary Pane */}
          <div className="flex-1 min-w-0 overflow-y-auto p-6 space-y-5">
            <div>
              <h3 className="text-[16px] font-semibold text-[var(--text-primary)] mb-2.5">
                Summary
              </h3>
              {summaryText ? (
                <div className="text-[14px] text-[var(--text-primary)] leading-relaxed">
                  <MarkdownContent content={summaryText} />
                </div>
              ) : (
                <p className="text-[13.5px] text-[var(--text-tertiary)]">
                  No summary recorded yet.
                </p>
              )}
            </div>

            {activeTask?.goal && activeTask.goal !== summaryText && (
              <div className="rounded-[14px] bg-[var(--bg-secondary)] p-3.5 space-y-1">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">
                  Task Goal
                </div>
                <div className="text-[13px] text-[var(--text-secondary)] leading-relaxed">
                  {activeTask.goal}
                </div>
              </div>
            )}

            {interactions.length > 0 && (
              <div className="space-y-2">
                <div className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">
                  User Interactions
                </div>
                <div className="space-y-1.5">
                  {interactions.map((ix) => (
                    <div
                      key={ix.id}
                      className="rounded-[12px] border border-[var(--fill-divider)] px-3 py-2 flex items-center justify-between gap-2 text-[12.5px]"
                    >
                      <div className="min-w-0">
                        <span className="font-medium text-[var(--text-primary)]">
                          {ix.title || ix.kind}
                        </span>
                        {ix.answerSummary && (
                          <span className="text-[var(--text-secondary)] ml-2">
                            · {ix.answerSummary}
                          </span>
                        )}
                      </div>
                      <span className="text-[11px] uppercase font-semibold text-[var(--text-tertiary)] shrink-0">
                        {ix.status}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {activeTask && (hostname || isWindowOpen) && (
              <div className="pt-2 border-t border-[var(--fill-divider)] flex flex-wrap items-center justify-between gap-3">
                {hostname && hostname !== "about:blank" && (
                  <div className="text-[12.5px] font-mono text-[var(--text-secondary)] truncate">
                    {activeTask.currentUrl || hostname}
                  </div>
                )}

                {isWindowOpen && onOpenLiveView && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenLiveView(activeTask.windowId, activeTask.id);
                    }}
                    className="h-8 px-3.5 rounded-full bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] text-[12.5px] font-medium inline-flex items-center gap-1.5 hover:opacity-90 transition"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Open live browser</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
