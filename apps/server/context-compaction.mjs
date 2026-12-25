// Context compaction (3.3.7): keep long conversations sendable.
//
// Two layers, both operate only on the copy sent to the model — the
// stored conversation is never rewritten, so nothing is lost:
//   1. Tool-output compression (Headroom-style, deterministic, no LLM):
//      old oversized tool outputs keep head+tail with an explicit
//      omission marker; the most recent tool outputs stay whole.
//   2. History summarisation: when the estimated history size crosses
//      the threshold, older turns are replaced (in the sent copy) by a
//      model-written summary plus the most recent turns verbatim.
//      If summarisation fails, we degrade honestly: tool-compressed
//      history with an explicit notice to the model and a visible
//      status event — never a fabricated summary, never a silent drop.
//
// Thresholds are constants with env overrides (MAIGENT_COMPACT_*).

const envInt = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
};

export const COMPACTION = Object.freeze({
  // Estimated chars of non-system history that trigger summarisation.
  get thresholdChars() {
    return envInt('MAIGENT_COMPACT_THRESHOLD_CHARS', 160_000);
  },
  // Recent messages always sent verbatim after a summary.
  get keepRecentMessages() {
    return envInt('MAIGENT_COMPACT_KEEP_RECENT', 12);
  },
  // Most recent tool outputs kept whole; older ones are compressed.
  get keepRecentToolOutputs() {
    return envInt('MAIGENT_COMPACT_KEEP_TOOL_OUTPUTS', 4);
  },
  // Old tool output longer than this gets head+tail compression.
  get toolOutputMaxChars() {
    return envInt('MAIGENT_COMPACT_TOOL_MAX_CHARS', 6_000);
  },
  toolHeadChars: 4_000,
  toolTailChars: 1_500,
  // Cap on the transcript fed to the summariser, and on its output.
  summaryInputMaxChars: 120_000,
  summaryMaxChars: 8_000,
});

export function estimateMessageChars(message) {
  let chars = typeof message?.content === 'string' ? message.content.length : 0;
  if (message?.toolCalls?.length) {
    try {
      chars += JSON.stringify(message.toolCalls).length;
    } catch {
      chars += 1_000;
    }
  }
  // Images ride as base64; count a fixed per-image cost instead of the
  // raw payload so a photo does not alone trigger summarisation.
  if (message?.images?.length) chars += message.images.length * 4_000;
  return chars;
}

export const estimateHistoryChars = (messages) =>
  messages.reduce((total, message) => total + estimateMessageChars(message), 0);

/** Head+tail compression with an explicit omission marker. */
export function compressToolOutputText(text, options = {}) {
  const maxChars = options.maxChars ?? COMPACTION.toolOutputMaxChars;
  if (typeof text !== 'string' || text.length <= maxChars) return text;
  const head = options.headChars ?? COMPACTION.toolHeadChars;
  const tail = options.tailChars ?? COMPACTION.toolTailChars;
  const omitted = text.length - head - tail;
  if (omitted <= 0) return text;
  return (
    `${text.slice(0, head)}\n` +
    `[工具输出已压缩：省略中间 ${omitted} 字，原文保存在对话记录中，需要时可重新读取]\n` +
    text.slice(text.length - tail)
  );
}

/**
 * Compress old tool outputs in a sent-copy of the history. The most
 * recent `keepRecent` tool outputs stay whole. Input is not mutated.
 * Returns { messages, compressedCount, savedChars }.
 */
export function compactToolOutputs(messages, options = {}) {
  const keepRecent = options.keepRecent ?? COMPACTION.keepRecentToolOutputs;
  const toolIndexes = [];
  messages.forEach((message, index) => {
    if (message.role === 'tool') toolIndexes.push(index);
  });
  const compressible = new Set(toolIndexes.slice(0, Math.max(0, toolIndexes.length - keepRecent)));
  let compressedCount = 0;
  let savedChars = 0;
  const next = messages.map((message, index) => {
    if (!compressible.has(index) || typeof message.content !== 'string') return message;
    const compressed = compressToolOutputText(message.content, options);
    if (compressed === message.content) return message;
    compressedCount += 1;
    savedChars += message.content.length - compressed.length;
    return { ...message, content: compressed };
  });
  return { messages: next, compressedCount, savedChars };
}

