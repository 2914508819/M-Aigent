import { redactText } from '../core/tool-settings.mjs';

// Task-end system notification payload (3.0.4, 目标清单第 5 条).
//
// Built server-side from the subagent record's terminal state and
// sent over the own bridge (host.task.notify) for the Android host
// to post — only while the app is not in the foreground (the host
// decides). This is deliberately separate from approvals: approval
// requests stay in-app under the top bar, never system
// notifications. The payload is human words only — internal error
// codes and English failure text never ride into the shade; the
// full record stays on the status page / in the main conversation.

const TITLE_MAX = 60;
const TEXT_MAX = 120;

const clip = (value, max) => {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/** First meaningful line of a result, markdown noise stripped. */
function resultSummary(result) {
  for (const rawLine of String(result ?? '').split(/\r?\n/)) {
    const line = rawLine
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '')
      .replace(/[*_`~]/g, '')
      .trim();
    if (!line || /^```/.test(rawLine.trim())) continue;
    return clip(redactText(line, TEXT_MAX), TEXT_MAX);
  }
  return '';
}

/**
 * Failure text for the shade: keep a Chinese explanation when the
 * record carries one (error code prefix stripped), otherwise a
 * plain generic line — never an internal code or raw English error.
 */
function failureSummary(error) {
  const stripped = String(error ?? '')
    .replace(/^[A-Z][A-Z0-9_]{2,}：/, '')
    .trim();
  if (stripped && /[\u3400-\u9fff]/.test(stripped) && !/[A-Z][A-Z0-9_]{4,}/.test(stripped))
    return clip(redactText(stripped, TEXT_MAX), TEXT_MAX);
  return '后台任务运行失败，点开看主对话里的说明。';
}

/**
 * Notification payload for a terminal subagent record, or null for
 * states that must not notify (running, or stopped by the user
 * themselves in the app).
 */
export function buildTaskEndNotification(item) {
  if (!item || !['completed', 'failed', 'interrupted'].includes(item.status)) return null;
  const label = clip(item.label || '后台任务', 40);
  const title =
    item.status === 'completed'
      ? `任务完成：「${label}」`
      : item.status === 'failed'
        ? `任务失败：「${label}」`
        : `任务已中断：「${label}」`;
  const text =
    item.status === 'completed'
      ? resultSummary(item.result) || '后台任务已完成，点开看主对话汇总。'
      : item.status === 'interrupted'
        ? '服务重启，子代理运行被中断，未自动续跑。点开看主对话。'
        : failureSummary(item.error);
  return {
    title: clip(title, TITLE_MAX),
    text: clip(text, TEXT_MAX),
    status: item.status,
    // Tap target: the parent (main) conversation the handoff went to.
    conversationId: typeof item.parentConversationId === 'string' ? item.parentConversationId : '',
    // Same parent conversation groups together in the shade instead
    // of several children ending at once flooding it.
    groupKey:
      typeof item.parentConversationId === 'string' && item.parentConversationId
        ? item.parentConversationId
        : 'root',
    // Stable per run, so a re-sent terminal state replaces rather
    // than stacks a duplicate.
    notificationKey: `${item.id ?? 'subagent'}-${item.runs ?? 1}`,
  };
}

/**
 * Reply-done notification (3.1.0): Node itself posts it when a
 * conversation reply completes — the model never has to remember
 * to call host_notify. Title is the fixed line the user asked for;
 * the body excerpts the reply's last message bubble (after the
 * last <message_break/>), markdown noise stripped and truncated.
 * Sent via host.notify (heads-up channel, inline reply button);
 * onlyWhenBackground makes the host skip it while the app is in
 * the foreground, so watching the reply land never double-pings.
 * Stable id per conversation: a newer reply replaces the entry
 * instead of stacking.
 */
export function buildReplyDoneNotification(conversationId, replyText) {
  const bubbles = String(replyText ?? '')
    .split(/<message_break\s*\/>/)
    .map((part) => part.trim())
    .filter(Boolean);
  const last = bubbles.at(-1) ?? '';
  const excerpt = last
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/```[a-zA-Z0-9_-]*/g, ' ')
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/gm, '')
    .replace(/[*_`~]/g, '');
  const text = clip(redactText(excerpt, 160), 160);
  return {
    title: '当前有一个对话已完成回复',
    text: text || '当前有一个对话已完成回复',
    conversationId: typeof conversationId === 'string' ? conversationId : '',
    id: `reply-done-${conversationId ?? 'root'}`,
    onlyWhenBackground: true,
  };
}
