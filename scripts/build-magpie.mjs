#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i++) {
  const match = /^(--platform|--arch|--go)(?:=(.+))?$/u.exec(args[i]);
  if (!match || !match[2] && (!args[i + 1] || args[i + 1].startsWith('--'))) {
    throw new Error('Usage: node scripts/build-magpie.mjs [--platform linux|darwin|windows] [--arch arm64|amd64] [--go /path/to/go]');
  }
  const key = match[1].slice(2);
  if (options[key]) throw new Error(`Duplicate option: ${match[1]}`);
  options[key] = match[2] ?? args[++i];
}
const platform = (options.platform ?? process.platform).replace(/^win32$/u, 'windows');
const arch = (options.arch ?? process.arch).replace(/^x64$/u, 'amd64');
const lock = JSON.parse(await readFile(path.join(root, 'scripts', 'magpie-source-lock.json'), 'utf8'));
const spec = lock.source;
if (!spec || !/^[a-f0-9]{40}$/u.test(spec.commit) || !/^[a-f0-9]{64}$/u.test(spec.archiveSha256) ||
    !/^go\d+\.\d+\.\d+$/u.test(spec.goVersion) || !/^[a-zA-Z0-9.+_-]+$/u.test(lock.version) ||
    !Array.isArray(lock.targets) || !lock.targets.some((target) => target.platform === platform && target.arch === arch)) {
  throw new Error('Invalid source lock or unsupported target. Check scripts/magpie-source-lock.json.');
}
function workspacePath(relative) {
  if (typeof relative !== 'string' || path.isAbsolute(relative) || !relative || relative.includes('\0')) throw new Error('Invalid source lock path.');
  const result = path.resolve(root, relative);
  if (!result.startsWith(`${root}${path.sep}`)) throw new Error('Source lock path leaves the workspace.');
  return result;
}
async function sha256(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}
const source = workspacePath(spec.directory);
let archive = workspacePath(spec.archive);
try { await lstat(archive); }
catch (error) {
  if (error.code !== 'ENOENT') throw error;
  // Some download mirrors shorten the filename while preserving the archive
  // bytes; the lock's SHA remains authoritative and the lock is untouched.
  archive = workspacePath(`.cache/downloads/magpie-${spec.commit.slice(0, 12)}.tar.gz`);
}
if (!(await lstat(source)).isDirectory() || (await lstat(source)).isSymbolicLink()) throw new Error('Magpie source must be a real directory.');
if (await sha256(archive) !== spec.archiveSha256) throw new Error('Magpie source archive SHA-256 differs from the source lock.');
const moduleText = await readFile(path.join(source, 'go.mod'), 'utf8');
if (!moduleText.startsWith(`module ${spec.module}\n`) || !moduleText.includes(`\ngo ${spec.goVersion.slice(2)}\n`))
  throw new Error('Vendored module or Go version differs from the source lock.');
const build = lock.build;
if (!build || !Array.isArray(build.tags) || build.tags.some((tag) => !/^[a-zA-Z0-9_]+$/u.test(tag)) ||
    !build.tags.includes('nogui') || build.cgoEnabled !== 0 ||
    !Number.isSafeInteger(build.parallelism) || build.parallelism < 1 || build.parallelism > 32 ||
    !Number.isSafeInteger(build.gomaxprocs) || build.gomaxprocs < 1 || build.gomaxprocs > 32 ||
    typeof build.trimpath !== 'boolean' || typeof build.buildvcs !== 'boolean' || build.packedAssets !== false)
  throw new Error('Unsupported Magpie build settings in source lock.');

function run(command, argv, { capture = false, env = process.env, cwd = root } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, { cwd, env, stdio: capture ? ['ignore', 'pipe', 'inherit'] : ['ignore', 'inherit', 'inherit'], windowsHide: true });
    let output = '';
    if (capture) child.stdout.setEncoding('utf8').on('data', (text) => { output += text; });
    child.once('error', reject);
    child.once('close', (code, signal) => code === 0 ? resolve(output.trim()) : reject(new Error(`${path.basename(command)} exited ${signal ?? code}`)));
  });
}
const toolchainEnv = { ...process.env, GOTOOLCHAIN: 'local' };
const candidates = options.go ? [options.go] : [process.env.MAGPIE_GO, path.join(root, '.cache', 'toolchains', 'go', 'bin', process.platform === 'win32' ? 'go.exe' : 'go'), 'go'].filter(Boolean);
let go;
let goVersion;
for (const candidate of candidates) {
  try {
    const version = await run(candidate, ['version'], { capture: true, env: toolchainEnv });
    if (version.split(' ')[2] !== spec.goVersion) {
      if (options.go) throw new Error(`Expected ${spec.goVersion}, found ${version}`);
      continue;
    }
    go = candidate; goVersion = version.split(' ')[2]; break;
  } catch (error) { if (options.go) throw error; }
}
if (!go) throw new Error(`Install the pinned ${spec.goVersion} toolchain or set MAGPIE_GO to its executable.`);

