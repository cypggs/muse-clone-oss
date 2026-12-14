// Shared TypeScript contract types mirrored by backend/ and frontend/
// Authoritative spec: shared/CONTRACTS.md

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

export interface ChatMessage {
  id: string;
  chatId: string;
  role: "user" | "assistant" | "system";
  content: string;
  toolCalls?: ToolCallRecord[];
  createdAt: string;
}

export interface ActivityRecord {
  id: string;
  chatId?: string | null;
  title: string;
  summary: string;
  status: "running" | "completed" | "error";
  source: "chat" | "cron" | "system";
  createdAt: string;
}

export interface ApprovalRecord {
  id: string;
  chatId?: string | null;
  toolCallId?: string | null;
  kind: "shell_command" | "file_write" | "egress_domain" | "credential_use";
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

export interface MemoryFile {
  name: "SOUL.md" | "MEMORY.md" | "USER.md" | "IDENTITY.md";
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
