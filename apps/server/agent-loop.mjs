import { randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';
import { approvalArguments, argumentsSummary, redactText } from '../core/tool-settings.mjs';
import {
  applyRollingSummary,
  compactHistory,
  compactToolOutputs,
  SUMMARY_SYSTEM_PROMPT,
} from './context-compaction.mjs';

// Server-side agent loop: model -> tool calls -> approval -> execution ->
// tool outputs -> model, until a final text reply or the step cap.
// SSE contract (frontend consumes these):
//   tool_call        { callId, name, argumentsSummary, risk, status, progress? }
//   approval_request { approvalId, callId, name, arguments, summary, risk, expiresAt }
//   tool_result      { callId, name, status, durationMs, summary }
//   tools_fallback   { reason }  (gateway rejected tools; plain chat reply)
//   context_compacted { summarized, degraded, olderCount, compressedCount,
//                       beforeChars, afterChars, message }  (3.3.7)
// done (sent by app.mjs) additionally carries toolSteps / toolMs / usage.
// The reply also builds ordered segments (text / tool / approval in the
// order they happened) so the UI renders them interleaved instead of
// stacking approvals together and text afterwards.

const OUTPUT_MAX_CHARS = 48_000;
const MODEL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export class ApprovalRegistry {
  #pending = new Map();

  /** Register a pending approval; promise resolves approve|deny|timeout|aborted.
   * meta (tool name, summary, subagent label...) is kept so approvals
   * raised by a background subagent can be listed and decided from the
   * main conversation after its stream has ended. */
  create({ timeoutMs, signal, meta = null }) {
    const approvalId = `approval-${randomUUID()}`;
    const expiresAt = new Date(Date.now() + timeoutMs).toISOString();
    let settle;
    const promise = new Promise((resolve) => (settle = resolve));
    const finish = (decision) => {
      if (!this.#pending.delete(approvalId)) return;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      settle(decision);
    };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    timer.unref?.();
    const onAbort = () => finish('aborted');
    if (signal?.aborted) queueMicrotask(onAbort);
    else signal?.addEventListener('abort', onAbort, { once: true });
    this.#pending.set(approvalId, { finish, meta, expiresAt });
    return { approvalId, expiresAt, promise };
  }

  /** Returns true when a pending approval was decided. */
  decide(approvalId, decision) {
    const pending = this.#pending.get(approvalId);
    if (!pending) return false;
    pending.finish(decision);
    return true;
  }

  get size() {
    return this.#pending.size;
  }

  /** Pending approvals with their display meta, oldest first. */
  list() {
    return [...this.#pending.entries()]
      .filter(([, entry]) => entry.meta)
      .map(([approvalId, entry]) => ({ approvalId, expiresAt: entry.expiresAt, ...entry.meta }));
  }
}

function modelToolName(tool, used) {
  let name =
    tool.kind === 'mcp'
      ? `mcp_${tool.reference.connectionId}_${tool.reference.remoteName}`
      : tool.name;
  name = name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'tool';
  if (!MODEL_NAME.test(name)) name = `tool_${name}`.slice(0, 64);
  let candidate = name;
  let suffix = 2;
  while (used.has(candidate)) candidate = `${name.slice(0, 60)}_${suffix++}`;
  used.add(candidate);
  return candidate;
}

// Slim tool parameters for upstream compatibility: some chat relays
// (DeepSeek via third-party gateways) reject tools outright when the
// schema carries strict/additionalProperties/$schema/union types or
// other JSON-Schema extras. Keep only the portable core, recursively.
const SCHEMA_KEEP = new Set([
  'type',
  'properties',
  'required',
  'items',
  'enum',
  'description',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
]);
function slimSchema(schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || depth > 6)
    return { type: 'string' };
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (!SCHEMA_KEEP.has(key)) continue;
    if (key === 'type') {
      // Union types (["string","number"]) are rejected by some relays;
      // collapse to the first non-null member.
      const type = Array.isArray(value) ? value.find((item) => item !== 'null') : value;
      if (typeof type === 'string') out.type = type;
    } else if (key === 'properties' && value && typeof value === 'object') {
      out.properties = Object.fromEntries(
        Object.entries(value).map(([name, sub]) => [name, slimSchema(sub, depth + 1)]),
      );
    } else if (key === 'items') {
      out.items = slimSchema(value, depth + 1);
    } else if (key === 'required' && Array.isArray(value)) {
      out.required = value.filter((item) => typeof item === 'string');
    } else if (key === 'description' && typeof value === 'string') {
      out.description = value.slice(0, 500);
    } else if (key === 'enum' && Array.isArray(value)) {
      out.enum = value.slice(0, 64);
    } else if (typeof value === 'number') {
      out[key] = value;
    }
  }
  if (!out.type) out.type = out.properties ? 'object' : 'string';
  if (out.type === 'object') {
    out.properties ??= {};
    if (Array.isArray(out.required))
      out.required = out.required.filter((name) => name in out.properties);
    if (out.required && !out.required.length) delete out.required;
  } else {
    delete out.properties;
    delete out.required;
  }
  return out;
}

function modelParameters(schema) {
  const parameters = slimSchema(schema);
  if (parameters.type !== 'object') return { type: 'object', properties: {} };
  parameters.properties ??= {};
  return parameters;
}

// Plain-chat fallback history: drop tool-role messages and assistant
// toolCalls so a provider that rejected tools never sees tool-shaped
// history in the retry either.
function cleanFallbackMessages(messages, { stripImages = false } = {}) {
  const cleaned = [];
  for (const message of messages) {
    if (message.role === 'tool') continue;
    if (message.toolCalls?.length) {
      if (typeof message.content === 'string' && message.content.trim())
        cleaned.push({ role: 'assistant', content: message.content });
      continue;
    }
    const images = !stripImages && message.images?.length ? message.images : undefined;
    if ((typeof message.content === 'string' && message.content.trim()) || images)
      cleaned.push({
        role: message.role,
        content: message.content || '[图片附件]',
        ...(images ? { images } : {}),
      });
  }
  return cleaned;
}

export const historyHasImages = (messages) => messages.some((message) => message.images?.length);

// 3.5.9: only the latest user turn's images ride along. Older history
// images were resent every turn; a vision-less model/channel then
// rejected EVERY later turn, the rejection was misread as "tools
// unsupported", and the whole turn degraded to plain chat forever
// (device report 2026-12-30: no tools + spurious image note each
// round). Stale images become a text placeholder in the sent copy;
// stored history is untouched.
export function stripStaleImages(messages) {
  let lastUser = -1;
  messages.forEach((message, index) => {
    if (message.role === 'user') lastUser = index;
  });
  return messages.map((message, index) => {
    if (!message.images?.length || index >= lastUser) return message;
    const { images, ...rest } = message;
    return {
      ...rest,
      content: `${message.content ?? ''}\n[历史图片附件已省略发送（共 ${images.length} 张），如需查看请重新发送]`,
    };
  });
}

const upstreamReason = (error, status) =>
  `HTTP ${status}：${String(error?.message ?? '上游拒绝').replace(/\s+/gu, ' ').slice(0, 200)}`;

function resultSummary(name, value, status) {
  if (status === 'denied') return '已拒绝执行';
  if (status === 'timeout') return '执行超时';
  if (status === 'failed') return '执行失败';
  if (value && typeof value === 'object') {
    if (name === 'file_read')
      return `${value.path} · ${value.bytesRead} bytes${value.truncated ? '（截断）' : ''}`;
    if (name === 'file_list') return `${value.path} · ${value.entries?.length ?? 0} 项`;
    if (name === 'file_write') return `${value.path} · 写入 ${value.bytesWritten} bytes`;
    if (name === 'shell_exec')
      return `exit ${value.exitCode ?? value.signal ?? '?'}${value.truncated ? '（输出截断）' : ''}`;
  }
  return '执行成功';
}

function toolOutputText(value) {
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  } catch {
    text = String(value);
  }
  return text.length > OUTPUT_MAX_CHARS
    ? `${text.slice(0, OUTPUT_MAX_CHARS)}\n[工具输出已截断]`
    : text;
}

