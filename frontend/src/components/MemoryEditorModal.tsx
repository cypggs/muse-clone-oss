import { useEffect, useState } from "react";
import { Check, Eye, FileEdit, Save, X } from "lucide-react";
import type { MemoryFile, MemoryFileName } from "../types/contracts";
import { formatBytes, formatRelativeAgo } from "../lib/format";
import { MarkdownContent } from "./MarkdownContent";

interface MemoryEditorModalProps {
  filename: MemoryFileName | null;
  files: MemoryFile[];
  onClose: () => void;
  onSelectFile: (filename: MemoryFileName) => void;
  onSaveFile: (filename: MemoryFileName, content: string) => Promise<void>;
}

const ALL_MEMORY_FILES: MemoryFileName[] = [
  "SOUL.md",
  "MEMORY.md",
  "USER.md",
  "IDENTITY.md",
];

export function MemoryEditorModal({
  filename,
  files,
  onClose,
  onSelectFile,
  onSaveFile,
}: MemoryEditorModalProps) {
  const activeFile = files.find((f) => f.name === filename) ?? null;
  const [content, setContent] = useState("");
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setContent(activeFile?.content ?? "");
    setErrorMsg(null);
    setSavedNotice(false);
  }, [filename, activeFile?.content]);

  if (!filename) return null;

  const isDirty = content !== (activeFile?.content ?? "");

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setErrorMsg(null);
    try {
      await onSaveFile(filename, content);
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 1800);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Failed to save memory file"
      );
    } finally {
      setSaving(false);
    }
  };

  const accentBadge =
    filename === "SOUL.md"
      ? "bg-[var(--card-soul-bg)] text-white"
      : filename === "MEMORY.md"
      ? "bg-[var(--card-memory-bg)] text-white"
      : "bg-[var(--fill-inverted)] text-[var(--text-on-inverted)]";

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-[min(780px,95vw)] h-[min(600px,88dvh)] rounded-[24px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-[var(--fill-divider)] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span
              className={`px-2.5 py-1 rounded-[9px] text-[12px] font-bold font-mono ${accentBadge}`}
            >
              {filename}
            </span>
            <span className="text-[12.5px] text-[var(--text-secondary)] font-mono">
              /home/hatch/{filename}
            </span>
          </div>

          <div className="flex items-center gap-2">
            {/* File Switcher Pills */}
            <div className="hidden sm:flex items-center gap-1 bg-[var(--bg-secondary)] p-1 rounded-full">
              {ALL_MEMORY_FILES.map((fn) => (
                <button
                  key={fn}
                  type="button"
                  onClick={() => onSelectFile(fn)}
                  className={`px-2.5 py-1 rounded-full text-[11.5px] font-mono transition ${
                    fn === filename
                      ? "bg-[var(--fill-primary)] text-[var(--text-primary)] font-semibold shadow-sm"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {fn.replace(".md", "")}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="w-8 h-8 rounded-full bg-[var(--bg-secondary)] flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Toolbar */}
        <div className="px-6 py-2.5 border-b border-[var(--fill-divider)] flex items-center justify-between bg-[var(--bg-primary)]">
          <div className="flex items-center gap-1 p-0.5 rounded-full bg-[var(--bg-secondary)]">
            <button
              type="button"
              onClick={() => setMode("edit")}
              className={`px-3 py-1 rounded-full text-[12.5px] font-medium inline-flex items-center gap-1.5 transition ${
                mode === "edit"
                  ? "bg-[var(--fill-primary)] text-[var(--text-primary)] shadow-sm"
                  : "text-[var(--text-secondary)]"
              }`}
            >
              <FileEdit className="w-3.5 h-3.5" />
              <span>Edit</span>
            </button>
            <button
              type="button"
              onClick={() => setMode("preview")}
              className={`px-3 py-1 rounded-full text-[12.5px] font-medium inline-flex items-center gap-1.5 transition ${
                mode === "preview"
                  ? "bg-[var(--fill-primary)] text-[var(--text-primary)] shadow-sm"
                  : "text-[var(--text-secondary)]"
              }`}
            >
              <Eye className="w-3.5 h-3.5" />
              <span>Preview</span>
            </button>
          </div>

          <div className="text-[12px] text-[var(--text-tertiary)] font-mono">
            {formatBytes(new TextEncoder().encode(content).length)}
            {activeFile?.updatedAt
              ? ` · Updated ${formatRelativeAgo(activeFile.updatedAt)}`
              : ""}
          </div>
        </div>

        {/* Editor / Preview Body */}
        <div className="flex-1 min-h-0 overflow-y-auto">
          {mode === "edit" ? (
            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              spellCheck={false}
              placeholder={`Write persistent instructions or facts in ${filename}...`}
              className="w-full h-full p-6 bg-transparent outline-none resize-none font-mono text-[13.5px] leading-[1.6] text-[var(--text-primary)]"
            />
          ) : (
            <div className="p-6">
              {content.trim() ? (
                <MarkdownContent content={content} />
              ) : (
                <div className="text-[13.5px] text-[var(--text-tertiary)] italic">
                  (Empty file)
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3.5 border-t border-[var(--fill-divider)] flex items-center justify-between gap-3 bg-[var(--bg-primary)]">
          <div className="text-[12px] text-[var(--text-secondary)]">
            {errorMsg ? (
              <span className="text-[var(--text-destructive)]">{errorMsg}</span>
            ) : savedNotice ? (
              <span className="text-[var(--text-success)] inline-flex items-center gap-1 font-medium">
                <Check className="w-3.5 h-3.5" />
                Saved persistently to /home/hatch/{filename}
              </span>
            ) : (
              <span>
                Persistent Tier 2 file — survives across chats &amp; volatile
                sandbox resets
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="h-9 px-4 rounded-full border border-[var(--fill-divider)] text-[13.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
            >
              Close
            </button>
            <button
              type="button"
              disabled={saving || !isDirty}
              onClick={() => void handleSave()}
              className="h-9 px-4 rounded-full bg-[var(--fill-inverted)] text-[var(--text-on-inverted)] text-[13.5px] font-medium inline-flex items-center gap-1.5 hover:opacity-90 disabled:opacity-40 transition"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saving ? "Saving..." : "Save changes"}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
