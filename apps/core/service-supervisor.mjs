import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { androidNodeEnv } from './android-node-env.mjs';

// Service supervisor: the own bridge's "pull the service back up" muscle.
//
// The bridge本体 runs as its own process (scripts/bridge.mjs) so it
// survives the M-Aigent service being killed by the phone OS. This
// module is the shared implementation behind both that standalone
// bridge and the status-page buttons:
//   probe()   health-check /api/health (service === 'm-aigent')
//   start()   spawn the server detached if it is not running
//   stop()    SIGTERM the pid recorded in server.pid (never guess-kill)
//   restart() stop + start
//   watch()   guardian loop: poll health, relaunch with backoff
//
// It deliberately mirrors the launcher's conventions (same pid file,
// same log file, same health contract) so start.sh/stop.sh, the
// restart guardian and the bridge all agree on where state lives.

export const repositoryDirectory = fileURLToPath(new URL('../../', import.meta.url));

export function supervisorConfig(env = process.env, overrides = {}) {
  const host = overrides.host ?? env.MAIGENT_HOST?.trim() ?? '127.0.0.1';
  const rawPort = overrides.port ?? env.MAIGENT_PORT?.trim() ?? 4173;
  const port =
    typeof rawPort === 'number' ? rawPort : /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
  const projectDirectory = overrides.projectDirectory ?? repositoryDirectory;
  const dataDirectory =
    overrides.dataDirectory ??
    (env.MAIGENT_DATA_DIR?.trim()
      ? path.resolve(env.MAIGENT_DATA_DIR.trim())
      : path.join(projectDirectory, '.data'));
  return {
    host: host || '127.0.0.1',
    port,
    projectDirectory,
    dataDirectory,
    logFile: path.join(dataDirectory, 'logs', 'server.log'),
    bridgeLogFile: path.join(dataDirectory, 'logs', 'bridge.log'),
    pidFile: path.join(dataDirectory, 'server.pid'),
    bridgePidFile: path.join(dataDirectory, 'bridge.pid'),
    url: `http://${String(host).includes(':') ? `[${host}]` : host}:${port}/`,
    // Test seam: fake service command instead of the real server entry.
    command: overrides.command ?? null,
    env: overrides.env ?? env,
  };
}

