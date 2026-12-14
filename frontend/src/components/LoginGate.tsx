import { useState, type FormEvent } from "react";
import { Eye, EyeOff, Lock, ShieldCheck } from "lucide-react";
import { api, ApiHttpError } from "../lib/api";
import { MuseAvatar } from "./MuseAvatar";

interface LoginGateProps {
  agentName?: string;
  onAuthenticated: () => void;
}

export function LoginGate({
  agentName = "muse",
  onAuthenticated,
}: LoginGateProps) {
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isRateLimited, setIsRateLimited] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password.trim() || submitting) return;

    setSubmitting(true);
    setErrorMsg(null);
    setIsRateLimited(false);

    try {
      const res = await api.login(password);
      if (res.authenticated || res.ok) {
        setPassword("");
        onAuthenticated();
      } else {
        setErrorMsg("Authentication failed. Please check your password.");
      }
    } catch (err) {
      if (err instanceof ApiHttpError) {
        if (err.status === 429) {
          setIsRateLimited(true);
          setErrorMsg(
            err.message || "Too many login attempts. Please wait before retrying."
          );
        } else if (err.status === 401) {
          setErrorMsg(err.message || "Invalid password.");
        } else {
          setErrorMsg(err.message);
        }
      } else {
        setErrorMsg("Unable to reach Control Plane. Please try again.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="h-[100dvh] w-full bg-[var(--bg-primary)] text-[var(--text-primary)] flex flex-col items-center justify-center px-4">
      <div className="w-full max-w-[388px] rounded-[24px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-[0_12px_40px_rgba(0,0,0,0.06)] p-8">
        <div className="flex flex-col items-center text-center">
          <MuseAvatar size={84} />
          <h1 className="mt-4 text-[22px] font-semibold tracking-tight">
            {agentName}
          </h1>
          <p className="mt-1 text-[14px] text-[var(--text-secondary)]">
            Sign in to your personal AI agent &amp; computer
          </p>
        </div>

        <form onSubmit={handleSubmit} className="mt-7 space-y-4">
          <div>
            <label
              htmlFor="muse-password"
              className="block text-[12.5px] font-medium text-[var(--text-secondary)] mb-1.5"
            >
              Instance Password
            </label>
            <div className="relative">
              <span className="pointer-events-none absolute inset-y-0 left-3.5 flex items-center text-[var(--text-tertiary)]">
                <Lock className="w-4 h-4" />
              </span>
              <input
                id="muse-password"
                type={showPassword ? "text" : "password"}
                autoFocus
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter password"
                disabled={submitting}
                className="w-full h-11 pl-10 pr-10 rounded-[14px] bg-[var(--bg-secondary)] border border-[var(--fill-divider)] focus:border-[var(--hatch-accent)] focus:ring-2 focus:ring-[var(--hatch-accent)]/15 outline-none text-[14.5px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] transition"
              />
              <button
                type="button"
                tabIndex={-1}
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                className="absolute inset-y-0 right-2.5 px-1.5 flex items-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)] transition"
              >
                {showPassword ? (
                  <EyeOff className="w-4 h-4" />
                ) : (
                  <Eye className="w-4 h-4" />
                )}
              </button>
            </div>
          </div>

          {errorMsg && (
            <div
              role="alert"
              className={`rounded-[12px] px-3.5 py-2.5 text-[13px] leading-snug border ${
                isRateLimited
                  ? "bg-amber-500/10 border-amber-500/25 text-[var(--text-warning)]"
                  : "bg-red-500/10 border-red-500/25 text-[var(--text-destructive)]"
              }`}
            >
              {errorMsg}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting || !password.trim()}
            className="w-full h-11 rounded-full bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] font-medium text-[14.5px] hover:opacity-90 disabled:opacity-40 transition flex items-center justify-center"
          >
            {submitting ? "Signing in..." : "Continue"}
          </button>
        </form>

        <div className="mt-6 pt-4 border-t border-[var(--fill-divider)] flex items-center justify-center gap-1.5 text-[12px] text-[var(--text-tertiary)]">
          <ShieldCheck className="w-3.5 h-3.5 text-[var(--text-success)]" />
          <span>Control Plane Auth Gate · Zero Sandbox Secrets</span>
        </div>
      </div>
    </div>
  );
}
