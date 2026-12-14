import { useMemo, useState } from "react";
import {
  AlertCircle,
  Bell,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Command,
  Download,
  FileText,
  Fingerprint,
  Globe,
  Heart,
  KeyRound,
  List,
  Loader2,
  MonitorPlay,
  Pause,
  Pencil,
  Play,
  Plus,
  ShieldCheck,
  Terminal,
  X,
  Zap,
} from "lucide-react";
import type {
  ActivityRecord,
  AgentStatusResponse,
  ApprovalRecord,
  BrowserTask,
  BrowserWindow,
  MemoryFile,
  MemoryFileName,
  ScheduledTask,
} from "../types/contracts";
import { extractHostnameSafe } from "../lib/browserEvents";
import {
  formatBytes,
  formatCardDate,
  formatClockTime,
  formatRelativeAgo,
  groupActivitiesByDay,
} from "../lib/format";
import { MuseAvatar } from "./MuseAvatar";

export type RightPanelTab = "activity" | "approvals" | "identity";

interface RightAgentPanelProps {
  open: boolean;
  activeTab: RightPanelTab;
  agentStatus: AgentStatusResponse | null;
  activities: ActivityRecord[];
  approvals: ApprovalRecord[];
  tasks: ScheduledTask[];
  memoryFiles: MemoryFile[];
  browserTasks: BrowserTask[];
  browserWindows: BrowserWindow[];
  onTabChange: (tab: RightPanelTab) => void;
  onClose: () => void;
  onDraftInChat: (draftText: string) => void;
  onSelectChat: (chatId: string) => void;
  onDecideApproval: (
    approvalId: string,
    decision: "allow_once" | "deny"
  ) => Promise<void>;
  onToggleTaskStatus: (task: ScheduledTask) => Promise<void>;
  onRunTaskNow: (taskId: string) => Promise<void>;
  onOpenTasksModal: (openCreate?: boolean) => void;
  onOpenMemoryEditor: (filename: MemoryFileName) => void;
  onUpdateAgentIdentity: (payload: {
    name?: string;
    avatarPreset?: string;
  }) => Promise<void>;
  onOpenActivityDetail: (
    activity: ActivityRecord,
    matchedTask: BrowserTask | null
  ) => void;
  onOpenLiveView: (windowId?: string) => void;
}

const AVATAR_PRESETS = [
  { id: "muse-default", label: "Slate" },
  { id: "muse-terracotta", label: "Clay" },
  { id: "muse-sage", label: "Sage" },
  { id: "muse-cobalt", label: "Cobalt" },
];

function getApprovalIcon(kind: ApprovalRecord["kind"]) {
  if (kind === "shell_command") return Terminal;
  if (kind === "file_write") return FileText;
  if (kind === "credential_use") return KeyRound;
  if (kind === "browser_download") return Download;
  return Globe;
}

function formatApprovalDecisionStatus(status: ApprovalRecord["status"]): string {
  if (status === "allowed_once") return "Allowed once";
  if (status === "denied") return "Denied";
  if (status === "expired") return "Expired";
  return "Pending";
}

