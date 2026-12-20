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
  // Webpage-card tap (2.9.0): keepCurrent foregrounds the browser
  // as it stands; the card url is only the no-page fallback and
  // must reach the host flagged as such, never as a navigation.
  const card = await post({
    url: 'https://example.com/',
    mode: 'internal',
    keepCurrent: true,
  });
  assert.equal(card.status, 200);
  assert.deepEqual(
    invokes.map((entry) => [entry.capability, entry.arguments]),
    [
      ['host.browser.push', { url: 'https://example.com/', foreground: true }],
      ['host.browser.external', { url: 'https://example.com/' }],
      [
        'host.browser.push',
        { url: 'https://example.com/', foreground: true, keepCurrent: true },
      ],
    ],
  );
  assert.equal(
    (await post({ url: 'https://example.com/', mode: 'internal', keepCurrent: 'yes' }))
      .status,
    400,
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
  assert.equal(takeoverBody.delivered, 'hidden-saved');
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
  // 2.7.18: control notes are quiet — hidden rows the UI never
  // renders, while model history above still carried both.
  const controlRows = conversation.messages.filter((message) =>
    /\[内建浏览器\]/.test(message.text),
  );
  assert.equal(controlRows.length, 2);
  assert.ok(controlRows.every((message) => message.hidden === true));
  assert.ok(texts.some((text) => /已核对页面，继续原任务/.test(text)));
  assert.equal(modelSeen.length, 1, '交还只唤醒一轮');
  assert.match(modelSeen[0], /用户已接管浏览器/);
  assert.match(modelSeen[0], /用户已交还浏览器，协助已完成/);
});

