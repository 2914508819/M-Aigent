import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createApp } from '../apps/server/app.mjs';
import { idleGateway } from './fixtures/idle-gateway.mjs';
import { ROOT_PROJECT_ID } from '../apps/shared/chat-contract.mjs';

const headers = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };

async function fixture(t) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-search-'));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(rootDirectory);
  const app = await createApp({
    rootDirectory,
    dataDirectory,
    staticDirectory: path.join(temporary, 'no-static'),
    modelGateway: idleGateway(),
  });
  await new Promise((resolve, reject) => {
    app.once('error', reject);
    app.listen(0, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${app.address().port}`;
  t.after(async () => {
    await app.shutdown();
    await rm(temporary, { recursive: true, force: true });
  });
  const post = async (route, value) => {
    const response = await fetch(`${url}${route}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(value),
    });
    return { status: response.status, body: await response.json() };
  };
  const get = async (route) => {
    const response = await fetch(`${url}${route}`);
    return { status: response.status, body: await response.json() };
  };
  return { post, get };
}

test('search matches title and body, filters by project, escapes wildcards', async (t) => {
  const f = await fixture(t);
  const project = await f.post('/api/projects', {
    name: '搜索项目',
    operationId: 'search-project',
  });
  const projectId = project.body.project.id;

  await f.post('/api/conversations', {
    id: 'search-root-chat',
    projectId: ROOT_PROJECT_ID,
    title: '根目录会话',
  });
  await f.post('/api/conversations/search-root-chat/messages', {
    id: 'search-root-msg',
    text: '这里提到了紫色独角兽和 100% 完成率',
  });
  await f.post('/api/conversations', {
    id: 'search-project-chat',
    projectId,
    title: '紫色独角兽计划',
  });
  await f.post('/api/conversations/search-project-chat/messages', {
    id: 'search-project-msg',
    text: '正文没有关键词',
  });

  // Body + title hits across projects.
  const all = await f.get(`/api/search/conversations?q=${encodeURIComponent('紫色独角兽')}`);
  assert.equal(all.status, 200);
  assert.equal(all.body.results.length, 2);
  const bodyHit = all.body.results.find((item) => item.matchedIn === 'message');
  assert.equal(bodyHit.conversationId, 'search-root-chat');
  assert.equal(bodyHit.messageId, 'search-root-msg');
  assert.match(bodyHit.snippet, /紫色独角兽/);
  const titleHit = all.body.results.find((item) => item.matchedIn === 'title');
  assert.equal(titleHit.conversationId, 'search-project-chat');
  assert.equal(titleHit.messageId, null);

  // Project filter.
  const filtered = await f.get(
    `/api/search/conversations?q=${encodeURIComponent('紫色独角兽')}&projectId=${projectId}`,
  );
  assert.equal(filtered.body.results.length, 1);
  assert.equal(filtered.body.results[0].projectId, projectId);

  // LIKE wildcards in the query are literal, not patterns.
  const percent = await f.get(`/api/search/conversations?q=${encodeURIComponent('100%')}`);
  assert.equal(percent.body.results.length, 1);
  const underscore = await f.get(`/api/search/conversations?q=${encodeURIComponent('_')}`);
  assert.equal(underscore.body.results.length, 0);

  // Injection attempt is just a keyword that matches nothing.
  const injected = await f.get(`/api/search/conversations?q=${encodeURIComponent("' OR 1=1 --")}`);
  assert.equal(injected.status, 200);
  assert.equal(injected.body.results.length, 0);

  // Empty query and page-size cap.
  const empty = await f.get('/api/search/conversations?q=');
  assert.equal(empty.status, 400);
  assert.equal(empty.body.code, 'SEARCH_QUERY_REQUIRED');
  const capped = await f.get(
    `/api/search/conversations?q=${encodeURIComponent('紫色独角兽')}&limit=9999`,
  );
  assert.equal(capped.body.limit, 50);
});