/**
 * Split history into leading system messages (persona/memory, always
 * kept), the older part eligible for summarisation, and the recent
 * part kept verbatim. The recent part starts at a user message when
 * possible so tool-call pairs are never split across the boundary.
 */
export function splitHistory(messages, keepRecent = COMPACTION.keepRecentMessages) {
  let systemEnd = 0;
  while (systemEnd < messages.length && messages[systemEnd].role === 'system') systemEnd += 1;
  const system = messages.slice(0, systemEnd);
  const body = messages.slice(systemEnd);
  if (body.length <= keepRecent) return { system, older: [], recent: body };
  let cut = body.length - keepRecent;
  // Walk back to a user message so recent never starts mid tool batch;
  // walk forward if that would swallow everything.
  while (cut > 0 && body[cut].role !== 'user') cut -= 1;
  if (cut === 0) {
    cut = body.length - keepRecent;
    while (cut < body.length && body[cut].role === 'tool') cut += 1;
  }
  return { system, older: body.slice(0, cut), recent: body.slice(cut) };
}

const ROLE_LABEL = { user: '用户', assistant: '助手', tool: '工具输出', system: '系统' };

/** Transcript for the summariser: tool outputs pre-compressed, capped. */
export function buildSummaryTranscript(older, maxChars = COMPACTION.summaryInputMaxChars) {
  const { messages } = compactToolOutputs(older, {
    keepRecent: 0,
    maxChars: 2_000,
    headChars: 1_200,
    tailChars: 500,
  });
  const lines = messages.map((message) => {
    const label = ROLE_LABEL[message.role] ?? message.role;
    const name = message.role === 'tool' && message.name ? `（${message.name}）` : '';
    const content = typeof message.content === 'string' ? message.content : '';
    const calls = message.toolCalls?.length
      ? `\n[调用工具：${message.toolCalls.map((call) => call.name).join('、')}]`
      : '';
    return `【${label}${name}】${content}${calls}`;
  });
  let transcript = lines.join('\n\n');
  if (transcript.length > maxChars) {
    // Keep both ends: the start holds the original goal, the end the
    // latest state before the recent window.
    const head = Math.floor(maxChars * 0.4);
    const tail = maxChars - head;
    transcript =
      `${transcript.slice(0, head)}\n` +
      `[摘要输入过长，省略中间 ${transcript.length - maxChars} 字]\n` +
      transcript.slice(transcript.length - tail);
  }
  return transcript;
}

export const SUMMARY_SYSTEM_PROMPT =
  '你是对话压缩器。把给定的旧对话压成一份中文摘要，供后续对话继续使用。' +
  '必须保留：用户的目标与偏好、已做的决定与约定、关键事实与数据（路径、版本、数字、名称）、' +
  '已完成与未完成的事项、失败过的尝试及原因。不要编造对话里没有的内容，不要回答对话里的问题，' +
  '只输出摘要正文，控制在 3000 字以内。';

export function summaryMessage(summary, olderCount) {
  return {
    role: 'system',
    content: `[上下文压缩] 以下是更早 ${olderCount} 条对话的摘要（原文保存在对话记录中，未删除）：\n${summary}`,
  };
}

/**
 * Honest degradation when summarisation is unavailable: send the
 * tool-compressed history. If even that exceeds the hard cap, keep the
 * newest messages that fit and say so explicitly to the model — the
 * drop is announced, never silent, and the stored record is intact.
 */
