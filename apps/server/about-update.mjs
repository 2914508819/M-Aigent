import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.mjs';

const MAX_OUTPUT = 16 * 1024;

function truncate(text) {
  const value = String(text ?? '');
  return value.length > MAX_OUTPUT ? `${value.slice(0, MAX_OUTPUT)}\n…（输出已截断）` : value;
}

// Strip credentials that may appear in remote URLs inside git output.
function sanitize(text) {
  return truncate(text).replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1***@');
}

// Resolve npm's CLI entry so updates work on Windows too, where spawning
// npm.cmd directly is unreliable. Falls back to plain `npm` on PATH.
export function resolveNpmCommand(execPath = process.execPath) {
  const candidates = [
    path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of candidates)
    if (existsSync(candidate)) return { command: execPath, prefixArgs: [candidate] };
  return { command: process.platform === 'win32' ? 'npm.cmd' : 'npm', prefixArgs: [] };
}

export function defaultRunner(command, args, { cwd, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk;
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}${error.message}`, timedOut });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr, timedOut });
    });
  });
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * About / update service. All commands are fixed argv arrays; nothing
 * from the request body ever reaches a command line.
 */
export function createAboutService({
  projectDirectory,
  dataDirectory,
  runner = defaultRunner,
  magpieStop,
  magpieStart,
  restartService,
  npmCommand = resolveNpmCommand(),
  nodeVersion = process.version,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  let busy = null;

  async function info() {
    const pkg = await readJson(path.join(projectDirectory, 'package.json'));
    const lock = await readJson(path.join(projectDirectory, 'scripts', 'magpie-source-lock.json'));
    const target = `${platform === 'win32' ? 'windows' : platform}-${arch === 'x64' ? 'amd64' : arch}`;
    const manifest = await readJson(
      path.join(projectDirectory, 'runtime', 'magpie', target, 'manifest.json'),
    );
    return {
      app: { name: 'M-Aigent', version: pkg?.version ?? '未知' },
      magpie: {
        version: manifest?.version ?? lock?.version ?? '未知',
        built: Boolean(manifest),
        sourceCommit: manifest?.source?.commit ?? lock?.source?.commit ?? null,
        pinnedVersion: lock?.version ?? null,
        goVersion: lock?.source?.goVersion ?? null,
        target,
      },
      node: nodeVersion,
      platform: `${platform}/${arch}`,
      projectDirectory,
      dataDirectory,
      busy,
    };
  }

  function git(args, timeoutMs = 60_000) {
    return runner('git', args, { cwd: projectDirectory, timeoutMs });
  }

  async function gitState() {
    const inside = await git(['rev-parse', '--is-inside-work-tree'], 15_000);
    if (inside.code !== 0 || inside.stdout.trim() !== 'true')
      return {
        kind: 'not-git',
        message:
          '当前目录不是 git 仓库（多半是解压包），无法在线更新。请到私有仓库拉取最新代码或下载最新包后覆盖，数据目录不受影响。',
      };
    const remotes = await git(['remote'], 15_000);
    const names = remotes.stdout
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    const remote = names.includes('origin') ? 'origin' : names[0];
    if (!remote)
      return {
        kind: 'no-remote',
        message: '当前 git 仓库没有配置远程仓库，无法检查更新。请先添加私有仓库为 remote。',
      };
    const branchResult = await git(['rev-parse', '--abbrev-ref', 'HEAD'], 15_000);
    const branch = branchResult.stdout.trim();
    if (!branch || branch === 'HEAD')
      return {
        kind: 'detached',
        message: '当前处于游离 HEAD 状态，无法自动更新。请先切换到 main 分支。',
      };
    return { kind: 'git', remote, branch };
  }

  async function fetchAndCompare(state) {
    const fetched = await git(['fetch', '--quiet', state.remote, state.branch]);
    if (fetched.code !== 0)
      return {
        kind: 'check-failed',
        message: `检查更新失败：${sanitize(fetched.stderr || fetched.stdout).trim() || 'git fetch 失败'}。私有仓库请确认本机 git 已登录或配置好凭据。`,
      };
    const local = (await git(['rev-parse', 'HEAD'], 15_000)).stdout.trim();
    const remoteRef = `refs/remotes/${state.remote}/${state.branch}`;
    const remoteHead = (await git(['rev-parse', remoteRef], 15_000)).stdout.trim();
    const behind = Number(
      (await git(['rev-list', '--count', `HEAD..${remoteRef}`], 15_000)).stdout.trim() || 0,
    );
    const ahead = Number(
      (await git(['rev-list', '--count', `${remoteRef}..HEAD`], 15_000)).stdout.trim() || 0,
    );
    return {
      kind: 'git',
      remote: state.remote,
      branch: state.branch,
      localCommit: local.slice(0, 12),
      remoteCommit: remoteHead.slice(0, 12),
      behind,
      ahead,
      updateAvailable: behind > 0,
      message:
        behind > 0
          ? `发现 ${behind} 个新提交，可以更新。`
          : ahead > 0
            ? `已是最新（本地还领先远端 ${ahead} 个提交）。`
            : '已是最新版本。',
    };
  }

  async function withLock(name, task) {
    if (busy)
      throw new AppError(409, 'UPDATE_BUSY', `已有更新任务正在进行（${busy}），请等它完成。`);
    busy = name;
    try {
      return await task();
    } finally {
      busy = null;
    }
  }

  async function checkAppUpdate() {
    return withLock('检查 M-Aigent 更新', async () => {
      const state = await gitState();
      if (state.kind !== 'git') return { ...state, updateAvailable: false };
      return fetchAndCompare(state);
    });
  }

  async function updateApp(onStep = () => {}) {
    return withLock('更新 M-Aigent', async () => {
      const steps = [];
      const step = (id, label, status, detail) => {
        const entry = { id, label, status, ...(detail ? { detail } : {}) };
        const existing = steps.findIndex((item) => item.id === id);
        if (existing >= 0) steps[existing] = entry;
        else steps.push(entry);
        try {
          onStep(entry);
        } catch {
          /* progress reporting must never break the update */
        }
      };
      const fail = (kind, message, output, updated = false) => ({
        kind,
        updated,
        restarting: false,
        message,
        steps,
        ...(output ? { output } : {}),
      });
      step('check', '检查更新', 'running');
      const state = await gitState();
      if (state.kind !== 'git') {
        step('check', '检查更新', 'failed', state.message);
        return { ...state, updated: false, restarting: false, steps };
      }
      const compared = await fetchAndCompare(state);
      if (compared.kind !== 'git') {
        step('check', '检查更新', 'failed', compared.message);
        return { ...compared, updated: false, restarting: false, steps };
      }
      if (!compared.updateAvailable) {
        step('check', '检查更新', 'done', compared.message);
        return { ...compared, updated: false, restarting: false, steps };
      }
      step('check', '检查更新', 'done', compared.message);
      const beforeHead = (await git(['rev-parse', 'HEAD'], 15_000)).stdout.trim();
      // 3.4.0: auto snapshot tag before update, rollback target.
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      await git(['tag', `snapshot/pre-update-${stamp}`], 15_000).catch(() => {});
      step('pull', '拉取最新代码', 'running');
      const pulled = await git(['pull', '--ff-only', state.remote, state.branch], 120_000);
      if (pulled.code !== 0) {
        step('pull', '拉取最新代码', 'failed');
        return fail(
          'update-failed',
          `更新失败：${sanitize(pulled.stderr || pulled.stdout).trim() || 'git pull 失败'}。本地有未提交改动时请先处理，服务仍在运行旧版本。`,
        );
      }
      step('pull', '拉取最新代码', 'done');
      const changed = (await git(['diff', '--name-only', beforeHead, 'HEAD'], 15_000)).stdout
        .split('\n')
        .map((name) => name.trim())
        .filter(Boolean);
      const depsChanged = changed.some(
        (name) => name === 'package.json' || name === 'package-lock.json',
      );
      if (depsChanged) {
        step('deps', '安装依赖（npm ci）', 'running');
        const installed = await runner(npmCommand.command, [...npmCommand.prefixArgs, 'ci'], {
          cwd: projectDirectory,
          timeoutMs: 10 * 60_000,
        });
        if (installed.code !== 0) {
          step('deps', '安装依赖（npm ci）', 'failed');
          return fail(
            'deps-failed',
            '代码已拉取，但依赖安装失败，服务仍在运行旧版本。请在项目目录手动运行 npm ci 查看报错，成功后点「重启服务」或运行启动脚本。',
            sanitize(`${installed.stderr}\n${installed.stdout}`).trim(),
          );
        }
        step('deps', '安装依赖（npm ci）', 'done');
      } else step('deps', '安装依赖（无变化，跳过）', 'skipped');
      step('build', '构建前端', 'running');
      const built = await runner(npmCommand.command, [...npmCommand.prefixArgs, 'run', 'build'], {
        cwd: projectDirectory,
        timeoutMs: 10 * 60_000,
      });
      if (built.code !== 0) {
        step('build', '构建前端', 'failed');
        return fail(
          'build-failed',
          '代码已拉取，但前端构建失败，服务仍在运行旧版本。请在项目目录手动运行 npm run build 查看报错，成功后点「重启服务」或运行启动脚本。',
          sanitize(`${built.stderr}\n${built.stdout}`).trim(),
        );
      }
      step('build', '构建前端', 'done');
      if (typeof restartService !== 'function') {
        step('restart', '自动重启服务', 'skipped', '当前运行方式不支持自重启');
        return {
          ...compared,
          updated: true,
          restarting: false,
          steps,
          message:
            'M-Aigent 已更新并构建完成。当前运行方式不支持自动重启，请手动重启服务（运行启动脚本 start.sh / start.bat，或在终端重新 npm start）。',
          output: sanitize(pulled.stdout).trim(),
        };
      }
      step('restart', '自动重启服务', 'running');
      try {
        await restartService();
      } catch (error) {
        step('restart', '自动重启服务', 'failed');
        return fail(
          'restart-failed',
          `M-Aigent 已更新并构建完成，但自动重启启动失败：${error?.message ?? error}。请手动重启服务（运行启动脚本 start.sh / start.bat，或在终端重新 npm start）。`,
          undefined,
          true,
        );
      }
      step('restart', '自动重启服务', 'done', '服务正在重启，页面将自动刷新');
      return {
        ...compared,
        updated: true,
        restarting: true,
        steps,
        message: 'M-Aigent 已更新，服务正在自动重启，页面将自动刷新。',
        output: sanitize(pulled.stdout).trim(),
      };
    });
  }

  async function restartApp(wake) {
    return withLock('重启 M-Aigent', async () => {
      if (typeof restartService !== 'function')
        return {
          kind: 'restart-unavailable',
          restarting: false,
          message:
            '当前运行方式不支持自动重启。请手动重启服务（运行启动脚本 start.sh / start.bat，或在终端重新 npm start）。',
        };
      try {
        await restartService(wake);
      } catch (error) {
        return {
          kind: 'restart-failed',
          restarting: false,
          message: `自动重启启动失败：${error?.message ?? error}。请手动重启服务（运行启动脚本 start.sh / start.bat）。`,
        };
      }
      return {
        kind: 'restarting',
        restarting: true,
        message: '服务正在自动重启，页面将自动刷新。',
      };
    });
  }

  async function updateMagpie() {
    return withLock('更新内嵌 Magpie', async () => {
      let stopped = false;
      if (typeof magpieStop === 'function') {
        await magpieStop().catch(() => {});
        stopped = true;
      }
      const built = await runner(
        process.execPath,
        [path.join(projectDirectory, 'scripts', 'build-magpie.mjs')],
        { cwd: projectDirectory, timeoutMs: 15 * 60_000 },
      );
      let restarted = false;
      let restartError = null;
      if (stopped && typeof magpieStart === 'function') {
        // One retry: a freshly rebuilt binary can race the old child's
        // port/lock release. Recovery is automatic, no manual restart.
        for (let attempt = 0; attempt < 2 && !restarted; attempt += 1) {
          try {
            await magpieStart();
            restarted = true;
            restartError = null;
          } catch (error) {
            restartError = error?.message ?? '重启失败';
          }
        }
      }
      if (built.code !== 0) {
        const detail = sanitize(`${built.stderr}\n${built.stdout}`).trim();
        const hint = /go1\.|toolchain|MAGPIE_GO|not found|ENOENT/i.test(detail)
          ? '构建需要固定版 Go 工具链：请安装 scripts/magpie-source-lock.json 里标注的 Go 版本，或设置 MAGPIE_GO 指向 go 可执行文件；vendor/magpie 源码缺失时先按 README「快速开始」恢复固定源码。'
          : '请查看输出后重试；vendor/magpie 源码缺失时先按 README「快速开始」恢复固定源码。';
        return {
          kind: 'build-failed',
          updated: false,
          restarted,
          message: `内嵌 Magpie 构建失败。${hint}${restarted ? '旧版 Magpie 已重新启动。' : ''}`,
          output: detail,
        };
      }
      return {
        kind: 'built',
        updated: true,
        restarted,
        message: restartError
          ? `内嵌 Magpie 已重建为固定版，但重启失败：${restartError}。请重启 M-Aigent 服务。`
          : '内嵌 Magpie 已重建为固定版并重启生效。',
        output: sanitize(built.stdout).trim(),
        info: await info(),
      };
    });
  }

  return { info, checkAppUpdate, updateApp, updateMagpie, restartApp };
}