function matchBrowserTaskForActivity(
  act: ActivityRecord,
  browserTasks: BrowserTask[]
): { isBrowser: boolean; matchedTask: BrowserTask | null } {
  const directId = act.browserTaskId || act.taskId;
  if (directId) {
    const exact = browserTasks.find((t) => t.id === directId) ?? null;
    return { isBrowser: true, matchedTask: exact };
  }

  const byId = browserTasks.find((t) => t.id === act.id);
  if (byId) {
    return { isBrowser: true, matchedTask: byId };
  }

  const normTitle = act.title.trim().toLowerCase();
  const actTs = Date.parse(act.createdAt);

  for (const t of browserTasks) {
    const taskTitle = t.title.trim().toLowerCase();
    if (taskTitle && (normTitle === taskTitle || normTitle.includes(taskTitle))) {
      const taskTs = Date.parse(t.createdAt);
      if (
        Number.isNaN(actTs) ||
        Number.isNaN(taskTs) ||
        Math.abs(actTs - taskTs) < 2 * 60 * 60 * 1000
      ) {
        return { isBrowser: true, matchedTask: t };
      }
    }
  }

  const kindLower = (act.kind || "").toLowerCase();
  const textCombined = `${act.title} ${act.summary}`.toLowerCase();
  const looksLikeBrowser =
    kindLower.includes("browser") ||
    /\b(browser|browsing|subagent|website|live view|takeover|https?:\/\/)\b/.test(
      textCombined
    );

  if (looksLikeBrowser) {
    // Best-effort match to closest browser task in the same chat
    const sameChatTasks = browserTasks.filter(
      (t) => !act.chatId || t.chatId === act.chatId
    );
    let closest: BrowserTask | null = null;
    let bestDiff = Number.POSITIVE_INFINITY;
    for (const t of sameChatTasks) {
      const diff = Math.abs(Date.parse(t.updatedAt) - actTs);
      if (!Number.isNaN(diff) && diff < 15 * 60 * 1000 && diff < bestDiff) {
        bestDiff = diff;
        closest = t;
      }
    }
    return { isBrowser: true, matchedTask: closest };
  }

  return { isBrowser: false, matchedTask: null };
}

