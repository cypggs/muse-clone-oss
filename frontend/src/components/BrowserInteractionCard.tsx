import { useState, type FormEvent } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  HelpCircle,
  KeyRound,
  Lock,
  Send,
  Shield,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import { api } from "../lib/api";
import { extractHostnameSafe } from "../lib/browserEvents";
import type { BrowserInteraction } from "../types/contracts";

interface BrowserInteractionCardProps {
  interaction: BrowserInteraction;
  takeoverAllowed: boolean;
  onOpenSecureStore: (interaction: BrowserInteraction) => void;
  onTakeoverBrowser: (windowId: string, taskId: string) => Promise<void> | void;
  onInteractionUpdated: (updated: BrowserInteraction) => void;
  onCancelTask: (taskId: string) => Promise<void> | void;
}

/**
 * Crisp Shield + Padlock glyph matching reference screenshot `06-login-wall-secure-store-card.png`.
 */
function ShieldLockIcon() {
  return (
    <div className="relative w-5 h-5 flex items-center justify-center text-[var(--text-primary)]">
      <Shield className="w-5 h-5" strokeWidth={1.85} />
      <Lock className="w-2.5 h-2.5 absolute mt-[1px]" strokeWidth={2.2} />
    </div>
  );
}

export function BrowserInteractionCard({
  interaction,
  takeoverAllowed,
  onOpenSecureStore,
  onTakeoverBrowser,
  onInteractionUpdated,
  onCancelTask,
}: BrowserInteractionCardProps) {
  const [otpCode, setOtpCode] = useState("");
  const [questionReply, setQuestionReply] = useState("");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isPending = interaction.status === "pending";

  // Strictly derive hostname from backend frame origin/hostname (never arbitrary prompt text!)
  const verifiedHost = extractHostnameSafe(
    interaction.hostname,
    interaction.origin
  );

  const renderTerminalBadge = () => {
    if (interaction.status === "resolved") {
      return (
        <div className="mt-3 px-3 py-2 rounded-[12px] bg-[var(--fill-primary)]/75 border border-[var(--fill-divider)] flex items-center gap-2 text-[12.5px]">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/15 text-[var(--text-success)] text-[11px] font-semibold shrink-0">
            <CheckCircle2 className="w-3 h-3" />
            <span>Resolved</span>
          </span>
          {interaction.answerSummary && (
            <span className="text-[var(--text-secondary)] truncate">
              {interaction.answerSummary}
            </span>
          )}
        </div>
      );
    }

    if (interaction.status === "cancelled") {
      return (
        <div className="mt-3 px-3 py-2 rounded-[12px] bg-[var(--fill-primary)]/75 border border-[var(--fill-divider)] flex items-center gap-2 text-[12.5px]">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-black/[0.06] dark:bg-white/[0.09] text-[var(--text-secondary)] text-[11px] font-semibold shrink-0">
            <XCircle className="w-3 h-3" />
            <span>Cancelled</span>
          </span>
          {interaction.answerSummary && (
            <span className="text-[var(--text-secondary)] truncate">
              {interaction.answerSummary}
            </span>
          )}
        </div>
      );
    }

    if (interaction.status === "expired") {
      return (
        <div className="mt-3 px-3 py-2 rounded-[12px] bg-[var(--fill-primary)]/75 border border-[var(--fill-divider)] flex items-center gap-2 text-[12.5px]">
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 text-[var(--text-warning)] text-[11px] font-semibold shrink-0">
            <Clock className="w-3 h-3" />
            <span>Expired</span>
          </span>
          <span className="text-[var(--text-secondary)] truncate">
            {interaction.answerSummary || "Interaction window expired"}
          </span>
        </div>
      );
    }

    return null;
  };

  // 1. Secure Store Login Card (`kind === "login"`, aligned to screenshot 06)
  if (interaction.kind === "login") {
    const manual = interaction.options?.includes("takeover");
    const loginSubtitle =
      verifiedHost && verifiedHost !== "about:blank"
        ? `Sign in to ${verifiedHost}`
        : "Sign in required";

    const handleUseSaved = async () => {
      if (!interaction.savedCredentialId || busyAction) return;
      setBusyAction("saved");
      setErrorMsg(null);
      try {
        const res = await api.useSavedBrowserCredential(interaction.taskId, {
          interactionId: interaction.id,
          credentialId: interaction.savedCredentialId,
        });
        onInteractionUpdated(res.interaction);
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : "Failed to apply saved login."
        );
      } finally {
        setBusyAction(null);
      }
    };

    return (
      <div className="w-[292px] max-w-full rounded-[20px] p-3.5 bg-[var(--hatch-agent-bubble-bg)] text-[var(--text-primary)] select-none">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-[10px] bg-[var(--fill-primary)] border border-black/[0.04] dark:border-white/[0.06] flex items-center justify-center shrink-0">
            <ShieldLockIcon />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold leading-tight text-[var(--text-primary)]">
              {manual ? "Continue sign-in" : "Secure Store"}
            </div>
            <div
              title={loginSubtitle}
              className="text-[12.5px] leading-snug text-[var(--text-secondary)] truncate mt-0.5"
            >
              {loginSubtitle}
            </div>
          </div>
        </div>

        {isPending ? (
          <div className="mt-3 space-y-2">
            {manual ? (
              <p className="text-[13px] leading-relaxed text-[var(--text-secondary)]">{interaction.prompt}</p>
            ) : (
              <>
                {interaction.hasSavedCredential &&
                  interaction.savedCredentialId && (
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleUseSaved()}
                      className="w-full h-9 px-3 rounded-full bg-[var(--hatch-accent)] hover:bg-[var(--hatch-accent-hover)] text-white text-[13px] font-semibold flex items-center justify-center truncate disabled:opacity-50 transition"
                    >
                      {busyAction === "saved"
                        ? "Signing in..."
                        : interaction.savedCredentialLabel
                          ? `Use saved login (${interaction.savedCredentialLabel})`
                          : "Use saved login"}
                    </button>
                  )}

                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => onOpenSecureStore(interaction)}
                  className="w-full h-9 rounded-full bg-[var(--fill-primary)] hover:opacity-90 active:scale-[0.99] shadow-[0_1px_2px_rgba(0,0,0,0.04)] border border-black/[0.04] dark:border-white/[0.06] text-[13.5px] font-semibold text-[var(--text-primary)] flex items-center justify-center transition"
                >
                  Add
                </button>
              </>
            )}
            {takeoverAllowed && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={async () => {
                  setBusyAction("takeover");
                  try {
                    await onTakeoverBrowser(
                      interaction.windowId,
                      interaction.taskId
                    );
                  } finally {
                    setBusyAction(null);
                  }
                }}
                className="w-full py-1 text-center text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:underline transition"
              >
                Take over browser
              </button>
            )}

            {errorMsg && (
              <div className="rounded-[10px] bg-red-500/10 px-2.5 py-1.5 text-[11.5px] text-[var(--text-destructive)] flex items-start gap-1.5">
                <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{errorMsg}</span>
              </div>
            )}
          </div>
        ) : (
          renderTerminalBadge()
        )}
      </div>
    );
  }

  // 2. One-Time Verification Code Card (`kind === "otp"`)
  if (interaction.kind === "otp") {
    const handleOtpSubmit = async (e: FormEvent) => {
      e.preventDefault();
      const trimmed = otpCode.trim();
      if (!trimmed || busyAction) return;
      setBusyAction("submit");
      setErrorMsg(null);
      try {
        const res = await api.submitBrowserTaskOtp(interaction.taskId, {
          interactionId: interaction.id,
          code: trimmed,
        });
        setOtpCode("");
        onInteractionUpdated(res.interaction);
      } catch (err) {
        setErrorMsg(
          err instanceof Error
            ? err.message
            : "Failed to submit verification code."
        );
      } finally {
        setBusyAction(null);
      }
    };

    return (
      <div className="w-[340px] max-w-full rounded-[20px] p-4 bg-[var(--hatch-agent-bubble-bg)] text-[var(--text-primary)]">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-[10px] bg-[var(--fill-primary)] border border-black/[0.04] dark:border-white/[0.06] flex items-center justify-center text-[var(--hatch-accent)] shrink-0">
            <KeyRound className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold leading-tight">
              {interaction.title || "Verification code"}
            </div>
            <div className="text-[12.5px] text-[var(--text-secondary)] truncate mt-0.5">
              {verifiedHost !== "about:blank"
                ? verifiedHost
                : "One-time code required"}
            </div>
          </div>
        </div>

        {interaction.prompt && (
          <div className="mt-2.5 text-[13px] text-[var(--text-secondary)] leading-snug">
            {interaction.prompt}
          </div>
        )}

        {isPending ? (
          <form
            onSubmit={(e) => void handleOtpSubmit(e)}
            autoComplete="off"
            className="mt-3 space-y-2.5"
          >
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              spellCheck={false}
              value={otpCode}
              onChange={(e) => setOtpCode(e.target.value)}
              placeholder="Enter verification code"
              className="w-full h-9 px-3 rounded-[11px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] text-[13.5px] font-mono text-[var(--text-primary)] outline-none focus:border-[var(--hatch-accent)] transition"
            />

            <div className="flex items-center gap-2">
              <button
                type="submit"
                disabled={!otpCode.trim() || busyAction !== null}
                className="flex-1 h-9 rounded-full bg-[var(--hatch-accent)] hover:bg-[var(--hatch-accent-hover)] text-white text-[13px] font-semibold disabled:opacity-50 transition"
              >
                {busyAction === "submit" ? "Submitting..." : "Submit"}
              </button>
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={async () => {
                  setBusyAction("cancel");
                  setOtpCode("");
                  try {
                    await onCancelTask(interaction.taskId);
                  } finally {
                    setBusyAction(null);
                  }
                }}
                className="h-9 px-4 rounded-full bg-[var(--fill-primary)] border border-[var(--fill-divider)] text-[13px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-destructive)] transition"
              >
                Cancel
              </button>
            </div>

            {errorMsg && (
              <div className="rounded-[10px] bg-red-500/10 px-2.5 py-1.5 text-[11.5px] text-[var(--text-destructive)] flex items-start gap-1.5">
                <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{errorMsg}</span>
              </div>
            )}
          </form>
        ) : (
          renderTerminalBadge()
        )}
      </div>
    );
  }

  // 3. Human Verification / CAPTCHA Takeover Card (`kind === "captcha"`)
  if (interaction.kind === "captcha") {
    return (
      <div className="w-[348px] max-w-full rounded-[20px] p-4 bg-[var(--hatch-agent-bubble-bg)] text-[var(--text-primary)]">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-[10px] bg-amber-500/15 text-[#D97706] dark:text-amber-400 flex items-center justify-center shrink-0">
            <ShieldAlert className="w-5 h-5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[14px] font-semibold leading-tight">
              {interaction.title || "Human verification required"}
            </div>
            <div className="text-[12.5px] text-[var(--text-secondary)] truncate mt-0.5">
              {verifiedHost !== "about:blank"
                ? verifiedHost
                : "Manual completion needed"}
            </div>
          </div>
        </div>

        <div className="mt-2.5 text-[13px] text-[var(--text-secondary)] leading-relaxed">
          {interaction.prompt ||
            "This page presented a human verification challenge. Take control of the live browser to complete it directly, then click Done to resume."}
        </div>

        {isPending ? (
          <div className="mt-3.5 space-y-2">
            {takeoverAllowed ? (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={async () => {
                  setBusyAction("takeover");
                  setErrorMsg(null);
                  try {
                    await onTakeoverBrowser(
                      interaction.windowId,
                      interaction.taskId
                    );
                  } catch (err) {
                    setErrorMsg(
                      err instanceof Error
                        ? err.message
                        : "Unable to take control of browser."
                    );
                  } finally {
                    setBusyAction(null);
                  }
                }}
                className="w-full h-9 px-4 rounded-full bg-[var(--hatch-accent)] hover:bg-[var(--hatch-accent-hover)] text-white text-[13px] font-semibold disabled:opacity-50 transition"
              >
                {busyAction === "takeover"
                  ? "Opening live browser..."
                  : "Take control of the browser"}
              </button>
            ) : (
              <div className="rounded-[10px] bg-[var(--fill-primary)]/70 px-3 py-2 text-[12px] text-[var(--text-secondary)]">
                Interactive takeover is disabled for background scheduled tasks.
              </div>
            )}

            <button
              type="button"
              disabled={busyAction !== null}
              onClick={async () => {
                setBusyAction("stop");
                try {
                  await onCancelTask(interaction.taskId);
                } finally {
                  setBusyAction(null);
                }
              }}
              className="w-full h-8.5 py-1.5 rounded-full bg-[var(--fill-primary)] border border-[var(--fill-divider)] text-[12.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-destructive)] transition"
            >
              {busyAction === "stop" ? "Stopping..." : "Stop task"}
            </button>

            {errorMsg && (
              <div className="rounded-[10px] bg-red-500/10 px-2.5 py-1.5 text-[11.5px] text-[var(--text-destructive)] flex items-start gap-1.5">
                <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{errorMsg}</span>
              </div>
            )}
          </div>
        ) : (
          renderTerminalBadge()
        )}
      </div>
    );
  }

  // 4. Question Card (`kind === "question"`)
  const submitAnswer = async (answerText: string) => {
    const trimmed = answerText.trim();
    if (!trimmed || busyAction) return;
    setBusyAction("answer");
    setErrorMsg(null);
    try {
      const res = await api.submitBrowserTaskAnswer(interaction.taskId, {
        interactionId: interaction.id,
        answer: trimmed,
      });
      setQuestionReply("");
      onInteractionUpdated(res.interaction);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to send answer."
      );
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="w-[380px] max-w-full rounded-[20px] p-4 bg-[var(--hatch-agent-bubble-bg)] text-[var(--text-primary)]">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 rounded-[10px] bg-[var(--fill-primary)] border border-black/[0.04] dark:border-white/[0.06] flex items-center justify-center text-[var(--hatch-accent)] shrink-0">
          <HelpCircle className="w-5 h-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-semibold leading-tight">
            {interaction.title || "Question from browser"}
          </div>
          {verifiedHost && verifiedHost !== "about:blank" && (
            <div className="text-[12px] text-[var(--text-secondary)] truncate mt-0.5">
              {verifiedHost}
            </div>
          )}
        </div>
      </div>

      <div className="mt-2.5 text-[13.5px] text-[var(--text-primary)] leading-snug">
        {interaction.prompt}
      </div>

      {isPending ? (
        <div className="mt-3 space-y-2.5">
          {Array.isArray(interaction.options) &&
            interaction.options.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {interaction.options.map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void submitAnswer(opt)}
                    className="px-3 py-1.5 rounded-full bg-[var(--fill-primary)] hover:bg-[var(--hatch-accent)] hover:text-white border border-[var(--fill-divider)] text-[12.5px] font-medium text-[var(--text-primary)] disabled:opacity-50 transition"
                  >
                    {opt}
                  </button>
                ))}
              </div>
            )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitAnswer(questionReply);
            }}
            className="flex items-center gap-2"
          >
            <input
              type="text"
              value={questionReply}
              onChange={(e) => setQuestionReply(e.target.value)}
              placeholder="Type your answer..."
              className="flex-1 h-9 px-3 rounded-full bg-[var(--fill-primary)] border border-[var(--fill-divider)] text-[13px] text-[var(--text-primary)] outline-none focus:border-[var(--hatch-accent)] transition"
            />
            <button
              type="submit"
              disabled={!questionReply.trim() || busyAction !== null}
              className="h-9 px-3.5 rounded-full bg-[var(--hatch-accent)] hover:bg-[var(--hatch-accent-hover)] text-white text-[12.5px] font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 transition shrink-0"
            >
              <Send className="w-3.5 h-3.5" />
              <span>Send</span>
            </button>
          </form>

          {errorMsg && (
            <div className="rounded-[10px] bg-red-500/10 px-2.5 py-1.5 text-[11.5px] text-[var(--text-destructive)] flex items-start gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}
        </div>
      ) : (
        renderTerminalBadge()
      )}
    </div>
  );
}
