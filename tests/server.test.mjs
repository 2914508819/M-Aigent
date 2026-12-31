import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  realpath, mkdtemp,
  mkdir,
  lstat,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createApp, startServer } from '../apps/server/server.mjs';
import {
  LocalDirectoryAdapter,
  CATALOG_FILE,
  PROJECT_MARKER,
} from '../apps/server/local-directory-adapter.mjs';
import { AppError } from '../apps/server/errors.mjs';
import { projectFolder } from '../apps/shared/project-name.mjs';
import { BUILD_ID } from '../apps/core/version.mjs';
import { idleGateway } from './fixtures/idle-gateway.mjs';

const jsonHeaders = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };

async function fixture(t, options = {}) {
  const temporary = await realpath(await mkdtemp(path.join(os.tmpdir(), 'm-aigent-server-')));
  const rootDirectory = path.join(temporary, 'root');
  const dataDirectory = path.join(temporary, 'data');
  const staticDirectory = path.join(temporary, 'dist');
  await Promise.all([
    mkdir(rootDirectory),
    mkdir(dataDirectory),
    mkdir(path.join(staticDirectory, 'assets'), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(
      path.join(staticDirectory, 'index.html'),
      '<!doctype html><title>M-Aigent 测试</title><div id="root"></div>',
    ),
    writeFile(path.join(staticDirectory, 'assets/app.js'), 'console.log("test");'),
    writeFile(path.join(staticDirectory, 'assets/app.css'), 'body { color: black; }'),
    writeFile(
      path.join(staticDirectory, 'assets/logo.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"/>',
    ),
    writeFile(path.join(staticDirectory, 'assets/font.woff2'), Buffer.from([0, 1, 2, 3])),
  ]);
  const config = {
    rootDirectory,
    dataDirectory,
    staticDirectory,
    modelGateway: idleGateway(),
    ...options,
  };
  const apps = new Set();
  const context = { temporary, rootDirectory, dataDirectory, staticDirectory, config, apps };
  context.boot = async (overrides = {}) => {
    const app = await createApp({ ...config, ...overrides });
    apps.add(app);
    await new Promise((resolve, reject) => {
      app.once('error', reject);
      app.listen(0, '127.0.0.1', () => {
        app.removeListener('error', reject);
        resolve();
      });
    });
    context.app = app;
    context.url = `http://127.0.0.1:${app.address().port}`;
    return app;
  };
  context.restart = async () => {
    await context.app.shutdown();
    return context.boot();
  };
  context.request = async (pathname, init = {}) => {
    const response = await fetch(`${context.url}${pathname}`, init);
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: response.status, headers: response.headers, body };
  };
  context.create = (name, operationId, init = {}) =>
    context.request('/api/projects', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ name, operationId }),
      ...init,
    });
  context.catalog = async () =>
    JSON.parse(await readFile(path.join(dataDirectory, CATALOG_FILE), 'utf8'));
  context.saveCatalog = (catalog) =>
    writeFile(path.join(dataDirectory, CATALOG_FILE), `${JSON.stringify(catalog, null, 2)}\n`);
  t.after(async () => {
    await Promise.all([...apps].map((app) => app.shutdown()));
    await rm(temporary, { recursive: true, force: true });
  });
  if (options.boot !== false) await context.boot();
  return context;
}

async function rawRequest(url, { method = 'GET', pathname = '/', headers = {}, chunks = [] } = {}) {
  const base = new URL(url);
  return new Promise((resolve, reject) => {
    const request = http.request(
      { hostname: base.hostname, port: base.port, path: pathname, method, headers },
      (response) => {
        const body = [];
        response.on('data', (chunk) => body.push(chunk));
        response.on('end', () => {
          const text = Buffer.concat(body).toString('utf8');
          let value;
          try {
            value = JSON.parse(text);
          } catch {
            value = text;
          }
          resolve({ status: response.statusCode, headers: response.headers, body: value });
        });
      },
    );
    request.on('error', reject);
    for (const chunk of chunks) request.write(chunk);
    request.end();
  });
}

function assertError(result, status, code) {
  assert.equal(result.status, status, JSON.stringify(result.body));
  assert.equal(result.body.code, code);
  assert.equal(typeof result.body.error, 'string');
  assert.ok(result.body.error.length > 0);
}

