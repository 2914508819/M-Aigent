#!/usr/bin/env node
// Detached restart guardian for M-Aigent self-update.
//
// Spawned by the running server right before it exits. It never kills
// anything: it waits for the old process (by pid) to exit on its own and
// for the listen port to become free, then starts a fresh server process
// with the same host/port and environment. Progress is written to a status
// JSON file and appended to the server log so failures are diagnosable.
//
// Usage (internal, fixed argv only):
//   node scripts/restart-helper.mjs --pid <oldPid> --host <host>
//     --port <port> --cwd <projectDir> --log <logFile>
//     --status <statusFile> --pid-file <pidFile>
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key?.startsWith('--') || argv[i + 1] === undefined) return null;
    out[key.slice(2)] = argv[i + 1];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const pid = Number(args?.pid);
const port = Number(args?.port);
const host = args?.host;
const cwd = args?.cwd;
const logFile = args?.log;
const statusFile = args?.status;
const pidFile = args?.['pid-file'];

function writeStatus(phase, detail = {}) {
  const value = { phase, at: new Date().toISOString(), ...detail };
  try {
    if (statusFile) {
      mkdirSync(path.dirname(statusFile), { recursive: true });
      writeFileSync(statusFile, `${JSON.stringify(value, null, 2)}\n`);
    }
  } catch {
    /* status file is best-effort diagnostics */
  }
  try {
    if (logFile) {
      mkdirSync(path.dirname(logFile), { recursive: true });
      appendFileSync(logFile, `[restart-helper] ${value.at} ${phase} ${JSON.stringify(detail)}\n`);
    }
  } catch {
    /* log is best-effort diagnostics */
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pidAlive(value) {
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but is owned by someone else.
    return error?.code === 'EPERM';
  }
}

function portFree() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen({ host, port }, () => probe.close(() => resolve(true)));
  });
}

async function main() {
  if (
    !Number.isInteger(pid) ||
    pid <= 0 ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65535 ||
    !host ||
    !cwd
  ) {
    writeStatus('failed', { error: '重启守护参数不完整，未启动新服务。' });
    process.exitCode = 1;
    return;
  }
  writeStatus('waiting-old-process', { oldPid: pid, host, port });
  const deadline = Date.now() + 60_000;
  while (pidAlive(pid) && Date.now() < deadline) await sleep(250);
  if (pidAlive(pid)) {
    writeStatus('failed', {
      error: `旧服务进程 ${pid} 60 秒内未退出，未强杀任何进程。请手动停止旧服务后运行启动脚本。`,
    });
    process.exitCode = 1;
    return;
  }
  writeStatus('waiting-port', { host, port });
  while (!(await portFree()) && Date.now() < deadline) await sleep(250);
  if (!(await portFree())) {
    writeStatus('failed', {
      error: `端口 ${host}:${port} 仍被占用（可能有其他程序在用），未启动新服务。请确认占用者后手动运行启动脚本。`,
    });
    process.exitCode = 1;
    return;
  }
  writeStatus('starting', { host, port });
  let logFd = 'ignore';
  try {
    if (logFile) {
      mkdirSync(path.dirname(logFile), { recursive: true });
      logFd = openSync(logFile, 'a');
    }
  } catch {
    logFd = 'ignore';
  }
  const child = spawn(process.execPath, [path.join(cwd, 'apps', 'server', 'server.mjs')], {
    cwd,
    detached: true,
    windowsHide: true,
    env: { ...process.env, MAIGENT_HOST: host, MAIGENT_PORT: String(port) },
    stdio: ['ignore', logFd, logFd],
  });
  child.once('error', (error) => {
    writeStatus('failed', { error: `新服务启动失败：${error.message}。请手动运行启动脚本。` });
    process.exitCode = 1;
  });
  if (child.pid) {
    try {
      if (pidFile) {
        mkdirSync(path.dirname(pidFile), { recursive: true });
        writeFileSync(pidFile, `${child.pid}\n`);
      }
    } catch {
      /* pid file is best-effort */
    }
    writeStatus('started', { newPid: child.pid, host, port });
    child.unref();
  }
}

main().catch((error) => {
  writeStatus('failed', { error: `重启守护异常：${error?.message ?? error}` });
  process.exitCode = 1;
});
