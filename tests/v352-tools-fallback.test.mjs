// 3.5.5: gateway tools rejection must not dead-end the turn.
// Transient upstream errors no longer masquerade as "tools
// unsupported"; the agent loop retries the other channel with tools
// before plain chat, including mid-loop rejections.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { EmbeddedMagpieManagement } from '../apps/server/magpie-management.mjs';
import { runAgentLoop } from '../apps/server/agent-loop.mjs';

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), 'utf8');
const tools = [
  { name: 'file_read', description: 'read', parameters: { type: 'object', properties: {} } },
];

const makeManagement = (gatewayRequest) =>
  new EmbeddedMagpieManagement({
    runtime: {
      start: async () => {},
      stop: async () => {},
      close: async () => {},
      status: () => ({ state: 'running', address: 'http://127.0.0.1:1' }),
      request: async () => ({}),
      gatewayRequest,
    },
  });

test('网关 503 带工具失败不再回退纯聊天，原样抛出', async () => {
  let calls = 0;
  const management = makeManagement(async () => {
    calls += 1;
    const error = new Error('Billing service temporarily unavailable');
    error.status = 503;
    throw error;
  });
  await assert.rejects(
    management.chat({
      model: 'p/one',
      channel: 'gateway',
      messages: [{ role: 'user', content: 'hi' }],
      tools,
    }),
    (error) => error.status === 503 && !error.toolsFallback,
  );
  assert.equal(calls, 1, 'no plain-chat replay for transient failure');
  await management.close();
});

test('网关拒绝工具 + toolsFallback throw：抛 TOOLS_UNSUPPORTED 不先纯聊天', async () => {
  const bodies = [];
  const management = makeManagement(async (requestPath, options) => {
    bodies.push(options.body);
    const error = new Error('tools unsupported');
    error.status = 400;
    throw error;
  });
  await assert.rejects(
    management.chat({
      model: 'p/one',
      channel: 'gateway',
      messages: [{ role: 'user', content: 'hi' }],
      tools,
      toolsFallback: 'throw',
    }),
    (error) => error.code === 'TOOLS_UNSUPPORTED' && error.toolsFallback === true,
  );
  assert.equal(bodies.length, 1);
  await management.close();
});

test('网关拒绝工具默认纯聊天：带未执行提示与原因', async () => {
  const bodies = [];
  const management = makeManagement(async (requestPath, options) => {
    bodies.push(options.body);
    if (options.body.tools) {
      const error = new Error('tools unsupported');
      error.status = 400;
      throw error;
    }
    return { model: 'p/one', output_text: '没法用工具', usage: { total_tokens: 3 } };
  });
  const reply = await management.chat({
    model: 'p/one',
    channel: 'gateway',
    messages: [{ role: 'user', content: 'hi' }],
    tools,
  });
  assert.equal(reply.toolsFallback, true);
  assert.match(reply.toolsFallbackReason, /HTTP 400/);
  assert.match(JSON.stringify(bodies[1].input), /未执行工具/);
  await management.close();
});

function loopFixture(chatStream) {
  const events = [];
  const logs = [];
  return {
    events,
    logs,
    run: () =>
      runAgentLoop({
        modelGateway: { chatStream },
        capabilities: {
          getToolSettings: async () => ({
            permissionMode: 'full',
            inferenceChannel: 'gateway',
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
          recordToolLog: async (log) => logs.push(log),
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
        history: [{ role: 'user', content: '读 a.txt' }],
        model: 'p/one',
        sendEvent: (event, data) => events.push({ event, data }),
        onDelta: () => {},
        onReasoning: () => {},
      }),
  };
}

const toolsRejected = () => {
  const error = new Error('网关/上游拒绝工具参数（HTTP 400）');
  error.status = 400;
  error.code = 'TOOLS_UNSUPPORTED';
  error.toolsFallback = true;
  return error;
};

test('网关拒绝工具：自动换直连带工具重试，任务继续不回退纯聊天', async () => {
  const channels = [];
  let directCalls = 0;
  const fixture = loopFixture(async (input, { onDelta }) => {
    channels.push(input.channel);
    if (input.channel === 'gateway') throw toolsRejected();
    directCalls += 1;
    if (directCalls === 1)
      return {
        content: '',
        toolCalls: [{ id: 'call_1', name: 'file_read', arguments: '{"path":"a.txt"}' }],
        usage: { totalTokens: 5 },
      };
    onDelta('读到了 hi');
    return { content: '读到了 hi', toolCalls: [], usage: { totalTokens: 5 } };
  });
  const done = await fixture.run();
  assert.deepEqual(channels, ['gateway', 'direct', 'direct']);
  assert.equal(done.toolsFallback, false);
  assert.equal(done.toolSteps, 1);
  assert.match(done.content, /读到了 hi/);
  assert.ok(
    fixture.events.some(
      (entry) => entry.event === 'tools_fallback' && /自动换到直连/.test(entry.data.reason),
    ),
  );
});

test('中途轮次网关拒绝工具：换通道收尾，不整轮硬失败', async () => {
  let gatewayCalls = 0;
  const fixture = loopFixture(async (input, { onDelta }) => {
    if (input.channel === 'gateway') {
      gatewayCalls += 1;
      if (gatewayCalls === 1)
        return {
          content: '',
          toolCalls: [{ id: 'call_1', name: 'file_read', arguments: '{"path":"a.txt"}' }],
          usage: { totalTokens: 5 },
        };
      throw toolsRejected();
    }
    onDelta('已读完，收尾');
    return { content: '已读完，收尾', toolCalls: [], usage: { totalTokens: 5 } };
  });
  const done = await fixture.run();
  assert.equal(done.toolSteps, 1);
  assert.equal(done.toolsFallback, false);
  assert.match(done.content, /收尾/);
});

test('两通道都拒绝工具：纯聊天明说未执行，不假装完成', async () => {
  const seen = [];
  const fixture = loopFixture(async (input, { onDelta }) => {
    seen.push(input);
    if (input.tools) throw toolsRejected();
    onDelta('本轮未执行工具');
    return { content: '本轮未执行工具', toolCalls: [], usage: { totalTokens: 5 } };
  });
  const done = await fixture.run();
  assert.equal(done.toolsFallback, true);
  assert.equal(seen.length, 3, 'gateway tools + direct tools + plain');
  assert.match(JSON.stringify(seen[2].messages), /未执行工具、任务未完成/);
});

test('版本钉 3.6.8 / 365', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.6');
  assert.match(await read('android/app/build.gradle.kts'), /versionCode = 376/);
  assert.match(await read('android/app/build.gradle.kts'), /versionName = "3.7.6"/);
  assert.match(await read('android/app/src/main/AndroidManifest.xml'), /android:versionCode=\"376\"/);
  assert.match(
    await read('android/app/src/main/java/com/maigent/host/Components.kt'),
    /APP_VERSION = "3.7.6"/,
  );
});