test('共享名称校验保留 NFKC、中文、空白替换及全部现有拦截语义', () => {
  assert.equal(projectFolder(' Ｍｙ项目 '), 'My项目');
  assert.equal(projectFolder('My  Next Idea'), 'My-Next-Idea');
  assert.equal(projectFolder('中文 项目'), '中文-项目');
  assert.equal(projectFolder('a'.repeat(48)), 'a'.repeat(48));
  for (const name of [
    '',
    ' ',
    'a'.repeat(49),
    '.',
    '..',
    '../outside',
    '/tmp/name',
    'a/b',
    'a\\b',
    'a\0b',
    'a\nb',
    'a:b',
    '<test>',
    'a|b',
    'a?b',
    'a*b',
    'full／slash',
    'CON',
    'nul',
    'COM1',
    'lpt9',
    'PRN.txt',
    'aux.data',
    'name.',
  ])
    assert.throws(() => projectFolder(name), undefined, JSON.stringify(name));
});

test('health、空 workspace、未知 API 与方法校验', async (t) => {
  const f = await fixture(t);
  const health = (await f.request('/api/health')).body;
  assert.equal(typeof health.bootId, 'string');
  assert.deepEqual(
    { ...health, bootId: '<boot>' },
    {
      status: 'ok',
      service: 'm-aigent',
      bootId: '<boot>',
      rootDirectory: f.rootDirectory,
      version: '3.7.6',
      buildId: BUILD_ID,
      bootNonce: null,
    },
  );
  const index = await f.request('/');
  assert.equal(index.status, 200);
  assert.match(index.headers.get('cache-control'), /no-store/);
  await writeFile(path.join(f.staticDirectory, 'assets/index-AbCd1234.js'), 'console.log(1);');
  const hashed = await f.request('/assets/index-AbCd1234.js');
  assert.match(hashed.headers.get('cache-control'), /immutable/);
  await mkdir(path.join(f.rootDirectory, '不登记的私人目录'));
  await writeFile(path.join(f.rootDirectory, '私人文件.txt'), 'not a project');
  assert.deepEqual((await f.request('/api/workspace')).body, {
    rootDirectory: f.rootDirectory,
    projects: [],
  });
  assertError(await f.request('/api/no-such-endpoint'), 404, 'API_NOT_FOUND');
  const method = await f.request('/api/projects');
  assertError(method, 405, 'METHOD_NOT_ALLOWED');
  assert.equal(method.headers.get('allow'), 'POST');
  assertError(await f.request('/api/workspace', { method: 'DELETE' }), 405, 'METHOD_NOT_ALLOWED');
  assertError(
    await f.request('/api/projects/operations/no-such-operation'),
    404,
    'OPERATION_NOT_FOUND',
  );
});

test('真实创建中文项目，目录直接归根，同源 workspace 只返回登记项目', async (t) => {
  const f = await fixture(t);
  const created = await f.create('  我的 项目  ', 'cn-create');
  assert.equal(created.status, 201);
  assert.equal(created.body.replayed, false);
  const project = created.body.project;
  assert.deepEqual(Object.keys(project), [
    'id',
    'name',
    'directory',
    'createdAt',
    'directoryStatus',
  ]);
  assert.equal(project.name, '我的 项目');
  assert.equal(project.directory, path.join(f.rootDirectory, '我的-项目'));
  assert.equal(project.directoryStatus, 'ready');
  assert.equal(new Date(project.createdAt).toISOString(), project.createdAt);
  assert.ok((await lstat(project.directory)).isDirectory());
  assert.ok((await lstat(path.join(project.directory, PROJECT_MARKER))).isFile());
  await mkdir(path.join(f.rootDirectory, '另一个未登记目录'));
  const workspace = await f.request('/api/workspace');
  assert.deepEqual(workspace.body, { rootDirectory: f.rootDirectory, projects: [project] });
  assert.deepEqual((await f.request('/api/projects/operations/cn-create')).body, {
    project,
    replayed: true,
  });
});

test('重名、磁盘文件、目录、符号链接、大小写和 NFKC 碰撞都采用递增后缀', async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.rootDirectory, 'idea'), 'keep');
  await mkdir(path.join(f.rootDirectory, 'Idea-2'));
  await symlink(path.join(f.temporary, 'missing-target'), path.join(f.rootDirectory, 'IDEA-3'));
  const first = await f.create('Idea', 'collision-1');
  const second = await f.create('Idea', 'collision-2');
  assert.equal(first.body.project.directory, path.join(f.rootDirectory, 'Idea-4'));
  assert.equal(second.body.project.directory, path.join(f.rootDirectory, 'Idea-5'));
  assert.equal(await readFile(path.join(f.rootDirectory, 'idea'), 'utf8'), 'keep');
  assert.equal((await lstat(path.join(f.rootDirectory, 'IDEA-3'))).isSymbolicLink(), true);
  const full = await f.create('Ｍｙ项目', 'nfkc-1');
  const ascii = await f.create('My项目', 'nfkc-2');
  assert.equal(full.body.project.name, 'My项目');
  assert.equal(ascii.body.project.directory, path.join(f.rootDirectory, 'My项目-2'));
});

