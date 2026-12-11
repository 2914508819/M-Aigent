import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createApp } from '../apps/server/app.mjs';
import { ROOT_CONVERSATION_ID, validateUserMessageInput } from '../apps/shared/chat-contract.mjs';
import { reasoningParams } from '../apps/server/direct-providers.mjs';

test('推理等级映射：auto 不发参数，off->none，max->xhigh', () => {
  assert.deepEqual(reasoningParams(false, 'auto'), {});
  assert.deepEqual(reasoningParams(true, null), {});
  assert.deepEqual(reasoningParams(false, 'off'), { reasoning_effort: 'none' });
  assert.deepEqual(reasoningParams(false, 'low'), { reasoning_effort: 'low' });
  assert.deepEqual(reasoningParams(false, 'medium'), { reasoning_effort: 'medium' });
  assert.deepEqual(reasoningParams(false, 'high'), { reasoning_effort: 'high' });
  assert.deepEqual(reasoningParams(false, 'max'), { reasoning_effort: 'xhigh' });
  assert.deepEqual(reasoningParams(true, 'max'), { reasoning: { effort: 'xhigh' } });
  assert.deepEqual(reasoningParams(true, 'off'), { reasoning: { effort: 'none' } });
});

test('契约校验 reasoningEffort 枚举', () => {
  assert.ok(validateUserMessageInput({ id: 'm1', text: 'hi', reasoningEffort: 'high' }));
  assert.throws(
    () => validateUserMessageInput({ id: 'm1', text: 'hi', reasoningEffort: 'turbo' }),
    /reasoningEffort/,
  );
});

test('发送带 reasoningEffort 传到网关；context-estimate 返回系统/工具估算', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-effort-'));
  const rootDirectory = path.join(temporary, 'root');
  await mkdir(rootDirectory);
  const calls = [];
  const app = await createApp({
    rootDirectory,
    dataDirectory: path.join(temporary, 'data'),
    staticDirectory: path.join(temporary, 'no-static'),
    modelGateway: {
      status: () => ({ mode: 'embedded', state: 'running', connected: true }),
      initialize: async () => {},
      close: async () => {},
      chat: async (value) => {
        calls.push(value);
        return { model: 'fake/m', content: '好' };
      },
    },
  });
  await new Promise((resolve) => app.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${app.address().port}`;
  const response = await fetch(`${url}/api/conversations/${ROOT_CONVERSATION_ID}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-M-Aigent': '1' },
    body: JSON.stringify({ id: 'msg-effort', text: 'hi', reasoningEffort: 'max' }),
  });
  assert.equal(response.status, 201);
  assert.equal(calls[0].reasoningEffort, 'max');

  const estimate = await fetch(`${url}/api/context-estimate`);
  assert.equal(estimate.status, 200);
  const body = await estimate.json();
  assert.equal(typeof body.systemTokens, 'number');
  assert.equal(typeof body.toolTokens, 'number');
  assert.ok(body.toolTokens > 0);
});
