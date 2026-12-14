import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type CompositionEvent,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  CircleStop,
  Copy,
  Download,
  Globe,
  Loader2,
  Lock,
  Plus,
  RotateCw,
  WifiOff,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import {
  buildBrowserStreamWsUrl,
  computeCdpModifiers,
  extractHostnameSafe,
} from "../lib/browserEvents";
import { formatBytes, formatRelativeAgo } from "../lib/format";
import type {
  BrowserDownloadRecord,
  BrowserStreamClientMessage,
  BrowserStreamServerMessage,
  BrowserTask,
  BrowserWindow,
} from "../types/contracts";

interface BrowserLiveViewPanelProps {
  open: boolean;
  windows: BrowserWindow[];
  activeWindowId: string | null;
  tasksById: Record<string, BrowserTask>;
  downloads: BrowserDownloadRecord[];
  sidecarReady: boolean;
  onSelectWindow: (windowId: string) => void;
  onClosePanel: () => void;
  onWindowUpdated: (window: BrowserWindow) => void;
  onWindowClosed: (windowId: string) => void;
  onTaskUpdated: (task: BrowserTask) => void;
}

const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

function formatTaskStatusLabel(
  window: BrowserWindow,
  task?: BrowserTask | null
): string {
  if (window.controller === "user") return "Paused";
  const status = task?.status ?? window.lastTaskStatus;
  if (!status) return window.controller === "agent" ? "Working" : "Ready";
  if (status === "running") return "Working";
  if (status === "queued") return "Queued";
  if (status.startsWith("paused_")) return "Paused";
  if (status === "completed") return "Completed";
  if (status === "cancelled") return "Cancelled";
  if (status === "failed") return "Failed";
  return "Ready";
}

