import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scheduleSelfRestart } from '../apps/server/restart.mjs';
import {
  launcherConfig,
  openBrowser,
  probeHealth,
  waitForHealth,
  startService,
  stopService,
} from '../scripts/launcher.mjs';

const projectDirectory = fileURLToPath(new URL('../', import.meta.url));

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('scheduleSelfRestart spawns detached guardian with fixed argv', async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'maigent-restart-'));
  const calls = [];
  const result = scheduleSelfRestart({
    projectDirectory,
    dataDirectory,
    host: '127.0.0.1',
    port: 4173,
    pid: 4242,
    spawnFn: (command, args, options) => {
      calls.push({ command, args, options });
      return { pid: 777, unref() {} };
    },
  });
  assert.equal(result.helperPid, 777);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args[0].endsWith(path.join('scripts', 'restart-helper.mjs')));
  assert.deepEqual(calls[0].args.slice(1, 7), [
    '--pid',
    '4242',
    '--host',
    '127.0.0.1',
    '--port',
    '4173',
  ]);
  assert.equal(calls[0].options.detached, true);
});

test('restart guardian waits for old pid and port, then starts new server', async () => {
  // Fake project whose server.mjs is a tiny health server.
  const root = await mkdtemp(path.join(os.tmpdir(), 'maigent-guardian-'));
  await mkdir(path.join(root, 'apps', 'server'), { recursive: true });
  await mkdir(path.join(root, 'logs'), { recursive: true });
  const port = await freePort();
  await writeFile(
    path.join(root, 'apps', 'server', 'server.mjs'),
    `import http from 'node:http';
     http.createServer((req, res) => {
       res.writeHead(200, { 'Content-Type': 'application/json' });
       res.end(JSON.stringify({ status: 'ok', service: 'm-aigent', bootId: 'new' }));
     }).listen(Number(process.env.MAIGENT_PORT), process.env.MAIGENT_HOST);`,
  );
  // Old process: holds the port, exits after 600ms on its own.
  const old = spawn(
    process.execPath,
    [
      '-e',
      `require('node:http').createServer().listen(${port}, '127.0.0.1');
       setTimeout(() => process.exit(0), 600);`,
    ],
    { stdio: 'ignore' },
  );
  await new Promise((resolve) => setTimeout(resolve, 250));
  const statusFile = path.join(root, 'logs', 'restart-status.json');
  const helper = spawn(
    process.execPath,
    [
      path.join(projectDirectory, 'scripts', 'restart-helper.mjs'),
      '--pid',
      String(old.pid),
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--cwd',
      root,
      '--log',
      path.join(root, 'logs', 'server.log'),
      '--status',
      statusFile,
      '--pid-file',
      path.join(root, 'server.pid'),
    ],
    { stdio: 'ignore' },
  );
  const helperExit = await new Promise((resolve) => helper.once('close', resolve));
  assert.equal(helperExit, 0);
  const status = JSON.parse(await readFile(statusFile, 'utf8'));
  assert.equal(status.phase, 'started');
  assert.ok(status.newPid > 0);
  const health = await waitForHealth({ host: '127.0.0.1', port }, { timeoutMs: 10_000 });
  assert.equal(health.isMaigent, true);
  assert.equal(health.body.bootId, 'new');
  process.kill(status.newPid, 'SIGTERM');
});

test('launcher start detects already-running service and only opens browser', async () => {
  const config = launcherConfig({ MAIGENT_PORT: '4999' });
  let opened = null;
  const result = await startService(config, {
    log: () => {},
    probe: async () => ({ reachable: true, isMaigent: true }),
    open: (url) => {
      opened = url;
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.alreadyRunning, true);
  assert.equal(opened, 'http://127.0.0.1:4999/');
});

test('launcher start refuses a port held by another program', async () => {
  const config = launcherConfig({ MAIGENT_PORT: '4999' });
  const result = await startService(config, {
    log: () => {},
    probe: async () => ({ reachable: true, isMaigent: false }),
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /已被其他程序占用/);
});

test('launcher stop without pid record never guess-kills', async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'maigent-launcher-'));
  const config = {
    ...launcherConfig({ MAIGENT_PORT: '4999' }),
    dataDirectory,
    pidFile: path.join(dataDirectory, 'server.pid'),
  };
  const running = await stopService(config, {
    log: () => {},
    probe: async () => ({ reachable: true, isMaigent: true }),
  });
  assert.equal(running.ok, false);
  assert.match(running.message, /不会乱杀/);
  const stopped = await stopService(config, {
    log: () => {},
    probe: async () => ({ reachable: false, isMaigent: false }),
  });
  assert.equal(stopped.ok, true);
});

test('openBrowser picks platform command including Termux', () => {
  const calls = [];
  const spawnFn = (command, args) => {
    calls.push([command, ...args]);
    return { on() {}, unref() {} };
  };
  openBrowser('http://127.0.0.1:4173/', { platform: 'win32', env: {}, spawnFn });
  openBrowser('http://127.0.0.1:4173/', { platform: 'darwin', env: {}, spawnFn });
  openBrowser('http://127.0.0.1:4173/', { platform: 'linux', env: {}, spawnFn });
  openBrowser('http://127.0.0.1:4173/', {
    platform: 'linux',
    env: { TERMUX_VERSION: '1' },
    spawnFn,
  });
  assert.deepEqual(
    calls.map((call) => call[0]),
    ['cmd', 'open', 'xdg-open', 'termux-open-url'],
  );
});
