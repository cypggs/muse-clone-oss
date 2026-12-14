import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  Command,
  Copy,
  Download,
  FileText,
  ImagePlus,
  Loader2,
  Menu,
  MonitorPlay,
  PanelRight,
  Paperclip,
  Pause,
  Plus,
  Square,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import {
  canSendComposerMessage,
  IMAGE_ACCEPT_TYPES,
  type PendingAttachment,
} from "../lib/attachments";
import {
  extractHostnameSafe,
  filterVisibleToolCalls,
  isNewerOrEqualVersion,
  mergeTaskRecord,
} from "../lib/browserEvents";
import { formatBytes } from "../lib/format";
import type {
  AgentStatusResponse,
  ApprovalRecord,
  BrowserInteraction,
  BrowserTask,
  BrowserWindow,
  Chat,
  ChatAttachment,
  ChatMessage,
} from "../types/contracts";
import { BrowserInteractionCard } from "./BrowserInteractionCard";
import { BrowserTaskCard } from "./BrowserTaskCard";
import { MarkdownContent } from "./MarkdownContent";
import { MuseAvatar } from "./MuseAvatar";
import { ToolCallCard } from "./ToolCallCard";

interface ChatWorkspaceProps {
  currentChat: Chat | null;
  messages: ChatMessage[];
  loadingMessages: boolean;
  isStreaming: boolean;
  draft: string;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  pendingAttachments: PendingAttachment[];
  uploadError: string | null;
  approvals: ApprovalRecord[];
  agentStatus: AgentStatusResponse | null;
  browserWindows: BrowserWindow[];
  browserTasksById: Record<string, BrowserTask>;
  browserInteractionsById: Record<string, BrowserInteraction>;
  sideDrawerOpen: boolean;
  rightPanelOpen: boolean;
  liveViewOpen: boolean;
  onDraftChange: (val: string) => void;
  onUploadFiles: (files: File[]) => Promise<void>;
  onRemovePendingAttachment: (localId: string) => void;
  onDismissUploadError: () => void;
  onSendMessage: (
    content: string,
    options?: { includePendingAttachments?: boolean }
  ) => Promise<void>;
  onAbortStream: () => Promise<void>;
  onDeleteMessage: (messageId: string) => Promise<void>;
  onDecideApproval: (
    approvalId: string,
    decision: "allow_once" | "deny"
  ) => Promise<void>;
  onToggleSideDrawer: () => void;
  onToggleRightPanel: () => void;
  onBackToMainChat: () => void;
  onOpenLiveView: (windowId?: string, taskId?: string) => void;
  onOpenTaskDetail: (task: BrowserTask) => void;
  onOpenSecureStore: (interaction: BrowserInteraction) => void;
  onTakeoverBrowser: (windowId: string, taskId: string) => Promise<void>;
  onInteractionUpdated: (updated: BrowserInteraction) => void;
  onCancelBrowserTask: (taskId: string) => Promise<void>;
}

const STARTER_PROMPTS = [
  "Inspect my sandbox environment & storage tiers",
  "Open a browser and summarize the top stories on Hacker News",
  "Remember my preferences in USER.md",
  "Write and run a Python benchmark script",
];

