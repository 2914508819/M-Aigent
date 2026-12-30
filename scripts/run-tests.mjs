#!/usr/bin/env node
// Formal test entry (3.6.2): platform-aware, no npm required.
//
//   node scripts/run-tests.mjs                 # full suite
//   node scripts/run-tests.mjs tests/v358-connectors.test.mjs [...]
//
// Desktop keeps `npm test`, which now delegates here. Android has
// no npm and the embedded Node runs in an app_process host that
// cannot fork test subprocesses, so tests always run through
// node:test `run({ isolation: 'none', concurrency: 1 })` in this
// process — the same files, the same assertions, no skipped
// suites. TSX files are transformed by tsx when it is usable;
// on Android (tsx needs a native esbuild binary) or when tsx is
// absent, esbuild-wasm bundles each .test.tsx (relative imports
// inlined, bare specifiers left external) into a temp file inside
// tests/ so `../apps/...` reads and node_modules resolution keep
// working. Missing transform/test dependencies are a hard,
// non-zero error — never a silent skip or a fake pass.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { run } from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testsDir = path.join(root, 'tests');
const TEST_FILE_RE = /^[^.].*\.test\.(mjs|tsx)$/;

function fail(message) {
  // Synchronous fd write: process.exit right after an async pipe
  // write can truncate the message (3.6.3).
  try { fs.writeSync(2, `[run-tests] 错误：${message}\n`); } catch { console.error(message); }
  process.exit(2);
}

// Flush stdout/stderr before exiting so the summary line always
// reaches the caller (pipe truncation on process.exit, 3.6.3).
// Leftover test handles are cut by the exit itself.
async function exitFlushed(code) {
  const flush = (stream) =>
    new Promise((resolve) => {
      try { stream.write('', () => resolve()); } catch { resolve(); }
      setTimeout(resolve, 1000).unref?.();
    });
  await Promise.all([flush(process.stdout), flush(process.stderr)]);
  process.exit(code);
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(
    '用法：node scripts/run-tests.mjs [测试文件...]\n' +
      '无参数跑 tests/*.test.mjs + tests/*.test.tsx 全量；\n' +
      '带参数只跑指定子集（路径或文件名均可）。失败/缺依赖退出非零。',
  );
  process.exit(0);
}
const unknownFlags = args.filter((arg) => arg.startsWith('-'));
if (unknownFlags.length)
  fail(`不认识的参数：${unknownFlags.join(' ')}（子集请直接给测试文件路径）`);

let discovered;
try {
  discovered = fs
    .readdirSync(testsDir)
    .filter((name) => TEST_FILE_RE.test(name))
    .sort()
    .map((name) => path.join(testsDir, name));
} catch (error) {
  fail(`读不到 tests 目录（${testsDir}）：${error.message}`);
}
if (!discovered.length) fail('tests/ 下没有发现任何 *.test.mjs / *.test.tsx，拒绝假成功。');

let selected = discovered;
if (args.length) {
  const picked = new Set();
  for (const arg of args) {
    const candidates = [
      path.resolve(process.cwd(), arg),
      path.resolve(root, arg),
      path.join(testsDir, arg),
    ];
    const found = candidates.find((candidate) => fs.existsSync(candidate));
    if (!found) fail(`指定的测试文件不存在：${arg}`);
    if (!TEST_FILE_RE.test(path.basename(found)))
      fail(`指定的文件不是 *.test.mjs / *.test.tsx：${arg}`);
    picked.add(found);
  }
  selected = [...picked].sort();
}

// --- TSX transform ----------------------------------------------------

const tsxFiles = selected.filter((file) => file.endsWith('.tsx'));
const tempFiles = [];
let transformMode = 'none';

async function tryTsx() {
  // tsx ships a native esbuild binary; it cannot run inside the
  // Android embedded Node, so Android goes straight to wasm.
  if (process.platform === 'android') return false;
  if (!fs.existsSync(path.join(root, 'node_modules', 'tsx', 'package.json'))) return false;
  try {
    const { register } = await import('tsx/esm/api');
    register({ tsconfig: path.join(root, 'apps', 'web', 'tsconfig.json') });
    return true;
  } catch {
    return false;
  }
}

