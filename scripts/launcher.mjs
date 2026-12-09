#!/usr/bin/env node
// M-Aigent launcher: one-click start/stop without a terminal dance.
//
//   node scripts/launcher.mjs start   (or double-click start.sh / start.bat)
//   node scripts/launcher.mjs stop    (or double-click stop.sh / stop.bat)
//
// start: if M-Aigent already answers on the port, just open the browser.
// If the port is taken by something else, say so and touch nothing.
// Otherwise install/build if needed, start the server detached with logs
// under .data/logs/server.log, wait for the health check, open browser.
// stop: terminate the pid recorded in .data/server.pid (never guess-kill
// whatever happens to hold the port).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectDirectory = fileURLToPath(new URL('../', import.meta.url));

export function launcherConfig(env = process.env) {
  const host = env.MAIGENT_HOST?.trim() || '127.0.0.1';
  const rawPort = env.MAIGENT_PORT?.trim() || '4173';
  const port = /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
  const dataDirectory = env.MAIGENT_DATA_DIR?.trim()
    ? path.resolve(env.MAIGENT_DATA_DIR.trim())
    : path.join(projectDirectory, '.data');
  return {
    host,
    port,
    dataDirectory,
    logFile: path.join(dataDirectory, 'logs', 'server.log'),
    pidFile: path.join(dataDirectory, 'server.pid'),
    url: `http://${host.includes(':') ? `[${host}]` : host}:${port}/`,
    noOpen: env.MAIGENT_NO_OPEN === '1',
  };
}