test('拒收非法名称、路径、operationId、非对象和额外字段，且目录没有变化', async (t) => {
  const f = await fixture(t);
  for (const name of [
    '',
    ' ',
    '.',
    '..',
    '../outside',
    '/tmp/name',
    'a/b',
    'a\\b',
    'a\0b',
    'a\nb',
    'a:b',
    '<test>',
    'a|b',
    'a?b',
    'a*b',
    'full／slash',
    'CON',
    'COM1',
    'lpt9',
    'PRN.txt',
    'name.',
    'a'.repeat(49),
    null,
    1,
  ])
    assertError(await f.create(name, 'invalid-name'), 400, 'INVALID_PROJECT_NAME');
  for (const operationId of ['', '../outside', 'a/b', 'a\\b', 'x'.repeat(129), null, 1])
    assertError(await f.create('Valid', operationId), 400, 'INVALID_OPERATION_ID');
  for (const payload of [
    null,
    [],
    'text',
    { name: 'Valid', operationId: 'extra', directory: '/tmp/other' },
  ])
    assertError(
      await f.request('/api/projects', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify(payload),
      }),
      400,
      'INVALID_REQUEST',
    );
  assert.deepEqual(await readdir(f.rootDirectory), []);
});

test('同一 operationId 幂等重试，内容冲突409，重启后仍可恢复相同结果', async (t) => {
  const f = await fixture(t);
  const first = await f.create('  项目A ', 'op-1');
  const replay = await f.create('项目A', 'op-1');
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, { project: first.body.project, replayed: true });
  assertError(await f.create('项目B', 'op-1'), 409, 'OPERATION_CONFLICT');
  await f.restart();
  assert.deepEqual((await f.request('/api/projects/operations/op-1')).body, replay.body);
  assert.deepEqual((await f.create('项目A', 'op-1')).body, replay.body);
  assert.deepEqual((await f.request('/api/workspace')).body.projects, [first.body.project]);
  assert.deepEqual(await readdir(f.rootDirectory), ['项目A']);
});

test('并发同名请求串行化分配目录，同 ID 并发只创建一次', async (t) => {
  const f = await fixture(t);
  const results = await Promise.all(
    Array.from({ length: 12 }, (_, index) => f.create('Concurrent', `parallel-${index}`)),
  );
  assert.ok(results.every((result) => result.status === 201));
  assert.equal(new Set(results.map((result) => result.body.project.id)).size, 12);
  const names = results.map((result) => path.basename(result.body.project.directory));
  assert.deepEqual(
    new Set(names),
    new Set(['Concurrent', ...Array.from({ length: 11 }, (_, index) => `Concurrent-${index + 2}`)]),
  );
  const same = await Promise.all(
    Array.from({ length: 8 }, () => f.create('Once', 'same-concurrent')),
  );
  assert.equal(same.filter((result) => result.status === 201).length, 1);
  assert.equal(same.filter((result) => result.status === 200).length, 7);
  assert.equal(new Set(same.map((result) => result.body.project.id)).size, 1);
  assert.equal((await f.request('/api/workspace')).body.projects.length, 13);
  await f.restart();
  assert.equal((await f.request('/api/workspace')).body.projects.length, 13);
});

test('目录消失显示 missing，重试不重建，后续同名项目保留原路径并采用后缀', async (t) => {
  const f = await fixture(t);
  const first = await f.create('Gone', 'gone-1');
  await rm(first.body.project.directory, { recursive: true });
  assert.equal((await f.request('/api/workspace')).body.projects[0].directoryStatus, 'missing');
  const replay = await f.create('Gone', 'gone-1');
  assert.equal(replay.status, 200);
  assert.equal(replay.body.project.directoryStatus, 'missing');
  await assert.rejects(lstat(first.body.project.directory), { code: 'ENOENT' });
  await f.restart();
  const second = await f.create('Gone', 'gone-2');
  assert.equal(second.body.project.directory, path.join(f.rootDirectory, 'Gone-2'));
  assert.equal((await f.request('/api/workspace')).body.projects[0].directoryStatus, 'missing');
});

test('已登记目录被 symlink 或陌生同名目录替换时显示 unavailable，归属标记丢失也明确可见', async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.temporary, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'keep'), 'untouched');
  const first = await f.create('Replace', 'replace-1');
  await rm(first.body.project.directory, { recursive: true });
  await symlink(outside, first.body.project.directory);
  assert.equal((await f.request('/api/workspace')).body.projects[0].directoryStatus, 'unavailable');
  assert.equal(
    (await f.create('Replace', 'replace-1')).body.project.directoryStatus,
    'unavailable',
  );
  assert.deepEqual(await readdir(outside), ['keep']);
  await rm(first.body.project.directory);
  await mkdir(first.body.project.directory);
  assert.equal((await f.request('/api/workspace')).body.projects[0].directoryStatus, 'unavailable');
  const second = await f.create('Marker', 'marker-1');
  await rm(path.join(second.body.project.directory, PROJECT_MARKER));
  assert.equal((await f.request('/api/workspace')).body.projects[1].directoryStatus, 'unavailable');
});

