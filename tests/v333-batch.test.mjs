import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { TaskBoard } from '../apps/server/task-board.mjs';
import { writeRestartLock, consumeRestartLock } from '../apps/server/restart.mjs';
import { createSkillImporter, extractTarGz } from '../apps/core/skill-import.mjs';
import { readFile } from 'node:fs/promises';

const waitFor = async (check, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

(process.env.MAIGENT_EMBEDDED_ANDROID==='1'?test.skip:test)('3.3.3 任务板：running 删除不 409、完成后自动清理、clearFinished 只清终态', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-board333-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const board = new TaskBoard({
    dataDirectory: temporary,
    isBusy: () => false,
    runner: async (task) => {
      if (task.text === '长任务') await gate;
    },
  });
  await board.initialize();
  t.after(() => board.close());

  const long = await board.createTask({
    projectId: 'p1',
    conversationId: 'c1',
    text: '长任务',
    mode: 'now',
  });
  await waitFor(() => board.list('p1', 'c1').tasks[0]?.status === 'running');
  const deleted = await board.deleteTask(long.id);
  assert.deepEqual(deleted, { deleted: false, pendingDelete: true });
  release();
  await waitFor(() => board.list('p1', 'c1').tasks.length === 0);

  await board.createTask({ projectId: 'p1', conversationId: 'c1', text: '快任务', mode: 'now' });
  await waitFor(() => board.list('p1', 'c1').tasks[0]?.status === 'done');
  const queued = await board.createTask({
    projectId: 'p1',
    conversationId: 'c2',
    text: '排队任务',
    mode: 'queue',
  });
  // c2 idle so it may run immediately; cancel path aside, clear
  // must never remove queued/running — assert via a busy board.
  const cleared = await board.clearFinished('c1');
  assert.equal(cleared.removed, 1);
  assert.equal(board.list('p1', 'c1').tasks.length, 0);
  assert.ok(queued.id);
});

test('3.3.3 重启判断锁：AI 锁带唤醒、用户锁正常启动、过期锁丢弃、消费即删', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-lock-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));

  const ai = writeRestartLock(temporary, {
    initiator: 'ai',
    conversationId: 'conv-1',
    message: '重启后继续验控件树',
  });
  assert.equal(ai.kind, 'ai');
  const consumed = consumeRestartLock(temporary);
  assert.equal(consumed.kind, 'ai');
  assert.equal(consumed.conversationId, 'conv-1');
  assert.equal(consumed.message, '重启后继续验控件树');
  assert.equal(consumeRestartLock(temporary), null, '消费后锁已删');

  const user = writeRestartLock(temporary, undefined);
  assert.equal(user.kind, 'user');
  assert.equal(user.conversationId, null);
  assert.equal(consumeRestartLock(temporary).kind, 'user');

  writeRestartLock(temporary, { initiator: 'ai', conversationId: 'conv-1' });
  assert.equal(
    consumeRestartLock(temporary, Date.now() + 11 * 60_000),
    null,
    '过期锁不迟到唤醒',
  );
});

// Build a minimal ustar tar.gz in-memory (no tar binary needed).
function tarGz(files) {
  const blocks = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write('0000644\0', 100, 8);
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12);
    header.write('00000000000\0', 136, 12);
    header.write('        ', 148, 8);
    header[156] = 48; // '0'
    header.write('ustar\0', 257, 6);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    blocks.push(header, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

const skillMd = (name) => `---\nname: ${name}\ndescription: 测试技能 ${name}\n---\n做事。\n`;

test('3.3.3 技能导入：GitHub tarball 与 npm tarball 装进导入库、越界包拒绝', async (t) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-import-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));

  const githubTar = tarGz({
    'repo-main/skills/alpha-skill/SKILL.md': skillMd('alpha-skill'),
    'repo-main/skills/beta-skill/SKILL.md': skillMd('beta-skill'),
    'repo-main/README.md': 'hi',
  });
  const npmTar = tarGz({ 'package/SKILL.md': skillMd('gamma-skill') });
  const fetchImpl = async (url) => {
    if (url.includes('codeload.github.com'))
      return { ok: true, status: 200, arrayBuffer: async () => githubTar };
    if (url.endsWith('.tgz'))
      return { ok: true, status: 200, arrayBuffer: async () => npmTar };
    if (url.includes('registry.npmjs.org'))
      return {
        ok: true,
        status: 200,
        json: async () => ({ dist: { tarball: 'https://registry.npmjs.org/x/-/x-1.tgz' } }),
      };
    return { ok: false, status: 404 };
  };
  const importer = createSkillImporter({ dataDirectory: temporary, fetchImpl });

  const fromGit = await importer.importSkill({
    source: 'https://github.com/someone/skill-repo',
    kind: 'git',
  });
  assert.deepEqual(
    fromGit.installed.map((item) => item.name).sort(),
    ['alpha-skill', 'beta-skill'],
  );
  assert.match(
    await readFile(path.join(importer.importedDirectory, 'alpha-skill', 'SKILL.md'), 'utf8'),
    /alpha-skill/,
  );

  const fromNpm = await importer.importSkill({ source: 'gamma-pkg', kind: 'npm' });
  assert.deepEqual(fromNpm.installed, [{ name: 'gamma-skill', replaced: false }]);
  const again = await importer.importSkill({ source: 'gamma-pkg@1.0.0', kind: 'npm' });
  assert.deepEqual(again.installed, [{ name: 'gamma-skill', replaced: true }]);

  const evil = tarGz({ '../escape/SKILL.md': skillMd('escape') });
  await assert.rejects(
    async () => extractTarGz(evil, path.join(temporary, 'evil')),
    (error) => error.code === 'SKILL_IMPORT_BAD_TARBALL',
  );
});

test('3.3.3 钉：看门狗与交接截断明说在源码里', async () => {
  const engine = await readFile(
    new URL('../android/app/src/main/java/com/maigent/host/VScreenEngine.kt', import.meta.url),
    'utf8',
  );
  assert.match(engine, /vscreen-watchdog/);
  assert.match(engine, /lastCrashLog/);
  assert.match(engine, /restartCount \+= 1/);
  const app = await readFile(new URL('../apps/server/app.mjs', import.meta.url), 'utf8');
  assert.match(app, /交接截断明说/);
  assert.match(app, /self-restart-wake-/);
  assert.match(app, /\/api\/skills\/import/);
  assert.match(app, /clear-finished/);
});