const outputRoot = path.join(root, 'runtime', 'magpie');
await mkdir(outputRoot, { recursive: true });
const name = `${platform}-${arch}`;
const target = path.join(outputRoot, name);
const buildLockPath = path.join(outputRoot, `.${name}.build.lock`);
let buildLock;
try { buildLock = await open(buildLockPath, 'wx', 0o600); }
catch (error) { if (error.code === 'EEXIST') throw new Error(`A ${name} build is already in progress.`); throw error; }
let stage;
let backup;
try {
  await buildLock.writeFile(`${process.pid}\n`);
  stage = await mkdtemp(path.join(outputRoot, `.${name}.stage-`));
  const filename = platform === 'windows' ? 'magpie.exe' : 'magpie';
  const binary = path.join(stage, filename);
  const flags = ['build', '-mod=readonly', '-p', String(build.parallelism), '-tags', build.tags.join(','),
    `-trimpath=${build.trimpath}`, `-buildvcs=${build.buildvcs}`, '-ldflags', `-s -w -X main.version=${lock.version}`, '-o', binary, '.'];
  const env = { ...toolchainEnv, GOOS: platform, GOARCH: arch, CGO_ENABLED: String(build.cgoEnabled),
    GOMAXPROCS: String(build.gomaxprocs), GOFLAGS: '', GOENV: 'off' };
  console.log(`Building Magpie ${lock.version} for ${name} with ${goVersion}...`);
  await run(go, flags, { cwd: source, env });
  await chmod(binary, 0o755);
  await copyFile(path.join(source, 'LICENSE'), path.join(stage, 'LICENSE'));
  const upstreamNotices = await readFile(path.join(source, 'THIRD_PARTY_NOTICES'), 'utf8');
  await writeFile(path.join(stage, 'THIRD_PARTY_NOTICES'),
    `M-Aigent embedded Magpie\nSource: https://${spec.module}/tree/${spec.commit}\nVersion: ${lock.version}\nLicense: MIT (see LICENSE)\nSource archive SHA-256: ${spec.archiveSha256}\nBuilt with ${goVersion}; Go standard library copyright The Go Authors (BSD-3-Clause).\n\n${upstreamNotices}`);
  const info = await lstat(binary);
  const manifest = {
    schemaVersion: 1,
    name: 'magpie', version: lock.version, platform, arch,
    binary: filename, binarySha256: await sha256(binary), binaryBytes: info.size,
    source: { module: spec.module, commit: spec.commit, archiveSha256: spec.archiveSha256 },
    goVersion,
    build: { ...build },
    files: { license: 'LICENSE', thirdPartyNotices: 'THIRD_PARTY_NOTICES' },
  };
  await writeFile(path.join(stage, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  // Everything is built in a sibling directory. Publishing is a directory
  // rename: readers see one complete generation, never partly copied files.
  // Existing generations are retained until the new rename succeeds, with
  // rollback if publication fails (including Windows nonempty-directory rules).
  try { await access(target); backup = path.join(outputRoot, `.${name}.backup-${randomBytes(8).toString('hex')}`); await rename(target, backup); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { await rename(stage, target); stage = null; }
  catch (error) { if (backup) { await rename(backup, target); backup = null; } throw error; }
  if (backup) { await rm(backup, { recursive: true, force: true }); backup = null; }
  console.log(`Published runtime/magpie/${name}/${filename} (${info.size} bytes, SHA-256 ${manifest.binarySha256})`);
} finally {
  if (stage) await rm(stage, { recursive: true, force: true });
  await buildLock.close();
  await rm(buildLockPath, { force: true });
}
