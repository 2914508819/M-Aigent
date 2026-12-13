import test from 'node:test';
import assert from 'node:assert/strict';
import { ApprovalRegistry, runAgentLoop } from '../apps/server/agent-loop.mjs';
import {
  OWN_BRIDGE_CAPABILITIES,
  OwnBridgeClient,
  ownBridgeToolDefinitions,
} from '../apps/core/own-bridge.mjs';

// 2.7.12: browser_push delivers a webpage card into the conversation
// (segment + live event), never a fullscreen takeover; the external
// browser is a user-initiated capability, not a model tool.
test('browser_push：网页卡片进 segments 并发 webpage_card 事件', async () => {
  const events = [];
  const modelSeen = [];
  let round = 0;
  const result = await runAgentLoop({
    modelGateway: {
      chat: async (request) => {
        modelSeen.push(JSON.stringify(request));
        round += 1;
        if (round === 1)
          return {
            model: 'fake/m',
            content: '',
            toolCalls: [
              {
                id: 'c1',
                name: 'browser_push',
                arguments: JSON.stringify({ message: '看看这个' }),
              },
            ],
          };
        return { model: 'fake/m', content: '卡片推好了' };
      },
    },
    capabilities: {
      getToolSettings: async () => ({ permissionMode: 'full' }),
      agentConfig: { maxSteps: null, approvalTimeoutMs: 1000 },
      toolCatalog: async () => [
        {
          name: 'browser_push',
          description: '推送网页卡片',
          inputSchema: { type: 'object', properties: {} },
          enabled: true,
          risk: 'write',
          requiresApproval: true,
          reference: { kind: 'builtin', toolId: 'browser_push' },
        },
      ],
      runtime: {
        // Real own-bridge shape: envelope { ok, code, output, value }
        // (2.7.14 regression: agent-loop read value.url, so real
        // pushes never produced a card segment).
        invoke: async () => ({
          state: 'succeeded',
          result: {
            value: {
              ok: true,
              state: 'succeeded',
              code: 'OK',
              output: '已把网页卡片推送到对话',
              value: {
                pushed: true,
                card: true,
                url: 'https://example.com/',
                title: 'Example Domain',
                message: '看看这个',
                thumbnail: 'aGVsbG8tdGh1bWI=',
              },
            },
          },
        }),
        cancel: async () => {},
      },
      recordToolLog: async () => {},
    },
    approvals: new ApprovalRegistry(),
    conversationId: 'conv-card',
    history: [{ role: 'user', content: '推送给我看' }],
    permissionMode: 'full',
    sendEvent: (event, data) => events.push({ event, data }),
    onDelta: () => {},
    onReasoning: () => {},
  });
  const card = result.segments.find((segment) => segment.type === 'webpage');
  assert.deepEqual(card, {
    type: 'webpage',
    url: 'https://example.com/',
    title: 'Example Domain',
    message: '看看这个',
    thumbnail: 'aGVsbG8tdGh1bWI=',
  });
  const live = events.find((entry) => entry.event === 'webpage_card');
  assert.equal(live?.data.url, 'https://example.com/');
  assert.equal(live?.data.title, 'Example Domain');
  assert.equal(live?.data.thumbnail, 'aGVsbG8tdGh1bWI=');
  // 2.7.16: the model only ever sees the human sentence — no
  // envelope codes, no base64 thumbnail to recite or burn context.
  assert.doesNotMatch(modelSeen.at(-1), /OK_CARD_FALLBACK|BRIDGE_UNREACHABLE|aGVsbG8tdGh1bWI=/);
});

