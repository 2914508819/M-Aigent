// 3.6.1: connector settings move Settings -> 「工具 → 连接器」;
// saving a credential must not claim 已连接, and network/API
// errors must not reflect remote content back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConnectorStore, githubToolDefinitions } from '../apps/core/connectors.mjs';

const read = (relative) => readFile(new URL(`../${relative}`, import.meta.url), 'utf8');

test('connector entry lives in Tools -> 连接器, not in Settings', async () => {
  const tools = await read('apps/web/src/pages/Tools.tsx');
  assert.match(tools, /import \{ ConnectorSettings \} from '\.\/ConnectorSettings'/);
  assert.match(tools, /id: 'connectors' as const, label: '连接器'/);
  assert.match(tools, /<ConnectorSettings notify=\{notify\} \/>/);

  const settings = await read('apps/web/src/pages/Settings.tsx');
  assert.ok(!settings.includes('settings.connectors.map'), 'Settings 不再渲染连接器表单');
  assert.ok(!settings.includes('connectorSecret'), 'Settings 不再持有连接器凭据状态');
  assert.match(settings, /工具 → 连接器/, 'Settings 只留指引');
});

test('ConnectorSettings: switch/config/secret/clear, no 已连接 claim', async () => {
  const page = await read('apps/web/src/pages/ConnectorSettings.tsx');
  assert.match(page, /凭据已保存（未验证/);
  assert.ok(!page.includes('当前已连接'), '保存凭据不误报已连接');
  assert.match(page, /连接器开关/);
  assert.match(page, /type="password"/);
  assert.match(page, /已保存，留空不改/, '凭据不回显，留空保留');
  assert.match(page, /清除凭据/);
  assert.match(page, /\[field\.key, null\]/, '清除走 credentials null');
  assert.match(page, /保存\{connector\.name\}连接器/);
});

async function readyTools(fetchImpl) {
  const dir = await mkdtemp(path.join(tmpdir(), 'maigent-v361-'));
  const store = new ConnectorStore(dir);
  await store.update('github', {
    enabled: true,
    credentials: { token: 'placeholder-value-not-a-secret' },
    config: { repo: 'owner/repo' },
  });
  return githubToolDefinitions({
    store,
    resolveProjectDirectory: async () => '/tmp/project',
    fetchImpl,
    runTests: async () => ({ ok: true, output: '' }),
  });
}

test('GitHub API error does not reflect remote message', async () => {
  const reflected = 'REFLECTED-REMOTE-CONTENT-must-not-surface';
  const definitions = await readyTools(async () => ({
    ok: false,
    status: 403,
    json: async () => ({ message: reflected }),
  }));
  const status = definitions.find((tool) => tool.name === 'github_status');
  await assert.rejects(
    () => status.execute({}, { projectId: 'root' }),
    (error) => {
      assert.match(error.message, /GitHub 接口返回 403/);
      assert.ok(!error.message.includes(reflected), '远端 message 不反射');
      return true;
    },
  );
});

test('GitHub network error surfaces only a bare errno code', async () => {
  const definitions = await readyTools(async () => {
    const error = new Error('fetch failed https://example.invalid/?leak=placeholder');
    error.cause = { code: 'ECONNREFUSED' };
    throw error;
  });
  const status = definitions.find((tool) => tool.name === 'github_status');
  await assert.rejects(
    () => status.execute({}, { projectId: 'root' }),
    (error) => {
      assert.match(error.message, /连不上 GitHub（ECONNREFUSED）/);
      assert.ok(!error.message.includes('example.invalid'), '错误详情不反射');
      assert.ok(!error.message.includes('leak='), '错误详情不反射');
      return true;
    },
  );
});
