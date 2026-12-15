import { attachDraft, clearSentDraft, editDraft, type ChatDrafts } from "./lib/drafts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, setOnUnauthorized } from "./lib/api";
import {
  addPendingAttachment,
  arrayBufferToBase64,
  inferAttachmentKind,
  markPendingAttachmentReady,
  normalizeUploadFilename,
  removePendingAttachment,
  validateIncomingFiles,
  type PendingAttachment,
} from "./lib/attachments";
import {
  attachTaskToMessages,
  reconcileWindowsSnapshotLWW,
  subscribeWorkspaceEvents,
  updateInteractionInMessages,
  upsertActivityRecord,
  upsertChronologicalMessage,
  upsertInteractionMapLWW,
  upsertTaskBatchLWW,
  upsertTaskMapLWW,
  upsertWindowListLWW,
} from "./lib/browserEvents";
import {
  applyMuseTheme,
  getStoredAccentColor,
  getStoredThemeMode,
} from "./lib/theme";
import type {
  AccentColor,
  ActivityRecord,
  AgentStatusResponse,
  ApprovalRecord,
  BrowserDownloadRecord,
  BrowserInteraction,
  BrowserPermissions,
  BrowserTask,
  BrowserWindow,
  Chat,
  ChatAttachment,
  ChatMessage,
  ChatSSEEvent,
  MemoryFile,
  MemoryFileName,
  ScheduledTask,
  SettingsResponse,
  ShellApprovalPolicy,
  ThemeMode,
  WorkspaceSSEEvent,
} from "./types/contracts";
import { ActivityDetailModal } from "./components/ActivityDetailModal";
import { BrowserLiveViewPanel } from "./components/BrowserLiveViewPanel";
import { ChatWorkspace } from "./components/ChatWorkspace";
import { LeftIconRail } from "./components/LeftIconRail";
import { LoginGate } from "./components/LoginGate";
import { MemoryEditorModal } from "./components/MemoryEditorModal";
import {
  RightAgentPanel,
  type RightPanelTab,
} from "./components/RightAgentPanel";
import { SandboxFilesView } from "./components/SandboxFilesView";
import { ScheduledTasksModal } from "./components/ScheduledTasksModal";
import { SecureStoreModal } from "./components/SecureStoreModal";
import { SettingsModal, type SettingsTab } from "./components/SettingsModal";
import { ShortcutsModal } from "./components/ShortcutsModal";
import { SideChatsDrawer } from "./components/SideChatsDrawer";