export function degradeHistory(system, body, options = {}) {
  const hardCap = options.hardCapChars ?? COMPACTION.thresholdChars * 2;
  const { messages: compressed, compressedCount } = compactToolOutputs(body, options);
  if (estimateHistoryChars(compressed) <= hardCap)
    return { messages: [...system, ...compressed], droppedCount: 0, compressedCount };
  const kept = [];
  let total = 0;
  for (let index = compressed.length - 1; index >= 0; index -= 1) {
    const chars = estimateMessageChars(compressed[index]);
    if (total + chars > hardCap && kept.length) break;
    kept.unshift(compressed[index]);
    total += chars;
  }
  // Never start mid tool batch.
  while (kept.length && kept[0].role === 'tool') kept.shift();
  const droppedCount = compressed.length - kept.length;
  const notice = {
    role: 'system',
    content:
      `[上下文提示] 对话过长且摘要生成失败，本次发送省略了最早的 ${droppedCount} 条消息` +
      '（原文保存在对话记录中，未删除）。如需其中细节，请向用户确认或查记忆。',
  };
  return { messages: [...system, notice, ...kept], droppedCount, compressedCount };
}

/**
 * Full pipeline. `summarize(transcript)` must return summary text or
 * throw. Returns { messages, report } where report describes what
 * happened for the status event / logs:
 *   { triggered, summarized, degraded, olderCount, compressedCount,
 *     beforeChars, afterChars, error? }
 */
export async function compactHistory(messages, { summarize, ...options } = {}) {
  const threshold = options.thresholdChars ?? COMPACTION.thresholdChars;
  const beforeChars = estimateHistoryChars(messages);
  const { system, older, recent } = splitHistory(messages, options.keepRecentMessages);
  const bodyChars = estimateHistoryChars([...older, ...recent]);
  if (!older.length || bodyChars <= threshold) {
    const { messages: next, compressedCount } = compactToolOutputs(messages, options);
    return {
      messages: next,
      report: {
        triggered: compressedCount > 0,
        summarized: false,
        degraded: false,
        olderCount: 0,
        compressedCount,
        beforeChars,
        afterChars: estimateHistoryChars(next),
      },
    };
  }
  try {
    if (typeof summarize !== 'function') throw new Error('无可用摘要模型');
    const transcript = buildSummaryTranscript(older);
    const raw = await summarize(transcript);
    const summary = String(raw ?? '')
      .trim()
      .slice(0, COMPACTION.summaryMaxChars);
    if (!summary) throw new Error('摘要为空');
    const { messages: recentNext, compressedCount } = compactToolOutputs(recent, options);
    const next = [...system, summaryMessage(summary, older.length), ...recentNext];
    return {
      messages: next,
      report: {
        triggered: true,
        summarized: true,
        degraded: false,
        olderCount: older.length,
        compressedCount,
        beforeChars,
        afterChars: estimateHistoryChars(next),
      },
    };
  } catch (error) {
    const degraded = degradeHistory(system, [...older, ...recent], options);
    return {
      messages: degraded.messages,
      report: {
        triggered: true,
        summarized: false,
        degraded: true,
        olderCount: older.length,
        compressedCount: degraded.compressedCount,
        droppedCount: degraded.droppedCount,
        beforeChars,
        afterChars: estimateHistoryChars(degraded.messages),
        error: String(error?.message ?? error).slice(0, 200),
      },
    };
  }
}

// ---------------------------------------------------------------------
// Rolling summary (3.3.8, 圆梦之书优化): summarise in small segments
// as the conversation grows instead of one big compaction at 160k.
// Every `everyRounds` rounds (or when unsummarised compressible text
// exceeds `triggerChars`), the rounds after the last segment and
// before the most recent `keepRecentRounds` verbatim rounds are
// summarised into a four-section segment （决定/事实/待办/纠正）.
// Segments persist per conversation (chat_metadata); originals are
// never deleted — a segment only replaces its rounds in the sent
// copy, and undoing drops the last segment so the next send carries
// the originals again. Summary failure degrades honestly: the chunk
// stays verbatim this round and the report says so.

