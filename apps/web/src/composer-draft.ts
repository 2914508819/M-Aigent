// Composer drafts, one per conversation, in localStorage so an
// unfinished message survives switching conversations, leaving the
// chat page, the app going to background, and reloading/reopening
// the page. Carried attachments persist the same way (refs only;
// the files are already uploaded server-side, previews come back
// from the attachment endpoint). Every access is guarded: private
// mode / quota errors must never break the composer, the draft
// just stays in memory.
import type { AttachmentRef } from './domain/types';

export const COMPOSER_DRAFT_KEY = 'm-aigent.composer-draft';
export const COMPOSER_ATTACHMENTS_KEY = 'm-aigent.composer-attachments';
export const COMPOSER_ATTACHMENT_LIMIT = 6;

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

export function composerAttachmentsKey(conversationId: string | null | undefined): string {
  return `${COMPOSER_ATTACHMENTS_KEY}:${conversationId || 'new'}`;
}

const ATTACHMENT_KINDS = new Set(['image', 'video', 'audio', 'file']);

function validAttachmentRef(value: unknown): value is AttachmentRef {
  if (!value || typeof value !== 'object') return false;
  const ref = value as Record<string, unknown>;
  return (
    typeof ref.id === 'string' &&
    ref.id.length > 0 &&
    typeof ref.name === 'string' &&
    typeof ref.mime === 'string' &&
    typeof ref.size === 'number' &&
    Number.isFinite(ref.size) &&
    ref.size >= 0 &&
    typeof ref.kind === 'string' &&
    ATTACHMENT_KINDS.has(ref.kind)
  );
}

export function loadComposerAttachments(
  conversationId: string | null | undefined,
): AttachmentRef[] {
  try {
    const raw = localStorage.getItem(composerAttachmentsKey(conversationId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(validAttachmentRef).slice(0, COMPOSER_ATTACHMENT_LIMIT);
  } catch {
    return [];
  }
}

export function saveComposerAttachments(
  conversationId: string | null | undefined,
  refs: AttachmentRef[],
) {
  try {
    const clean = refs.filter(validAttachmentRef).slice(0, COMPOSER_ATTACHMENT_LIMIT);
    if (clean.length)
      localStorage.setItem(composerAttachmentsKey(conversationId), JSON.stringify(clean));
    else localStorage.removeItem(composerAttachmentsKey(conversationId));
  } catch {}
}
