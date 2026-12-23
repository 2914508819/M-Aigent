import { spawn } from 'node:child_process';
import { mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

// Restart judgment lock (3.3.3, 主人定): Node itself already knows
// how to restart via the guardian; what was missing is telling
// the next boot *who* asked. AI self-restart leaves a lock saying
// "wake this conversation with this message when you are back";
// a user restart leaves kind 'user' and the next boot starts
// normally, no wake. The lock is consumed (read + deleted) once
// at boot, and a stale lock (>10 min, e.g. the restart never
// happened) is discarded instead of waking a conversation late.
export const RESTART_LOCK_FILE = 'restart-lock.json';
const LOCK_MAX_AGE_MS = 10 * 60_000;

export function restartLockPath(dataDirectory) {
  return path.join(dataDirectory, RESTART_LOCK_FILE);
}

export function writeRestartLock(dataDirectory, wake) {
  const lock = {
    id: randomUUID(),
    kind: wake?.initiator === 'ai' ? 'ai' : 'user',
    conversationId:
      wake?.initiator === 'ai' && typeof wake.conversationId === 'string'
        ? wake.conversationId
        : null,
    message:
      wake?.initiator === 'ai' && typeof wake.message === 'string'
        ? wake.message.slice(0, 2000)
        : null,
    requestedAt: new Date().toISOString(),
    pid: process.pid,
  };
  mkdirSync(dataDirectory, { recursive: true });
  const target = restartLockPath(dataDirectory);
  const tmp = `${target}.${lock.id}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(lock, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, target);
  return lock;
}

export function consumeRestartLock(dataDirectory, now = Date.now()) {
  const target = restartLockPath(dataDirectory);
  let lock;
  try {
    lock = JSON.parse(readFileSync(target, 'utf8'));
  } catch {
    return null;
  } finally {
    rmSync(target, { force: true });
  }
  if (!lock || typeof lock !== 'object') return null;
  const requestedAt = Date.parse(lock.requestedAt ?? '');
  if (!Number.isFinite(requestedAt) || now - requestedAt > LOCK_MAX_AGE_MS) return null;
  return lock;
}

/**
 * Schedule a self-restart: spawn the detached restart guardian, which waits
 * for this process to exit and the port to free up, then starts a fresh
 * server. The caller is responsible for shutting down and exiting shortly
 * after this returns (after the HTTP response has been flushed).
 */
export function scheduleSelfRestart({
  projectDirectory,
  dataDirectory,
  host,
  port,
  pid = process.pid,
  spawnFn = spawn,
  execPath = process.execPath,
  env = process.env,
  wake,
} = {}) {
  if (!projectDirectory || !host || !Number.isInteger(port) || port <= 0)
    throw new Error('自重启参数不完整（项目目录/监听地址/端口）。');
  const logDirectory = path.join(dataDirectory ?? path.join(projectDirectory, '.data'), 'logs');
  const logFile = path.join(logDirectory, 'server.log');
  const statusFile = path.join(logDirectory, 'restart-status.json');
  const pidFile = path.join(dataDirectory ?? path.join(projectDirectory, '.data'), 'server.pid');
  // Judgment lock first: if writing it fails the restart must not
  // proceed half-blind (AI would restart and never be woken).
  const lock = writeRestartLock(dataDirectory ?? path.join(projectDirectory, '.data'), wake);
  mkdirSync(logDirectory, { recursive: true });
  let logFd = 'ignore';
  try {
    logFd = openSync(logFile, 'a');
  } catch {
    logFd = 'ignore';
  }
  const helper = spawnFn(
    execPath,
    [
      path.join(projectDirectory, 'scripts', 'restart-helper.mjs'),
      '--pid',
      String(pid),
      '--host',
      host,
      '--port',
      String(port),
      '--cwd',
      projectDirectory,
      '--log',
      logFile,
      '--status',
      statusFile,
      '--pid-file',
      pidFile,
    ],
    {
      cwd: projectDirectory,
      detached: true,
      windowsHide: true,
      env,
      stdio: ['ignore', logFd, logFd],
    },
  );
  helper.unref?.();
  return { logFile, statusFile, pidFile, helperPid: helper.pid ?? null, lock };
}