test('配置 root symlink 会规范到真实 root；运行时 root 被替换 symlink 时停止创建', async (t) => {
  const f = await fixture(t, { boot: false });
  const alias = path.join(f.temporary, 'root-alias');
  await symlink(f.rootDirectory, alias);
  await f.boot({ rootDirectory: alias });
  assert.equal((await f.request('/api/health')).body.rootDirectory, f.rootDirectory);
  const first = await f.create('RealRoot', 'real-root');
  assert.equal(first.body.project.directory, path.join(f.rootDirectory, 'RealRoot'));
  const outside = path.join(f.temporary, 'outside');
  await mkdir(outside);
  await rename(f.rootDirectory, path.join(f.temporary, 'old-root'));
  await symlink(outside, f.rootDirectory);
  assertError(await f.create('Escape', 'root-swapped'), 409, 'ROOT_CHANGED');
  assertError(await f.request('/api/workspace'), 409, 'ROOT_CHANGED');
  assert.deepEqual(await readdir(outside), []);
  await f.app.shutdown();
  await assert.rejects(createApp(f.config), { code: 'CATALOG_ROOT_MISMATCH' });
});

test('pending + 正确持久归属标记在重启时恢复 ready，不另建目录', async (t) => {
  const f = await fixture(t);
  const first = await f.create('Recovered', 'recover-marker');
  await f.app.shutdown();
  const catalog = await f.catalog();
  catalog.projects = [];
  catalog.operations[0].status = 'pending';
  delete catalog.operations[0].project.identity;
  await f.saveCatalog(catalog);
  await f.boot();
  const inspected = await f.request('/api/projects/operations/recover-marker');
  assert.equal(inspected.status, 200);
  assert.deepEqual(inspected.body, { project: first.body.project, replayed: true });
  assert.equal((await f.catalog()).operations[0].status, 'ready');
  assert.deepEqual(await readdir(f.rootDirectory), ['Recovered']);
});

test('pending 缺目录或归属标记时持久记录 unknown，不重放、不接管陌生目录', async (t) => {
  const f = await fixture(t);
  const absent = await f.create('InterruptedMissing', 'pending-missing');
  const unknown = await f.create('InterruptedForeign', 'pending-foreign');
  const linked = await f.create('InterruptedLink', 'pending-link');
  await f.app.shutdown();
  await rm(absent.body.project.directory, { recursive: true });
  await rm(path.join(unknown.body.project.directory, PROJECT_MARKER));
  const outside = path.join(f.temporary, 'claim-outside');
  await rename(linked.body.project.directory, outside);
  await symlink(outside, linked.body.project.directory);
  const catalog = await f.catalog();
  catalog.projects = [];
  for (const operation of catalog.operations) {
    operation.status = 'pending';
    delete operation.project.identity;
  }
  await f.saveCatalog(catalog);
  await f.boot();
  for (const operationId of ['pending-missing', 'pending-foreign', 'pending-link']) {
    const inspected = await f.request(`/api/projects/operations/${operationId}`);
    assertError(inspected, 409, 'OPERATION_OUTCOME_UNKNOWN');
    assert.equal(inspected.body.operationStatus, 'failed');
  }
  assertError(
    await f.create('InterruptedMissing', 'pending-missing'),
    409,
    'OPERATION_OUTCOME_UNKNOWN',
  );
  await assert.rejects(lstat(absent.body.project.directory), { code: 'ENOENT' });
  assert.equal(
    (await f.catalog()).operations.every((entry) => entry.status === 'failed'),
    true,
  );
  assert.deepEqual((await f.request('/api/workspace')).body.projects, []);
  await f.restart();
  assertError(
    await f.request('/api/projects/operations/pending-foreign'),
    409,
    'OPERATION_OUTCOME_UNKNOWN',
  );
});

