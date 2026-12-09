import { spawn } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import path from 'node:path';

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
} = {}) {
  if (!projectDirectory || !host || !Number.isInteger(port) || port <= 0)
    throw new Error('自重启参数不完整（项目目录/监听地址/端口）。');
  const logDirectory = path.join(dataDirectory ?? path.join(projectDirectory, '.data'), 'logs');
  const logFile = path.join(logDirectory, 'server.log');
  const statusFile = path.join(logDirectory, 'restart-status.json');
  const pidFile = path.join(dataDirectory ?? path.join(projectDirectory, '.data'), 'server.pid');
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
  return { logFile, statusFile, pidFile, helperPid: helper.pid ?? null };
}
