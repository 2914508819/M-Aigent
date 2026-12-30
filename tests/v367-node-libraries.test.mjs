// Source wiring checks only. Runtime permission regressions live in
// android/app/src/androidTest/java/com/maigent/host/NodeLibrariesInstrumentation.kt.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read = name => fs.readFileSync(new URL(`../android/app/src/main/java/com/maigent/host/${name}.kt`, import.meta.url), 'utf8');

test('both JVM entry points use the shared prepare-before-load gate', () => {
  assert.match(read('NodeExecMain'), /NodeLibraries\.load\(File\(nodeDir\)\)/);
  assert.match(read('NodeRuntime'), /NodeLibraries\.load\(dir\)/);
  assert.doesNotMatch(read('NodeExecMain') + read('NodeRuntime'), /System\.load\(/);
});

test('dependency set is sealed and checked before first System.load', () => {
  const source = read('NodeLibraries');
  assert.match(source, /listOf\("libc\+\+_shared\.so", "libnode\.so", "libnodebridge\.so"\)/);
  assert.match(source, /Os\.lstat\(library\.absolutePath\)/);
  assert.match(source, /OsConstants\.S_ISREG\(stat\.st_mode\) && stat\.st_size > 0/);
  assert.match(source, /Os\.chmod\(library\.absolutePath, OWNER_READ\)/);
  assert.match(source, /\(stat\.st_mode and WRITE_BITS\) == 0/);
  assert.match(source, /for \(library in prepare\(directory\)\) loader\(library\.absolutePath\)/);
});

test('installer seals staging before publication and component version stamp', () => {
  const source = read('Components');
  assert.match(source, /if \(spec\.id == "node"\) NodeLibraries\.prepare\(staging\)/);
  assert.ok(source.indexOf('beforePublish(staging)') < source.indexOf('target.deleteRecursively()'));
  assert.ok(source.indexOf('NodeLibraries.prepare(staging)') < source.indexOf('File(target, ".component-version").writeText(VERSION)'));
  assert.match(source, /nodeDir\(it\)\.resolve\("libc\+\+_shared\.so"\)\.isFile/);
});
