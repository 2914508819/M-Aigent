import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyRollingSummary,
  normalizeRollingState,
  splitRounds,
  undoRollingSegment,
} from '../apps/server/context-compaction.mjs';

// 3.3.8: rolling summary. Every 10 rounds (or >30k unsummarised
// chars) the rounds before the recent 6 verbatim rounds become a
// four-section segment; originals are never deleted, failure keeps
// the chunk verbatim and says so.

const history = (rounds, chars = 100) => {
  const messages = [{ role: 'system', content: '系统提示' }];
  for (let i = 1; i <= rounds; i += 1) {
    messages.push({ role: 'user', content: `第${i}问 ` + '问'.repeat(chars) });
    messages.push({ role: 'assistant', content: `第${i}答 ` + '答'.repeat(chars) });
  }
  return messages;
};

const fakeSummarize = async (transcript, prompt) => {
  assert.match(prompt, /【决定】/);
  const range = /第 (\d+)–(\d+) 轮/.exec(transcript);
  return `【决定】第${range[1]}-${range[2]}轮的决定\n【事实】无\n【待办/未验证】无\n【纠正】无`;
};

test('满 16 轮触发第一段：总结 1–10 轮，最近 6 轮原文', async () => {
  const { messages, state, report } = await applyRollingSummary(history(16), {
    summarize: fakeSummarize,
    state: null,
  });
  assert.equal(report.newSegments.length, 1);
  assert.equal(report.newSegments[0].fromRound, 1);
  assert.equal(report.newSegments[0].toRound, 10);
  assert.equal(state.throughRound, 10);
  // system + summary + rounds 11..16 verbatim (12 messages)
  assert.equal(messages.length, 1 + 1 + 12);
  assert.match(messages[1].content, /滚动摘要/);
  assert.match(messages[1].content, /第 1–10 轮/);
  assert.match(messages[2].content, /^第11问/);
  assert.ok(report.afterChars < report.beforeChars);
});

test('未满触发条件不总结；已有段直接套用', async () => {
  const first = await applyRollingSummary(history(16), {
    summarize: fakeSummarize,
    state: null,
  });
  const second = await applyRollingSummary(history(20), {
    summarize: fakeSummarize,
    state: first.state,
  });
  assert.equal(second.report.newSegments.length, 0);
  assert.equal(second.report.throughRound, 10);
  assert.match(second.messages[1].content, /第 1–10 轮/);
  assert.match(second.messages[2].content, /^第11问/);
});

test('连聊 26 轮出现第二段 11–20', async () => {
  const first = await applyRollingSummary(history(16), {
    summarize: fakeSummarize,
    state: null,
  });
  const second = await applyRollingSummary(history(26), {
    summarize: fakeSummarize,
    state: first.state,
  });
  assert.equal(second.report.newSegments.length, 1);
  assert.equal(second.report.newSegments[0].fromRound, 11);
  assert.equal(second.report.newSegments[0].toRound, 20);
  assert.equal(second.state.segments.length, 2);
});

test('体量触发：未摘要超 3 万字提前压', async () => {
  // 8 rounds x ~5000 chars: compressible rounds 1-2 only, but the
  // pending compressible text exceeds a small trigger.
  const { report } = await applyRollingSummary(history(8, 2_600), {
    summarize: fakeSummarize,
    state: null,
    triggerChars: 5_000,
  });
  assert.equal(report.newSegments.length, 1);
  assert.equal(report.newSegments[0].toRound, 2);
});

test('摘要失败如实降级：本轮带原文，不丢不假', async () => {
  const input = history(16);
  const { messages, state, report } = await applyRollingSummary(input, {
    summarize: async () => {
      throw new Error('模型报错');
    },
    state: null,
  });
  assert.equal(report.degraded, true);
  assert.equal(report.newSegments.length, 0);
  assert.equal(state.segments.length, 0);
  assert.deepEqual(messages, input);
});

test('撤销最后一段：原文下轮回来', async () => {
  const first = await applyRollingSummary(history(16), {
    summarize: fakeSummarize,
    state: null,
  });
  const { state, removed } = undoRollingSegment(first.state);
  assert.equal(removed.toRound, 10);
  assert.equal(state.throughRound, 0);
  const again = await applyRollingSummary(history(16), {
    summarize: fakeSummarize,
    state,
  });
  // Re-summarises (trigger still holds) — undo is not a ban.
  assert.equal(again.report.newSegments.length, 1);
});

test('状态链断裂只认连续段；轮次切分正确', () => {
  const state = normalizeRollingState({
    segments: [
      { fromRound: 1, toRound: 10, text: 'a' },
      { fromRound: 15, toRound: 20, text: 'b' },
    ],
  });
  assert.equal(state.segments.length, 1);
  assert.equal(state.throughRound, 10);
  const rounds = splitRounds([
    { role: 'user', content: 'a' },
    { role: 'assistant', content: 'b' },
    { role: 'tool', content: 'c' },
    { role: 'user', content: 'd' },
  ]);
  assert.equal(rounds.length, 2);
  assert.equal(rounds[0].messages.length, 3);
});
