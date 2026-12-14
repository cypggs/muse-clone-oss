import type {
  AccentColor,
  ActivityRecord,
  AgentStatusResponse,
  ApprovalRecord,
  AuthStatusResponse,
  BrowserDownloadRecord,
  BrowserInteraction,
  BrowserPermissions,
  BrowserTask,
  BrowserTaskStep,
  BrowserWindow,
  Chat,
  ChatAttachment,
  ChatMessage,
  ChatSSEEvent,
  MemoryFile,
  MemoryFileName,
  SandboxFileEntry,
  SandboxFileReadResponse,
  SandboxInfoResponse,
  SavedCredentialMeta,
  ScheduledTask,
  SettingsResponse,
  ShellApprovalPolicy,
  ThemeMode,
} from "../types/contracts";

export class ApiHttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiHttpError";
    this.status = status;
    this.code = code;
  }
}

let unauthorizedHandler: (() => void) | null = null;

export function setOnUnauthorized(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function triggerUnauthorized(): void {
  unauthorizedHandler?.();
}

async function apiFetch<T>(
  path: string,
  init: RequestInit = {},
  options: { skipUnauthorizedHook?: boolean } = {}
): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const res = await fetch(path, {
    ...init,
    headers,
    credentials: "include",
  });

  if (res.status === 401 && !options.skipUnauthorizedHook) {
    unauthorizedHandler?.();
  }

  if (!res.ok) {
    let errMsg = `Request failed (${res.status})`;
    let errCode: string | undefined;
    try {
      const data = (await res.json()) as {
        error?: string;
        message?: string;
        code?: string;
      };
      errMsg = data.error || data.message || errMsg;
      errCode = data.code;
    } catch {
      // ignore non-json error bodies
    }
    throw new ApiHttpError(res.status, errMsg, errCode);
  }

  if (res.status === 204) {
    return {} as T;
  }
  return (await res.json()) as T;
}

