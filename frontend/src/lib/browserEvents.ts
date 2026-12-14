import type {
  ActivityRecord,
  BrowserInteraction,
  BrowserTask,
  BrowserWindow,
  ChatMessage,
  ToolCallRecord,
  WorkspaceSSEEvent,
} from "../types/contracts";
import { triggerUnauthorized } from "./api";

// ============================================================================
// Monotonic Version Last-Writer-Wins (LWW) & Deduplication Utilities
// ============================================================================

export function isNewerOrEqualVersion(
  currentVersion: number | undefined,
  incomingVersion: number | undefined
): boolean {
  if (
    typeof currentVersion === "number" &&
    typeof incomingVersion === "number"
  ) {
    return incomingVersion >= currentVersion;
  }
  return true;
}

export function mergeTaskRecord(
  existing: BrowserTask | undefined,
  incoming: BrowserTask
): BrowserTask {
  if (existing && !isNewerOrEqualVersion(existing.version, incoming.version)) {
    return existing;
  }
  return {
    ...existing,
    ...incoming,
    steps: incoming.steps ?? existing?.steps,
    pendingInteraction:
      incoming.pendingInteraction !== undefined
        ? incoming.pendingInteraction
        : existing?.pendingInteraction,
  };
}

export function upsertTaskMapLWW(
  prev: Record<string, BrowserTask>,
  incoming: BrowserTask
): Record<string, BrowserTask> {
  if (!incoming?.id) return prev;
  const existing = prev[incoming.id];
  if (existing && !isNewerOrEqualVersion(existing.version, incoming.version)) {
    return prev;
  }
  const merged = mergeTaskRecord(existing, incoming);
  return {
    ...prev,
    [incoming.id]: merged,
  };
}

export function upsertTaskBatchLWW(
  prev: Record<string, BrowserTask>,
  incomingList: BrowserTask[]
): Record<string, BrowserTask> {
  let next = prev;
  let mutated = false;
  for (const item of incomingList) {
    if (!item?.id) continue;
    const existing = next[item.id];
    if (existing && !isNewerOrEqualVersion(existing.version, item.version)) {
      continue;
    }
    if (!mutated) {
      next = { ...prev };
      mutated = true;
    }
    next[item.id] = mergeTaskRecord(existing, item);
  }
  return next;
}

export function upsertInteractionMapLWW(
  prev: Record<string, BrowserInteraction>,
  incoming: BrowserInteraction
): Record<string, BrowserInteraction> {
  if (!incoming?.id) return prev;
  const existing = prev[incoming.id];
  if (existing && !isNewerOrEqualVersion(existing.version, incoming.version)) {
    return prev;
  }
  return {
    ...prev,
    [incoming.id]: {
      ...existing,
      ...incoming,
    },
  };
}

export function upsertWindowListLWW(
  prev: BrowserWindow[],
  incoming: BrowserWindow
): BrowserWindow[] {
  if (!incoming?.id) return prev;
  const idx = prev.findIndex((w) => w.id === incoming.id);
  if (idx >= 0) {
    const existing = prev[idx];
    if (!isNewerOrEqualVersion(existing.version, incoming.version)) {
      return prev;
    }
    if (incoming.status === "closed") {
      return prev.filter((w) => w.id !== incoming.id);
    }
    const copy = [...prev];
    copy[idx] = { ...existing, ...incoming };
    return copy;
  }
  if (incoming.status === "closed") {
    return prev;
  }
  return [...prev, incoming];
}

export function reconcileWindowsSnapshotLWW(
  prev: BrowserWindow[],
  snapshot: BrowserWindow[]
): BrowserWindow[] {
  const prevById = new Map(prev.map((w) => [w.id, w]));
  const result: BrowserWindow[] = [];

  for (const incoming of snapshot) {
    if (!incoming?.id || incoming.status === "closed") continue;
    const existing = prevById.get(incoming.id);
    if (existing && !isNewerOrEqualVersion(existing.version, incoming.version)) {
      if (existing.status === "open") {
        result.push(existing);
      }
    } else {
      result.push({ ...existing, ...incoming });
    }
  }

  return result;
}

/**
 * Anchors or deduplicates a `BrowserTask` inside a `ChatMessage[]` stream by `task.id`.
 */
export function attachTaskToMessages(
  messages: ChatMessage[],
  incoming: BrowserTask
): ChatMessage[] {
  if (!incoming?.id || !incoming.messageId) return messages;
  let changed = false;

  const updated = messages.map((msg) => {
    const currentTasks = msg.browserTasks ?? [];
    const existingIdx = currentTasks.findIndex((t) => t.id === incoming.id);

    if (existingIdx >= 0) {
      const existing = currentTasks[existingIdx];
      if (!isNewerOrEqualVersion(existing.version, incoming.version)) {
        return msg;
      }
      changed = true;
      const nextTasks = [...currentTasks];
      nextTasks[existingIdx] = mergeTaskRecord(existing, incoming);
      return { ...msg, browserTasks: nextTasks };
    }

    if (msg.id === incoming.messageId) {
      changed = true;
      return {
        ...msg,
        browserTasks: [...currentTasks, incoming],
      };
    }

    return msg;
  });

  return changed ? updated : messages;
}

