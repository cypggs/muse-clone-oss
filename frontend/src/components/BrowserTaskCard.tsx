import { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Globe,
  ListTree,
  Loader2,
} from "lucide-react";
import { api } from "../lib/api";
import { extractHostnameSafe } from "../lib/browserEvents";
import type {
  BrowserTask,
  BrowserTaskStep,
  BrowserWindow,
} from "../types/contracts";

interface BrowserTaskCardProps {
  task: BrowserTask;
  window?: BrowserWindow | null;
  onOpenLiveView: (windowId: string, taskId: string) => void;
  onOpenTaskDetail?: (task: BrowserTask) => void;
}

export function BrowserTaskCard({
  task,
  window: browserWindow,
  onOpenLiveView,
  onOpenTaskDetail,
}: BrowserTaskCardProps) {
  const [failedThumbKey, setFailedThumbKey] = useState<string | null>(null);
  const [loadedThumbKey, setLoadedThumbKey] = useState<string | null>(null);
  const [stepsOpen, setStepsOpen] = useState(false);
  const [fetchedSteps, setFetchedSteps] = useState<BrowserTaskStep[] | null>(
    null
  );
  const [loadingSteps, setLoadingSteps] = useState(false);

  const isUserControlling =
    browserWindow?.controller === "user" &&
    task.status !== "completed" &&
    task.status !== "cancelled" &&
    task.status !== "failed";

  const isActiveWorking =
    !isUserControlling &&
    (task.status === "queued" || task.status === "running");

  const isActionNeededPause =
    task.status === "paused_login" ||
    task.status === "paused_otp" ||
    task.status === "paused_captcha" ||
    task.status === "paused_question";

  const isTakeoverPause =
    isUserControlling || task.status === "paused_takeover";

  const isCompleted = task.status === "completed";
  const isCancelled = task.status === "cancelled";
  const isFailed = task.status === "failed";

  // Dynamic badge theme matching reference screenshots 02 & 05
  let badgeClass =
    "bg-[#DDF0FF] dark:bg-sky-500/20 text-[#0084FF] dark:text-sky-400";
  if (isTakeoverPause) {
    badgeClass =
      "bg-[var(--fill-primary)] text-[#686A6E] dark:text-[#A1A4A8] border border-black/[0.04] dark:border-white/[0.06]";
  } else if (isActionNeededPause) {
    badgeClass =
      "bg-amber-500/15 text-[#D97706] dark:text-amber-400";
  } else if (isCompleted) {
    badgeClass =
      "bg-emerald-500/15 text-[#16A34A] dark:text-emerald-400";
  } else if (isCancelled) {
    badgeClass =
      "bg-black/[0.06] dark:bg-white/[0.08] text-[var(--text-secondary)]";
  } else if (isFailed) {
    badgeClass =
      "bg-red-500/15 text-[var(--text-destructive)]";
  }

  // Dynamic subtitle matching reference screenshots 02 & 05
  let subtitle = "Working";
  if (isTakeoverPause) {
    subtitle = "Paused";
  } else if (isActionNeededPause) {
    subtitle =
      task.stepLabel && task.stepLabel.toLowerCase() !== "working"
        ? `Action needed · ${task.stepLabel}`
        : "Action needed";
  } else if (isActiveWorking) {
    subtitle =
      task.stepLabel?.trim() ||
      (task.status === "queued" ? "Queued" : "Working");
  } else if (isCompleted) {
    subtitle = task.title?.trim()
      ? `Completed · ${task.title.trim()}`
      : "Completed";
  } else if (isCancelled) {
    subtitle = "Cancelled";
  } else if (isFailed) {
    const explanation: Record<string, string> = {
      write_unknown: "提交结果待核对，请勿重复提交",
      duplicate_draft: "已阻止重复写入",
      draft_conflict: "请核对输入框中的草稿",
      origin_changed: "站点已变化，已停止填写",
      no_progress: "页面无变化，请接管检查",
      step_limit: "已达到操作步数上限",
      repeated_action: "已停止重复操作",
      unverified_result: "未能核实结果",
      model_timeout: "模型响应超时",
      browser_unavailable: "浏览器服务暂不可用",
    };
    subtitle = task.error ? explanation[task.error] ?? `Failed · ${task.error}` : "Failed";
  }

  const displayHost = extractHostnameSafe(
    browserWindow?.hostname || task.hostname,
    browserWindow?.currentUrl || task.currentUrl
  );

  const thumbKey = `${task.windowId}:${task.thumbnailVersion ?? 0}`;
  const thumbUrl = task.windowId
    ? api.getBrowserWindowThumbnailUrl(task.windowId, task.thumbnailVersion)
    : "";
  const showThumbImg = Boolean(thumbUrl) && failedThumbKey !== thumbKey;
  const thumbLoaded = loadedThumbKey === thumbKey;

  const stepsList = task.steps && task.steps.length > 0 ? task.steps : fetchedSteps;

  useEffect(() => {
    if (!stepsOpen) return;
    if (task.steps && task.steps.length > 0) return;
    let cancelled = false;
    setLoadingSteps(true);
    api
      .getBrowserTask(task.id)
      .then((res) => {
        if (!cancelled) setFetchedSteps(res.steps);
      })
      .catch(() => {
        if (!cancelled) setFetchedSteps([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingSteps(false);
      });
    return () => {
      cancelled = true;
    };
  }, [stepsOpen, task.id, task.version, task.steps]);

  const primaryBtnLabel =
    isCompleted || isCancelled || isFailed ? "Open preview" : "Open browser";

  return (
    <div className="w-[316px] max-w-full rounded-[20px] p-4 bg-[var(--hatch-agent-bubble-bg)] text-[var(--text-primary)] select-none">
      {/* Top 40x40 Globe Badge + Title + Dynamic Status Subtitle */}
      <div className="flex items-center justify-between gap-2.5">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <div
            className={`w-10 h-10 rounded-[10px] flex items-center justify-center shrink-0 transition-colors ${badgeClass}`}
          >
            <Globe className="w-[21px] h-[21px]" strokeWidth={1.9} />
          </div>

          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold leading-tight text-[var(--text-primary)]">
              Browser
            </div>
            <div
              title={subtitle}
              className="text-[12.5px] leading-snug text-[var(--text-secondary)] truncate mt-0.5"
            >
              {subtitle}
            </div>
          </div>
        </div>

        {/* Compact Steps Summary Toggle */}
        <button
          type="button"
          onClick={() => setStepsOpen((v) => !v)}
          title={stepsOpen ? "Hide task steps" : "View task steps summary"}
          aria-label="Toggle task steps summary"
          className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-black/[0.05] dark:hover:bg-white/[0.08] transition shrink-0"
        >
          {stepsOpen ? (
            <ChevronUp className="w-4 h-4" />
          ) : (
            <ChevronDown className="w-4 h-4" />
          )}
        </button>
      </div>

      {/* Center 284x178 (16:10) Clickable Rounded Preview Thumbnail */}
      <button
        type="button"
        onClick={() => onOpenLiveView(task.windowId, task.id)}
        title={`${primaryBtnLabel} (${displayHost})`}
        className="mt-3 w-full aspect-[284/178] rounded-[12px] overflow-hidden border border-black/[0.07] dark:border-white/[0.09] bg-[var(--fill-primary)] relative block text-left group focus:outline-none focus:ring-2 focus:ring-[var(--hatch-accent)]"
      >
        {showThumbImg && (
          <img
            key={thumbKey}
            src={thumbUrl}
            alt={`Browser preview for ${displayHost}`}
            onLoad={() => setLoadedThumbKey(thumbKey)}
            onError={() => setFailedThumbKey(thumbKey)}
            className={`w-full h-full object-cover object-top transition-opacity duration-200 ${
              thumbLoaded ? "opacity-100" : "opacity-0"
            }`}
          />
        )}

        {/* Elegant Skeleton / Placeholder when no thumbnail saved yet or loading */}
        {(!showThumbImg || !thumbLoaded) && (
          <div className="absolute inset-0 flex flex-col bg-[var(--fill-primary)]">
            {/* Mini Browser Chrome Bar */}
            <div className="h-6 px-2.5 border-b border-[var(--fill-divider)] bg-[var(--bg-secondary)] flex items-center gap-1.5 shrink-0">
              <span className="w-2 h-2 rounded-full bg-black/15 dark:bg-white/20" />
              <span className="w-2 h-2 rounded-full bg-black/15 dark:bg-white/20" />
              <span className="w-2 h-2 rounded-full bg-black/15 dark:bg-white/20" />
              <div className="ml-1.5 flex-1 h-3.5 px-2 rounded-full bg-[var(--fill-primary)] flex items-center text-[10px] font-mono text-[var(--text-tertiary)] truncate">
                {displayHost !== "about:blank" ? displayHost : "browser"}
              </div>
            </div>

            {/* Wireframe Body */}
            <div className="flex-1 p-3.5 flex flex-col justify-between">
              <div className="space-y-2">
                <div
                  className={`h-2.5 w-2/5 rounded-full bg-black/[0.07] dark:bg-white/[0.08] ${
                    isActiveWorking ? "animate-pulse" : ""
                  }`}
                />
                <div
                  className={`h-2 w-4/5 rounded-full bg-black/[0.05] dark:bg-white/[0.06] ${
                    isActiveWorking ? "animate-pulse" : ""
                  }`}
                />
                <div
                  className={`h-2 w-3/5 rounded-full bg-black/[0.05] dark:bg-white/[0.06] ${
                    isActiveWorking ? "animate-pulse" : ""
                  }`}
                />
              </div>

              <div className="flex items-center justify-between text-[11px] text-[var(--text-tertiary)]">
                <span className="truncate font-mono">
                  {displayHost !== "about:blank"
                    ? displayHost
                    : task.title || "Browser session"}
                </span>
                {isActiveWorking && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0084FF] shrink-0" />
                )}
              </div>
            </div>
          </div>
        )}

        {/* Subtle Hover Overlay */}
        <div className="absolute inset-0 bg-black/0 group-hover:bg-black/[0.04] dark:group-hover:bg-white/[0.04] transition-colors pointer-events-none" />
      </button>

      {/* Expandable Steps Summary Drawer */}
      {stepsOpen && (
        <div className="mt-2.5 rounded-[12px] bg-[var(--fill-primary)]/80 border border-[var(--fill-divider)] p-2.5 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-tertiary)] px-0.5">
            <span>SUBAGENT STEPS</span>
            {onOpenTaskDetail && (
              <button
                type="button"
                onClick={() => onOpenTaskDetail(task)}
                className="inline-flex items-center gap-1 text-[var(--hatch-accent)] hover:underline"
              >
                <ListTree className="w-3 h-3" />
                <span>Details</span>
              </button>
            )}
          </div>

          {loadingSteps ? (
            <div className="py-2 flex items-center justify-center gap-1.5 text-[12px] text-[var(--text-tertiary)]">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>Loading steps...</span>
            </div>
          ) : stepsList && stepsList.length > 0 ? (
            <div className="max-h-36 overflow-y-auto space-y-1 pr-1">
              {stepsList.slice(-8).map((step) => (
                <div
                  key={step.id || `${step.stepIndex}-${step.label}`}
                  className="flex items-start gap-2 text-[12px] leading-snug"
                >
                  {step.status === "running" ? (
                    <Loader2 className="w-3.5 h-3.5 text-[#0084FF] animate-spin shrink-0 mt-0.5" />
                  ) : step.status === "error" ? (
                    <AlertCircle className="w-3.5 h-3.5 text-[var(--text-destructive)] shrink-0 mt-0.5" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0 mt-0.5" />
                  )}
                  <span className="text-[var(--text-secondary)] break-words">
                    {step.label}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-[12px] text-[var(--text-secondary)] px-0.5 leading-snug">
              {task.summary || task.stepLabel || task.goal}
            </div>
          )}
        </div>
      )}

      {/* Bottom Full-Width White/Elevated Pill Button */}
      <button
        type="button"
        onClick={() => onOpenLiveView(task.windowId, task.id)}
        className="mt-3 w-full h-9 rounded-full bg-[var(--fill-primary)] hover:opacity-90 active:scale-[0.99] shadow-[0_1px_2px_rgba(0,0,0,0.04)] border border-black/[0.04] dark:border-white/[0.06] text-[13.5px] font-semibold text-[var(--text-primary)] flex items-center justify-center transition"
      >
        {primaryBtnLabel}
      </button>
    </div>
  );
}
