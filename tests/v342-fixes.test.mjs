import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AttachmentStore } from '../apps/server/attachments.mjs';
import { ChatStore } from '../apps/server/chat-store.mjs';
import {
  applyRollingSummary,
  invalidateRollingFrom,
} from '../apps/server/context-compaction.mjs';
import { splitBubbleParts, splitMessageBubbles } from '../apps/web/src/message-bubbles.ts';
import { ROOT_CONVERSATION_ID } from '../apps/shared/chat-contract.mjs';

// 3.4.2: JSON attachment body overwritten by its sidecar; rolling
// summary swallowing an edited last-summarised round; watchdog A/B
// fallback deadline; status titles + chat render caches.

test('附件：.json/.JSON/.txt/.tar.gz 原文逐字节往返，分支与清理互不影响', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-v342-att-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const store = new AttachmentStore(temporary);
  const cases = [
    ['a.json', Buffer.from('{"原文":true,"n":1}')],
    ['b.JSON', Buffer.from('[1,2,3]')],
    ['c.txt', Buffer.from('纯文本')],
    ['d.tar.gz', Buffer.from([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3])],
  ];
  const refs = [];
  for (const [name, body] of cases) {
    const ref = await store.save('conv-1', name, body);
    refs.push(ref);
    const resolved = await store.resolve('conv-1', ref.id);
    assert.equal(resolved.lost, undefined, name);
    assert.deepEqual(await readFile(resolved.file), body, name);
  }
  // Branch copy owns its files: removing the originals (rollback
  // cleanup) must not break the branch, meta files included.
  await store.copyConversationAttachments(
    'conv-1',
    'conv-2',
    refs.map((ref) => ref.id),
  );
  await store.removeAttachments(
    'conv-1',
    refs.map((ref) => ref.id),
  );
  for (const [index, [, body]] of cases.entries()) {
    assert.equal(await store.resolve('conv-1', refs[index].id), null);
    const branched = await store.resolve('conv-2', refs[index].id);
    assert.deepEqual(await readFile(branched.file), body);
  }
});

test('附件：旧布局非 JSON 可读，旧 JSON 原文已丢明确报 lost', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-v342-legacy-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const store = new AttachmentStore(temporary);
  const dir = path.join(temporary, 'attachments', 'conv-1');
  await mkdir(dir, { recursive: true });
  // Legacy .txt: body + <id>.json sidecar.
  await writeFile(path.join(dir, 'att-old-txt.txt'), '旧文本');
  await writeFile(
    path.join(dir, 'att-old-txt.json'),
    JSON.stringify({
      id: 'att-old-txt',
      name: '旧.txt',
      mime: 'text/plain',
      size: 9,
      kind: 'file',
      ext: '.txt',
    }),
  );
  const txt = await store.resolve('conv-1', 'att-old-txt');
  assert.equal(await readFile(txt.file, 'utf8'), '旧文本');
  // Legacy .json: the sidecar overwrote the body; only metadata left.
  await writeFile(
    path.join(dir, 'att-old-json.json'),
    JSON.stringify({
      id: 'att-old-json',
      name: '旧.json',
      mime: 'application/json',
      size: 42,
      kind: 'file',
      ext: '.json',
    }),
  );
  const lost = await store.resolve('conv-1', 'att-old-json');
  assert.equal(lost.lost, true);
  assert.equal(lost.file, undefined);
});

const segmentState = {
  version: 1,
  throughRound: 10,
  segments: [{ fromRound: 1, toRound: 10, text: '【决定】旧的第10轮内容', ancient: false }],
};
const historyTo = (rounds, lastUser) => {
  const messages = [{ role: 'system', content: '系统提示' }];
  for (let i = 1; i <= rounds; i += 1) {
    messages.push({ role: 'user', content: i === rounds ? lastUser : `第${i}问` });
    if (i < rounds) messages.push({ role: 'assistant', content: `第${i}答` });
  }
  return messages;
};
const noSummarize = async () => {
  throw new Error('不应触发新摘要');
};

test('滚动摘要：编辑第 10 轮（最后已摘要轮）新问题进模型输入且旧段失效', async () => {
  const { messages, state, report } = await applyRollingSummary(
    historyTo(10, '唯一标记-新问题'),
    { summarize: noSummarize, state: segmentState },
  );
  const contents = messages.map((m) => m.content);
  assert.equal(contents.filter((c) => c.includes('唯一标记-新问题')).length, 1);
  assert.ok(!contents.some((c) => c.includes('旧的第10轮内容')));
  assert.equal(report.invalidated, true);
  assert.equal(state.segments.length, 0);
});

