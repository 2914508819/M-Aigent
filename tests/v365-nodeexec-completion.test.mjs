// Source-contract regression, not an Android runtime or kernel-exit test.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runChecks } from './fixtures/nodeexec-completion-checks.mjs';

const root = new URL('../', import.meta.url);
const files = Object.fromEntries(['BridgeServer.kt', 'NodeExecService.kt', 'NodeExecCompletion.kt'].map(name => [
  name, fs.readFileSync(new URL(`android/app/src/main/java/com/maigent/host/${name}`, root), 'utf8'),
]));
for (const [name, pass] of runChecks(files)) {
  test(`NodeExec completion source contract: ${name}`, () => assert.equal(pass, true));
}