export const ROLLING = Object.freeze({
  get everyRounds() {
    return envInt('MAIGENT_ROLLING_EVERY_ROUNDS', 10);
  },
  get keepRecentRounds() {
    return envInt('MAIGENT_ROLLING_KEEP_RECENT_ROUNDS', 6);
  },
  get triggerChars() {
    return envInt('MAIGENT_ROLLING_TRIGGER_CHARS', 30_000);
  },
  // Segment text budget; beyond it oldest segments merge into one
  // 远古摘要 keeping only 决定/事实.
  totalMaxChars: 12_000,
  segmentMaxChars: 4_000,
  // After a summariser failure (e.g. upstream 503 Billing), do not
  // retry on every following round: each retry is another doomed
  // upstream call before the real reply, and the hint spams. The
  // failure is persisted in the rolling state; rounds inside the
  // cooldown send verbatim silently, then one retry is allowed.
  failureCooldownMs: 5 * 60_000,
});

export const ROLLING_SUMMARY_SYSTEM_PROMPT =
  '你是对话滚动摘要器。把给定的一段对话（已标轮次范围）压成中文摘要，固定四栏，' +
  '没有内容的栏写「无」：\n' +
  '【决定】定了什么、谁定的。\n' +
  '【事实】版本号、路径、端口、提交号、数字、名称等可核对信息，照抄不改写。\n' +
  '【待办/未验证】写了没验、等谁拍板、未完成事项。\n' +
  '【纠正】本段推翻了前面什么结论；新结论覆盖旧的，并注明旧的作废。\n' +
  '工具输出只留结论和文件路径/命令结果要点，不抄日志原文。不要编造，不要回答对话里的问题，' +
  '只输出四栏正文，控制在 1500 字以内。';

export const ANCIENT_SUMMARY_SYSTEM_PROMPT =
  '你是对话摘要合并器。把给定的多段旧摘要合并成一段「远古摘要」，只保留两栏：\n' +
  '【决定】仍然有效的决定与约定（已被纠正推翻的不要保留）。\n' +
  '【事实】版本号、路径、端口、提交号等可核对信息，照抄不改写。\n' +
  '不要编造，只输出两栏正文，控制在 1500 字以内。';

/** Group body messages into rounds; a round starts at a user message. */
export function splitRounds(body) {
  const rounds = [];
  for (const message of body) {
    if (message.role === 'user' || !rounds.length)
      rounds.push({ round: rounds.length + 1, messages: [message] });
    else rounds[rounds.length - 1].messages.push(message);
  }
  return rounds;
}

export function normalizeRollingState(state) {
  const segments = Array.isArray(state?.segments)
    ? state.segments
        .filter(
          (segment) =>
            segment &&
            Number.isSafeInteger(segment.fromRound) &&
            Number.isSafeInteger(segment.toRound) &&
            segment.fromRound >= 1 &&
            segment.toRound >= segment.fromRound &&
            typeof segment.text === 'string' &&
            segment.text.trim(),
        )
        .map((segment) => ({
          fromRound: segment.fromRound,
          toRound: segment.toRound,
          text: segment.text.slice(0, ROLLING.segmentMaxChars * 2),
          ancient: segment.ancient === true,
          createdAt: typeof segment.createdAt === 'string' ? segment.createdAt : null,
        }))
        .sort((a, b) => a.fromRound - b.fromRound)
    : [];
  // Keep only a contiguous chain from round 1; a gap means the state
  // no longer matches this conversation, so stop at the gap rather
  // than silently skipping rounds.
  const chain = [];
  let through = 0;
  for (const segment of segments) {
    if (segment.fromRound !== through + 1) break;
    chain.push(segment);
    through = segment.toRound;
  }
  const lastFailure =
    state?.lastFailure &&
    Number.isFinite(state.lastFailure.at) &&
    state.lastFailure.at > 0
      ? {
          at: state.lastFailure.at,
          message: String(state.lastFailure.message ?? '').slice(0, 200),
          count: Number.isSafeInteger(state.lastFailure.count)
            ? Math.max(1, state.lastFailure.count)
            : 1,
        }
      : null;
  return {
    version: 1,
    segments: chain,
    throughRound: through,
    ...(lastFailure ? { lastFailure } : {}),
  };
}

