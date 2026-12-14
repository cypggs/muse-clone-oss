import { useEffect, useRef, useState } from "react";
import {
  CheckSquare,
  Cpu,
  Equal,
  Keyboard,
  LayoutGrid,
  MessageCircle,
  Moon,
  Search,
  Settings,
  Sun,
} from "lucide-react";

interface LeftIconRailProps {
  activeView: "chat" | "files";
  isDark: boolean;
  onSelectChatView: () => void;
  onFocusSearch: () => void;
  onToggleFilesView: () => void;
  onOpenTasksModal: () => void;
  onOpenSandboxInspector: () => void;
  onOpenSettings: () => void;
  onOpenShortcuts: () => void;
  onToggleThemeQuick: () => void;
}

export function LeftIconRail({
  activeView,
  isDark,
  onSelectChatView,
  onFocusSearch,
  onToggleFilesView,
  onOpenTasksModal,
  onOpenSandboxInspector,
  onOpenSettings,
  onOpenShortcuts,
  onToggleThemeQuick,
}: LeftIconRailProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [menuOpen]);

  const railBtn = (active = false) =>
    `w-9 h-9 rounded-[11px] flex items-center justify-center transition ${
      active
        ? "bg-[var(--fill-secondary-elevated-sidebar)] text-[var(--text-primary)]"
        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)]"
    }`;

  return (
    <aside className="w-[52px] shrink-0 h-full border-r border-[var(--fill-divider)] bg-[var(--bg-primary)] flex flex-col items-center justify-between py-3 select-none relative z-30">
      {/* Top Primary Navigation Icons */}
      <div className="flex flex-col items-center gap-1.5">
        <button
          type="button"
          onClick={onSelectChatView}
          title="Chat"
          aria-label="Chat"
          className={railBtn(activeView === "chat")}
        >
          <MessageCircle
            className="w-[19px] h-[19px]"
            strokeWidth={activeView === "chat" ? 2.2 : 1.8}
          />
        </button>

        <button
          type="button"
          onClick={onFocusSearch}
          title="Search chats (Ctrl+K)"
          aria-label="Search chats"
          className={railBtn(false)}
        >
          <Search className="w-[18px] h-[18px]" strokeWidth={1.8} />
        </button>

        <button
          type="button"
          onClick={onToggleFilesView}
          title="System Files (/home/hatch/workspace)"
          aria-label="System Files"
          className={railBtn(activeView === "files")}
        >
          <LayoutGrid
            className="w-[18px] h-[18px]"
            strokeWidth={activeView === "files" ? 2.2 : 1.8}
          />
        </button>

        <button
          type="button"
          onClick={onOpenTasksModal}
          title="Scheduled tasks"
          aria-label="Scheduled tasks"
          className={railBtn(false)}
        >
          <CheckSquare className="w-[18px] h-[18px]" strokeWidth={1.8} />
        </button>

        <button
          type="button"
          onClick={onOpenSandboxInspector}
          title="Sandbox Inspector"
          aria-label="Sandbox Inspector"
          className={railBtn(false)}
        >
          <Cpu className="w-[18px] h-[18px]" strokeWidth={1.8} />
        </button>
      </div>

      {/* Bottom Controls: Theme quick toggle + '=' Menu Popover */}
      <div className="flex flex-col items-center gap-1.5" ref={menuRef}>
        <button
          type="button"
          onClick={onToggleThemeQuick}
          title={isDark ? "Switch to Light mode" : "Switch to Dark mode"}
          aria-label="Toggle theme"
          className={railBtn(false)}
        >
          {isDark ? (
            <Sun className="w-[18px] h-[18px]" strokeWidth={1.8} />
          ) : (
            <Moon className="w-[18px] h-[18px]" strokeWidth={1.8} />
          )}
        </button>

        <button
          type="button"
          onClick={() => setMenuOpen((v) => !v)}
          title="Menu"
          aria-label="Open menu"
          className={railBtn(menuOpen)}
        >
          <Equal className="w-[19px] h-[19px]" strokeWidth={1.9} />
        </button>

        {menuOpen && (
          <div className="absolute bottom-3 left-14 w-56 rounded-[16px] bg-[var(--fill-primary)] border border-[var(--fill-divider)] shadow-[0_10px_32px_rgba(0,0,0,0.14)] p-1.5 z-50">
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                onOpenShortcuts();
              }}
              className="w-full px-3 py-2 rounded-[10px] text-[13.5px] flex items-center justify-between text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] transition"
            >
              <span className="flex items-center gap-2.5">
                <Keyboard className="w-4 h-4 text-[var(--text-secondary)]" />
                <span>Keyboard shortcuts</span>
              </span>
              <span className="text-[11.5px] text-[var(--text-tertiary)] font-mono">
                Ctrl+/
              </span>
            </button>

            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                onOpenSandboxInspector();
              }}
              className="w-full px-3 py-2 rounded-[10px] text-[13.5px] flex items-center justify-between text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] transition"
            >
              <span className="flex items-center gap-2.5">
                <Cpu className="w-4 h-4 text-[var(--text-secondary)]" />
                <span>Sandbox Inspector</span>
              </span>
            </button>

            <div className="my-1 h-px bg-[var(--fill-divider)]" />

            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                onOpenSettings();
              }}
              className="w-full px-3 py-2 rounded-[10px] text-[13.5px] flex items-center justify-between text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] transition"
            >
              <span className="flex items-center gap-2.5">
                <Settings className="w-4 h-4 text-[var(--text-secondary)]" />
                <span>Settings</span>
              </span>
              <span className="text-[11.5px] text-[var(--text-tertiary)] font-mono">
                Ctrl+,
              </span>
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