export function probeHealth({ host, port }, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const request = http.get(
      { host, port, path: '/api/health', timeout: timeoutMs },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          if (body.length < 8192) body += chunk;
        });
        response.on('end', () => {
          let parsed = null;
          try {
            parsed = JSON.parse(body);
          } catch {
            parsed = null;
          }
          resolve({
            reachable: true,
            isMaigent: response.statusCode === 200 && parsed?.service === 'm-aigent',
            statusCode: response.statusCode,
            body: parsed,
          });
        });
      },
    );
    request.on('timeout', () => {
      request.destroy();
      resolve({ reachable: false, isMaigent: false });
    });
    request.on('error', (error) => {
      resolve({
        reachable: error?.code !== 'ECONNREFUSED' && error?.code !== 'ECONNRESET',
        isMaigent: false,
        errorCode: error?.code,
      });
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitForHealth(config, { timeoutMs = 60_000, probe = probeHealth } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const health = await probe(config);
    if (health.isMaigent) return health;
    if (Date.now() >= deadline) return health;
    await sleep(500);
  }
}

export function openBrowser(
  url,
  { platform = process.platform, env = process.env, spawnFn = spawn } = {},
) {
  // Termux on Android has no xdg-open by default; termux-open-url is the way.
  const isTermux = Boolean(env.TERMUX_VERSION) || (env.PREFIX ?? '').includes('com.termux');
  const [command, args] =
    platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : platform === 'darwin'
        ? ['open', [url]]
        : isTermux
          ? ['termux-open-url', [url]]
          : ['xdg-open', [url]];
  try {
    const child = spawnFn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on?.('error', () => {});
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

function npmCliPath() {
  const besideNode = path.join(
    path.dirname(process.execPath),
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );
  const unixLayout = path.join(
    path.dirname(process.execPath),
    '..',
    'lib',
    'node_modules',
    'npm',
    'bin',
    'npm-cli.js',
  );
  if (existsSync(besideNode)) return besideNode;
  if (existsSync(unixLayout)) return unixLayout;
  return null;
}

function runNpm(args) {
  const cli = npmCliPath();
  const result = cli
    ? spawnSync(process.execPath, [cli, ...args], { cwd: projectDirectory, stdio: 'inherit' })
    : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
        cwd: projectDirectory,
        stdio: 'inherit',
        shell: process.platform === 'win32',
      });
  return result.status ?? 1;
}

export async function startService(config, deps = {}) {
  const log = deps.log ?? console.log;
  const probe = deps.probe ?? probeHealth;
  if (!Number.isInteger(config.port) || config.port <= 0 || config.port > 65535)
    return { ok: false, message: 'MAIGENT_PORT 请填写 1–65535 的整数端口。' };
  const existing = await probe(config);
  if (existing.isMaigent) {
    log(`M-Aigent 已在运行：${config.url}`);
    if (!config.noOpen) (deps.open ?? openBrowser)(config.url);
    return { ok: true, alreadyRunning: true, url: config.url };
  }
  if (existing.reachable)
    return {
      ok: false,
      message: `端口 ${config.host}:${config.port} 已被其他程序占用（不是 M-Aigent）。请关闭占用程序，或设置 MAIGENT_PORT 换一个端口后重试。`,
    };
  if (!deps.skipPrepare) {
    if (!existsSync(path.join(projectDirectory, 'node_modules'))) {
      log('首次启动：正在安装依赖（npm ci）…');
      if ((deps.runNpm ?? runNpm)(['ci']) !== 0)
        return { ok: false, message: '依赖安装失败，请在项目目录手动运行 npm ci 查看报错。' };
    }
    if (!existsSync(path.join(projectDirectory, 'apps', 'web', 'dist', 'index.html'))) {
      log('首次启动：正在构建前端（npm run build）…');
      if ((deps.runNpm ?? runNpm)(['run', 'build']) !== 0)
        return {
          ok: false,
          message: '前端构建失败，请在项目目录手动运行 npm run build 查看报错。',
        };
    }
  }
  mkdirSync(path.dirname(config.logFile), { recursive: true });
  const logFd = openSync(config.logFile, 'a');
  const spawnFn = deps.spawnFn ?? spawn;
  const child = spawnFn(
    process.execPath,
    [path.join(projectDirectory, 'apps', 'server', 'server.mjs')],
    {
      cwd: projectDirectory,
      detached: true,
      windowsHide: true,
      env: { ...process.env, MAIGENT_HOST: config.host, MAIGENT_PORT: String(config.port) },
      stdio: ['ignore', logFd, logFd],
    },
  );
  if (!child.pid) return { ok: false, message: `服务进程启动失败，请查看日志：${config.logFile}` };
  writeFileSync(config.pidFile, `${child.pid}\n`);
  child.unref?.();
  log(`正在启动 M-Aigent（进程 ${child.pid}），日志：${config.logFile}`);
  const health = await waitForHealth(config, { probe, timeoutMs: deps.healthTimeoutMs ?? 60_000 });
  if (!health.isMaigent)
    return {
      ok: false,
      pid: child.pid,
      message: `服务 60 秒内未通过健康检查，请查看日志：${config.logFile}`,
    };
  log(`M-Aigent 已启动：${config.url}`);
  if (!config.noOpen) (deps.open ?? openBrowser)(config.url);
  return { ok: true, alreadyRunning: false, pid: child.pid, url: config.url };
}

export async function stopService(config, deps = {}) {
  const log = deps.log ?? console.log;
  const probe = deps.probe ?? probeHealth;
  let pid = null;
  try {
    const raw = readFileSync(config.pidFile, 'utf8').trim();
    if (/^\d+$/.test(raw)) pid = Number(raw);
  } catch {
    pid = null;
  }
  if (!pid) {
    const health = await probe(config);
    return health.isMaigent
      ? {
          ok: false,
          message:
            '服务在运行但没有 pid 记录（可能是手动 npm start 启动的），启动器不会乱杀进程。请在启动它的终端按 Ctrl+C，或手动结束对应 Node 进程。',
        }
      : { ok: true, message: 'M-Aigent 没有在运行。' };
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    if (error?.code === 'ESRCH') {
      rmSync(config.pidFile, { force: true });
      return { ok: true, message: '记录的服务进程已不存在，清理了 pid 记录。' };
    }
    return { ok: false, message: `停止进程 ${pid} 失败：${error.message}` };
  }
  const deadline = Date.now() + 15_000;
  for (;;) {
    const health = await probe(config);
    if (!health.isMaigent) break;
    if (Date.now() >= deadline)
      return {
        ok: false,
        message: `已向进程 ${pid} 发送停止信号，但服务 15 秒内仍在响应，请查看日志：${config.logFile}`,
      };
    await sleep(400);
  }
  rmSync(config.pidFile, { force: true });
  log('M-Aigent 已停止。');
  return { ok: true, pid, message: 'M-Aigent 已停止。' };
}

const direct = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (direct) {
  const action = process.argv[2] ?? 'start';
  const config = launcherConfig();
  const run = action === 'stop' ? stopService(config) : startService(config);
  run
    .then((result) => {
      if (!result.ok) {
        console.error(result.message);
        process.exitCode = 1;
      } else if (result.message) console.log(result.message);
    })
    .catch((error) => {
      console.error(`启动器异常：${error?.message ?? error}`);
      process.exitCode = 1;
    });
}