export function rollingSummaryMessage(state) {
  const parts = state.segments.map(
    (segment) =>
      `【第 ${segment.fromRound}–${segment.toRound} 轮${segment.ancient ? ' · 远古摘要' : ''}】\n${segment.text}`,
  );
  return {
    role: 'system',
    content:
      '[滚动摘要] 以下是更早对话的分段摘要（原文保存在对话记录中，未删除；摘要与原文冲突时以原文为准）：\n' +
      parts.join('\n\n'),
  };
}

/**
 * Drop every segment covering rounds from `fromRound` on (3.4.2).
 * History edits/rollbacks/version switches change those rounds, so a
 * segment summarising them would feed the model stale content — and
 * when the edited round was the last summarised one, the summary
 * swallowed the new question entirely (kept body was empty).
 */
export function invalidateRollingFrom(state, fromRound) {
  const current = normalizeRollingState(state);
  const segments = current.segments.filter((segment) => segment.toRound < fromRound);
  return {
    state: {
      version: 1,
      segments,
      throughRound: segments.length ? segments[segments.length - 1].toRound : 0,
      ...(current.lastFailure ? { lastFailure: current.lastFailure } : {}),
    },
    invalidated: segments.length !== current.segments.length,
  };
}

/**
 * Apply + extend the rolling summary for one send.
 * `summarize(transcript, systemPrompt)` returns summary text or throws.
 * Returns { messages, state, report } — state is the (possibly new)
 * state to persist; report: { applied, newSegments:[{fromRound,
 * toRound,text}], degraded, ancientMerged, throughRound, totalRounds,
 * beforeChars, afterChars, error? }.
 */
