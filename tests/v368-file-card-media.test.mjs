import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { AttachmentStore, resolveProjectMedia } from '../apps/server/attachments.mjs';

// 3.6.8: the assistant linked a handover package
// (v367-readonly.tar.gz) as a download card and the user got
// MEDIA_NOT_FOUND although the file existed — .tar.gz was missing
// from the server whitelist and from the web card regexes, so the
// link fell through to /api/media and 404'd.

async function fixture(t) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-v368-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = path.join(temporary, 'project');
  await mkdir(path.join(root, 'repair', 'v365-nodeexec-fix'), { recursive: true });
  await writeFile(path.join(root, 'repair', 'v367-readonly.tar.gz'), 'package-bytes');
  await writeFile(
    path.join(root, 'repair', 'v365-nodeexec-fix', 'completion-guard.patch'),
    'diff --git a/x b/x\n',
  );
  return { temporary, root };
}

test('3.6.8 压缩包与补丁项目文件可解析为下载卡片', async (t) => {
  const { root } = await fixture(t);
  const pack = await resolveProjectMedia(root, 'repair/v367-readonly.tar.gz');
  assert.equal(pack?.name, 'v367-readonly.tar.gz');
  assert.equal(pack?.mime, 'application/gzip');
  assert.equal(pack?.kind, 'file');
  const patch = await resolveProjectMedia(
    root,
    'repair/v365-nodeexec-fix/completion-guard.patch',
  );
  assert.equal(patch?.mime, 'text/plain');
  for (const name of ['a.zip', 'a.tgz', 'a.tar', 'a.7z', 'a.docx', 'a.epub', 'a.diff']) {
    await writeFile(path.join(root, name), 'x');
    assert.ok(await resolveProjectMedia(root, name), name);
  }
});

test('3.6.8 绝对路径与路径后缀不匹配也能定位项目文件', async (t) => {
  const { root } = await fixture(t);
  // Absolute path inside the project (models emit these).
  const absolute = await resolveProjectMedia(
    root,
    path.join(root, 'repair', 'v367-readonly.tar.gz'),
  );
  assert.equal(absolute?.name, 'v367-readonly.tar.gz');
  // Absolute path from another root: unique suffix still resolves.
  const foreign = await resolveProjectMedia(
    root,
    '/data/data/com.maigent.host/files/workspace/M-Aigent/repair/v367-readonly.tar.gz',
  );
  assert.equal(foreign?.name, 'v367-readonly.tar.gz');
  // Bare name for a subfolder file.
  const bare = await resolveProjectMedia(root, 'completion-guard.patch');
  assert.equal(bare?.name, 'completion-guard.patch');
});

test('3.6.8 歧义与越界仍拒绝，不误发文件', async (t) => {
  const { root } = await fixture(t);
  await mkdir(path.join(root, 'other'), { recursive: true });
  await writeFile(path.join(root, 'other', 'v367-readonly.tar.gz'), 'other-bytes');
  // Bare name now ambiguous: 404, never the wrong package.
  assert.equal(await resolveProjectMedia(root, 'v367-readonly.tar.gz'), null);
  // The exact relative path still resolves to the right one.
  const exact = await resolveProjectMedia(root, 'repair/v367-readonly.tar.gz');
  assert.equal(await readFile(exact.file, 'utf8'), 'package-bytes');
  // Non-whitelist types and escapes stay refused.
  await writeFile(path.join(root, 'evil.exe'), 'x');
  assert.equal(await resolveProjectMedia(root, 'evil.exe'), null);
  await writeFile(path.join(root, '.env'), 'SECRET=1');
  assert.equal(await resolveProjectMedia(root, '.env'), null);
  assert.equal(await resolveProjectMedia(root, '../project/repair/v367-readonly.tar.gz'), null);
});

test('3.6.8 tar.gz 附件存取往返保留全名', async (t) => {
  const { temporary } = await fixture(t);
  const store = new AttachmentStore(path.join(temporary, 'data'));
  const ref = await store.save('conv-1', '交接包.tar.gz', Buffer.from('package-bytes'));
  assert.equal(ref.name, '交接包.tar.gz');
  assert.equal(ref.mime, 'application/gzip');
  const resolved = await store.resolve('conv-1', ref.id);
  assert.equal(await readFile(resolved.file, 'utf8'), 'package-bytes');
});

test('3.6.8 前端卡片正则与系统提示约定覆盖压缩包', async () => {
  const markdown = await readFile(
    new URL('../apps/web/src/Markdown.tsx', import.meta.url),
    'utf8',
  );
  for (const ext of ['tar\\.gz', 'tgz', 'patch', 'apk']) {
    assert.ok(markdown.includes(ext), ext);
  }
  const system = await readFile(
    new URL('../apps/core/defaults/SYSTEM.md', import.meta.url),
    'utf8',
  );
  assert.match(system, /no separate upload tool/);
  assert.match(system, /project-relative path/);
});

test('3.6.8 版本钉', async () => {
  const pkg = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  );
  assert.equal(pkg.version, '3.6.8');
});