async function bundleWithEsbuildWasm(files) {
  const esbuildEntry = path.join(root, 'node_modules', 'esbuild-wasm', 'esm', 'browser.js');
  const wasmPath = path.join(root, 'node_modules', 'esbuild-wasm', 'esbuild.wasm');
  if (!fs.existsSync(esbuildEntry) || !fs.existsSync(wasmPath)) return null;
  globalThis.self = globalThis; // browser build expects a worker-ish global
  const esbuild = await import(pathToFileURL(esbuildEntry).href);
  await esbuild.initialize({
    wasmModule: await WebAssembly.compile(fs.readFileSync(wasmPath)),
    worker: false,
  });
  // The esbuild-wasm browser build has no filesystem access, so
  // resolution/loading goes through Node fs here (same approach as
  // scripts/android-build.mjs). Bare specifiers stay external and
  // resolve at runtime from the project node_modules.
  const EXTS = ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.json', '.css'];
  const tryFile = (candidate) => {
    const options = [
      candidate,
      ...EXTS.map((ext) => candidate + ext),
      ...EXTS.map((ext) => path.join(candidate, 'index' + ext)),
    ];
    for (const option of options) {
      try {
        if (fs.statSync(option).isFile()) return option;
      } catch {
        /* next */
      }
    }
    return null;
  };
  const fsPlugin = {
    name: 'maigent-run-tests-fs',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (resolveArgs) => {
        if (resolveArgs.kind === 'entry-point') return { path: resolveArgs.path };
        if (resolveArgs.path.startsWith('.') || path.isAbsolute(resolveArgs.path)) {
          const resolved = tryFile(path.resolve(resolveArgs.resolveDir || root, resolveArgs.path));
          if (!resolved)
            return {
              errors: [{ text: `无法解析 ${resolveArgs.path}（来自 ${resolveArgs.resolveDir}）` }],
            };
          return { path: resolved };
        }
        return { path: resolveArgs.path, external: true };
      });
      build.onLoad({ filter: /.*/ }, (loadArgs) => {
        const ext = path.extname(loadArgs.path).slice(1);
        const loader =
          {
            tsx: 'tsx',
            ts: 'ts',
            jsx: 'jsx',
            js: 'js',
            mjs: 'js',
            cjs: 'js',
            json: 'json',
            css: 'empty',
            svg: 'empty',
            png: 'empty',
            jpg: 'empty',
            woff: 'empty',
            woff2: 'empty',
          }[ext] || 'js';
        return {
          contents: loader === 'empty' ? '' : fs.readFileSync(loadArgs.path, 'utf8'),
          loader,
          resolveDir: path.dirname(loadArgs.path),
        };
      });
    },
  };
  const bundled = new Map();
  for (const file of files) {
    const result = await esbuild.build({
      entryPoints: [file],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      target: 'es2022',
      jsx: 'automatic',
      sourcemap: 'inline',
      loader: {
        '.css': 'empty',
        '.svg': 'empty',
        '.png': 'empty',
        '.jpg': 'empty',
        '.woff': 'empty',
        '.woff2': 'empty',
      },
      plugins: [fsPlugin],
      logLevel: 'warning',
    });
    const output = result.outputFiles?.[0];
    if (!output) throw new Error(`esbuild-wasm 没有产出 ${path.basename(file)} 的转换结果`);
    // Same directory depth as the source test file: relative
    // `../apps/...` reads via import.meta.url and bare-specifier
    // resolution into the project node_modules both keep working.
    // The leading dot keeps leftovers out of test discovery.
    const temp = path.join(
      testsDir,
      `.run-tests-${process.pid}-${Math.random().toString(36).slice(2, 8)}-${path.basename(file, '.tsx')}.mjs`,
    );
    fs.writeFileSync(temp, output.text);
    tempFiles.push(temp);
    bundled.set(file, temp);
  }
  return bundled;
}

async function prepareFiles() {
  if (!tsxFiles.length) return selected;
  const forced = process.env.MAIGENT_TEST_TRANSFORM;
  if (forced && !['tsx', 'esbuild-wasm'].includes(forced))
    fail(`MAIGENT_TEST_TRANSFORM 只接受 tsx / esbuild-wasm，收到：${forced}`);
  if (forced !== 'esbuild-wasm' && (await tryTsx())) {
    transformMode = 'tsx';
    return selected;
  }
  if (forced === 'tsx')
    fail('指定了 tsx 转换但 tsx 不可用（未安装或当前平台跑不了原生 esbuild），拒绝跳过 TSX 用例。');
  let bundled;
  try {
    bundled = await bundleWithEsbuildWasm(tsxFiles);
  } catch (error) {
    fail(`esbuild-wasm 转换 TSX 失败：${error?.message ?? error}`);
  }
  if (!bundled)
    fail(
      'TSX 测试需要 tsx 或 esbuild-wasm，当前都不可用（node_modules 里缺依赖）。' +
        '桌面请先 npm ci；Android 请先跑 scripts/android-build.mjs 装依赖。拒绝跳过 TSX 用例假成功。',
    );
  transformMode = 'esbuild-wasm';
  return selected.map((file) => bundled.get(file) ?? file);
}

