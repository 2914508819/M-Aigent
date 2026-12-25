import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { applyRollingSummary, normalizeRollingState } from '../apps/server/context-compaction.mjs';

const history = (rounds) =>
  Array.from({ length: rounds }, (_, i) => [
    { role: 'user', content: `问题${i + 1} ${'x'.repeat(50)}` },
    { role: 'assistant', content: `回答${i + 1}` },
  ]).flat();

test('摘要失败记录 lastFailure，冷却内不再调用摘要模型也不再 degraded', async () => {
  let calls = 0;
  const failing = async () => {
    calls += 1;
    throw new Error('直连模型请求失败（HTTP 503）：Billing service temporarily unavailable');
  };
  const first = await applyRollingSummary(history(16), {
    summarize: failing,
    state: null,
    now: 1_000_000,
  });
  assert.equal(calls, 1);
  assert.equal(first.report.degraded, true);
  assert.match(first.report.error, /503/);
  assert.equal(first.state.lastFailure.count, 1);
  assert.equal(first.state.lastFailure.at, 1_000_000);

  // Next round inside cooldown: no upstream call, no degraded hint.
  const second = await applyRollingSummary(history(17), {
    summarize: failing,
    state: first.state,
    now: 1_000_000 + 60_000,
  });
  assert.equal(calls, 1);
  assert.equal(second.report.degraded, false);
  assert.equal(second.report.summaryCooldown, true);
  assert.equal(second.messages.length, history(17).length);

  // After cooldown: one retry; success clears lastFailure.
  const third = await applyRollingSummary(history(17), {
    summarize: async () => '【决定】无',
    state: second.state,
    now: 1_000_000 + 6 * 60_000,
  });
  assert.equal(third.report.newSegments.length, 1);
  assert.equal(third.state.lastFailure, undefined);
});

test('normalizeRollingState 保留合法 lastFailure，丢弃非法', () => {
  const ok = normalizeRollingState({
    segments: [],
    lastFailure: { at: 123, message: 'HTTP 503', count: 3 },
  });
  assert.deepEqual(ok.lastFailure, { at: 123, message: 'HTTP 503', count: 3 });
  const bad = normalizeRollingState({ segments: [], lastFailure: { at: 'x' } });
  assert.equal(bad.lastFailure, undefined);
});

test('摘要走流式路径且失败熔断（源码钉）', async () => {
  const loop = await readFile(new URL('../apps/server/agent-loop.mjs', import.meta.url), 'utf8');
  const summarizeAt = loop.indexOf('const summarize = async');
  const streamAt = loop.indexOf('modelGateway.chatStream', summarizeAt);
  const chatAt = loop.indexOf('modelGateway.chat(', summarizeAt);
  assert.ok(streamAt > 0 && chatAt > streamAt, 'chatStream 必须排在 chat 之前');
  assert.match(loop, /summaryFailure/);
  assert.match(loop, /5 分钟内不再重试/);
  const app = await readFile(new URL('../apps/server/app.mjs', import.meta.url), 'utf8');
  assert.match(app, /summaryFailure/);
});

test('版本钉 3.4.9 / 349', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '3.4.9');
  const gradle = await readFile(
    new URL('../android/app/build.gradle.kts', import.meta.url),
    'utf8',
  );
  assert.match(gradle, /versionCode = 349/);
  assert.match(gradle, /versionName = "3.4.9"/);
});