export function BrowserLiveViewPanel({
  open,
  windows,
  activeWindowId,
  tasksById,
  downloads,
  sidecarReady,
  onSelectWindow,
  onClosePanel,
  onWindowUpdated,
  onWindowClosed,
  onTaskUpdated,
}: BrowserLiveViewPanelProps) {
  const openWindows = useMemo(
    () => windows.filter((w) => w.status === "open"),
    [windows]
  );

  const activeWindow = useMemo(() => {
    if (activeWindowId) {
      const exact = openWindows.find((w) => w.id === activeWindowId);
      if (exact) return exact;
    }
    return openWindows[0] ?? null;
  }, [openWindows, activeWindowId]);

  const activeTask = useMemo(() => {
    if (!activeWindow) return null;
    if (activeWindow.activeTaskId && tasksById[activeWindow.activeTaskId]) {
      return tasksById[activeWindow.activeTaskId];
    }
    // Find latest task associated with this window
    const candidates = Object.values(tasksById).filter(
      (t) => t.windowId === activeWindow.id
    );
    if (candidates.length === 0) return null;
    candidates.sort(
      (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    );
    return candidates[0];
  }, [activeWindow, tasksById]);

  const [viewport, setViewport] = useState(DEFAULT_VIEWPORT);
  const [wsState, setWsState] = useState<
    "connecting" | "connected" | "reconnecting" | "closed"
  >("closed");
  const [hasRenderedFrame, setHasRenderedFrame] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [urlInput, setUrlInput] = useState("");
  const [urlFocused, setUrlFocused] = useState(false);
  const [busyControl, setBusyControl] = useState<
    "takeover" | "release" | "stop" | "nav" | "tab" | null
  >(null);
  const [downloadsOpen, setDownloadsOpen] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const latestFrameTsRef = useRef<number>(0);
  const rafMoveRef = useRef<number | null>(null);
  const pendingMoveRef = useRef<BrowserStreamClientMessage | null>(null);
  const lastPasteAtRef = useRef<number>(0);
  const isComposingRef = useRef<boolean>(false);

  const isTakeover = activeWindow?.controller === "user";
  const isTakeoverRef = useRef(false);
  isTakeoverRef.current = Boolean(isTakeover);
  const onWindowUpdatedRef = useRef(onWindowUpdated);
  onWindowUpdatedRef.current = onWindowUpdated;
  const onWindowClosedRef = useRef(onWindowClosed);
  onWindowClosedRef.current = onWindowClosed;

  const canTakeover = Boolean(
    activeWindow && activeWindow.takeoverAllowed && !isTakeover
  );

  const isTaskStoppable = Boolean(
    activeTask &&
      (activeTask.status === "queued" ||
        activeTask.status === "running" ||
        activeTask.status.startsWith("paused_"))
  );

  // Sync address bar input when window/URL updates while user is not actively editing it
  useEffect(() => {
    if (!urlFocused) {
      setUrlInput(activeWindow?.currentUrl || "");
    }
  }, [activeWindow?.id, activeWindow?.currentUrl, urlFocused]);

  // Reset frame state when switching active window
  useEffect(() => {
    setHasRenderedFrame(false);
    latestFrameTsRef.current = 0;
    setBannerError(null);
  }, [activeWindow?.id]);

  const sendWsMessage = useCallback((msg: BrowserStreamClientMessage) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // ignore transient socket write errors
    }
  }, []);

  // Connect authenticated Live View WebSocket (`Part J`) with exponential backoff & ping/pong
  useEffect(() => {
    if (!open || !activeWindow?.id || activeWindow.status !== "open") {
      setWsState("closed");
      return;
    }

    const targetWindowId = activeWindow.id;
    let disposed = false;
    let backoffMs = 800;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let socket: WebSocket | null = null;

    const clearSocketTimers = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (pingTimer !== null) {
        window.clearInterval(pingTimer);
        pingTimer = null;
      }
    };

    const drawJpegBase64 = (
      base64: string,
      frameW: number,
      frameH: number,
      ts: number
    ) => {
      if (ts && ts < latestFrameTsRef.current) return;
      if (ts) latestFrameTsRef.current = ts;

      const img = new Image();
      img.onload = () => {
        if (disposed) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        if (frameW > 0 && frameH > 0) {
          if (canvas.width !== frameW) canvas.width = frameW;
          if (canvas.height !== frameH) canvas.height = frameH;
        }
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        setHasRenderedFrame(true);
      };
      img.src = `data:image/jpeg;base64,${base64}`;
    };

    const connect = (isRetry: boolean) => {
      if (disposed) return;
      setWsState(isRetry ? "reconnecting" : "connecting");

      const url = buildBrowserStreamWsUrl(targetWindowId);
      socket = new WebSocket(url);
      wsRef.current = socket;

      socket.onopen = () => {
        if (disposed) return;
        backoffMs = 800;
        setWsState("connected");
        pingTimer = window.setInterval(() => {
          if (socket && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "ping" }));
          }
        }, 20000);
      };

      socket.onmessage = (ev) => {
        if (disposed || typeof ev.data !== "string") return;
        try {
          const msg = JSON.parse(ev.data) as BrowserStreamServerMessage;
          switch (msg.type) {
            case "hello": {
              if (msg.viewport?.width && msg.viewport?.height) {
                setViewport({
                  width: msg.viewport.width,
                  height: msg.viewport.height,
                });
              }
              if (msg.window) {
                onWindowUpdatedRef.current(msg.window);
              }
              break;
            }
            case "frame": {
              drawJpegBase64(
                msg.data,
                msg.width || DEFAULT_VIEWPORT.width,
                msg.height || DEFAULT_VIEWPORT.height,
                msg.ts || Date.now()
              );
              break;
            }
            case "window_updated": {
              onWindowUpdatedRef.current(msg.window);
              break;
            }
            case "window_closed": {
              disposed = true;
              clearSocketTimers();
              onWindowClosedRef.current(msg.windowId);
              break;
            }
            case "error": {
              setBannerError(msg.message || `Browser error (${msg.code})`);
              break;
            }
            case "pong":
              break;
          }
        } catch {
          // ignore malformed ws message
        }
      };

      socket.onclose = () => {
        if (wsRef.current === socket) {
          wsRef.current = null;
        }
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (disposed) return;
        setWsState("reconnecting");
        const delay = backoffMs;
        backoffMs = Math.min(backoffMs * 2, 10000);
        reconnectTimer = window.setTimeout(() => {
          connect(true);
        }, delay);
      };

      socket.onerror = () => {
        // onclose handles reconnect backoff cleanly
      };
    };

    connect(false);

    return () => {
      disposed = true;
      clearSocketTimers();
      if (rafMoveRef.current !== null) {
        window.cancelAnimationFrame(rafMoveRef.current);
        rafMoveRef.current = null;
      }
      if (socket) {
        try {
          socket.close();
        } catch {
          // ignore
        }
      }
      if (wsRef.current === socket) {
        wsRef.current = null;
      }
    };
  }, [open, activeWindow?.id, activeWindow?.status]);

  // Focus canvas automatically when entering user takeover state
  useEffect(() => {
    if (open && isTakeover) {
      requestAnimationFrame(() => {
        canvasRef.current?.focus();
      });
    }
  }, [open, isTakeover]);

  const mapPointerToViewport = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const scaleX = viewport.width / rect.width;
      const scaleY = viewport.height / rect.height;
      const x = Math.max(
        0,
        Math.min(viewport.width, Math.round((clientX - rect.left) * scaleX))
      );
      const y = Math.max(
        0,
        Math.min(viewport.height, Math.round((clientY - rect.top) * scaleY))
      );
      return { x, y };
    },
    [viewport.width, viewport.height]
  );

  // Non-passive wheel listener on `<canvas>` so remote page scrolling works smoothly in takeover mode
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!open || !canvas || !isTakeover) return;

    const handleWheel = (e: globalThis.WheelEvent) => {
      if (!isTakeoverRef.current) return;
      e.preventDefault();
      const coords = mapPointerToViewport(e.clientX, e.clientY);
      if (!coords) return;
      sendWsMessage({
        type: "mouse",
        action: "wheel",
        x: coords.x,
        y: coords.y,
        deltaX: Math.round(e.deltaX),
        deltaY: Math.round(e.deltaY),
        modifiers: computeCdpModifiers(e),
      });
    };

    canvas.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      canvas.removeEventListener("wheel", handleWheel);
    };
  }, [open, isTakeover, mapPointerToViewport, sendWsMessage]);

  if (!open) return null;

  // Input Event Handlers (strictly no-op when `!isTakeover`)
  const mapMouseButton = (btn: number): "left" | "middle" | "right" => {
    if (btn === 1) return "middle";
    if (btn === 2) return "right";
    return "left";
  };

  const handleCanvasMouseMove = (e: MouseEvent<HTMLCanvasElement>) => {
    if (!isTakeover) return;
    const coords = mapPointerToViewport(e.clientX, e.clientY);
    if (!coords) return;

    pendingMoveRef.current = {
      type: "mouse",
      action: "move",
      x: coords.x,
      y: coords.y,
      modifiers: computeCdpModifiers(e),
    };

    if (rafMoveRef.current === null) {
      rafMoveRef.current = window.requestAnimationFrame(() => {
        rafMoveRef.current = null;
        if (pendingMoveRef.current && isTakeoverRef.current) {
          sendWsMessage(pendingMoveRef.current);
          pendingMoveRef.current = null;
        }
      });
    }
  };

  const handleCanvasMouseDown = (e: MouseEvent<HTMLCanvasElement>) => {
    if (!isTakeover) return;
    canvasRef.current?.focus();
    const coords = mapPointerToViewport(e.clientX, e.clientY);
    if (!coords) return;
    sendWsMessage({
      type: "mouse",
      action: "down",
      x: coords.x,
      y: coords.y,
      button: mapMouseButton(e.button),
      clickCount: e.detail || 1,
      modifiers: computeCdpModifiers(e),
    });
  };

  const handleCanvasMouseUp = (e: MouseEvent<HTMLCanvasElement>) => {
    if (!isTakeover) return;
    const coords = mapPointerToViewport(e.clientX, e.clientY);
    if (!coords) return;
    sendWsMessage({
      type: "mouse",
      action: "up",
      x: coords.x,
      y: coords.y,
      button: mapMouseButton(e.button),
      clickCount: e.detail || 1,
      modifiers: computeCdpModifiers(e),
    });
  };

  const dispatchPasteText = (rawText: string) => {
    if (!isTakeover || !rawText) return;
    const now = Date.now();
    if (now - lastPasteAtRef.current < 80) return;
    lastPasteAtRef.current = now;
    // Cap at 8,192 chars per shared/BROWSER_CONTRACTS.md Part J
    sendWsMessage({
      type: "paste",
      text: rawText.slice(0, 8192),
    });
  };

  const handleCanvasPaste = (e: ClipboardEvent<HTMLCanvasElement>) => {
    if (!isTakeover) return;
    e.preventDefault();
    e.stopPropagation();
    const text = e.clipboardData?.getData("text/plain") || "";
    dispatchPasteText(text);
  };

  const handleCanvasCompositionStart = () => {
    isComposingRef.current = true;
  };

  const handleCanvasCompositionEnd = (
    e: CompositionEvent<HTMLCanvasElement>
  ) => {
    isComposingRef.current = false;
    if (!isTakeover) return;
    if (e.data) {
      dispatchPasteText(e.data);
    }
  };

  const handleCanvasKeyDown = (e: KeyboardEvent<HTMLCanvasElement>) => {
    if (!isTakeover) return;
    if (isComposingRef.current || e.nativeEvent.isComposing) return;

    // Intercept Ctrl+V / Cmd+V for clipboard `paste` message
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "v") {
      e.stopPropagation();
      if (navigator.clipboard?.readText) {
        e.preventDefault();
        navigator.clipboard
          .readText()
          .then((clip) => {
            if (clip) dispatchPasteText(clip);
          })
          .catch(() => {
            // Browser blocked async clipboard read; native paste handler remains active when permitted
          });
      }
      return;
    }

    e.preventDefault();
    e.stopPropagation();

    const modifiers = computeCdpModifiers(e);
    sendWsMessage({
      type: "key",
      action: "down",
      key: e.key,
      code: e.code,
      modifiers,
    });

    // Emit explicit `char` event for printable characters without command/control modifiers
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      sendWsMessage({
        type: "key",
        action: "char",
        key: e.key,
        code: e.code,
        text: e.key,
        modifiers,
      });
    }
  };

  const handleCanvasKeyUp = (e: KeyboardEvent<HTMLCanvasElement>) => {
    if (!isTakeover) return;
    if (isComposingRef.current || e.nativeEvent.isComposing) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "v") {
      e.stopPropagation();
      return;
    }
    e.preventDefault();
    e.stopPropagation();

    sendWsMessage({
      type: "key",
      action: "up",
      key: e.key,
      code: e.code,
      modifiers: computeCdpModifiers(e),
    });
  };

  // Control Actions
  const handleCopyCurrentUrl = async () => {
    const urlToCopy = activeWindow?.currentUrl || "";
    if (!urlToCopy) return;
    try {
      await navigator.clipboard.writeText(urlToCopy);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 1500);
    } catch {
      // ignore
    }
  };

  const handleTakeover = async () => {
    if (!activeWindow || busyControl) return;
    setBusyControl("takeover");
    setBannerError(null);
    try {
      const res = await api.takeoverBrowserWindow(activeWindow.id);
      onWindowUpdated(res.window);
      if (res.task) onTaskUpdated(res.task);
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : "Failed to take over browser."
      );
    } finally {
      setBusyControl(null);
    }
  };

  const handleRelease = async () => {
    if (!activeWindow || busyControl) return;
    setBusyControl("release");
    setBannerError(null);
    try {
      const res = await api.releaseBrowserWindow(activeWindow.id);
      onWindowUpdated(res.window);
      if (res.task) onTaskUpdated(res.task);
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : "Failed to hand control back."
      );
    } finally {
      setBusyControl(null);
    }
  };

  const handleStopTask = async () => {
    if (!activeTask || busyControl) return;
    setBusyControl("stop");
    setBannerError(null);
    try {
      const cancelled = await api.cancelBrowserTask(activeTask.id, true);
      onTaskUpdated(cancelled);
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : "Failed to stop browser task."
      );
    } finally {
      setBusyControl(null);
    }
  };

  const handleCloseSingleWindow = async (windowId: string) => {
    try {
      await api.closeBrowserWindow(windowId);
      onWindowClosed(windowId);
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : "Failed to close window."
      );
    }
  };

  const handleNavigateAction = async (
    action: "goto" | "back" | "forward" | "reload",
    rawUrl?: string
  ) => {
    if (!activeWindow || !isTakeover || busyControl) return;
    let finalUrl = rawUrl?.trim();
    if (action === "goto") {
      if (!finalUrl) return;
      if (!/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(finalUrl)) {
        finalUrl = `https://${finalUrl}`;
      }
    }
    setBusyControl("nav");
    setBannerError(null);
    try {
      const res = await api.navigateBrowserWindow(activeWindow.id, {
        action,
        url: action === "goto" ? finalUrl : undefined,
      });
      onWindowUpdated(res.window);
      setUrlFocused(false);
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : "Navigation blocked or failed."
      );
    } finally {
      setBusyControl(null);
    }
  };

  const handleAddressSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!isTakeover) return;
    void handleNavigateAction("goto", urlInput);
  };

  const handleInnerTabAction = async (
    action: "new" | "switch" | "close",
    tabId?: string
  ) => {
    if (!activeWindow || !isTakeover || busyControl) return;
    setBusyControl("tab");
    setBannerError(null);
    try {
      const res = await api.manageBrowserTabs(activeWindow.id, {
        action,
        tabId,
      });
      onWindowUpdated(res.window);
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : "Tab action failed."
      );
    } finally {
      setBusyControl(null);
    }
  };

  const currentHost = activeWindow
    ? extractHostnameSafe(activeWindow.hostname, activeWindow.currentUrl)
    : "";
  const headerStatusLabel = activeWindow
    ? formatTaskStatusLabel(activeWindow, activeTask)
    : "Standby";
  const headerTitle = isTakeover
    ? "You're in control"
    : activeTask?.title?.trim() || "Browser session";

  const fallbackThumbUrl = activeWindow
    ? api.getBrowserWindowThumbnailUrl(
        activeWindow.id,
        activeTask?.thumbnailVersion ?? activeWindow.version
      )
    : "";

  const panelContent = (
    <div className="w-full h-full bg-[var(--bg-primary)] border-l border-[var(--fill-divider)] flex flex-col overflow-hidden">
      {/* 1. Top Split-Pane Title & Control Bar (aligned to screenshots 05, 07, 08) */}
      <header className="px-4 py-2.5 bg-[var(--fill-primary)] border-b border-[var(--fill-divider)] flex items-center justify-between gap-3 shrink-0">
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold text-[var(--text-primary)] leading-tight truncate">
            {headerTitle}
          </div>

          {activeWindow ? (
            <div className="mt-0.5 flex items-center gap-1.5 text-[12.5px] text-[var(--text-secondary)] min-w-0">
              <span className="truncate">
                {isTakeover
                  ? currentHost
                  : `${headerStatusLabel} · ${currentHost}`}
              </span>
              {activeWindow.currentUrl && (
                <button
                  type="button"
                  onClick={() => void handleCopyCurrentUrl()}
                  title="Copy link"
                  aria-label="Copy link"
                  className="w-5 h-5 rounded flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] transition shrink-0"
                >
                  {copiedLink ? (
                    <Check className="w-3.5 h-3.5 text-[var(--text-success)]" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                </button>
              )}
            </div>
          ) : (
            <div className="mt-0.5 text-[12.5px] text-[var(--text-tertiary)]">
              {sidecarReady
                ? "No active browser window"
                : "Browser sidecar standing by"}
            </div>
          )}
        </div>

        {/* Right Header Controls */}
        <div className="flex items-center gap-2 shrink-0 relative">
          {/* Downloads Popover Trigger */}
          {downloads.length > 0 && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setDownloadsOpen((v) => !v)}
                title="Browser downloads"
                aria-label="Browser downloads"
                className="h-8 px-2.5 rounded-full border border-[var(--fill-divider)] bg-[var(--bg-secondary)] hover:bg-[var(--fill-secondary-elevated)] text-[12.5px] font-medium text-[var(--text-primary)] inline-flex items-center gap-1.5 transition"
              >
                <Download className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
                <span>{downloads.length}</span>
              </button>

              {downloadsOpen && (
                <div className="absolute right-0 top-10 w-80 max-h-72 overflow-y-auto rounded-[16px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-[0_12px_36px_rgba(0,0,0,0.18)] p-2.5 z-40 space-y-1.5">
                  <div className="px-2 py-1 flex items-center justify-between text-[11.5px] font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">
                    <span>Browser Downloads</span>
                    <button
                      type="button"
                      onClick={() => setDownloadsOpen(false)}
                      className="text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  {downloads.map((dl) => (
                    <div
                      key={dl.id}
                      className="px-2.5 py-2 rounded-[11px] hover:bg-[var(--fill-secondary-elevated)] flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-medium text-[var(--text-primary)] truncate">
                          {dl.filename}
                        </div>
                        <div className="text-[11px] text-[var(--text-tertiary)]">
                          {formatBytes(dl.sizeBytes)} ·{" "}
                          {formatRelativeAgo(dl.createdAt)}
                        </div>
                      </div>
                      <a
                        href={
                          dl.downloadUrl ||
                          api.getBrowserDownloadFileUrl(dl.id)
                        }
                        download={dl.filename}
                        className="h-7 px-2.5 rounded-full bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] text-[11.5px] font-medium inline-flex items-center gap-1 hover:opacity-90 shrink-0"
                      >
                        <Download className="w-3 h-3" />
                        <span>Save</span>
                      </a>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {isTakeover ? (
            <button
              type="button"
              disabled={busyControl !== null}
              onClick={() => void handleRelease()}
              aria-label="Hand browser control back to the assistant"
              className="h-8 px-4 rounded-full bg-[#0064D4] hover:bg-[#004EAB] text-white text-[13px] font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 transition shadow-sm"
            >
              <Check className="w-3.5 h-3.5" strokeWidth={2.5} />
              <span>{busyControl === "release" ? "Releasing..." : "Done"}</span>
            </button>
          ) : (
            <>
              {/* Conditional Red `⊙ Stop` button — visible ONLY while task is running/queued/paused */}
              {isTaskStoppable && (
                <button
                  type="button"
                  disabled={busyControl !== null}
                  onClick={() => void handleStopTask()}
                  className="h-8 px-3 rounded-full hover:bg-red-500/10 text-[#DC2626] dark:text-[#EF4444] text-[13px] font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 transition"
                >
                  <CircleStop className="w-4 h-4" strokeWidth={2.1} />
                  <span>{busyControl === "stop" ? "Stopping..." : "Stop"}</span>
                </button>
              )}

              {/* Blue `Take control of the browser` pill — hidden when `window.takeoverAllowed === false` (cron/system) */}
              {canTakeover && (
                <button
                  type="button"
                  disabled={busyControl !== null}
                  onClick={() => void handleTakeover()}
                  className="h-8 px-4 rounded-full bg-[#0064D4] hover:bg-[#004EAB] text-white text-[13px] font-semibold disabled:opacity-50 transition shadow-sm"
                >
                  {busyControl === "takeover"
                    ? "Taking control..."
                    : "Take control of the browser"}
                </button>
              )}
            </>
          )}

          <button
            type="button"
            onClick={onClosePanel}
            title="Close browser session panel"
            aria-label="Close browser session panel"
            className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* 2. Multi-Window Tab Strip (aligned to screenshots 05, 07, 08) */}
      {openWindows.length > 0 && (
        <div className="px-2 pt-1.5 bg-[#E6E7EA] dark:bg-[#1B1C1F] border-b border-[var(--fill-divider)] flex items-end gap-1 overflow-x-auto shrink-0 select-none">
          {openWindows.map((win) => {
            const selected = activeWindow?.id === win.id;
            const winHost = extractHostnameSafe(win.hostname, win.currentUrl);
            const winTask = win.activeTaskId
              ? tasksById[win.activeTaskId]
              : null;
            const isWinCompletedIdle =
              win.controller !== "user" &&
              !winTask &&
              win.lastTaskStatus === "completed";

            return (
              <div
                key={win.id}
                role="tab"
                aria-selected={selected}
                onClick={() => onSelectWindow(win.id)}
                className={`group h-8 pl-3 pr-2 rounded-t-[10px] flex items-center gap-2 text-[12.5px] font-medium cursor-pointer transition max-w-[210px] shrink-0 ${
                  selected
                    ? "bg-[var(--fill-primary)] text-[var(--text-primary)] shadow-[0_-1px_3px_rgba(0,0,0,0.05)]"
                    : "text-[var(--text-secondary)] hover:bg-black/[0.05] dark:hover:bg-white/[0.06]"
                }`}
              >
                {isWinCompletedIdle ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                ) : (
                  <Globe
                    className={`w-3.5 h-3.5 shrink-0 ${
                      win.controller === "user" || win.controller === "agent"
                        ? "text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)]"
                    }`}
                  />
                )}
                <span className="truncate">{winHost}</span>
                <button
                  type="button"
                  title={`Close ${winHost} window`}
                  aria-label={`Close ${winHost} window`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleCloseSingleWindow(win.id);
                  }}
                  className="w-4 h-4 rounded-full flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-black/10 dark:hover:bg-white/15 transition shrink-0"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* 3. Self-Drawn Compact Browser Chrome Toolbar + Inner Tabs (`tabs[]`) */}
      {activeWindow && (
        <div className="bg-[var(--fill-primary)] border-b border-[var(--fill-divider)] shrink-0 select-none">
          {/* Inner Page Tabs Strip (`activeWindow.tabs`) */}
          {Array.isArray(activeWindow.tabs) &&
            (activeWindow.tabs.length > 0 || isTakeover) && (
              <div className="px-2.5 pt-1.5 bg-[#F2F3F5] dark:bg-[#222327] border-b border-[var(--fill-divider)] flex items-end gap-1 overflow-x-auto">
                {activeWindow.tabs.map((tab) => {
                  const isActiveTab =
                    tab.active || tab.id === activeWindow.activeTabId;
                  const tabLabel =
                    tab.title?.trim() ||
                    extractHostnameSafe(null, tab.url) ||
                    "New Tab";
                  return (
                    <div
                      key={tab.id}
                      onClick={() => {
                        if (isTakeover && !isActiveTab) {
                          void handleInnerTabAction("switch", tab.id);
                        }
                      }}
                      className={`h-7 pl-2.5 pr-1.5 rounded-t-[8px] flex items-center gap-1.5 text-[12px] max-w-[190px] shrink-0 transition ${
                        isActiveTab
                          ? "bg-[var(--fill-primary)] text-[var(--text-primary)] font-medium shadow-sm"
                          : isTakeover
                            ? "text-[var(--text-secondary)] hover:bg-black/[0.04] dark:hover:bg-white/[0.06] cursor-pointer"
                            : "text-[var(--text-tertiary)] cursor-default"
                      }`}
                    >
                      <Globe className="w-3 h-3 text-[var(--text-tertiary)] shrink-0" />
                      <span className="truncate">{tabLabel}</span>
                      {isTakeover && activeWindow.tabs.length > 1 && (
                        <button
                          type="button"
                          title="Close tab"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleInnerTabAction("close", tab.id);
                          }}
                          className="w-4 h-4 rounded-full flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-black/10 dark:hover:bg-white/15"
                        >
                          <X className="w-2.5 h-2.5" />
                        </button>
                      )}
                    </div>
                  );
                })}

                {isTakeover && activeWindow.tabs.length < 3 && (
                  <button
                    type="button"
                    disabled={busyControl !== null}
                    onClick={() => void handleInnerTabAction("new")}
                    title="Open new tab"
                    aria-label="Open new tab"
                    className="w-6 h-6 mb-0.5 ml-0.5 rounded-full flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-black/[0.06] dark:hover:bg-white/[0.08] transition shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            )}

          {/* Navigation Controls + Address Bar */}
          <div className="px-3 py-1.5 flex items-center gap-1.5">
            <button
              type="button"
              disabled={!isTakeover || busyControl !== null}
              onClick={() => void handleNavigateAction("back")}
              title={isTakeover ? "Back" : "Take control to navigate"}
              aria-label="Back"
              className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] disabled:opacity-35 disabled:pointer-events-none transition"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>

            <button
              type="button"
              disabled={!isTakeover || busyControl !== null}
              onClick={() => void handleNavigateAction("forward")}
              title={isTakeover ? "Forward" : "Take control to navigate"}
              aria-label="Forward"
              className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] disabled:opacity-35 disabled:pointer-events-none transition"
            >
              <ArrowRight className="w-4 h-4" />
            </button>

            <button
              type="button"
              disabled={!isTakeover || busyControl !== null}
              onClick={() => void handleNavigateAction("reload")}
              title={isTakeover ? "Reload" : "Take control to reload"}
              aria-label="Reload"
              className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] disabled:opacity-35 disabled:pointer-events-none transition"
            >
              <RotateCw
                className={`w-3.5 h-3.5 ${
                  busyControl === "nav" ? "animate-spin" : ""
                }`}
              />
            </button>

            <form
              onSubmit={handleAddressSubmit}
              className="flex-1 min-w-0 ml-1"
            >
              <div
                className={`h-8 px-3 rounded-full bg-[#F1F3F4] dark:bg-[#27282C] border flex items-center gap-2 transition ${
                  isTakeover && urlFocused
                    ? "border-[var(--hatch-accent)] bg-[var(--fill-primary)] ring-2 ring-[var(--hatch-accent)]/20"
                    : "border-transparent"
                }`}
              >
                {activeWindow.currentUrl?.startsWith("https://") ? (
                  <Lock className="w-3.5 h-3.5 text-[var(--text-tertiary)] shrink-0" />
                ) : (
                  <Globe className="w-3.5 h-3.5 text-[var(--text-tertiary)] shrink-0" />
                )}

                <input
                  type="text"
                  readOnly={!isTakeover}
                  value={isTakeover ? urlInput : activeWindow.currentUrl || ""}
                  onFocus={() => {
                    if (isTakeover) setUrlFocused(true);
                  }}
                  onBlur={() => setUrlFocused(false)}
                  onChange={(e) => {
                    if (isTakeover) setUrlInput(e.target.value);
                  }}
                  placeholder={
                    isTakeover ? "Enter URL and press Enter" : "about:blank"
                  }
                  spellCheck={false}
                  autoComplete="off"
                  className={`flex-1 min-w-0 bg-transparent outline-none text-[12.5px] font-mono text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] ${
                    isTakeover ? "cursor-text" : "cursor-default"
                  }`}
                />

                {isTakeover && (
                  <span className="px-2 py-0.5 rounded-full bg-[#0064D4]/12 text-[var(--hatch-accent)] text-[10.5px] font-semibold shrink-0">
                    Interactive
                  </span>
                )}
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Optional Error Banner */}
      {bannerError && (
        <div className="px-4 py-2 bg-red-500/10 border-b border-red-500/25 flex items-center justify-between gap-2 text-[12.5px] text-[var(--text-destructive)] shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span className="truncate">{bannerError}</span>
          </div>
          <button
            type="button"
            onClick={() => setBannerError(null)}
            className="text-[var(--text-secondary)] hover:text-[var(--text-primary)] shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 4. Interactive 1280x800 `<canvas>` Viewport Stage */}
      <div className="flex-1 min-h-0 bg-[#111214] p-2 sm:p-3 flex items-center justify-center overflow-hidden relative">
        {!activeWindow ? (
          <div className="text-center max-w-sm px-6 py-10 rounded-[20px] bg-[#1B1C20] border border-white/10 text-white/80 space-y-2.5">
            <Globe className="w-9 h-9 mx-auto text-white/45" />
            <div className="text-[15px] font-semibold text-white">
              No open browser window
            </div>
            <div className="text-[13px] text-white/60 leading-relaxed">
              Ask muse in chat to visit a website or inspect a page, and the
              live Chromium viewport will stream here in real time.
            </div>
          </div>
        ) : (
          <div
            className={`relative w-full max-w-[1280px] aspect-[1280/800] max-h-full rounded-[10px] overflow-hidden bg-white transition-shadow duration-200 ${
              isTakeover
                ? "ring-2 ring-[#0084FF] shadow-[0_0_0_4px_rgba(0,132,255,0.22),0_16px_48px_rgba(0,0,0,0.45)]"
                : "border border-white/10 shadow-[0_12px_36px_rgba(0,0,0,0.4)]"
            }`}
          >
            {/* Fallback latest step thumbnail before first WebSocket screencast frame arrives */}
            {!hasRenderedFrame && fallbackThumbUrl && (
              <img
                src={fallbackThumbUrl}
                alt=""
                onError={(e) => {
                  (e.currentTarget as HTMLImageElement).style.display = "none";
                }}
                className="absolute inset-0 w-full h-full object-cover pointer-events-none"
              />
            )}

            <canvas
              ref={canvasRef}
              width={viewport.width}
              height={viewport.height}
              tabIndex={isTakeover ? 0 : -1}
              onMouseMove={handleCanvasMouseMove}
              onMouseDown={handleCanvasMouseDown}
              onMouseUp={handleCanvasMouseUp}
              onContextMenu={(e) => {
                if (isTakeover) e.preventDefault();
              }}
              onKeyDown={handleCanvasKeyDown}
              onKeyUp={handleCanvasKeyUp}
              onPaste={handleCanvasPaste}
              onCompositionStart={handleCanvasCompositionStart}
              onCompositionEnd={handleCanvasCompositionEnd}
              className={`w-full h-full block outline-none ${
                isTakeover ? "cursor-auto" : "cursor-default"
              }`}
            />

            {/* Stream Connection Status Pill */}
            {wsState !== "connected" && (
              <div className="absolute top-3 right-3 px-3 py-1.5 rounded-full bg-black/70 backdrop-blur-sm text-white text-[12px] font-medium flex items-center gap-1.5 pointer-events-none">
                {wsState === "reconnecting" ? (
                  <>
                    <WifiOff className="w-3.5 h-3.5 text-amber-400" />
                    <span>Reconnecting live stream...</span>
                  </>
                ) : (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-400" />
                    <span>Connecting live stream...</span>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <aside className="fixed inset-0 z-40 flex flex-col bg-[var(--bg-primary)] lg:static lg:z-auto lg:w-[66vw] lg:max-w-[1280px] lg:min-w-[600px] lg:h-full lg:shrink-0">
      {panelContent}
    </aside>
  );
}
