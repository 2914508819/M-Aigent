#!/usr/bin/env node
// On-device build for the Android host (also runnable on desktop).
//
// The APK pulls the M-Aigent source archive (git tarball or a bundle
// from the user's own server) and runs this script with the embedded
// Node runtime. There is no git/npm binary on the phone, so this
// script is a deliberately small installer + builder:
//
//   1. If apps/web/dist and the server's production dependencies are
//      already present (a prebuilt bundle from the user's server),
//      skip everything and exit 0.
//   2. Otherwise resolve the dependency closure from package-lock.json
//      (production deps + esbuild-wasm + the test-only deps the
//      formal test entry needs on-device: jsdom/@testing-library,
//      so scripts/run-tests.mjs can run the full suite incl. TSX
//      via esbuild-wasm before a GitHub push), download the
//      locked tarballs from their resolved registry URLs, verify
//      sha512 integrity, and extract them into node_modules.
//   3. Bundle the frontend with esbuild-wasm in-process (pure
//      JS/wasm, no native bindings: rolldown/lightningcss .node
//      addons crash the embedded Android Node with libc++abi
//      terminating). No typecheck on device.
//
// Downloaded tarballs are cached in <parent-of-root>/.deps-cache so
// repeat pulls only fetch what changed. Env: MAIGENT_DEPS_CACHE,
// MAIGENT_BUILD_FORCE=1 to rebuild even when dist exists.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const root = path.resolve(process.argv[2] || process.cwd());
const force = process.env.MAIGENT_BUILD_FORCE === '1';
const cacheDir = process.env.MAIGENT_DEPS_CACHE
  || path.join(path.dirname(root), '.deps-cache');
const log = (msg) => console.log(`[build] ${msg}`);

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const distIndex = path.join(root, 'apps/web/dist/index.html');
const serverDeps = ['@modelcontextprotocol/client', 'ajv', 'ajv-formats', 'yaml'];
const testDeps = ['esbuild-wasm', 'jsdom', '@testing-library/react', '@testing-library/user-event', '@modelcontextprotocol/server'];
// react/react-dom are production deps the TSX suites import
// directly; the skip-build check must require them too, or a
// slot built by an older closure passes depsPresent and the
// connector gate dies on `Cannot find package 'react'` (3.7.5).
const gateDeps = ['react', 'react-dom'];
const depsPresent = [...serverDeps, ...testDeps, ...gateDeps].every((name) =>
  fs.existsSync(path.join(root, 'node_modules', name, 'package.json')));

// Dist version stamp (3.5.4): a version bump without a dist rebuild
// ships a stale UI whose 新版本 banner refresh can never clear.
// Only skip when the stamp matches package.json.
const distStamp = path.join(root, 'apps/web/dist/version.json');
let stampVersion = '';
try { stampVersion = JSON.parse(fs.readFileSync(distStamp, 'utf8')).version || ''; } catch {}
if (!force && fs.existsSync(distIndex) && depsPresent && stampVersion === pkg.version) {
  log(`拉取包已含 dist 与运行依赖（v${pkg.version}），跳过构建。`);
  process.exit(0);
}
if (fs.existsSync(distIndex) && stampVersion !== pkg.version) {
  log(`dist 版本戳 ${stampVersion || '无'} 与 package.json ${pkg.version} 不一致，重建前端。`);
}

