import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Cpu,
  Download,
  Globe,
  Hand,
  HardDrive,
  KeyRound,
  Lock,
  LogOut,
  Monitor,
  MonitorSmartphone,
  Moon,
  Palette,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import { ACCENT_OPTIONS } from "../lib/theme";
import {
  formatBytes,
  formatRelativeAgo,
  formatUptime,
} from "../lib/format";
import type {
  AccentColor,
  BrowserPermissions,
  BrowserPermissionSetting,
  SandboxInfoResponse,
  SavedCredentialMeta,
  SettingsResponse,
  ShellApprovalPolicy,
  ThemeMode,
} from "../types/contracts";
import { SecureStoreModal } from "./SecureStoreModal";

export type SettingsTab =
  | "general"
  | "appearance"
  | "permissions"
  | "secure-store"
  | "sandbox"
  | "devices"
  | "data";

interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTab;
  themeMode: ThemeMode;
  accentColor: AccentColor;
  settings: SettingsResponse | null;
  onClose: () => void;
  onThemeChange: (mode: ThemeMode) => void;
  onAccentChange: (accent: AccentColor) => void;
  onPolicyChange: (policy: ShellApprovalPolicy) => Promise<void>;
  onBrowserPermissionsChange: (
    next: Partial<BrowserPermissions>
  ) => Promise<void>;
  onRevokeDevice: (deviceId: string) => Promise<void>;
  onSandboxResetComplete: () => Promise<void>;
  onLogout: () => Promise<void>;
}

const NAV_ITEMS: Array<{
  id: SettingsTab;
  label: string;
  icon: typeof Settings;
}> = [
  { id: "general", label: "General", icon: Settings },
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "permissions", label: "Permissions", icon: Hand },
  { id: "secure-store", label: "Secure Store", icon: KeyRound },
  { id: "sandbox", label: "Sandbox", icon: Cpu },
  { id: "devices", label: "Devices", icon: MonitorSmartphone },
  { id: "data", label: "Data controls", icon: Lock },
];

const POLICY_OPTIONS: Array<{
  id: ShellApprovalPolicy;
  title: string;
  desc: string;
}> = [
  {
    id: "ask_risky",
    title: "Ask on risky commands (Recommended)",
    desc: "Routine workspace reads/commands run smoothly; destructive, privileged, or network-mutating shell commands pause for Sentinel approval.",
  },
  {
    id: "always_ask",
    title: "Always ask before shell execution",
    desc: "Every shell_exec tool call requires an explicit one-time Allow decision from you.",
  },
  {
    id: "auto_allow",
    title: "Auto-allow sandbox commands",
    desc: "Execute commands inside the isolated non-root sandbox without interactive prompts.",
  },
];

const DEFAULT_BROWSER_PERMISSIONS: BrowserPermissions = {
  visitWebsites: "allow",
  downloadFiles: "ask",
  uploadFiles: "deny",
  fillSavedCredentials: "ask",
};