test('滚动摘要：编辑第 9 轮失效、编辑第 11 轮保留旧段', async () => {
  const nine = await applyRollingSummary(historyTo(9, '第九轮新问'), {
    summarize: noSummarize,
    state: segmentState,
  });
  assert.equal(nine.report.invalidated, true);
  assert.ok(nine.messages.some((m) => m.content.includes('第九轮新问')));
  const eleven = await applyRollingSummary(historyTo(11, '第十一轮新问'), {
    summarize: noSummarize,
    state: segmentState,
  });
  assert.equal(eleven.report.invalidated, false);
  assert.equal(eleven.state.throughRound, 10);
  assert.ok(eleven.messages.some((m) => m.content.includes('第十一轮新问')));
  assert.ok(eleven.messages.some((m) => m.content.includes('旧的第10轮内容')));
  // invalidateRollingFrom keeps segments fully before the edit.
  const two = {
    version: 1,
    throughRound: 10,
    segments: [
      { fromRound: 1, toRound: 5, text: '前段', ancient: false },
      { fromRound: 6, toRound: 10, text: '后段', ancient: false },
    ],
  };
  const cut = invalidateRollingFrom(two, 9);
  assert.equal(cut.invalidated, true);
  assert.deepEqual(
    cut.state.segments.map((s) => s.toRound),
    [5],
  );
});

test('会话存储：编辑/回滚失效摘要段，删除会话清摘要，标题只查所需 ID', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-v342-store-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const store = new ChatStore({
    rootDirectory,
    dataDirectory,
    adapter: { getWorkspace: async () => ({ projects: [] }) },
  });
  await store.initialize();
  t.after(async () => {
    store.close();
    await rm(temporary, { recursive: true, force: true });
  });
  const id = ROOT_CONVERSATION_ID;
  for (let i = 1; i <= 3; i += 1) {
    await store.appendUserMessage(id, { id: `u${i}`, text: `第${i}问`, attachments: [] });
    await store.appendAssistantMessage(id, { text: `第${i}答` });
  }
  await store.saveRollingSummary(id, segmentState);
  assert.equal((await store.getRollingSummary(id)).state.throughRound, 10);
  // Edit round 2: the 1–10 segment covers it, so it must go.
  const edited = await store.editUserMessage(id, 'u2', {
    text: '改过的第二问',
    attachments: [],
  });
  assert.ok(edited.backupConversation);
  assert.equal((await store.getRollingSummary(id)).state, null);
  // Rollback also invalidates; delete clears the metadata row.
  await store.saveRollingSummary(id, segmentState);
  await store.rollbackConversation(id, 'u2');
  assert.equal((await store.getRollingSummary(id)).state, null);
  await store.saveRollingSummary(id, segmentState);
  const { titles } = await store.conversationTitles([id, 'conversation-missing']);
  assert.equal(typeof titles[id], 'string');
  assert.equal(titles['conversation-missing'], undefined);
  await store.deleteConversation(id);
  assert.equal((await store.getRollingSummary(id)).state, null);
});

test('看门狗回退按 pendingSince 计时，不再用会被重试重置的 sinceStart', async () => {
  const host = await readFile(
    new URL('../android/app/src/main/java/com/maigent/host/HostService.kt', import.meta.url),
    'utf8',
  );
  assert.match(host, /SourcePull\.pendingSince\(this\)/);
  assert.doesNotMatch(host, /pendingBoot\(this\) && sinceStart > 120_000/);
  const pull = await readFile(
    new URL('../android/app/src/main/java/com/maigent/host/SourcePull.kt', import.meta.url),
    'utf8',
  );
  assert.match(pull, /fun pendingSince\(context: Context\): Long/);
});

test('气泡拆分缓存：同文本同引用，内容不变', () => {
  const text = '结论。<message_break/>细节 [a.md](a.md)';
  assert.equal(splitMessageBubbles(text), splitMessageBubbles(text));
  assert.deepEqual(splitMessageBubbles(text), ['结论。', '细节 [a.md](a.md)']);
  const bubble = '看 [a.md](a.md) 好了';
  assert.equal(splitBubbleParts(bubble), splitBubbleParts(bubble));
  assert.deepEqual(
    splitBubbleParts(bubble).map((part) => part.type),
    ['text', 'file', 'text'],
  );
});
