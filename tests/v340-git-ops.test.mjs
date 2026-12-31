import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGitOps } from '../apps/server/git-ops.mjs';

// Phone has no git binary (device 3.7.1: spawnSync git ENOENT x4).
// Git ops are a desktop/host capability; without git there is
// nothing to assert — skip honestly instead of failing.
// Any spawn failure counts (ENOENT on the phone; EACCES and
// friends under restricted PATH/env in the connector gate) —
// git that cannot even start cannot be asserted against.
const gitProbe = spawnSync('git', ['--version']);
const gitMissing = Boolean(gitProbe.error) || gitProbe.status !== 0;
const gitTest = gitMissing ? test.skip : test;

function repo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'mai-git-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git('add', '-A');
  git('commit', '-m', 'init');
  return { dir, git };
}

gitTest('status, snapshot, dev branch', async () => {
  const { dir } = repo();
  const ops = createGitOps({ projectDirectory: dir });
  const st = await ops.status();
  assert.equal(st.kind, 'git');
  assert.equal(st.branch, 'main');
  assert.equal(st.dirty, false);
  const snap = await ops.snapshot('test');
  assert.match(snap.tag, /^snapshot\/test-/);
  const br = await ops.createDevBranch('feature-x');
  assert.equal(br.branch, 'dev/feature-x');
  assert.equal((await ops.status()).branch, 'dev/feature-x');
});

gitTest('commit/push/rollback require confirm', async () => {
  const { dir } = repo();
  const ops = createGitOps({ projectDirectory: dir });
  await assert.rejects(() => ops.commit({ message: 'x' }), /授权/);
  await assert.rejects(() => ops.push({}), /授权/);
  await assert.rejects(() => ops.rollback({ ref: 'HEAD' }), /授权/);
});

gitTest('commit then rollback to snapshot', async () => {
  const { dir } = repo();
  const ops = createGitOps({ projectDirectory: dir });
  const snap = await ops.snapshot('before');
  writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  const d = await ops.diff();
  assert.ok(d.files.some((f) => f.includes('a.txt')));
  await ops.commit({ message: 'two', confirm: true });
  const rb = await ops.rollback({ ref: snap.tag, confirm: true });
  assert.ok(rb.snapshotTag.startsWith('snapshot/pre-rollback-'));
  const st = await ops.status();
  assert.equal(st.dirty, false);
});

gitTest('bad refs rejected, non-repo reported', async () => {
  const { dir } = repo();
  const ops = createGitOps({ projectDirectory: dir });
  await assert.rejects(() => ops.rollback({ ref: 'a..b', confirm: true }), /不合法/);
  await assert.rejects(() => ops.createDevBranch('Bad Name'), /分支名/);
  const empty = mkdtempSync(path.join(tmpdir(), 'mai-nogit-'));
  const ops2 = createGitOps({ projectDirectory: empty });
  assert.equal((await ops2.status()).kind, 'not-git');
});
