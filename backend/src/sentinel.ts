// Sentinel risk classification for shell commands + approval policy logic.
// Free chat text NEVER grants approval — only explicit structured decisions
// via POST /api/approvals/:id/decide (shared/CONTRACTS.md Part C).

export type ShellApprovalPolicy = "ask_risky" | "always_ask" | "auto_allow";

const RISKY_PATTERNS: Array<{ re: RegExp; label: string }> = [
  { re: /\brm\b[^|;]*?-{1,2}[a-zA-Z]*[rf][a-zA-Z]*(\s|$)/, label: "recursive force delete" },
  { re: /\brm\b[^|;]*--recursive/, label: "recursive delete" },
  { re: /\bsudo\b/, label: "privilege escalation" },
  { re: /\bcurl\b[^|;]*(\||>)\s*(sh|bash|zsh|python|perl|ruby)\b/, label: "piped remote script execution" },
  { re: /\bwget\b[^|;]*(\||>)\s*(sh|bash|zsh|python|perl|ruby)\b/, label: "piped remote script execution" },
  { re: /\bchmod\b[^|;]*\b777\b/, label: "overly permissive chmod" },
  { re: /\bchmod?\s+(-[a-zA-Z]+\s+)*[467]777/, label: "overly permissive chmod" },
  { re: /\bmkfs/, label: "filesystem format" },
  { re: /\bdd\b[^|;]*\bof=\/dev\//, label: "raw device write" },
  { re: />\s*\/dev\/(sd|nvme|hd|mmcblk|loop)/, label: "raw device redirect" },
  { re: /\b(kill\s+-9|killall|pkill)\b/, label: "force kill processes" },
  { re: /\b(shutdown|reboot|halt|poweroff)\b/, label: "system power control" },
  { re: /:\(\)\s*\{[^}]*\|\s*:\s*&\s*\}\s*;\s*:/, label: "fork bomb" },
  { re: /\b(userdel|usermod|groupdel|passwd)\b/, label: "account modification" },
  { re: /\bmknod\b|\binsmod\b|\bmodprobe\b/, label: "kernel/module tampering" },
  { re: /\bnc\b[^|;]*\s-e\b|\bncat\b[^|;]*\s-e\b|\bncat\b[^|;]*--exec/, label: "network exec backdoor" },
  { re: /\bapt(-get)?\b\s+(-[a-zA-Z]+\s+)*(install|remove|purge)/, label: "system package modification" },
  { re: /\b(yum|dnf|apk)\b\s+(-[a-zA-Z]+\s+)*(install|remove|erase)/, label: "system package modification" },
];

export interface RiskAssessment {
  risky: boolean;
  reasons: string[];
}

export function assessCommand(command: string): RiskAssessment {
  const reasons: string[] = [];
  for (const { re, label } of RISKY_PATTERNS) {
    if (re.test(command)) reasons.push(label);
  }
  return { risky: reasons.length > 0, reasons };
}

/** Decide whether a shell command needs a Sentinel approval under a policy. */
export function needsApproval(command: string, policy: ShellApprovalPolicy): RiskAssessment & { required: boolean } {
  const assessment = assessCommand(command);
  switch (policy) {
    case "always_ask":
      return { ...assessment, required: true };
    case "auto_allow":
      return { ...assessment, required: false };
    case "ask_risky":
    default:
      return { ...assessment, required: assessment.risky };
  }
}

export function normalizePolicy(value: string | undefined): ShellApprovalPolicy {
  return value === "always_ask" || value === "auto_allow" ? value : "ask_risky";
}