export function probeService(config, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const request = http.get(
      { host: config.host, port: config.port, path: '/api/health', timeout: timeoutMs },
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
            running: response.statusCode === 200 && parsed?.service === 'm-aigent',
            statusCode: response.statusCode,
            version: typeof parsed?.version === 'string' ? parsed.version : null,
            bootId: typeof parsed?.bootId === 'string' ? parsed.bootId : null,
          });
        });
      },
    );
    request.on('timeout', () => {
      request.destroy();
      resolve({ reachable: false, running: false, errorCode: 'ETIMEDOUT' });
    });
    request.on('error', (error) => {
      resolve({
        reachable: error?.code !== 'ECONNREFUSED' && error?.code !== 'ECONNRESET',
        running: false,
        errorCode: error?.code ?? 'UNKNOWN',
      });
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitForService(config, { timeoutMs = 60_000, probe = probeService } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const health = await probe(config);
    if (health.running) return health;
    if (Date.now() >= deadline) return health;
    await sleep(400);
  }
}

function readPid(pidFile) {
  try {
    const raw = readFileSync(pidFile, 'utf8').trim();
    return /^\d+$/.test(raw) ? Number(raw) : null;
  } catch {
    return null;
  }
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function validPort(config) {
  return Number.isInteger(config.port) && config.port > 0 && config.port <= 65535;
}

/**
 * Start the M-Aigent service if it is not already answering health
 * checks. A port held by something else is reported, never killed.
 */
export async function startService(config, deps = {}) {
  const probe = deps.probe ?? probeService;
  const spawnFn = deps.spawnFn ?? spawn;
  if (!validPort(config))
    return { ok: false, action: 'start', message: 'MAIGENT_PORT 请填写 1–65535 的整数端口。' };
  const existing = await probe(config);
  if (existing.running)
    return {
      ok: true,
      action: 'start',
      alreadyRunning: true,
      version: existing.version,
      bootId: existing.bootId,
      url: config.url,
      message: `M-Aigent 已在运行：${config.url}`,
    };
  if (existing.reachable)
    return {
      ok: false,
      action: 'start',
      message: `端口 ${config.host}:${config.port} 已被其他程序占用（不是 M-Aigent），未拉起服务，也不会乱杀进程。`,
    };
  mkdirSync(path.dirname(config.logFile), { recursive: true });
  let logFd = 'ignore';
  try {
    logFd = openSync(config.logFile, 'a');
  } catch {
    logFd = 'ignore';
  }
  const command = config.command ?? {
    execPath: process.execPath,
    args: [path.join(config.projectDirectory, 'apps', 'server', 'server.mjs')],
  };
  const child = spawnFn(command.execPath, command.args, {
    cwd: config.projectDirectory,
    detached: true,
    windowsHide: true,
    env: {
      ...androidNodeEnv(),
      ...config.env,
      MAIGENT_HOST: config.host,
      MAIGENT_PORT: String(config.port),
      MAIGENT_DATA_DIR: config.dataDirectory,
    },
    stdio: ['ignore', logFd, logFd],
  });
  if (!child.pid)
    return {
      ok: false,
      action: 'start',
      message: `服务进程启动失败，请查看日志：${config.logFile}`,
    };
  mkdirSync(config.dataDirectory, { recursive: true });
  writeFileSync(config.pidFile, `${child.pid}\n`);
  child.unref?.();
  const health = await waitForService(config, {
    probe,
    timeoutMs: deps.healthTimeoutMs ?? 60_000,
  });
  if (!health.running)
    return {
      ok: false,
      action: 'start',
      pid: child.pid,
      message: `服务已拉起（进程 ${child.pid}）但健康检查未通过，请查看日志：${config.logFile}`,
    };
  return {
    ok: true,
    action: 'start',
    alreadyRunning: false,
    pid: child.pid,
    version: health.version,
    bootId: health.bootId,
    url: config.url,
    message: `M-Aigent 已拉起：${config.url}`,
  };
}

/**
 * Stop the service via the recorded pid only. When the recorded pid is
 * the caller itself (status page inside the service), refuse here and
 * let the app layer do a graceful self-shutdown instead.
 */
export async function stopService(config, deps = {}) {
  const probe = deps.probe ?? probeService;
  const pid = readPid(config.pidFile);
  if (!pid) {
    const health = await probe(config);
    return health.running
      ? {
          ok: false,
          action: 'stop',
          message:
            '服务在运行但没有 pid 记录（可能是手动 npm start 启动的），桥不会乱杀进程。请在启动它的终端按 Ctrl+C。',
        }
      : { ok: true, action: 'stop', message: 'M-Aigent 没有在运行。' };
  }
  if (pid === process.pid)
    return {
      ok: false,
      action: 'stop',
      self: true,
      pid,
      message: '记录的服务进程就是当前进程，需走服务自身的优雅关闭。',
    };
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    if (error?.code === 'ESRCH') {
      rmSync(config.pidFile, { force: true });
      return { ok: true, action: 'stop', message: '记录的服务进程已不存在，清理了 pid 记录。' };
    }
    return { ok: false, action: 'stop', message: `停止进程 ${pid} 失败：${error.message}` };
  }
  const deadline = Date.now() + (deps.stopTimeoutMs ?? 15_000);
  for (;;) {
    const health = await probe(config);
    if (!health.running && !pidAlive(pid)) break;
    if (Date.now() >= deadline)
      return {
        ok: false,
        action: 'stop',
        pid,
        message: `已向进程 ${pid} 发送停止信号，但服务仍未退出，请查看日志：${config.logFile}`,
      };
    await sleep(300);
  }
  rmSync(config.pidFile, { force: true });
  return { ok: true, action: 'stop', pid, message: 'M-Aigent 已停止。' };
}

export async function restartService(config, deps = {}) {
  const stopped = await stopService(config, deps);
  if (!stopped.ok) return { ...stopped, action: 'restart' };
  const started = await startService(config, deps);
  return { ...started, action: 'restart' };
}

/** Snapshot for the status page / bridge CLI. Never throws. */
export async function serviceStatus(config, deps = {}) {
  const probe = deps.probe ?? probeService;
  const health = await probe(config).catch(() => ({ reachable: false, running: false }));
  const pid = readPid(config.pidFile);
  const bridgePid = readPid(config.bridgePidFile);
  return {
    running: health.running === true,
    reachable: health.reachable === true,
    version: health.version ?? null,
    bootId: health.bootId ?? null,
    host: config.host,
    port: config.port,
    url: config.url,
    pid,
    pidAlive: pidAlive(pid),
    guardian: {
      pid: bridgePid,
      running: pidAlive(bridgePid) && bridgePid !== process.pid ? true : pidAlive(bridgePid),
    },
    logFile: config.logFile,
    bridgeLogFile: config.bridgeLogFile,
  };
}

/**
 * Guardian loop (bridge watch mode): keep the service up. Polls
 * health; when the service is down (killed by the OS, crashed),
 * relaunches it with backoff. A port held by another program is
 * reported and retried slowly, never killed. Returns a stop handle;
 * the standalone bridge process runs this until signalled.
 */
export function watchService(config, deps = {}) {
  const probe = deps.probe ?? probeService;
  const start = deps.start ?? ((cfg) => startService(cfg, deps));
  const log = deps.log ?? (() => {});
  const intervalMs = deps.intervalMs ?? 5_000;
  let stopped = false;
  let failures = 0;
  let timer = null;
  const tick = async () => {
    if (stopped) return;
    try {
      const health = await probe(config);
      if (health.running) {
        if (failures > 0) log(`服务已恢复（${config.url}）。`);
        failures = 0;
      } else if (health.reachable) {
        failures += 1;
        log(`端口 ${config.host}:${config.port} 被其他程序占用，桥不会乱杀进程，稍后重试。`);
      } else {
        failures += 1;
        log(`服务未运行，桥正在拉起（第 ${failures} 次尝试）…`);
        const result = await start(config);
        log(result.message);
        if (result.ok) failures = 0;
      }
    } catch (error) {
      failures += 1;
      log(`守护检查异常：${error?.message ?? error}`);
    }
    if (stopped) return;
    const backoff = Math.min(intervalMs * 2 ** Math.min(failures, 4), 60_000);
    timer = setTimeout(tick, failures === 0 ? intervalMs : backoff);
    timer.unref?.();
  };
  void tick();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

/** Spawn the standalone bridge guardian (scripts/bridge.mjs watch). */
export function startGuardian(config, deps = {}) {
  const existing = readPid(config.bridgePidFile);
  if (pidAlive(existing))
    return {
      ok: true,
      action: 'guardian-start',
      alreadyRunning: true,
      pid: existing,
      message: `桥守护已在运行（进程 ${existing}）。`,
    };
  const script = deps.bridgeScript ?? path.join(config.projectDirectory, 'scripts', 'bridge.mjs');
  if (!existsSync(script))
    return { ok: false, action: 'guardian-start', message: `未找到桥本体脚本：${script}` };
  mkdirSync(path.dirname(config.bridgeLogFile), { recursive: true });
  let logFd = 'ignore';
  try {
    logFd = openSync(config.bridgeLogFile, 'a');
  } catch {
    logFd = 'ignore';
  }
  const spawnFn = deps.spawnFn ?? spawn;
  const child = spawnFn(process.execPath, [script, 'watch'], {
    cwd: config.projectDirectory,
    detached: true,
    windowsHide: true,
    env: {
      ...androidNodeEnv(),
      ...config.env,
      MAIGENT_HOST: config.host,
      MAIGENT_PORT: String(config.port),
      MAIGENT_DATA_DIR: config.dataDirectory,
    },
    stdio: ['ignore', logFd, logFd],
  });
  if (!child.pid) return { ok: false, action: 'guardian-start', message: '桥守护启动失败。' };
  mkdirSync(config.dataDirectory, { recursive: true });
  writeFileSync(config.bridgePidFile, `${child.pid}\n`);
  child.unref?.();
  return {
    ok: true,
    action: 'guardian-start',
    alreadyRunning: false,
    pid: child.pid,
    message: `桥守护已启动（进程 ${child.pid}）：服务被系统杀掉后会自动拉回。`,
  };
}

export function stopGuardian(config) {
  const pid = readPid(config.bridgePidFile);
  if (!pid || !pidAlive(pid)) {
    rmSync(config.bridgePidFile, { force: true });
    return { ok: true, action: 'guardian-stop', message: '桥守护没有在运行。' };
  }
  if (pid === process.pid)
    return { ok: false, action: 'guardian-stop', self: true, pid, message: '当前进程就是桥守护。' };
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    if (error?.code !== 'ESRCH')
      return {
        ok: false,
        action: 'guardian-stop',
        message: `停止桥守护 ${pid} 失败：${error.message}`,
      };
  }
  rmSync(config.bridgePidFile, { force: true });
  return { ok: true, action: 'guardian-stop', pid, message: '桥守护已停止。' };
}
