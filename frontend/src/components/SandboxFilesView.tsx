import { useCallback, useEffect, useState } from "react";
import {
  ArrowLeft,
  ChevronRight,
  Download,
  Edit3,
  FileText,
  Folder,
  Globe,
  HardDrive,
  RefreshCw,
} from "lucide-react";
import { api } from "../lib/api";
import { formatBytes, formatRelativeAgo } from "../lib/format";
import type {
  BrowserDownloadRecord,
  MemoryFileName,
  SandboxFileEntry,
  SandboxFileReadResponse,
} from "../types/contracts";
import { MarkdownContent } from "./MarkdownContent";

interface SandboxFilesViewProps {
  browserDownloads: BrowserDownloadRecord[];
  onRefreshDownloads: () => Promise<void>;
  onBackToChat: () => void;
  onOpenMemoryEditor: (filename: MemoryFileName) => void;
}

const CANONICAL_MEMORY_FILES = new Set<string>([
  "SOUL.md",
  "MEMORY.md",
  "USER.md",
  "IDENTITY.md",
]);

const QUICK_PATHS = [
  { label: "workspace", path: "/home/hatch/workspace" },
  { label: "home (/home/hatch)", path: "/home/hatch" },
  { label: "memory", path: "/home/hatch/memory" },
];

