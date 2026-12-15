// Each edit gets an identity so a pending send cannot erase newer text.
type Draft = { text: string };
export type ChatDrafts = ReadonlyMap<string | null, Draft>;

export function editDraft(drafts: ChatDrafts, chatId: string | null, text: string): ChatDrafts {
  const next = new Map(drafts);
  if (text) next.set(chatId, { text });
  else next.delete(chatId);
  return next;
}

export function attachDraft(drafts: ChatDrafts, chatId: string): ChatDrafts {
  const pending = drafts.get(null);
  if (!pending) return drafts;
  const next = new Map(drafts);
  next.delete(null);
  if (!next.has(chatId)) next.set(chatId, pending);
  return next;
}

export function clearSentDraft(drafts: ChatDrafts, chatId: string, sent: Draft): ChatDrafts {
  return drafts.get(chatId) === sent ? editDraft(drafts, chatId, "") : drafts;
}
