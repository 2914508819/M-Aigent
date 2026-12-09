import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAboutService } from '../apps/server/about-update.mjs';

async function fixtureProject() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'maigent-about-'));
  await mkdir(path.join(root, 'scripts'), { recursive: true });
  await mkdir(path.join(root, 'runtime', 'magpie', 'linux-amd64'), { recursive: true });
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ version: '9.8.7.6' }));
  await writeFile(
    path.join(root, 'scripts', 'magpie-source-lock.json'),
    JSON.stringify({
      version: '0.1.4989-maigent.1',
      source: { commit: 'a'.repeat(40), goVersion: 'go1.26.8' },
    }),
  );
  await writeFile(
    path.join(root, 'runtime', 'magpie', 'linux-amd64', 'manifest.json'),
    JSON.stringify({ version: '0.1.4989-maigent.1', source: { commit: 'a'.repeat(40) } }),
  );
  return root;
}

function fakeGit({
  behind = '0',
  failFetch = false,
  changedFiles = 'apps/web/src/App.tsx',
  failBuild = false,
} = {}) {
  const calls = [];
  const runner = async (command, args) => {
    calls.push([command, ...args]);
    const key = args.join(' ');
    if (key === 'rev-parse --is-inside-work-tree') return { code: 0, stdout: 'true\n', stderr: '' };
    if (key === 'remote') return { code: 0, stdout: 'origin\n', stderr: '' };
    if (key === 'rev-parse --abbrev-ref HEAD') return { code: 0, stdout: 'main\n', stderr: '' };
    if (key.startsWith('fetch'))
      return failFetch
        ? {
            code: 128,
            stdout: '',
            stderr: 'fatal: Authentication failed for https://user:secret@github.com/x/y.git',
          }
        : { code: 0, stdout: '', stderr: '' };
    if (key === 'rev-parse HEAD') return { code: 0, stdout: `${'1'.repeat(40)}\n`, stderr: '' };
    if (key.startsWith('rev-parse refs/'))
      return { code: 0, stdout: `${'2'.repeat(40)}\n`, stderr: '' };
    if (key.startsWith('rev-list --count HEAD..'))
      return { code: 0, stdout: `${behind}\n`, stderr: '' };
    if (key.startsWith('rev-list --count refs/')) return { code: 0, stdout: '0\n', stderr: '' };
    if (key.startsWith('pull')) return { code: 0, stdout: 'Fast-forward\n', stderr: '' };
    if (key.startsWith('diff --name-only'))
      return { code: 0, stdout: `${changedFiles}\n`, stderr: '' };
    if (
      args.some((arg) => arg.endsWith('npm-cli.js')) ||
      command === 'npm' ||
      command === 'npm.cmd'
    ) {
      if (args.includes('build') && failBuild)
        return { code: 1, stdout: '', stderr: 'build exploded' };
      return { code: 0, stdout: 'npm ok\n', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: `unexpected ${key}` };
  };
  return { runner, calls };
}

test('about info reads app, magpie manifest, node and directories', async () => {
  const root = await fixtureProject();
  const service = createAboutService({
    projectDirectory: root,
    dataDirectory: '/data',
    runner: async () => ({ code: 1, stdout: '', stderr: '' }),
    nodeVersion: 'v24.0.0',
    platform: 'linux',
    arch: 'x64',
  });
  const info = await service.info();
  assert.equal(info.app.version, '9.8.7.6');
  assert.equal(info.magpie.version, '0.1.4989-maigent.1');
  assert.equal(info.magpie.built, true);
  assert.equal(info.magpie.sourceCommit, 'a'.repeat(40));
  assert.equal(info.node, 'v24.0.0');
  assert.equal(info.dataDirectory, '/data');
});

test('non-git directory explains how to update instead of pretending', async () => {
  const root = await fixtureProject();
  const service = createAboutService({
    projectDirectory: root,
    dataDirectory: '/data',
    runner: async () => ({ code: 128, stdout: '', stderr: 'not a git repository' }),
  });
  const result = await service.checkAppUpdate();
  assert.equal(result.kind, 'not-git');
  assert.equal(result.updateAvailable, false);
  assert.match(result.message, /不是 git 仓库/);
  const updated = await service.updateApp();
  assert.equal(updated.updated, false);
});

test('git check reports behind count and update pulls ff-only', async () => {
  const root = await fixtureProject();
  const { runner, calls } = fakeGit({ behind: '3' });
  const service = createAboutService({ projectDirectory: root, dataDirectory: '/data', runner });
  const checked = await service.checkAppUpdate();
  assert.equal(checked.updateAvailable, true);
  assert.equal(checked.behind, 3);
  const updated = await service.updateApp();
  assert.equal(updated.updated, true);
  assert.match(updated.message, /重启服务/);
  assert.ok(calls.some((call) => call.join(' ') === 'git pull --ff-only origin main'));
});

test('full auto update: deps change runs npm ci, builds, restarts, reports steps', async () => {
  const root = await fixtureProject();
  const { runner, calls } = fakeGit({
    behind: '2',
    changedFiles: 'package-lock.json\napps/server/app.mjs',
  });
  let restarts = 0;
  const seen = [];
  const service = createAboutService({
    projectDirectory: root,
    dataDirectory: '/data',
    runner,
    restartService: async () => {
      restarts += 1;
    },
  });
  const updated = await service.updateApp((entry) => seen.push(`${entry.id}:${entry.status}`));
  assert.equal(updated.updated, true);
  assert.equal(updated.restarting, true);
  assert.equal(restarts, 1);
  assert.ok(calls.some((call) => call.includes('ci')));
  assert.ok(calls.some((call) => call.includes('build')));
  assert.deepEqual(
    updated.steps.map((entry) => `${entry.id}:${entry.status}`),
    ['check:done', 'pull:done', 'deps:done', 'build:done', 'restart:done'],
  );
  assert.ok(seen.includes('pull:running'));
});

test('full auto update skips npm ci when dependencies unchanged', async () => {
  const root = await fixtureProject();
  const { runner, calls } = fakeGit({ behind: '1' });
  const service = createAboutService({
    projectDirectory: root,
    dataDirectory: '/data',
    runner,
    restartService: async () => {},
  });
  const updated = await service.updateApp();
  assert.equal(updated.restarting, true);
  assert.ok(!calls.some((call) => call.includes('ci')));
  assert.equal(updated.steps.find((entry) => entry.id === 'deps').status, 'skipped');
});

test('build failure keeps old service and explains manual recovery', async () => {
  const root = await fixtureProject();
  const { runner } = fakeGit({ behind: '1', failBuild: true });
  let restarts = 0;
  const service = createAboutService({
    projectDirectory: root,
    dataDirectory: '/data',
    runner,
    restartService: async () => {
      restarts += 1;
    },
  });
  const updated = await service.updateApp();
  assert.equal(updated.updated, false);
  assert.equal(updated.restarting, false);
  assert.equal(restarts, 0);
  assert.match(updated.message, /构建失败/);
  assert.match(updated.message, /启动脚本/);
});

test('restartApp restarts when supported and explains when not', async () => {
  const root = await fixtureProject();
  const { runner } = fakeGit();
  const unsupported = createAboutService({
    projectDirectory: root,
    dataDirectory: '/data',
    runner,
  });
  const refused = await unsupported.restartApp();
  assert.equal(refused.restarting, false);
  assert.match(refused.message, /启动脚本/);
  let restarts = 0;
  const supported = createAboutService({
    projectDirectory: root,
    dataDirectory: '/data',
    runner,
    restartService: async () => {
      restarts += 1;
    },
  });
  const restarted = await supported.restartApp();
  assert.equal(restarted.restarting, true);
  assert.equal(restarts, 1);
});

test('fetch failure is reported honestly with credentials stripped', async () => {
  const root = await fixtureProject();
  const { runner } = fakeGit({ failFetch: true });
  const service = createAboutService({ projectDirectory: root, dataDirectory: '/data', runner });
  const result = await service.checkAppUpdate();
  assert.equal(result.kind, 'check-failed');
  assert.match(result.message, /检查更新失败/);
  assert.doesNotMatch(result.message, /secret/);
});

test('concurrent update clicks are rejected while one is running', async () => {
  const root = await fixtureProject();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const service = createAboutService({
    projectDirectory: root,
    dataDirectory: '/data',
    runner: async () => {
      await gate;
      return { code: 0, stdout: 'built\n', stderr: '' };
    },
  });
  const first = service.updateMagpie();
  await assert.rejects(service.updateMagpie(), /已有更新任务/);
  await assert.rejects(service.checkAppUpdate(), /已有更新任务/);
  release();
  const result = await first;
  assert.equal(result.updated, true);
});

test('magpie rebuild stops, builds fixed script and restarts', async () => {
  const root = await fixtureProject();
  const order = [];
  const service = createAboutService({
    projectDirectory: root,
    dataDirectory: '/data',
    runner: async (command, args) => {
      order.push(`build:${path.basename(args[0])}`);
      return { code: 0, stdout: 'Published\n', stderr: '' };
    },
    magpieStop: async () => order.push('stop'),
    magpieStart: async () => order.push('start'),
  });
  const result = await service.updateMagpie();
  assert.equal(result.updated, true);
  assert.equal(result.restarted, true);
  assert.deepEqual(order, ['stop', 'build:build-magpie.mjs', 'start']);
});

test('magpie build failure gives Go guidance and restarts old binary', async () => {
  const root = await fixtureProject();
  let started = false;
  const service = createAboutService({
    projectDirectory: root,
    dataDirectory: '/data',
    runner: async () => ({
      code: 1,
      stdout: '',
      stderr: 'Install the pinned go1.26.8 toolchain or set MAGPIE_GO',
    }),
    magpieStop: async () => {},
    magpieStart: async () => {
      started = true;
    },
  });
  const result = await service.updateMagpie();
  assert.equal(result.updated, false);
  assert.equal(started, true);
  assert.match(result.message, /Go 工具链/);
  assert.match(result.message, /旧版 Magpie 已重新启动/);
});
