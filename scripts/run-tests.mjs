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
import { fileURLToPath } from 'node:url';
import { register as registerHooks } from 'node:module';
import { run } from 'node:test';

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// --root <dir> (3.6.5): test a tree other than the one this script
// lives in. The connector gate uses it when the project being
// pushed has tests/ but no scripts/run-tests.mjs of its own —
// the slot's runner discovers and runs the project's tests.
const rootArgIndex = process.argv.indexOf('--root');
const root = rootArgIndex >= 0 && process.argv[rootArgIndex + 1]
  ? path.resolve(process.argv[rootArgIndex + 1])
  : scriptRoot;
// --log-file <path> (3.7.9): tee the complete runner output to a
// file. The connector gate only ever sees a tail (bridge 64K,
// gate 8K, persisted detail 4K), so a device failure list was
// truncated away and undiagnosable (3.7.7 probe). The log file
// keeps everything; the gate reports its path.
const logArgIndex = process.argv.indexOf('--log-file');
const logFile = logArgIndex >= 0 && process.argv[logArgIndex + 1]
  ? path.resolve(process.argv[logArgIndex + 1])
  : null;
if (logFile) {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, `[run-tests] 日志开始 ${new Date().toISOString()} 根=${root}\n`);
    const tee = (original) => (...args) => {
      try {
        fs.appendFileSync(
          logFile,
          `${args.map((arg) => (typeof arg === 'string' ? arg : String(arg?.stack ?? arg))).join(' ')}\n`,
        );
      } catch { /* logging never breaks the suite */ }
      return original(...args);
    };
    console.log = tee(console.log.bind(console));
    console.error = tee(console.error.bind(console));
  } catch { /* unwritable log path: suite still runs, tail still returned */ }
}
const testsDir = path.join(root, 'tests');
const TEST_FILE_RE = /^[^.].*\.test\.(mjs|tsx)$/;