test('host.browser.external：用户点链接专用，不是模型工具', async () => {
  assert.ok(OWN_BRIDGE_CAPABILITIES.some((entry) => entry.capability === 'host.browser.external'));
  const seen = [];
  const client = new OwnBridgeClient({
    env: { MAIGENT_BRIDGE_URL: 'http://127.0.0.1:3190' },
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
      const payload = String(url).endsWith('/health')
        ? {
            protocol: 1,
            host: { app: 'M-Aigent' },
            capabilities: ['host.browser.push', 'host.browser.external'],
          }
        : { ok: true, state: 'succeeded', code: 'OK', output: 'ok', value: { external: true } };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const definitions = ownBridgeToolDefinitions(client);
  assert.equal(
    definitions.some((entry) => entry.name === 'browser_external'),
    false,
    '外部浏览器不能下发给模型',
  );
  const push = definitions.find((entry) => entry.name === 'browser_push');
  assert.match(push.description, /网页卡片/);
  assert.match(push.description, /不会强制全屏/);
  const opened = await client.invoke('host.browser.external', { url: 'https://example.com/' });
  assert.equal(opened.ok, true);
  assert.equal(seen.at(-1).body.capability, 'host.browser.external');
});

test('/api/browser/open：内建/外部选择真通桥，坏参数拒绝', async (t) => {
  const { createApp } = await import('../apps/server/app.mjs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { mkdtemp, mkdir, rm } = await import('node:fs/promises');
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-browser-open-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const invokes = [];
  process.env.MAIGENT_BRIDGE_URL = 'http://127.0.0.1:3190';
  t.after(() => delete process.env.MAIGENT_BRIDGE_URL);
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    capabilityOptions: {
      ownBridgeFetch: async (url, init) => {
        const payload = String(url).endsWith('/health')
          ? {
              protocol: 1,
              host: { app: 'M-Aigent' },
              capabilities: ['host.browser.push', 'host.browser.external'],
            }
          : { ok: true, state: 'succeeded', code: 'OK', output: 'ok', value: {} };
        if (init?.body) invokes.push(JSON.parse(init.body));
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    },
    modelGateway: {
      status: () => ({ mode: 'embedded', state: 'running', connected: true }),
      initialize: async () => {},
      close: async () => {},
      chat: async () => ({ model: 'fake/m', content: '好' }),
    },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.address().port}`;
  const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
  const post = (body) =>
    fetch(`${url}/api/browser/open`, { method: 'POST', headers, body: JSON.stringify(body) });
  const internal = await post({ url: 'https://example.com/', mode: 'internal' });
  assert.equal(internal.status, 200);
  const external = await post({ url: 'https://example.com/', mode: 'external' });
  assert.equal(external.status, 200);
  assert.deepEqual(
    invokes.map((entry) => [entry.capability, entry.arguments]),
    [
      ['host.browser.push', { url: 'https://example.com/', foreground: true }],
      ['host.browser.external', { url: 'https://example.com/' }],
    ],
  );
  assert.equal((await post({ url: 'javascript:alert(1)', mode: 'internal' })).status, 400);
  assert.equal((await post({ url: 'https://example.com/', mode: 'sideways' })).status, 400);
});


test('browser_push 桥回复丢失：带 url 仍生成卡片，提示不误导宿主未接入', async () => {
  const client = new OwnBridgeClient({
    env: { MAIGENT_BRIDGE_URL: 'http://127.0.0.1:3190' },
    fetchImpl: async (url) => {
      if (String(url).endsWith('/health'))
        return new Response(
          JSON.stringify({
            protocol: 1,
            host: { app: 'M-Aigent' },
            capabilities: ['host.browser.push', 'host.browser.open'],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      throw new Error('socket hang up');
    },
  });
  const push = ownBridgeToolDefinitions(client).find((entry) => entry.name === 'browser_push');
  const withUrl = await push.execute(
    { url: 'https://example.com/', message: '看看' },
    { callId: 'c-push-1' },
  );
  assert.equal(withUrl.ok, true);
  assert.equal(withUrl.code, 'OK_CARD_FALLBACK');
  assert.equal(withUrl.value.url, 'https://example.com/');
  assert.equal(withUrl.value.bridgeConfirmed, false);
  assert.equal(withUrl.value.thumbnail, undefined, 'fallback 无截图不许假图');
  assert.doesNotMatch(
    withUrl.output,
    /OK_CARD_FALLBACK|BRIDGE_UNREACHABLE|桥回复|宿主尚未接入/,
    'output 只留人话，内部码只在 value.bridgeCode',
  );
  assert.match(withUrl.output, /网页卡片已推送到对话/);
  // No url and no confirmed page yet: honest failure, retryable,
  // and the hint must not claim the host is not connected.
  const bare = await push.execute({}, { callId: 'c-push-2' });
  assert.equal(bare.ok, false);
  assert.equal(bare.state, 'failed');
  assert.doesNotMatch(bare.hint, /尚未接入，这项真机能力还不能用/);
  assert.match(bare.hint, /健康检查在线/);
});

test('browser_push 无 url：用宿主最近确认的页面兜底出卡', async () => {
  let invokeCount = 0;
  const client = new OwnBridgeClient({
    env: { MAIGENT_BRIDGE_URL: 'http://127.0.0.1:3190' },
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/health'))
        return new Response(
          JSON.stringify({
            protocol: 1,
            host: { app: 'M-Aigent' },
            capabilities: ['host.browser.push', 'host.browser.open'],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      invokeCount += 1;
      if (invokeCount === 1)
        return new Response(
          JSON.stringify({
            ok: true, state: 'succeeded', code: 'OK', output: '已打开',
            value: { url: 'https://example.com/', title: 'Example Domain' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      throw new Error('connection reset');
    },
  });
  const opened = await client.invoke('host.browser.open', { url: 'https://example.com/' });
  assert.equal(opened.ok, true);
  assert.deepEqual(client.lastBrowserPage(), {
    url: 'https://example.com/', title: 'Example Domain',
  });
  const push = ownBridgeToolDefinitions(client).find((entry) => entry.name === 'browser_push');
  const result = await push.execute({ message: '推给你' }, { callId: 'c-push-3' });
  assert.equal(result.ok, true);
  assert.equal(result.value.url, 'https://example.com/');
  assert.equal(result.value.title, 'Example Domain');
});

test('接管/交还通知 AI：接管落消息不唤醒，交还唤醒一轮继续', async (t) => {
  const { createApp } = await import('../apps/server/app.mjs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { mkdtemp, mkdir, rm } = await import('node:fs/promises');
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-browser-control-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const modelSeen = [];
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    modelGateway: {
      status: () => ({ mode: 'embedded', state: 'running', connected: true }),
      initialize: async () => {},
      close: async () => {},
      chat: async (request) => {
        modelSeen.push(JSON.stringify(request.messages ?? request));
        return { model: 'fake/m', content: '已核对页面，继续原任务。' };
      },
    },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.address().port}`;
  const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
  const post = (body) =>
    fetch(`${url}/api/browser/control-event`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  const takeover = await post({
    event: 'takeover',
    url: 'https://example.com/',
    title: 'Example Domain',
    eventId: 'evt-takeover-1',
  });
  assert.equal(takeover.status, 202);
  const takeoverBody = await takeover.json();
  assert.equal(takeoverBody.delivered, 'saved');
  assert.equal(modelSeen.length, 0, '接管只通知，不唤醒生成');
  const handover = await post({
    event: 'handover',
    url: 'https://example.com/',
    title: 'Example Domain',
    eventId: 'evt-handover-1',
  });
  assert.equal(handover.status, 202);
  assert.equal((await handover.json()).delivered, 'wake');
  // Duplicate handover (same eventId) must not wake twice.
  const duplicate = await post({
    event: 'handover',
    url: 'https://example.com/',
    title: 'Example Domain',
    eventId: 'evt-handover-1',
  });
  assert.equal((await duplicate.json()).replayed, true);
  assert.equal((await post({ event: 'sideways' })).status, 400);
  // Woken reply persists into the same conversation.
  let conversation = null;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const list = await (await fetch(`${url}/api/conversations`)).json();
    conversation = list.conversations.find(
      (entry) => entry.id === takeoverBody.conversationId,
    );
    if (conversation?.messages.some((message) => message.role === 'assistant')) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const texts = conversation.messages.map((message) => message.text);
  assert.ok(texts.some((text) => /用户已接管浏览器，正在亲自操作/.test(text)));
  assert.ok(texts.some((text) => /用户已交还浏览器，协助已完成/.test(text)));
  assert.ok(texts.some((text) => /已核对页面，继续原任务/.test(text)));
  assert.equal(modelSeen.length, 1, '交还只唤醒一轮');
  assert.match(modelSeen[0], /用户已接管浏览器/);
  assert.match(modelSeen[0], /用户已交还浏览器，协助已完成/);
});
