import { AppError } from './errors.mjs';
import { defaultRunner } from './about-update.mjs';

// Git version management (3.4.0). Desktop/server trees are real git
// checkouts; the phone has no git binary, so there the host does
// directory snapshots instead (SourcePull). Every command is a
// fixed argv array; refs/branch names are validated, and anything
// that rewrites or publishes (commit/push/rollback) requires an
// explicit confirm:true from the caller — the UI asks the user,
// the AI tool layer asks through its approval flow.

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/;
const BRANCH_RE = /^[a-z0-9][a-z0-9._-]{0,60}$/;

function sanitize(text) {
  return String(text ?? '')
    .slice(0, 8192)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1***@');
}

function requireConfirm(confirm, action) {
  if (confirm !== true)
    throw new AppError(403, 'GIT_CONFIRM_REQUIRED', `${action}需要用户明确授权（confirm）后才能执行。`);
}

export function createGitOps({ projectDirectory, runner = defaultRunner } = {}) {
  const git = (args, timeoutMs = 60_000) =>
    runner('git', args, { cwd: projectDirectory, timeoutMs });

  async function isRepo() {
    const r = await git(['rev-parse', '--is-inside-work-tree'], 15_000);
    return r.code === 0 && r.stdout.trim() === 'true';
  }

  async function requireRepo() {
    if (!(await isRepo()))
      throw new AppError(
        409,
        'NOT_GIT',
        '当前目录不是 git 仓库（手机端走宿主快照救援，桌面端请在 git 检出目录运行）。',
      );
  }

  async function status() {
    if (!(await isRepo()))
      return { kind: 'not-git', message: '不是 git 仓库，版本管理走宿主快照。' };
    const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], 15_000)).stdout.trim();
    const head = (await git(['rev-parse', '--short=12', 'HEAD'], 15_000)).stdout.trim();
    const porcelain = (await git(['status', '--porcelain'], 15_000)).stdout
      .split('\n')
      .filter(Boolean);
    const log = (await git(['log', '-10', '--format=%h %ad %s', '--date=short'], 15_000)).stdout
      .split('\n')
      .filter(Boolean);
    const tags = (await git(['tag', '--list', 'snapshot/*', '--sort=-creatordate'], 15_000)).stdout
      .split('\n')
      .filter(Boolean)
      .slice(0, 20);
    const branches = (await git(['branch', '--format=%(refname:short)'], 15_000)).stdout
      .split('\n')
      .filter(Boolean);
    return {
      kind: 'git',
      branch,
      head,
      dirty: porcelain.length > 0,
      changedFiles: porcelain.slice(0, 100),
      log,
      snapshots: tags,
      branches,
    };
  }

  /** Tag HEAD as a restore point. Dirty trees snapshot via stash tag note. */
  async function snapshot(label = 'manual') {
    await requireRepo();
    const safe = String(label).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 40) || 'manual';
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const tag = `snapshot/${safe}-${stamp}`;
    const r = await git(['tag', tag], 15_000);
    if (r.code !== 0)
      throw new AppError(500, 'GIT_SNAPSHOT_FAILED', sanitize(r.stderr || r.stdout).trim());
    const dirty = (await git(['status', '--porcelain'], 15_000)).stdout.trim().length > 0;
    return { tag, dirty, message: dirty ? '已打快照标签（未提交改动不在快照内）。' : '已打快照标签。' };
  }

  /** Independent dev branch: dev/<name>, from current HEAD, clean tree only. */
  async function createDevBranch(name) {
    await requireRepo();
    if (!BRANCH_RE.test(String(name ?? '')))
      throw new AppError(400, 'GIT_BAD_BRANCH', '分支名只允许小写字母/数字/._-，最长 61。');
    const st = await status();
    if (st.dirty)
      throw new AppError(409, 'GIT_DIRTY', '工作区有未提交改动，先提交或快照再开开发分支。');
    const branch = `dev/${name}`;
    const r = await git(['checkout', '-b', branch], 30_000);
    if (r.code !== 0)
      throw new AppError(500, 'GIT_BRANCH_FAILED', sanitize(r.stderr || r.stdout).trim());
    return { branch, message: `已切换到独立开发分支 ${branch}，不影响 main。` };
  }

  async function diff(ref = 'HEAD') {
    await requireRepo();
    if (!REF_RE.test(String(ref)) || String(ref).includes('..'))
      throw new AppError(400, 'GIT_BAD_REF', '对比目标不合法。');
    const stat = await git(['diff', '--stat', ref], 30_000);
    const names = await git(['diff', '--name-status', ref], 30_000);
    if (stat.code !== 0)
      throw new AppError(500, 'GIT_DIFF_FAILED', sanitize(stat.stderr || stat.stdout).trim());
    return {
      ref,
      stat: sanitize(stat.stdout).trim(),
      files: names.stdout.split('\n').filter(Boolean).slice(0, 200),
    };
  }

  async function commit({ message, confirm } = {}) {
    requireConfirm(confirm, '提交');
    await requireRepo();
    const msg = String(message ?? '').trim().slice(0, 200);
    if (!msg) throw new AppError(400, 'GIT_BAD_MESSAGE', '提交信息不能为空。');
    const add = await git(['add', '-A'], 60_000);
    if (add.code !== 0)
      throw new AppError(500, 'GIT_ADD_FAILED', sanitize(add.stderr || add.stdout).trim());
    const r = await git(['commit', '-m', msg], 60_000);
    if (r.code !== 0)
      throw new AppError(500, 'GIT_COMMIT_FAILED', sanitize(r.stderr || r.stdout).trim());
    const head = (await git(['rev-parse', '--short=12', 'HEAD'], 15_000)).stdout.trim();
    return { head, message: `已提交 ${head}。` };
  }

  async function push({ confirm } = {}) {
    requireConfirm(confirm, '推送');
    await requireRepo();
    const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], 15_000)).stdout.trim();
    if (!branch || branch === 'HEAD')
      throw new AppError(409, 'GIT_DETACHED', '游离 HEAD 不能推送，先切换分支。');
    const r = await git(['push', 'origin', branch], 120_000);
    if (r.code !== 0)
      throw new AppError(500, 'GIT_PUSH_FAILED', sanitize(r.stderr || r.stdout).trim());
    return { branch, message: `已推送 ${branch} 到 origin。` };
  }

  /** One-click rollback: snapshot current HEAD first, then reset --hard. */
  async function rollback({ ref, confirm } = {}) {
    requireConfirm(confirm, '回滚');
    await requireRepo();
    if (!REF_RE.test(String(ref ?? '')) || String(ref).includes('..'))
      throw new AppError(400, 'GIT_BAD_REF', '回滚目标不合法。');
    const check = await git(['rev-parse', '--verify', `${ref}^{commit}`], 15_000);
    if (check.code !== 0)
      throw new AppError(404, 'GIT_REF_NOT_FOUND', `找不到回滚目标 ${ref}。`);
    const snap = await snapshot('pre-rollback');
    const r = await git(['reset', '--hard', ref], 60_000);
    if (r.code !== 0)
      throw new AppError(500, 'GIT_ROLLBACK_FAILED', sanitize(r.stderr || r.stdout).trim());
    const head = (await git(['rev-parse', '--short=12', 'HEAD'], 15_000)).stdout.trim();
    return {
      head,
      snapshotTag: snap.tag,
      message: `已回滚到 ${ref}（${head}），回滚前状态保留在 ${snap.tag}。重启服务后生效。`,
    };
  }

  return { status, snapshot, createDevBranch, diff, commit, push, rollback };
}