test('ready 持久化失败真实返回500，保留 pending 并支持同进程检查及重启恢复', async (t) => {
  const f = await fixture(t);
  const originalPersist = f.app.directoryAdapter._persist.bind(f.app.directoryAdapter);
  let failReady = true;
  f.app.directoryAdapter._persist = async (next) => {
    if (failReady && next.operations.some((entry) => entry.status === 'ready'))
      throw new AppError(500, 'PERSISTENCE_WRITE_FAILED', '测试模拟 ready 写入失败。');
    return originalPersist(next);
  };
  const failed = await f.create('RecoverWrite', 'recover-write');
  assertError(failed, 500, 'PERSISTENCE_WRITE_FAILED');
  assert.equal(failed.body.operationStatus, 'pending');
  assert.equal((await f.catalog()).operations[0].status, 'pending');
  assert.ok((await lstat(path.join(f.rootDirectory, 'RecoverWrite'))).isDirectory());
  failReady = false;
  const inspected = await f.request('/api/projects/operations/recover-write');
  assert.equal(inspected.status, 200);
  assert.equal(inspected.body.project.directoryStatus, 'ready');
  assert.equal((await f.create('RecoverWrite', 'recover-write')).status, 200);
  await f.restart();
  assert.deepEqual(
    (await f.request('/api/projects/operations/recover-write')).body,
    inspected.body,
  );
  assert.deepEqual(await readdir(f.rootDirectory), ['RecoverWrite']);
});

test('HTTP 响应断开后操作继续记录，GET 核对结果且同 ID 不重复创建', async (t) => {
  const f = await fixture(t);
  let entered;
  let release;
  const creating = new Promise((resolve) => {
    entered = resolve;
  });
  const resume = new Promise((resolve) => {
    release = resolve;
  });
  const writeClaim = f.app.directoryAdapter._writeClaim.bind(f.app.directoryAdapter);
  f.app.directoryAdapter._writeClaim = async (...args) => {
    entered();
    await resume;
    return writeClaim(...args);
  };
  const url = new URL(f.url);
  const body = JSON.stringify({ name: 'Disconnected', operationId: 'disconnected' });
  const request = http.request({
    hostname: url.hostname,
    port: url.port,
    path: '/api/projects',
    method: 'POST',
    headers: { ...jsonHeaders, 'Content-Length': Buffer.byteLength(body) },
  });
  const disconnected = new Promise((resolve) => {
    request.on('error', resolve);
  });
  request.end(body);
  await creating;
  request.destroy();
  await disconnected;
  release();
  await f.app.directoryAdapter.tail;
  const inspected = await f.request('/api/projects/operations/disconnected');
  assert.equal(inspected.status, 200);
  assert.equal(inspected.body.project.directoryStatus, 'ready');
  const replay = await f.create('Disconnected', 'disconnected');
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, inspected.body);
  assert.deepEqual(await readdir(f.rootDirectory), ['Disconnected']);
});

test('实际 catalog rename 失败返回500且 mkdir 未执行，不伪报成功', async (t) => {
  const f = await fixture(t);
  const catalogPath = path.join(f.dataDirectory, CATALOG_FILE);
  const saved = await readFile(catalogPath, 'utf8');
  await rm(catalogPath);
  await mkdir(catalogPath);
  const result = await f.create('NoWrite', 'write-failed');
  assertError(result, 500, 'PERSISTENCE_WRITE_FAILED');
  assert.equal(result.body.operationStatus, 'unrecorded');
  assert.deepEqual(await readdir(f.rootDirectory), []);
  assertError(await f.request('/api/projects/operations/write-failed'), 404, 'OPERATION_NOT_FOUND');
  await rm(catalogPath, { recursive: true });
  await writeFile(catalogPath, saved);
  assert.equal((await f.create('NoWrite', 'write-failed')).status, 201);
});

test('确定创建失败保留原错误和可查询 failed 状态，重启后同 ID 不重复 mkdir', async (t) => {
  const f = await fixture(t);
  const originalOpen = f.app.directoryAdapter._openProject.bind(f.app.directoryAdapter);
  f.app.directoryAdapter._openProject = async () => {
    throw new Error('simulated directory verification failure');
  };
  const failed = await f.create('KnownFailure', 'known-failure');
  assertError(failed, 500, 'DIRECTORY_CREATE_FAILED');
  assert.equal(failed.body.operationStatus, 'failed');
  f.app.directoryAdapter._openProject = originalOpen;
  assertError(
    await f.request('/api/projects/operations/known-failure'),
    500,
    'DIRECTORY_CREATE_FAILED',
  );
  assertError(await f.create('KnownFailure', 'known-failure'), 500, 'DIRECTORY_CREATE_FAILED');
  await f.restart();
  assertError(
    await f.request('/api/projects/operations/known-failure'),
    500,
    'DIRECTORY_CREATE_FAILED',
  );
  assert.deepEqual(await readdir(f.rootDirectory), ['KnownFailure']);
  assert.equal((await f.catalog()).operations[0].status, 'failed');
});