// 2.7.18 assist flow: browser_push assist=true stops the agent and
// arms a takeover countdown (3 min in production; env-shortened
// here). Expiry wakes the agent to continue on its own; takeover
// cancels the countdown and handover wakes it instead. Control
// notes stay hidden from the chat UI throughout.
async function assistFixture(t, timeoutMs) {
  const { createApp } = await import('../apps/server/app.mjs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { mkdtemp, mkdir, rm } = await import('node:fs/promises');
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-browser-assist-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const previous = {
    embedded: process.env.MAIGENT_EMBEDDED_ANDROID,
    timeout: process.env.MAIGENT_BROWSER_ASSIST_TIMEOUT_MS,
  };
  process.env.MAIGENT_EMBEDDED_ANDROID = '1';
  process.env.MAIGENT_BROWSER_ASSIST_TIMEOUT_MS = String(timeoutMs);
  const modelSeen = [];
  let calls = 0;
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    modelGateway: {
      status: () => ({ mode: 'embedded', state: 'running', connected: true }),
      initialize: async () => {},
      close: async () => {},
      chat: async (request) => {
        calls += 1;
        modelSeen.push(JSON.stringify(request.messages ?? request));
        if (calls === 1)
          return {
            model: 'fake/m',
            content: '',
            toolCalls: [
              {
                id: 'c-assist',
                name: 'browser_push',
                arguments: JSON.stringify({
                  url: 'https://example.com/',
                  message: '帮我过一下验证码',
                  assist: true,
                }),
              },
            ],
          };
        return { model: 'fake/m', content: '已继续完成原任务。' };
      },
    },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.shutdown();
    if (previous.embedded === undefined) delete process.env.MAIGENT_EMBEDDED_ANDROID;
    else process.env.MAIGENT_EMBEDDED_ANDROID = previous.embedded;
    if (previous.timeout === undefined) delete process.env.MAIGENT_BROWSER_ASSIST_TIMEOUT_MS;
    else process.env.MAIGENT_BROWSER_ASSIST_TIMEOUT_MS = previous.timeout;
    await rm(temporary, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.address().port}`;
  const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
  const sendAssist = async () => {
    const response = await fetch(
      `${url}/api/conversations/root-first-chat/messages/stream`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: 'msg-assist-1', text: '帮我打开页面', permissionMode: 'full' }),
      },
    );
    assert.ok([200, 201].includes(response.status), `status ${response.status}`);
    await response.text();
  };
  const conversation = async () => {
    const list = await (await fetch(`${url}/api/conversations`)).json();
    return list.conversations.find((entry) => entry.id === 'root-first-chat');
  };
  const waitFor = async (check) => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (await check()) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  };
  return { url, headers, modelSeen, calls: () => calls, sendAssist, conversation, waitFor };
}

test('assist 倒计时超时：AI 停下等待，超时唤醒自己继续', async (t) => {
  const f = await assistFixture(t, 400);
  await f.sendAssist();
  assert.equal(f.calls(), 1, 'assist 推送后 AI 停止工作，不再跑下一轮');
  const stopped = await f.conversation();
  assert.ok(
    stopped.messages.some((message) => /3 分钟内没接手我就自己继续/.test(message.text)),
    '回复里明说倒计时',
  );
  assert.ok(
    await f.waitFor(async () =>
      (await f.conversation())?.messages.some((message) =>
        /已继续完成原任务/.test(message.text),
      ),
    ),
    '超时后唤醒一轮继续',
  );
  assert.equal(f.calls(), 2);
  assert.match(f.modelSeen[1], /协助倒计时结束/);
  const timeoutRow = (await f.conversation()).messages.find((message) =>
    /协助倒计时结束/.test(message.text),
  );
  assert.equal(timeoutRow.hidden, true, '超时通知不进对话页面');
});

test('assist 接管取消倒计时，交还唤醒 AI', async (t) => {
  const f = await assistFixture(t, 500);
  await f.sendAssist();
  assert.equal(f.calls(), 1);
  const post = (body) =>
    fetch(`${f.url}/api/browser/control-event`, {
      method: 'POST',
      headers: f.headers,
      body: JSON.stringify(body),
    });
  const takeover = await post({
    event: 'takeover',
    url: 'https://example.com/',
    title: 'Example Domain',
    eventId: 'evt-assist-takeover',
  });
  assert.equal((await takeover.json()).delivered, 'hidden-saved');
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(f.calls(), 1, '接管后倒计时取消，超时不唤醒');
  const handover = await post({
    event: 'handover',
    url: 'https://example.com/',
    title: 'Example Domain',
    eventId: 'evt-assist-handover',
  });
  assert.equal((await handover.json()).delivered, 'wake');
  assert.ok(
    await f.waitFor(async () =>
      (await f.conversation())?.messages.some((message) =>
        /已继续完成原任务/.test(message.text),
      ),
    ),
    '交还唤醒一轮继续',
  );
  assert.equal(f.calls(), 2);
  assert.match(f.modelSeen[1], /用户已接管浏览器/);
  assert.match(f.modelSeen[1], /协助倒计时已取消/);
  assert.match(f.modelSeen[1], /用户已交还浏览器，协助已完成/);
  const controlRows = (await f.conversation()).messages.filter((message) =>
    /\[内建浏览器\]/.test(message.text),
  );
  assert.ok(controlRows.length >= 2);
  assert.ok(controlRows.every((message) => message.hidden === true));
});

// 2.7.19: the webpage card is a live window, not a static
// screenshot. host.browser.preview is a user-UI capability (no
// model tool), proxied by GET /api/browser/preview.
test('实时预览：preview 能力非模型工具，接口代理一帧', async (t) => {
  assert.ok(
    OWN_BRIDGE_CAPABILITIES.some((entry) => entry.capability === 'host.browser.preview'),
  );
  const probe = new OwnBridgeClient({ env: {} });
  assert.ok(
    !ownBridgeToolDefinitions(probe).some((entry) => entry.name === 'browser_preview'),
    'preview 不下发给模型',
  );
  const http = await import('node:http');
  const seen = [];
  const bridge = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const send = (payload) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
      };
      if (request.url === '/bridge/v1/health')
        return send({
          protocol: 1,
          host: { app: 'M-Aigent' },
          capabilities: ['host.browser.preview'],
        });
      seen.push(JSON.parse(body));
      return send({
        ok: true, state: 'succeeded', code: 'OK', output: '实时预览帧',
        value: {
          url: 'https://www.baidu.com/', title: '百度一下', loading: false,
          userControl: false, width: 540, height: 960, image: 'aGVsbG8=',
        },
      });
    });
  });
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  const { createApp } = await import('../apps/server/app.mjs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { mkdtemp, mkdir, rm } = await import('node:fs/promises');
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-browser-preview-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const previous = process.env.MAIGENT_BRIDGE_URL;
  process.env.MAIGENT_BRIDGE_URL = `http://127.0.0.1:${bridge.address().port}`;
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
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
    bridge.close();
    if (previous === undefined) delete process.env.MAIGENT_BRIDGE_URL;
    else process.env.MAIGENT_BRIDGE_URL = previous;
    await rm(temporary, { recursive: true, force: true });
  });
  const response = await fetch(
    `http://127.0.0.1:${app.address().port}/api/browser/preview`,
  );
  assert.equal(response.status, 200);
  const envelope = await response.json();
  assert.equal(envelope.ok, true);
  assert.equal(envelope.value.image, 'aGVsbG8=');
  assert.equal(envelope.value.title, '百度一下');
  assert.equal(seen.at(-1).capability, 'host.browser.preview');
});

