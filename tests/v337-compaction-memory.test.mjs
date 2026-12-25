import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  compactHistory,
  compactToolOutputs,
  compressToolOutputText,
} from '../apps/server/context-compaction.mjs';
import { PersonaMemoryStore } from '../apps/core/persona-memory.mjs';
import { runAgentLoop } from '../apps/server/agent-loop.mjs';

// 3.3.7: memory module + context compaction. Stored history is never
// rewritten; only the copy sent to the model is compressed, and every
// omission is announced in-band.

const toolMsg = (id, chars) => ({
  role: 'tool',
  toolCallId: id,
  name: 'file_read',
  content: `HEAD-${id}-` + 'x'.repeat(chars) + `-TAIL-${id}`,
});

test('工具输出压缩：旧的压头尾保留、最近的不压、原文不丢', () => {
  const messages = [
    { role: 'user', content: '开始' },
    toolMsg('a', 20_000),
    toolMsg('b', 20_000),
    toolMsg('c', 20_000),
    toolMsg('d', 20_000),
    toolMsg('e', 20_000),
    toolMsg('f', 20_000),
  ];
  const original = messages.map((m) => m.content);
  const { messages: next, compressedCount, savedChars } = compactToolOutputs(messages);
  // Default keepRecent=4: a,b compressed; c..f whole.
  assert.equal(compressedCount, 2);
  assert.ok(savedChars > 20_000);
  assert.match(next[1].content, /^HEAD-a-/);
  assert.match(next[1].content, /工具输出已压缩：省略中间 \d+ 字/);
  assert.match(next[1].content, /-TAIL-a$/);
  assert.equal(next[6].content, original[6]);
  // Input untouched: the stored record keeps the full text.
  assert.deepEqual(
    messages.map((m) => m.content),
    original,
  );
  // Short output passes through unchanged.
  assert.equal(compressToolOutputText('短输出'), '短输出');
});

const longHistory = (turns = 30, chars = 4_000) => {
  const messages = [{ role: 'system', content: '系统提示' }];
  for (let i = 0; i < turns; i += 1) {
    messages.push({ role: 'user', content: `第${i}问 ` + '问'.repeat(chars) });
    messages.push({ role: 'assistant', content: `第${i}答 ` + '答'.repeat(chars) });
  }
  messages.push({ role: 'user', content: '最新问题' });
  return messages;
};

test('超阈值触发摘要组装：摘要+最近几轮，系统提示保留', async () => {
  const history = longHistory();
  let transcriptSeen = '';
  const { messages, report } = await compactHistory(history, {
    thresholdChars: 50_000,
    keepRecentMessages: 6,
    summarize: async (transcript) => {
      transcriptSeen = transcript;
      return '摘要正文：目标与决定都在这里';
    },
  });
  assert.equal(report.summarized, true);
  assert.equal(report.degraded, false);
  assert.ok(report.olderCount > 40);
  assert.ok(report.afterChars < report.beforeChars / 3);
  assert.equal(messages[0].content, '系统提示');
  assert.match(messages[1].content, /上下文压缩/);
  assert.match(messages[1].content, /摘要正文/);
  assert.match(messages[1].content, /原文保存在对话记录中，未删除/);
  assert.equal(messages.at(-1).content, '最新问题');
  // Recent window starts at a user turn, never mid tool batch.
  assert.equal(messages[2].role, 'user');
  assert.match(transcriptSeen, /第0问/);
  // Stored history untouched.
  assert.equal(history.length, 62);
});

test('未超阈值不摘要、不调摘要模型', async () => {
  let called = false;
  const { messages, report } = await compactHistory(
    [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '好' },
    ],
    {
      summarize: async () => {
        called = true;
        return 'x';
      },
    },
  );
  assert.equal(called, false);
  assert.equal(report.triggered, false);
  assert.equal(messages.length, 2);
});

test('摘要失败如实降级：不造假摘要、省略有明示、原文不丢', async () => {
  const history = longHistory(30, 8_000);
  const { messages, report } = await compactHistory(history, {
    thresholdChars: 50_000,
    keepRecentMessages: 6,
    summarize: async () => {
      throw new Error('上游 503');
    },
  });
  assert.equal(report.summarized, false);
  assert.equal(report.degraded, true);
  assert.match(report.error, /503/);
  assert.ok(
    !messages.some(
      (m) =>
        /上下文压缩.*摘要/.test(m.content) && m.role === 'system' && /条对话的摘要/.test(m.content),
    ),
  );
  // Hard cap exceeded -> oldest omitted WITH an explicit notice.
  assert.ok(report.droppedCount > 0);
  assert.match(messages[1].content, /摘要生成失败/);
  assert.match(messages[1].content, /原文保存在对话记录中，未删除/);
  assert.equal(messages.at(-1).content, '最新问题');
  assert.equal(history.length, 62);
});

