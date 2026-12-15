import type { ActivityRecord } from "../types/contracts";

export function formatCardDate(iso?: string | null): string {
  if (!iso) return "12.12.26";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "12.12.26";
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const yy = String(d.getFullYear()).slice(-2);
  return `${mm}.${dd}.${yy}`;
}

export function formatClockTime(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d
    .toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    })
    .toLowerCase();
}

export function formatRelativeAgo(iso?: string | null): string {
  if (!iso) return "just now";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "just now";
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (diffSec < 45) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays <= 7) return `${diffDays}d ago`;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function groupActivitiesByDay(
  activities: ActivityRecord[]
): Array<{ label: string; items: ActivityRecord[] }> {
  const now = new Date();
  const todayKey = now.toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const yesterdayKey = yesterday.toDateString();

  const groups = new Map<string, ActivityRecord[]>();
  for (const item of activities) {
    const d = new Date(item.createdAt);
    let label = "Today";
    if (!Number.isNaN(d.getTime())) {
      const k = d.toDateString();
      if (k === todayKey) {
        label = "Today";
      } else if (k === yesterdayKey) {
        label = "Yesterday";
      } else {
        label = d.toLocaleDateString("en-US", {
          month: "short",
          day: "numeric",
        });
      }
    }
    const bucket = groups.get(label) ?? [];
    bucket.push(item);
    groups.set(label, bucket);
  }
  return Array.from(groups.entries()).map(([label, items]) => ({
    label,
    items,
  }));
}

export function formatBytes(bytes?: number | null): string {
  if (bytes == null || Number.isNaN(bytes)) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatUptime(sec?: number | null): string {
  if (!sec || sec < 0) return "0s";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function summarizeToolArgs(
  name: string,
  args?: Record<string, unknown>
): string {
  if (!args) return "";
  if (name === "web_search" && typeof args.query === "string") return args.query;
  if (name === "web_fetch" && typeof args.url === "string") return args.url;
  if (typeof args.command === "string") return args.command;
  if (typeof args.path === "string") return args.path;
  if (typeof args.filename === "string") return args.filename;
  if (typeof args.file === "string") return args.file;
  if (typeof args.title === "string") return args.title;
  const entries = Object.entries(args);
  if (entries.length === 0) return name;
  const [, firstVal] = entries[0];
  if (typeof firstVal === "string") return firstVal;
  try {
    return JSON.stringify(args);
  } catch {
    return "";
  }
}