export function SettingsModal({
  open,
  initialTab = "general",
  themeMode,
  accentColor,
  settings,
  onClose,
  onThemeChange,
  onAccentChange,
  onPolicyChange,
  onBrowserPermissionsChange,
  onRevokeDevice,
  onSandboxResetComplete,
  onLogout,
}: SettingsModalProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [sandboxInfo, setSandboxInfo] = useState<SandboxInfoResponse | null>(
    null
  );
  const [loadingSandbox, setLoadingSandbox] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetSuccessMsg, setResetSuccessMsg] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [savingBrowserPerm, setSavingBrowserPerm] = useState<string | null>(
    null
  );

  // Secure Store state
  const [credentials, setCredentials] = useState<SavedCredentialMeta[]>([]);
  const [vaultAvailable, setVaultAvailable] = useState<boolean>(true);
  const [loadingCredentials, setLoadingCredentials] = useState(false);
  const [credentialError, setCredentialError] = useState<string | null>(null);
  const [addCredentialOpen, setAddCredentialOpen] = useState(false);
  const [updatingCredId, setUpdatingCredId] = useState<string | null>(null);
  const [confirmDeleteCredId, setConfirmDeleteCredId] = useState<string | null>(
    null
  );

  useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
      setConfirmReset(false);
      setResetSuccessMsg(null);
      setConfirmDeleteCredId(null);
      setCredentialError(null);
    }
  }, [open, initialTab]);

  const fetchSandboxDiagnostics = useCallback(async () => {
    setLoadingSandbox(true);
    try {
      const info = await api.getSandboxInfo();
      setSandboxInfo(info);
    } catch {
      // keep previous or null
    } finally {
      setLoadingSandbox(false);
    }
  }, []);

  const fetchSavedCredentials = useCallback(async () => {
    setLoadingCredentials(true);
    setCredentialError(null);
    try {
      const res = await api.listSavedCredentials();
      setCredentials(res.credentials);
      setVaultAvailable(res.vaultAvailable);
    } catch (err) {
      setCredentialError(
        err instanceof Error
          ? err.message
          : "Unable to load Secure Store metadata."
      );
    } finally {
      setLoadingCredentials(false);
    }
  }, []);

  useEffect(() => {
    if (open && activeTab === "sandbox") {
      void fetchSandboxDiagnostics();
    }
    if (open && activeTab === "secure-store") {
      void fetchSavedCredentials();
    }
  }, [open, activeTab, fetchSandboxDiagnostics, fetchSavedCredentials]);

  if (!open) return null;

  const currentPolicy: ShellApprovalPolicy =
    settings?.permissions?.shellApprovalPolicy || "ask_risky";

  const browserPerms: BrowserPermissions = {
    ...DEFAULT_BROWSER_PERMISSIONS,
    ...(settings?.permissions?.browser ?? {}),
    uploadFiles: "deny",
  };

  const totalTokens =
    (settings?.usage?.promptTokens ?? 0) +
    (settings?.usage?.completionTokens ?? 0);
  const usagePercent = Math.min(
    100,
    Math.max(2, Math.round((totalTokens / 250000) * 100))
  );

  const handleResetVolatile = async () => {
    if (resetting) return;
    setResetting(true);
    setResetSuccessMsg(null);
    try {
      const res = await api.resetVolatileSandbox();
      setConfirmReset(false);
      setResetSuccessMsg(
        `Volatile /tmp/sessions wiped · Handoff Epoch #${res.handoffEpoch} · /home/hatch preserved intact`
      );
      await fetchSandboxDiagnostics();
      await onSandboxResetComplete();
    } finally {
      setResetting(false);
    }
  };

  const handleBrowserPermUpdate = async (
    key: "visitWebsites" | "downloadFiles" | "fillSavedCredentials",
    val: BrowserPermissionSetting
  ) => {
    if (savingBrowserPerm) return;
    setSavingBrowserPerm(key);
    try {
      await onBrowserPermissionsChange({
        ...browserPerms,
        [key]: val,
        uploadFiles: "deny",
      });
    } finally {
      setSavingBrowserPerm(null);
    }
  };

  const handleToggleCredentialPolicy = async (
    cred: SavedCredentialMeta,
    nextPolicy: "ask" | "auto"
  ) => {
    if (cred.agentPolicy === nextPolicy || updatingCredId) return;
    setUpdatingCredId(cred.id);
    setCredentialError(null);
    try {
      const updated = await api.updateSavedCredential(cred.id, {
        agentPolicy: nextPolicy,
      });
      setCredentials((prev) =>
        prev.map((c) => (c.id === cred.id ? updated : c))
      );
    } catch (err) {
      setCredentialError(
        err instanceof Error ? err.message : "Failed to update policy."
      );
    } finally {
      setUpdatingCredId(null);
    }
  };

  const handleDeleteCredential = async (credId: string) => {
    if (updatingCredId) return;
    setUpdatingCredId(credId);
    setCredentialError(null);
    try {
      await api.deleteSavedCredential(credId);
      setCredentials((prev) => prev.filter((c) => c.id !== credId));
      setConfirmDeleteCredId(null);
    } catch (err) {
      setCredentialError(
        err instanceof Error ? err.message : "Failed to delete credential."
      );
    } finally {
      setUpdatingCredId(null);
    }
  };

  const renderPermissionSegmentedControl = (
    key: "visitWebsites" | "downloadFiles" | "fillSavedCredentials",
    currentValue: BrowserPermissionSetting
  ) => {
    const options: Array<{ id: BrowserPermissionSetting; label: string }> = [
      { id: "allow", label: "Allow" },
      { id: "ask", label: "Ask" },
      { id: "deny", label: "Deny" },
    ];
    return (
      <div className="p-0.5 rounded-full bg-[#E6E7EA] dark:bg-[#1E1F22] inline-flex items-center gap-0.5 shrink-0">
        {options.map((opt) => {
          const active = currentValue === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              disabled={savingBrowserPerm === key}
              onClick={() => void handleBrowserPermUpdate(key, opt.id)}
              className={`px-3 py-1 rounded-full text-[12px] font-medium transition ${
                active
                  ? "bg-[var(--fill-primary)] text-[var(--text-primary)] shadow-sm"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    );
  };

  const renderAppearanceControls = () => (
    <div className="space-y-4">
      <div className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-4 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-[14px] font-medium text-[var(--text-primary)]">
              Mode
            </div>
            <div className="text-[12px] text-[var(--text-secondary)]">
              Choose Light, Dark, or follow your OS theme
            </div>
          </div>

          <div className="p-1 rounded-full bg-[#E6E7EA] dark:bg-[#1E1F22] inline-flex items-center gap-0.5">
            {(
              [
                { id: "light", icon: Sun, label: "Light" },
                { id: "dark", icon: Moon, label: "Dark" },
                { id: "system", icon: Monitor, label: "System" },
              ] as const
            ).map((opt) => {
              const Icon = opt.icon;
              const selected = themeMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  title={opt.label}
                  aria-label={opt.label}
                  onClick={() => onThemeChange(opt.id)}
                  className={`w-9 h-7 rounded-full flex items-center justify-center transition ${
                    selected
                      ? "bg-[var(--fill-primary)] text-[var(--text-primary)] shadow-sm"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Icon className="w-4 h-4" />
                </button>
              );
            })}
          </div>
        </div>

        <div className="h-px bg-[var(--fill-divider)]" />

        {/* 7 Circular Bubble Color Swatches */}
        <div>
          <div className="flex items-center justify-between mb-3">
            <div>
              <div className="text-[14px] font-medium text-[var(--text-primary)]">
                Chat color
              </div>
              <div className="text-[12px] text-[var(--text-secondary)]">
                {ACCENT_OPTIONS.find((a) => a.id === accentColor)?.label ||
                  "Warm Clay"}
              </div>
            </div>

            <div className="flex items-center gap-2.5 flex-wrap">
              {ACCENT_OPTIONS.map((swatch) => {
                const active = accentColor === swatch.id;
                return (
                  <button
                    key={swatch.id}
                    type="button"
                    title={swatch.label}
                    aria-label={swatch.label}
                    onClick={() => onAccentChange(swatch.id)}
                    className={`w-7 h-7 rounded-full flex items-center justify-center transition ${
                      active
                        ? "ring-2 ring-offset-2 ring-[var(--hatch-accent)] ring-offset-[#F5F6F7] dark:ring-offset-[#2B2C30] scale-105"
                        : "hover:scale-105 border border-black/10 dark:border-white/15"
                    }`}
                    style={{ backgroundColor: swatch.swatch }}
                  >
                    {active && (
                      <Check
                        className={`w-3.5 h-3.5 ${
                          swatch.id === "monochrome"
                            ? "text-white"
                            : "text-[#111112]"
                        }`}
                        strokeWidth={2.6}
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Live Bubble Preview */}
      <div className="rounded-[16px] border border-[var(--fill-divider)] bg-[var(--bg-primary)] p-4 space-y-2.5">
        <div className="text-[11.5px] uppercase tracking-wider text-[var(--text-tertiary)] font-medium">
          Preview
        </div>
        <div className="max-w-[78%] rounded-[20px] px-4 py-2.5 bg-[var(--hatch-agent-bubble-bg)] text-[14px] text-[var(--text-primary)]">
          Ready on my dedicated Linux sandbox. How can I help?
        </div>
        <div className="flex justify-end">
          <div
            className="max-w-[75%] rounded-[22px] px-4 py-2 text-[14px]"
            style={{
              backgroundColor: "var(--chat-user-bubble-bg)",
              color: "var(--chat-user-bubble-text)",
            }}
          >
            Check workspace files and summarize MEMORY.md
          </div>
        </div>
      </div>
    </div>
  );

  const activeSectionTitle =
    NAV_ITEMS.find((n) => n.id === activeTab)?.label || "General";

  return (
    <>
      <div
        className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-4"
        onClick={onClose}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="w-[min(850px,96vw)] h-[min(610px,90dvh)] rounded-[24px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-[0_24px_64px_rgba(0,0,0,0.18)] flex flex-col md:flex-row overflow-hidden"
        >
          {/* Left Navigation Column */}
          <nav className="w-full md:w-[228px] shrink-0 border-b md:border-b-0 md:border-r border-[var(--fill-divider)] p-3 md:p-4 flex md:flex-col justify-between gap-2 overflow-x-auto">
            <div className="flex md:flex-col gap-1 min-w-max md:min-w-0">
              <div className="hidden md:block text-[17px] font-semibold text-[var(--text-primary)] px-3 pt-1 pb-3">
                Settings
              </div>

              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const selected = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setActiveTab(item.id)}
                    className={`h-10 px-3.5 rounded-full flex items-center gap-2.5 text-[14px] transition shrink-0 ${
                      selected
                        ? "border-[1.5px] border-[var(--hatch-accent)] bg-[var(--hatch-accent)]/[0.04] font-medium text-[var(--text-primary)]"
                        : "border-[1.5px] border-transparent text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)]"
                    }`}
                  >
                    <Icon className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => void onLogout()}
              className="h-10 px-3.5 rounded-full flex items-center gap-2.5 text-[14px] text-[var(--text-primary)] hover:bg-red-500/10 hover:text-[var(--text-destructive)] transition shrink-0"
            >
              <LogOut className="w-4 h-4 shrink-0" />
              <span>Log out</span>
            </button>
          </nav>

          {/* Right Content Pane */}
          <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
            {/* Header Row */}
            <div className="px-6 pt-5 pb-3 flex items-center justify-between shrink-0">
              <h2 className="text-[17px] font-semibold text-[var(--text-primary)]">
                {activeSectionTitle}
              </h2>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close settings"
                className="w-8 h-8 rounded-full bg-[#F2F3F5] dark:bg-[#303135] flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Scrollable Tab Content */}
            <div className="flex-1 overflow-y-auto px-6 pb-6 space-y-5">
              {/* 1. GENERAL */}
              {activeTab === "general" && (
                <>
                  <div className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-4 flex items-center justify-between gap-3">
                    <div>
                      <div className="text-[14.5px] font-medium text-[var(--text-primary)]">
                        Personal Muse Instance
                      </div>
                      <div className="text-[12.5px] text-[var(--text-secondary)] mt-0.5">
                        Single-user password protected · Dedicated execution
                        sandbox &amp; browser sidecar
                      </div>
                    </div>
                    <span className="px-2.5 py-1 rounded-full bg-emerald-500/15 text-[var(--text-success)] text-[11.5px] font-medium shrink-0">
                      Protected
                    </span>
                  </div>

                  {/* Model Inference Proxy */}
                  <div>
                    <div className="text-[13px] font-medium text-[var(--text-secondary)] mb-2">
                      Model &amp; Inference Proxy
                    </div>
                    <div className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-4 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <div className="text-[14px] font-semibold font-mono text-[var(--text-primary)]">
                            {settings?.model?.modelId || "deepseek-flash"}
                          </div>
                          <div className="text-[12px] text-[var(--text-secondary)]">
                            {settings?.model?.provider || "DeepSeek"} ·{" "}
                            {settings?.model?.endpoint ||
                              "https://api.deepseek.com/v1"}
                          </div>
                        </div>

                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-500/15 text-[var(--text-success)] text-[11.5px] font-medium shrink-0">
                          <ShieldCheck className="w-3.5 h-3.5" />
                          <span>Key Isolated</span>
                        </span>
                      </div>
                      <div className="text-[12px] text-[var(--text-tertiary)]">
                        API credentials reside exclusively in the Control Plane
                        and never enter the sandbox or browser containers.
                      </div>
                    </div>
                  </div>

                  {/* Usage Card */}
                  <div>
                    <div className="text-[13px] font-medium text-[var(--text-secondary)] mb-2">
                      Usage
                    </div>
                    <div className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-4 space-y-3.5">
                      <div>
                        <div className="flex items-center justify-between text-[13.5px]">
                          <span className="font-medium text-[var(--text-primary)]">
                            Token usage
                          </span>
                          <span className="text-[var(--text-secondary)] font-mono text-[12.5px]">
                            {totalTokens.toLocaleString()} tokens
                          </span>
                        </div>
                        <div className="mt-2 h-1.5 w-full rounded-full bg-black/10 dark:bg-white/10 overflow-hidden">
                          <div
                            className="h-full rounded-full bg-[var(--hatch-accent)]"
                            style={{ width: `${usagePercent}%` }}
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-1">
                        <div className="rounded-[12px] bg-[var(--fill-primary)] p-2.5">
                          <div className="text-[11px] text-[var(--text-tertiary)]">
                            Messages
                          </div>
                          <div className="text-[15px] font-semibold font-mono mt-0.5">
                            {settings?.usage?.totalMessages ?? 0}
                          </div>
                        </div>
                        <div className="rounded-[12px] bg-[var(--fill-primary)] p-2.5">
                          <div className="text-[11px] text-[var(--text-tertiary)]">
                            Tool calls
                          </div>
                          <div className="text-[15px] font-semibold font-mono mt-0.5">
                            {settings?.usage?.totalToolCalls ?? 0}
                          </div>
                        </div>
                        <div className="rounded-[12px] bg-[var(--fill-primary)] p-2.5">
                          <div className="text-[11px] text-[var(--text-tertiary)]">
                            Prompt tok
                          </div>
                          <div className="text-[15px] font-semibold font-mono mt-0.5">
                            {(
                              settings?.usage?.promptTokens ?? 0
                            ).toLocaleString()}
                          </div>
                        </div>
                        <div className="rounded-[12px] bg-[var(--fill-primary)] p-2.5">
                          <div className="text-[11px] text-[var(--text-tertiary)]">
                            Completion
                          </div>
                          <div className="text-[15px] font-semibold font-mono mt-0.5">
                            {(
                              settings?.usage?.completionTokens ?? 0
                            ).toLocaleString()}
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Quick Appearance block */}
                  <div>
                    <div className="text-[13px] font-medium text-[var(--text-secondary)] mb-2">
                      Appearance
                    </div>
                    {renderAppearanceControls()}
                  </div>
                </>
              )}

              {/* 2. APPEARANCE */}
              {activeTab === "appearance" && renderAppearanceControls()}

              {/* 3. PERMISSIONS (Browser Permissions + Shell Policy) */}
              {activeTab === "permissions" && (
                <div className="space-y-5">
                  {/* Phase 2 Browser Permissions (4 controls) */}
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-[13px] font-medium text-[var(--text-secondary)]">
                        Browser Permissions
                      </span>
                      <span className="text-[11.5px] text-[var(--text-tertiary)]">
                        Agent cannot modify these controls
                      </span>
                    </div>

                    <div className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] divide-y divide-[var(--fill-divider)]">
                      {/* 1. Visit websites */}
                      <div className="p-4 flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-[14px] font-semibold text-[var(--text-primary)] flex items-center gap-2">
                            <Globe className="w-4 h-4 text-[var(--text-secondary)]" />
                            <span>Visit websites</span>
                          </div>
                          <div className="text-[12px] text-[var(--text-secondary)] mt-0.5">
                            Applies to browser visits and DeepSeek web searches and page reads.
                            DeepSeek bills web lookups separately.
                          </div>
                        </div>
                        {renderPermissionSegmentedControl(
                          "visitWebsites",
                          browserPerms.visitWebsites
                        )}
                      </div>

                      {/* 2. Download files */}
                      <div className="p-4 flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-[14px] font-semibold text-[var(--text-primary)] flex items-center gap-2">
                            <Download className="w-4 h-4 text-[var(--text-secondary)]" />
                            <span>Download files</span>
                          </div>
                          <div className="text-[12px] text-[var(--text-secondary)] mt-0.5">
                            Save browser-triggered downloads into isolated
                            storage and expose them in Library / Live View.
                          </div>
                        </div>
                        {renderPermissionSegmentedControl(
                          "downloadFiles",
                          browserPerms.downloadFiles
                        )}
                      </div>

                      {/* 3. Upload files — fixed read-only Deny (Phase 2) */}
                      <div className="p-4 flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-[14px] font-semibold text-[var(--text-primary)] flex items-center gap-2">
                            <Lock className="w-4 h-4 text-[var(--text-secondary)]" />
                            <span>Upload files</span>
                          </div>
                          <div className="text-[12px] text-[var(--text-secondary)] mt-0.5">
                            Browser file-chooser dialogs are structurally
                            blocked to prevent workspace data exfiltration.
                          </div>
                        </div>
                        <span className="px-3 py-1 rounded-full bg-black/[0.06] dark:bg-white/[0.08] border border-[var(--fill-divider)] text-[12px] font-mono font-medium text-[var(--text-secondary)] shrink-0">
                          Deny (Phase 2)
                        </span>
                      </div>

                      {/* 4. Fill saved credentials */}
                      <div className="p-4 flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-[14px] font-semibold text-[var(--text-primary)] flex items-center gap-2">
                            <KeyRound className="w-4 h-4 text-[var(--text-secondary)]" />
                            <span>Fill saved credentials</span>
                          </div>
                          <div className="text-[12px] text-[var(--text-secondary)] mt-0.5">
                            Global override for injecting origin-bound logins
                            stored in Secure Store.
                          </div>
                        </div>
                        {renderPermissionSegmentedControl(
                          "fillSavedCredentials",
                          browserPerms.fillSavedCredentials
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Phase 1 Sentinel Shell Approval Policy */}
                  <div>
                    <div className="text-[13px] font-medium text-[var(--text-secondary)] mb-2">
                      Sentinel Shell Approval Policy
                    </div>
                    <div className="space-y-2.5">
                      {POLICY_OPTIONS.map((opt) => {
                        const selected = currentPolicy === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            disabled={savingPolicy}
                            onClick={async () => {
                              setSavingPolicy(true);
                              try {
                                await onPolicyChange(opt.id);
                              } finally {
                                setSavingPolicy(false);
                              }
                            }}
                            className={`w-full p-4 rounded-[16px] text-left border transition flex items-start justify-between gap-3 ${
                              selected
                                ? "border-[var(--hatch-accent)] bg-[var(--hatch-accent)]/[0.05]"
                                : "border-transparent bg-[#F5F6F7] dark:bg-[#2B2C30] hover:opacity-95"
                            }`}
                          >
                            <div>
                              <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                                {opt.title}
                              </div>
                              <div className="text-[12.5px] text-[var(--text-secondary)] mt-1 leading-snug">
                                {opt.desc}
                              </div>
                            </div>
                            <div
                              className={`w-5 h-5 rounded-full border flex items-center justify-center shrink-0 mt-0.5 ${
                                selected
                                  ? "border-[var(--hatch-accent)] bg-[var(--hatch-accent)] text-white"
                                  : "border-[var(--text-tertiary)]"
                              }`}
                            >
                              {selected && <Check className="w-3 h-3" />}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-4 space-y-2">
                    <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                      Capability &amp; Security Boundaries
                    </div>
                    <ul className="text-[12.5px] text-[var(--text-secondary)] space-y-1.5 list-disc pl-4">
                      <li>
                        <strong>UDS 0660 Capability Wall:</strong> Sandbox and
                        Chromium sidecar run over Unix Domain Sockets with zero
                        TCP/UDP listeners.
                      </li>
                      <li>
                        <strong>Zero-Secret Execution Plane:</strong> Model API
                        keys, vault secrets, and passwords never enter sandbox
                        env, logs, or LLM prompts.
                      </li>
                      <li>
                        <strong>hatch-git-guard:</strong> Blocks{" "}
                        <code className="font-mono">core.fsmonitor</code>,{" "}
                        <code className="font-mono">core.sshCommand</code>, and{" "}
                        <code className="font-mono">core.hooksPath</code> supply
                        chain injection.
                      </li>
                    </ul>
                  </div>
                </div>
              )}

              {/* 4. SECURE STORE MANAGEMENT */}
              {activeTab === "secure-store" && (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-[12.5px] text-[var(--text-secondary)] max-w-md">
                      Origin-bound credentials encrypted with AES-256-GCM + HKDF
                      in the Control Plane. Plaintext passwords are never
                      returned or exposed to the model.
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void fetchSavedCredentials()}
                        className="h-8 px-3 rounded-full border border-[var(--fill-divider)] text-[12px] inline-flex items-center gap-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <RefreshCw
                          className={`w-3.5 h-3.5 ${
                            loadingCredentials ? "animate-spin" : ""
                          }`}
                        />
                        <span>Refresh</span>
                      </button>

                      <button
                        type="button"
                        disabled={!vaultAvailable}
                        onClick={() => setAddCredentialOpen(true)}
                        className="h-8 px-3.5 rounded-full bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] text-[12.5px] font-medium inline-flex items-center gap-1.5 hover:opacity-90 disabled:opacity-40 transition"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Add login</span>
                      </button>
                    </div>
                  </div>

                  {!vaultAvailable && (
                    <div className="rounded-[16px] border border-amber-500/35 bg-amber-500/[0.06] p-4 flex items-start gap-3">
                      <ShieldAlert className="w-5 h-5 text-[var(--text-warning)] shrink-0 mt-0.5" />
                      <div className="text-[12.5px] leading-relaxed">
                        <div className="font-semibold text-[var(--text-primary)]">
                          Secure Store Vault Key Not Configured
                        </div>
                        <div className="text-[var(--text-secondary)] mt-0.5">
                          <code className="font-mono">MUSE_VAULT_KEY</code> is
                          not set on the Control Plane. Persistent credential
                          storage is disabled (fail-closed); one-time credential
                          injection during active browser tasks remains
                          available.
                        </div>
                      </div>
                    </div>
                  )}

                  {credentialError && (
                    <div className="rounded-[14px] bg-red-500/10 border border-red-500/25 px-3.5 py-2.5 text-[12.5px] text-[var(--text-destructive)]">
                      {credentialError}
                    </div>
                  )}

                  {loadingCredentials && credentials.length === 0 ? (
                    <div className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-6 text-center text-[13px] text-[var(--text-tertiary)]">
                      Loading saved credentials...
                    </div>
                  ) : credentials.length === 0 ? (
                    <div className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-6 text-center space-y-1.5">
                      <KeyRound className="w-7 h-7 mx-auto text-[var(--text-tertiary)] opacity-60" />
                      <div className="text-[14px] font-medium text-[var(--text-primary)]">
                        No saved logins in Secure Store
                      </div>
                      <div className="text-[12.5px] text-[var(--text-secondary)] max-w-sm mx-auto">
                        Save a login from an inline Secure Store card during a
                        browser task or click <strong>Add login</strong> above.
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {credentials.map((cred) => {
                        const confirmingDelete =
                          confirmDeleteCredId === cred.id;
                        return (
                          <div
                            key={cred.id}
                            className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-4 flex flex-wrap items-center justify-between gap-3"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <span className="text-[14px] font-semibold text-[var(--text-primary)] truncate">
                                  {cred.label || cred.hostname}
                                </span>
                                <span className="px-2 py-0.5 rounded-full bg-[var(--fill-primary)] border border-[var(--fill-divider)] text-[11px] font-mono text-[var(--text-secondary)] shrink-0">
                                  {cred.usernameMasked}
                                </span>
                              </div>
                              <div className="text-[12px] font-mono text-[var(--text-secondary)] truncate mt-0.5">
                                {cred.origin}
                              </div>
                              <div className="text-[11px] text-[var(--text-tertiary)] mt-0.5">
                                Key v{cred.keyVersion} · Updated{" "}
                                {formatRelativeAgo(cred.updatedAt)}
                              </div>
                            </div>

                            <div className="flex items-center gap-2 shrink-0">
                              {/* Ask / Auto policy switch */}
                              <div className="p-0.5 rounded-full bg-[#E6E7EA] dark:bg-[#1E1F22] inline-flex items-center gap-0.5">
                                <button
                                  type="button"
                                  disabled={updatingCredId === cred.id}
                                  onClick={() =>
                                    void handleToggleCredentialPolicy(
                                      cred,
                                      "ask"
                                    )
                                  }
                                  className={`px-2.5 py-1 rounded-full text-[11.5px] font-medium transition ${
                                    cred.agentPolicy === "ask"
                                      ? "bg-[var(--fill-primary)] text-[var(--text-primary)] shadow-sm"
                                      : "text-[var(--text-secondary)]"
                                  }`}
                                >
                                  Ask
                                </button>
                                <button
                                  type="button"
                                  disabled={updatingCredId === cred.id}
                                  onClick={() =>
                                    void handleToggleCredentialPolicy(
                                      cred,
                                      "auto"
                                    )
                                  }
                                  className={`px-2.5 py-1 rounded-full text-[11.5px] font-medium transition ${
                                    cred.agentPolicy === "auto"
                                      ? "bg-[var(--fill-primary)] text-[var(--text-primary)] shadow-sm"
                                      : "text-[var(--text-secondary)]"
                                  }`}
                                >
                                  Auto
                                </button>
                              </div>

                              {confirmingDelete ? (
                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    disabled={updatingCredId === cred.id}
                                    onClick={() =>
                                      void handleDeleteCredential(cred.id)
                                    }
                                    className="h-7 px-2.5 rounded-full bg-red-600 text-white text-[11.5px] font-medium hover:bg-red-700 transition"
                                  >
                                    Confirm
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteCredId(null)}
                                    className="h-7 px-2 rounded-full text-[11.5px] text-[var(--text-secondary)] hover:bg-black/5 dark:hover:bg-white/10"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  title="Delete saved login"
                                  aria-label="Delete saved login"
                                  onClick={() =>
                                    setConfirmDeleteCredId(cred.id)
                                  }
                                  className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-destructive)] hover:bg-red-500/10 transition"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* 5. SANDBOX ARCHITECTURE INSPECTOR */}
              {activeTab === "sandbox" && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <div className="text-[12.5px] text-[var(--text-secondary)]">
                      Live telemetry from{" "}
                      <code className="font-mono">hatch-execd</code> over UDS
                    </div>
                    <button
                      type="button"
                      onClick={() => void fetchSandboxDiagnostics()}
                      className="h-7 px-3 rounded-full border border-[var(--fill-divider)] text-[12px] inline-flex items-center gap-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${
                          loadingSandbox ? "animate-spin" : ""
                        }`}
                      />
                      <span>Refresh</span>
                    </button>
                  </div>

                  {resetSuccessMsg && (
                    <div className="rounded-[14px] bg-emerald-500/12 border border-emerald-500/25 px-3.5 py-2.5 text-[12.5px] text-[var(--text-success)] font-medium">
                      {resetSuccessMsg}
                    </div>
                  )}

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                    <div className="rounded-[14px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-3">
                      <div className="text-[11px] text-[var(--text-tertiary)]">
                        Status
                      </div>
                      <div className="text-[14px] font-semibold mt-0.5 flex items-center gap-1.5">
                        <CheckCircle2
                          className={`w-4 h-4 ${
                            sandboxInfo?.ready
                              ? "text-[var(--text-success)]"
                              : "text-amber-500"
                          }`}
                        />
                        <span>
                          {sandboxInfo?.ready ? "Ready" : "Unavailable"}
                        </span>
                      </div>
                    </div>

                    <div className="rounded-[14px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-3">
                      <div className="text-[11px] text-[var(--text-tertiary)]">
                        Listening TCP/UDP
                      </div>
                      <div className="text-[14px] font-semibold font-mono mt-0.5 text-[var(--text-success)]">
                        {sandboxInfo?.listeningPortsCount ?? 0} ports
                      </div>
                    </div>

                    <div className="rounded-[14px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-3">
                      <div className="text-[11px] text-[var(--text-tertiary)]">
                        Handoff Epoch
                      </div>
                      <div className="text-[14px] font-semibold font-mono mt-0.5">
                        #{sandboxInfo?.handoffEpoch ?? 1}
                      </div>
                    </div>

                    <div className="rounded-[14px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-3">
                      <div className="text-[11px] text-[var(--text-tertiary)]">
                        Uptime / Home Disk
                      </div>
                      <div className="text-[13px] font-semibold font-mono mt-0.5">
                        {formatUptime(sandboxInfo?.uptimeSec)} ·{" "}
                        {formatBytes(sandboxInfo?.homeDiskUsedBytes)}
                      </div>
                    </div>
                  </div>

                  <div className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-4 space-y-2.5">
                    <div className="text-[13.5px] font-semibold flex items-center gap-1.5">
                      <HardDrive className="w-4 h-4 text-[var(--text-secondary)]" />
                      <span>Three-Tier Storage Separation</span>
                    </div>
                    <div className="space-y-1.5 text-[12.5px]">
                      <div className="flex items-center justify-between gap-2 py-1 border-b border-[var(--fill-divider)]">
                        <span className="text-[var(--text-secondary)]">
                          Tier 1 · Immutable Rootfs
                        </span>
                        <code className="font-mono text-[12px]">
                          {sandboxInfo?.storage?.immutableLayer ||
                            "/opt/hatch (read-only)"}
                        </code>
                      </div>
                      <div className="flex items-center justify-between gap-2 py-1 border-b border-[var(--fill-divider)]">
                        <span className="text-[var(--text-secondary)]">
                          Tier 2 · Persistent Home
                        </span>
                        <code className="font-mono text-[12px]">
                          {sandboxInfo?.storage?.persistentHome ||
                            "/home/hatch"}
                        </code>
                      </div>
                      <div className="flex items-center justify-between gap-2 py-1">
                        <span className="text-[var(--text-secondary)]">
                          Tier 3 · Volatile Scratch
                        </span>
                        <code className="font-mono text-[12px]">
                          {sandboxInfo?.storage?.volatileScratch ||
                            "/tmp/sessions (tmpfs)"}
                        </code>
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-4 space-y-2">
                      <div className="text-[13px] font-semibold">
                        Readiness Proof Artifacts
                      </div>
                      <div className="text-[11.5px] font-mono text-[var(--text-secondary)]">
                        Ready at:{" "}
                        {sandboxInfo?.readyTimestamp || "awaiting marker"}
                      </div>
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {(
                          sandboxInfo?.artifacts ?? [
                            "execution-ready.marker",
                            "handoff-epoch",
                            "hotset.manifest",
                          ]
                        ).map((art) => (
                          <span
                            key={art}
                            className="px-2 py-0.5 rounded-md bg-[var(--fill-primary)] border border-[var(--fill-divider)] font-mono text-[11px]"
                          >
                            {art}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-4 space-y-1.5">
                      <div className="text-[13px] font-semibold">
                        Isolation Invariants
                      </div>
                      <div className="text-[12px] text-[var(--text-secondary)] space-y-1 font-mono">
                        <div>
                          readOnlyRootfs:{" "}
                          {String(
                            sandboxInfo?.isolation?.readOnlyRootfs ?? true
                          )}
                        </div>
                        <div>
                          nonRootUid:{" "}
                          {sandboxInfo?.isolation?.nonRootUid ?? 1000}
                        </div>
                        <div>
                          credentialsInSandbox:{" "}
                          {String(
                            sandboxInfo?.isolation?.credentialsInSandbox ??
                              false
                          )}
                        </div>
                        <div>
                          gitGuardActive:{" "}
                          {String(
                            sandboxInfo?.isolation?.gitGuardActive ?? true
                          )}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-4 space-y-2">
                    <div className="text-[13px] font-semibold">
                      Recent CDC Change Signals (
                      <code className="font-mono text-[11.5px]">
                        .hatch-db-change-signals/
                      </code>
                      )
                    </div>
                    {!sandboxInfo?.cdcSignals ||
                    sandboxInfo.cdcSignals.length === 0 ? (
                      <div className="text-[12px] text-[var(--text-tertiary)] font-mono">
                        No recent CDC signal files recorded yet.
                      </div>
                    ) : (
                      <div className="max-h-24 overflow-y-auto space-y-1 font-mono text-[11.5px] text-[var(--text-secondary)]">
                        {sandboxInfo.cdcSignals.slice(0, 8).map((sig) => (
                          <div key={sig} className="truncate">
                            {sig}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="rounded-[16px] border border-amber-500/30 bg-amber-500/[0.05] p-4 flex flex-wrap items-center justify-between gap-3">
                    <div className="max-w-md">
                      <div className="text-[13.5px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                        <AlertTriangle className="w-4 h-4 text-[var(--text-warning)]" />
                        <span>Reset Volatile Sandbox</span>
                      </div>
                      <div className="text-[12px] text-[var(--text-secondary)] mt-0.5">
                        Wipes ephemeral{" "}
                        <code className="font-mono">/tmp/sessions/*</code> and
                        increments{" "}
                        <code className="font-mono">handoff-epoch</code> while
                        preserving{" "}
                        <code className="font-mono">/home/hatch</code> (MEMORY,
                        SOUL, workspace) and chat history.
                      </div>
                    </div>

                    {!confirmReset ? (
                      <button
                        type="button"
                        onClick={() => setConfirmReset(true)}
                        className="h-9 px-3.5 rounded-full border border-amber-500/40 text-[13px] font-medium text-[var(--text-warning)] hover:bg-amber-500/15 inline-flex items-center gap-1.5 transition"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Reset Volatile Sandbox</span>
                      </button>
                    ) : (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmReset(false)}
                          className="h-8 px-3 rounded-full text-[12.5px] text-[var(--text-secondary)] hover:bg-black/5 dark:hover:bg-white/10"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={resetting}
                          onClick={() => void handleResetVolatile()}
                          className="h-8 px-3.5 rounded-full bg-amber-600 text-white text-[12.5px] font-medium hover:bg-amber-700 disabled:opacity-50"
                        >
                          {resetting ? "Resetting..." : "Confirm reset"}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* 6. DEVICES */}
              {activeTab === "devices" && (
                <div className="space-y-3">
                  <div className="text-[12.5px] text-[var(--text-secondary)]">
                    Active authenticated browser sessions for this Muse
                    instance.
                  </div>

                  {(settings?.devices ?? []).length === 0 ? (
                    <div className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-4 text-[13px] text-[var(--text-secondary)]">
                      Current authenticated browser session active.
                    </div>
                  ) : (
                    (settings?.devices ?? []).map((dev) => (
                      <div
                        key={dev.id}
                        className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-4 flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-[14px] font-medium text-[var(--text-primary)]">
                              {dev.label || "Browser Session"}
                            </span>
                            {dev.current && (
                              <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-[var(--text-success)] text-[11px] font-medium">
                                Current
                              </span>
                            )}
                          </div>
                          <div className="text-[12px] text-[var(--text-secondary)] truncate mt-0.5">
                            {dev.userAgent}
                          </div>
                          <div className="text-[11.5px] text-[var(--text-tertiary)] mt-0.5">
                            Last active {formatRelativeAgo(dev.lastActiveAt)}
                          </div>
                        </div>

                        {!dev.current && (
                          <button
                            type="button"
                            disabled={revokingId === dev.id}
                            onClick={async () => {
                              setRevokingId(dev.id);
                              try {
                                await onRevokeDevice(dev.id);
                              } finally {
                                setRevokingId(null);
                              }
                            }}
                            className="h-8 px-3.5 rounded-full border border-[var(--fill-divider)] text-[12.5px] font-medium hover:bg-red-500/10 hover:text-[var(--text-destructive)] transition shrink-0"
                          >
                            {revokingId === dev.id ? "Revoking..." : "Revoke"}
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}

              {/* 7. DATA CONTROLS */}
              {activeTab === "data" && (
                <div className="space-y-4">
                  <div className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-4 flex flex-wrap items-center justify-between gap-3">
                    <div className="max-w-md">
                      <div className="text-[14.5px] font-medium text-[var(--text-primary)]">
                        Export chats &amp; persistent memory
                      </div>
                      <div className="text-[12.5px] text-[var(--text-secondary)] mt-0.5">
                        Download a complete JSON archive of Main chat, Side
                        chats, tool execution records, and{" "}
                        <code className="font-mono">
                          SOUL / MEMORY / USER / IDENTITY
                        </code>{" "}
                        Markdown files.
                      </div>
                    </div>

                    <button
                      type="button"
                      disabled={exporting}
                      onClick={async () => {
                        setExporting(true);
                        try {
                          await api.downloadExport();
                        } finally {
                          setExporting(false);
                        }
                      }}
                      className="h-9 px-4 rounded-full bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] text-[13px] font-medium inline-flex items-center gap-1.5 hover:opacity-90 disabled:opacity-50 transition"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>{exporting ? "Exporting..." : "Export JSON"}</span>
                    </button>
                  </div>

                  <div className="rounded-[16px] bg-[#F5F6F7] dark:bg-[#2B2C30] p-4 text-[12.5px] text-[var(--text-secondary)] leading-relaxed">
                    <strong>Transparent File Memory (Muse T5):</strong> Unlike
                    opaque vector stores, everything your agent remembers lives
                    in plain, human-editable Markdown files under{" "}
                    <code className="font-mono">/home/hatch/</code>. Open the{" "}
                    <strong>Identity</strong> tab in the right sidebar at any
                    time to inspect or edit{" "}
                    <code className="font-mono">SOUL.md</code> and{" "}
                    <code className="font-mono">MEMORY.md</code>.
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Manual Add Login Modal */}
      <SecureStoreModal
        open={addCredentialOpen}
        manualMode
        vaultAvailable={vaultAvailable}
        onClose={() => setAddCredentialOpen(false)}
        onCredentialCreated={(created) => {
          setCredentials((prev) => [
            created,
            ...prev.filter((c) => c.id !== created.id),
          ]);
        }}
      />
    </>
  );
}
