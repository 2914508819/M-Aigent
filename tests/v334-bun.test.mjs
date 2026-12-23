import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import {
  extractBunFromZip,
  findExistingBun,
  prepareMagpieBunEnv,
} from '../apps/server/magpie-bun.mjs';

// Minimal zip with one deflated entry, shaped like Bun's release zip.
function makeZip(name, data) {
  const nameBuf = Buffer.from(name);
  const compressed = deflateRawSync(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8); // deflate
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE(0, 42); // local offset
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(46 + nameBuf.length, 12);
  eocd.writeUInt32LE(30 + nameBuf.length + compressed.length, 16);
  return Buffer.concat([local, nameBuf, compressed, central, nameBuf, eocd]);
}

test('3.3.4 插件 Bun：zip 抽 bun、找最新版、包装 env', async (t) => {
  assert.deepEqual(
    extractBunFromZip(makeZip('bun-linux-aarch64-android/bun', Buffer.from('ELF-fake'))),
    Buffer.from('ELF-fake'),
  );
  assert.throws(() => extractBunFromZip(Buffer.from('nope')), /too small|central/);

  const root = await mkdtemp(path.join(tmpdir(), 'maigent-bun-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = path.join(root, 'cache');
  for (const version of ['1.4.2', '1.10.0', '1.9.9']) {
    const dir = path.join(cache, 'magpie', 'bun', version);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'magpie-bun'), 'ELF', { mode: 0o644 });
  }
  const found = await findExistingBun(cache);
  assert.equal(found, path.join(cache, 'magpie', 'bun', '1.10.0', 'magpie-bun'));

  const wrapper = path.join(root, 'libbunwrap.so');
  await writeFile(wrapper, 'ELF');
  const env = await prepareMagpieBunEnv({ cacheDirectory: cache, wrapperPath: wrapper });
  assert.equal(env.MAGPIE_BUN, wrapper);
  assert.equal(env.MAIGENT_BUN_REAL, found);
  assert.equal(env.MAIGENT_BUN_ROOT, path.join(cache, 'magpie', 'bun'));
  // chmod re-asserted even though the download landed 644.
  assert.ok(((await stat(found)).mode & 0o111) !== 0);

  // No wrapper / no bun + download fails: {} so Magpie falls back
  // to its own download instead of blocking startup.
  assert.deepEqual(await prepareMagpieBunEnv({ cacheDirectory: cache }), {});
  const emptyCache = path.join(root, 'empty');
  await mkdir(emptyCache, { recursive: true });
  assert.deepEqual(
    await prepareMagpieBunEnv({
      cacheDirectory: emptyCache,
      wrapperPath: wrapper,
      fetchImpl: async () => {
        throw new Error('offline');
      },
      log: () => {},
    }),
    {},
  );
});

test('3.3.4 钉：包装器走 linker64、宿主传 wrapper、runtime 设 MAGPIE_BUN', async () => {
  const read = (p) => readFile(new URL(`../${p}`, import.meta.url), 'utf8');
  const wrap = await read('android/app/src/main/cpp/bun_wrap.c');
  assert.match(wrap, /\/system\/bin\/linker64/);
  assert.match(wrap, /MAIGENT_BUN_REAL/);
  assert.match(wrap, /magpie-bun/);
  const nodeService = await read(
    'android/app/src/main/java/com/maigent/host/NodeService.kt',
  );
  assert.match(nodeService, /nativeLibraryDir, "libbunwrap\.so"/);
  assert.match(nodeService, /MAIGENT_BUN_WRAPPER/);
  const runtime = await read('apps/server/magpie-runtime.mjs');
  assert.match(runtime, /prepareMagpieBunEnv/);
  assert.match(runtime, /MAIGENT_BUN_WRAPPER/);
  const manual = await read('android/scripts/build-apk-manual.sh');
  assert.match(manual, /lib\/arm64-v8a\/libbunwrap\.so/);
});