export function App() {
  // Theme & User Bubble Accent
  const [themeMode, setThemeMode] = useState<ThemeMode>(getStoredThemeMode);
  const [accentColor, setAccentColor] =
    useState<AccentColor>(getStoredAccentColor);
  const [isDark, setIsDark] = useState<boolean>(() =>
    applyMuseTheme(getStoredThemeMode(), getStoredAccentColor())
  );

  // Auth Gate State
  const [authChecking, setAuthChecking] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [loginAgentName, setLoginAgentName] = useState("muse");

  // Layout & Navigation State
  const [activeView, setActiveView] = useState<"chat" | "files">("chat");
  const [sideDrawerOpen, setSideDrawerOpen] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth >= 1280 : true
  );
  const [rightPanelOpen, setRightPanelOpen] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth >= 1024 : false
  );
  const [rightPanelTab, setRightPanelTab] =
    useState<RightPanelTab>("activity");

  // Phase 2 Live View Split-Pane State
  const [liveViewOpen, setLiveViewOpen] = useState(false);
  const [activeBrowserWindowId, setActiveBrowserWindowId] = useState<
    string | null
  >(null);

  // Modals State
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] =
    useState<SettingsTab>("general");
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [tasksModalOpen, setTasksModalOpen] = useState(false);
  const [tasksModalCreate, setTasksModalCreate] = useState(false);
  const [editingMemoryFile, setEditingMemoryFile] =
    useState<MemoryFileName | null>(null);
  const [secureStoreInteraction, setSecureStoreInteraction] =
    useState<BrowserInteraction | null>(null);
  const [activityDetailTarget, setActivityDetailTarget] = useState<{
    activity: ActivityRecord | null;
    task: BrowserTask | null;
  } | null>(null);

  // Core Data State
  const [chats, setChats] = useState<Chat[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchingChats, setSearchingChats] = useState(false);

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [isStreaming, setIsStreaming] = useState(false);
  const [drafts, setDrafts] = useState<ChatDrafts>(() => new Map());
  const draft = drafts.get(activeChatId)?.text ?? "";
  const setDraft = (text: string) => setDrafts(prev => editDraft(prev, activeChatId, text));
  const [pendingAttachmentsByChat, setPendingAttachmentsByChat] = useState<
    Record<string, PendingAttachment[]>
  >({});
  const [uploadErrorsByChat, setUploadErrorsByChat] = useState<
    Record<string, string | null>
  >({});

  const [agentStatus, setAgentStatus] = useState<AgentStatusResponse | null>(
    null
  );
  const [activities, setActivities] = useState<ActivityRecord[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRecord[]>([]);
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [memoryFiles, setMemoryFiles] = useState<MemoryFile[]>([]);
  const [settingsData, setSettingsData] = useState<SettingsResponse | null>(
    null
  );

  // Phase 2 Browser Use State
  const [browserWindows, setBrowserWindows] = useState<BrowserWindow[]>([]);
  const [browserTasksById, setBrowserTasksById] = useState<
    Record<string, BrowserTask>
  >({});
  const [browserInteractionsById, setBrowserInteractionsById] = useState<
    Record<string, BrowserInteraction>
  >({});
  const [browserDownloads, setBrowserDownloads] = useState<
    BrowserDownloadRecord[]
  >([]);
  const [sidecarReady, setSidecarReady] = useState<boolean>(false);
  const [vaultAvailable, setVaultAvailable] = useState<boolean>(false);

  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const activeChatIdRef = useRef<string | null>(null);
  activeChatIdRef.current = activeChatId;
  const isStreamingRef = useRef<boolean>(false);
  isStreamingRef.current = isStreaming;
  const searchQueryRef = useRef<string>("");
  searchQueryRef.current = searchQuery;
  const pendingAttachmentsRef = useRef<Record<string, PendingAttachment[]>>({});
  pendingAttachmentsRef.current = pendingAttachmentsByChat;
  const cancelledUploadIdsRef = useRef<Set<string>>(new Set());

  const browserTasksList = useMemo(
    () =>
      Object.values(browserTasksById).sort(
        (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
      ),
    [browserTasksById]
  );

  // Apply theme & listen to OS theme changes when in "system" mode
  useEffect(() => {
    const apply = () => {
      setIsDark(applyMuseTheme(themeMode, accentColor));
    };
    apply();

    if (themeMode !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [themeMode, accentColor]);

  const clearWorkspaceState = useCallback(() => {
    streamAbortRef.current?.abort();
    for (const list of Object.values(pendingAttachmentsRef.current)) {
      for (const item of list) {
        if (item.previewUrl) {
          URL.revokeObjectURL(item.previewUrl);
        }
      }
    }
    cancelledUploadIdsRef.current.clear();
    setAuthenticated(false);
    setChats([]);
    setMessages([]);
    setPendingAttachmentsByChat({});
    setUploadErrorsByChat({});
    setBrowserWindows([]);
    setBrowserTasksById({});
    setBrowserInteractionsById({});
    setBrowserDownloads([]);
    setLiveViewOpen(false);
    setActiveBrowserWindowId(null);
    setSecureStoreInteraction(null);
    setActivityDetailTarget(null);
    setSettingsOpen(false);
    setEditingMemoryFile(null);
    setTasksModalOpen(false);
  }, []);

  // Global 401 Unauthorized handler -> immediately lock behind LoginGate
  useEffect(() => {
    setOnUnauthorized(() => {
      clearWorkspaceState();
    });
    return () => setOnUnauthorized(null);
  }, [clearWorkspaceState]);

  // Check Auth Status on Initial Boot
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await api.getAuthStatus();
        if (cancelled) return;
        if (res.agentName) setLoginAgentName(res.agentName);
        setAuthenticated(Boolean(res.authenticated));
      } catch {
        if (!cancelled) setAuthenticated(false);
      } finally {
        if (!cancelled) setAuthChecking(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshBrowserDownloads = useCallback(async () => {
    try {
      const list = await api.listBrowserDownloads();
      setBrowserDownloads(list);
    } catch {
      // ignore when browser routes are offline
    }
  }, []);

  /**
   * Reconciles live browser windows, tasks, and downloads via REST snapshots
   * (called on initial bootstrap and on every `/api/events` `connected` event).
   */
  const syncBrowserSnapshots = useCallback(
    async (chatId: string | null, isReconnect = false) => {
      const requests: [
        Promise<Awaited<ReturnType<typeof api.listBrowserWindows>>>,
        Promise<BrowserTask[]>,
        Promise<BrowserTask[]>,
        Promise<BrowserDownloadRecord[]>,
      ] = [
        api.listBrowserWindows(),
        api.listBrowserTasks({ limit: 50 }),
        chatId
          ? api.listBrowserTasks({ chatId, limit: 50 })
          : Promise.resolve([]),
        api.listBrowserDownloads(),
      ];

      const [winRes, allTasksRes, chatTasksRes, dlRes] =
        await Promise.allSettled(requests);

      if (winRes.status === "fulfilled") {
        const snap = winRes.value;
        setSidecarReady(snap.sidecarReady);
        setVaultAvailable(snap.vaultAvailable);
        setBrowserWindows((prev) => {
          const hadOpen = prev.some((w) => w.status === "open");
          const next = reconcileWindowsSnapshotLWW(prev, snap.windows);
          const hasOpenNow = next.some((w) => w.status === "open");
          if (hadOpen && !hasOpenNow) {
            setActiveBrowserWindowId(null);
            setLiveViewOpen((wasOpen) => {
              if (
                wasOpen &&
                typeof window !== "undefined" &&
                window.innerWidth >= 1024
              ) {
                setRightPanelOpen(true);
              }
              return false;
            });
          }
          return next;
        });
      }

      const combinedTasks: BrowserTask[] = [];
      if (allTasksRes.status === "fulfilled") {
        combinedTasks.push(...allTasksRes.value);
      }
      if (chatTasksRes.status === "fulfilled") {
        combinedTasks.push(...chatTasksRes.value);
      }

      if (combinedTasks.length > 0) {
        setBrowserTasksById((prev) => upsertTaskBatchLWW(prev, combinedTasks));
        for (const t of combinedTasks) {
          if (t.pendingInteraction) {
            const ix = t.pendingInteraction;
            setBrowserInteractionsById((prev) =>
              upsertInteractionMapLWW(prev, ix)
            );
          }
        }
      }

      if (dlRes.status === "fulfilled") {
        setBrowserDownloads(dlRes.value);
      }

      // On SSE reconnect while idle, reconcile active chat messages to recover any missed interaction/report bubbles
      if (isReconnect && chatId && !isStreamingRef.current) {
        try {
          const msgRes = await api.getChatMessages(chatId, 100);
          if (
            activeChatIdRef.current === chatId &&
            !isStreamingRef.current
          ) {
            setMessages(msgRes.messages);
          }
        } catch {
          // ignore
        }
      }
    },
    []
  );

  const refreshSidebarTelemetry = useCallback(async () => {
    const [statusRes, actRes, appRes, taskRes, memRes] =
      await Promise.allSettled([
        api.getAgentStatus(),
        api.listActivities(50),
        api.listApprovals(),
        api.listTasks(),
        api.listMemoryFiles(),
      ]);

    if (statusRes.status === "fulfilled") setAgentStatus(statusRes.value);
    if (actRes.status === "fulfilled") setActivities(actRes.value);
    if (appRes.status === "fulfilled") setApprovals(appRes.value);
    if (taskRes.status === "fulfilled") setTasks(taskRes.value);
    if (memRes.status === "fulfilled") setMemoryFiles(memRes.value);
  }, []);

  const refreshSettings = useCallback(async () => {
    try {
      const s = await api.getSettings();
      setSettingsData(s);
      if (s.appearance?.theme) {
        setThemeMode(s.appearance.theme);
      }
      if (s.appearance?.accentColor) {
        setAccentColor(s.appearance.accentColor);
      }
    } catch {
      // ignore
    }
  }, []);

  // Bootstrap workspace data once authenticated
  const bootstrapWorkspace = useCallback(async () => {
    const [chatsRes] = await Promise.allSettled([
      api.listChats(),
      refreshSidebarTelemetry(),
      refreshSettings(),
      syncBrowserSnapshots(activeChatIdRef.current, false),
    ]);

    if (chatsRes.status === "fulfilled") {
      const list = chatsRes.value;
      setChats(list);
      const main = list.find((c) => c.isMain) ?? list[0] ?? null;
      if (main) {
        setActiveChatId((prev) =>
          prev && list.some((c) => c.id === prev) ? prev : main.id
        );
      }
    }
  }, [refreshSettings, refreshSidebarTelemetry, syncBrowserSnapshots]);

  useEffect(() => {
    if (!authenticated) return;
    void bootstrapWorkspace();

    const timer = window.setInterval(() => {
      void refreshSidebarTelemetry();
    }, 12000);
    return () => window.clearInterval(timer);
  }, [authenticated, bootstrapWorkspace, refreshSidebarTelemetry]);

  const closeBrowserWindowInState = useCallback((closedWindowId: string) => {
    setBrowserWindows((prev) => {
      const remaining = prev.filter((w) => w.id !== closedWindowId);
      const remainingOpen = remaining.filter((w) => w.status === "open");
      if (remainingOpen.length === 0) {
        setActiveBrowserWindowId(null);
        setLiveViewOpen((wasOpen) => {
          if (
            wasOpen &&
            typeof window !== "undefined" &&
            window.innerWidth >= 1024
          ) {
            setRightPanelOpen(true);
          }
          return false;
        });
      } else {
        setActiveBrowserWindowId((currId) =>
          currId === closedWindowId ? remainingOpen[0].id : currId
        );
      }
      return remaining;
    });
  }, []);

  // Global Authenticated Workspace SSE Event Bus (`GET /api/events`)
  useEffect(() => {
    if (!authenticated) return;
    let hasConnectedOnce = false;

    const handleTaskUpsert = (task: BrowserTask) => {
      setBrowserTasksById((prev) => upsertTaskMapLWW(prev, task));
      if (task.pendingInteraction) {
        const ix = task.pendingInteraction;
        setBrowserInteractionsById((prev) =>
          upsertInteractionMapLWW(prev, ix)
        );
      }
      if (task.chatId === activeChatIdRef.current) {
        setMessages((prev) => attachTaskToMessages(prev, task));
      }
    };

    const handleWorkspaceEvent = (evt: WorkspaceSSEEvent) => {
      switch (evt.type) {
        case "connected": {
          const isReconnect = hasConnectedOnce;
          hasConnectedOnce = true;
          setSidecarReady(Boolean(evt.data.sidecarReady));
          setVaultAvailable(Boolean(evt.data.vaultAvailable));
          void syncBrowserSnapshots(activeChatIdRef.current, isReconnect);
          break;
        }

        case "browser_window_updated": {
          const win = evt.data.window;
          if (win.status === "closed") {
            closeBrowserWindowInState(win.id);
          } else {
            setBrowserWindows((prev) => upsertWindowListLWW(prev, win));
          }
          break;
        }

        case "browser_window_closed": {
          closeBrowserWindowInState(evt.data.windowId);
          break;
        }

        case "browser_task_created":
        case "browser_task_updated": {
          handleTaskUpsert(evt.data.task);
          break;
        }

        case "browser_interaction_created": {
          const { interaction, message } = evt.data;
          setBrowserInteractionsById((prev) =>
            upsertInteractionMapLWW(prev, interaction)
          );
          if (interaction.chatId === activeChatIdRef.current) {
            const msgToInsert: ChatMessage = message
              ? {
                  ...message,
                  kind: message.kind ?? "browser_interaction",
                  browserInteractions:
                    message.browserInteractions &&
                    message.browserInteractions.length > 0
                      ? message.browserInteractions
                      : [interaction],
                }
              : {
                  id:
                    interaction.messageId ||
                    `browser-interaction-${interaction.id}`,
                  chatId: interaction.chatId,
                  role: "assistant",
                  kind: "browser_interaction",
                  content: "",
                  browserInteractions: [interaction],
                  browserTaskId: interaction.taskId,
                  createdAt: interaction.createdAt,
                };

            setMessages((prev) =>
              upsertChronologicalMessage(prev, msgToInsert)
            );
          }
          break;
        }

        case "browser_interaction_updated": {
          const { interaction } = evt.data;
          setBrowserInteractionsById((prev) =>
            upsertInteractionMapLWW(prev, interaction)
          );
          setSecureStoreInteraction((curr) =>
            curr && curr.id === interaction.id && interaction.status !== "pending"
              ? null
              : curr
          );
          if (interaction.chatId === activeChatIdRef.current) {
            setMessages((prev) =>
              updateInteractionInMessages(prev, interaction)
            );
          }
          break;
        }

        case "browser_task_completed":
        case "browser_task_failed":
        case "browser_task_cancelled": {
          const { task, reportMessage } = evt.data;
          handleTaskUpsert(task);
          if (
            reportMessage &&
            reportMessage.chatId === activeChatIdRef.current
          ) {
            setMessages((prev) =>
              upsertChronologicalMessage(prev, reportMessage)
            );
          }
          if (!searchQueryRef.current.trim()) {
            api
              .listChats()
              .then(setChats)
              .catch(() => {});
          }
          void refreshSidebarTelemetry();
          break;
        }

        case "browser_download": {
          const dl = evt.data.download;
          setBrowserDownloads((prev) => [
            dl,
            ...prev.filter((d) => d.id !== dl.id),
          ]);
          break;
        }

        case "activity_update": {
          const act = evt.data.activity;
          setActivities((prev) => upsertActivityRecord(prev, act));
          break;
        }
      }
    };

    const unsubscribe = subscribeWorkspaceEvents({
      onEvent: handleWorkspaceEvent,
    });

    return () => {
      unsubscribe();
    };
  }, [
    authenticated,
    closeBrowserWindowInState,
    refreshSidebarTelemetry,
    syncBrowserSnapshots,
  ]);

  // Keep activeBrowserWindowId pointed at an open window if current is unset
  useEffect(() => {
    const openWins = browserWindows.filter((w) => w.status === "open");
    if (openWins.length === 0) {
      if (activeBrowserWindowId !== null) {
        setActiveBrowserWindowId(null);
      }
      return;
    }
    if (
      !activeBrowserWindowId ||
      !openWins.some((w) => w.id === activeBrowserWindowId)
    ) {
      setActiveBrowserWindowId(openWins[0].id);
    }
  }, [browserWindows, activeBrowserWindowId]);

  // 200ms Debounced Server-Side Chat Search (`GET /api/chats?q=...`)
  useEffect(() => {
    if (!authenticated) return;
    const handle = window.setTimeout(async () => {
      setSearchingChats(true);
      try {
        const list = await api.listChats(searchQuery);
        setChats(list);
      } catch {
        // ignore
      } finally {
        setSearchingChats(false);
      }
    }, 200);
    return () => window.clearTimeout(handle);
  }, [authenticated, searchQuery]);

  // Load Messages + Chat Browser Tasks when activeChatId changes
  useEffect(() => {
    if (!authenticated || !activeChatId) return;
    let cancelled = false;
    setLoadingMessages(true);
    (async () => {
      const [msgRes, chatTasksRes] = await Promise.allSettled([
        api.getChatMessages(activeChatId, 100),
        api.listBrowserTasks({ chatId: activeChatId, limit: 50 }),
      ]);

      if (cancelled) return;

      if (msgRes.status === "fulfilled") {
        const loadedMsgs = msgRes.value.messages;
        setMessages(loadedMsgs);

        const embeddedTasks: BrowserTask[] = [];
        for (const m of loadedMsgs) {
          if (m.browserTasks) embeddedTasks.push(...m.browserTasks);
          if (m.browserInteractions) {
            for (const ix of m.browserInteractions) {
              setBrowserInteractionsById((prev) =>
                upsertInteractionMapLWW(prev, ix)
              );
            }
          }
        }
        if (embeddedTasks.length > 0) {
          setBrowserTasksById((prev) =>
            upsertTaskBatchLWW(prev, embeddedTasks)
          );
        }
      } else {
        setMessages([]);
      }

      if (chatTasksRes.status === "fulfilled" && chatTasksRes.value.length > 0) {
        const chatTasks = chatTasksRes.value;
        setBrowserTasksById((prev) => upsertTaskBatchLWW(prev, chatTasks));
        for (const t of chatTasks) {
          if (t.pendingInteraction) {
            const ix = t.pendingInteraction;
            setBrowserInteractionsById((prev) =>
              upsertInteractionMapLWW(prev, ix)
            );
          }
        }
      }

      setLoadingMessages(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [authenticated, activeChatId]);

  // Global Keyboard Shortcuts (`Ctrl+,`, `Ctrl+/`, `Ctrl+K`, `Ctrl+Shift+O`, `Esc`)
  useEffect(() => {
    if (!authenticated) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key === ",") {
        e.preventDefault();
        setSettingsInitialTab("general");
        setSettingsOpen((v) => !v);
        return;
      }
      if (mod && e.key === "/") {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSideDrawerOpen(true);
        requestAnimationFrame(() => searchInputRef.current?.focus());
        return;
      }
      if (mod && e.shiftKey && e.key.toLowerCase() === "o") {
        e.preventDefault();
        void handleCreateSideChat();
        return;
      }
      if (e.key === "Escape") {
        if (shortcutsOpen) setShortcutsOpen(false);
        else if (secureStoreInteraction) setSecureStoreInteraction(null);
        else if (activityDetailTarget) setActivityDetailTarget(null);
        else if (editingMemoryFile) setEditingMemoryFile(null);
        else if (tasksModalOpen) setTasksModalOpen(false);
        else if (settingsOpen) setSettingsOpen(false);
        else if (window.innerWidth < 1024) {
          if (liveViewOpen) setLiveViewOpen(false);
          else {
            setSideDrawerOpen(false);
            setRightPanelOpen(false);
          }
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  // Update browser tab title dynamically
  useEffect(() => {
    const name = agentStatus?.agent?.name || loginAgentName || "muse";
    document.title = name;
  }, [agentStatus?.agent?.name, loginAgentName]);

  // Actions
  const handleSelectChat = (chatId: string) => {
    if (chatId === activeChatId) {
      setActiveView("chat");
      return;
    }
    streamAbortRef.current?.abort();
    setIsStreaming(false);
    setActiveChatId(chatId);
    setActiveView("chat");
  };

  const handleCreateSideChat = async () => {
    try {
      const created = await api.createChat();
      setChats((prev) => {
        const main = prev.filter((c) => c.isMain);
        const others = prev.filter((c) => !c.isMain && c.id !== created.id);
        return [...main, created, ...others];
      });
      setActiveChatId(created.id);
      setActiveView("chat");
      if (window.innerWidth < 1024) {
        setSideDrawerOpen(false);
      }
      requestAnimationFrame(() => composerRef.current?.focus());
    } catch {
      // ignore
    }
  };

  const handleRenameChat = async (chatId: string, title: string) => {
    const updated = await api.renameChat(chatId, title);
    setChats((prev) => prev.map((c) => (c.id === chatId ? updated : c)));
  };

  const handleDeleteChat = async (chatId: string) => {
    await api.deleteChat(chatId);
    setDrafts(prev => editDraft(prev, chatId, ""));
    const orphaned = pendingAttachmentsRef.current[chatId] ?? [];
    for (const item of orphaned) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
    setPendingAttachmentsByChat((prev) => {
      if (!prev[chatId]) return prev;
      const copy = { ...prev };
      delete copy[chatId];
      return copy;
    });
    setUploadErrorsByChat((prev) => {
      if (!prev[chatId]) return prev;
      const copy = { ...prev };
      delete copy[chatId];
      return copy;
    });
    setChats((prev) => {
      const remaining = prev.filter((c) => c.id !== chatId);
      if (activeChatId === chatId) {
        const fallback =
          remaining.find((c) => c.isMain) ?? remaining[0] ?? null;
        setActiveChatId(fallback?.id ?? null);
      }
      return remaining;
    });
  };

  const handleDraftInChat = (text: string) => {
    setActiveView("chat");
    setDraft(text);
    if (window.innerWidth < 1024) {
      setRightPanelOpen(false);
    }
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(text.length, text.length);
      }
    });
  };

  const ensureTargetChatId = async (): Promise<string> => {
    if (activeChatIdRef.current) return activeChatIdRef.current;
    const created = await api.createChat();
    setChats((prev) => [created, ...prev.filter((c) => c.id !== created.id)]);
    setActiveChatId(created.id);
    setDrafts(prev => attachDraft(prev, created.id));
    activeChatIdRef.current = created.id;
    return created.id;
  };

  const handleUploadFiles = async (files: File[]) => {
    if (files.length === 0) return;
    let targetChatId: string;
    try {
      targetChatId = await ensureTargetChatId();
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message : "Unable to initialize chat.";
      setUploadErrorsByChat((prev) => ({
        ...prev,
        __global__: errMsg,
      }));
      return;
    }

    const existingList = pendingAttachmentsRef.current[targetChatId] ?? [];
    const { accepted, errors } = validateIncomingFiles(
      files,
      existingList.length
    );

    setUploadErrorsByChat((prev) => ({
      ...prev,
      [targetChatId]: errors.length > 0 ? errors.join(" ") : null,
    }));

    if (accepted.length === 0) return;

    await Promise.all(
      accepted.map(async (file, idx) => {
        const localId = `pending-${Date.now()}-${idx}-${Math.random()
          .toString(36)
          .slice(2, 8)}`;
        const filename = normalizeUploadFilename(file, idx);
        const kind = inferAttachmentKind(file.type, filename);
        const previewUrl =
          kind === "image" ? URL.createObjectURL(file) : undefined;

        const pendingItem: PendingAttachment = {
          localId,
          chatId: targetChatId,
          filename,
          mimeType: file.type || "application/octet-stream",
          sizeBytes: file.size,
          kind,
          status: "uploading",
          previewUrl,
        };

        setPendingAttachmentsByChat((prev) =>
          addPendingAttachment(prev, pendingItem)
        );

        try {
          const buffer = await file.arrayBuffer();
          const dataBase64 = arrayBufferToBase64(buffer);
          const uploaded = await api.uploadChatAttachment(targetChatId, {
            filename,
            mimeType: file.type || undefined,
            dataBase64,
          });

          if (previewUrl) {
            URL.revokeObjectURL(previewUrl);
          }

          if (cancelledUploadIdsRef.current.has(localId)) {
            cancelledUploadIdsRef.current.delete(localId);
            void api.deleteAttachment(uploaded.id).catch(() => {});
            return;
          }

          setPendingAttachmentsByChat((prev) =>
            markPendingAttachmentReady(prev, targetChatId, localId, uploaded)
          );
        } catch (err) {
          if (previewUrl) {
            URL.revokeObjectURL(previewUrl);
          }
          const wasCancelled = cancelledUploadIdsRef.current.has(localId);
          cancelledUploadIdsRef.current.delete(localId);
          setPendingAttachmentsByChat(
            (prev) => removePendingAttachment(prev, targetChatId, localId).next
          );
          if (!wasCancelled) {
            const msg =
              err instanceof Error ? err.message : "Upload failed";
            setUploadErrorsByChat((prev) => ({
              ...prev,
              [targetChatId]: `Failed to upload "${filename}": ${msg}`,
            }));
          }
        }
      })
    );
  };

  const handleRemovePendingAttachment = (localId: string) => {
    const chatId = activeChatIdRef.current;
    if (!chatId) return;
    const current = pendingAttachmentsRef.current[chatId] ?? [];
    const target = current.find((p) => p.localId === localId);
    if (!target) return;

    if (target.status === "uploading") {
      cancelledUploadIdsRef.current.add(localId);
    }
    if (target.previewUrl) {
      URL.revokeObjectURL(target.previewUrl);
    }
    setPendingAttachmentsByChat(
      (prev) => removePendingAttachment(prev, chatId, localId).next
    );
    if (target.attachment?.id) {
      void api.deleteAttachment(target.attachment.id).catch(() => {});
    }
  };

  const handleDismissUploadError = () => {
    const key = activeChatIdRef.current || "__global__";
    setUploadErrorsByChat((prev) => ({
      ...prev,
      [key]: null,
      __global__: null,
    }));
  };

  // Send message + handle turn SSE event types (with `task.id` deduplication)
  const handleSendMessage = async (
    content: string,
    options?: { includePendingAttachments?: boolean }
  ) => {
    if (activeChatId !== activeChatIdRef.current) return;
    const targetChatId = await ensureTargetChatId();
    if (targetChatId !== activeChatIdRef.current) return;
    const includePending = options?.includePendingAttachments !== false;
    const pendingForChat = includePending
      ? pendingAttachmentsRef.current[targetChatId] ?? []
      : [];

    if (includePending && pendingForChat.some((p) => p.status === "uploading")) {
      return;
    }

    const readyAttachments: ChatAttachment[] = includePending
      ? pendingForChat
          .filter((p) => p.status === "ready" && Boolean(p.attachment))
          .map((p) => p.attachment!)
      : [];
    const attachmentIds = readyAttachments.map((a) => a.id);

    if (!content.trim() && attachmentIds.length === 0) {
      return;
    }

    const optimisticUserId = `temp-user-${Date.now()}`;
    const optimisticAssistantId = `temp-assistant-${Date.now()}`;
    const nowIso = new Date().toISOString();

    if (includePending && pendingForChat.length > 0) {
      for (const item of pendingForChat) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
      setPendingAttachmentsByChat((prev) => {
        if (!prev[targetChatId]) return prev;
        const copy = { ...prev };
        delete copy[targetChatId];
        return copy;
      });
      setUploadErrorsByChat((prev) => ({
        ...prev,
        [targetChatId]: null,
      }));
    }

    const sent = includePending ? drafts.get(activeChatId) : undefined;
    if (sent) setDrafts(prev => clearSentDraft(prev, targetChatId, sent));
    setIsStreaming(true);

    setMessages((prev) => [
      ...prev,
      {
        id: optimisticUserId,
        chatId: targetChatId,
        role: "user",
        content,
        attachments:
          readyAttachments.length > 0 ? readyAttachments : undefined,
        createdAt: nowIso,
      },
      {
        id: optimisticAssistantId,
        chatId: targetChatId,
        role: "assistant",
        content: "",
        toolCalls: [],
        createdAt: nowIso,
        isStreaming: true,
      },
    ]);

    const abortCtrl = new AbortController();
    streamAbortRef.current = abortCtrl;
    let currentAssistantId = optimisticAssistantId;

    const handleSSEEvent = (evt: ChatSSEEvent) => {
      if (activeChatIdRef.current !== targetChatId) return;

      switch (evt.type) {
        case "user_message": {
          const realUser = evt.data.message;
          const userTs = Date.parse(realUser.createdAt);
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id === optimisticUserId) {
                return {
                  ...realUser,
                  attachments: realUser.attachments ?? m.attachments,
                };
              }
              if (
                m.id === currentAssistantId &&
                !Number.isNaN(userTs) &&
                Date.parse(m.createdAt) <= userTs
              ) {
                return {
                  ...m,
                  createdAt: new Date(userTs + 1).toISOString(),
                };
              }
              return m;
            })
          );
          break;
        }

        case "assistant_start": {
          const realId = evt.data.messageId;
          const serverCreatedAt = evt.data.createdAt;
          const prevId = currentAssistantId;
          currentAssistantId = realId;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === prevId
                ? { ...m, id: realId, createdAt: serverCreatedAt ?? m.createdAt }
                : m
            )
          );
          break;
        }

        case "text_delta": {
          const targetId = evt.data.messageId || currentAssistantId;
          setMessages((prev) => {
            const exists = prev.some((m) => m.id === targetId);
            if (!exists) {
              return prev.map((m) =>
                m.id === currentAssistantId
                  ? {
                      ...m,
                      id: targetId,
                      content: m.content + (evt.data.delta ?? ""),
                    }
                  : m
              );
            }
            return prev.map((m) =>
              m.id === targetId
                ? { ...m, content: m.content + (evt.data.delta ?? "") }
                : m
            );
          });
          currentAssistantId = targetId;
          break;
        }

        case "tool_start": {
          const targetId = evt.data.messageId || currentAssistantId;
          const tc = evt.data.toolCall;
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== targetId && m.id !== currentAssistantId) return m;
              const existing = m.toolCalls ?? [];
              const idx = existing.findIndex((x) => x.id === tc.id);
              const nextCalls =
                idx >= 0
                  ? existing.map((x, i) => (i === idx ? tc : x))
                  : [...existing, tc];
              return { ...m, id: targetId, toolCalls: nextCalls };
            })
          );
          currentAssistantId = targetId;
          break;
        }

        case "approval_required": {
          const { toolCallId, approval } = evt.data;
          setApprovals((prev) => [
            approval,
            ...prev.filter((a) => a.id !== approval.id),
          ]);
          setMessages((prev) =>
            prev.map((m) => {
              if (!m.toolCalls?.some((t) => t.id === toolCallId)) return m;
              return {
                ...m,
                toolCalls: m.toolCalls.map((t) =>
                  t.id === toolCallId
                    ? {
                        ...t,
                        status: "awaiting_approval",
                        approvalId: approval.id,
                      }
                    : t
                ),
              };
            })
          );
          break;
        }

        case "tool_result": {
          const tc = evt.data.toolCall;
          setMessages((prev) =>
            prev.map((m) => {
              if (
                m.id !== evt.data.messageId &&
                m.id !== currentAssistantId &&
                !m.toolCalls?.some((x) => x.id === tc.id)
              ) {
                return m;
              }
              const existing = m.toolCalls ?? [];
              const idx = existing.findIndex((x) => x.id === tc.id);
              const nextCalls =
                idx >= 0
                  ? existing.map((x, i) => (i === idx ? tc : x))
                  : [...existing, tc];
              return { ...m, toolCalls: nextCalls };
            })
          );
          break;
        }

        case "browser_task_created":
        case "browser_task_updated": {
          const task = evt.data.task;
          setBrowserTasksById((prev) => upsertTaskMapLWW(prev, task));
          setMessages((prev) => attachTaskToMessages(prev, task));
          break;
        }

        case "browser_window_updated": {
          const win = evt.data.window;
          if (win.status === "closed") {
            closeBrowserWindowInState(win.id);
          } else {
            setBrowserWindows((prev) => upsertWindowListLWW(prev, win));
          }
          break;
        }

        case "activity_update": {
          const act = evt.data.activity;
          setActivities((prev) => upsertActivityRecord(prev, act));
          break;
        }

        case "chat_updated": {
          const updatedChat = evt.data.chat;
          setChats((prev) => {
            const exists = prev.some((c) => c.id === updatedChat.id);
            if (!exists) return [updatedChat, ...prev];
            return prev.map((c) =>
              c.id === updatedChat.id ? updatedChat : c
            );
          });
          break;
        }

        case "done": {
          const finalMsg = evt.data.message;
          if (finalMsg) {
            if (finalMsg.browserTasks && finalMsg.browserTasks.length > 0) {
              setBrowserTasksById((prev) =>
                upsertTaskBatchLWW(prev, finalMsg.browserTasks ?? [])
              );
            }
            setMessages((prev) =>
              prev.map((m) =>
                m.id === currentAssistantId || m.id === finalMsg.id
                  ? {
                      ...finalMsg,
                      toolCalls:
                        finalMsg.toolCalls && finalMsg.toolCalls.length > 0
                          ? finalMsg.toolCalls
                          : m.toolCalls,
                      browserTasks:
                        finalMsg.browserTasks &&
                        finalMsg.browserTasks.length > 0
                          ? finalMsg.browserTasks
                          : m.browserTasks,
                      isStreaming: false,
                    }
                  : m
              )
            );
          } else {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === currentAssistantId ? { ...m, isStreaming: false } : m
              )
            );
          }
          break;
        }

        case "error": {
          const errText = evt.data.message || "Generation stopped.";
          setMessages((prev) =>
            prev.map((m) =>
              m.id === currentAssistantId
                ? {
                    ...m,
                    isStreaming: false,
                    streamError:
                      evt.data.code === "ABORTED" ? undefined : errText,
                  }
                : m
            )
          );
          break;
        }
      }
    };

    try {
      await api.streamMessage(
        targetChatId,
        content,
        {
          signal: abortCtrl.signal,
          onEvent: handleSSEEvent,
        },
        attachmentIds
      );
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") {
        const msg =
          err instanceof Error ? err.message : "Connection interrupted";
        setMessages((prev) =>
          prev.map((m) =>
            m.id === currentAssistantId
              ? { ...m, isStreaming: false, streamError: msg }
              : m
          )
        );
      } else {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === currentAssistantId ? { ...m, isStreaming: false } : m
          )
        );
      }
    } finally {
      setIsStreaming(false);
      streamAbortRef.current = null;
      void refreshSidebarTelemetry();
      void refreshSettings();
      if (!searchQuery.trim()) {
        api
          .listChats()
          .then(setChats)
          .catch(() => {});
      }
    }
  };

  const handleAbortStream = async () => {
    streamAbortRef.current?.abort();
    if (activeChatId) {
      try {
        await api.abortChat(activeChatId);
      } catch {
        // ignore
      }
    }
    setIsStreaming(false);
  };

  const handleDeleteMessage = async (messageId: string) => {
    if (!activeChatId) return;
    await api.deleteMessage(activeChatId, messageId);
    setMessages((prev) => prev.filter((m) => m.id !== messageId));
  };

  const handleDecideApproval = async (
    approvalId: string,
    decision: "allow_once" | "deny"
  ) => {
    const updated = await api.decideApproval(approvalId, decision);
    setApprovals((prev) =>
      prev.map((a) => (a.id === approvalId ? updated : a))
    );
    setMessages((prev) =>
      prev.map((m) => {
        if (!m.toolCalls) return m;
        return {
          ...m,
          toolCalls: m.toolCalls.map((tc) => {
            if (
              tc.approvalId === approvalId ||
              tc.id === updated.toolCallId
            ) {
              return {
                ...tc,
                status: decision === "allow_once" ? "running" : "denied",
              };
            }
            return tc;
          }),
        };
      })
    );
  };

  // Browser UI Handlers
  const handleOpenLiveView = useCallback(
    (windowId?: string, taskId?: string) => {
      const openWins = browserWindows.filter((w) => w.status === "open");
      const hasRequestedOpen = Boolean(
        windowId && openWins.some((w) => w.id === windowId)
      );

      // If window already closed and no open windows remain, show Activity Detail summary if task exists
      if (!hasRequestedOpen && openWins.length === 0 && taskId) {
        const t = browserTasksById[taskId];
        if (t) {
          setActivityDetailTarget({ activity: null, task: t });
          return;
        }
      }

      setActiveView("chat");
      if (hasRequestedOpen && windowId) {
        setActiveBrowserWindowId(windowId);
      } else if (openWins[0]) {
        setActiveBrowserWindowId(openWins[0].id);
      }
      setLiveViewOpen(true);
    },
    [browserWindows, browserTasksById]
  );

  const handleTakeoverBrowserFromCard = useCallback(
    async (windowId: string, _taskId: string) => {
      setActiveView("chat");
      setActiveBrowserWindowId(windowId);
      setLiveViewOpen(true);
      const res = await api.takeoverBrowserWindow(windowId);
      setBrowserWindows((prev) => upsertWindowListLWW(prev, res.window));
      if (res.task) {
        const updatedTask = res.task;
        setBrowserTasksById((prev) => upsertTaskMapLWW(prev, updatedTask));
        setMessages((prev) => attachTaskToMessages(prev, updatedTask));
      }
    },
    []
  );

  const handleInteractionUpdated = useCallback(
    (updated: BrowserInteraction) => {
      setBrowserInteractionsById((prev) =>
        upsertInteractionMapLWW(prev, updated)
      );
      setMessages((prev) => updateInteractionInMessages(prev, updated));
    },
    []
  );

  const handleCancelBrowserTask = useCallback(async (taskId: string) => {
    const cancelled = await api.cancelBrowserTask(taskId, true);
    setBrowserTasksById((prev) => upsertTaskMapLWW(prev, cancelled));
    setMessages((prev) => attachTaskToMessages(prev, cancelled));
  }, []);

  const handleToggleRightOrExitLiveView = () => {
    if (liveViewOpen) {
      setLiveViewOpen(false);
      setRightPanelOpen(true);
      return;
    }
    setRightPanelOpen((v) => !v);
  };

  // Theme & Settings Handlers
  const handleThemeChange = (mode: ThemeMode) => {
    setThemeMode(mode);
    void api.updateSettings({ appearance: { theme: mode } }).catch(() => {});
  };

  const handleAccentChange = (accent: AccentColor) => {
    setAccentColor(accent);
    void api
      .updateSettings({ appearance: { accentColor: accent } })
      .catch(() => {});
  };

  const handlePolicyChange = async (policy: ShellApprovalPolicy) => {
    await api.updateSettings({
      permissions: { shellApprovalPolicy: policy },
    });
    await refreshSettings();
  };

  const handleBrowserPermissionsChange = async (
    nextBrowserPerms: Partial<BrowserPermissions>
  ) => {
    await api.updateSettings({
      permissions: {
        browser: {
          ...nextBrowserPerms,
          uploadFiles: "deny",
        },
      },
    });
    await refreshSettings();
  };

  const handleRevokeDevice = async (deviceId: string) => {
    await api.revokeDevice(deviceId);
    await refreshSettings();
  };

  // Scheduled Tasks Handlers
  const handleCreateTask = async (payload: {
    title: string;
    prompt: string;
    cronExpr: string;
    status: "active" | "paused";
  }) => {
    await api.createTask(payload);
    const list = await api.listTasks();
    setTasks(list);
  };

  const handleToggleTaskStatus = async (task: ScheduledTask) => {
    const nextStatus = task.status === "active" ? "paused" : "active";
    await api.updateTask(task.id, { status: nextStatus });
    const list = await api.listTasks();
    setTasks(list);
  };

  const handleRunTaskNow = async (taskId: string) => {
    await api.runTaskNow(taskId);
    await refreshSidebarTelemetry();
  };

  const handleDeleteTask = async (taskId: string) => {
    await api.deleteTask(taskId);
    setTasks((prev) => prev.filter((t) => t.id !== taskId));
  };

  // Memory & Identity Handlers
  const handleSaveMemoryFile = async (
    filename: MemoryFileName,
    content: string
  ) => {
    const saved = await api.saveMemoryFile(filename, content);
    setMemoryFiles((prev) => {
      const exists = prev.some((f) => f.name === filename);
      if (!exists) return [...prev, saved];
      return prev.map((f) => (f.name === filename ? saved : f));
    });
  };

  const handleUpdateAgentIdentity = async (payload: {
    name?: string;
    avatarPreset?: string;
  }) => {
    await api.updateAgentIdentity(payload);
    await refreshSidebarTelemetry();
  };

  const handleLogout = async () => {
    try {
      await api.logout();
    } catch {
      // ignore
    }
    clearWorkspaceState();
  };

  // Boot Loading Screen (never renders chat/sandbox data before auth check completes)
  if (authChecking) {
    return (
      <div className="h-[100dvh] w-full bg-[var(--bg-primary)] flex items-center justify-center">
        <div className="w-6 h-6 rounded-full border-2 border-[var(--text-tertiary)] border-t-transparent animate-spin" />
      </div>
    );
  }

  // Strict Login Gate
  if (!authenticated) {
    return (
      <LoginGate
        agentName={loginAgentName}
        onAuthenticated={() => {
          setAuthenticated(true);
        }}
      />
    );
  }

  const currentChat = chats.find((c) => c.id === activeChatId) ?? null;
  const mainChat = chats.find((c) => c.isMain) ?? chats[0] ?? null;
  const activePendingAttachments = activeChatId
    ? pendingAttachmentsByChat[activeChatId] ?? []
    : [];
  const activeUploadError =
    (activeChatId ? uploadErrorsByChat[activeChatId] : null) ??
    uploadErrorsByChat.__global__ ??
    null;

  return (
    <div className="h-[100dvh] w-full overflow-hidden bg-[var(--bg-primary)] text-[var(--text-primary)] flex">
      {/* Surface 1: Far-Left 52px Icon Rail */}
      <LeftIconRail
        activeView={activeView}
        isDark={isDark}
        onSelectChatView={() => setActiveView("chat")}
        onFocusSearch={() => {
          setActiveView("chat");
          setSideDrawerOpen(true);
          requestAnimationFrame(() => searchInputRef.current?.focus());
        }}
        onToggleFilesView={() =>
          setActiveView((v) => (v === "files" ? "chat" : "files"))
        }
        onOpenTasksModal={() => {
          setTasksModalCreate(false);
          setTasksModalOpen(true);
        }}
        onOpenSandboxInspector={() => {
          setSettingsInitialTab("sandbox");
          setSettingsOpen(true);
        }}
        onOpenSettings={() => {
          setSettingsInitialTab("general");
          setSettingsOpen(true);
        }}
        onOpenShortcuts={() => setShortcutsOpen(true)}
        onToggleThemeQuick={() =>
          handleThemeChange(isDark ? "light" : "dark")
        }
      />

      {/* Surface 2: Collapsible 256px Side Chats Drawer (auto-collapses on narrow viewports when Live View is open) */}
      <SideChatsDrawer
        open={sideDrawerOpen && !liveViewOpen}
        chats={chats}
        activeChatId={activeChatId}
        searchQuery={searchQuery}
        searching={searchingChats}
        searchInputRef={searchInputRef}
        onSearchChange={setSearchQuery}
        onSelectChat={handleSelectChat}
        onCreateSideChat={() => void handleCreateSideChat()}
        onRenameChat={handleRenameChat}
        onDeleteChat={handleDeleteChat}
        onCloseMobile={() => {
          if (window.innerWidth < 1024) setSideDrawerOpen(false);
        }}
      />

      {/* Surface 3: Center Chat Workspace OR Persistent Sandbox Files & Downloads Explorer */}
      {activeView === "files" ? (
        <SandboxFilesView
          browserDownloads={browserDownloads}
          onRefreshDownloads={refreshBrowserDownloads}
          onBackToChat={() => setActiveView("chat")}
          onOpenMemoryEditor={(fname) => setEditingMemoryFile(fname)}
        />
      ) : (
        <ChatWorkspace
          currentChat={currentChat}
          messages={messages}
          loadingMessages={loadingMessages}
          isStreaming={isStreaming}
          draft={draft}
          composerRef={composerRef}
          pendingAttachments={activePendingAttachments}
          uploadError={activeUploadError}
          approvals={approvals}
          agentStatus={agentStatus}
          browserWindows={browserWindows}
          browserTasksById={browserTasksById}
          browserInteractionsById={browserInteractionsById}
          sideDrawerOpen={sideDrawerOpen && !liveViewOpen}
          rightPanelOpen={rightPanelOpen}
          liveViewOpen={liveViewOpen}
          onDraftChange={setDraft}
          onUploadFiles={handleUploadFiles}
          onRemovePendingAttachment={handleRemovePendingAttachment}
          onDismissUploadError={handleDismissUploadError}
          onSendMessage={handleSendMessage}
          onAbortStream={handleAbortStream}
          onDeleteMessage={handleDeleteMessage}
          onDecideApproval={handleDecideApproval}
          onToggleSideDrawer={() => {
            if (liveViewOpen) {
              setLiveViewOpen(false);
              setSideDrawerOpen(true);
            } else {
              setSideDrawerOpen((v) => !v);
            }
          }}
          onToggleRightPanel={handleToggleRightOrExitLiveView}
          onBackToMainChat={() => {
            if (mainChat) handleSelectChat(mainChat.id);
          }}
          onOpenLiveView={handleOpenLiveView}
          onOpenTaskDetail={(task) =>
            setActivityDetailTarget({ activity: null, task })
          }
          onOpenSecureStore={(ix) => setSecureStoreInteraction(ix)}
          onTakeoverBrowser={handleTakeoverBrowserFromCard}
          onInteractionUpdated={handleInteractionUpdated}
          onCancelBrowserTask={handleCancelBrowserTask}
        />
      )}

      {/* Surface 4: Either 66% Browser Live View Split-Pane OR 316px Right Agent Status Panel */}
      {liveViewOpen ? (
        <BrowserLiveViewPanel
          open={liveViewOpen}
          windows={browserWindows}
          activeWindowId={activeBrowserWindowId}
          tasksById={browserTasksById}
          downloads={browserDownloads}
          sidecarReady={sidecarReady}
          onSelectWindow={(winId) => setActiveBrowserWindowId(winId)}
          onClosePanel={() => {
            setLiveViewOpen(false);
            if (typeof window !== "undefined" && window.innerWidth >= 1024) {
              setRightPanelOpen(true);
            }
          }}
          onWindowUpdated={(win) => {
            if (win.status === "closed") {
              closeBrowserWindowInState(win.id);
            } else {
              setBrowserWindows((prev) => upsertWindowListLWW(prev, win));
            }
          }}
          onWindowClosed={(winId) => {
            closeBrowserWindowInState(winId);
          }}
          onTaskUpdated={(task) => {
            setBrowserTasksById((prev) => upsertTaskMapLWW(prev, task));
            setMessages((prev) => attachTaskToMessages(prev, task));
          }}
        />
      ) : (
        <RightAgentPanel
          open={rightPanelOpen}
          activeTab={rightPanelTab}
          agentStatus={agentStatus}
          activities={activities}
          approvals={approvals}
          tasks={tasks}
          memoryFiles={memoryFiles}
          browserTasks={browserTasksList}
          browserWindows={browserWindows}
          onTabChange={setRightPanelTab}
          onClose={() => setRightPanelOpen(false)}
          onDraftInChat={handleDraftInChat}
          onSelectChat={handleSelectChat}
          onDecideApproval={handleDecideApproval}
          onToggleTaskStatus={handleToggleTaskStatus}
          onRunTaskNow={handleRunTaskNow}
          onOpenTasksModal={(openCreate = false) => {
            setTasksModalCreate(openCreate);
            setTasksModalOpen(true);
          }}
          onOpenMemoryEditor={(fname) => setEditingMemoryFile(fname)}
          onUpdateAgentIdentity={handleUpdateAgentIdentity}
          onOpenActivityDetail={(activity, matchedTask) =>
            setActivityDetailTarget({ activity, task: matchedTask })
          }
          onOpenLiveView={(winId) => handleOpenLiveView(winId)}
        />
      )}

      {/* Modals */}
      <SecureStoreModal
        open={Boolean(secureStoreInteraction)}
        interaction={secureStoreInteraction}
        vaultAvailable={vaultAvailable}
        onClose={() => setSecureStoreInteraction(null)}
        onInteractionResolved={(updated) => {
          handleInteractionUpdated(updated);
          setSecureStoreInteraction(null);
        }}
      />

      <ActivityDetailModal
        open={Boolean(activityDetailTarget)}
        activity={activityDetailTarget?.activity ?? null}
        task={
          activityDetailTarget?.task
            ? browserTasksById[activityDetailTarget.task.id] ??
              activityDetailTarget.task
            : null
        }
        isWindowOpen={Boolean(
          activityDetailTarget?.task &&
            browserWindows.some(
              (w) =>
                w.id === activityDetailTarget.task?.windowId &&
                w.status === "open"
            )
        )}
        onClose={() => setActivityDetailTarget(null)}
        onOpenLiveView={(winId, tId) => handleOpenLiveView(winId, tId)}
      />

      <MemoryEditorModal
        filename={editingMemoryFile}
        files={memoryFiles}
        onClose={() => setEditingMemoryFile(null)}
        onSelectFile={(fname) => setEditingMemoryFile(fname)}
        onSaveFile={handleSaveMemoryFile}
      />

      <ScheduledTasksModal
        open={tasksModalOpen}
        initialShowCreate={tasksModalCreate}
        tasks={tasks}
        onClose={() => setTasksModalOpen(false)}
        onCreateTask={handleCreateTask}
        onToggleTaskStatus={handleToggleTaskStatus}
        onRunTaskNow={handleRunTaskNow}
        onDeleteTask={handleDeleteTask}
        onDraftEditInChat={(task) =>
          handleDraftInChat(`Update scheduled task "${task.title}" to `)
        }
      />

      <SettingsModal
        open={settingsOpen}
        initialTab={settingsInitialTab}
        themeMode={themeMode}
        accentColor={accentColor}
        settings={settingsData}
        onClose={() => setSettingsOpen(false)}
        onThemeChange={handleThemeChange}
        onAccentChange={handleAccentChange}
        onPolicyChange={handlePolicyChange}
        onBrowserPermissionsChange={handleBrowserPermissionsChange}
        onRevokeDevice={handleRevokeDevice}
        onSandboxResetComplete={refreshSidebarTelemetry}
        onLogout={handleLogout}
      />

      <ShortcutsModal
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
      />
    </div>
  );
}