test('摘要失败但体量可控：整段工具压缩后发送，不丢轮次', async () => {
  const history = [{ role: 'system', content: 's' }];
  for (let i = 0; i < 10; i += 1) {
    history.push({ role: 'user', content: `问${i}` });
    history.push(toolMsg(`t${i}`, 9_000));
  }
  history.push({ role: 'user', content: '最新' });
  const { messages, report } = await compactHistory(history, {
    thresholdChars: 20_000,
    keepRecentMessages: 4,
    summarize: async () => '',
  });
  assert.equal(report.degraded, true);
  assert.equal(report.droppedCount, 0);
  assert.equal(messages.length, history.length);
  assert.ok(report.compressedCount > 0);
});

test('记忆写入+检索命中：多词中文检索、去重、召回注入', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-v337-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const store = new PersonaMemoryStore({
    dataDirectory: temporary,
    resolveProjectDirectory: async () => path.join(temporary, 'project'),
  });
  await store.appendMemory('global', 'root', '主人喜欢简体中文回复');
  await store.appendMemory('global', 'root', '香港服务器续费每年109.8元');
  const dup = await store.appendMemory('global', 'root', '主人喜欢简体中文回复');
  assert.equal(dup.deduped, true);
  const content = await readFile(path.join(temporary, 'MEMORY.md'), 'utf8');
  assert.equal(content.match(/简体中文/g).length, 1);

  // Multi-token Chinese query hits the right line, ranked first.
  const hits = await store.search('服务器 续费多少钱', 'root');
  assert.ok(hits.length >= 1);
  assert.match(hits[0].text, /香港服务器续费/);
  assert.equal(hits[0].kind, 'memory');

  // Oversized memory: head+tail kept, relevant line recalled by query.
  const filler = Array.from(
    { length: 400 },
    (_, i) => `- 填充记忆第${i}条 ` + '填'.repeat(40),
  ).join('\n');
  await store.write('global', 'memory', 'root', `- 最早的记忆甲\n${filler}\n- 主人的猫叫团团\n`);
  const context = await store.contextMessages('root', '团团最近怎么样');
  const joined = context.map((m) => m.content).join('\n');
  assert.match(joined, /最早的记忆甲/);
  assert.match(joined, /中间已省略/);
  assert.match(joined, /相关记忆/);
  assert.match(joined, /主人的猫叫团团/);
});

test('agent-loop 集成：长历史先摘要再答，事件可见', async () => {
  const calls = [];
  const events = [];
  const modelGateway = {
    async chat(input) {
      calls.push(input.messages);
      const isSummary = /对话压缩器|滚动摘要器|摘要合并器/.test(input.messages[0].content);
      return { model: 'fake/m', content: isSummary ? '旧对话摘要' : '最终回复' };
    },
  };
  const capabilities = {
    getToolSettings: async () => ({ permissionMode: 'off', inferenceChannel: 'direct' }),
    agentConfig: { maxSteps: 5, approvalTimeoutMs: 1000 },
    toolCatalog: async () => [],
  };
  const reply = await runAgentLoop({
    modelGateway,
    capabilities,
    approvals: null,
    conversationId: 'c1',
    history: longHistory(20, 3_000),
    model: 'fake/m',
    toolsEnabled: false,
    sendEvent: (event, data) => events.push([event, data]),
    onDelta: () => {},
    onReasoning: () => {},
    compactionOptions: { thresholdChars: 30_000, keepRecentMessages: 4 },
  });
  assert.equal(reply.content, '最终回复');
  // 3.3.8 rolling summary segments run before the threshold
  // compaction, so several summary calls precede the final reply.
  assert.ok(calls.length >= 2);
  const lastCall = calls[calls.length - 1];
  assert.match(lastCall.map((m) => m.content).join('\n'), /旧对话摘要|滚动摘要/);
  assert.equal(lastCall.at(-1).content, '最新问题');
  const compacted = events.find(([event]) => event === 'context_compacted');
  assert.ok(compacted);
  assert.equal(compacted[1].summarized, true);
  assert.match(compacted[1].message, /已总结|上下文已压缩/);
});