test('坏 JSON、null、错误 schema、目录越界、catalog symlink 均保留原数据并使启动失败', async (t) => {
  const f = await fixture(t);
  await f.create('Valid', 'catalog-original');
  await f.app.shutdown();
  const original = await f.catalog();
  const values = ['{broken', 'null', 'false', '{}', JSON.stringify({ ...original, version: 2 })];
  const escaped = structuredClone(original);
  escaped.projects[0].directory = path.join(f.temporary, 'outside');
  escaped.operations[0].project.directory = escaped.projects[0].directory;
  values.push(JSON.stringify(escaped));
  const duplicate = structuredClone(original);
  duplicate.operations.push(duplicate.operations[0]);
  values.push(JSON.stringify(duplicate));
  for (const value of values) {
    await writeFile(path.join(f.dataDirectory, CATALOG_FILE), value);
    await assert.rejects(createApp(f.config), { code: 'CATALOG_INVALID' });
    assert.equal(await readFile(path.join(f.dataDirectory, CATALOG_FILE), 'utf8'), value);
  }
  const outside = path.join(f.temporary, 'private-catalog');
  await writeFile(outside, JSON.stringify(original));
  await rm(path.join(f.dataDirectory, CATALOG_FILE));
  await symlink(outside, path.join(f.dataDirectory, CATALOG_FILE));
  await assert.rejects(createApp(f.config), { code: 'CATALOG_INVALID' });
  assert.equal((await lstat(path.join(f.dataDirectory, CATALOG_FILE))).isSymbolicLink(), true);
  assert.equal(await readFile(outside, 'utf8'), JSON.stringify(original));
});

test('不同 root 使用同一 catalog 会报错，已有项目记录不丢失', async (t) => {
  const f = await fixture(t);
  await f.create('Original', 'different-root');
  await f.app.shutdown();
  const saved = await readFile(path.join(f.dataDirectory, CATALOG_FILE), 'utf8');
  const otherRoot = path.join(f.temporary, 'other-root');
  await mkdir(otherRoot);
  await assert.rejects(createApp({ ...f.config, rootDirectory: otherRoot }), {
    code: 'CATALOG_ROOT_MISMATCH',
  });
  assert.equal(await readFile(path.join(f.dataDirectory, CATALOG_FILE), 'utf8'), saved);
});

test('数据目录运行时被 symlink 替换时不向链接目标写入', async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.temporary, 'outside-data');
  await mkdir(outside);
  await rename(f.dataDirectory, path.join(f.temporary, 'old-data'));
  await symlink(outside, f.dataDirectory);
  assertError(await f.create('NoDataEscape', 'data-swap'), 500, 'PERSISTENCE_WRITE_FAILED');
  assert.deepEqual(await readdir(outside), []);
  assert.deepEqual(await readdir(f.rootDirectory), []);
});

test('Origin 同源、无 Origin、Vite 保留 Host 均通过，跨 Origin 与 null 被拦截', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/health', { headers: { Origin: f.url } })).status, 200);
  assert.equal(
    (await f.create('SameOrigin', 'same-origin', { headers: { ...jsonHeaders, Origin: f.url } }))
      .status,
    201,
  );
  for (const origin of [
    'http://evil.example',
    'null',
    `${f.url}/path`,
    `${f.url}?bad=1`,
    'not a URL',
  ]) {
    assertError(
      await f.request('/api/health', { headers: { Origin: origin } }),
      403,
      'ORIGIN_NOT_ALLOWED',
    );
    assertError(
      await f.create('Blocked', 'origin-blocked', { headers: { ...jsonHeaders, Origin: origin } }),
      403,
      'ORIGIN_NOT_ALLOWED',
    );
  }
  const proxied = await rawRequest(f.url, {
    pathname: '/api/health',
    headers: { Host: '127.0.0.1:4174', Origin: 'http://127.0.0.1:4174' },
  });
  assert.equal(proxied.status, 200);
  assertError(
    await rawRequest(f.url, { pathname: '/api/health', headers: { Host: 'bad/host' } }),
    400,
    'INVALID_HOST',
  );
  assert.equal((await f.request('/api/workspace')).body.projects.length, 1);
});

test('变更请求要求自定义 header、JSON Content-Type 和 UTF-8，GET不要求', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/workspace')).status, 200);
  assertError(
    await f.create('Header', 'header-1', { headers: { 'Content-Type': 'application/json' } }),
    403,
    'CLIENT_HEADER_REQUIRED',
  );
  assertError(
    await f.create('Header', 'header-1', { headers: { ...jsonHeaders, 'X-M-Aigent': '0' } }),
    403,
    'CLIENT_HEADER_REQUIRED',
  );
  assertError(
    await f.create('Header', 'header-1', {
      headers: { 'X-M-Aigent': '1', 'Content-Type': 'text/plain' },
    }),
    415,
    'JSON_CONTENT_TYPE_REQUIRED',
  );
  assertError(
    await f.create('Header', 'header-1', {
      headers: { ...jsonHeaders, 'Content-Type': 'application/json; charset=utf-16' },
    }),
    415,
    'UTF8_REQUIRED',
  );
  assertError(await f.create('Header', 'header-1', { body: '{"bad"' }), 400, 'INVALID_JSON');
  assertError(await f.create('Header', 'header-1', { body: '' }), 400, 'INVALID_JSON');
  assertError(
    await rawRequest(f.url, {
      pathname: '/api/projects',
      method: 'POST',
      headers: jsonHeaders,
      chunks: [Buffer.from([0xff])],
    }),
    400,
    'INVALID_JSON',
  );
  assert.equal(
    (
      await f.create('Header', 'header-1', {
        headers: { ...jsonHeaders, 'Content-Type': 'application/json; charset=UTF-8' },
      })
    ).status,
    201,
  );
});

