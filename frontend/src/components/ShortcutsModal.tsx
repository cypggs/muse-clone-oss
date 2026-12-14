import { X } from "lucide-react";

interface ShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUT_ROWS = [
  { keys: ["Enter"], desc: "Send message" },
  { keys: ["Shift", "Enter"], desc: "Insert newline in message" },
  { keys: ["Ctrl / ⌘", ","], desc: "Open Settings" },
  { keys: ["Ctrl / ⌘", "/"], desc: "Open Keyboard shortcuts" },
  { keys: ["Ctrl / ⌘", "K"], desc: "Focus Side chats search" },
  { keys: ["Ctrl / ⌘", "Shift", "O"], desc: "Create new Side chat" },
  { keys: ["Esc"], desc: "Close active modal or drawer" },
];

export function ShortcutsModal({ open, onClose }: ShortcutsModalProps) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-[min(440px,94vw)] rounded-[24px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-2xl p-6"
      >
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-[17px] font-semibold text-[var(--text-primary)]">
            Keyboard shortcuts
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="w-8 h-8 rounded-full bg-[var(--bg-secondary)] flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="divide-y divide-[var(--fill-divider)]">
          {SHORTCUT_ROWS.map((row) => (
            <div
              key={row.desc}
              className="py-2.5 flex items-center justify-between gap-3 text-[13.5px]"
            >
              <span className="text-[var(--text-primary)]">{row.desc}</span>
              <div className="flex items-center gap-1 shrink-0">
                {row.keys.map((k) => (
                  <kbd
                    key={k}
                    className="px-2 py-0.5 rounded-[7px] bg-[var(--bg-secondary)] border border-[var(--fill-divider)] font-mono text-[11.5px] text-[var(--text-secondary)]"
                  >
                    {k}
                  </kbd>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