// 2.7.19: the handover wake turn streams live. It has no SSE
// client, so the generation endpoint serves a snapshot (text /
// tool steps) the chat polls — output appears while the agent
// works, not only when the finished reply lands.
test('交还唤醒实时输出：generation 接口带 live 快照', async (t) => {
  const { createApp } = await import('../apps/server/app.mjs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { mkdtemp, mkdir, rm } = await import('node:fs/promises');
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-browser-live-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    modelGateway: {
      status: () => ({ mode: 'embedded', state: 'running', connected: true }),
      initialize: async () => {},
      close: async () => {},
      chat: async () => ({ model: 'fake/m', content: '不该走非流式' }),
      chatStream: async (input, { onDelta }) => {
        onDelta('正在核对页面…');
        await gate;
        onDelta('核对完了，继续原任务。');
        return { model: 'fake/m', content: '正在核对页面…核对完了，继续原任务。' };
      },
    },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    release();
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.address().port}`;
  const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
  const post = (body) =>
    fetch(`${url}/api/browser/control-event`, {
      method: 'POST', headers, body: JSON.stringify(body),
    });
  const takeover = await (await post({
    event: 'takeover', url: 'https://example.com/', title: 'Example Domain',
    eventId: 'evt-live-takeover',
  })).json();
  const handover = await (await post({
    event: 'handover', url: 'https://example.com/', title: 'Example Domain',
    eventId: 'evt-live-handover',
  })).json();
  assert.equal(handover.delivered, 'wake');
  // While the woken turn is still working, its partial output is
  // already visible through the generation endpoint.
  let live = null;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const status = await (
      await fetch(`${url}/api/conversations/${takeover.conversationId}/generation`)
    ).json();
    if (status.active && status.live?.text) { live = status; break; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(live, '干活中就能看到 live 快照');
  assert.equal(live.browserWake, true);
  assert.match(live.live.text, /正在核对页面/);
  release();
  let done = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const list = await (await fetch(`${url}/api/conversations`)).json();
    const conversation = list.conversations.find(
      (entry) => entry.id === takeover.conversationId,
    );
    if (conversation?.messages.some(
      (message) => message.role === 'assistant' && /核对完了/.test(message.text),
    )) { done = true; break; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(done, '唤醒回复最终落盘');
});

// 3.2.1: screenshot tool results must reach the model as a real
// vision input, not base64 text in the tool output (truncated at
// 48k, undecodable anyway — host_vscreen_see was blind).
test('虚拟屏截图：图片注入下一轮，工具输出不带 base64', async () => {
  const seen = [];
  let round = 0;
  const image = Buffer.alloc(3000, 7).toString('base64');
  const result = await runAgentLoop({
    modelGateway: {
      chat: async (request) => {
        seen.push(request.messages);
        round += 1;
        if (round === 1)
          return {
            model: 'fake/m',
            content: '',
            toolCalls: [{ id: 'c1', name: 'host_vscreen_see', arguments: '{}' }],
          };
        return { model: 'fake/m', content: '看到设置页了' };
      },
    },
    capabilities: {
      getToolSettings: async () => ({ permissionMode: 'full' }),
      agentConfig: { maxSteps: null, approvalTimeoutMs: 1000 },
      toolCatalog: async () => [
        {
          name: 'host_vscreen_see',
          description: '看虚拟屏',
          inputSchema: { type: 'object', properties: {} },
          enabled: true,
          risk: 'read',
          requiresApproval: false,
          reference: { kind: 'builtin', toolId: 'host_vscreen_see' },
        },
      ],
      runtime: {
        invoke: async () => ({
          state: 'succeeded',
          result: {
            value: {
              ok: true,
              state: 'succeeded',
              code: 'OK',
              output: '虚拟屏画面 720x1280（截图已作为图片附给模型）',
              value: {
                format: 'jpeg',
                encoding: 'base64',
                width: 720,
                height: 1280,
                originalWidth: 1080,
                originalHeight: 1920,
                imageToScreenScaleX: 1.5,
                imageToScreenScaleY: 1.5,
                image,
              },
            },
          },
        }),
        cancel: async () => {},
      },
      recordToolLog: async () => {},
    },
    approvals: new ApprovalRegistry(),
    conversationId: 'conv-vscreen',
    history: [{ role: 'user', content: '看虚拟屏' }],
    permissionMode: 'full',
    sendEvent: () => {},
    onDelta: () => {},
    onReasoning: () => {},
  });
  assert.equal(result.content, '看到设置页了');
  const second = seen.at(-1);
  const toolMessage = second.find((message) => message.role === 'tool');
  assert.doesNotMatch(toolMessage.content, new RegExp(image.slice(0, 40)));
  assert.match(toolMessage.content, /截图已作为图片附在下一条消息/);
  const imageMessage = second.find((message) => message.images?.length);
  assert.ok(imageMessage, '截图以 images 注入');
  assert.equal(imageMessage.images[0].mime, 'image/jpeg');
  assert.equal(imageMessage.images[0].dataBase64, image);
  assert.match(imageMessage.content, /host_vscreen_see/);
  assert.match(imageMessage.content, /1\.5/);
});
