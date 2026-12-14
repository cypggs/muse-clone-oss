// Mirrored from shared/CONTRACTS.md (Parts A-F) & shared/BROWSER_CONTRACTS.md (Parts G-J)

export type ThemeMode = "light" | "dark" | "system";
export type AccentColor =
  | "terracotta"
  | "sky"
  | "sage"
  | "lavender"
  | "rose"
  | "sand"
  | "monochrome";

export type ShellApprovalPolicy = "ask_risky" | "always_ask" | "auto_allow";

export interface Chat {
  id: string;
  title: string;
  isMain: boolean;
  lastMessagePreview: string;
  createdAt: string;
  updatedAt: string;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status: "running" | "awaiting_approval" | "completed" | "error" | "denied";
  output?: string;
  exitCode?: number | null;
  truncated?: boolean;
  durationMs?: number;
  approvalId?: string;
}

// ============================================================================
// Part G: Phase 2 Browser Use Domain Types
// ============================================================================

export type BrowserTaskStatus =
  | "queued"
  | "running"
  | "paused_takeover"
  | "paused_login"
  | "paused_otp"
  | "paused_captcha"
  | "paused_question"
  | "completed"
  | "cancelled"
  | "failed";

export type BrowserController = "idle" | "agent" | "user";

export type BrowserErrorCode =
  | "SSRF_BLOCKED"
  | "PASSWORD_FIELD_BLOCKED"
  | "ORIGIN_MISMATCH"
  | "WINDOW_NOT_FOUND"
  | "CAPTCHA_DETECTED"
  | "CONTROLLER_CONFLICT"
  | "RESOURCE_EXHAUSTED"
  | "TAB_LIMIT"
  | "SIDECAR_UNAVAILABLE"
  | "NAVIGATION_TIMEOUT"
  | "VAULT_UNAVAILABLE"
  | "EXEC_ERROR";

export interface BrowserTabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

export interface ElementRef {
  ref: string;
  frameOrigin: string;
  role: string;
  tag: string;
  text: string;
  placeholder?: string;
  inputType?: string;
  ariaLabel?: string;
  href?: string;
  checked?: boolean;
  disabled?: boolean;
}