test('已知 Content-Length 与 chunked JSON 都受 body limit 限制，之后服务仍可用', async (t) => {
  const f = await fixture(t, { bodyLimit: 128 });
  assertError(await f.create('a'.repeat(300), 'too-large'), 413, 'BODY_TOO_LARGE');
  const chunked = await rawRequest(f.url, {
    pathname: '/api/projects',
    method: 'POST',
    headers: jsonHeaders,
    chunks: ['{"name":"', 'b'.repeat(100), 'c'.repeat(100), '","operationId":"chunked"}'],
  });
  assertError(chunked, 413, 'BODY_TOO_LARGE');
  assert.equal((await f.create('Small', 'small')).status, 201);
  assert.equal((await f.request('/api/health')).status, 200);
});

test('静态资源提供 MIME、HEAD、SPA fallback；不存在 assets 和 API 不返回 HTML', async (t) => {
  const f = await fixture(t);
  const home = await f.request('/');
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /^text\/html/);
  assert.match(home.body, /M-Aigent 测试/);
  for (const [file, type] of [
    ['app.js', 'text/javascript'],
    ['app.css', 'text/css'],
    ['logo.svg', 'image/svg+xml'],
    ['font.woff2', 'font/woff2'],
  ]) {
    const asset = await f.request(`/assets/${file}`);
    assert.equal(asset.status, 200);
    assert.ok(asset.headers.get('content-type').startsWith(type));
    assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
  }
  const head = await f.request('/assets/app.js', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  assert.equal(
    Number(head.headers.get('content-length')),
    Buffer.byteLength('console.log("test");'),
  );
  assert.equal(
    (await f.request('/projects/some-project', { headers: { Accept: 'text/html' } })).body,
    home.body,
  );
  assertError(await f.request('/assets/missing.js'), 404, 'STATIC_NOT_FOUND');
  assertError(await f.request('/assets/missing'), 404, 'STATIC_NOT_FOUND');
  assertError(await f.request('/missing.js'), 404, 'STATIC_NOT_FOUND');
  assertError(
    await f.request('/route', { headers: { Accept: 'application/json' } }),
    404,
    'STATIC_NOT_FOUND',
  );
  assertError(
    await f.request('/api/missing', { headers: { Accept: 'text/html' } }),
    404,
    'API_NOT_FOUND',
  );
  assertError(await f.request('/', { method: 'POST' }), 405, 'METHOD_NOT_ALLOWED');
});

test('静态路径穿越、编码错误和目录外 symlink 不泄露文件', async (t) => {
  const f = await fixture(t);
  const secret = path.join(f.temporary, 'private.txt');
  await writeFile(secret, 'PRIVATE_CONTENT_SHOULD_NOT_APPEAR');
  await symlink(secret, path.join(f.staticDirectory, 'assets/private.txt'));
  await symlink(f.temporary, path.join(f.staticDirectory, 'assets/outside'));
  for (const pathname of [
    '/../private.txt',
    '/%2e%2e/private.txt',
    '/assets/../../private.txt',
    '/assets/%2e%2e/%2e%2e/private.txt',
  ])
    assertError(await rawRequest(f.url, { pathname }), 403, 'PATH_OUTSIDE_STATIC_ROOT');
  for (const pathname of ['/bad%00name', '/bad%5cname', '/bad%zz'])
    assertError(await rawRequest(f.url, { pathname }), 400, 'INVALID_PATH');
  assertError(await f.request('/assets/private.txt'), 403, 'PATH_OUTSIDE_STATIC_ROOT');
  assertError(await f.request('/assets/outside/private.txt'), 403, 'PATH_OUTSIDE_STATIC_ROOT');
});

test('静态目录缺失仍提供 health 和目录 API，并返回明确静态资源错误', async (t) => {
  const f = await fixture(t, { boot: false });
  await f.boot({ staticDirectory: path.join(f.temporary, 'not-built') });
  assert.equal((await f.request('/api/health')).status, 200);
  assert.equal((await f.create('ApiOnly', 'api-only')).status, 201);
  assertError(await f.request('/'), 503, 'STATIC_UNAVAILABLE');
});