export async function applyRollingSummary(messages, { summarize, state, ...options } = {}) {
  const everyRounds = options.everyRounds ?? ROLLING.everyRounds;
  const keepRecentRounds = options.keepRecentRounds ?? ROLLING.keepRecentRounds;
  const triggerChars = options.triggerChars ?? ROLLING.triggerChars;
  const beforeChars = estimateHistoryChars(messages);
  let systemEnd = 0;
  while (systemEnd < messages.length && messages[systemEnd].role === 'system') systemEnd += 1;
  const system = messages.slice(0, systemEnd);
  const body = messages.slice(systemEnd);
  const rounds = splitRounds(body);
  const totalRounds = rounds.length;
  // The final round is the question being answered: a segment must
  // never cover it. Edit/regenerate truncates history to that round,
  // and throughRound == totalRounds used to keep the segment and
  // send an empty kept body — the new question never reached the
  // model (3.4.2). Dropping here also covers any state/history
  // mismatch; report.invalidated tells the caller to persist.
  const invalidated = invalidateRollingFrom(state, Math.max(1, totalRounds));
  let current = totalRounds ? invalidated.state : normalizeRollingState(null);
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const cooldownMs = options.failureCooldownMs ?? ROLLING.failureCooldownMs;
  const inCooldown =
    current.lastFailure && cooldownMs > 0 && now - current.lastFailure.at < cooldownMs;
  const report = {
    applied: current.segments.length > 0,
    invalidated: invalidated.invalidated,
    newSegments: [],
    degraded: false,
    summaryCooldown: Boolean(inCooldown),
    ancientMerged: false,
    throughRound: current.throughRound,
    totalRounds,
    beforeChars,
    afterChars: beforeChars,
  };

  // Extend: summarise compressible chunks while a trigger holds.
  // Inside the failure cooldown, skip summarising entirely (verbatim
  // send, no hint spam); the first round after it retries once.
  for (; !inCooldown;) {
    const compressibleEnd = totalRounds - keepRecentRounds;
    const pending = rounds.filter(
      (entry) => entry.round > current.throughRound && entry.round <= compressibleEnd,
    );
    if (!pending.length) break;
    const pendingChars = estimateHistoryChars(pending.flatMap((entry) => entry.messages));
    if (pending.length < everyRounds && pendingChars <= triggerChars) break;
    const chunk = pending.slice(0, Math.max(1, everyRounds));
    const fromRound = chunk[0].round;
    const toRound = chunk[chunk.length - 1].round;
    try {
      if (typeof summarize !== 'function') throw new Error('无可用摘要模型');
      const transcript =
        `（本段为第 ${fromRound}–${toRound} 轮）\n` +
        buildSummaryTranscript(chunk.flatMap((entry) => entry.messages));
      const raw = await summarize(transcript, ROLLING_SUMMARY_SYSTEM_PROMPT);
      const text = String(raw ?? '')
        .trim()
        .slice(0, ROLLING.segmentMaxChars);
      if (!text) throw new Error('摘要为空');
      const segment = {
        fromRound,
        toRound,
        text,
        ancient: false,
        createdAt: new Date().toISOString(),
      };
      current = {
        version: 1,
        segments: [...current.segments, segment],
        throughRound: toRound,
      };
      report.newSegments.push({ fromRound, toRound, text });
    } catch (error) {
      // Honest degrade: chunk stays verbatim this round. Record the
      // failure so following rounds cool down instead of retrying a
      // doomed upstream call (and re-hinting) every round.
      report.degraded = true;
      report.error = String(error?.message ?? error).slice(0, 200);
      current = {
        ...current,
        lastFailure: {
          at: now,
          message: report.error,
          count: (current.lastFailure?.count ?? 0) + 1,
        },
      };
      break;
    }
  }

  // Merge oldest segments into a 远古摘要 when the total grows past
  // budget. Failure keeps the segments as they are — nothing lost.
  const totalSegmentChars = current.segments.reduce((sum, s) => sum + s.text.length, 0);
  if (!inCooldown && totalSegmentChars > ROLLING.totalMaxChars && current.segments.length > 2) {
    const mergeCount = current.segments.length - 1;
    const merging = current.segments.slice(0, mergeCount);
    try {
      if (typeof summarize !== 'function') throw new Error('无可用摘要模型');
      const transcript = merging
        .map((s) => `【第 ${s.fromRound}–${s.toRound} 轮】\n${s.text}`)
        .join('\n\n');
      const raw = await summarize(transcript, ANCIENT_SUMMARY_SYSTEM_PROMPT);
      const text = String(raw ?? '')
        .trim()
        .slice(0, ROLLING.segmentMaxChars);
      if (!text) throw new Error('摘要为空');
      current = {
        version: 1,
        segments: [
          {
            fromRound: merging[0].fromRound,
            toRound: merging[merging.length - 1].toRound,
            text,
            ancient: true,
            createdAt: new Date().toISOString(),
          },
          ...current.segments.slice(mergeCount),
        ],
        throughRound: current.throughRound,
      };
      report.ancientMerged = true;
    } catch (error) {
      report.ancientError = String(error?.message ?? error).slice(0, 200);
    }
  }

  const keptBody = rounds
    .filter((entry) => entry.round > current.throughRound)
    .flatMap((entry) => entry.messages);
  const next = current.segments.length
    ? [...system, rollingSummaryMessage(current), ...keptBody]
    : [...system, ...keptBody];
  report.applied = current.segments.length > 0;
  report.throughRound = current.throughRound;
  report.afterChars = estimateHistoryChars(next);
  return { messages: next, state: current, report };
}

/** Undo: drop the last segment; its rounds return verbatim next send. */
export function undoRollingSegment(state) {
  const current = normalizeRollingState(state);
  if (!current.segments.length) return { state: current, removed: null };
  const removed = current.segments[current.segments.length - 1];
  const segments = current.segments.slice(0, -1);
  return {
    state: {
      version: 1,
      segments,
      throughRound: segments.length ? segments[segments.length - 1].toRound : 0,
      ...(current.lastFailure ? { lastFailure: current.lastFailure } : {}),
    },
    removed,
  };
}