export interface BrowserWindow {
  id: string;
  version: number;
  profileName: string;
  status: "open" | "closed";
  controller: BrowserController;
  controlEpoch: number;
  controllerSessionId: string | null;
  takeoverAllowed: boolean;
  currentUrl: string;
  hostname: string;
  title: string;
  tabs: BrowserTabInfo[];
  activeTabId: string | null;
  activeTaskId: string | null;
  lastTaskStatus: BrowserTaskStatus | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface BrowserTaskStep {
  id: string;
  taskId: string;
  stepIndex: number;
  action: string;
  label: string;
  url?: string;
  status: "running" | "completed" | "error";
  createdAt: string;
}

export type BrowserInteractionKind = "login" | "otp" | "captcha" | "question";
export type BrowserInteractionStatus =
  | "pending"
  | "resolved"
  | "cancelled"
  | "expired";

export interface BrowserInteraction {
  id: string;
  version: number;
  taskId: string;
  windowId: string;
  chatId: string;
  messageId: string | null;
  kind: BrowserInteractionKind;
  status: BrowserInteractionStatus;
  title: string;
  prompt: string;
  hostname?: string;
  origin?: string;
  usernameLabel?: string;
  passwordLabel?: string;
  vaultAvailable?: boolean;
  hasSavedCredential?: boolean;
  savedCredentialId?: string;
  savedCredentialLabel?: string;
  options?: string[];
  answerSummary?: string;
  expiresAt: string;
  createdAt: string;
  resolvedAt?: string | null;
}

export interface BrowserTask {
  id: string;
  version: number;
  chatId: string;
  messageId: string | null;
  windowId: string;
  source: "chat" | "cron" | "system";
  takeoverAllowed: boolean;
  title: string;
  goal: string;
  status: BrowserTaskStatus;
  stepLabel: string;
  currentUrl: string;
  hostname: string;
  thumbnailVersion: number;
  summary?: string | null;
  error?: string | null;
  steps?: BrowserTaskStep[];
  pendingInteraction?: BrowserInteraction | null;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
}

export interface BrowserDownloadRecord {
  id: string;
  windowId: string;
  taskId: string | null;
  filename: string;
  sizeBytes: number;
  downloadUrl: string;
  sandboxPath: string | null;
  createdAt: string;
}

export interface SavedCredentialMeta {
  id: string;
  origin: string;
  hostname: string;
  label: string;
  usernameMasked: string;
  agentPolicy: "ask" | "auto";
  keyVersion: number;
  createdAt: string;
  updatedAt: string;
}

export type BrowserPermissionSetting = "allow" | "ask" | "deny";

export interface BrowserPermissions {
  visitWebsites: BrowserPermissionSetting;
  downloadFiles: BrowserPermissionSetting;
  uploadFiles: "deny";
  fillSavedCredentials: BrowserPermissionSetting;
}

export type ChatMessageKind = "chat" | "browser_interaction" | "browser_report";

export interface ChatAttachment {
  id: string;
  chatId: string;
  messageId?: string | null;
  kind: "image" | "file";
  filename: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
  sandboxPath?: string | null;
  width?: number | null;
  height?: number | null;
  createdAt: string;
}

export interface ChatMessage {
  id: string;
  chatId: string;
  role: "user" | "assistant" | "system";
  kind?: ChatMessageKind;
  content: string;
  attachments?: ChatAttachment[];
  toolCalls?: ToolCallRecord[];
  browserTasks?: BrowserTask[];
  browserInteractions?: BrowserInteraction[];
  browserTaskId?: string | null;
  createdAt: string;
  isStreaming?: boolean;
  streamError?: string;
}

export interface ActivityRecord {
  id: string;
  chatId?: string | null;
  title: string;
  summary: string;
  status: "running" | "completed" | "error";
  source: "chat" | "cron" | "system";
  kind?: string;
  browserTaskId?: string | null;
  taskId?: string | null;
  createdAt: string;
}

export interface ApprovalRecord {
  id: string;
  chatId?: string | null;
  toolCallId?: string | null;
  kind:
    | "shell_command"
    | "file_write"
    | "egress_domain"
    | "credential_use"
    | "browser_visit"
    | "browser_download";
  title: string;
  description: string;
  riskLevel: "medium" | "high";
  status: "pending" | "allowed_once" | "denied" | "expired";
  createdAt: string;
  decidedAt?: string | null;
}

export interface ScheduledTask {
  id: string;
  title: string;
  prompt: string;
  cronExpr: string;
  status: "active" | "paused";
  lastRunAt?: string | null;
  lastRunSummary?: string | null;
  nextRunAt?: string | null;
  createdAt: string;
}

export type MemoryFileName = "SOUL.md" | "MEMORY.md" | "USER.md" | "IDENTITY.md";

export interface MemoryFile {
  name: MemoryFileName;
  content: string;
  updatedAt: string;
  sizeBytes: number;
}

export interface SandboxFileEntry {
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
  updatedAt: string;
}

export interface SandboxFileReadResponse {
  path: string;
  content: string;
  sizeBytes: number;
  truncated: boolean;
}

export interface AgentStatusResponse {
  agent: {
    name: string;
    avatarPreset: string;
    status: "connected" | "reconnecting" | "disconnected";
    model: string;
  };
  sandbox: {
    connected: boolean;
    ready: boolean;
    readyTimestamp: string | null;
    handoffEpoch: number;
    listeningPortsCount: number;
    uptimeSec: number;
    storage: {
      immutableLayer: string;
      persistentHome: string;
      volatileScratch: string;
    };
  };
  browser?: {
    sidecarReady?: boolean;
    chromiumRunning?: boolean;
    openWindowsCount?: number;
  };
  pendingApprovalsCount: number;
  activeTasksCount: number;
}

export interface SandboxInfoResponse {
  connected: boolean;
  ready: boolean;
  readyTimestamp: string | null;
  handoffEpoch: number;
  listeningPortsCount: number;
  uptimeSec: number;
  memoryRssKb: number;
  homeDiskUsedBytes: number;
  artifacts: string[];
  cdcSignals: string[];
  isolation: {
    readOnlyRootfs: boolean;
    nonRootUid: number;
    zeroInboundTcp: boolean;
    udsSocketPath: string;
    credentialsInSandbox: boolean;
    gitGuardActive: boolean;
  };
  storage: {
    immutableLayer: string;
    persistentHome: string;
    volatileScratch: string;
  };
}

export interface SettingsResponse {
  appearance: {
    theme: ThemeMode;
    accentColor: AccentColor;
  };
  permissions: {
    shellApprovalPolicy: ShellApprovalPolicy;
    allowedEgressMode: string;
    browser?: BrowserPermissions;
  };
  model: {
    provider: string;
    modelId: string;
    endpoint: string;
    keyIsolatedInControlPlane: boolean;
  };
  usage: {
    totalMessages: number;
    totalToolCalls: number;
    promptTokens: number;
    completionTokens: number;
  };
  devices: Array<{
    id: string;
    label: string;
    userAgent: string;
    lastActiveAt: string;
    current: boolean;
  }>;
}

export interface AuthStatusResponse {
  authenticated: boolean;
  agentName?: string;
}

// All turn SSE event types from shared/CONTRACTS.md Part B (+ browser_task_created dedup compatibility)
export type ChatSSEEvent =
  | { type: "user_message"; data: { message: ChatMessage } }
  | { type: "assistant_start"; data: { messageId: string; chatId: string; createdAt?: string } }
  | { type: "text_delta"; data: { messageId: string; delta: string } }
  | { type: "tool_start"; data: { messageId: string; toolCall: ToolCallRecord } }
  | {
      type: "approval_required";
      data: { messageId: string; toolCallId: string; approval: ApprovalRecord };
    }
  | { type: "tool_result"; data: { messageId: string; toolCall: ToolCallRecord } }
  | { type: "activity_update"; data: { activity: ActivityRecord } }
  | { type: "chat_updated"; data: { chat: Chat } }
  | { type: "browser_task_created"; data: { task: BrowserTask } }
  | { type: "browser_task_updated"; data: { task: BrowserTask } }
  | { type: "browser_window_updated"; data: { window: BrowserWindow } }
  | {
      type: "done";
      data: {
        message: ChatMessage;
        usage?: { promptTokens: number; completionTokens: number };
      };
    }
  | {
      type: "error";
      data: { message: string; code?: string };
    };

// ============================================================================
// Part H: Authenticated Workspace SSE Event Bus (`GET /api/events`)
// ============================================================================

export type WorkspaceSSEEvent =
  | {
      type: "connected";
      data: {
        timestamp: string;
        sidecarReady: boolean;
        vaultAvailable: boolean;
      };
    }
  | { type: "browser_window_updated"; data: { window: BrowserWindow } }
  | { type: "browser_window_closed"; data: { windowId: string } }
  | { type: "browser_task_created"; data: { task: BrowserTask } }
  | { type: "browser_task_updated"; data: { task: BrowserTask } }
  | {
      type: "browser_interaction_created";
      data: { interaction: BrowserInteraction; message?: ChatMessage };
    }
  | {
      type: "browser_interaction_updated";
      data: { interaction: BrowserInteraction };
    }
  | {
      type: "browser_task_completed";
      data: { task: BrowserTask; reportMessage?: ChatMessage };
    }
  | {
      type: "browser_task_failed";
      data: { task: BrowserTask; reportMessage?: ChatMessage };
    }
  | {
      type: "browser_task_cancelled";
      data: { task: BrowserTask; reportMessage?: ChatMessage };
    }
  | { type: "browser_download"; data: { download: BrowserDownloadRecord } }
  | { type: "activity_update"; data: { activity: ActivityRecord } };

// ============================================================================
// Part J: Authenticated Live View WebSocket Messages
// ============================================================================

export type BrowserStreamServerMessage =
  | {
      type: "hello";
      window: BrowserWindow;
      viewport: { width: number; height: number };
    }
  | {
      type: "frame";
      tabId: string;
      format: "jpeg";
      data: string;
      width: number;
      height: number;
      ts: number;
    }
  | { type: "window_updated"; window: BrowserWindow }
  | { type: "window_closed"; windowId: string }
  | { type: "error"; code: BrowserErrorCode; message: string }
  | { type: "pong" };

export type BrowserStreamClientMessage =
  | {
      type: "mouse";
      action: "move" | "down" | "up" | "wheel";
      x: number;
      y: number;
      button?: "left" | "middle" | "right";
      clickCount?: number;
      deltaX?: number;
      deltaY?: number;
      modifiers?: number;
    }
  | {
      type: "key";
      action: "down" | "up" | "char";
      key: string;
      code?: string;
      text?: string;
      modifiers?: number;
    }
  | { type: "paste"; text: string }
  | { type: "ping" };
