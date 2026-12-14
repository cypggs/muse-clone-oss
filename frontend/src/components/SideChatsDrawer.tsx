import { useEffect, useState, type RefObject } from "react";
import {
  Check,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { Chat } from "../types/contracts";

interface SideChatsDrawerProps {
  open: boolean;
  chats: Chat[];
  activeChatId: string | null;
  searchQuery: string;
  searching?: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onSearchChange: (q: string) => void;
  onSelectChat: (chatId: string) => void;
  onCreateSideChat: () => void;
  onRenameChat: (chatId: string, title: string) => Promise<void>;
  onDeleteChat: (chatId: string) => Promise<void>;
  onCloseMobile: () => void;
}

export function SideChatsDrawer({
  open,
  chats,
  activeChatId,
  searchQuery,
  searching = false,
  searchInputRef,
  onSearchChange,
  onSelectChat,
  onCreateSideChat,
  onRenameChat,
  onDeleteChat,
  onCloseMobile,
}: SideChatsDrawerProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setEditingId(null);
      setConfirmDeleteId(null);
    }
  }, [open]);

  const mainChat = chats.find((c) => c.isMain) ?? null;
  const sideChats = chats.filter((c) => !c.isMain);

  const commitRename = async (chatId: string) => {
    const trimmed = editTitle.trim();
    setEditingId(null);
    if (!trimmed) return;
    await onRenameChat(chatId, trimmed);
  };

  const drawerContent = (
    <div className="w-[256px] h-full bg-[var(--bg-primary)] border-r border-[var(--fill-divider)] flex flex-col select-none">
      {/* Top Search Pill Row matching 02-side-chats.png */}
      <div className="px-3 pt-3 pb-2 flex items-center gap-1.5">
        <div className="flex-1 h-[34px] rounded-full bg-[var(--fill-primary)] border border-[var(--fill-divider)] focus-within:border-[var(--hatch-accent)] focus-within:ring-1 focus-within:ring-[var(--hatch-accent)] px-3 flex items-center gap-2 transition">
          <Search className="w-3.5 h-3.5 text-[var(--text-tertiary)] shrink-0" />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Search"
            className="w-full bg-transparent outline-none text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)]"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => onSearchChange("")}
              aria-label="Clear search"
              className="text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={onCreateSideChat}
          title="New side chat"
          className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] transition shrink-0"
        >
          <MoreHorizontal className="w-4 h-4" />
        </button>
      </div>

      {/* Scrollable Chats List */}
      <div className="flex-1 overflow-y-auto px-2 pb-4">
        {/* Pinned Main Chat */}
        {mainChat && (
          <button
            type="button"
            onClick={() => {
              onSelectChat(mainChat.id);
              onCloseMobile();
            }}
            className={`w-full px-3 py-2 rounded-[10px] text-left text-[14px] transition flex items-center justify-between ${
              activeChatId === mainChat.id
                ? "bg-[var(--fill-secondary-elevated-sidebar)] font-medium text-[var(--text-primary)]"
                : "text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)]"
            }`}
          >
            <span className="truncate">{mainChat.title || "Main chat"}</span>
          </button>
        )}

        {/* Side Chats Header */}
        <div className="px-3 pt-4 pb-1.5 flex items-center justify-between">
          <span className="text-[12px] text-[var(--text-tertiary)] font-normal">
            Side chats
          </span>
          <button
            type="button"
            onClick={onCreateSideChat}
            title="Create new side chat"
            aria-label="Create new side chat"
            className="w-5 h-5 rounded-md flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--fill-secondary-elevated)] transition"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </div>

        {searching && sideChats.length === 0 ? (
          <div className="px-3 py-4 text-[12.5px] text-[var(--text-tertiary)]">
            Searching...
          </div>
        ) : sideChats.length === 0 ? (
          <div className="px-3 py-3 text-[12.5px] text-[var(--text-tertiary)]">
            {searchQuery.trim()
              ? "No matching chats found"
              : "No side chats yet"}
          </div>
        ) : (
          <div className="space-y-0.5">
            {sideChats.map((chat) => {
              const isActive = activeChatId === chat.id;
              const isEditing = editingId === chat.id;
              const isConfirmingDelete = confirmDeleteId === chat.id;

              if (isEditing) {
                return (
                  <div
                    key={chat.id}
                    className="px-2 py-1.5 rounded-[10px] bg-[var(--fill-secondary-elevated-sidebar)] flex items-center gap-1"
                  >
                    <input
                      type="text"
                      autoFocus
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          void commitRename(chat.id);
                        } else if (e.key === "Escape") {
                          setEditingId(null);
                        }
                      }}
                      onBlur={() => void commitRename(chat.id)}
                      className="flex-1 min-w-0 bg-transparent outline-none text-[13.5px] text-[var(--text-primary)] px-1"
                    />
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void commitRename(chat.id)}
                      className="p-1 text-[var(--text-success)]"
                    >
                      <Check className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              }

              return (
                <div
                  key={chat.id}
                  className={`group relative rounded-[10px] transition flex items-center ${
                    isActive
                      ? "bg-[var(--fill-secondary-elevated-sidebar)]"
                      : "hover:bg-[var(--fill-secondary-elevated)]"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      onSelectChat(chat.id);
                      onCloseMobile();
                    }}
                    className={`flex-1 min-w-0 px-3 py-2 text-left text-[14px] truncate ${
                      isActive
                        ? "font-medium text-[var(--text-primary)]"
                        : "font-normal text-[var(--text-primary)]"
                    }`}
                  >
                    {chat.title || "Untitled chat"}
                  </button>

                  {isConfirmingDelete ? (
                    <div className="flex items-center gap-1 pr-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmDeleteId(null);
                          void onDeleteChat(chat.id);
                        }}
                        className="px-2 py-0.5 rounded-md bg-red-500 text-white text-[11px] font-medium hover:bg-red-600 transition"
                      >
                        Delete
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="p-1 text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ) : (
                    <div className="hidden group-hover:flex items-center gap-0.5 pr-1.5 shrink-0">
                      <button
                        type="button"
                        title="Rename side chat"
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditTitle(chat.title);
                          setEditingId(chat.id);
                        }}
                        className="p-1 rounded-md text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-black/5 dark:hover:bg-white/10"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        title="Delete side chat"
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmDeleteId(chat.id);
                        }}
                        className="p-1 rounded-md text-[var(--text-tertiary)] hover:text-[var(--text-destructive)] hover:bg-black/5 dark:hover:bg-white/10"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop inline collapsible column (>= 1024px) */}
      <div
        className={`hidden lg:block h-full shrink-0 overflow-hidden transition-[width] duration-200 ease-out ${
          open ? "w-[256px]" : "w-0"
        }`}
      >
        {drawerContent}
      </div>

      {/* Tablet / Mobile slide-over sheet (< 1024px) */}
      <div
        className={`lg:hidden fixed inset-0 z-40 transition-opacity duration-200 ${
          open
            ? "opacity-100 pointer-events-auto"
            : "opacity-0 pointer-events-none"
        }`}
      >
        <div
          className="absolute inset-0 bg-black/35 backdrop-blur-[1px]"
          onClick={onCloseMobile}
        />
        <div
          className={`absolute top-0 bottom-0 left-[52px] transition-transform duration-200 ease-out shadow-2xl ${
            open ? "translate-x-0" : "-translate-x-full"
          }`}
        >
          {drawerContent}
        </div>
      </div>
    </>
  );
}