// --- Run --------------------------------------------------------------

let fatal = null;
process.on('unhandledRejection', (error) => {
  fatal = error;
  console.error(`[run-tests] 未处理的异步异常：${error?.stack ?? error}`);
});
process.on('uncaughtException', (error) => {
  fatal = error;
  console.error(`[run-tests] 未捕获异常：${error?.stack ?? error}`);
});

process.chdir(root);
const filesToRun = await prepareFiles().catch((error) => {
  fail(`测试准备失败：${error?.message ?? error}`);
});
console.log(
  `[run-tests] 发现文件=${discovered.length} 执行文件=${selected.length} ` +
    `tsx=${tsxFiles.length} 转换=${transformMode} isolation=none 平台=${process.platform}`,
);
for (const file of selected) console.log(`[run-tests] 文件 ${path.relative(root, file)}`);

const counts = { pass: 0, fail: 0, skip: 0, todo: 0 };
// Phased execution: with isolation 'none' every file is imported
// into this process before any test runs, so the .tsx suites'
// jsdom globals (window/document/matchMedia) would overwrite each
// other and pollute the .mjs suites. Run .mjs first, then each
// .tsx file as its own phase, so a suite's globals are installed
// only when its own tests execute. Same files, same assertions.
const phases = [];
const mjsFiles = filesToRun.filter((file) => !tsxFiles.some((tsx) => file.includes(path.basename(tsx, '.tsx'))));
const tsxRunFiles = filesToRun.filter((file) => !mjsFiles.includes(file));
if (mjsFiles.length) phases.push(mjsFiles);
for (const file of tsxRunFiles) phases.push([file]);
// Idle-tail watchdog (3.6.3): with isolation 'none', a test that
// leaves timers/servers/jsdom handles behind keeps the run()
// stream open forever after every assertion has passed — on the
// phone that hung until the bridge timeout killed the process.
// When every enqueued test has reported pass/fail, none is
// running, and no event arrives for 10s, the suite is done and
// only leftover handles remain: stop consuming and say so.
async function consumePhase(phase) {
  const stream = run({ files: phase, isolation: 'none', concurrency: 1 });
  const iterator = stream[Symbol.asyncIterator]();
  let enqueued = 0;
  let reported = 0;
  let running = 0;
  for (;;) {
    const idleMs = 10000; // generous: slow file imports on phone must not false-trigger
    const next = iterator.next();
    const raced = await Promise.race([
      next.then((result) => ({ result })),
      new Promise((resolve) => setTimeout(() => resolve({ idle: true }), idleMs)),
    ]);
    if (raced.idle) {
      if (reported > 0 && reported >= enqueued && running <= 0) {
        console.log('[run-tests] 全部用例已报告，残留句柄拖尾，强制收尾。');
        iterator.return?.()?.catch?.(() => {}); // never await: it hangs on the same handles
        return;
      }
      continue;
    }
    const { done, value: event } = raced.result;
    if (done) return;
    if (event.type === 'test:enqueue') enqueued += 1;
    else if (event.type === 'test:start') running += 1;
    else if (event.type === 'test:pass' || event.type === 'test:fail') {
      reported += 1;
      running -= 1;
    }
    handleEvent(event);
  }
}
function handleEvent(event) {
    const data = event.data ?? {};
    if (event.type === 'test:pass') {
      if (data.skip) counts.skip += 1;
      else if (data.todo) counts.todo += 1;
      else counts.pass += 1;
    } else if (event.type === 'test:fail') {
      counts.fail += 1;
      console.error(`✖ ${data.name}`);
      const error = data.details?.error;
      if (error) console.error(String(error.stack ?? error));
    } else if (event.type === 'test:diagnostic') {
      console.log(`[run-tests] 诊断 ${data.message}`);
    }
}
try {
  for (const phase of phases) await consumePhase(phase);
} catch (error) {
  fatal = error;
  console.error(`[run-tests] 测试运行器异常：${error?.stack ?? error}`);
} finally {
  for (const temp of tempFiles) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      /* leftover dotfiles are excluded from discovery */
    }
  }
}

console.log(
  `[run-tests] 结果 发现=${discovered.length} 执行文件=${selected.length} ` +
    `pass=${counts.pass} fail=${counts.fail} skip=${counts.skip} todo=${counts.todo}` +
    (fatal ? ' fatal=1' : ''),
);
if (counts.fail > 0 || fatal) await exitFlushed(1);
if (counts.pass + counts.skip + counts.todo === 0) fail('一个用例都没执行，拒绝假成功。');
await exitFlushed(0);