/**
 * Upserts a chronological assistant message (`kind="browser_interaction"` or `"browser_report"`)
 * without duplicating by `message.id`.
 */
export function upsertChronologicalMessage(
  messages: ChatMessage[],
  incomingMessage: ChatMessage
): ChatMessage[] {
  if (!incomingMessage?.id) return messages;
  const idx = messages.findIndex((m) => m.id === incomingMessage.id);
  if (idx >= 0) {
    const existing = messages[idx];
    const copy = [...messages];
    copy[idx] = {
      ...existing,
      ...incomingMessage,
      browserTasks:
        incomingMessage.browserTasks ?? existing.browserTasks,
      browserInteractions:
        incomingMessage.browserInteractions ?? existing.browserInteractions,
    };
    return copy;
  }
  const next = [...messages, incomingMessage];
  next.sort((a, b) => {
    const ta = Date.parse(a.createdAt);
    const tb = Date.parse(b.createdAt);
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
      return ta - tb;
    }
    return 0;
  });
  return next;
}

/**
 * Updates an interaction embedded inside `ChatMessage.browserInteractions[]` with LWW check.
 */
export function updateInteractionInMessages(
  messages: ChatMessage[],
  incoming: BrowserInteraction
): ChatMessage[] {
  if (!incoming?.id) return messages;
  let changed = false;

  const updated = messages.map((msg) => {
    const list = msg.browserInteractions;
    if (!list || list.length === 0) {
      if (incoming.messageId && msg.id === incoming.messageId) {
        changed = true;
        return { ...msg, browserInteractions: [incoming] };
      }
      return msg;
    }
    const idx = list.findIndex((x) => x.id === incoming.id);
    if (idx < 0) return msg;
    const existing = list[idx];
    if (!isNewerOrEqualVersion(existing.version, incoming.version)) {
      return msg;
    }
    changed = true;
    const nextList = [...list];
    nextList[idx] = { ...existing, ...incoming };
    return { ...msg, browserInteractions: nextList };
  });

  return changed ? updated : messages;
}

/**
 * Upserts an `ActivityRecord` by `id` (merging existing fields) and keeps newest `createdAt` first.
 */
export function upsertActivityRecord(
  prev: ActivityRecord[],
  incoming: ActivityRecord
): ActivityRecord[] {
  if (!incoming?.id) return prev;
  const existing = prev.find((a) => a.id === incoming.id);
  const merged: ActivityRecord = existing
    ? { ...existing, ...incoming }
    : incoming;
  const rest = prev.filter((a) => a.id !== incoming.id);
  const next = [merged, ...rest];
  next.sort((a, b) => {
    const ta = Date.parse(a.createdAt);
    const tb = Date.parse(b.createdAt);
    if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
      return tb - ta;
    }
    return 0;
  });
  return next;
}

/**
 * Suppresses redundant running/completed raw `browser_task_start` ToolCallCard chips
 * when the assistant message already anchors inline `BrowserTaskCard`(s), while preserving
 * `awaiting_approval`, `error`, and `denied` chips.
 */
export function filterVisibleToolCalls(
  toolCalls: ToolCallRecord[],
  hasAnchoredBrowserTasks: boolean,
  hasPendingApproval?: (tc: ToolCallRecord) => boolean
): ToolCallRecord[] {
  if (!hasAnchoredBrowserTasks || toolCalls.length === 0) {
    return toolCalls;
  }
  return toolCalls.filter(
    (tc) =>
      tc.name !== "browser_task_start" ||
      tc.status === "awaiting_approval" ||
      tc.status === "error" ||
      tc.status === "denied" ||
      Boolean(hasPendingApproval?.(tc))
  );
}

// ============================================================================
// WebSocket URL & CDP Input Modifier Helpers (Part J)
// ============================================================================

