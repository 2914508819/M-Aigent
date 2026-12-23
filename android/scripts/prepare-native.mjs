#!/usr/bin/env node
// Prepares everything the APK embeds, into gitignored locations:
//   android/app/src/main/jniLibs/arm64-v8a/{libnode.so,libc++_shared.so,
//                                           libnodebridge.so,libmagpie.so}
//   android/app/src/main/assets/maigent-server.zip
//
// Embedded Node: official nodejs-mobile only ships Node 18 (no
// node:sqlite, which the server needs), so we pin a prebuilt Node 26
// arm64 libnode (MIT package, SHA-256 verified below). Bump the pin
// deliberately, never silently.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const jniDir = path.join(root, 'android/app/src/main/jniLibs/arm64-v8a');
const assetsDir = path.join(root, 'android/app/src/main/assets');
const cacheDir = path.join(root, 'android/.cache');
mkdirSync(jniDir, { recursive: true });
mkdirSync(assetsDir, { recursive: true });
mkdirSync(cacheDir, { recursive: true });

const LIBNODE = {
  version: '0.12.0',
  url: 'https://registry.npmjs.org/@downdraft/native-mobile-android-arm64/-/native-mobile-android-arm64-0.12.0.tgz',
  sha256: '5d854aa2bb2a1b9105402885d1b274daf43088b46bee61a5290d9e61c35465e7',
  nodeVersion: '26.10.0',
};

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}
function run(cmd, args, opts = {}) {
  console.log('+', cmd, args.join(' '));
  execFileSync(cmd, args, { stdio: 'inherit', ...opts });
}
function mb(file) {
  return `${(statSync(file).size / 1048576).toFixed(1)}MB`;
}

// 1. libnode.so + libc++_shared.so -------------------------------------------
const tgz = path.join(cacheDir, `libnode-${LIBNODE.version}.tgz`);
if (!existsSync(tgz) || sha256(tgz) !== LIBNODE.sha256) {
  run('curl', ['-fL', '-o', tgz, LIBNODE.url]);
  if (sha256(tgz) !== LIBNODE.sha256) throw new Error('libnode tarball SHA-256 mismatch');
}
const unpack = path.join(cacheDir, 'libnode-pkg');
rmSync(unpack, { recursive: true, force: true });
mkdirSync(unpack, { recursive: true });
run('tar', ['xzf', tgz, '-C', unpack, 'package/lib/libnode.so', 'package/lib/libc++_shared.so']);
for (const name of ['libnode.so', 'libc++_shared.so']) {
  cpSync(path.join(unpack, 'package/lib', name), path.join(jniDir, name));
}
// Strip debug info if a stripper is available (zig objcopy or llvm-strip).
const zig = process.env.ZIG || 'zig';
try {
  for (const name of ['libnode.so', 'libc++_shared.so']) {
    const file = path.join(jniDir, name);
    run(zig, ['objcopy', '--strip-all', file, `${file}.stripped`]);
    cpSync(`${file}.stripped`, file);
    rmSync(`${file}.stripped`, { force: true });
  }
} catch {
  console.warn('warn: no stripper found, libnode ships unstripped');
}
console.log(`libnode (Node ${LIBNODE.nodeVersion}) ${mb(path.join(jniDir, 'libnode.so'))}`);

// 2. JNI bridge ---------------------------------------------------------------
const cpp = path.join(root, 'android/app/src/main/cpp/node_bridge.cpp');
const bridgeOut = path.join(jniDir, 'libnodebridge.so');
const jdk = process.env.JAVA_HOME;
const jniInclude = jdk ? path.join(jdk, 'include') : '/usr/lib/jvm/default-java/include';
try {
  run(zig, [
    'c++', '-target', 'aarch64-linux-android.26', '-shared', '-fPIC', '-O2',
    `-I${jniInclude}`, `-I${path.join(jniInclude, 'linux')}`,
    cpp, `-L${jniDir}`, '-lnode', '-o', bridgeOut,
  ]);
} catch {
  // NDK clang fallback (gradle/CMake builds use CMakeLists.txt instead).
  const ndkClang = process.env.NDK_CLANG;
  if (!ndkClang) throw new Error('need zig (ZIG=) or NDK clang (NDK_CLANG=) to build node bridge');
  run(ndkClang, [
    '-shared', '-fPIC', '-O2', '-static-libstdc++',
    `-I${jniInclude}`, `-I${path.join(jniInclude, 'linux')}`,
    cpp, `-L${jniDir}`, '-lnode', '-o', bridgeOut,
  ]);
}
console.log(`libnodebridge.so ${mb(bridgeOut)}`);

// 2b. Bun wrapper (3.3.4): tiny PIE executable shipped as
// libbunwrap.so so it extracts to nativeLibraryDir; Magpie's
// downloaded plugin Bun cannot exec from the data dir (W^X), the
// wrapper re-execs it through /system/bin/linker64.
const bunWrapOut = path.join(jniDir, 'libbunwrap.so');
const bunWrapSrc = path.join(root, 'android/app/src/main/cpp/bun_wrap.c');
try {
  run(zig, ['cc', '-target', 'aarch64-linux-android.26', '-O2', '-fPIE', '-pie',
    bunWrapSrc, '-o', bunWrapOut]);
} catch {
  const ndkClang = process.env.NDK_CLANG ||
    (process.env.ANDROID_NDK_HOME
      ? path.join(process.env.ANDROID_NDK_HOME,
        'toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android26-clang')
      : null);
  if (!ndkClang || !existsSync(ndkClang))
    throw new Error('need zig (ZIG=) or NDK clang (NDK_CLANG=) to build bun wrapper');
  run(ndkClang, ['-O2', '-fPIE', '-pie', '-Wl,-z,max-page-size=16384',
    bunWrapSrc, '-o', bunWrapOut]);
}
console.log(`libbunwrap.so ${mb(bunWrapOut)}`);

