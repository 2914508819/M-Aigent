// 3.7.6: connector gate on device found tests but failed —
// no git, and routing.test.tsx could not load react. Root
// cause: resolveTestGateRoot picked a stale unpacked M-Aigent/
// tree inside the project workspace (old tests predating the
// no-git skip, no node_modules) instead of the running slot.
// Fix: a tree declaring deps without node_modules is not a
// usable gate (self-repair falls back to the slot); the wasm
// loader retries bare specifiers from the runner root; the
// git probe skips on any spawn failure; pull-build's
// deps-present check requires react/react-dom.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import {
  resolveTestGateRoot,
  ownSourceRoot,
} from '../apps/core/connectors.mjs';

const root = new URL('../', import.meta.url);
const read = (p) => fs.readFileSync(new URL(p, root), 'utf8');

async function staleTree() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'v375-'));
  const project = path.join(base, 'project');
  const nested = path.join(project, 'M-Aigent');
  await mkdir(path.join(nested, 'tests'), { recursive: true });
  await writeFile(
    path.join(nested, 'package.json'),
    JSON.stringify({ name: 'm-aigent', version: '3.4.1', dependencies: { react: '^19.0.0' } }),
  );
  return { base, project, nested };
}

test('gate root: stale unpack without node_modules falls back to slot for self repo', async () => {
  const { project, nested } = await staleTree();
  assert.equal(
    resolveTestGateRoot(project, { allowOwnRootFallback: true }),
    ownSourceRoot(),
  );
  // Other repos: no slot fallback, but the tree is still named
  // so the runner preflight reports missing deps honestly.
  assert.equal(resolveTestGateRoot(project), nested);
  // Once deps are installed the nested tree is usable again.
  await mkdir(path.join(nested, 'node_modules'), { recursive: true });
  assert.equal(
    resolveTestGateRoot(project, { allowOwnRootFallback: true }),
    nested,
  );
});

test('gate root: tree without package.json deps needs no node_modules', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'v375-plain-'));
  const project = path.join(base, 'project');
  await mkdir(path.join(project, 'tests'), { recursive: true });
  assert.equal(
    resolveTestGateRoot(project, { allowOwnRootFallback: true }),
    project,
  );
});

test('loader: bare specifier fallback to runner root on not-found', () => {
  const loader = read('scripts/test-loader.mjs');
  assert.match(loader, /ERR_MODULE_NOT_FOUND/);
  assert.match(loader, /parentURL: pathToFileURL\(path\.join\(root, 'package\.json'\)\)\.href/);
});

test('runner: dependency preflight names missing react/jsdom up front', () => {
  const runner = read('scripts/run-tests.mjs');
  assert.match(runner, /\['react', 'react-dom', 'jsdom'\]/);
  assert.match(runner, /TSX 测试缺依赖/);
});

test('git probe: any spawn failure skips, not only ENOENT', () => {
  const v340 = read('tests/v340-git-ops.test.mjs');
  assert.match(v340, /Boolean\(gitProbe\.error\) \|\| gitProbe\.status !== 0/);
});

test('android-build: deps-present requires react and react-dom', () => {
  const build = read('scripts/android-build.mjs');
  assert.match(build, /gateDeps = \['react', 'react-dom'\]/);
  assert.match(build, /\[\.\.\.serverDeps, \.\.\.testDeps, \.\.\.gateDeps\]/);
});

test('version pin 3.7.6', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, '3.7.6');
  assert.match(read('android/app/build.gradle.kts'), /versionName = "3.7\.6"/);
  assert.match(read('android/app/build.gradle.kts'), /versionCode = 376/);
  assert.match(
    read('android/app/src/main/java/com/maigent/host/Components.kt'),
    /APP_VERSION = "3\.7\.6"/,
  );
  assert.equal(JSON.parse(read('apps/web/dist/version.json')).version, '3.7.6');
});