function addUsage(total, usage) {
  if (!usage) return total;
  const sum = (a, b) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));
  return {
    promptTokens: sum(total.promptTokens, usage.promptTokens ?? null),
    completionTokens: sum(total.completionTokens, usage.completionTokens ?? null),
    totalTokens: sum(total.totalTokens, usage.totalTokens ?? null),
    cachedTokens: sum(total.cachedTokens, usage.cachedTokens ?? null),
  };
}

const stoppedError = () => new AppError(499, 'MODEL_STREAM_STOPPED', '已停止生成。');

// Anti-runaway detection (the real guard when the round limit is high or
// unlimited): the same tool with identical arguments executed
// REPEAT_STOP_STREAK times in a row, or FAILURE_STOP_STREAK consecutive
// failed/timed-out/denied calls, ends the loop with an explanation
// instead of burning rounds. A system hint goes to the model earlier so
// it can change approach before the stop.
const REPEAT_WARN_STREAK = 2;
const REPEAT_STOP_STREAK = 3;
const FAILURE_WARN_STREAK = 3;
const FAILURE_STOP_STREAK = 5;

function canonicalArguments(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalArguments).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalArguments(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/**
 * Run one user turn. Returns { content, model, usage, toolSteps, toolMs,
 * toolStepDetails, toolsFallback }. On failure the thrown error carries
 * partialContent / toolStepDetails / usage so the caller can persist what
 * was already generated.
 */
export async function runAgentLoop({
  modelGateway,
  capabilities,
  approvals,
  conversationId,
  history,
  model,
  reasoningEffort = null,
  fastMode = false,
  toolsEnabled,
  permissionMode,
  signal,
  sendEvent,
  onDelta,
  onReasoning,
  // Scheduled runs are unattended: tools that would need approval are
  // denied immediately (and recorded) instead of hanging on a card
  // nobody will see. Tiers that auto-run (workspace file_write, full)
  // are unaffected.
  unattended = false,
  // Tools removed from this run's table (a subagent never sees the
  // subagent_* tools: depth is capped at 1).
  excludeTools = null,
  // Set for subagent runs: approval cards are labelled with which
  // subagent raised them, in the live stream, the pending list and
  // the persisted segments.
  approvalLabel = null,
  // Mid-generation user appends (纠偏): drainAppend() returns queued
  // user messages [{content, images?}]; they are injected before the
  // next model round, and if the model was about to finish with pure
  // text, the loop continues for another round instead of dropping
  // them. The caller auto-runs a follow-up turn for appends that
  // arrive after this loop's final drain.
  drainAppend = null,
  onAppendInjected = null,
  // Test/internal override for compaction thresholds.
  compactionOptions = null,
  // Rolling summary (3.3.8): persisted per-conversation state plus a
  // save callback. Without them the loop still summarises in-memory
  // for this send, it just cannot carry segments across sends.
  rollingSummaryState = null,
  onRollingSummaryState = null,
}) {
  const settings = await capabilities.getToolSettings();
  // Permission tier: per-send override (conversation menu) wins, then the
  // global setting. Legacy toolsEnabled=false means off; true with a
  // global 'off' falls back to auto-review (the old ask behavior).
  const PERMISSION_MODES = ['read-only', 'workspace', 'full', 'auto-review', 'off'];
  let permission = PERMISSION_MODES.includes(permissionMode)
    ? permissionMode
    : PERMISSION_MODES.includes(settings.permissionMode)
      ? settings.permissionMode
      : 'auto-review';
  if (toolsEnabled === false) permission = 'off';
  else if (toolsEnabled === true && permission === 'off') permission = 'auto-review';
  const enabled = permission !== 'off';
  const inferenceChannel = settings.inferenceChannel === 'gateway' ? 'gateway' : 'direct';
  const { maxSteps, approvalTimeoutMs } = capabilities.agentConfig;
  // Round limit: explicit constructor override wins (tests/internal),
  // otherwise the persisted setting (10/25/50/100, null = unlimited).
  const maxRounds =
    Number.isSafeInteger(maxSteps) && maxSteps > 0
      ? maxSteps
      : [10, 25, 50, 100, null].includes(settings.toolRoundLimit)
        ? settings.toolRoundLimit
        : 50;

  let catalog = [];
  const byModelName = new Map();
  if (enabled) {
    const used = new Set();
    catalog = (await capabilities.toolCatalog()).filter(
      (tool) => tool.enabled && !(excludeTools && excludeTools.includes(tool.name)),
    );
    for (const tool of catalog) {
      const name = modelToolName(tool, used);
      byModelName.set(name, { ...tool, modelName: name });
    }
  }
  const toolDefinitions = [...byModelName.values()].map((tool) => ({
    name: tool.modelName,
    description: String(tool.description || tool.name).slice(0, 500),
    parameters: modelParameters(tool.inputSchema),
  }));

  // Context compaction (3.3.7): over-threshold history is sent as
  // summary + recent turns; summarisation failure degrades honestly
  // (tool-compressed history + explicit notice). Stored history and
  // the caller's array are never mutated.
  // Summarise over the same streaming path as the main reply: the
  // non-streaming chat() path was the odd one out (relays that serve
  // the streamed main call fine kept failing the summary call, e.g.
  // 503 Billing, round after round). One failure latches for the
  // whole send so rolling + threshold compaction never make a second
  // doomed call in the same round.
  let summaryFailure = null;
  const summarize = async (transcript, systemPrompt = SUMMARY_SYSTEM_PROMPT) => {
    if (signal?.aborted) throw stoppedError();
    if (summaryFailure) throw summaryFailure;
    const input = {
      channel: inferenceChannel,
      ...(model ? { model } : {}),
      reasoningEffort: 'low',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: transcript },
      ],
    };
    try {
      if (typeof modelGateway.chatStream === 'function') {
        let text = '';
        const reply = await modelGateway.chatStream(input, {
          signal,
          onDelta: (delta) => {
            text += delta;
          },
          onReasoning: () => {},
        });
        return text || reply?.content || '';
      }
      if (typeof modelGateway.chat === 'function') {
        const reply = await modelGateway.chat(input, { signal });
        return reply?.content ?? '';
      }
      throw new Error('无可用摘要模型');
    } catch (error) {
      if (!signal?.aborted) summaryFailure = error;
      throw error;
    }
  };
  // Rolling summary first (3.3.8): segments replace older rounds in
  // the sent copy; the 3.3.7 threshold compaction below remains the
  // backstop for a single huge recent window.
  const rolling = await applyRollingSummary([...history], {
    summarize,
    state: rollingSummaryState,
    everyRounds: compactionOptions?.everyRounds ?? settings.summaryEveryRounds,
    keepRecentRounds:
      compactionOptions?.keepRecentRounds ?? settings.summaryKeepRecentRounds,
    ...(compactionOptions?.triggerChars
      ? { triggerChars: compactionOptions.triggerChars }
      : {}),
  });
  if (
    (rolling.report.newSegments.length ||
      rolling.report.ancientMerged ||
      rolling.report.invalidated ||
      rolling.report.degraded) &&
    typeof onRollingSummaryState === 'function'
  ) {
    try {
      await onRollingSummaryState(rolling.state);
    } catch {
      // Persistence failure must not break the send; segments will
      // be regenerated next round.
    }
  }
  if (typeof sendEvent === 'function') {
    for (const segment of rolling.report.newSegments) {
      sendEvent('context_compacted', {
        summarized: true,
        rolling: true,
        fromRound: segment.fromRound,
        toRound: segment.toRound,
        summaryText: segment.text,
        message: `已总结第 ${segment.fromRound}–${segment.toRound} 轮，原文保留在对话记录中`,
      });
    }
    if (rolling.report.degraded) {
      sendEvent('context_compacted', {
        summarized: false,
        degraded: true,
        rolling: true,
        message: `摘要失败${rolling.report.error ? `（${rolling.report.error.slice(0, 120)}）` : ''}，本轮带原文发送，5 分钟内不再重试`,
      });
    }
  }
  const compacted = await compactHistory(rolling.messages, {
    summarize,
    ...(compactionOptions ?? {}),
  });
  const messages = stripStaleImages(compacted.messages);
  if (compacted.report.triggered && typeof sendEvent === 'function') {
    const r = compacted.report;
    sendEvent('context_compacted', {
      summarized: r.summarized,
      degraded: r.degraded,
      olderCount: r.olderCount,
      compressedCount: r.compressedCount,
      beforeChars: r.beforeChars,
      afterChars: r.afterChars,
      message: r.summarized
        ? `上下文已压缩：更早 ${r.olderCount} 条对话已压成摘要，原文保留在对话记录中`
        : r.degraded
          ? '上下文过长且摘要生成失败，已改用工具输出压缩后发送，原文保留在对话记录中'
          : `已压缩 ${r.compressedCount} 条旧工具输出，原文保留在对话记录中`,
    });
  }
  let content = '';
  let replyModel = model ?? null;
  let usage = { promptTokens: null, completionTokens: null, totalTokens: null, cachedTokens: null };
  let usageSeen = false;
  let toolSteps = 0;
  let toolMs = 0;
  const toolStepDetails = [];
  let toolsFallback = false;
  let mediaFallback = false;
  let fallbackReason = null;
  // 3.5.2: when the configured channel rejects tools, try the other
  // channel (direct <-> gateway) once with tools before giving up to
  // plain chat; a successful switch sticks for the rest of the turn.
  let activeChannel = inferenceChannel;
  let altChannelTried = false;
  // Anti-runaway streaks, updated in executeCall's finish().
  let lastCallSignature = null;
  let repeatStreak = 0;
  let failureStreak = 0;
  let repeatWarned = false;
  let failureWarned = false;
  let wrapUpHinted = false;
  // Ordered reply segments: consecutive deltas merge into one text
  // segment; a tool call or approval request starts a new segment, so
  // later text lands after it, exactly as it occurred.
  const segments = [];
  // browser_push assist=true (2.7.18): the model asked the user to
  // operate the page personally. The loop stops after that tool
  // batch; the caller starts the 3-minute takeover countdown and
  // wakes the model on handover or expiry.
  let browserAssist = null;
  // Screenshot tool results (host_vscreen_see / host_ui_screenshot /
  // browser_screenshot) carry a JPEG base64 in value.image. As tool
  // output text that is useless — truncated at OUTPUT_MAX_CHARS and
  // a model cannot decode base64 text into a picture. Extract it
  // here and inject it after the tool batch as a real vision input
  // (user message with images, same shape as photo attachments).
  const pendingToolImages = [];
  const appendTextSegment = (text) => {
    const last = segments[segments.length - 1];
    if (last?.type === 'text') last.text += text;
    else segments.push({ type: 'text', text });
  };

  const emitDelta = (text) => {
    if (!text) return;
    content += text;
    appendTextSegment(text);
    onDelta(text);
  };

  async function callModel() {
    let roundText = '';
    let separated = false;
    const roundDelta = (text) => {
      if (!text) return;
      if (!separated) {
        separated = true;
        if (content && !content.endsWith('\n')) emitDelta('\n\n');
      }
      roundText += text;
      emitDelta(text);
    };
    const invoke = async (withTools, overrideMessages = null, channelOverride = null) => {
      const input = {
        channel: channelOverride ?? activeChannel,
        ...(model ? { model } : {}),
        ...(reasoningEffort && reasoningEffort !== 'auto' ? { reasoningEffort } : {}),
        ...(fastMode ? { fastMode: true } : {}),
        messages: compactToolOutputs(overrideMessages ?? messages, compactionOptions ?? {})
          .messages,
        ...(withTools && toolDefinitions.length
          ? { tools: toolDefinitions, toolsFallback: 'throw' }
          : {}),
      };
      if (typeof modelGateway.chatStream === 'function') {
        return modelGateway.chatStream(input, {
          signal,
          onDelta: roundDelta,
          onReasoning,
        });
      }
      const reply = await modelGateway.chat(input, { signal });
      if (signal?.aborted) throw stoppedError();
      return reply;
    };
    let reply;
    try {
      reply = await invoke(true);
    } catch (error) {
      // Some providers reject the tools parameter outright (HTTP
      // 400/403/502, e.g. "Upstream access forbidden"). On the first
      // round, before any text or tool step, retry once without tools
      // and surface the fallback instead of a hard failure. A genuine
      // failure fails the plain retry too and surfaces from there;
      // never loop.
      // Status may arrive as details.upstreamStatus (direct path), as
      // the AppError status, or only inside the message text when an
      // intermediate layer wrapped the error and dropped details.
      let statusFromMessage = /HTTP\s+(\d{3})/u.exec(error?.message ?? '')?.[1];
      let upstreamStatus = Number(
        error?.details?.upstreamStatus ?? statusFromMessage ?? error?.status,
      );
      let imagesSuspect = historyHasImages(messages) && !mediaFallback;
      // 3.5.9: a rejection while images ride along is ambiguous —
      // vision-less model vs tools refused. Disambiguate first:
      // strip the images and retry WITH tools on the same channel.
      // Only if that also fails is it really the tools. (Before, the
      // first round went straight to plain chat and every later
      // turn repeated it because history images were resent.)
      if (
        imagesSuspect &&
        !roundText.trim() &&
        !signal?.aborted &&
        [400, 403, 404, 422, 502].includes(upstreamStatus)
      ) {
        mediaFallback = true;
        fallbackReason = `图片被上游拒绝（模型可能不支持图片，${upstreamReason(error, upstreamStatus)}），已移除图片带工具重试`;
        for (const message of messages) {
          if (message.images?.length) {
            delete message.images;
            message.content =
              `${message.content ?? ''}\n[图片已被上游拒绝（模型可能不支持图片），已移除；` +
              '请改用节点树/文本信息判断，不要声称看到了图]';
          }
        }
        try {
          reply = await invoke(true);
          reply = { ...reply, mediaFallback };
          sendEvent('tools_fallback', { reason: fallbackReason });
        } catch (retryError) {
          if (signal?.aborted || retryError?.code === 'MODEL_STREAM_STOPPED')
            throw stoppedError();
          error = retryError;
          statusFromMessage = /HTTP\s+(\d{3})/u.exec(error?.message ?? '')?.[1];
          upstreamStatus = Number(
            error?.details?.upstreamStatus ?? statusFromMessage ?? error?.status,
          );
          imagesSuspect = false;
          roundText = '';
        }
      }
      if (!reply) {
        const toolsSuspect =
          (toolDefinitions.length > 0 || imagesSuspect) &&
          !toolsFallback &&
          // Whitespace/reasoning-only increments before the error event
          // must not block the fallback (chat relays often stream a
          // blank delta, then an error). Real partial text this round
          // still does. Mid-loop rejections count too (3.5.2): tools
          // already ran, then the gateway refuses the next round —
          // previously that hard-failed the whole turn with no way
          // forward.
          !roundText.trim() &&
          !signal?.aborted &&
          (error?.code === 'TOOLS_UNSUPPORTED' ||
            [400, 403, 404, 422, 502].includes(upstreamStatus)) &&
          !['MODEL_NOT_CONFIGURED', 'MAGPIE_NOT_RUNNING', 'MODEL_STREAM_STOPPED'].includes(
            error?.code,
          );
        if (!toolsSuspect) throw error;
        // First try the other channel with tools intact: gateway
        // rejecting tools does not mean direct will (and vice versa).
        // Only a clean tools reply counts; a plain-chat reply from the
        // other channel (its own internal fallback) is accepted as the
        // plain fallback instead of making a third call.
        let altReply = null;
        let altError = null;
        if (toolDefinitions.length > 0 && !altChannelTried) {
          altChannelTried = true;
          const fromChannel = activeChannel;
          const altChannel = activeChannel === 'gateway' ? 'direct' : 'gateway';
          try {
            altReply = await invoke(true, null, altChannel);
            if (!altReply.toolsFallback) {
              activeChannel = altChannel;
              sendEvent('tools_fallback', {
                reason: `当前通道不支持工具，已自动换到${altChannel === 'gateway' ? '网关' : '直连'}通道重试`,
              });
              await capabilities.recordToolLog({
                conversationId,
                tool: '(channel)',
                kind: 'builtin',
                status: 'succeeded',
                durationMs: null,
                argumentsSummary: '',
                summary: `工具被${fromChannel === 'gateway' ? '网关' : '直连'}通道拒绝（HTTP ${upstreamStatus}），已自动换通道重试成功`,
              });
            }
          } catch (caught) {
            altError = caught;
            if (signal?.aborted || caught?.code === 'MODEL_STREAM_STOPPED') throw stoppedError();
          }
        }
        if (altReply && !altReply.toolsFallback) {
          reply = altReply;
        } else if (altReply?.toolsFallback) {
          toolsFallback = true;
          fallbackReason =
            altReply.toolsFallbackReason ??
            `带工具请求被上游拒绝（${upstreamReason(error, upstreamStatus)}），已回退纯聊天`;
          reply = { ...altReply, toolsFallback, mediaFallback };
        } else {
        toolsFallback = toolDefinitions.length > 0;
        if (toolSteps === 0) {
          content = '';
          segments.length = 0;
        }
        roundText = '';
        fallbackReason =
          `带工具请求被上游拒绝（${upstreamReason(error, upstreamStatus)}）` +
          `${altError ? `，换通道重试也失败（${upstreamReason(altError, Number(altError?.details?.upstreamStatus ?? altError?.status))}）` : ''}` +
          '，已回退纯聊天';
        sendEvent('tools_fallback', { reason: fallbackReason });
        await capabilities.recordToolLog({
          conversationId,
          tool: '(upstream)',
          kind: 'builtin',
          status: 'failed',
          durationMs: null,
          argumentsSummary: '',
          summary: fallbackReason,
        });
        try {
          reply = await invoke(false, [
            ...cleanFallbackMessages(messages, { stripImages: mediaFallback }),
            {
              role: 'system',
              content:
                `[系统提示：本轮带工具的请求被上游拒绝（${upstreamReason(error, upstreamStatus)}），换通道重试也未成功，已回退纯聊天，你现在没有任何工具可用。把这个上游原因如实告诉用户。` +
                '不要假装已执行、已查看或已修改任何东西；明确告诉用户本轮未执行工具、任务未完成（已完成的步骤可以如实汇报），' +
                '并建议换一个支持工具的模型，或切换直连/网关通道后重试。]',
            },
          ]);
        } catch (fallbackError) {
          // Say the fallback already happened; a bare second 502 reads
          // as "fallback never ran" and invites blind retries.
          const wrapped = new AppError(
            fallbackError?.status ?? 502,
            typeof fallbackError?.code === 'string' ? fallbackError.code : 'MODEL_CALL_FAILED',
            `已回退纯聊天仍失败（带工具请求被上游拒绝 HTTP ${upstreamStatus}）：${fallbackError?.message ?? '模型调用失败。'}`,
            { ...(fallbackError?.details ?? {}), upstreamStatus, toolsFallback: true },
          );
          wrapped.toolsFallback = true;
          throw wrapped;
        }
        reply = { ...reply, toolsFallback, mediaFallback };
        }
      }
    }
    if (!roundText && reply.content) roundDelta(reply.content);
    if (reply.model) replyModel = reply.model;
    if (reply.usage) {
      usage = addUsage(usage, reply.usage);
      usageSeen = true;
    }
    if (reply.toolsFallback && !toolsFallback) {
      toolsFallback = true;
      fallbackReason =
        reply.toolsFallbackReason ?? '网关拒绝带工具请求，已回退纯聊天';
      sendEvent('tools_fallback', { reason: fallbackReason });
      await capabilities.recordToolLog({
        conversationId,
        tool: '(gateway)',
        kind: 'builtin',
        status: 'failed',
        durationMs: null,
        argumentsSummary: '',
        summary: reply.toolsFallbackReason
          ? `${reply.toolsFallbackReason}，已回退纯聊天`
          : '网关不支持工具，已回退纯聊天',
      });
    }
    return { ...reply, roundText };
  }

  async function executeCall(call) {
    const callId = `call-${randomUUID()}`;
    const tool = byModelName.get(call.name);
    const displayName = tool?.name ?? call.name;
    let args = {};
    let parseError = null;
    try {
      args = call.arguments ? JSON.parse(call.arguments) : {};
      if (!args || typeof args !== 'object' || Array.isArray(args))
        throw new Error('arguments must be an object');
    } catch {
      parseError = '工具参数不是有效的 JSON 对象。';
    }
    const summary = argumentsSummary(args);
    const callSignature = `${displayName}\n${parseError ? String(call.arguments ?? '') : canonicalArguments(args)}`;
    const risk = tool?.risk ?? 'execute';
    const startedAt = Date.now();
    // The tool segment is placed when the call is announced; the
    // approval segment (if any) follows it, and the next round's text
    // lands after both.
    let toolSegment = null;
    const announceTool = (status, progress) => {
      if (!toolSegment) {
        toolSegment = {
          type: 'tool',
          name: displayName,
          status,
          risk,
          argumentsSummary: summary,
        };
        segments.push(toolSegment);
      } else {
        toolSegment.status = status;
      }
      if (progress) toolSegment.progress = progress;
      sendEvent('tool_call', {
        callId,
        name: displayName,
        argumentsSummary: summary,
        risk,
        status,
        ...(progress ? { progress } : {}),
      });
    };
    const finish = async (status, output, detailSummary) => {
      if (callSignature === lastCallSignature) repeatStreak += 1;
      else {
        lastCallSignature = callSignature;
        repeatStreak = 1;
        repeatWarned = false;
      }
      if (status === 'succeeded') {
        failureStreak = 0;
        failureWarned = false;
      } else failureStreak += 1;
      const durationMs = Date.now() - startedAt;
      toolSteps += 1;
      toolMs += durationMs;
      const detail = {
        name: displayName,
        status,
        durationMs,
        summary: redactText(detailSummary, 300),
      };
      toolStepDetails.push(detail);
      if (toolSegment) {
        toolSegment.status = status;
        toolSegment.durationMs = durationMs;
        toolSegment.summary = detail.summary;
      }
      sendEvent('tool_result', {
        callId,
        name: displayName,
        status,
        durationMs,
        summary: detail.summary,
      });
      await capabilities.recordToolLog({
        conversationId,
        tool: displayName,
        kind: tool?.kind ?? 'builtin',
        status,
        durationMs,
        argumentsSummary: summary,
        summary: detail.summary,
      });
      return { role: 'tool', toolCallId: call.id, name: call.name, content: output };
    };

    if (!tool) {
      announceTool('running');
      return finish(
        'failed',
        toolOutputText({
          error: { code: 'TOOL_NOT_AVAILABLE', message: `工具 ${call.name} 不存在或已禁用。` },
        }),
        '工具不存在或已禁用',
      );
    }
    if (parseError) {
      announceTool('running');
      return finish(
        'failed',
        toolOutputText({ error: { code: 'INVALID_TOOL_ARGUMENTS', message: parseError } }),
        parseError,
      );
    }

    const needsApproval = risk !== 'read' || tool.requiresApproval === true;
    // Permission tiers:
    //  read-only   non-read / approval-flagged actions are denied
    //  workspace   file_write (confined to the project directory) runs
    //              automatically; execute and out-of-workspace writes
    //              still ask
    //  full        everything runs without asking (high risk)
    //  auto-review write/execute ask per call (the former ask mode)
    const workspaceAuto = permission === 'workspace' && displayName === 'file_write';
    if (needsApproval && permission === 'read-only') {
      announceTool('running');
      return finish(
        'denied',
        toolOutputText({
          error: {
            code: 'TOOL_DENIED',
            message:
              '当前为仅可查看（只读）模式，该工具未执行。只读工具可自动使用；写入、执行与设备动作被禁止，请改用只读工具或直接回答。',
          },
        }),
        '仅可查看模式，未执行',
      );
    }
    if (
      needsApproval &&
      !workspaceAuto &&
      unattended &&
      (permission === 'auto-review' || permission === 'workspace')
    ) {
      announceTool('awaiting_approval');
      segments.push({
        type: 'approval',
        name: displayName,
        risk,
        summary,
        decision: 'deny',
        ...(approvalLabel ? { subagent: approvalLabel } : {}),
      });
      return finish(
        'denied',
        toolOutputText({
          error: {
            code: 'TOOL_DENIED_UNATTENDED',
            message: `${approvalLabel ? `子代理「${approvalLabel}」在无人值守运行中` : '定时任务无人值守'}：工具 ${displayName} 需要审批，已自动拒绝且未执行。不要重试该工具，请改用无需审批的方式或直接回答并说明。`,
          },
        }),
        '无人值守，审批类工具已自动拒绝，未执行',
      );
    }
    if (
      needsApproval &&
      !workspaceAuto &&
      (permission === 'auto-review' || permission === 'workspace')
    ) {
      announceTool('awaiting_approval');
      const approvalPrompt = tool.approvalPrompt
        ? tool.approvalPrompt
            .replace(/\{(\w+)\}/g, (_, key) =>
              args[key] === undefined ? '' : String(args[key]).slice(0, 80),
            )
            .replace(/\s+/g, ' ')
            .trim()
        : undefined;
      const approvalSegment = {
        type: 'approval',
        name: displayName,
        risk,
        summary,
        ...(approvalPrompt ? { approvalPrompt } : {}),
        ...(approvalLabel ? { subagent: approvalLabel } : {}),
      };
      segments.push(approvalSegment);
      const pending = approvals.create({
        timeoutMs: approvalTimeoutMs,
        signal,
        meta: {
          callId,
          conversationId,
          name: displayName,
          arguments: approvalArguments(args),
          summary,
          risk,
          ...(approvalPrompt ? { approvalPrompt } : {}),
          ...(approvalLabel ? { subagent: approvalLabel } : {}),
        },
      });
      sendEvent('approval_request', {
        approvalId: pending.approvalId,
        callId,
        name: displayName,
        arguments: approvalArguments(args),
        summary,
        risk,
        ...(approvalPrompt ? { approvalPrompt } : {}),
        ...(approvalLabel ? { subagent: approvalLabel } : {}),
        expiresAt: pending.expiresAt,
      });
      const decision = await pending.promise;
      if (decision === 'approve' || decision === 'deny' || decision === 'timeout')
        approvalSegment.decision = decision;
      if (decision === 'aborted' || signal?.aborted) throw stoppedError();
      if (decision !== 'approve') {
        return finish(
          'denied',
          toolOutputText({
            error: {
              code: decision === 'timeout' ? 'TOOL_APPROVAL_TIMEOUT' : 'TOOL_DENIED',
              message:
                decision === 'timeout'
                  ? '审批超时，该工具未执行。请改用其他方式或直接回答。'
                  : `用户拒绝了权限申请：工具 ${displayName} 未执行。不要重试该工具，请改用其他方式或直接回答。`,
            },
          }),
          decision === 'timeout' ? '审批超时，未执行' : '用户拒绝了权限申请，未执行',
        );
      }
    } else {
      announceTool('running');
    }

    if (signal?.aborted) throw stoppedError();
    // Per-tool timeout tier; null = uncapped (blocking host ask),
    // shell keeps its argument-derived budget.
    const timeoutMs =
      displayName === 'shell_exec'
        ? Math.min(
            120_000,
            (Number.isSafeInteger(args.timeoutMs) ? args.timeoutMs : 60_000) + 10_000,
          )
        : tool.timeoutMs === null
          ? null
          : Number.isSafeInteger(tool.timeoutMs)
            ? // Declared long tools (github_push test gate,
              // local update install) keep their budget; the
              // old 120s cap made the gate outlive the call
              // and lose its result (3.7.6).
              Math.min(2_100_000, tool.timeoutMs)
            : 120_000;
    const onAbort = () => {
      capabilities.runtime.cancel(callId, conversationId).catch(() => {});
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    let result;
    try {
      result = await capabilities.runtime.invoke({
        callId,
        conversationId,
        tool: tool.reference,
        arguments: args,
        timeoutMs,
        onProgress: ({ text }) => announceTool('running', text),
      });
    } catch (error) {
      // Preflight validation / not-found errors surface as throws.
      if (signal?.aborted) throw stoppedError();
      return finish(
        'failed',
        toolOutputText({
          error: {
            code: typeof error?.code === 'string' ? error.code : 'TOOL_EXECUTION_FAILED',
            message: redactText(error?.message ?? '工具执行失败。', 500),
          },
        }),
        redactText(error?.message ?? '工具执行失败', 200),
      );
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    if (signal?.aborted) throw stoppedError();

    const value = result.result?.value;
    // Own-bridge tools return an envelope { ok, state, code, output,
    // value }; the runtime reports the dispatch itself as succeeded
    // even when the host failed. Unwrap it: card data lives in
    // value.value (the old code read value.url, so real browser_push
    // calls never produced a card segment), and ok:false is a real
    // tool failure, not a success with an error buried in the text.
    const envelope =
      value &&
      typeof value === 'object' &&
      typeof value.ok === 'boolean' &&
      typeof value.code === 'string'
        ? value
        : null;
    const payload = envelope ? envelope.value : value;
    // Late-result delivery (3.7.6): response deadline expired
    // but dispatched work is still running (state
    // outcome_unknown). Keep observing the original call; when
    // it settles, persist a late tool log with the detail tail
    // and push a tool_result update to the still-open stream.
    // Never replay.
    if (result.state === 'outcome_unknown') {
      void capabilities.runtime
        .whenSettled(callId, conversationId)
        .then(async (late) => {
          if (!late || late.state === 'outcome_unknown') return;
          const lateStatus =
            late.state === 'succeeded' ? 'succeeded' : late.state === 'cancelled' ? 'denied' : 'failed';
          const lateSummary = redactText(
            `晚到结果：${late.state}${late.errorCode ? ` ${late.errorCode}` : ''}`,
            300,
          );
          if (toolSegment) {
            toolSegment.status = lateStatus;
            toolSegment.summary = lateSummary;
            delete toolSegment.progress;
          }
          sendEvent('tool_result', {
            callId,
            name: displayName,
            status: lateStatus,
            durationMs: Date.now() - startedAt,
            summary: lateSummary,
            late: true,
          });
          await capabilities.recordToolLog({
            conversationId,
            callId,
            tool: displayName,
            kind: tool?.kind ?? 'builtin',
            status: lateStatus,
            durationMs: Date.now() - startedAt,
            argumentsSummary: summary,
            summary: lateSummary,
            detail: late.detail ?? late.error?.message ?? '',
          });
        })
        .catch(() => { /* journal detail remains the record */ });
    }
    if (result.state === 'succeeded' && value?.timedOut === true) {
      return finish('timeout', toolOutputText(value), `命令超时（${value.timeoutMs ?? ''}ms）`);
    }
    if (result.state === 'succeeded' && envelope && !envelope.ok) {
      const code = envelope.code || 'BRIDGE_ERR';
      return finish(
        code === 'TOOL_TIMEOUT' ? 'timeout' : 'failed',
        toolOutputText({
          error: {
            code,
            message: redactText(
              envelope.output ?? envelope.error?.message ?? '宿主执行失败。',
              500,
            ),
          },
          ...(envelope.hint ? { hint: redactText(envelope.hint, 500) } : {}),
        }),
        redactText(envelope.output ?? '宿主执行失败', 200),
      );
    }
    if (result.state === 'succeeded') {
      // browser_push delivers a webpage card into the conversation
      // (not a fullscreen takeover): persist it as a segment at this
      // point of the reply and stream it live.
      if (
        displayName === 'browser_push' &&
        payload &&
        typeof payload.url === 'string' &&
        /^https?:\/\//i.test(payload.url)
      ) {
        const card = {
          type: 'webpage',
          url: payload.url.slice(0, 2000),
          ...(typeof payload.title === 'string' && payload.title
            ? { title: payload.title.slice(0, 300) }
            : {}),
          ...(typeof payload.message === 'string' && payload.message
            ? { message: payload.message.slice(0, 300) }
            : {}),
          // Real page preview from the host (720-wide JPEG base64,
          // 2.7.16); fallback cards have none and render a
          // placeholder instead of a fake/stale image.
          ...(typeof payload.thumbnail === 'string' &&
          payload.thumbnail.length <= 262_144 &&
          /^[A-Za-z0-9+/]+={0,2}$/.test(payload.thumbnail)
            ? { thumbnail: payload.thumbnail }
            : {}),
        };
        segments.push(card);
        sendEvent('webpage_card', card);
        if (args?.assist === true)
          browserAssist = {
            url: card.url,
            title: card.title ?? '',
            message: card.message ?? '',
          };
      }
      // Screenshot payload: pull the image out of the text output
      // (see pendingToolImages) and leave a pointer in its place.
      // Bounded + strict base64 so a hostile/buggy tool cannot push
      // arbitrary megabytes into the vision channel.
      if (
        payload &&
        typeof payload.image === 'string' &&
        payload.image.length >= 100 &&
        payload.image.length <= 2_800_000 &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(payload.image) &&
        (payload.format === 'jpeg' || payload.format === 'png' || !payload.format)
      ) {
        pendingToolImages.push({
          mime: payload.format === 'png' ? 'image/png' : 'image/jpeg',
          dataBase64: payload.image,
          tool: displayName,
          width: payload.width,
          height: payload.height,
          originalWidth: payload.originalWidth,
          originalHeight: payload.originalHeight,
          scaleX: payload.imageToScreenScaleX,
          scaleY: payload.imageToScreenScaleY,
        });
        const { image: _dropped, ...rest } = payload;
        const stripped = envelope
          ? { ...envelope, value: { ...rest, image: '[截图已作为图片附在下一条消息]' } }
          : { ...rest, image: '[截图已作为图片附在下一条消息]' };
        return finish(
          'succeeded',
          toolOutputText(stripped),
          resultSummary(displayName, payload, 'succeeded'),
        );
      }
      // browser_push: the model only needs the human sentence.
      // The raw envelope carries internal codes, bridge state and
      // now a base64 thumbnail — all of which used to leak into
      // the reply verbatim (or burn context).
      if (displayName === 'browser_push') {
        return finish(
          'succeeded',
          typeof envelope?.output === 'string' && envelope.output
            ? envelope.output
            : '网页卡片已推送到对话，用户点卡片默认用内建浏览器打开，不要重复推送。',
          resultSummary(displayName, payload ?? value, 'succeeded'),
        );
      }
      return finish(
        'succeeded',
        toolOutputText(value),
        resultSummary(displayName, payload ?? value, 'succeeded'),
      );
    }
    const error = result.error ?? {
      code: 'TOOL_EXECUTION_FAILED',
      message: '工具未取得有效结果。',
    };
    const status = error.code === 'TOOL_TIMEOUT' ? 'timeout' : 'failed';
    return finish(
      status,
      toolOutputText({
        error: { code: error.code, message: redactText(error.message ?? '工具执行失败。', 500) },
        ...(value !== undefined ? { result: value } : {}),
      }),
      redactText(error.message ?? '工具执行失败', 200),
    );
  }

  // Inject queued appends as the LAST user message(s) of the next
  // round and record a breakpoint segment at the exact point they
  // arrived, so the bubble renders inside the reply there. The
  // header demands a visible reaction: a bare 纠偏 note after tool
  // outputs was easy for the model to silently absorb (user saw
  // "没收到追加内容" while the note claimed it had been seen).
  const injectAppends = (appends) => {
    for (const append of appends) {
      // Hidden system-to-model notes (browser takeover/handover):
      // injected verbatim, no breakpoint bubble in the reply.
      messages.push({
        role: 'user',
        content: append.hidden
          ? append.content
          : `[用户在你生成中追加了消息，断点插入。必须在后续回复中明确回应或执行这条追加，不要当作没看到，也不要只继续原任务]\n${append.content}`,
        ...(append.images?.length ? { images: append.images } : {}),
      });
      if (append.id && !append.hidden)
        segments.push({
          type: 'append',
          messageId: append.id,
          text: append.text ?? append.content,
          ...(append.attachments?.length ? { attachments: append.attachments } : {}),
        });
    }
    onAppendInjected?.(appends);
  };

  try {
    // maxRounds bounds tool-execution rounds (null = unlimited); one
    // extra model round is allowed afterwards so the model can answer
    // from the last outputs. Repeat/failure streaks stop runaway loops
    // well before any numeric cap.
    for (let step = 1; ; step += 1) {
      if (signal?.aborted) throw stoppedError();
      if (!wrapUpHinted && maxRounds !== null && maxRounds - (step - 1) <= 3 && step > 1) {
        wrapUpHinted = true;
        messages.push({
          role: 'system',
          content: `工具调用轮次接近上限（上限 ${maxRounds} 轮，还剩 ${Math.max(maxRounds - (step - 1), 0)} 轮）。请尽快收尾：优先用已有结果直接回答，不要再做可有可无的调用。`,
        });
      }
      // Drain LAST so the append is the final user message the model
      // reads this round, never buried under a system hint.
      if (drainAppend && step > 1) {
        const appends = await drainAppend();
        if (appends?.length) injectAppends(appends);
      }
      const reply = await callModel();
      const calls = Array.isArray(reply.toolCalls) ? reply.toolCalls : [];
      if (!calls.length || toolsFallback) {
        // Pure-text finish: appends queued during streaming still get
        // seen — continue with another round rather than ending.
        if (drainAppend && !signal?.aborted) {
          const appends = await drainAppend();
          if (appends?.length) {
            messages.push({ role: 'assistant', content: reply.roundText ?? '' });
            injectAppends(appends);
            continue;
          }
        }
        break;
      }
      if (maxRounds !== null && step > maxRounds) {
        emitDelta(
          `${content && !content.endsWith('\n') ? '\n\n' : ''}[已达到工具调用轮次上限（${maxRounds} 轮），已停止继续调用工具。]`,
        );
        break;
      }
      messages.push({
        role: 'assistant',
        content: reply.roundText ?? '',
        toolCalls: calls.map((call) => ({
          id: call.id,
          name: call.name,
          arguments: call.arguments || '{}',
        })),
      });
      for (const call of calls) messages.push(await executeCall(call));
      if (pendingToolImages.length) {
        const shots = pendingToolImages.splice(0);
        const notes = shots.map((shot) => {
          const size = shot.width && shot.height ? `图片 ${shot.width}x${shot.height}` : '截图';
          const original =
            shot.originalWidth &&
            shot.originalHeight &&
            (shot.originalWidth !== shot.width || shot.originalHeight !== shot.height)
              ? `，原屏 ${shot.originalWidth}x${shot.originalHeight}，图上坐标乘 ` +
                `${shot.scaleX ?? '?'} / ${shot.scaleY ?? '?'} 换算为屏幕坐标`
              : '，坐标即屏幕像素';
          return `[工具截图 ${shot.tool}：${size}${original}。直接看图判断，不要说看不到图]`;
        });
        messages.push({
          role: 'user',
          content: notes.join('\n'),
          images: shots.map(({ mime, dataBase64 }) => ({ mime, dataBase64 })),
        });
      }
      if (browserAssist) {
        // Assist requested: stop working and hand the page to the
        // user. The caller runs the 3-minute takeover countdown;
        // handover (or expiry) wakes a fresh turn. Say so visibly
        // so the user knows the clock is running.
        const ask = browserAssist.message
          ? `需要你协助一下：${browserAssist.message}`
          : '需要你协助一下：请点开上面的网页卡片接管浏览器操作。';
        emitDelta(
          `${content && !content.endsWith('\n') ? '\n\n' : ''}${ask}\n（我先停下等你，3 分钟内没接手我就自己继续。）`,
        );
        break;
      }
      if (repeatStreak >= REPEAT_STOP_STREAK) {
        emitDelta(
          `${content && !content.endsWith('\n') ? '\n\n' : ''}[检测到同一工具以相同参数连续调用 ${repeatStreak} 次，疑似循环，已停止继续调用工具。]`,
        );
        break;
      }
      if (failureStreak >= FAILURE_STOP_STREAK) {
        emitDelta(
          `${content && !content.endsWith('\n') ? '\n\n' : ''}[工具连续失败 ${failureStreak} 次，已停止继续调用工具。请检查报错后换一种方式或直接说明。]`,
        );
        break;
      }
      if (repeatStreak >= REPEAT_WARN_STREAK && !repeatWarned) {
        repeatWarned = true;
        messages.push({
          role: 'system',
          content:
            '你已用相同参数连续调用同一工具多次。不要再原样重试：换参数、换工具，或用已有结果直接回答；继续原样调用会被判定为循环并停止。',
        });
      }
      if (failureStreak >= FAILURE_WARN_STREAK && !failureWarned) {
        failureWarned = true;
        messages.push({
          role: 'system',
          content: `工具已连续失败 ${failureStreak} 次。先看清报错原因再决定下一步，不要盲目重试；继续失败会被停止。`,
        });
      }
    }
  } catch (error) {
    error.partialContent = content;
    error.toolSteps = toolSteps;
    error.toolMs = toolMs;
    error.toolStepDetails = toolStepDetails;
    error.segments = segments;
    error.usage = usageSeen ? usage : null;
    error.model = replyModel;
    if (toolsFallback) error.toolsFallback = true;
    if (mediaFallback) error.mediaFallback = true;
    throw error;
  }

  return {
    content,
    model: replyModel,
    usage: usageSeen ? usage : null,
    toolSteps,
    toolMs,
    toolStepDetails,
    segments,
    ...(browserAssist ? { browserAssist } : {}),
    toolsFallback,
    mediaFallback,
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}
