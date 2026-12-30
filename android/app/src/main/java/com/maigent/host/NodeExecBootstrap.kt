package com.maigent.host

/** Embedded copy of scripts/node-exec-bootstrap.mjs (3.6.5). Keep in sync. */
object NodeExecBootstrap {
    const val SOURCE = """
// Independent Node exec bootstrap (3.6.3). The host runs this with
// the embedded Node 26 in its own :nodeexec process:
//   node node-exec-bootstrap.mjs <jobDir> <cwd> -- <user argv...>
// libnodebridge.so is a downloaded component, so stdout/stderr
// separation happens here: process.stdout/stderr writes are
// redirected to jobDir/stdout.txt / stderr.txt before user code
// runs. Child processes user code spawns inherit the merged log
// fd (stdout.txt) — noted, not hidden.
//
// Exit semantics (3.6.3): this process must ALWAYS end promptly
// with a result.json on disk. Before, completion only set
// process.exitCode and relied on the event loop draining —
// tests/scripts leaving timers, servers or jsdom handles behind
// hung until the bridge timeout killed the service, and the
// abnormal death made Android refuse the next :nodeexec start
// ("process is bad"). Now finish(code) is the single exit door:
// flush log fds, write result.json atomically, then real exit.
// process.exit() from user code is routed through finish() so
// scripts that exit explicitly (run-tests, android-build) still
// produce a result instead of dying before the host can write
// one. Controlled modes (--test/-e/--check/version) finish as
// soon as their work is done, leftover handles notwithstanding;
// script mode keeps real Node semantics (runs until the loop
// drains, beforeExit, or process.exit).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';

let [jobDir, cwd, , ...rawArgv] = process.argv.slice(2);
// Double-bootstrap unwrap (3.7.2): on Android process.execPath is
// the shim, so spawn(process.execPath, [bootstrap, jobDir, cwd,
// '--', ...]) re-enters NodeExecMain, which wraps us in ANOTHER
// bootstrap layer. Running the inner bootstrap as a script left
// two finish()/beforeExit doors racing: the outer (shim) layer
// exited first, so the caller's jobDir never got stdout.txt /
// result.json (device 3.7.1: v363/v369, 10 failures, empty
// output). Detect the explicit bootstrap invocation and adopt
// its jobDir/cwd/argv directly — one layer, file-redirect
// semantics as the caller asked. result.json is still written to
// BOTH job dirs so the shim's silent-no-run guard sees its proof.
const resultDirs = [jobDir];
if (
  rawArgv.length >= 4 &&
  /(^|[/\\])node-exec-bootstrap\.mjs$/.test(rawArgv[0]) &&
  rawArgv[3] === '--'
) {
  resultDirs.push(rawArgv[1]);
  jobDir = rawArgv[1];
  cwd = rawArgv[2];
  rawArgv = rawArgv.slice(4);
  delete process.env.MAIGENT_NODE_CLI;
}
if (cwd) process.chdir(cwd);
// CLI child mode (3.6.5): spawned via libnodeshim as a plain
// `node ...` child process. stdout/stderr stay the inherited
// pipes (parents read fixture output / MCP stdio from them);
// only result.json still lands in jobDir.
const cliMode = process.env.MAIGENT_NODE_CLI === '1';
// Grandchildren spawning process.execPath must hit the shim again,
// not app_process64.
if (process.env.MAIGENT_NODE_SHIM) process.execPath = process.env.MAIGENT_NODE_SHIM;
// Tolerate node flags tests pass before -e/script, but remember
// --input-type: --input-type=module -e must evaluate as ESM
// (import/top-level await), not through the CJS vm wrapper
// (device 3.7.1 tool-journal: "Cannot use import statement
// outside a module").
let inputType = null;
const argv = [...rawArgv];
while (argv.length && /^--(input-type|experimental-[\w-]+)(=.*)?$/.test(argv[0])) {
  const flag = argv.shift();
  const match = flag.match(/^--input-type=(.+)$/);
  if (match) inputType = match[1];
}

const outFd = cliMode ? null : fs.openSync(path.join(jobDir, 'stdout.txt'), 'w');
const errFd = cliMode ? null : fs.openSync(path.join(jobDir, 'stderr.txt'), 'w');
const writeTo = (fd) => (chunk, encoding, callback) => {
  const buf = Buffer.isBuffer(chunk)
    ? chunk
    : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8');
  fs.writeSync(fd, buf);
  if (typeof encoding === 'function') encoding();
  else if (typeof callback === 'function') callback();
  return true;
};
if (!cliMode) {
  process.stdout.write = writeTo(outFd);
  process.stderr.write = writeTo(errFd);
}

const realExit = process.exit.bind(process);
let finishing = false;
function finish(code) {
  if (finishing) return;
  finishing = true;
  // 3.6.9: normalize to the waitpid-visible byte so result.json
  // never disagrees with the supervisor's reaped status
  // (exit(300) -> 44, exit(-1) -> 255). An invalid code argument
  // (process.exit(1.5) / exit('x')) is a programming error: real
  // Node throws and exits 1, so report 1 — never fall back to a
  // stale process.exitCode that could read as success.
  let exitCode;
  if (code === undefined || code === null) exitCode = process.exitCode ?? 0;
  else if (Number.isInteger(code)) exitCode = code;
  else {
    process.stderr.write('[node-exec] process.exit 参数无效：' + String(code) + '，按退出码 1 处理。\n');
    exitCode = 1;
  }
  if (!Number.isInteger(exitCode)) exitCode = 1;
  exitCode = ((exitCode % 256) + 256) % 256;
  for (const dir of new Set(resultDirs)) {
    try {
      const tmp = path.join(dir, 'result.json.tmp');
      fs.writeFileSync(tmp, JSON.stringify({ exitCode }));
      fs.renameSync(tmp, path.join(dir, 'result.json'));
    } catch {
      try {
        fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ exitCode }));
      } catch {
        /* host writes its own result if nativeStart ever returns */
      }
    }
  }
  if (outFd !== null) try { fs.fsyncSync(outFd); } catch { /* best effort */ }
  if (errFd !== null) try { fs.fsyncSync(errFd); } catch { /* best effort */ }
  realExit(exitCode);
}
// User code calling process.exit must not bypass result.json.
process.exit = (code) => finish(code);
// Natural drain (script mode): same door, honest exitCode.
process.on('beforeExit', () => finish(process.exitCode ?? 0));
// Uncaught errors: log, give the script's own handlers a brief
// chance to finish with their summary, then exit 1 — never hang
// and never die without a result.
let crashTimer = null;
const onCrash = (error) => {
  process.stderr.write(String(error?.stack ?? error) + '\n');
  // 3.6.9: mark failure IMMEDIATELY. Before, the 100ms timer was
  // unref'd, so a script crashing at init (no other handles) drained
  // the loop first and beforeExit finished with exitCode 0 — an
  // abnormal exit misreported as success (device 3.6.8 full-suite
  // driver init exception). exitCode=1 makes the drain path honest,
  // and the ref'd timer still forces finish(1) if handles linger.
  if (!process.exitCode) process.exitCode = 1;
  if (!crashTimer) crashTimer = setTimeout(() => finish(1), 100);
};
process.on('uncaughtException', onCrash);
process.on('unhandledRejection', onCrash);

async function main() {
  if (argv.length === 0 || argv[0] === '-v' || argv[0] === '--version') {
    process.stdout.write(process.version + '\n');
    return;
  }
  if (argv[0] === '--test') {
    // isolation:'none' (3.6.2): the Android app_process host
    // cannot fork per-file test subprocesses; run in-process,
    // serialized, with honest pass/fail/skip counts and exit code.
    const { run } = await import('node:test');
    const files = argv.slice(1).filter((a) => !a.startsWith('-'));
    const stream = run({
      ...(files.length ? { files } : {}),
      isolation: 'none',
      concurrency: 1,
    });
    const counts = { pass: 0, fail: 0, skip: 0, todo: 0 };
    // Idle-tail watchdog (3.6.3): leftover handles from tests keep
    // the run() stream open after all assertions reported; when
    // enqueued == reported, none running, 10s without events,
    // the suite is done — stop and let finish() exit the process.
    const iterator = stream[Symbol.asyncIterator]();
    let enqueued = 0;
    let reported = 0;
    let running = 0;
    for (;;) {
      const raced = await Promise.race([
        iterator.next().then((result) => ({ result })),
        new Promise((resolve) => setTimeout(() => resolve({ idle: true }), 10000)),
      ]);
      if (raced.idle) {
        if (reported > 0 && reported >= enqueued && running <= 0) {
          process.stdout.write('[node-exec --test] 全部用例已报告，残留句柄拖尾，强制收尾。\n');
          iterator.return?.()?.catch?.(() => {});
          break;
        }
        continue;
      }
      if (raced.result.done) break;
      const event = raced.result.value;
      if (event.type === 'test:enqueue') enqueued += 1;
      else if (event.type === 'test:start') running += 1;
      else if (event.type === 'test:pass' || event.type === 'test:fail') {
        reported += 1;
        running -= 1;
      }
      const data = event.data ?? {};
      if (event.type === 'test:pass') {
        if (data.skip) counts.skip += 1;
        else if (data.todo) counts.todo += 1;
        else counts.pass += 1;
        process.stdout.write('✔ ' + data.name + '\n');
      } else if (event.type === 'test:fail') {
        counts.fail += 1;
        process.stdout.write('✖ ' + data.name + '\n');
        const err = data.details?.error;
        if (err) process.stderr.write(String(err.stack ?? err) + '\n');
      } else if (event.type === 'test:diagnostic')
        process.stdout.write(String(data.message) + '\n');
    }
    process.stdout.write(
      '[node-exec --test] pass=' + counts.pass + ' fail=' + counts.fail +
        ' skip=' + counts.skip + ' todo=' + counts.todo + ' isolation=none\n',
    );
    if (counts.fail) process.exitCode = 1;
    return;
  }
  if (argv[0] === '-e' || argv[0] === '--eval') {
    const code = argv[1] ?? '';
    process.argv = [process.argv[0], '[eval]', ...argv.slice(2)];
    if (inputType === 'module') {
      // Real ESM eval (3.7.2): materialize in cwd so relative
      // imports resolve like `node --input-type=module -e` does;
      // fall back to a data: URL when cwd is not writable
      // (absolute/file: imports still work there).
      const { pathToFileURL } = await import('node:url');
      const name = '.maigent-eval-' + process.pid + '-' + Date.now() + '.mjs';
      let file = null;
      try {
        file = path.join(cwd || process.cwd(), name);
        fs.writeFileSync(file, code, { flag: 'wx' });
      } catch {
        file = null;
      }
      try {
        await import(
          file
            ? pathToFileURL(file).href
            : 'data:text/javascript;charset=utf-8,' + encodeURIComponent(code)
        );
      } finally {
        if (file) try { fs.unlinkSync(file); } catch { /* best effort */ }
      }
      return;
    }
    const require = createRequire(path.join(cwd || process.cwd(), '[eval].mjs'));
    // Await the eval body so async work finishes before the
    // controlled-mode finish() below cuts leftover handles.
    await vm.runInThisContext(
      '(async (require, module, exports, __filename, __dirname) => { ' + code + '\n})',
      { filename: '[eval]' },
    )(require, { exports: {} }, {}, '[eval]', cwd || process.cwd());
    return;
  }
  if (argv[0] === '--check' || argv[0] === '-c') {
    const file = path.resolve(argv[1] ?? '');
    new vm.Script(fs.readFileSync(file, 'utf8'), { filename: file });
    return;
  }
  // Script file (.js/.mjs/.cjs/.ts): real main-module semantics.
  // Completion is beforeExit / process.exit, both routed to
  // finish() above; return without finishing here.
  const script = path.resolve(argv[0]);
  process.argv = [process.argv[0], script, ...argv.slice(1)];
  createRequire(import.meta.url)('node:module').runMain();
  return 'script';
}

main()
  .then((mode) => {
    // Controlled modes end now, even if tests/eval left timers,
    // servers or jsdom handles keeping the loop alive.
    if (mode !== 'script') finish(process.exitCode ?? 0);
  })
  .catch((error) => {
    process.stderr.write(String(error?.stack ?? error) + '\n');
    finish(1);
  });
"""
}