export function SandboxFilesView({
  browserDownloads,
  onRefreshDownloads,
  onBackToChat,
  onOpenMemoryEditor,
}: SandboxFilesViewProps) {
  const [viewSection, setViewSection] = useState<"sandbox" | "downloads">(
    "sandbox"
  );
  const [currentDir, setCurrentDir] = useState("/home/hatch/workspace");
  const [entries, setEntries] = useState<SandboxFileEntry[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedFile, setSelectedFile] =
    useState<SandboxFileReadResponse | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [renderMarkdown, setRenderMarkdown] = useState(true);
  const [refreshingDownloads, setRefreshingDownloads] = useState(false);

  const loadDirectory = useCallback(async (dirPath: string) => {
    setLoadingList(true);
    setListError(null);
    try {
      const res = await api.listSandboxFiles(dirPath);
      setCurrentDir(res.path || dirPath);
      const sorted = [...res.entries].sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      setEntries(sorted);
    } catch (err) {
      setListError(
        err instanceof Error ? err.message : "Failed to list sandbox directory"
      );
      setEntries([]);
    } finally {
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    void loadDirectory("/home/hatch/workspace");
  }, [loadDirectory]);

  const handleOpenEntry = async (entry: SandboxFileEntry) => {
    if (entry.isDir) {
      setSelectedFile(null);
      await loadDirectory(entry.path);
      return;
    }
    setLoadingFile(true);
    try {
      const fileData = await api.readSandboxFile(entry.path);
      setSelectedFile(fileData);
    } catch (err) {
      setSelectedFile({
        path: entry.path,
        content:
          err instanceof Error ? `Error reading file: ${err.message}` : "Error",
        sizeBytes: entry.sizeBytes,
        truncated: false,
      });
    } finally {
      setLoadingFile(false);
    }
  };

  const breadcrumbs = currentDir
    .split("/")
    .filter(Boolean)
    .reduce<Array<{ label: string; path: string }>>((acc, seg) => {
      const prev = acc.length > 0 ? acc[acc.length - 1].path : "";
      acc.push({ label: seg, path: `${prev}/${seg}` });
      return acc;
    }, []);

  const selectedBasename = selectedFile?.path.split("/").pop() ?? "";
  const isCanonicalMemory =
    selectedFile?.path === `/home/hatch/${selectedBasename}` &&
    CANONICAL_MEMORY_FILES.has(selectedBasename);

  const handleRefresh = async () => {
    if (viewSection === "downloads") {
      setRefreshingDownloads(true);
      try {
        await onRefreshDownloads();
      } finally {
        setRefreshingDownloads(false);
      }
      return;
    }
    await loadDirectory(currentDir);
  };

  return (
    <main className="flex-1 min-w-0 h-full flex flex-col bg-[var(--bg-primary)]">
      {/* Top Header */}
      <header className="h-14 px-5 border-b border-[var(--fill-divider)] flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onBackToChat}
            className="h-8 px-3 rounded-full bg-[var(--fill-primary)] border border-[var(--fill-divider)] text-[13px] font-medium flex items-center gap-1.5 hover:bg-[var(--fill-secondary)] transition shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to chat</span>
          </button>

          {viewSection === "sandbox" ? (
            <div className="flex items-center gap-1 text-[13.5px] font-mono text-[var(--text-secondary)] truncate">
              <HardDrive className="w-4 h-4 text-[var(--text-tertiary)] shrink-0 mr-1" />
              {breadcrumbs.map((bc, idx) => {
                const clickable = bc.path.startsWith("/home/hatch");
                return (
                  <span
                    key={bc.path}
                    className="inline-flex items-center gap-1"
                  >
                    {idx > 0 && (
                      <ChevronRight className="w-3.5 h-3.5 text-[var(--text-tertiary)]" />
                    )}
                    <button
                      type="button"
                      disabled={!clickable}
                      onClick={() => clickable && void loadDirectory(bc.path)}
                      className={`${
                        clickable
                          ? "hover:text-[var(--text-primary)] hover:underline"
                          : "opacity-60 cursor-default"
                      }`}
                    >
                      {bc.label}
                    </button>
                  </span>
                );
              })}
            </div>
          ) : (
            <div className="flex items-center gap-1.5 text-[13.5px] font-medium text-[var(--text-primary)] truncate">
              <Globe className="w-4 h-4 text-[#0084FF] shrink-0" />
              <span>Browser Downloads</span>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => void handleRefresh()}
          title="Refresh"
          className="h-8 px-3 rounded-full border border-[var(--fill-divider)] text-[12.5px] flex items-center gap-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] transition shrink-0"
        >
          <RefreshCw
            className={`w-3.5 h-3.5 ${
              loadingList || refreshingDownloads ? "animate-spin" : ""
            }`}
          />
          <span className="hidden sm:inline">Refresh</span>
        </button>
      </header>

      {/* Quick Directory Pills + Browser Downloads Switch */}
      <div className="px-5 py-2.5 border-b border-[var(--fill-divider)] flex items-center gap-2 overflow-x-auto shrink-0">
        <span className="text-[12px] text-[var(--text-tertiary)] shrink-0">
          Library:
        </span>
        {QUICK_PATHS.map((qp) => (
          <button
            key={qp.path}
            type="button"
            onClick={() => {
              setViewSection("sandbox");
              setSelectedFile(null);
              void loadDirectory(qp.path);
            }}
            className={`px-3 py-1 rounded-full text-[12.5px] font-mono transition shrink-0 ${
              viewSection === "sandbox" && currentDir === qp.path
                ? "bg-[var(--fill-inverted)] text-[var(--text-on-inverted)]"
                : "bg-[var(--fill-secondary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            {qp.label}
          </button>
        ))}

        <div className="w-px h-4 bg-[var(--fill-divider)] mx-1 shrink-0" />

        <button
          type="button"
          onClick={() => {
            setViewSection("downloads");
            void onRefreshDownloads();
          }}
          className={`px-3 py-1 rounded-full text-[12.5px] font-medium inline-flex items-center gap-1.5 transition shrink-0 ${
            viewSection === "downloads"
              ? "bg-[var(--fill-inverted)] text-[var(--text-on-inverted)]"
              : "bg-[var(--fill-secondary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          }`}
        >
          <Download className="w-3.5 h-3.5" />
          <span>Browser Downloads</span>
          {browserDownloads.length > 0 && (
            <span className="px-1.5 py-0.2 rounded-full bg-black/15 dark:bg-white/20 text-[11px] font-mono">
              {browserDownloads.length}
            </span>
          )}
        </button>
      </div>

      {/* Section Body */}
      {viewSection === "downloads" ? (
        <div className="flex-1 overflow-y-auto p-5">
          <div className="max-w-3xl mx-auto space-y-3">
            {browserDownloads.length === 0 ? (
              <div className="py-16 text-center space-y-2 text-[var(--text-tertiary)]">
                <Download className="w-9 h-9 mx-auto opacity-50" />
                <div className="text-[14.5px] font-medium text-[var(--text-secondary)]">
                  No browser downloads yet
                </div>
                <div className="text-[12.5px] max-w-md mx-auto">
                  Files downloaded during browser tasks or interactive takeover
                  sessions are isolated in private sidecar storage and listed
                  here for direct download.
                </div>
              </div>
            ) : (
              browserDownloads.map((dl) => {
                const href =
                  dl.downloadUrl || api.getBrowserDownloadFileUrl(dl.id);
                return (
                  <div
                    key={dl.id}
                    className="rounded-[16px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] p-4 flex flex-wrap items-center justify-between gap-3 shadow-[0_1px_3px_rgba(0,0,0,0.03)]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-[14px] font-semibold text-[var(--text-primary)] truncate">
                        {dl.filename}
                      </div>
                      <div className="text-[12px] text-[var(--text-secondary)] mt-0.5 flex flex-wrap items-center gap-2">
                        <span className="font-mono">
                          {formatBytes(dl.sizeBytes)}
                        </span>
                        <span>·</span>
                        <span>{formatRelativeAgo(dl.createdAt)}</span>
                        {dl.sandboxPath && (
                          <>
                            <span>·</span>
                            <code className="font-mono text-[11.5px] text-[var(--text-tertiary)] truncate">
                              {dl.sandboxPath}
                            </code>
                          </>
                        )}
                      </div>
                    </div>

                    <a
                      href={href}
                      download={dl.filename}
                      className="h-8.5 px-4 py-1.5 rounded-full bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] text-[12.5px] font-medium inline-flex items-center gap-1.5 hover:opacity-90 transition shrink-0"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Download</span>
                    </a>
                  </div>
                );
              })
            )}
          </div>
        </div>
      ) : (
        /* Main Split Sandbox File Explorer */
        <div className="flex-1 min-h-0 flex flex-col md:flex-row">
          <div className="w-full md:w-[320px] border-b md:border-b-0 md:border-r border-[var(--fill-divider)] overflow-y-auto p-3">
            {currentDir !== "/home/hatch" &&
              currentDir.startsWith("/home/hatch/") && (
                <button
                  type="button"
                  onClick={() => {
                    const parent =
                      currentDir.split("/").slice(0, -1).join("/") ||
                      "/home/hatch";
                    void loadDirectory(parent);
                  }}
                  className="w-full px-3 py-2 rounded-[10px] text-left text-[13px] font-mono text-[var(--text-secondary)] hover:bg-[var(--fill-secondary-elevated)] flex items-center gap-2 mb-1"
                >
                  <Folder className="w-4 h-4 text-[var(--text-tertiary)]" />
                  <span>..</span>
                </button>
              )}

            {listError ? (
              <div className="p-3 rounded-[12px] bg-red-500/10 text-[13px] text-[var(--text-destructive)]">
                {listError}
              </div>
            ) : loadingList && entries.length === 0 ? (
              <div className="p-4 text-[13px] text-[var(--text-tertiary)]">
                Loading files...
              </div>
            ) : entries.length === 0 ? (
              <div className="p-4 text-[13px] text-[var(--text-tertiary)]">
                This directory is empty. Ask muse in chat to create files in{" "}
                <code className="font-mono">/home/hatch/workspace</code>.
              </div>
            ) : (
              <div className="space-y-0.5">
                {entries.map((entry) => {
                  const active = selectedFile?.path === entry.path;
                  return (
                    <button
                      key={entry.path}
                      type="button"
                      onClick={() => void handleOpenEntry(entry)}
                      className={`w-full px-3 py-2 rounded-[10px] text-left flex items-center justify-between gap-2 transition ${
                        active
                          ? "bg-[var(--fill-secondary-elevated-sidebar)] font-medium"
                          : "hover:bg-[var(--fill-secondary-elevated)]"
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        {entry.isDir ? (
                          <Folder className="w-4 h-4 text-[var(--hatch-accent)] shrink-0" />
                        ) : (
                          <FileText className="w-4 h-4 text-[var(--text-secondary)] shrink-0" />
                        )}
                        <span className="text-[13.5px] truncate">
                          {entry.name}
                        </span>
                      </div>
                      <span className="text-[11.5px] text-[var(--text-tertiary)] shrink-0">
                        {entry.isDir ? "dir" : formatBytes(entry.sizeBytes)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex-1 min-w-0 overflow-y-auto p-5">
            {loadingFile ? (
              <div className="text-[13.5px] text-[var(--text-tertiary)]">
                Reading file from sandbox...
              </div>
            ) : !selectedFile ? (
              <div className="h-full flex flex-col items-center justify-center text-center text-[var(--text-tertiary)] py-12">
                <FileText className="w-9 h-9 mb-2 opacity-50" />
                <div className="text-[14px] font-medium text-[var(--text-secondary)]">
                  Select a file in /home/hatch to inspect
                </div>
                <div className="text-[12.5px] mt-1 max-w-sm">
                  Files in persistent home survive across sessions and volatile
                  sandbox resets.
                </div>
              </div>
            ) : (
              <div className="max-w-3xl mx-auto">
                <div className="pb-3 mb-4 border-b border-[var(--fill-divider)] flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-[15px] font-semibold font-mono text-[var(--text-primary)]">
                      {selectedFile.path}
                    </div>
                    <div className="text-[12px] text-[var(--text-tertiary)]">
                      {formatBytes(selectedFile.sizeBytes)}
                      {selectedFile.truncated ? " · Truncated at 256 KB" : ""}
                      {" · "}
                      {formatRelativeAgo(
                        entries.find((e) => e.path === selectedFile.path)
                          ?.updatedAt
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    {selectedFile.path.endsWith(".md") && (
                      <button
                        type="button"
                        onClick={() => setRenderMarkdown((v) => !v)}
                        className="h-8 px-3 rounded-full border border-[var(--fill-divider)] text-[12.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
                      >
                        {renderMarkdown ? "Raw source" : "Rendered Markdown"}
                      </button>
                    )}

                    {isCanonicalMemory && (
                      <button
                        type="button"
                        onClick={() =>
                          onOpenMemoryEditor(selectedBasename as MemoryFileName)
                        }
                        className="h-8 px-3.5 rounded-full bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] text-[12.5px] font-medium inline-flex items-center gap-1.5 hover:opacity-90 transition"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        <span>Edit Memory</span>
                      </button>
                    )}
                  </div>
                </div>

                {selectedFile.path.endsWith(".md") && renderMarkdown ? (
                  <div className="rounded-[16px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] p-5">
                    <MarkdownContent content={selectedFile.content} />
                  </div>
                ) : (
                  <pre className="rounded-[16px] bg-[var(--fill-code-block)] border border-[var(--fill-divider)] p-4 overflow-x-auto text-[13px] leading-[1.55] font-mono whitespace-pre-wrap break-words m-0">
                    {selectedFile.content}
                  </pre>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </main>
  );
}
