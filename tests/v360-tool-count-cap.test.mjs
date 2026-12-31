// 3.6.0: enabled tool catalog reached 66 (3.5.5 OCR +2, 3.5.8
// GitHub connector +2) but #chatInput capped tools at 64, so every
// tool round died locally as MAGPIE_INVALID_INPUT ("Magpie 管理参数
// 格式无效") and fell back to plain chat (device 2026-12-30).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { EmbeddedMagpieManagement } from '../apps/server/magpie-management.mjs';
import { githubToolDefinitions } from '../apps/core/connectors.mjs';

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), 'utf8');

function fakeManagement(seen) {
  const runtime = {
    start: async () => {},
    stop: async () => {},
    status: () => ({ state: 'running', version: 'test', pid: 1 }),
    request: async () => ({}),
    gatewayRequest: async (requestPath, options) => {
      seen.push({ requestPath, body: options.body });
      return {
        model: 'p/one',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'ok' }],
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      };
    },
  };
  return new EmbeddedMagpieManagement({ runtime });
}

const tool = (name) => ({
  name,
  description: name,
  parameters: { type: 'object', properties: {} },
});

test('66 个工具（真机目录规模）不再被本地校验拒绝', async (t) => {
  const seen = [];
  const management = fakeManagement(seen);
  t.after(() => management.close());
  const tools = Array.from({ length: 66 }, (_, i) => tool(`tool_${i}`));
  const reply = await management.chat({
    model: 'p/one',
    channel: 'gateway',
    messages: [{ role: 'user', content: '现在试试' }],
    tools,
    toolsFallback: 'throw',
  });
  assert.equal(reply.content, 'ok');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].body.tools.length, 66);
});

test('github 连接器工具 schema 本身合法（根因不是字段格式）', async (t) => {
  const defs = githubToolDefinitions({ store: {} });
  assert.deepEqual(
    defs.map((d) => d.name),
    ['github_status', 'github_push'],
  );
  const seen = [];
  const management = fakeManagement(seen);
  t.after(() => management.close());
  const tools = defs.map((d) => ({
    name: d.name,
    description: d.description,
    parameters: d.inputSchema,
  }));
  const reply = await management.chat({
    model: 'p/one',
    channel: 'gateway',
    messages: [{ role: 'user', content: 'hi' }],
    tools,
    toolsFallback: 'throw',
  });
  assert.equal(reply.content, 'ok');
  assert.equal(seen[0].body.tools.length, 2);
});

test('版本单一源 3.6.8 / 365', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.5');
  const gradle = await read('android/app/build.gradle.kts');
  assert.match(gradle, /versionCode = 375/);
  assert.match(gradle, /versionName = "3\.7\.5"/);
  const manifest = await read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android:versionCode=\"375\"/);
  assert.match(manifest, /android:versionName="3\.7\.5"/);
});
