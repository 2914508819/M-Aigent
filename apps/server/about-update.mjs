import { spawn } from 'node:child_process';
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

  async function updateApp() {
    return withLock('更新 M-Aigent', async () => {
      const state = await gitState();
      if (state.kind !== 'git') return { ...state, updated: false };
      const compared = await fetchAndCompare(state);
      if (compared.kind !== 'git' || !compared.updateAvailable)
        return { ...compared, updated: false };
      const pulled = await git(['pull', '--ff-only', state.remote, state.branch], 120_000);
      if (pulled.code !== 0)
        return {
          kind: 'update-failed',
          updated: false,
          message: `更新失败：${sanitize(pulled.stderr || pulled.stdout).trim() || 'git pull 失败'}。本地有未提交改动时请先处理。`,
        };
      return {
        ...compared,
        updated: true,
        message:
          'M-Aigent 已更新到最新提交。请重启服务后生效（前端如有变化还需重新 npm run build）。',
        output: sanitize(pulled.stdout).trim(),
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
        try {
          await magpieStart();
          restarted = true;
        } catch (error) {
          restartError = error?.message ?? '重启失败';
        }
      }
      if (built.code !== 0) {
        const detail = sanitize(`${built.stderr}\n${built.stdout}`).trim();
        const hint = /go1\.|toolchain|MAGPIE_GO|not found|ENOENT/i.test(detail)
          ? '构建需要固定版 Go 工具链：请安装 scripts/magpie-source-lock.json 里标注的 Go 版本，或设置 MAGPIE_GO 指向 go 可执行文件；vendor/magpie 源码缺失时先按 MUSE-HANDOFF.md 第 6 节恢复。'
          : '请查看输出后重试；vendor/magpie 源码缺失时先按 MUSE-HANDOFF.md 第 6 节恢复。';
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

  return { info, checkAppUpdate, updateApp, updateMagpie };
}
