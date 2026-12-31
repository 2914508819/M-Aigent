// 3.5.9: history images resent every turn poisoned tool use — a
// vision-less channel rejected each turn, misread as tools refused,
// plain-chat fallback + spurious image note forever (2026-12-30).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runAgentLoop, stripStaleImages } from '../apps/server/agent-loop.mjs';

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), 'utf8');

function fixture(chatStream, history) {
  const events = [];
  return {
    events,
    run: () =>
      runAgentLoop({
        modelGateway: { chatStream },
        capabilities: {
          getToolSettings: async () => ({
            permissionMode: 'full',
            inferenceChannel: 'direct',
            toolRoundLimit: 50,
          }),
          agentConfig: { maxSteps: 50, approvalTimeoutMs: 1000 },
          toolCatalog: async () => [
            {
              name: 'file_read',
              enabled: true,
              description: 'read',
              inputSchema: { type: 'object', properties: {} },
              risk: 'read',
              kind: 'builtin',
              reference: { kind: 'builtin', toolId: 'file.read' },
            },
          ],
          recordToolLog: async () => {},
          runtime: {
            invoke: async () => ({
              state: 'succeeded',
              result: { value: { path: 'a.txt', bytesRead: 2, content: 'hi' } },
            }),
            cancel: async () => {},
          },
        },
        approvals: { create: () => ({ promise: Promise.resolve('approve') }) },
        conversationId: 'c1',
        history,
        model: 'p/one',
        sendEvent: (event, data) => events.push({ event, data }),
        onDelta: () => {},
        onReasoning: () => {},
      }),
  };
}

const rejected = (message) => {
  const error = new Error(message);
  error.status = 400;
  return error;
};
const hasImages = (input) => input.messages.some((m) => m.images?.length);

test('旧图不重发：历史图片轮次之后工具照常可用，无图片提示', async () => {
  const seen = [];
  const f = fixture(
    async (input, { onDelta }) => {
      seen.push(input);
      if (hasImages(input)) throw rejected('image input not supported');
      if (seen.length === 1)
        return {
          content: '',
          toolCalls: [{ id: 'c1', name: 'file_read', arguments: '{"path":"a.txt"}' }],
          usage: { totalTokens: 5 },
        };
      onDelta('读到了');
      return { content: '读到了', toolCalls: [], usage: { totalTokens: 5 } };
    },
    [
      { role: 'user', content: '看图', images: [{ data: 'x' }] },
      { role: 'assistant', content: '看到了' },
      { role: 'user', content: '读 a.txt' },
    ],
  );
  const done = await f.run();
  assert.equal(done.toolSteps, 1);
  assert.equal(done.toolsFallback, false);
  assert.equal(done.mediaFallback, false);
  assert.ok(seen.every((input) => !hasImages(input)), 'stale images never sent');
  assert.ok(!f.events.some((e) => e.event === 'tools_fallback'));
});

test('本轮图片被拒：去图带工具重试成功，不回退纯聊天', async () => {
  const seen = [];
  const f = fixture(
    async (input, { onDelta }) => {
      seen.push(input);
      if (hasImages(input)) throw rejected('vision not supported by this model');
      if (input.tools && seen.length === 2)
        return {
          content: '',
          toolCalls: [{ id: 'c1', name: 'file_read', arguments: '{"path":"a.txt"}' }],
          usage: { totalTokens: 5 },
        };
      onDelta('读到了');
      return { content: '读到了', toolCalls: [], usage: { totalTokens: 5 } };
    },
    [{ role: 'user', content: '看图并读 a.txt', images: [{ data: 'x' }] }],
  );
  const done = await f.run();
  assert.equal(done.toolSteps, 1);
  assert.equal(done.toolsFallback, false);
  assert.equal(done.mediaFallback, true);
  assert.match(done.fallbackReason, /vision not supported/);
});

test('图片与工具都被拒：纯聊天带上游真实原因', async () => {
  const f = fixture(
    async (input, { onDelta }) => {
      if (hasImages(input)) throw rejected('vision not supported');
      if (input.tools) throw rejected('tools parameter not allowed for this client');
      onDelta('未执行');
      return { content: '未执行', toolCalls: [], usage: { totalTokens: 5 } };
    },
    [{ role: 'user', content: '看图并读文件', images: [{ data: 'x' }] }],
  );
  const done = await f.run();
  assert.equal(done.toolsFallback, true);
  assert.match(done.fallbackReason, /tools parameter not allowed/);
  assert.ok(
    f.events.some(
      (e) => e.event === 'tools_fallback' && /tools parameter not allowed/.test(e.data.reason),
    ),
  );
});

test('stripStaleImages 只保留最后一轮用户图片', () => {
  const out = stripStaleImages([
    { role: 'user', content: 'a', images: [1] },
    { role: 'assistant', content: 'b' },
    { role: 'user', content: 'c', images: [2] },
  ]);
  assert.equal(out[0].images, undefined);
  assert.match(out[0].content, /历史图片附件已省略/);
  assert.deepEqual(out[2].images, [2]);
});

test('版本钉 3.6.8 / 365', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.7');
  assert.match(await read('android/app/build.gradle.kts'), /versionCode = 377/);
  assert.match(await read('android/app/src/main/AndroidManifest.xml'), /android:versionCode=\"377\"/);
  assert.match(
    await read('android/app/src/main/java/com/maigent/host/Components.kt'),
    /APP_VERSION = "3\.7\.7"/,
  );
});
