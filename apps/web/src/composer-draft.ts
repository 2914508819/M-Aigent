// Composer text drafts, one per conversation, in localStorage so an
// unfinished message survives switching conversations, leaving the
// chat page, and reloading/reopening the page. Attachments are not
// persisted. Every access is guarded: private mode / quota errors
// must never break the composer, the draft just stays in memory.
export const COMPOSER_DRAFT_KEY = 'm-aigent.composer-draft';

// A conversation that does not exist yet (no id) gets its own slot so
// its draft never leaks into a real conversation.
export function composerDraftKey(conversationId: string | null | undefined): string {
  return `${COMPOSER_DRAFT_KEY}:${conversationId || 'new'}`;
}

export function loadComposerDraft(conversationId: string | null | undefined): string {
  try {
    return localStorage.getItem(composerDraftKey(conversationId)) ?? '';
  } catch {
    return '';
  }
}

// Empty drafts remove the key instead of leaving garbage behind.
export function saveComposerDraft(conversationId: string | null | undefined, text: string) {
  try {
    if (text) localStorage.setItem(composerDraftKey(conversationId), text);
    else localStorage.removeItem(composerDraftKey(conversationId));
  } catch {}
}

export function clearComposerDraft(conversationId: string | null | undefined) {
  saveComposerDraft(conversationId, '');
}