// ---------- dependency closure from package-lock ----------
const lock = JSON.parse(
  fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
const lockPkgs = lock.packages || {};

function platformOk(entry) {
  const osOk = !entry.os || entry.os.includes(process.platform)
    || entry.os.some((o) => o.startsWith('!') && o.slice(1) !== process.platform);
  const cpuOk = !entry.cpu || entry.cpu.includes(process.arch)
    || entry.cpu.some((c) => c.startsWith('!') && c.slice(1) !== process.arch);
  return osOk && cpuOk;
}

/** Resolve `name` as seen from lock path `from` ('' = root). */
function resolveLockPath(name, from) {
  let dir = from;
  while (true) {
    const candidate = dir ? `${dir}/node_modules/${name}` : `node_modules/${name}`;
    if (lockPkgs[candidate]) return candidate;
    if (!dir) return null;
    const cut = dir.lastIndexOf('/node_modules/');
    dir = cut >= 0 ? dir.slice(0, cut) : '';
  }
}

const wanted = new Map(); // lockPath -> entry
const queue = [];
for (const name of [...Object.keys(pkg.dependencies || {}),
  ...testDeps]) {
  const p = resolveLockPath(name, '');
  if (p) queue.push(p);
  else log(`警告：lock 里找不到 ${name}`);
}
while (queue.length) {
  const lockPath = queue.pop();
  if (wanted.has(lockPath)) continue;
  const entry = lockPkgs[lockPath];
  if (!entry || entry.link) continue;
  if (!platformOk(entry)) continue; // other-platform native binding etc.
  wanted.set(lockPath, entry);
  const deps = {
    ...(entry.dependencies || {}),
    ...(entry.optionalDependencies || {}),
    ...(entry.peerDependencies || {}),
  };
  for (const name of Object.keys(deps)) {
    const resolved = resolveLockPath(name, lockPath);
    if (resolved && !wanted.has(resolved)) queue.push(resolved);
  }
}
log(`依赖闭包 ${wanted.size} 个包（${process.platform}/${process.arch}）`);

// ---------- minimal tar.gz extraction ----------
function extractTarGz(buffer, destDir, stripFirst) {
  const tar = zlib.gunzipSync(buffer);
  let offset = 0;
  let longName = null;
  let paxPath = null;
  const readStr = (start, len) =>
    tar.toString('utf8', start, start + len).replace(/\0.*$/, '');
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    let name = readStr(offset, 100);
    const prefix = readStr(offset + 345, 155);
    if (prefix) name = `${prefix}/${name}`;
    const size = parseInt(readStr(offset + 124, 12).trim() || '0', 8) || 0;
    const type = String.fromCharCode(header[156] || 48);
    const mode = parseInt(readStr(offset + 100, 8).trim() || '644', 8);
    const linkName = readStr(offset + 157, 100);
    const dataStart = offset + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (type === 'L') { longName = data.toString('utf8').replace(/\0.*$/, ''); continue; }
    if (type === 'x' || type === 'g') {
      const text = data.toString('utf8');
      const match = text.match(/ path=([^\n]+)/);
      if (match && type === 'x') paxPath = match[1];
      continue;
    }
    name = paxPath || longName || name;
    longName = null; paxPath = null;
    if (stripFirst) name = name.split('/').slice(1).join('/');
    if (!name || name.endsWith('/')) {
      if (name) fs.mkdirSync(path.join(destDir, name), { recursive: true });
      continue;
    }
    const out = path.join(destDir, name);
    if (!out.startsWith(destDir + path.sep)) continue; // zip-slip guard
    fs.mkdirSync(path.dirname(out), { recursive: true });
    if (type === '2') { // symlink
      try { fs.rmSync(out, { force: true }); fs.symlinkSync(linkName, out); }
      catch { /* symlinks are best-effort on Android */ }
    } else if (type === '0' || type === '\0' || type === '7') {
      fs.writeFileSync(out, data);
      if (mode & 0o111) try { fs.chmodSync(out, 0o755); } catch { /* noop */ }
    }
  }
}

// ---------- download + install ----------
fs.mkdirSync(cacheDir, { recursive: true });
const items = [...wanted.entries()].filter(([, e]) => e.resolved);
let doneCount = 0;