export function buildBrowserStreamWsUrl(windowId: string): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/api/browser/windows/${encodeURIComponent(
    windowId
  )}/stream`;
}

/**
 * CDP Input modifier bitmask (shared/BROWSER_CONTRACTS.md Part J):
 * Alt = 1, Ctrl = 2, Meta = 4, Shift = 8
 */
export function computeCdpModifiers(evt: {
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}): number {
  return (
    (evt.altKey ? 1 : 0) |
    (evt.ctrlKey ? 2 : 0) |
    (evt.metaKey ? 4 : 0) |
    (evt.shiftKey ? 8 : 0)
  );
}

export function extractHostnameSafe(
  hostname?: string | null,
  urlOrOrigin?: string | null
): string {
  if (hostname && hostname.trim()) return hostname.trim();
  if (!urlOrOrigin) return "about:blank";
  try {
    const parsed = new URL(urlOrOrigin);
    return parsed.hostname || urlOrOrigin;
  } catch {
    return urlOrOrigin;
  }
}

// ============================================================================
// Global Authenticated SSE Event Bus Client (`GET /api/events`)
// ============================================================================

const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15000;
const HEARTBEAT_WATCHDOG_MS = 45000; // Server sends `: ping\n\n` every 20s

export interface WorkspaceEventClientOptions {
  onEvent: (event: WorkspaceSSEEvent) => void;
  onConnectionStateChange?: (state: "connected" | "reconnecting" | "disconnected") => void;
}

/**
 * Connects to `GET /api/events` with cookie auth, heartbeat watchdog, and
 * exponential backoff reconnect. Returns a cleanup function that closes the stream.
 */
export function subscribeWorkspaceEvents(
  options: WorkspaceEventClientOptions
): () => void {
  let disposed = false;
  let backoffMs = INITIAL_BACKOFF_MS;
  let retryTimer: number | null = null;
  let watchdogTimer: number | null = null;
  let currentAbort: AbortController | null = null;

  const clearTimers = () => {
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (watchdogTimer !== null) {
      window.clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const resetWatchdog = () => {
    if (watchdogTimer !== null) {
      window.clearTimeout(watchdogTimer);
    }
    watchdogTimer = window.setTimeout(() => {
      currentAbort?.abort();
    }, HEARTBEAT_WATCHDOG_MS);
  };

  const scheduleReconnect = () => {
    if (disposed) return;
    clearTimers();
    options.onConnectionStateChange?.("reconnecting");
    const jitter = 0.85 + Math.random() * 0.3;
    const waitMs = Math.round(Math.min(backoffMs, MAX_BACKOFF_MS) * jitter);
    backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
    retryTimer = window.setTimeout(() => {
      void connectOnce();
    }, waitMs);
  };

  const dispatchSseBlock = (rawBlock: string) => {
    const lines = rawBlock.split(/\r?\n/);
    let eventType = "message";
    const dataLines: string[] = [];

    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        eventType = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        const raw = line.slice(5);
        dataLines.push(raw.startsWith(" ") ? raw.slice(1) : raw);
      }
    }

    if (dataLines.length === 0) return;
    const payloadStr = dataLines.join("\n").trim();
    if (!payloadStr) return;

    try {
      const parsed = JSON.parse(payloadStr);
      const evt = {
        type: eventType as WorkspaceSSEEvent["type"],
        data: parsed,
      } as WorkspaceSSEEvent;

      if (evt.type === "connected") {
        backoffMs = INITIAL_BACKOFF_MS;
        options.onConnectionStateChange?.("connected");
      }

      options.onEvent(evt);
    } catch {
      // ignore malformed JSON chunks
    }
  };

  const connectOnce = async () => {
    if (disposed) return;
    const abortCtrl = new AbortController();
    currentAbort = abortCtrl;
    resetWatchdog();

    try {
      const res = await fetch("/api/events", {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          "Cache-Control": "no-cache",
        },
        credentials: "include",
        signal: abortCtrl.signal,
      });

      if (disposed) return;

      if (res.status === 401) {
        clearTimers();
        options.onConnectionStateChange?.("disconnected");
        triggerUnauthorized();
        return;
      }

      if (!res.ok || !res.body) {
        scheduleReconnect();
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";

      while (!disposed) {
        const { done, value } = await reader.read();
        if (disposed) break;
        resetWatchdog();

        if (done) {
          buffer += decoder.decode();
          break;
        }

        buffer += decoder.decode(value, { stream: true });

        let sepMatch: RegExpExecArray | null;
        const sepRegex = /\r?\n\r?\n/;
        while ((sepMatch = sepRegex.exec(buffer)) !== null) {
          const block = buffer.slice(0, sepMatch.index);
          buffer = buffer.slice(sepMatch.index + sepMatch[0].length);
          if (block.trim()) {
            dispatchSseBlock(block);
          }
        }
      }

      if (!disposed) {
        if (buffer.trim()) {
          dispatchSseBlock(buffer);
        }
        scheduleReconnect();
      }
    } catch {
      if (!disposed) {
        scheduleReconnect();
      }
    }
  };

  void connectOnce();

  return () => {
    disposed = true;
    clearTimers();
    currentAbort?.abort();
  };
}