export function RightAgentPanel({
  open,
  activeTab,
  agentStatus,
  activities,
  approvals,
  tasks,
  memoryFiles,
  browserTasks,
  browserWindows,
  onTabChange,
  onClose,
  onDraftInChat,
  onSelectChat,
  onDecideApproval,
  onToggleTaskStatus,
  onRunTaskNow,
  onOpenTasksModal,
  onOpenMemoryEditor,
  onUpdateAgentIdentity,
  onOpenActivityDetail,
  onOpenLiveView,
}: RightAgentPanelProps) {
  const [tasksExpanded, setTasksExpanded] = useState(true);
  const [collapsedDays, setCollapsedDays] = useState<Record<string, boolean>>(
    {}
  );
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [runningTaskId, setRunningTaskId] = useState<string | null>(null);

  // Quick inline Identity editor
  const [editingIdentity, setEditingIdentity] = useState(false);
  const [nameInput, setNameInput] = useState("");
  const [presetInput, setPresetInput] = useState("muse-default");
  const [savingIdentity, setSavingIdentity] = useState(false);

  const agentName = agentStatus?.agent?.name || "muse";
  const agentPreset = agentStatus?.agent?.avatarPreset || "muse-default";
  const connStatus =
    agentStatus?.sandbox?.ready === false
      ? "disconnected"
      : agentStatus?.agent?.status || "connected";

  const openWindows = useMemo(
    () => browserWindows.filter((w) => w.status === "open"),
    [browserWindows]
  );

  // Active running/queued/paused browser task for live avatar status indicator
  const activeBrowserTask = useMemo(() => {
    const active = browserTasks.filter(
      (t) =>
        t.status === "running" ||
        t.status === "queued" ||
        t.status.startsWith("paused_")
    );
    if (active.length === 0) return null;
    active.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return active[0];
  }, [browserTasks]);

  const activeBrowsingState = useMemo((): {
    mode: "working" | "paused";
    label: string;
  } | null => {
    if (!activeBrowserTask) return null;
    const matchedWin = openWindows.find(
      (w) => w.id === activeBrowserTask.windowId
    );
    const host = extractHostnameSafe(
      matchedWin?.hostname || activeBrowserTask.hostname,
      matchedWin?.currentUrl || activeBrowserTask.currentUrl
    );
    const isPaused =
      matchedWin?.controller === "user" ||
      activeBrowserTask.status.startsWith("paused_");

    if (isPaused) {
      return {
        mode: "paused",
        label:
          host && host !== "about:blank"
            ? `Paused · ${host}`
            : activeBrowserTask.title || "Browser task paused",
      };
    }

    return {
      mode: "working",
      label:
        host && host !== "about:blank"
          ? `Browsing ${host}`
          : activeBrowserTask.title || "Working in browser",
    };
  }, [activeBrowserTask, openWindows]);

  const pendingApprovals = useMemo(
    () => approvals.filter((a) => a.status === "pending"),
    [approvals]
  );
  const historyApprovals = useMemo(
    () => approvals.filter((a) => a.status !== "pending"),
    [approvals]
  );
  const groupedActivities = useMemo(
    () => groupActivitiesByDay(activities),
    [activities]
  );

  const memoryMap = useMemo(() => {
    const m = new Map<MemoryFileName, MemoryFile>();
    for (const f of memoryFiles) {
      m.set(f.name, f);
    }
    return m;
  }, [memoryFiles]);

  const handleDecision = async (
    id: string,
    decision: "allow_once" | "deny"
  ) => {
    if (decidingId) return;
    setDecidingId(id);
    try {
      await onDecideApproval(id, decision);
    } finally {
      setDecidingId(null);
    }
  };

  const handleSaveIdentity = async () => {
    setSavingIdentity(true);
    try {
      await onUpdateAgentIdentity({
        name: nameInput.trim() || agentName,
        avatarPreset: presetInput,
      });
      setEditingIdentity(false);
    } finally {
      setSavingIdentity(false);
    }
  };

  const panelBody = (
    <div className="w-[316px] h-full bg-[var(--bg-primary)] border-l border-[var(--fill-divider)] flex flex-col relative select-none">
      {/* Top-Right Close Button */}
      <button
        type="button"
        onClick={onClose}
        title="Close panel"
        aria-label="Close panel"
        className="absolute top-3.5 right-3.5 w-7 h-7 rounded-full flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] transition z-10"
      >
        <X className="w-4 h-4" />
      </button>

      {/* Agent Profile Header matching screenshots 01 / 02 / 09 */}
      <div className="pt-7 pb-3 px-4 flex flex-col items-center">
        <MuseAvatar
          size={94}
          preset={agentPreset}
          onEditClick={() => onDraftInChat("Change your name or avatar to ")}
        />

        <div className="mt-3 text-[18px] font-semibold tracking-tight text-[var(--text-primary)]">
          {agentName}
        </div>

        {activeBrowsingState ? (
          <button
            type="button"
            onClick={() => onOpenLiveView(activeBrowserTask?.windowId)}
            title="Click to open live browser view"
            className="mt-1 max-w-[260px] px-2.5 py-0.5 rounded-full hover:bg-[var(--fill-secondary-elevated)] flex items-center gap-1.5 text-[13px] text-[var(--text-secondary)] transition"
          >
            {activeBrowsingState.mode === "working" ? (
              <>
                <span className="w-2 h-2 rounded-full bg-[#0084FF] animate-pulse shrink-0" />
                <Command className="w-3.5 h-3.5 text-[#0084FF] shrink-0" />
              </>
            ) : (
              <Pause className="w-3.5 h-3.5 text-amber-500 shrink-0" />
            )}
            <span className="truncate">{activeBrowsingState.label}</span>
          </button>
        ) : (
          <div className="mt-1 flex items-center gap-1.5 text-[13.5px] text-[var(--text-secondary)]">
            {connStatus === "connected" ? (
              <>
                <span className="w-4 h-4 rounded-full bg-[#16A34A] flex items-center justify-center">
                  <Zap className="w-2.5 h-2.5 text-white fill-white" />
                </span>
                <span>Connected</span>
              </>
            ) : connStatus === "reconnecting" ? (
              <>
                <span className="w-4 h-4 rounded-full bg-amber-500 flex items-center justify-center">
                  <Loader2 className="w-2.5 h-2.5 text-white animate-spin" />
                </span>
                <span>Reconnecting...</span>
              </>
            ) : (
              <>
                <span className="w-4 h-4 rounded-full bg-red-500 flex items-center justify-center">
                  <AlertCircle className="w-2.5 h-2.5 text-white" />
                </span>
                <span>Disconnected</span>
              </>
            )}
          </div>
        )}

        {/* Quick Live Browser Pill when open browser windows are standing by */}
        {openWindows.length > 0 && (
          <button
            type="button"
            onClick={() => onOpenLiveView(openWindows[0].id)}
            className="mt-2 h-7 px-3 rounded-full bg-[var(--bg-secondary)] hover:bg-[var(--fill-secondary-elevated-hover)] border border-[var(--fill-divider)] text-[12px] font-medium text-[var(--text-primary)] inline-flex items-center gap-1.5 transition"
          >
            <MonitorPlay className="w-3.5 h-3.5 text-[#0084FF]" />
            <span>
              Live browser ({openWindows.length}{" "}
              {openWindows.length === 1 ? "window" : "windows"})
            </span>
          </button>
        )}
      </div>

      {/* 3-Segment Rounded Pill Tab Switcher */}
      <div className="mx-4 my-2 p-1 rounded-full bg-[#EFEFF1] dark:bg-[#252629] grid grid-cols-3">
        <button
          type="button"
          onClick={() => onTabChange("activity")}
          title="Activity & Scheduled tasks"
          aria-label="Activity"
          className={`h-8 rounded-full flex items-center justify-center transition ${
            activeTab === "activity"
              ? "bg-[var(--fill-primary)] text-[var(--text-primary)] shadow-[0_1px_4px_rgba(0,0,0,0.08)]"
              : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          }`}
        >
          <List className="w-4 h-4" />
        </button>

        <button
          type="button"
          onClick={() => onTabChange("approvals")}
          title="Approvals"
          aria-label="Approvals"
          className={`h-8 rounded-full flex items-center justify-center gap-1 transition relative ${
            activeTab === "approvals"
              ? "bg-[var(--fill-primary)] text-[var(--text-primary)] shadow-[0_1px_4px_rgba(0,0,0,0.08)]"
              : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          }`}
        >
          <ShieldCheck className="w-4 h-4" />
          {pendingApprovals.length > 0 && (
            <span className="px-1.5 min-w-[17px] h-[17px] rounded-full bg-[var(--card-soul-bg)] text-white text-[10px] font-semibold flex items-center justify-center">
              {pendingApprovals.length}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => onTabChange("identity")}
          title="Identity & Memory"
          aria-label="Identity"
          className={`h-8 rounded-full flex items-center justify-center transition ${
            activeTab === "identity"
              ? "bg-[var(--fill-primary)] text-[var(--text-primary)] shadow-[0_1px_4px_rgba(0,0,0,0.08)]"
              : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          }`}
        >
          <Fingerprint className="w-4 h-4" />
        </button>
      </div>

      {/* Tab Content Area */}
      <div className="flex-1 overflow-y-auto pb-6">
        {/* TAB 1: ACTIVITY & SCHEDULED TASKS */}
        {activeTab === "activity" && (
          <div>
            {/* Collapsible Scheduled Tasks Section */}
            <div className="px-4 pt-2 pb-1 flex items-center justify-between">
              <button
                type="button"
                onClick={() => setTasksExpanded((v) => !v)}
                className="flex items-center gap-1.5 text-[14px] font-semibold text-[var(--text-primary)]"
              >
                <span>
                  {tasks.length} scheduled{" "}
                  {tasks.length === 1 ? "task" : "tasks"}
                </span>
              </button>

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => onOpenTasksModal(true)}
                  title="New scheduled task"
                  className="w-6 h-6 rounded-full flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] transition"
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setTasksExpanded((v) => !v)}
                  className="w-6 h-6 rounded-full flex items-center justify-center text-[var(--text-secondary)]"
                >
                  {tasksExpanded ? (
                    <ChevronDown className="w-4 h-4" />
                  ) : (
                    <ChevronRight className="w-4 h-4" />
                  )}
                </button>
              </div>
            </div>

            {tasksExpanded && (
              <div className="pb-2">
                {tasks.length === 0 ? (
                  <div className="px-4 py-2.5 text-[12.5px] text-[var(--text-tertiary)]">
                    No scheduled tasks yet.{" "}
                    <button
                      type="button"
                      onClick={() => onOpenTasksModal(true)}
                      className="text-[var(--text-primary)] font-medium hover:underline"
                    >
                      Create one
                    </button>
                  </div>
                ) : (
                  <>
                    {tasks.slice(0, 3).map((task) => (
                      <div
                        key={task.id}
                        className="group px-4 py-2.5 flex items-start gap-3 hover:bg-[var(--fill-secondary-elevated)] transition"
                      >
                        <div className="w-8 h-8 rounded-full bg-[#F2F3F5] dark:bg-[#27282B] flex items-center justify-center text-[var(--text-secondary)] shrink-0 mt-0.5">
                          {task.cronExpr.includes("every") ? (
                            <Clock className="w-4 h-4" />
                          ) : (
                            <Bell className="w-4 h-4" />
                          )}
                        </div>

                        <div className="flex-1 min-w-0">
                          <div className="text-[13.5px] text-[var(--text-primary)] leading-snug truncate">
                            {task.title}
                          </div>
                          <div className="text-[12px] text-[var(--text-secondary)] mt-0.5 truncate">
                            {task.status === "active"
                              ? `Active · ${task.cronExpr}`
                              : "Paused"}
                          </div>
                        </div>

                        <div className="hidden group-hover:flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            title={
                              task.status === "active"
                                ? "Pause task"
                                : "Resume task"
                            }
                            onClick={() => void onToggleTaskStatus(task)}
                            className="p-1.5 rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-black/5 dark:hover:bg-white/10"
                          >
                            {task.status === "active" ? (
                              <Pause className="w-3.5 h-3.5" />
                            ) : (
                              <Play className="w-3.5 h-3.5" />
                            )}
                          </button>

                          <button
                            type="button"
                            title="Run task now"
                            disabled={runningTaskId === task.id}
                            onClick={async () => {
                              setRunningTaskId(task.id);
                              try {
                                await onRunTaskNow(task.id);
                              } finally {
                                setRunningTaskId(null);
                              }
                            }}
                            className="p-1.5 rounded-full text-[var(--text-secondary)] hover:text-[var(--hatch-accent)] hover:bg-black/5 dark:hover:bg-white/10"
                          >
                            <Zap className="w-3.5 h-3.5" />
                          </button>

                          <button
                            type="button"
                            title="Edit in chat"
                            onClick={() =>
                              onDraftInChat(
                                `Update scheduled task "${task.title}" to `
                              )
                            }
                            className="p-1.5 rounded-full text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-black/5 dark:hover:bg-white/10"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}

                    <button
                      type="button"
                      onClick={() => onOpenTasksModal(false)}
                      className="w-full py-2 text-center text-[13px] font-medium text-[var(--text-primary)] hover:underline"
                    >
                      See all scheduled tasks
                    </button>
                  </>
                )}
              </div>
            )}

            {/* Date-Grouped Recent Activity Feed */}
            <div className="mt-2">
              {groupedActivities.length === 0 ? (
                <div className="px-4 py-6 text-[12.5px] text-[var(--text-tertiary)] text-center">
                  Recent agent actions and tool executions will appear here.
                </div>
              ) : (
                groupedActivities.map((group) => {
                  const collapsed = Boolean(collapsedDays[group.label]);
                  return (
                    <div key={group.label} className="mb-2">
                      <button
                        type="button"
                        onClick={() =>
                          setCollapsedDays((prev) => ({
                            ...prev,
                            [group.label]: !prev[group.label],
                          }))
                        }
                        className="w-full px-4 py-2 flex items-center justify-between text-[14px] font-semibold text-[var(--text-primary)]"
                      >
                        <span>{group.label}</span>
                        {collapsed ? (
                          <ChevronRight className="w-4 h-4 text-[var(--text-secondary)]" />
                        ) : (
                          <ChevronDown className="w-4 h-4 text-[var(--text-secondary)]" />
                        )}
                      </button>

                      {!collapsed &&
                        group.items.map((act) => {
                          const { isBrowser, matchedTask } =
                            matchBrowserTaskForActivity(act, browserTasks);

                          return (
                            <div
                              key={act.id}
                              onClick={() => {
                                if (isBrowser || matchedTask) {
                                  onOpenActivityDetail(act, matchedTask);
                                } else if (act.chatId) {
                                  onSelectChat(act.chatId);
                                } else {
                                  onOpenActivityDetail(act, null);
                                }
                              }}
                              className="px-4 py-2.5 flex items-start gap-3 cursor-pointer hover:bg-[var(--fill-secondary-elevated)] transition"
                            >
                              <div className="w-8 h-8 rounded-full bg-[#F2F3F5] dark:bg-[#27282B] flex items-center justify-center shrink-0 mt-0.5">
                                {isBrowser ? (
                                  act.status === "running" ? (
                                    <Globe className="w-4 h-4 text-[#0084FF] animate-pulse" />
                                  ) : act.status === "error" ? (
                                    <Globe className="w-4 h-4 text-[var(--text-destructive)]" />
                                  ) : (
                                    <Globe className="w-4 h-4 text-[var(--text-secondary)]" />
                                  )
                                ) : act.status === "running" ? (
                                  <Loader2 className="w-4 h-4 text-[var(--hatch-accent)] animate-spin" />
                                ) : act.status === "error" ? (
                                  <AlertCircle className="w-4 h-4 text-[var(--text-destructive)]" />
                                ) : (
                                  <CheckCircle2 className="w-4 h-4 text-[var(--text-secondary)]" />
                                )}
                              </div>

                              <div className="flex-1 min-w-0">
                                <div className="text-[13.5px] font-medium text-[var(--text-primary)] leading-snug truncate">
                                  {act.title}
                                </div>
                                {act.summary && (
                                  <div className="text-[12.5px] text-[var(--text-secondary)] leading-snug line-clamp-2 mt-0.5">
                                    {act.summary}
                                  </div>
                                )}
                                <div className="text-[11.5px] text-[var(--text-tertiary)] mt-0.5">
                                  {formatClockTime(act.createdAt) ||
                                    formatRelativeAgo(act.createdAt)}
                                </div>
                              </div>
                            </div>
                          );
                        })}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* TAB 2: APPROVALS */}
        {activeTab === "approvals" && (
          <div className="pt-1">
            {pendingApprovals.length > 0 && (
              <div className="px-4 pb-4 space-y-2.5">
                <div className="text-[14px] font-semibold text-[var(--text-primary)] pt-1">
                  Pending approvals
                </div>
                {pendingApprovals.map((app) => (
                  <div
                    key={app.id}
                    className="rounded-[16px] border border-amber-500/35 bg-[var(--fill-primary)] p-3.5 shadow-sm space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="text-[13.5px] font-semibold text-[var(--text-primary)] leading-snug">
                        {app.title}
                      </div>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase shrink-0 ${
                          app.riskLevel === "high"
                            ? "bg-red-500/15 text-[var(--text-destructive)]"
                            : "bg-amber-500/15 text-[var(--text-warning)]"
                        }`}
                      >
                        {app.riskLevel}
                      </span>
                    </div>

                    <div className="rounded-[9px] bg-[var(--fill-code-block)] border border-[var(--fill-divider)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-primary)] break-all">
                      {app.description}
                    </div>

                    <div className="flex items-center justify-end gap-2 pt-0.5">
                      <button
                        type="button"
                        disabled={decidingId === app.id}
                        onClick={() => void handleDecision(app.id, "deny")}
                        className="h-7 px-3 rounded-full border border-[var(--fill-divider)] text-[12.5px] font-medium hover:bg-red-500/10 hover:text-[var(--text-destructive)] disabled:opacity-50 transition"
                      >
                        Deny
                      </button>
                      <button
                        type="button"
                        disabled={decidingId === app.id}
                        onClick={() =>
                          void handleDecision(app.id, "allow_once")
                        }
                        className="h-7 px-3.5 rounded-full bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] text-[12.5px] font-medium hover:opacity-90 disabled:opacity-50 transition"
                      >
                        Allow once
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="px-4 pt-2 pb-1.5 text-[14px] font-semibold text-[var(--text-primary)]">
              Approvals history
            </div>

            {historyApprovals.length === 0 ? (
              <div className="px-4 py-5 text-[12.5px] text-[var(--text-tertiary)]">
                No past approval decisions yet. Sentinel prompts appear whenever
                risky shell or browser actions require explicit authorization.
              </div>
            ) : (
              <div>
                {historyApprovals.map((app) => {
                  const KindIcon = getApprovalIcon(app.kind);
                  return (
                    <div
                      key={app.id}
                      className="px-4 py-2.5 flex items-start gap-3 hover:bg-[var(--fill-secondary-elevated)] transition"
                    >
                      <div className="w-8 h-8 rounded-full bg-[#F2F3F5] dark:bg-[#27282B] flex items-center justify-center text-[var(--text-secondary)] shrink-0 mt-0.5">
                        <KindIcon className="w-4 h-4" />
                      </div>

                      <div className="flex-1 min-w-0">
                        <div className="text-[13.5px] font-medium text-[var(--text-primary)] leading-snug">
                          {app.title}
                        </div>
                        <div className="text-[12.5px] text-[var(--text-secondary)] leading-snug break-words mt-0.5">
                          {app.description}
                        </div>
                        <div className="text-[11.5px] text-[var(--text-tertiary)] mt-1">
                          {formatApprovalDecisionStatus(app.status)} ·{" "}
                          {formatRelativeAgo(app.decidedAt || app.createdAt)}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* TAB 3: IDENTITY */}
        {activeTab === "identity" && (
          <div className="px-4 pt-2 space-y-3">
            <div className="p-3.5 rounded-[18px] bg-[#F3F4F5] dark:bg-[#252629]">
              {!editingIdentity ? (
                <>
                  <div className="text-[14.5px] font-medium text-[var(--text-primary)] mb-2.5">
                    {agentName}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setNameInput(agentName);
                      setPresetInput(agentPreset);
                      setEditingIdentity(true);
                    }}
                    className="w-full h-9 rounded-full bg-[#E5E6E8] dark:bg-[#323338] hover:opacity-90 flex items-center justify-center gap-1.5 text-[13.5px] font-medium text-[var(--text-primary)] transition"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                    <span>Edit</span>
                  </button>
                </>
              ) : (
                <div className="space-y-2.5">
                  <div>
                    <label className="block text-[11.5px] text-[var(--text-secondary)] mb-1">
                      Agent Name
                    </label>
                    <input
                      type="text"
                      value={nameInput}
                      onChange={(e) => setNameInput(e.target.value)}
                      className="w-full h-8 px-2.5 rounded-[10px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] text-[13.5px] outline-none"
                    />
                  </div>

                  <div>
                    <label className="block text-[11.5px] text-[var(--text-secondary)] mb-1">
                      Avatar Style
                    </label>
                    <div className="grid grid-cols-4 gap-1.5">
                      {AVATAR_PRESETS.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => setPresetInput(p.id)}
                          className={`py-1 rounded-[8px] text-[11px] font-medium border transition ${
                            presetInput === p.id
                              ? "border-[var(--hatch-accent)] bg-[var(--fill-primary)] text-[var(--text-primary)]"
                              : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--fill-primary)]/60"
                          }`}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-1.5 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingIdentity(false);
                        onDraftInChat("Change your name or identity to ");
                      }}
                      className="text-[11.5px] text-[var(--hatch-accent)] hover:underline"
                    >
                      Edit in chat
                    </button>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setEditingIdentity(false)}
                        className="h-7 px-2.5 rounded-full text-[12px] text-[var(--text-secondary)] hover:bg-black/5 dark:hover:bg-white/10"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={savingIdentity}
                        onClick={() => void handleSaveIdentity()}
                        className="h-7 px-3 rounded-full bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] text-[12px] font-medium inline-flex items-center gap-1"
                      >
                        <Check className="w-3 h-3" />
                        <span>Save</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Iconic Side-by-Side Crimson SOUL & Cobalt MEMORY Cards */}
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => onOpenMemoryEditor("SOUL.md")}
                className="rounded-[18px] aspect-[1/1.06] p-3.5 bg-[var(--card-soul-bg)] text-white flex flex-col justify-between text-left shadow-sm hover:brightness-105 active:scale-[0.99] transition"
              >
                <div>
                  <div className="text-[15.5px] font-semibold tracking-[0.01em] leading-tight">
                    SOUL
                  </div>
                  <div className="text-[9.5px] font-medium tracking-[0.06em] uppercase text-white/80 mt-0.5">
                    ACCESS WITH CARE
                  </div>
                </div>

                <div className="flex items-center justify-between w-full">
                  <span className="text-[12px] font-mono text-white/90">
                    {formatCardDate(memoryMap.get("SOUL.md")?.updatedAt)}
                  </span>
                  <Heart className="w-4 h-4 fill-white/75 text-white/75" />
                </div>
              </button>

              <button
                type="button"
                onClick={() => onOpenMemoryEditor("MEMORY.md")}
                className="rounded-[18px] aspect-[1/1.06] p-3.5 bg-[var(--card-memory-bg)] text-white flex flex-col justify-between text-left shadow-sm hover:brightness-105 active:scale-[0.99] transition"
              >
                <div>
                  <div className="text-[15.5px] font-semibold tracking-[0.01em] leading-tight">
                    MEMORY
                  </div>
                  <div className="text-[9.5px] font-medium tracking-[0.06em] uppercase text-white/80 mt-0.5">
                    ACCESS WITH CARE
                  </div>
                </div>

                <div className="flex items-center justify-between w-full">
                  <span className="text-[12px] font-mono text-white/90">
                    {formatCardDate(memoryMap.get("MEMORY.md")?.updatedAt)}
                  </span>
                  <Heart className="w-4 h-4 fill-white/75 text-white/75" />
                </div>
              </button>
            </div>

            {/* Secondary Persistent Memory Files: USER.md & IDENTITY.md */}
            <div className="pt-1 space-y-2">
              {(["USER.md", "IDENTITY.md"] as MemoryFileName[]).map((fname) => {
                const f = memoryMap.get(fname);
                return (
                  <button
                    key={fname}
                    type="button"
                    onClick={() => onOpenMemoryEditor(fname)}
                    className="w-full p-3 rounded-[15px] bg-[#F3F4F5] dark:bg-[#252629] hover:opacity-90 flex items-center justify-between text-left transition"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="w-8 h-8 rounded-[10px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] flex items-center justify-center text-[var(--text-secondary)] shrink-0">
                        <FileText className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-semibold font-mono text-[var(--text-primary)]">
                          {fname}
                        </div>
                        <div className="text-[11.5px] text-[var(--text-secondary)] truncate">
                          {fname === "USER.md"
                            ? "User profile & preferences"
                            : "Agent persona & identity"}
                        </div>
                      </div>
                    </div>

                    <div className="text-right shrink-0 ml-2">
                      <div className="text-[11.5px] font-mono text-[var(--text-tertiary)]">
                        {f ? formatBytes(f.sizeBytes) : "--"}
                      </div>
                      <div className="text-[10.5px] font-mono text-[var(--text-tertiary)]">
                        {formatCardDate(f?.updatedAt)}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop inline collapsible column (>= 1024px) */}
      <div
        className={`hidden lg:block h-full shrink-0 overflow-hidden transition-[width] duration-200 ease-out ${
          open ? "w-[316px]" : "w-0"
        }`}
      >
        {panelBody}
      </div>

      {/* Tablet / Mobile slide-over sheet (< 1024px) */}
      <div
        className={`lg:hidden fixed inset-0 z-40 transition-opacity duration-200 ${
          open
            ? "opacity-100 pointer-events-auto"
            : "opacity-0 pointer-events-none"
        }`}
      >
        <div
          className="absolute inset-0 bg-black/35 backdrop-blur-[1px]"
          onClick={onClose}
        />
        <div
          className={`absolute top-0 bottom-0 right-0 transition-transform duration-200 ease-out shadow-2xl ${
            open ? "translate-x-0" : "translate-x-full"
          }`}
        >
          {panelBody}
        </div>
      </div>
    </>
  );
}
