package com.maigent.host

/** Embedded copy of scripts/node-exec-bootstrap.mjs (3.6.2). Keep in sync. */
object NodeExecBootstrap {
    const val SOURCE = """
// Independent Node exec bootstrap (3.6.2). The host runs this with
// the embedded Node 26 in its own :nodeexec process:
//   node node-exec-bootstrap.mjs <jobDir> <cwd> -- <user argv...>
// libnodebridge.so is a downloaded component, so stdout/stderr
// separation happens here: process.stdout/stderr writes are
// redirected to jobDir/stdout.txt / stderr.txt before user code
// runs. Child processes user code spawns inherit the merged log
// fd (stdout.txt) — noted, not hidden.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const [jobDir, cwd, , ...argv] = process.argv.slice(2);
if (cwd) process.chdir(cwd);

const outFd = fs.openSync(path.join(jobDir, 'stdout.txt'), 'w');
const errFd = fs.openSync(path.join(jobDir, 'stderr.txt'), 'w');
const writeTo = (fd) => (chunk, encoding, callback) => {
  const buf = Buffer.isBuffer(chunk)
    ? chunk
    : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8');
  fs.writeSync(fd, buf);
  if (typeof encoding === 'function') encoding();
  else if (typeof callback === 'function') callback();
  return true;
};
process.stdout.write = writeTo(outFd);
process.stderr.write = writeTo(errFd);

async function main() {
  if (argv.length === 0 || argv[0] === '-v' || argv[0] === '--version') {
    process.stdout.write(`${'$'}{process.version}\n`);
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
    for await (const event of stream) {
      const data = event.data ?? {};
      if (event.type === 'test:pass') {
        if (data.skip) counts.skip += 1;
        else if (data.todo) counts.todo += 1;
        else counts.pass += 1;
        process.stdout.write(`✔ ${'$'}{data.name}\n`);
      } else if (event.type === 'test:fail') {
        counts.fail += 1;
        process.stdout.write(`✖ ${'$'}{data.name}\n`);
        const err = data.details?.error;
        if (err) process.stderr.write(`${'$'}{err.stack ?? err}\n`);
      } else if (event.type === 'test:diagnostic')
        process.stdout.write(`${'$'}{data.message}\n`);
    }
    process.stdout.write(
      `[node-exec --test] pass=${'$'}{counts.pass} fail=${'$'}{counts.fail} ` +
        `skip=${'$'}{counts.skip} todo=${'$'}{counts.todo} isolation=none\n`,
    );
    if (counts.fail) process.exitCode = 1;
    return;
  }
  if (argv[0] === '-e' || argv[0] === '--eval') {
    const code = argv[1] ?? '';
    process.argv = [process.argv[0], '[eval]', ...argv.slice(2)];
    const require = createRequire(path.join(cwd || process.cwd(), '[eval].mjs'));
    vm.runInThisContext(
      `(async (require, module, exports, __filename, __dirname) => { ${'$'}{code}\n})`,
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
  const script = path.resolve(argv[0]);
  process.argv = [process.argv[0], script, ...argv.slice(1)];
  createRequire(import.meta.url)('node:module').runMain();
}

main().catch((error) => {
  process.stderr.write(`${'$'}{error?.stack ?? error}\n`);
  process.exitCode = 1;
});
"""
}