// Part A: Auth
export const api = {
  getAuthStatus(): Promise<AuthStatusResponse> {
    return apiFetch<AuthStatusResponse>(
      "/api/auth/status",
      {},
      { skipUnauthorizedHook: true }
    );
  },

  login(password: string): Promise<{ ok: boolean; authenticated: boolean }> {
    return apiFetch(
      "/api/auth/login",
      {
        method: "POST",
        body: JSON.stringify({ password }),
      },
      { skipUnauthorizedHook: true }
    );
  },

  logout(): Promise<{ ok: boolean }> {
    return apiFetch("/api/auth/logout", { method: "POST" });
  },

  // Part B: Chats & Messages
  async listChats(query?: string): Promise<Chat[]> {
    const qs =
      query && query.trim() ? `?q=${encodeURIComponent(query.trim())}` : "";
    const data = await apiFetch<{ chats?: Chat[] }>(`/api/chats${qs}`);
    return Array.isArray(data.chats) ? data.chats : [];
  },

  async createChat(title?: string): Promise<Chat> {
    const data = await apiFetch<{ chat: Chat }>("/api/chats", {
      method: "POST",
      body: JSON.stringify(title ? { title } : {}),
    });
    return data.chat;
  },

  async renameChat(id: string, title: string): Promise<Chat> {
    const data = await apiFetch<{ chat: Chat }>(
      `/api/chats/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ title }),
      }
    );
    return data.chat;
  },

  deleteChat(id: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/chats/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  async getChatMessages(
    chatId: string,
    limit = 100
  ): Promise<{ chat?: Chat; messages: ChatMessage[] }> {
    const data = await apiFetch<{ chat?: Chat; messages?: ChatMessage[] }>(
      `/api/chats/${encodeURIComponent(chatId)}/messages?limit=${limit}`
    );
    return {
      chat: data.chat,
      messages: Array.isArray(data.messages) ? data.messages : [],
    };
  },

  deleteMessage(chatId: string, messageId: string): Promise<{ ok: boolean }> {
    return apiFetch(
      `/api/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`,
      { method: "DELETE" }
    );
  },

  abortChat(chatId: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/chats/${encodeURIComponent(chatId)}/abort`, {
      method: "POST",
    });
  },

  async uploadChatAttachment(
    chatId: string,
    payload: { filename: string; mimeType?: string; dataBase64: string }
  ): Promise<ChatAttachment> {
    const data = await apiFetch<
      { attachment?: ChatAttachment } & Partial<ChatAttachment>
    >(`/api/chats/${encodeURIComponent(chatId)}/attachments`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    return (data.attachment ?? data) as ChatAttachment;
  },

  deleteAttachment(id: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/attachments/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  streamMessage(
    chatId: string,
    content: string,
    handlers:
      | ((event: ChatSSEEvent) => void)
      | { onEvent: (event: ChatSSEEvent) => void; signal?: AbortSignal },
    attachmentIds?: string[]
  ): Promise<void> {
    const onEvent =
      typeof handlers === "function" ? handlers : handlers.onEvent;
    const signal =
      typeof handlers === "function" ? undefined : handlers.signal;
    return streamChatMessage({
      chatId,
      content,
      attachmentIds,
      signal,
      onEvent,
    });
  },

  // Part C: Agent Status, Right Panel, Approvals, Scheduled Tasks
  getAgentStatus(): Promise<AgentStatusResponse> {
    return apiFetch<AgentStatusResponse>("/api/agent/status");
  },

  updateAgentIdentity(payload: {
    name?: string;
    avatarPreset?: string;
  }): Promise<{ agent: AgentStatusResponse["agent"] }> {
    return apiFetch("/api/agent/identity", {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
  },

  async listActivities(limit = 50): Promise<ActivityRecord[]> {
    const data = await apiFetch<{ activities?: ActivityRecord[] }>(
      `/api/activities?limit=${limit}`
    );
    return Array.isArray(data.activities) ? data.activities : [];
  },

  async listApprovals(): Promise<ApprovalRecord[]> {
    const data = await apiFetch<{ approvals?: ApprovalRecord[] }>(
      "/api/approvals"
    );
    return Array.isArray(data.approvals) ? data.approvals : [];
  },

  async decideApproval(
    approvalId: string,
    decision: "allow_once" | "deny"
  ): Promise<ApprovalRecord> {
    const data = await apiFetch<{ approval: ApprovalRecord }>(
      `/api/approvals/${encodeURIComponent(approvalId)}/decide`,
      {
        method: "POST",
        body: JSON.stringify({ decision }),
      }
    );
    return data.approval;
  },

  async listTasks(): Promise<ScheduledTask[]> {
    const data = await apiFetch<{ tasks?: ScheduledTask[] }>("/api/tasks");
    return Array.isArray(data.tasks) ? data.tasks : [];
  },

  async createTask(payload: {
    title: string;
    prompt: string;
    cronExpr: string;
    status?: "active" | "paused";
  }): Promise<ScheduledTask | null> {
    const data = await apiFetch<
      { task?: ScheduledTask } & Partial<ScheduledTask>
    >("/api/tasks", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    return data.task ?? (data.id ? (data as ScheduledTask) : null);
  },

  async updateTask(
    taskId: string,
    payload: Partial<
      Pick<ScheduledTask, "title" | "prompt" | "cronExpr" | "status">
    >
  ): Promise<ScheduledTask | null> {
    const data = await apiFetch<
      { task?: ScheduledTask } & Partial<ScheduledTask>
    >(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
    return data.task ?? (data.id ? (data as ScheduledTask) : null);
  },

  runTaskNow(taskId: string): Promise<{ ok?: boolean }> {
    return apiFetch(`/api/tasks/${encodeURIComponent(taskId)}/run`, {
      method: "POST",
    });
  },

  deleteTask(taskId: string): Promise<{ ok?: boolean }> {
    return apiFetch(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: "DELETE",
    });
  },

  // Part D: Memory & Sandbox Files
  async listMemoryFiles(): Promise<MemoryFile[]> {
    const data = await apiFetch<{ files?: MemoryFile[] }>("/api/memory");
    return Array.isArray(data.files) ? data.files : [];
  },

  async saveMemoryFile(
    filename: MemoryFileName,
    content: string
  ): Promise<MemoryFile> {
    const data = await apiFetch<{ file?: MemoryFile } & Partial<MemoryFile>>(
      `/api/memory/${encodeURIComponent(filename)}`,
      {
        method: "PUT",
        body: JSON.stringify({ content }),
      }
    );
    if (data.file) return data.file;
    return {
      name: filename,
      content,
      updatedAt: data.updatedAt ?? new Date().toISOString(),
      sizeBytes: data.sizeBytes ?? new TextEncoder().encode(content).length,
    };
  },

  async listSandboxFiles(
    dirPath = "/home/hatch/workspace"
  ): Promise<{ path: string; entries: SandboxFileEntry[] }> {
    const data = await apiFetch<{
      path?: string;
      entries?: SandboxFileEntry[];
    }>(`/api/sandbox/files?path=${encodeURIComponent(dirPath)}`);
    return {
      path: data.path ?? dirPath,
      entries: Array.isArray(data.entries) ? data.entries : [],
    };
  },

  readSandboxFile(filePath: string): Promise<SandboxFileReadResponse> {
    return apiFetch<SandboxFileReadResponse>(
      `/api/sandbox/file?path=${encodeURIComponent(filePath)}`
    );
  },

  getSandboxInfo(): Promise<SandboxInfoResponse> {
    return apiFetch<SandboxInfoResponse>("/api/sandbox/info");
  },

  resetVolatileSandbox(): Promise<{
    ok: boolean;
    handoffEpoch: number;
    readyTimestamp: string;
  }> {
    return apiFetch("/api/sandbox/reset", { method: "POST" });
  },

  // Part E: Settings, Devices, Export (extended with permissions.browser)
  getSettings(): Promise<SettingsResponse> {
    return apiFetch<SettingsResponse>("/api/settings");
  },

  updateSettings(payload: {
    appearance?: { theme?: ThemeMode; accentColor?: AccentColor };
    permissions?: {
      shellApprovalPolicy?: ShellApprovalPolicy;
      browser?: Partial<BrowserPermissions>;
    };
  }): Promise<Partial<SettingsResponse>> {
    return apiFetch("/api/settings", {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
  },

  revokeDevice(deviceId: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/settings/devices/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
    });
  },

  async downloadExport(): Promise<void> {
    const res = await fetch("/api/data/export", { credentials: "include" });
    if (res.status === 401) {
      unauthorizedHandler?.();
      throw new ApiHttpError(401, "Unauthorized");
    }
    if (!res.ok) {
      throw new ApiHttpError(res.status, `Export failed (${res.status})`);
    }
    const text = await res.text();
    const blob = new Blob([text], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const dateStamp = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `muse-export-${dateStamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },

  // ==========================================================================
  // Part I: Browser REST Endpoints (`/api/browser/*`)
  // ==========================================================================

  async listBrowserWindows(): Promise<{
    windows: BrowserWindow[];
    sidecarReady: boolean;
    chromiumRunning: boolean;
    vaultAvailable: boolean;
  }> {
    const data = await apiFetch<{
      windows?: BrowserWindow[];
      sidecarReady?: boolean;
      chromiumRunning?: boolean;
      vaultAvailable?: boolean;
    }>("/api/browser/windows");
    return {
      windows: Array.isArray(data.windows) ? data.windows : [],
      sidecarReady: Boolean(data.sidecarReady),
      chromiumRunning: Boolean(data.chromiumRunning),
      vaultAvailable: Boolean(data.vaultAvailable),
    };
  },

  async openBrowserWindow(payload?: {
    profileName?: string;
    startUrl?: string;
  }): Promise<BrowserWindow> {
    const data = await apiFetch<{ window: BrowserWindow }>(
      "/api/browser/windows",
      {
        method: "POST",
        body: JSON.stringify(payload ?? {}),
      }
    );
    return data.window;
  },

  async getBrowserWindow(windowId: string): Promise<BrowserWindow> {
    const data = await apiFetch<{ window: BrowserWindow }>(
      `/api/browser/windows/${encodeURIComponent(windowId)}`
    );
    return data.window;
  },

  closeBrowserWindow(windowId: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/browser/windows/${encodeURIComponent(windowId)}`, {
      method: "DELETE",
    });
  },

  getBrowserWindowThumbnailUrl(
    windowId: string,
    thumbnailVersion?: number
  ): string {
    const qs =
      thumbnailVersion !== undefined ? `?v=${thumbnailVersion}` : "";
    return `/api/browser/windows/${encodeURIComponent(windowId)}/thumbnail${qs}`;
  },

  takeoverBrowserWindow(
    windowId: string
  ): Promise<{ window: BrowserWindow; task?: BrowserTask }> {
    return apiFetch(
      `/api/browser/windows/${encodeURIComponent(windowId)}/takeover`,
      { method: "POST" }
    );
  },

  releaseBrowserWindow(
    windowId: string
  ): Promise<{ window: BrowserWindow; task?: BrowserTask }> {
    return apiFetch(
      `/api/browser/windows/${encodeURIComponent(windowId)}/release`,
      { method: "POST" }
    );
  },

  navigateBrowserWindow(
    windowId: string,
    payload: {
      action: "goto" | "back" | "forward" | "reload";
      url?: string;
    }
  ): Promise<{ window: BrowserWindow }> {
    return apiFetch(
      `/api/browser/windows/${encodeURIComponent(windowId)}/navigate`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    );
  },

  manageBrowserTabs(
    windowId: string,
    payload: {
      action: "new" | "switch" | "close";
      tabId?: string;
      url?: string;
    }
  ): Promise<{ window: BrowserWindow }> {
    return apiFetch(
      `/api/browser/windows/${encodeURIComponent(windowId)}/tabs`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    );
  },

  async listBrowserTasks(params?: {
    chatId?: string;
    limit?: number;
  }): Promise<BrowserTask[]> {
    const sp = new URLSearchParams();
    if (params?.chatId) sp.set("chatId", params.chatId);
    if (params?.limit) sp.set("limit", String(params.limit));
    const qs = sp.toString() ? `?${sp.toString()}` : "";
    const data = await apiFetch<{ tasks?: BrowserTask[] }>(
      `/api/browser/tasks${qs}`
    );
    return Array.isArray(data.tasks) ? data.tasks : [];
  },

  async getBrowserTask(taskId: string): Promise<{
    task: BrowserTask;
    steps: BrowserTaskStep[];
    interactions: BrowserInteraction[];
  }> {
    const data = await apiFetch<{
      task: BrowserTask;
      steps?: BrowserTaskStep[];
      interactions?: BrowserInteraction[];
    }>(`/api/browser/tasks/${encodeURIComponent(taskId)}`);
    return {
      task: data.task,
      steps: Array.isArray(data.steps)
        ? data.steps
        : Array.isArray(data.task?.steps)
          ? data.task.steps
          : [],
      interactions: Array.isArray(data.interactions) ? data.interactions : [],
    };
  },

  async cancelBrowserTask(
    taskId: string,
    closeWindow = true
  ): Promise<BrowserTask> {
    const data = await apiFetch<{ task: BrowserTask }>(
      `/api/browser/tasks/${encodeURIComponent(taskId)}/cancel`,
      {
        method: "POST",
        body: JSON.stringify({ closeWindow }),
      }
    );
    return data.task;
  },

  /**
   * Direct Secure Store submission — credentials flow ONLY in this HTTPS POST body,
   * NEVER written to chat draft, chat messages, localStorage, or console!
   */
  submitBrowserTaskCredentials(
    taskId: string,
    payload: {
      interactionId: string;
      username: string;
      password: string;
      save?: boolean;
      label?: string;
      agentPolicy?: "ask" | "auto";
    }
  ): Promise<{ ok: boolean; interaction: BrowserInteraction }> {
    return apiFetch(
      `/api/browser/tasks/${encodeURIComponent(taskId)}/credentials`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    );
  },

  useSavedBrowserCredential(
    taskId: string,
    payload: { interactionId: string; credentialId: string }
  ): Promise<{ ok: boolean; interaction: BrowserInteraction }> {
    return apiFetch(
      `/api/browser/tasks/${encodeURIComponent(taskId)}/credentials/use-saved`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    );
  },

  /**
   * Direct one-time verification code submission — NEVER persisted in chat or storage!
   */
  submitBrowserTaskOtp(
    taskId: string,
    payload: { interactionId: string; code: string }
  ): Promise<{ ok: boolean; interaction: BrowserInteraction }> {
    return apiFetch(`/api/browser/tasks/${encodeURIComponent(taskId)}/otp`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  submitBrowserTaskAnswer(
    taskId: string,
    payload: { interactionId: string; answer: string }
  ): Promise<{ ok: boolean; interaction: BrowserInteraction }> {
    return apiFetch(`/api/browser/tasks/${encodeURIComponent(taskId)}/answer`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  // Secure Store CRUD (metadata only returned by server; plaintext password never returned)
  async listSavedCredentials(): Promise<{
    credentials: SavedCredentialMeta[];
    vaultAvailable: boolean;
  }> {
    const data = await apiFetch<{
      credentials?: SavedCredentialMeta[];
      vaultAvailable?: boolean;
    }>("/api/browser/credentials");
    return {
      credentials: Array.isArray(data.credentials) ? data.credentials : [],
      vaultAvailable: Boolean(data.vaultAvailable),
    };
  },

  async createSavedCredential(payload: {
    origin: string;
    label: string;
    username: string;
    password: string;
    agentPolicy?: "ask" | "auto";
  }): Promise<SavedCredentialMeta> {
    const data = await apiFetch<{ credential: SavedCredentialMeta }>(
      "/api/browser/credentials",
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    );
    return data.credential;
  },

  async updateSavedCredential(
    id: string,
    payload: { label?: string; agentPolicy?: "ask" | "auto" }
  ): Promise<SavedCredentialMeta> {
    const data = await apiFetch<{ credential: SavedCredentialMeta }>(
      `/api/browser/credentials/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(payload),
      }
    );
    return data.credential;
  },

  deleteSavedCredential(id: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/browser/credentials/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  async listBrowserDownloads(): Promise<BrowserDownloadRecord[]> {
    const data = await apiFetch<{ downloads?: BrowserDownloadRecord[] }>(
      "/api/browser/downloads"
    );
    return Array.isArray(data.downloads) ? data.downloads : [];
  },

  getBrowserDownloadFileUrl(downloadId: string): string {
    return `/api/browser/downloads/${encodeURIComponent(downloadId)}/file`;
  },
};

/**
 * Streams an assistant turn over SSE (`POST /api/chats/:id/messages`)
 * and emits parsed `ChatSSEEvent` objects.
 */
export async function streamChatMessage(params: {
  chatId: string;
  content: string;
  attachmentIds?: string[];
  signal?: AbortSignal;
  onEvent: (event: ChatSSEEvent) => void;
}): Promise<void> {
  const { chatId, content, attachmentIds, signal, onEvent } = params;

  const requestBody: { content: string; attachmentIds?: string[] } = {
    content,
  };
  if (attachmentIds && attachmentIds.length > 0) {
    requestBody.attachmentIds = attachmentIds;
  }

  const res = await fetch(
    `/api/chats/${encodeURIComponent(chatId)}/messages`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      credentials: "include",
      body: JSON.stringify(requestBody),
      signal,
    }
  );

  if (res.status === 401) {
    unauthorizedHandler?.();
    throw new ApiHttpError(401, "Unauthorized");
  }

  if (!res.ok) {
    let errMsg = `Failed to send message (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string; message?: string };
      errMsg = data.error || data.message || errMsg;
    } catch {
      // ignore
    }
    throw new ApiHttpError(res.status, errMsg);
  }

  if (!res.body) {
    throw new Error("Empty response stream");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  const dispatchBlock = (rawBlock: string) => {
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
    if (!payloadStr || payloadStr === "[DONE]") return;

    try {
      const parsed = JSON.parse(payloadStr);
      onEvent({
        type: eventType as ChatSSEEvent["type"],
        data: parsed,
      } as ChatSSEEvent);
    } catch {
      // ignore malformed SSE chunk
    }
  };

  while (true) {
    const { done, value } = await reader.read();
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
        dispatchBlock(block);
      }
    }
  }

  if (buffer.trim()) {
    dispatchBlock(buffer);
  }
}