test('环境变量 root/data 和 startServer 随机端口可用，不依赖 Node TS strip', async (t) => {
  const f = await fixture(t, { boot: false });
  const saved = Object.fromEntries(
    ['MAIGENT_ROOT', 'MAIGENT_DATA_DIR', 'MAIGENT_HOST', 'MAIGENT_PORT'].map((key) => [
      key,
      process.env[key],
    ]),
  );
  Object.assign(process.env, {
    MAIGENT_ROOT: f.rootDirectory,
    MAIGENT_DATA_DIR: f.dataDirectory,
    MAIGENT_HOST: '127.0.0.1',
    MAIGENT_PORT: '0',
  });
  try {
    const app = await startServer({
      staticDirectory: f.staticDirectory,
      modelGateway: idleGateway(),
    });
    f.apps.add(app);
    assert.equal(app.config.rootDirectory, f.rootDirectory);
    assert.equal(app.config.dataDirectory, f.dataDirectory);
    assert.equal(app.address().address, '127.0.0.1');
    assert.ok(app.address().port > 0);
    await app.shutdown();
    for (const port of ['abc', '-1', '65536', ''])
      await assert.rejects(startServer({ ...f.config, port }), { code: 'INVALID_PORT_CONFIG' });
    await assert.rejects(createApp({ ...f.config, bodyLimit: 0 }), { code: 'INVALID_BODY_LIMIT' });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('入口短期子进程响应 SIGTERM/SIGINT 后优雅退出，不留长期服务', async (t) => {
  const f = await fixture(t, { boot: false });
  const entry = fileURLToPath(new URL('../apps/server/server.mjs', import.meta.url));
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const child = spawn(process.execPath, [entry], {
      env: {
        ...process.env,
        MAIGENT_ROOT: f.rootDirectory,
        MAIGENT_DATA_DIR: f.dataDirectory,
        MAIGENT_HOST: '127.0.0.1',
        MAIGENT_PORT: '0',
        MAIGENT_AUTO_START_EMBEDDED: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let errors = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      errors += chunk;
    });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('entry startup timeout')), process.platform === 'android' ? 30000 : 5000);
        const onExit = () => {
          clearTimeout(timer);
          reject(new Error(`entry exited before startup: ${errors}`));
        };
        child.once('exit', onExit);
        child.stdout.on('data', (chunk) => {
          output += chunk;
          if (output.includes('M-Aigent 已启动')) {
            clearTimeout(timer);
            child.removeListener('exit', onExit);
            resolve();
          }
        });
        child.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
      const exited = once(child, 'exit');
      child.kill(signal);
      const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
      const [code, exitSignal] = await exited;
      clearTimeout(timeout);
      assert.equal(code, 0, errors);
      assert.equal(exitSignal, null);
      assert.match(output, new RegExp(signal));
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }
});

test('适配器可独立替换；关闭后新调用返回明确错误', async (t) => {
  const f = await fixture(t, { boot: false });
  const adapter = new LocalDirectoryAdapter(f.config);
  // Register before assertions: failed assertions must not leak Node 26 FileHandles (3.7.0).
  t.after(() => adapter.close());
  await adapter.initialize();
  assert.deepEqual(await adapter.getWorkspace(), { rootDirectory: f.rootDirectory, projects: [] });
  await adapter.close();
  await assert.rejects(adapter.getWorkspace(), { code: 'ADAPTER_CLOSED' });
  let closed = false;
  const replacement = {
    rootDirectory: '/fixture/root',
    async initialize() {},
    async getWorkspace() {
      return { rootDirectory: this.rootDirectory, projects: [] };
    },
    async createProject() {
      return {
        project: {
          id: 'fixture-project',
          name: '替换适配器',
          directory: '/fixture/root/替换适配器',
          createdAt: '2026-01-01T00:00:00.000Z',
          directoryStatus: 'ready',
        },
        replayed: false,
      };
    },
    async getOperation() {
      throw new AppError(404, 'OPERATION_NOT_FOUND', '测试操作不存在。');
    },
    async close() {
      closed = true;
    },
  };
  // This adapter intentionally exposes a non-filesystem root. Inject the independent
  // chat boundary rather than weakening the real SQLite store's root binding.
  const chatStore = { async initialize() {}, async close() {} };
  await f.boot({ adapter: replacement, chatStore });
  assert.equal((await f.request('/api/health')).body.rootDirectory, '/fixture/root');
  assert.equal((await f.create('替换适配器', 'fixture')).status, 201);
  await f.app.shutdown();
  assert.equal(closed, true);
});
