import { useEffect, useState, type FormEvent } from "react";
import {
  AlertCircle,
  Eye,
  EyeOff,
  Lock,
  ShieldCheck,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import { extractHostnameSafe } from "../lib/browserEvents";
import type {
  BrowserInteraction,
  SavedCredentialMeta,
} from "../types/contracts";

interface SecureStoreModalProps {
  open: boolean;
  /** When provided, submits directly to `POST /api/browser/tasks/:taskId/credentials` */
  interaction?: BrowserInteraction | null;
  /** When `interaction` is null/omitted and `manualMode` is true, creates a credential in Settings Secure Store */
  manualMode?: boolean;
  vaultAvailable: boolean;
  onClose: () => void;
  onInteractionResolved?: (updated: BrowserInteraction) => void;
  onCredentialCreated?: (created: SavedCredentialMeta) => void;
}

export function SecureStoreModal({
  open,
  interaction = null,
  manualMode = false,
  vaultAvailable,
  onClose,
  onInteractionResolved,
  onCredentialCreated,
}: SecureStoreModalProps) {
  const [originInput, setOriginInput] = useState("");
  const [labelInput, setLabelInput] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [saveToVault, setSaveToVault] = useState(false);
  const [agentPolicy, setAgentPolicy] = useState<"ask" | "auto">("ask");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const effectiveVaultAvailable =
    interaction?.vaultAvailable !== undefined
      ? Boolean(interaction.vaultAvailable)
      : vaultAvailable;

  const verifiedHostname = interaction
    ? extractHostnameSafe(interaction.hostname, interaction.origin)
    : "";

  // Reset sensitive form fields whenever modal opens or closes (zero memory residue)
  useEffect(() => {
    if (open) {
      setOriginInput(interaction?.origin || "");
      setLabelInput(verifiedHostname || "");
      setUsername("");
      setPassword("");
      setShowPassword(false);
      setSaveToVault(effectiveVaultAvailable);
      setAgentPolicy("ask");
      setSubmitting(false);
      setErrorMsg(null);
    } else {
      setUsername("");
      setPassword("");
      setShowPassword(false);
      setErrorMsg(null);
    }
  }, [open, interaction?.id, interaction?.origin, verifiedHostname, effectiveVaultAvailable]);

  if (!open) return null;
  if (!interaction && !manualMode) return null;

  const usernameFieldLabel =
    interaction?.usernameLabel?.trim() || "Username or email";
  const passwordFieldLabel =
    interaction?.passwordLabel?.trim() || "Password";

  const handleCloseClean = () => {
    setUsername("");
    setPassword("");
    setShowPassword(false);
    onClose();
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;

    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      setErrorMsg("Please enter both username and password.");
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);

    try {
      if (interaction) {
        const shouldSave = effectiveVaultAvailable && saveToVault;
        const res = await api.submitBrowserTaskCredentials(interaction.taskId, {
          interactionId: interaction.id,
          username: trimmedUser,
          password,
          save: shouldSave,
          label: shouldSave
            ? labelInput.trim() || verifiedHostname
            : undefined,
          agentPolicy: shouldSave ? agentPolicy : undefined,
        });
        setUsername("");
        setPassword("");
        onInteractionResolved?.(res.interaction);
        onClose();
        return;
      }

      // Manual Settings -> Secure Store creation
      let normalizedOrigin = originInput.trim();
      try {
        const parsed = new URL(
          normalizedOrigin.includes("://")
            ? normalizedOrigin
            : `https://${normalizedOrigin}`
        );
        normalizedOrigin = parsed.origin;
      } catch {
        setErrorMsg(
          "Enter a valid origin URL (for example, https://accounts.example.com)."
        );
        setSubmitting(false);
        return;
      }

      const derivedHost = extractHostnameSafe(null, normalizedOrigin);
      const created = await api.createSavedCredential({
        origin: normalizedOrigin,
        label: labelInput.trim() || derivedHost,
        username: trimmedUser,
        password,
        agentPolicy,
      });
      setUsername("");
      setPassword("");
      onCredentialCreated?.(created);
      onClose();
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : "Failed to submit credentials securely."
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={handleCloseClean}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-[min(440px,95vw)] rounded-[24px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-[0_24px_64px_rgba(0,0,0,0.22)] overflow-hidden"
      >
        {/* Header */}
        <div className="px-6 pt-5 pb-3.5 border-b border-[var(--fill-divider)] flex items-start justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-[12px] bg-[var(--bg-secondary)] border border-[var(--fill-divider)] flex items-center justify-center text-[var(--text-primary)] shrink-0">
              <ShieldCheck className="w-5 h-5 text-[var(--hatch-accent)]" />
            </div>
            <div className="min-w-0">
              <h2 className="text-[16px] font-semibold text-[var(--text-primary)] leading-tight">
                {interaction ? "Secure Store" : "Add saved login"}
              </h2>
              <p className="text-[12.5px] text-[var(--text-secondary)] truncate mt-0.5">
                {interaction
                  ? `Sign in to ${verifiedHostname}`
                  : "Encrypted with AES-256-GCM in Control Plane"}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleCloseClean}
            aria-label="Close Secure Store modal"
            className="w-8 h-8 rounded-full bg-[var(--bg-secondary)] flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Form */}
        <form
          onSubmit={(e) => void handleSubmit(e)}
          autoComplete="off"
          className="px-6 py-5 space-y-4"
        >
          {/* Security Guarantee Banner */}
          <div className="rounded-[14px] bg-[var(--bg-secondary)] px-3.5 py-2.5 flex items-start gap-2.5 text-[12px] text-[var(--text-secondary)] leading-relaxed">
            <Lock className="w-4 h-4 text-[var(--hatch-accent)] shrink-0 mt-0.5" />
            <div>
              {interaction ? (
                <>
                  Bound strictly to frame origin{" "}
                  <code className="font-mono text-[11.5px] text-[var(--text-primary)] break-all">
                    {interaction.origin || `https://${verifiedHostname}`}
                  </code>
                  . Passwords bypass chat history, model context, and logs.
                </>
              ) : (
                <>
                  Credentials are stored solely in the Control Plane vault and
                  never exposed to the LLM or sandbox files.
                </>
              )}
            </div>
          </div>

          {manualMode && !interaction && (
            <div className="space-y-3">
              <div>
                <label className="block text-[12.5px] font-medium text-[var(--text-secondary)] mb-1">
                  Website Origin
                </label>
                <input
                  type="text"
                  required
                  value={originInput}
                  onChange={(e) => setOriginInput(e.target.value)}
                  placeholder="https://accounts.example.com"
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full h-10 px-3 rounded-[12px] bg-[var(--bg-secondary)] border border-[var(--fill-divider)] text-[13.5px] font-mono text-[var(--text-primary)] outline-none focus:border-[var(--hatch-accent)] transition"
                />
              </div>

              <div>
                <label className="block text-[12.5px] font-medium text-[var(--text-secondary)] mb-1">
                  Display Label
                </label>
                <input
                  type="text"
                  value={labelInput}
                  onChange={(e) => setLabelInput(e.target.value)}
                  placeholder="Example Account"
                  autoComplete="off"
                  className="w-full h-10 px-3 rounded-[12px] bg-[var(--bg-secondary)] border border-[var(--fill-divider)] text-[13.5px] text-[var(--text-primary)] outline-none focus:border-[var(--hatch-accent)] transition"
                />
              </div>
            </div>
          )}

          <div>
            <label className="block text-[12.5px] font-medium text-[var(--text-secondary)] mb-1">
              {usernameFieldLabel}
            </label>
            <input
              type="text"
              required
              autoFocus
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              placeholder="Enter username or email"
              className="w-full h-10 px-3 rounded-[12px] bg-[var(--bg-secondary)] border border-[var(--fill-divider)] text-[14px] text-[var(--text-primary)] outline-none focus:border-[var(--hatch-accent)] transition"
            />
          </div>

          <div>
            <label className="block text-[12.5px] font-medium text-[var(--text-secondary)] mb-1">
              {passwordFieldLabel}
            </label>
            <div className="relative">
              <input
                type={showPassword ? "text" : "password"}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
                spellCheck={false}
                placeholder="Enter password"
                className="w-full h-10 pl-3 pr-10 rounded-[12px] bg-[var(--bg-secondary)] border border-[var(--fill-divider)] text-[14px] text-[var(--text-primary)] outline-none focus:border-[var(--hatch-accent)] transition"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                className="absolute right-2 top-1/2 -translate-y-1/2 w-7 h-7 rounded-full flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)] transition"
              >
                {showPassword ? (
                  <EyeOff className="w-4 h-4" />
                ) : (
                  <Eye className="w-4 h-4" />
                )}
              </button>
            </div>
          </div>

          {/* Save to Secure Store option — shown ONLY when vaultAvailable === true */}
          {interaction ? (
            effectiveVaultAvailable ? (
              <div className="rounded-[14px] border border-[var(--fill-divider)] p-3 space-y-2.5">
                <label className="flex items-center gap-2.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={saveToVault}
                    onChange={(e) => setSaveToVault(e.target.checked)}
                    className="w-4 h-4 rounded accent-[var(--hatch-accent)]"
                  />
                  <span className="text-[13px] font-medium text-[var(--text-primary)]">
                    Save encrypted login to Secure Store
                  </span>
                </label>

                {saveToVault && (
                  <div className="pt-1 pl-6 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12px] text-[var(--text-secondary)]">
                        Future agent use
                      </span>
                      <div className="inline-flex rounded-full p-0.5 bg-[var(--bg-secondary)] border border-[var(--fill-divider)]">
                        <button
                          type="button"
                          onClick={() => setAgentPolicy("ask")}
                          className={`px-2.5 py-0.5 rounded-full text-[11.5px] font-medium transition ${
                            agentPolicy === "ask"
                              ? "bg-[var(--fill-primary)] text-[var(--text-primary)] shadow-sm"
                              : "text-[var(--text-secondary)]"
                          }`}
                        >
                          Ask each time
                        </button>
                        <button
                          type="button"
                          onClick={() => setAgentPolicy("auto")}
                          className={`px-2.5 py-0.5 rounded-full text-[11.5px] font-medium transition ${
                            agentPolicy === "auto"
                              ? "bg-[var(--fill-primary)] text-[var(--text-primary)] shadow-sm"
                              : "text-[var(--text-secondary)]"
                          }`}
                        >
                          Auto
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="text-[11.5px] text-[var(--text-tertiary)] px-0.5">
                One-time sign-in: Secure Store persistence is disabled on this
                server (<code className="font-mono">MUSE_VAULT_KEY</code> not
                configured).
              </div>
            )
          ) : (
            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-[12.5px] font-medium text-[var(--text-secondary)]">
                Agent fill policy
              </span>
              <div className="inline-flex rounded-full p-0.5 bg-[var(--bg-secondary)] border border-[var(--fill-divider)]">
                <button
                  type="button"
                  onClick={() => setAgentPolicy("ask")}
                  className={`px-3 py-1 rounded-full text-[12px] font-medium transition ${
                    agentPolicy === "ask"
                      ? "bg-[var(--fill-primary)] text-[var(--text-primary)] shadow-sm"
                      : "text-[var(--text-secondary)]"
                  }`}
                >
                  Ask
                </button>
                <button
                  type="button"
                  onClick={() => setAgentPolicy("auto")}
                  className={`px-3 py-1 rounded-full text-[12px] font-medium transition ${
                    agentPolicy === "auto"
                      ? "bg-[var(--fill-primary)] text-[var(--text-primary)] shadow-sm"
                      : "text-[var(--text-secondary)]"
                  }`}
                >
                  Auto
                </button>
              </div>
            </div>
          )}

          {errorMsg && (
            <div className="rounded-[12px] bg-red-500/10 border border-red-500/25 px-3 py-2 flex items-start gap-2 text-[12.5px] text-[var(--text-destructive)]">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Actions */}
          <div className="pt-1 flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={handleCloseClean}
              className="h-9 px-4 rounded-full border border-[var(--fill-divider)] text-[13px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] transition"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={
                submitting ||
                !username.trim() ||
                !password ||
                (manualMode && !interaction && !effectiveVaultAvailable)
              }
              className="h-9 px-5 rounded-full bg-[var(--hatch-accent)] hover:bg-[var(--hatch-accent-hover)] text-white text-[13px] font-semibold disabled:opacity-50 transition"
            >
              {submitting
                ? "Submitting..."
                : interaction
                  ? "Sign in & resume"
                  : "Save login"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