async function installOne([lockPath, entry]) {
  const dest = path.join(root, lockPath);
  const marker = path.join(dest, 'package.json');
  if (fs.existsSync(marker)) {
    try {
      if (JSON.parse(fs.readFileSync(marker, 'utf8')).version === entry.version) {
        doneCount++; return;
      }
    } catch { /* reinstall */ }
  }
  const cacheFile = path.join(cacheDir,
    `${lockPath.replaceAll('/', '__')}@${entry.version}.tgz`);
  let buffer;
  if (fs.existsSync(cacheFile)) {
    buffer = fs.readFileSync(cacheFile);
  } else {
    const response = await fetch(entry.resolved, {
      headers: { 'user-agent': 'M-Aigent-Host build' },
      signal: AbortSignal.timeout(120000),
    });
    if (!response.ok) throw new Error(`下载失败 HTTP ${response.status}：${entry.resolved}`);
    buffer = Buffer.from(await response.arrayBuffer());
    if (entry.integrity?.startsWith('sha512-')) {
      const actual = createHash('sha512').update(buffer).digest('base64');
      if (actual !== entry.integrity.slice('sha512-'.length)) {
        throw new Error(`完整性校验失败：${lockPath}@${entry.version}`);
      }
    }
    fs.writeFileSync(cacheFile, buffer);
  }
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  extractTarGz(buffer, dest, true);
  doneCount++;
  if (doneCount % 25 === 0 || doneCount === items.length) {
    log(`依赖安装 ${doneCount}/${items.length}`);
  }
}

const CONCURRENCY = 8;
let cursor = 0;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (cursor < items.length) await installOne(items[cursor++]);
}));
log(`依赖就绪，共 ${items.length} 个包。`);

// .bin links some packages expect (vite bin is invoked via import,
// but keep parity with npm for anything shelling out).
const binDir = path.join(root, 'node_modules/.bin');
fs.mkdirSync(binDir, { recursive: true });
for (const [lockPath, entry] of items) {
  const bin = entry.bin;
  if (!bin) continue;
  const entries = typeof bin === 'string'
    ? [[lockPath.split('/').pop(), bin]] : Object.entries(bin);
  for (const [name, rel] of entries) {
    const target = path.join(root, lockPath, rel);
    const link = path.join(binDir, name);
    try {
      fs.rmSync(link, { force: true });
      fs.symlinkSync(path.relative(binDir, target), link);
    } catch { /* best effort */ }
  }
}

// ---------- esbuild-wasm build (pure JS/wasm, no native addons) ----------
log('构建前端（esbuild-wasm，跳过 typecheck）…');
globalThis.self = globalThis; // browser build expects a worker-ish global
const esbuild = await import(pathToFileURL(
  path.join(root, 'node_modules/esbuild-wasm/esm/browser.js')).href);