// 3. Magpie arm64 (static Go binary, shipped as libmagpie.so so Android
//    lets the app exec it from nativeLibraryDir) ------------------------------
const magpieOut = path.join(jniDir, 'libmagpie.so');
const go = process.env.MAGPIE_GO || 'go';
if (existsSync(path.join(root, 'vendor/magpie/go.mod'))) {
  try {
    // -buildmode=pie is required: the downloaded binary is spawned
    // through /system/bin/linker64 (W^X), and Android's linker refuses
    // non-PIE executables ("only position independent executables
    // (PIE) are supported") — that was the MAGPIE_EXITED on device.
    // GOOS=android + CGO external linking is also required: a
    // GOOS=linux CGO_ENABLED=0 build emits PT_TLS with p_align=8, and
    // Bionic aborts on load ("executable's TLS segment is
    // underaligned: alignment is 8, needs to be at least 64 for
    // ARM64 Bionic"). The NDK-linked android build has no underaligned
    // PT_TLS (verified with readelf: no TLS segment, LOAD align
    // 0x4000 via -z max-page-size=16384). Needs NDK clang:
    // NDK_CLANG=/path/to/aarch64-linux-android26-clang.
    const ndkClang = process.env.NDK_CLANG ||
      (process.env.ANDROID_NDK_HOME
        ? path.join(process.env.ANDROID_NDK_HOME,
          'toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android26-clang')
        : null);
    if (!ndkClang || !existsSync(ndkClang)) {
      throw new Error('need NDK clang (NDK_CLANG= or ANDROID_NDK_HOME=) for Magpie android build');
    }
    run(go, ['build', '-buildmode=pie', '-tags', 'nogui grpcnotrace', '-trimpath', '-buildvcs=false',
      '-ldflags', '-s -w -linkmode=external -extldflags "-Wl,-z,max-page-size=16384"',
      '-o', magpieOut, '.'], {
      cwd: path.join(root, 'vendor/magpie'),
      env: {
        ...process.env, GOOS: 'android', GOARCH: 'arm64', CGO_ENABLED: '1',
        CC: ndkClang,
        GOTOOLCHAIN: 'local',
        GOCACHE: path.join(cacheDir, 'go-cache'),
        GOPATH: path.join(cacheDir, 'go-path'),
        TMPDIR: cacheDir,
      },
    });
    console.log(`libmagpie.so (arm64) ${mb(magpieOut)}`);
  } catch (error) {
    console.warn(`warn: Magpie arm64 build failed (${error.message}); model management degrades`);
    rmSync(magpieOut, { force: true });
  }
} else {
  console.warn('warn: vendor/magpie missing; Magpie not bundled, model management degrades');
  rmSync(magpieOut, { force: true });
}

// 4. Server bundle zip ---------------------------------------------------------
const stage = path.join(cacheDir, 'server-stage');
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const dir of ['apps/server', 'apps/core', 'apps/shared', 'apps/web', 'scripts', 'skills', 'references']) {
  const src = path.join(root, dir);
  if (existsSync(src)) cpSync(src, path.join(stage, dir), { recursive: true });
}
cpSync(path.join(root, 'package.json'), path.join(stage, 'package.json'));
cpSync(path.join(root, 'package-lock.json'), path.join(stage, 'package-lock.json'));
// Production dependency closure for the server's bare imports only.
const lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
const roots = ['@modelcontextprotocol/client', 'ajv', 'ajv-formats', 'yaml'];
const wanted = new Set();
const queue = [...roots];
while (queue.length) {
  const name = queue.pop();
  if (wanted.has(name)) continue;
  wanted.add(name);
  const entry = lock.packages[`node_modules/${name}`];
  for (const dep of Object.keys(entry?.dependencies ?? {})) queue.push(dep);
}
for (const name of wanted) {
  const src = path.join(root, 'node_modules', name);
  if (!existsSync(src)) throw new Error(`missing production dependency ${name}; run npm ci`);
  cpSync(src, path.join(stage, 'node_modules', name), { recursive: true });
}
writeFileSync(path.join(stage, 'BUNDLE.json'), JSON.stringify({
  version: JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version,
  nodeVersion: LIBNODE.nodeVersion,
  magpieBundled: existsSync(magpieOut),
}, null, 2));
const zipPath = path.join(assetsDir, 'maigent-server.zip');
rmSync(zipPath, { force: true });
run('python3', ['-c', `
import os, zipfile
stage = ${JSON.stringify(stage)}
with zipfile.ZipFile(${JSON.stringify(zipPath)}, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for base, dirs, files in os.walk(stage):
        dirs.sort()
        for name in sorted(files):
            full = os.path.join(base, name)
            z.write(full, os.path.relpath(full, stage))
`]);
console.log(`maigent-server.zip ${mb(zipPath)} (deps: ${[...wanted].sort().join(', ')})`);
console.log('prepare-native done');