function fail(message) {
  if (logFile) {
    try { fs.appendFileSync(logFile, `[run-tests] 错误：${message}\n`); } catch { /* tail still returned */ }
  }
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

// Android child-process adaptation (3.6.5): process.execPath is
// /system/bin/app_process64 there, so tests spawning
// process.execPath as Node crashed natively (dalvik-cache /
// ANDROID_DATA). The host ships libnodeshim.so (PIE in
// nativeLibraryDir) which re-execs app_process into
// NodeExecMain; point execPath at it so spawn(process.execPath)
// keeps real Node semantics on device. Desktop untouched.
if (process.platform === 'android' && process.env.MAIGENT_NODE_SHIM
  && fs.existsSync(process.env.MAIGENT_NODE_SHIM)) {
  process.execPath = process.env.MAIGENT_NODE_SHIM;
}

const args = process.argv.slice(2).filter((arg, index, all) =>
  arg !== '--root' && all[index - 1] !== '--root'
  && arg !== '--log-file' && all[index - 1] !== '--log-file');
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
let transformMode = 'none';

async function tryTsx() {
  // tsx ships a native esbuild binary; it cannot run inside the
  // Android embedded Node, so Android goes straight to wasm.
  if (process.platform === 'android') return false;
  if (!fs.existsSync(path.join(scriptRoot, 'node_modules', 'tsx', 'package.json'))) return false;
  try {
    const { register } = await import('tsx/esm/api');
    register({ tsconfig: path.join(scriptRoot, 'apps', 'web', 'tsconfig.json') });
    return true;
  } catch {
    return false;
  }
}

// esbuild-wasm path (3.6.5): register module hooks
// (scripts/test-loader.mjs) that transform .ts/.tsx/.jsx per file
// and resolve extensionless relative imports. This covers .mjs
// tests importing TS/TSX sources indirectly — the old bundle-only
// path transformed just the *.test.tsx entries and those imports
// died on device. No bundling, so import.meta.url-relative paths
// in apps/ modules keep working.
function registerWasmLoader() {
  const entry = path.join(scriptRoot, 'node_modules', 'esbuild-wasm', 'esm', 'browser.js');
  const wasmPath = path.join(scriptRoot, 'node_modules', 'esbuild-wasm', 'esbuild.wasm');
  const rootEntry = path.join(root, 'node_modules', 'esbuild-wasm', 'esm', 'browser.js');
  if (!fs.existsSync(entry) && !fs.existsSync(rootEntry)) return false;
  if (!fs.existsSync(wasmPath)
    && !fs.existsSync(path.join(root, 'node_modules', 'esbuild-wasm', 'esbuild.wasm')))
    return false;
  process.env.MAIGENT_TEST_LOADER_ROOT = scriptRoot;
  registerHooks('./test-loader.mjs', import.meta.url);
  return true;
}

async function prepareFiles() {
  const forced = process.env.MAIGENT_TEST_TRANSFORM;
  if (forced && !['tsx', 'esbuild-wasm'].includes(forced))
    fail(`MAIGENT_TEST_TRANSFORM 只接受 tsx / esbuild-wasm，收到：${forced}`);
  if (forced !== 'esbuild-wasm' && (await tryTsx())) {
    transformMode = 'tsx';
    return selected;
  }
  if (forced === 'tsx')
    fail('指定了 tsx 转换但 tsx 不可用（未安装或当前平台跑不了原生 esbuild），拒绝跳过 TSX 用例。');
  let registered = false;
  try {
    registered = registerWasmLoader();
  } catch (error) {
    fail(`注册 esbuild-wasm 测试 loader 失败：${error?.message ?? error}`);
  }
  if (!registered)
    fail(
      'TS/TSX 测试需要 tsx 或 esbuild-wasm，当前都不可用（node_modules 里缺依赖）。' +
        '桌面请先 npm ci；Android 请先跑 scripts/android-build.mjs 装依赖。拒绝跳过 TSX 用例假成功。',
    );
  transformMode = 'esbuild-wasm';
  return selected;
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

// Dependency preflight (3.7.5): a gate tree without node_modules
// used to die mid-suite with `Cannot find package 'react'` in
// routing.test.tsx, which reads like a product failure. The
// esbuild-wasm loader falls back to this runner's own
// node_modules for bare specifiers, so accept deps from either
// tree; if neither has them, fail up front naming the fix.
if (tsxFiles.length) {
  const missing = ['react', 'react-dom', 'jsdom'].filter(
    (name) =>
      !fs.existsSync(path.join(root, 'node_modules', name, 'package.json')) &&
      !fs.existsSync(path.join(scriptRoot, 'node_modules', name, 'package.json')),
  );
  if (missing.length)
    fail(
      `TSX 测试缺依赖：${missing.join('、')}（${root} 与 ${scriptRoot} 都没有 node_modules）。` +
        '桌面请先 npm ci；Android 请先拉取构建装依赖。拒绝假成功。',
    );
}

process.chdir(root);
const filesToRun = await prepareFiles().catch((error) => {
  fail(`测试准备失败：${error?.message ?? error}`);
});
console.log(
  `[run-tests] 发现文件=${discovered.length} 执行文件=${selected.length} ` +
    `tsx=${tsxFiles.length} 转换=${transformMode} isolation=none 平台=${process.platform} 根=${root}`,
);
const startedAt = Date.now();
// Progress location + no-progress watchdog (3.7.1): the 3.7.0
// device full suite hung ~540s at one heartbeat with no way to
// tell which file/test was stuck, until the outer 600s deadline
// killed it (exit 124, no summary). Track the current file/test
// from node:test events, print them in every heartbeat, and if
// no test event arrives for the budget, report the stuck spot
// and exit 124 honestly instead of hanging to an outer kill.
// Budget: MAIGENT_TEST_STALL_MS, default 240s (phone files are
// slow; a single file legitimately running tests keeps events
// flowing, only a true hang goes silent). 0 disables.
const stallMs = (() => {
  const raw = process.env.MAIGENT_TEST_STALL_MS;
  if (raw === undefined || raw === '') return 240_000;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : 240_000;
})();
let lastEventAt = Date.now();
let currentFile = '';
let currentTest = '';
const heartbeat = setInterval(() => {
  const idleS = Math.round((Date.now() - lastEventAt) / 1000);
  console.log(
    `[run-tests] 进度 已运行=${Math.round((Date.now() - startedAt) / 1000)}s ` +
      `pass=${counts.pass} fail=${counts.fail} skip=${counts.skip} todo=${counts.todo} ` +
      `无事件=${idleS}s 当前文件=${currentFile || '-'} 当前用例=${currentTest || '-'}`,
  );
  if (stallMs > 0 && Date.now() - lastEventAt > stallMs) {
    clearInterval(heartbeat);
    try {
      fs.writeSync(
        2,
        `[run-tests] 卡住：${Math.round(stallMs / 1000)}s 无测试事件，` +
          `当前文件=${currentFile || '未知'} 当前用例=${currentTest || '未知'} ` +
          `pass=${counts.pass} fail=${counts.fail} skip=${counts.skip} todo=${counts.todo}，` +
          `按超时退出 124（不是通过）。\n`,
      );
    } catch { /* exit code still tells the truth */ }
    process.exit(124);
  }
}, 15000);
heartbeat.unref?.();
for (const file of selected) console.log(`[run-tests] 文件 ${path.relative(root, file)}`);

const counts = { pass: 0, fail: 0, skip: 0, todo: 0 };
const failedNames = [];
// Phased execution: with isolation 'none' every file is imported
// into this process before any test runs, so the .tsx suites'
// jsdom globals (window/document/matchMedia) would overwrite each
// other and pollute the .mjs suites. Run .mjs first, then each
// .tsx file as its own phase, so a suite's globals are installed
// only when its own tests execute. Same files, same assertions.
const phases = [];
const mjsFiles = filesToRun.filter((file) => !file.endsWith('.tsx'));
const tsxRunFiles = filesToRun.filter((file) => file.endsWith('.tsx'));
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
  if (phase.length === 1) currentFile = path.relative(root, phase[0]);
  lastEventAt = Date.now();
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
    lastEventAt = Date.now();
    if (data.file) currentFile = path.relative(root, data.file);
    // isolation:'none' buffers test:start until after completion;
    // enqueue/dequeue arrive live and name the running test.
    if ((event.type === 'test:enqueue' || event.type === 'test:dequeue'
      || event.type === 'test:start') && data.name) currentTest = data.name;
    if (event.type === 'test:pass') {
      if (data.skip) counts.skip += 1;
      else if (data.todo) counts.todo += 1;
      else counts.pass += 1;
    } else if (event.type === 'test:fail') {
      counts.fail += 1;
      if (data.name) failedNames.push(data.name);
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
}

clearInterval(heartbeat);
// Failure list at the very end (3.7.9): callers keep only an
// output tail, so the complete failed-case names must live in
// that tail, not scattered through the full output.
if (failedNames.length) {
  console.error(`[run-tests] 失败用例 ${failedNames.length}：`);
  for (const name of failedNames) console.error(`[run-tests] 失败 ${name}`);
}
if (logFile) console.log(`[run-tests] 完整日志 ${logFile}`);
console.log(
  `[run-tests] 结果 发现=${discovered.length} 执行文件=${selected.length} ` +
    `耗时=${Math.round((Date.now() - startedAt) / 1000)}s ` +
    `pass=${counts.pass} fail=${counts.fail} skip=${counts.skip} todo=${counts.todo}` +
    (fatal ? ' fatal=1' : ''),
);
if (counts.fail > 0 || fatal) await exitFlushed(1);
if (counts.pass + counts.skip + counts.todo === 0) fail('一个用例都没执行，拒绝假成功。');
await exitFlushed(0);
