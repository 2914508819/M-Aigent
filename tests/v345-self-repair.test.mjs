// 3.4.9 self-repair infrastructure: independent Node exec routing,
// local update tools, buildId health identity.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseNodeCommand } from '../apps/core/workspace-tools.mjs';
import {
  localUpdateToolDefinitions,
  readUpdateState,
} from '../apps/core/local-update-tools.mjs';

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), 'utf8');

test('parseNodeCommand: simple node commands only', () => {
  assert.deepEqual(parseNodeCommand('node --test tests/a.test.mjs'), [
    '--test',
    'tests/a.test.mjs',
  ]);
  assert.deepEqual(parseNodeCommand('node -e "console.log(1)"'), [
    '-e',
    'console.log(1)',
  ]);
  assert.deepEqual(parseNodeCommand("node script.ts 'a b'"), ['script.ts', 'a b']);
  assert.equal(parseNodeCommand('node a.mjs | tee log'), null);
  assert.equal(parseNodeCommand('node a.mjs && echo ok'), null);
  assert.equal(parseNodeCommand('echo node'), null);
  assert.equal(parseNodeCommand('nodejs a.mjs'), null);
});

test('local_update tools: inspect/install/status + resume record', async () => {
  const data = await mkdtemp(path.join(tmpdir(), 'mai345-'));
  const project = await mkdtemp(path.join(tmpdir(), 'mai345-proj-'));
  await writeFile(path.join(project, 'update.tar.gz'), 'fake');
  const calls = [];
  const client = {
    async invoke(capability, args) {
      calls.push([capability, args]);
      if (capability.endsWith('inspect'))
        return { ok: true, value: { sha256: 'a'.repeat(64), targetVersion: '3.7.6' } };
      if (capability.endsWith('install'))
        return {
          ok: true,
          value: { state: 'installed-pending-boot', targetVersion: '3.7.6', buildId: 'b1' },
        };
      return { ok: true, value: { activeVersion: '3.7.6', pendingBoot: false } };
    },
  };
  const tools = localUpdateToolDefinitions({
    client,
    dataDirectory: data,
    resolveProjectDirectory: async () => project,
  });
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const ctx = { conversationId: 'c1', projectId: 'p1', callId: 'x' };
  const info = await byName.local_update_inspect.execute({ path: 'update.tar.gz' }, ctx);
  assert.equal(info.targetVersion, '3.7.6');
  assert.equal(byName.local_update_install.requiresApproval, true);
  const installed = await byName.local_update_install.execute(
    { path: 'update.tar.gz', sha256: 'A'.repeat(64), taskNote: '修完继续' },
    ctx,
  );
  assert.equal(installed.buildId, 'b1');
  const saved = await readUpdateState(data);
  assert.equal(saved.conversationId, 'c1');
  assert.equal(saved.taskNote, '修完继续');
  assert.equal(saved.state, 'installed-pending-boot');
  const status = await byName.local_update_status.execute({}, ctx);
  assert.equal(status.host.activeVersion, '3.7.6');
  assert.equal(status.saved.buildId, 'b1');
  await assert.rejects(
    byName.local_update_inspect.execute({ path: '../escape.tar.gz' }, ctx),
    /项目目录内/,
  );
});

test('host: node-exec process, local update, buildId confirm', async () => {
  const manifest = await read('android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /NodeExecService[\s\S]*?:nodeexec/);
  const bridge = await read('android/app/src/main/java/com/maigent/host/BridgeServer.kt');
  assert.match(bridge, /host\.node\.exec/);
  assert.match(bridge, /host\.local_update\.install/);
  const local = await read('android/app/src/main/java/com/maigent/host/LocalUpdate.kt');
  assert.match(local, /SHA-256 不一致/);
  assert.match(local, /checkPromoteTargetWritable/);
  assert.match(local, /stageLocalArchive/);
  const source = await read('android/app/src/main/java/com/maigent/host/SourcePull.kt');
  assert.match(source, /stampBuildId/);
  assert.match(source, /health\.buildId != expectedBuildId/);
  const app = await read('apps/server/app.mjs');
  assert.match(app, /buildId: BUILD_ID/);
});

test('version pin 3.6.8 / 365', async () => {
  const pkg = JSON.parse(await read('package.json'));
  assert.equal(pkg.version, '3.7.6');
  assert.match(await read('android/app/build.gradle.kts'), /versionCode = 376/);
  assert.match(await read('android/app/src/main/AndroidManifest.xml'), /versionCode=\"376\"/);
  assert.match(
    await read('android/app/src/main/java/com/maigent/host/Components.kt'),
    /APP_VERSION = "3\.7\.6"/,
  );
});
