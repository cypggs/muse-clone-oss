import { useState } from "react";
import {
  AlertCircle,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  FolderOpen,
  Globe,
  Loader2,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Terminal,
  Wrench,
} from "lucide-react";
import type { ApprovalRecord, ToolCallRecord } from "../types/contracts";
import { summarizeToolArgs } from "../lib/format";

interface ToolCallCardProps {
  toolCall: ToolCallRecord;
  approval?: ApprovalRecord;
  onDecideApproval: (
    approvalId: string,
    decision: "allow_once" | "deny"
  ) => Promise<void>;
}

function getToolIcon(name: string) {
  if (name === "web_search") return Search;
  if (name === "web_fetch") return Globe;
  const lower = name.toLowerCase();
  if (lower.includes("shell") || lower.includes("exec")) return Terminal;
  if (lower.includes("memory")) return Brain;
  if (lower.includes("list") || lower.includes("dir")) return FolderOpen;
  if (lower.includes("schedule") || lower.includes("task")) return Clock;
  if (lower.includes("file") || lower.includes("read") || lower.includes("write"))
    return FileText;
  return Wrench;
}

type Source = { url: string; title: string; host: string; date?: string };

export function webSources(output?: string): Source[] {
  if (!output) return [];
  try {
    const items = JSON.parse(output)?.sources;
    if (!Array.isArray(items)) return [];
    const sources: Source[] = [];
    for (const item of items) {
      if (typeof item?.url !== "string" || typeof item.title !== "string") continue;
      try {
        const url = new URL(item.url);
        if (!/^https?:$/.test(url.protocol) || url.username || url.password) continue;
        sources.push({ url: url.href, host: url.hostname, title: item.title,
          date: typeof item.date === "string" ? item.date : undefined });
      } catch { /* Ignore malformed links from older records. */ }
    }
    return sources;
  } catch { return []; }
}