export function ChatWorkspace({
  currentChat,
  messages,
  loadingMessages,
  isStreaming,
  draft,
  composerRef,
  pendingAttachments,
  uploadError,
  approvals,
  agentStatus,
  browserWindows,
  browserTasksById,
  browserInteractionsById,
  rightPanelOpen,
  liveViewOpen,
  onDraftChange,
  onUploadFiles,
  onRemovePendingAttachment,
  onDismissUploadError,
  onSendMessage,
  onAbortStream,
  onDeleteMessage,
  onDecideApproval,
  onToggleSideDrawer,
  onToggleRightPanel,
  onBackToMainChat,
  onOpenLiveView,
  onOpenTaskDetail,
  onOpenSecureStore,
  onTakeoverBrowser,
  onInteractionUpdated,
  onCancelBrowserTask,
}: ChatWorkspaceProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const plusBtnRef = useRef<HTMLButtonElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);

  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [lightboxAttachment, setLightboxAttachment] =
    useState<ChatAttachment | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmDeleteMsgId, setConfirmDeleteMsgId] = useState<string | null>(
    null
  );
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const stickToBottomRef = useRef(true);

  const approvalsByToolCall = useMemo(() => {
    const map = new Map<string, ApprovalRecord>();
    for (const a of approvals) {
      if (a.toolCallId) {
        map.set(a.toolCallId, a);
      }
      map.set(a.id, a);
    }
    return map;
  }, [approvals]);

  const windowsById = useMemo(() => {
    const map = new Map<string, BrowserWindow>();
    for (const w of browserWindows) {
      map.set(w.id, w);
    }
    return map;
  }, [browserWindows]);

  const openWindows = useMemo(
    () => browserWindows.filter((w) => w.status === "open"),
    [browserWindows]
  );

  const activeBrowserTask = useMemo(() => {
    const allTasks = Object.values(browserTasksById).filter(
      (t) =>
        t.status === "running" ||
        t.status === "queued" ||
        t.status.startsWith("paused_")
    );
    if (allTasks.length === 0) return null;
    allTasks.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return allTasks[0];
  }, [browserTasksById]);

  const activeMiniStatus = useMemo((): {
    mode: "working" | "paused";
    label: string;
  } | null => {
    if (!activeBrowserTask) return null;
    const win = windowsById.get(activeBrowserTask.windowId);
    const host = extractHostnameSafe(
      win?.hostname || activeBrowserTask.hostname,
      win?.currentUrl || activeBrowserTask.currentUrl
    );
    const isPaused =
      win?.controller === "user" ||
      activeBrowserTask.status.startsWith("paused_");

    if (isPaused) {
      return {
        mode: "paused",
        label:
          host && host !== "about:blank" ? `Paused · ${host}` : "Paused",
      };
    }

    return {
      mode: "working",
      label:
        host && host !== "about:blank"
          ? `Browsing ${host}`
          : activeBrowserTask.title || "Working",
    };
  }, [activeBrowserTask, windowsById]);

  // Pre-compute messageIds present in stream to identify any orphan tasks for this chat
  const messageIdSet = useMemo(
    () => new Set(messages.map((m) => m.id)),
    [messages]
  );

  const orphanChatTasks = useMemo(() => {
    if (!currentChat) return [];
    const embeddedIds = new Set<string>();
    for (const m of messages) {
      for (const t of m.browserTasks ?? []) {
        embeddedIds.add(t.id);
      }
    }
    return Object.values(browserTasksById)
      .filter(
        (t) =>
          t.chatId === currentChat.id &&
          !embeddedIds.has(t.id) &&
          (!t.messageId || !messageIdSet.has(t.messageId))
      )
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }, [currentChat, messages, browserTasksById, messageIdSet]);

  const canSend = useMemo(
    () => canSendComposerMessage(draft, pendingAttachments, isStreaming),
    [draft, pendingAttachments, isStreaming]
  );

  const isUploadingAttachments = useMemo(
    () => pendingAttachments.some((item) => item.status === "uploading"),
    [pendingAttachments]
  );

  // Auto-resize textarea
  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [draft, composerRef]);

  // Auto-scroll when messages or live tasks/interactions update
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, browserTasksById, browserInteractionsById]);

  // Close '+' menu on outside click (excluding the '+' trigger button itself)
  useEffect(() => {
    if (!plusMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        plusMenuRef.current &&
        !plusMenuRef.current.contains(target) &&
        (!plusBtnRef.current || !plusBtnRef.current.contains(target))
      ) {
        setPlusMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [plusMenuOpen]);

  // Close lightbox on Escape (consuming event before global Esc listener)
  useEffect(() => {
    if (!lightboxAttachment) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setLightboxAttachment(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [lightboxAttachment]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distFromBottom < 96;
    stickToBottomRef.current = nearBottom;
    setShowScrollBottom(!nearBottom);
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  const triggerSend = async () => {
    if (!canSend) return;
    stickToBottomRef.current = true;
    await onSendMessage(draft.trim(), { includePendingAttachments: true });
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void triggerSend();
    }
  };

  const handleComposerPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles: File[] = [];
    if (e.clipboardData?.items) {
      for (const item of Array.from(e.clipboardData.items)) {
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) pastedFiles.push(file);
        }
      }
    } else if (e.clipboardData?.files?.length) {
      pastedFiles.push(...Array.from(e.clipboardData.files));
    }

    if (pastedFiles.length > 0) {
      e.preventDefault();
      void onUploadFiles(pastedFiles);
    }
  };

  const hasDraggedFiles = (e: DragEvent<HTMLElement>): boolean =>
    Array.from(e.dataTransfer?.types ?? []).includes("Files");

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!isDragOver) setIsDragOver(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragOver(false);
    const dropped = e.dataTransfer?.files
      ? Array.from(e.dataTransfer.files)
      : [];
    if (dropped.length > 0) {
      void onUploadFiles(dropped);
    }
  };

  const copyMessage = async (msg: ChatMessage) => {
    if (!msg.content.trim()) return;
    try {
      await navigator.clipboard.writeText(msg.content);
      setCopiedId(msg.id);
      setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // ignore
    }
  };

  const agentName = agentStatus?.agent?.name || "muse";
  const agentPreset = agentStatus?.agent?.avatarPreset || "muse-default";
  const isConnected =
    agentStatus?.sandbox?.ready !== false &&
    agentStatus?.agent?.status !== "disconnected";

  const resolveTasksForMessage = (msg: ChatMessage): BrowserTask[] => {
    const byId = new Map<string, BrowserTask>();
    for (const embedded of msg.browserTasks ?? []) {
      if (!embedded?.id) continue;
      const live = browserTasksById[embedded.id];
      byId.set(
        embedded.id,
        live ? mergeTaskRecord(embedded, live) : embedded
      );
    }
    for (const live of Object.values(browserTasksById)) {
      if (live.messageId === msg.id && !byId.has(live.id)) {
        byId.set(live.id, live);
      }
    }
    return Array.from(byId.values()).sort(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
    );
  };

  const resolveInteractionsForMessage = (
    msg: ChatMessage
  ): BrowserInteraction[] => {
    const byId = new Map<string, BrowserInteraction>();
    for (const embedded of msg.browserInteractions ?? []) {
      if (!embedded?.id) continue;
      const live = browserInteractionsById[embedded.id];
      if (
        live &&
        isNewerOrEqualVersion(embedded.version, live.version)
      ) {
        byId.set(embedded.id, { ...embedded, ...live });
      } else {
        byId.set(embedded.id, embedded);
      }
    }
    for (const live of Object.values(browserInteractionsById)) {
      if (live.messageId === msg.id && !byId.has(live.id)) {
        byId.set(live.id, live);
      }
    }
    return Array.from(byId.values()).sort(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
    );
  };

  return (
    <main className="flex-1 min-w-0 h-full relative flex flex-col bg-[var(--bg-primary)]">
      {/* Top Floating Pill Bar matching screenshots 01, 02, 05, 07 */}
      <header
        className={
          liveViewOpen
            ? "relative shrink-0 py-2 px-4 flex items-center justify-between z-20 bg-[var(--bg-primary)] border-b border-[var(--fill-divider)]/60"
            : "absolute top-0 left-0 right-0 h-14 px-4 flex items-center justify-between pointer-events-none z-20 bg-gradient-to-b from-[var(--bg-primary)] via-[var(--bg-primary)]/80 to-transparent"
        }
      >
        <div className="flex items-center gap-2 pointer-events-auto min-w-0">
          {currentChat && !currentChat.isMain && (
            <button
              type="button"
              onClick={onBackToMainChat}
              title="Back to Main chat"
              aria-label="Back to Main chat"
              className="w-9 h-9 rounded-full bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-[0_2px_8px_rgba(0,0,0,0.05)] flex items-center justify-center text-[var(--text-primary)] hover:bg-[var(--fill-secondary)] transition shrink-0"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
          )}

          <button
            type="button"
            onClick={onToggleSideDrawer}
            title="Toggle chats drawer"
            className="h-9 px-3.5 rounded-full bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-[0_2px_8px_rgba(0,0,0,0.05)] flex items-center gap-2 text-[14px] font-medium text-[var(--text-primary)] hover:bg-[var(--fill-secondary)] transition max-w-[200px] sm:max-w-[280px]"
          >
            <Menu className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
            <span className="truncate">
              {currentChat?.title || "Main chat"}
            </span>
          </button>
        </div>

        {/* Center Floating Mini Avatar when Right Agent Panel is replaced by Live View (matching 05, 07, 08) */}
        {liveViewOpen && (
          <button
            type="button"
            onClick={onToggleRightPanel}
            title="Switch to agent panel"
            className="hidden sm:flex pointer-events-auto flex-col items-center group"
          >
            <MuseAvatar
              size={38}
              preset={agentPreset}
              className="shadow-md group-hover:scale-105 transition"
            />
            <div className="mt-0.5 px-2.5 py-0.5 rounded-full bg-[var(--fill-primary)]/95 border border-[var(--fill-divider)] shadow-sm flex items-center gap-1 text-[11px] font-semibold text-[var(--text-primary)] max-w-[190px]">
              {activeMiniStatus ? (
                activeMiniStatus.mode === "paused" ? (
                  <>
                    <Pause className="w-2.5 h-2.5 text-amber-500 shrink-0" />
                    <span className="truncate">{activeMiniStatus.label}</span>
                  </>
                ) : (
                  <>
                    <Command className="w-2.5 h-2.5 text-[#0084FF] animate-pulse shrink-0" />
                    <span className="truncate">{activeMiniStatus.label}</span>
                  </>
                )
              ) : (
                <span>{agentName}</span>
              )}
            </div>
          </button>
        )}

        <div className="flex items-center gap-2 pointer-events-auto">
          {!liveViewOpen && openWindows.length > 0 && (
            <button
              type="button"
              onClick={() => onOpenLiveView(openWindows[0].id)}
              title="Open live browser view"
              className="h-9 px-3 rounded-full bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-[0_2px_8px_rgba(0,0,0,0.05)] flex items-center gap-1.5 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--fill-secondary)] transition"
            >
              <MonitorPlay className="w-3.5 h-3.5 text-[#0084FF]" />
              <span className="hidden sm:inline">Browser</span>
              <span className="px-1.5 py-0.2 rounded-full bg-[#0084FF]/15 text-[#0084FF] text-[11px] font-semibold">
                {openWindows.length}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={onToggleRightPanel}
            title={
              rightPanelOpen && !liveViewOpen
                ? "Hide agent panel"
                : "Show agent panel"
            }
            className="h-9 px-3.5 rounded-full bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-[0_2px_8px_rgba(0,0,0,0.05)] flex items-center gap-2 text-[13.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--fill-secondary)] transition"
          >
            <span
              className={`w-4 h-4 rounded-full flex items-center justify-center ${
                isConnected ? "bg-[#16A34A]" : "bg-amber-500"
              }`}
            >
              <Zap className="w-2.5 h-2.5 text-white fill-white" />
            </span>
            <span className="hidden sm:inline">{agentName}</span>
            <PanelRight className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
          </button>
        </div>
      </header>

      {/* Scrollable Message Stream */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className={`flex-1 overflow-y-auto ${liveViewOpen ? "pt-4" : "pt-16"} pb-32 px-4`}
      >
        <div className="max-w-[720px] mx-auto">
          {loadingMessages &&
          messages.length === 0 &&
          orphanChatTasks.length === 0 ? (
            <div className="py-24 flex flex-col items-center justify-center text-[13.5px] text-[var(--text-tertiary)]">
              Loading conversation...
            </div>
          ) : messages.length === 0 && orphanChatTasks.length === 0 ? (
            /* Empty Welcome State */
            <div className="py-14 sm:py-20 flex flex-col items-center text-center">
              <MuseAvatar size={84} preset={agentPreset} />
              <h2 className="mt-4 text-[21px] font-semibold tracking-tight text-[var(--text-primary)]">
                {agentName}
              </h2>
              <p className="mt-1.5 max-w-[420px] text-[14.5px] text-[var(--text-secondary)]">
                Your personal agent, with its own dedicated computer, cloud
                browser, and persistent memory.
              </p>

              <div className="mt-8 w-full max-w-[560px] grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {STARTER_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() =>
                      void onSendMessage(prompt, {
                        includePendingAttachments: false,
                      })
                    }
                    className="p-3.5 rounded-[16px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] hover:bg-[var(--fill-secondary)] text-left text-[13.5px] text-[var(--text-primary)] leading-snug shadow-[0_1px_4px_rgba(0,0,0,0.03)] transition"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {messages.map((msg) => {
                if (msg.role === "user") {
                  const isConfirming = confirmDeleteMsgId === msg.id;
                  const msgAttachments = msg.attachments ?? [];
                  const imageAttachments = msgAttachments.filter(
                    (att) => att.kind === "image"
                  );
                  const fileAttachments = msgAttachments.filter(
                    (att) => att.kind !== "image"
                  );
                  const hasUserText = msg.content.trim().length > 0;

                  return (
                    <div
                      key={msg.id}
                      className="group flex items-end justify-end gap-2"
                    >
                      <div
                        className={`items-center gap-1 pb-1 ${
                          isConfirming ? "flex" : "hidden group-hover:flex"
                        }`}
                      >
                        {hasUserText && (
                          <button
                            type="button"
                            onClick={() => void copyMessage(msg)}
                            title="Copy message"
                            className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] transition"
                          >
                            {copiedId === msg.id ? (
                              <Check className="w-3.5 h-3.5 text-[var(--text-success)]" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                          </button>
                        )}

                        {isConfirming ? (
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmDeleteMsgId(null);
                              void onDeleteMessage(msg.id);
                            }}
                            className="px-2 py-0.5 rounded-full bg-red-500 text-white text-[11px] font-medium hover:bg-red-600 transition"
                          >
                            Confirm delete
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteMsgId(msg.id)}
                            title="Delete message"
                            className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-destructive)] hover:bg-[var(--fill-secondary-elevated)] transition"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>

                      <div className="max-w-[82%] sm:max-w-[540px] flex flex-col items-end gap-1.5">
                        {/* Image Attachments — crisp rounded clickable thumbnails */}
                        {imageAttachments.length > 0 && (
                          <div className="flex flex-wrap justify-end gap-1.5">
                            {imageAttachments.map((att) => (
                              <button
                                key={att.id}
                                type="button"
                                onClick={() => setLightboxAttachment(att)}
                                title={`Preview ${att.filename}`}
                                className="rounded-[16px] overflow-hidden border border-black/[0.08] dark:border-white/[0.12] bg-[var(--fill-secondary)] shadow-[0_1px_6px_rgba(0,0,0,0.06)] hover:brightness-[0.98] transition cursor-zoom-in focus:outline-none focus:ring-2 focus:ring-[var(--hatch-accent)]"
                              >
                                <img
                                  src={att.url}
                                  alt={att.filename}
                                  loading="lazy"
                                  className={
                                    imageAttachments.length === 1
                                      ? "max-h-[240px] max-w-[280px] w-auto h-auto object-cover block"
                                      : "w-[132px] h-[132px] object-cover block"
                                  }
                                />
                              </button>
                            ))}
                          </div>
                        )}

                        {/* File Attachments — compact file chips with authenticated download link */}
                        {fileAttachments.length > 0 && (
                          <div className="flex flex-col items-end gap-1.5 w-full">
                            {fileAttachments.map((att) => (
                              <a
                                key={att.id}
                                href={att.url}
                                download={att.filename}
                                title={`Download ${att.filename}`}
                                className="max-w-full rounded-[16px] px-3.5 py-2.5 bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-[0_1px_4px_rgba(0,0,0,0.04)] hover:bg-[var(--fill-secondary-elevated)] flex items-center gap-2.5 transition"
                              >
                                <div className="w-8 h-8 rounded-[10px] bg-[var(--bg-secondary)] border border-[var(--fill-divider)] flex items-center justify-center text-[var(--text-secondary)] shrink-0">
                                  <FileText className="w-4 h-4" />
                                </div>
                                <div className="min-w-0 flex-1 text-left">
                                  <div className="text-[13.5px] font-medium text-[var(--text-primary)] truncate max-w-[240px]">
                                    {att.filename}
                                  </div>
                                  <div className="text-[11.5px] text-[var(--text-tertiary)]">
                                    {formatBytes(att.sizeBytes)}
                                  </div>
                                </div>
                                <Download className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
                              </a>
                            ))}
                          </div>
                        )}

                        {/* User Text Bubble */}
                        {hasUserText && (
                          <div
                            className="rounded-[22px] px-[16px] py-[10px] text-[15px] leading-[22px] whitespace-pre-wrap break-words"
                            style={{
                              backgroundColor: "var(--chat-user-bubble-bg)",
                              color: "var(--chat-user-bubble-text)",
                            }}
                          >
                            {msg.content}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                }

                /* Assistant / System Turn */
                const toolCalls = msg.toolCalls ?? [];
                const anchoredTasks = resolveTasksForMessage(msg);
                const visibleToolCalls = filterVisibleToolCalls(
                  toolCalls,
                  anchoredTasks.length > 0,
                  (tc) => {
                    const matched =
                      approvalsByToolCall.get(tc.id) ??
                      (tc.approvalId
                        ? approvalsByToolCall.get(tc.approvalId)
                        : undefined);
                    return matched?.status === "pending";
                  }
                );
                const anchoredInteractions = resolveInteractionsForMessage(msg);
                const isDedicatedInteractionMsg =
                  msg.kind === "browser_interaction" &&
                  anchoredInteractions.length > 0;
                const hasText =
                  !isDedicatedInteractionMsg && msg.content.trim().length > 0;

                return (
                  <div
                    key={msg.id}
                    className="group max-w-[92%] sm:max-w-[640px] space-y-2"
                  >
                    {visibleToolCalls.length > 0 && (
                      <div className="space-y-2">
                        {visibleToolCalls.map((tc) => {
                          const matchedApproval =
                            approvalsByToolCall.get(tc.id) ??
                            (tc.approvalId
                              ? approvalsByToolCall.get(tc.approvalId)
                              : undefined);
                          return (
                            <ToolCallCard
                              key={tc.id}
                              toolCall={tc}
                              approval={matchedApproval}
                              onDecideApproval={onDecideApproval}
                            />
                          );
                        })}
                      </div>
                    )}

                    {(hasText || msg.isStreaming || msg.streamError) && (
                      <div className="relative">
                        <div className="rounded-[20px] px-[18px] py-[14px] bg-[var(--hatch-agent-bubble-bg)] text-[var(--text-primary)]">
                          {hasText ? (
                            <MarkdownContent
                              content={msg.content}
                              isStreaming={msg.isStreaming}
                            />
                          ) : msg.isStreaming ? (
                            <div className="flex items-center gap-1.5 py-1">
                              <span className="w-1.5 h-1.5 rounded-full bg-[var(--text-tertiary)] animate-bounce [animation-delay:-0.25s]" />
                              <span className="w-1.5 h-1.5 rounded-full bg-[var(--text-tertiary)] animate-bounce [animation-delay:-0.12s]" />
                              <span className="w-1.5 h-1.5 rounded-full bg-[var(--text-tertiary)] animate-bounce" />
                            </div>
                          ) : null}

                          {msg.streamError && (
                            <div className="mt-2 pt-2 border-t border-[var(--fill-divider)] text-[13px] text-[var(--text-destructive)]">
                              {msg.streamError}
                            </div>
                          )}
                        </div>

                        {hasText && !msg.isStreaming && (
                          <div className="mt-1 opacity-0 group-hover:opacity-100 transition-opacity flex items-center gap-1 pl-1">
                            <button
                              type="button"
                              onClick={() => void copyMessage(msg)}
                              title="Copy response"
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[12px] text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] transition"
                            >
                              {copiedId === msg.id ? (
                                <>
                                  <Check className="w-3 h-3 text-[var(--text-success)]" />
                                  <span>Copied</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3 h-3" />
                                  <span>Copy</span>
                                </>
                              )}
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Inline Anchored Browser Task Cards (aligned to screenshots 02, 05, 06) */}
                    {anchoredTasks.length > 0 && (
                      <div className="space-y-2">
                        {anchoredTasks.map((task) => (
                          <BrowserTaskCard
                            key={task.id}
                            task={task}
                            window={windowsById.get(task.windowId) ?? null}
                            onOpenLiveView={(winId, tId) =>
                              onOpenLiveView(winId, tId)
                            }
                            onOpenTaskDetail={onOpenTaskDetail}
                          />
                        ))}
                      </div>
                    )}

                    {/* Chronological Browser Interaction Cards (`login` / `otp` / `captcha` / `question`) */}
                    {anchoredInteractions.length > 0 && (
                      <div className="space-y-2">
                        {anchoredInteractions.map((ix) => {
                          const parentWin = windowsById.get(ix.windowId);
                          const parentTask = browserTasksById[ix.taskId];
                          const takeoverAllowed =
                            (parentWin
                              ? parentWin.takeoverAllowed
                              : undefined) ??
                            (parentTask ? parentTask.takeoverAllowed : true);

                          return (
                            <BrowserInteractionCard
                              key={ix.id}
                              interaction={ix}
                              takeoverAllowed={takeoverAllowed}
                              onOpenSecureStore={onOpenSecureStore}
                              onTakeoverBrowser={onTakeoverBrowser}
                              onInteractionUpdated={onInteractionUpdated}
                              onCancelTask={onCancelBrowserTask}
                            />
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}

              {/* Fallback rendering for any chat-scoped browser tasks without a messageId anchor */}
              {orphanChatTasks.length > 0 && (
                <div className="space-y-2">
                  {orphanChatTasks.map((task) => (
                    <BrowserTaskCard
                      key={task.id}
                      task={task}
                      window={windowsById.get(task.windowId) ?? null}
                      onOpenLiveView={(winId, tId) =>
                        onOpenLiveView(winId, tId)
                      }
                      onOpenTaskDetail={onOpenTaskDetail}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Scroll to Bottom Floating Button */}
      {showScrollBottom && (
        <button
          type="button"
          onClick={scrollToBottom}
          aria-label="Scroll to latest message"
          className="absolute bottom-24 left-1/2 -translate-x-1/2 w-8 h-8 rounded-full bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-md flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition z-20"
        >
          <ArrowDown className="w-4 h-4" />
        </button>
      )}

      {/* Bottom Floating Pill Composer */}
      <div className="absolute bottom-0 left-0 right-0 px-4 pb-4 pt-2 bg-gradient-to-t from-[var(--bg-primary)] via-[var(--bg-primary)]/90 to-transparent pointer-events-none z-20">
        <div className="max-w-[690px] mx-auto pointer-events-auto relative">
          {/* Hidden File Inputs for `+` Upload Menu */}
          <input
            ref={imageInputRef}
            type="file"
            accept={IMAGE_ACCEPT_TYPES}
            multiple
            className="hidden"
            onChange={(e) => {
              const files = e.target.files ? Array.from(e.target.files) : [];
              e.target.value = "";
              setPlusMenuOpen(false);
              if (files.length > 0) {
                void onUploadFiles(files);
              }
            }}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              const files = e.target.files ? Array.from(e.target.files) : [];
              e.target.value = "";
              setPlusMenuOpen(false);
              if (files.length > 0) {
                void onUploadFiles(files);
              }
            }}
          />

          {/* Inline Upload Validation / Error Feedback */}
          {uploadError && (
            <div
              role="alert"
              className="mb-2 rounded-[14px] bg-[var(--fill-primary)] border border-red-500/30 shadow-sm px-3.5 py-2 flex items-center justify-between gap-2.5 text-[12.5px] text-[var(--text-destructive)]"
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span className="truncate">{uploadError}</span>
              </div>
              <button
                type="button"
                onClick={onDismissUploadError}
                aria-label="Dismiss upload error"
                className="w-5 h-5 rounded-full flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] transition shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* 2-Option Upload Popover Menu (`Upload image` / `Upload file`) */}
          {plusMenuOpen && (
            <div
              ref={plusMenuRef}
              className="absolute bottom-full mb-2 left-0 w-52 rounded-[18px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-[0_10px_32px_rgba(0,0,0,0.12)] p-1.5 z-30"
            >
              <button
                type="button"
                onClick={() => {
                  setPlusMenuOpen(false);
                  imageInputRef.current?.click();
                }}
                className="w-full px-3 py-2 rounded-[11px] text-left text-[13.5px] text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] flex items-center gap-2.5 transition"
              >
                <ImagePlus className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
                <span>Upload image</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setPlusMenuOpen(false);
                  fileInputRef.current?.click();
                }}
                className="w-full px-3 py-2 rounded-[11px] text-left text-[13.5px] text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] flex items-center gap-2.5 transition"
              >
                <Paperclip className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
                <span>Upload file</span>
              </button>
            </div>
          )}

          <div
            onDragEnter={handleDragEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            className={`rounded-[28px] bg-[var(--fill-primary)] border shadow-[0_4px_22px_rgba(0,0,0,0.07)] px-3 py-2 transition ${
              isDragOver
                ? "border-[var(--hatch-accent)] ring-2 ring-[var(--hatch-accent)]/20"
                : "border-[var(--fill-divider)]"
            }`}
          >
            {/* Pending Attachments Tray inside Composer Pill above Textarea */}
            {pendingAttachments.length > 0 && (
              <div className="px-1 pt-1 pb-2 flex flex-wrap items-center gap-2">
                {pendingAttachments.map((item) => {
                  const isImg =
                    (item.attachment?.kind ?? item.kind) === "image";
                  const thumbSrc = item.attachment?.url || item.previewUrl;

                  if (isImg) {
                    return (
                      <div
                        key={item.localId}
                        className="relative w-16 h-16 rounded-[12px] overflow-hidden border border-[var(--fill-divider)] bg-[var(--bg-secondary)] shrink-0"
                      >
                        {thumbSrc ? (
                          <img
                            src={thumbSrc}
                            alt={item.filename}
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center text-[var(--text-tertiary)]">
                            <ImagePlus className="w-5 h-5" />
                          </div>
                        )}

                        {item.status === "uploading" && (
                          <div className="absolute inset-0 bg-black/45 flex items-center justify-center">
                            <Loader2 className="w-4 h-4 text-white animate-spin" />
                          </div>
                        )}

                        <button
                          type="button"
                          onClick={() =>
                            onRemovePendingAttachment(item.localId)
                          }
                          title={`Remove ${item.filename}`}
                          aria-label={`Remove ${item.filename}`}
                          className="absolute top-1 right-1 w-5 h-5 rounded-full bg-black/65 hover:bg-black/85 text-white flex items-center justify-center transition"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={item.localId}
                      className="h-12 pl-2.5 pr-1.5 rounded-[12px] border border-[var(--fill-divider)] bg-[var(--bg-secondary)] flex items-center gap-2 max-w-[240px] shrink-0"
                    >
                      <div className="w-7 h-7 rounded-[8px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] flex items-center justify-center shrink-0">
                        {item.status === "uploading" ? (
                          <Loader2 className="w-3.5 h-3.5 text-[var(--hatch-accent)] animate-spin" />
                        ) : (
                          <FileText className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="text-[12.5px] font-medium text-[var(--text-primary)] truncate">
                          {item.filename}
                        </div>
                        <div className="text-[11px] text-[var(--text-tertiary)] truncate">
                          {item.status === "uploading"
                            ? `${formatBytes(item.sizeBytes)} · Uploading...`
                            : formatBytes(item.sizeBytes)}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => onRemovePendingAttachment(item.localId)}
                        title={`Remove ${item.filename}`}
                        aria-label={`Remove ${item.filename}`}
                        className="w-6 h-6 rounded-full flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-black/[0.06] dark:hover:bg-white/[0.1] transition shrink-0"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="flex items-end gap-2">
              <button
                ref={plusBtnRef}
                type="button"
                onClick={() => setPlusMenuOpen((v) => !v)}
                title="Attach image or file"
                aria-label="Attach file"
                className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] transition shrink-0 mb-0.5"
              >
                <Plus className="w-[18px] h-[18px]" strokeWidth={1.9} />
              </button>

              <textarea
                ref={composerRef}
                rows={1}
                value={draft}
                onChange={(e) => onDraftChange(e.target.value)}
                onKeyDown={handleKeyDown}
                onPaste={handleComposerPaste}
                placeholder={
                  isDragOver ? "Drop images or files to attach..." : "Message"
                }
                className="flex-1 max-h-[180px] py-1.5 bg-transparent outline-none resize-none text-[15px] leading-[22px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)]"
              />

              {isStreaming ? (
                <button
                  type="button"
                  onClick={() => void onAbortStream()}
                  title="Stop generating"
                  aria-label="Stop generating"
                  className="w-8 h-8 rounded-full bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] flex items-center justify-center hover:opacity-90 transition shrink-0 mb-0.5"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!canSend}
                  onClick={() => void triggerSend()}
                  title={
                    isUploadingAttachments
                      ? "Uploading attachments..."
                      : "Send message (Enter)"
                  }
                  aria-label="Send message"
                  className={`w-8 h-8 rounded-full flex items-center justify-center transition shrink-0 mb-0.5 ${
                    canSend
                      ? "bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] hover:opacity-90"
                      : "bg-[var(--fill-secondary)] text-[var(--text-tertiary)] cursor-default"
                  }`}
                >
                  {isUploadingAttachments ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <ArrowUp className="w-4 h-4" strokeWidth={2.2} />
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Lightbox Modal for User Message Image Attachments */}
      {lightboxAttachment && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-[2px] flex flex-col items-center justify-center p-4"
          onClick={() => setLightboxAttachment(null)}
        >
          <div
            className="w-full max-w-4xl flex items-center justify-between gap-3 mb-3 text-white"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="min-w-0">
              <div className="text-[14px] font-medium truncate">
                {lightboxAttachment.filename}
              </div>
              <div className="text-[12px] text-white/70">
                {formatBytes(lightboxAttachment.sizeBytes)}
                {lightboxAttachment.width && lightboxAttachment.height
                  ? ` · ${lightboxAttachment.width}×${lightboxAttachment.height}`
                  : ""}
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <a
                href={lightboxAttachment.url}
                download={lightboxAttachment.filename}
                className="h-8 px-3 rounded-full bg-white/15 hover:bg-white/25 text-white text-[12.5px] font-medium inline-flex items-center gap-1.5 transition"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download</span>
              </a>
              <button
                type="button"
                onClick={() => setLightboxAttachment(null)}
                aria-label="Close image preview"
                className="w-8 h-8 rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <img
            src={lightboxAttachment.url}
            alt={lightboxAttachment.filename}
            onClick={(e) => e.stopPropagation()}
            className="max-w-[min(92vw,1100px)] max-h-[80dvh] rounded-[16px] object-contain shadow-2xl bg-black/20"
          />
        </div>
      )}
    </main>
  );
}