await esbuild.initialize({
  wasmModule: await WebAssembly.compile(fs.readFileSync(
    path.join(root, 'node_modules/esbuild-wasm/esbuild.wasm'))),
  worker: false,
});
const EXTS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.json', '.css'];
function tryFile(p) {
  const cands = [p, ...EXTS.map((e) => p + e),
    ...EXTS.map((e) => path.join(p, 'index' + e))];
  for (const c of cands) {
    try { if (fs.statSync(c).isFile()) return c; } catch { /* next */ }
  }
  return null;
}
function pickCond(v) {
  if (typeof v === 'string') return v;
  if (!v || typeof v !== 'object') return null;
  for (const k of ['browser', 'import', 'module', 'default', 'require', 'node']) {
    if (v[k]) { const r = pickCond(v[k]); if (r) return r; }
  }
  return null;
}
function pkgEntry(dir, sub) {
  const pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  if (sub) {
    let t = null;
    if (pj.exports) {
      const key = './' + sub;
      t = pickCond(pj.exports[key]);
      if (!t) for (const [k, val] of Object.entries(pj.exports)) {
        if (k.endsWith('/*') && key.startsWith(k.slice(0, -1))) {
          const s = pickCond(val);
          if (s) t = s.replace('*', key.slice(k.length - 1));
        }
      }
    }
    return tryFile(t ? path.join(dir, t) : path.join(dir, sub));
  }
  let t = null;
  if (pj.exports) t = pickCond(pj.exports['.'] || pj.exports);
  t = t || pj.module || pj.main || 'index.js';
  return tryFile(path.join(dir, t));
}
function resolveBare(spec, fromDir) {
  const parts = spec.split('/');
  const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  const sub = spec.slice(name.length + 1);
  let dir = fromDir;
  while (true) {
    const cand = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(cand, 'package.json'))) {
      const r = pkgEntry(cand, sub);
      if (r) return r;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
const fsPlugin = {
  name: 'maigent-fs',
  setup(b) {
    b.onResolve({ filter: /.*/ }, (a) => {
      if (a.kind === 'entry-point') return { path: a.path };
      const from = a.resolveDir || root;
      let p = null;
      if (a.path.startsWith('.') || path.isAbsolute(a.path)) {
        p = tryFile(path.resolve(from, a.path));
      } else if (a.path.startsWith('#')) {
        let d = from;
        while (!fs.existsSync(path.join(d, 'package.json'))
          && path.dirname(d) !== d) d = path.dirname(d);
        const pj = JSON.parse(
          fs.readFileSync(path.join(d, 'package.json'), 'utf8'));
        const t = pickCond(pj.imports && pj.imports[a.path]);
        p = t ? tryFile(path.join(d, t)) : null;
      } else {
        // bare specifier, or CSS url(fonts/...) relative without ./
        p = resolveBare(a.path, from) || tryFile(path.resolve(from, a.path));
      }
      if (!p) return { errors: [{ text: `无法解析 ${a.path}（来自 ${from}）` }] };
      return { path: p };
    });
    b.onLoad({ filter: /.*/ }, (a) => {
      const ext = path.extname(a.path).slice(1);
      const loader = { tsx: 'tsx', ts: 'ts', jsx: 'jsx', js: 'js', mjs: 'js',
        cjs: 'js', json: 'json', css: 'css', svg: 'file', png: 'file',
        woff: 'file', woff2: 'file', ttf: 'file' }[ext] || 'js';
      return {
        contents: loader === 'file'
          ? fs.readFileSync(a.path) : fs.readFileSync(a.path, 'utf8'),
        loader,
        resolveDir: path.dirname(a.path),
      };
    });
  },
};
const distDir = path.join(root, 'apps/web/dist');
fs.rmSync(distDir, { recursive: true, force: true });
const result = await esbuild.build({
  entryPoints: [path.join(root, 'apps/web/src/main.tsx')],
  bundle: true, splitting: true, format: 'esm', write: false,
  outdir: distDir,
  entryNames: 'assets/[name]-[hash]',
  chunkNames: 'assets/[name]-[hash]',
  assetNames: 'assets/[name]-[hash]',
  jsx: 'automatic', target: 'es2022', minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [fsPlugin], logLevel: 'warning', metafile: true,
});
for (const f of result.outputFiles) {
  fs.mkdirSync(path.dirname(f.path), { recursive: true });
  fs.writeFileSync(f.path, f.contents);
}
// index.html from the source template, pointing at hashed assets.
const outputs = Object.keys(result.metafile.outputs)
  .map((p) => 'assets/' + path.basename(p));
const entryJs = outputs.find((p) => /assets\/main-[^/]+\.js$/.test(p));
const entryCss = outputs.find((p) => /assets\/main-[^/]+\.css$/.test(p));
if (!entryJs) throw new Error('构建完成但找不到入口 JS');
let html = fs.readFileSync(path.join(root, 'apps/web/index.html'), 'utf8');
html = html.replace(/<script type="module" src="[^"]*"><\/script>/,
  `<script type="module" crossorigin src="/${entryJs.replace('apps/web/dist/', '')}"></script>`);
if (entryCss) {
  html = html.replace('</head>',
    `    <link rel="stylesheet" crossorigin href="/${entryCss.replace('apps/web/dist/', '')}" />\n  </head>`);
}
fs.writeFileSync(distIndex, html);
// public/ assets (favicon etc.)
const publicDir = path.join(root, 'apps/web/public');
if (fs.existsSync(publicDir)) {
  for (const name of fs.readdirSync(publicDir)) {
    fs.cpSync(path.join(publicDir, name), path.join(distDir, name),
      { recursive: true });
  }
}
fs.writeFileSync(distStamp, JSON.stringify({ version: pkg.version }));
if (!fs.existsSync(distIndex)) throw new Error('构建完成但 dist/index.html 不存在');
log(`构建完成：apps/web/dist 就绪（v${pkg.version}，${result.outputFiles.length} 个文件）。`);