export function WebSources({ sources }: { sources: Source[] }) {
  return (
    <ul className="space-y-2.5">
      {sources.map(source => (
        <li key={source.url}>
          <a href={source.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"
            className="block break-words text-[var(--text-primary)] hover:underline">
            {source.title}
            <span className="block text-[11.5px] text-[var(--text-secondary)]">
              {source.host}{source.date && " · " + source.date}
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

export function ToolCallCard({
  toolCall,
  approval,
  onDecideApproval,
}: ToolCallCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [deciding, setDeciding] = useState<"allow_once" | "deny" | null>(null);

  const webLabel = toolCall.name === "web_search" ? "Web search" : toolCall.name === "web_fetch" ? "Read page" : "";
  const sources = webLabel ? webSources(toolCall.output) : [];
  const Icon = getToolIcon(toolCall.name);
  const argSummary = summarizeToolArgs(toolCall.name, toolCall.arguments);

  const approvalId = approval?.id ?? toolCall.approvalId;
  const needsApproval =
    toolCall.status === "awaiting_approval" ||
    (approval && approval.status === "pending");

  const handleDecision = async (decision: "allow_once" | "deny") => {
    if (!approvalId || deciding) return;
    setDeciding(decision);
    try {
      await onDecideApproval(approvalId, decision);
    } finally {
      setDeciding(null);
    }
  };

  return (
    <div className="space-y-2">
      {/* Compact Collapsible Tool Call Card */}
      <div className="rounded-[14px] border border-[var(--fill-divider)] bg-[var(--fill-primary)] shadow-[0_1px_3px_rgba(0,0,0,0.03)] overflow-hidden">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left hover:bg-[var(--fill-secondary-elevated)] transition"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-7 h-7 rounded-[9px] bg-[var(--bg-secondary)] flex items-center justify-center text-[var(--text-secondary)] shrink-0">
              <Icon className="w-3.5 h-3.5" />
            </div>
            <div className="min-w-0 flex items-center gap-2">
              <span className="text-[13px] font-semibold text-[var(--text-primary)] shrink-0">
                {webLabel || toolCall.name}
              </span>
              {argSummary && (
                <span className="text-[12.5px] font-mono text-[var(--text-secondary)] truncate">
                  {argSummary}
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {toolCall.status === "running" && (
              <span className="inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--hatch-accent)]">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Running</span>
              </span>
            )}

            {toolCall.status === "awaiting_approval" && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/12 text-[var(--text-warning)] text-[11.5px] font-medium">
                <ShieldAlert className="w-3.5 h-3.5" />
                <span>Approval required</span>
              </span>
            )}

            {toolCall.status === "completed" && (
              <span className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)] font-mono">
                <CheckCircle2 className="w-3.5 h-3.5 text-[var(--text-success)]" />
                {sources.length > 0 && <span>{sources.length} {sources.length === 1 ? "source" : "sources"}</span>}
                {!webLabel && toolCall.exitCode !== undefined &&
                  toolCall.exitCode !== null && (
                    <span>exit {toolCall.exitCode}</span>
                  )}
                {toolCall.durationMs !== undefined && (
                  <span className="text-[var(--text-tertiary)]">
                    · {toolCall.durationMs}ms
                  </span>
                )}
              </span>
            )}

            {toolCall.status === "denied" && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-500/12 text-[var(--text-destructive)] text-[11.5px] font-medium">
                <ShieldX className="w-3.5 h-3.5" />
                <span>Denied</span>
              </span>
            )}

            {toolCall.status === "error" && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-500/12 text-[var(--text-destructive)] text-[11.5px] font-medium">
                <AlertCircle className="w-3.5 h-3.5" />
                <span>
                  Error
                  {!webLabel && toolCall.exitCode != null ? ` (${toolCall.exitCode})` : ""}
                </span>
              </span>
            )}

            {expanded ? (
              <ChevronDown className="w-4 h-4 text-[var(--text-tertiary)]" />
            ) : (
              <ChevronRight className="w-4 h-4 text-[var(--text-tertiary)]" />
            )}
          </div>
        </button>

        {webLabel && (expanded || toolCall.status === "error") && (
          <div className="border-t border-[var(--fill-divider)] p-3.5 text-[12.5px] space-y-2">
            <div className="break-all text-[var(--text-secondary)]">DeepSeek · {argSummary}</div>
            {sources.length > 0 && <WebSources sources={sources} />}
            {toolCall.truncated && <div>Only part of this page was read.</div>}
            {toolCall.status === "error" && <div role="alert">{toolCall.output}</div>}
          </div>
        )}
        {expanded && !webLabel && (
          <div className="border-t border-[var(--fill-divider)] bg-[#141518] text-[#E6E8EC] p-3.5 text-[12.5px] font-mono space-y-2.5">
            <div>
              <div className="text-[11px] uppercase tracking-wider text-[#8C9099] mb-1">
                Arguments
              </div>
              <pre className="whitespace-pre-wrap break-all text-[#C9D1D9] m-0">
                {JSON.stringify(toolCall.arguments ?? {}, null, 2)}
              </pre>
            </div>

            {toolCall.output !== undefined && (
              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className="text-[11px] uppercase tracking-wider text-[#8C9099]">
                    Output
                  </span>
                  {toolCall.truncated && (
                    <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10.5px]">
                      Truncated at 64 KB
                    </span>
                  )}
                </div>
                <pre className="whitespace-pre-wrap break-words max-h-72 overflow-y-auto text-[#E6E8EC] m-0">
                  {toolCall.output || "(empty output)"}
                </pre>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Inline Sentinel Approval Card */}
      {needsApproval && approvalId && (
        <div className="rounded-[16px] border border-amber-500/35 bg-[var(--fill-primary)] shadow-[0_6px_20px_rgba(0,0,0,0.06)] p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-full bg-amber-500/15 text-[var(--text-warning)] flex items-center justify-center shrink-0">
                <ShieldCheck className="w-4 h-4" />
              </div>
              <div>
                <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                  {approval?.title || "Sentinel Approval Required"}
                </div>
                <div className="text-[12px] text-[var(--text-secondary)]">
                  {webLabel ? "Review what will be sent to DeepSeek" : "Explicit authorization required before sandbox execution"}
                </div>
              </div>
            </div>

            <span
              className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold uppercase tracking-wide shrink-0 ${
                approval?.riskLevel === "high"
                  ? "bg-red-500/15 text-[var(--text-destructive)]"
                  : "bg-amber-500/15 text-[var(--text-warning)]"
              }`}
            >
              {approval?.riskLevel === "high" ? "High Risk" : "Medium Risk"}
            </span>
          </div>

          <div className="mt-3 rounded-[10px] bg-[var(--fill-code-block)] border border-[var(--fill-divider)] px-3 py-2 font-mono text-[12.5px] text-[var(--text-primary)] whitespace-pre-wrap break-all">
            {approval?.description || argSummary || toolCall.name}
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11.5px] text-[var(--text-tertiary)]">
              Sentinel rule: free chat text never grants permission.
            </span>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={deciding !== null}
                onClick={() => void handleDecision("deny")}
                className="h-8 px-3.5 rounded-full border border-[var(--fill-divider)] text-[13px] font-medium text-[var(--text-primary)] hover:bg-red-500/10 hover:text-[var(--text-destructive)] hover:border-red-500/30 disabled:opacity-50 transition"
              >
                {deciding === "deny" ? "Denying..." : "Deny"}
              </button>
              <button
                type="button"
                disabled={deciding !== null}
                onClick={() => void handleDecision("allow_once")}
                className="h-8 px-4 rounded-full bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] text-[13px] font-medium hover:opacity-90 disabled:opacity-50 transition"
              >
                {deciding === "allow_once" ? "Allowing..." : "Allow once"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
