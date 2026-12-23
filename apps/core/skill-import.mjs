import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { AppError } from '../server/errors.mjs';

// Skill import (3.3.3, 主人定 npm/git 拉取导入): the phone has no
// git/npm binary, so both routes fetch a tarball over https and
// unpack it with the small ustar reader below — no install
// scripts ever run, nothing from the package is executed.
//   git: github.com/<owner>/<repo>[/tree/<ref>[/<subdir>]] via
//        codeload tarball; other https git URLs fall back to a
//        real `git clone --depth 1` when a git binary exists
//        (desktop), else an honest error.
//   npm: registry metadata -> dist.tarball (exact version or
//        latest), same unpack path.
// A package may carry one skill at its root (SKILL.md), several
// under skills/<name>/, or several at <name>/ one level down.
// Each found skill is validated (frontmatter name == directory)
// and installed into <dataDirectory>/imported-skills/<name>,
// which SkillRegistry scans fresh on every list — imported
// skills are loadable immediately, no restart.

const execFileAsync = promisify(execFile);
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_TARBALL_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 2000;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

function fail(status, code, message) {
  return new AppError(status, code, message);
}

// Minimal ustar reader: regular files + directories only.
// Links, devices and path escapes are rejected outright — a
// skill package has no business containing them.
export function extractTarGz(bytes, destination) {
  let tar;
  try {
    tar = gunzipSync(bytes, { maxOutputLength: MAX_TOTAL_BYTES });
  } catch {
    throw fail(422, 'SKILL_IMPORT_BAD_TARBALL', '技能包不是有效的 tar.gz。');
  }
  const entries = [];
  let total = 0;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const text = (start, length) =>
      header.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
    const size = Number.parseInt(text(124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = text(345, 155);
    const name = prefix ? `${prefix}/${text(0, 100)}` : text(0, 100);
    offset += 512;
    if (!Number.isSafeInteger(size) || size < 0)
      throw fail(422, 'SKILL_IMPORT_BAD_TARBALL', '技能包条目大小无效。');
    const data = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (type === 'x' || type === 'g' || type === 'L') continue; // pax/longname metadata
    if (type !== '0' && type !== '5')
      throw fail(422, 'SKILL_IMPORT_BAD_TARBALL', `技能包含不支持的条目类型（${type}）。`);
    const parts = name.split('/').filter((part) => part && part !== '.');
    if (!parts.length || parts.some((part) => part === '..' || part.includes('\\')))
      throw fail(422, 'SKILL_IMPORT_BAD_TARBALL', '技能包含越界路径。');
    if (type === '0') {
      total += size;
      if (entries.length >= MAX_FILES || total > MAX_TOTAL_BYTES)
        throw fail(413, 'SKILL_IMPORT_TOO_LARGE', '技能包超出文件数/大小上限。');
      entries.push({ parts, data: Buffer.from(data) });
    }
  }
  return (async () => {
    for (const entry of entries) {
      const target = path.join(destination, ...entry.parts);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, entry.data);
    }
    return entries.length;
  })();
}

async function fetchBytes(url, fetchImpl) {
  const response = await fetchImpl(url, { redirect: 'follow' });
  if (!response.ok)
    throw fail(502, 'SKILL_IMPORT_FETCH_FAILED', `拉取技能包失败（HTTP ${response.status}）。`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_TARBALL_BYTES)
    throw fail(413, 'SKILL_IMPORT_TOO_LARGE', '技能包超出大小上限。');
  return bytes;
}

// Strip the single top-level wrapper dir GitHub/npm tarballs use.
async function unwrapRoot(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const dirs = entries.filter((entry) => entry.isDirectory());
  if (entries.length === 1 && dirs.length === 1) return path.join(directory, dirs[0].name);
  return directory;
}

async function skillNameAt(directory) {
  let content;
  try {
    content = await readFile(path.join(directory, 'SKILL.md'), 'utf8');
  } catch {
    return null;
  }
  const match = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---/u.exec(content);
  const name = match && /^name:\s*["']?([a-z0-9]+(?:-[a-z0-9]+)*)["']?\s*$/m.exec(match[1])?.[1];
  return name && NAME_PATTERN.test(name) ? name : null;
}

// Find every skill in an unpacked package: root, skills/*, or */.
export async function findSkills(root) {
  const found = [];
  const rootName = await skillNameAt(root);
  if (rootName) return [{ name: rootName, directory: root }];
  const scan = async (directory) => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules')
        continue;
      const child = path.join(directory, entry.name);
      const name = await skillNameAt(child);
      if (name === entry.name) found.push({ name, directory: child });
    }
  };
  await scan(path.join(root, 'skills'));
  if (!found.length) await scan(root);
  return found;
}

async function installSkills(root, importedDirectory) {
  const skills = await findSkills(root);
  if (!skills.length)
    throw fail(
      422,
      'SKILL_IMPORT_NOT_FOUND',
      '包里没找到技能（需要 SKILL.md，frontmatter name 与目录名一致）。',
    );
  await mkdir(importedDirectory, { recursive: true });
  const installed = [];
  for (const skill of skills) {
    const target = path.join(importedDirectory, skill.name);
    const staging = `${target}.importing-${process.pid}`;
    await rm(staging, { recursive: true, force: true });
    await renameOrCopy(skill.directory, staging);
    const replaced = (await stat(target).catch(() => null)) !== null;
    await rm(target, { recursive: true, force: true });
    await rename(staging, target);
    installed.push({ name: skill.name, replaced });
  }
  return installed;
}

async function renameOrCopy(source, target) {
  try {
    await rename(source, target);
  } catch {
    const { cp } = await import('node:fs/promises');
    await cp(source, target, { recursive: true, dereference: false });
  }
}

function githubTarball(source) {
  const match =
    /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.+))?)?\/?$/.exec(
      source,
    );
  if (!match) return null;
  const [, owner, repo, ref, subdir] = match;
  return {
    url: `https://codeload.github.com/${owner}/${repo}/tar.gz/${ref ?? 'HEAD'}`,
    subdir: subdir?.replace(/\/+$/, ''),
  };
}

export function createSkillImporter({ dataDirectory, fetchImpl = fetch, execImpl } = {}) {
  if (!dataDirectory) throw new Error('skill importer needs dataDirectory');
  const importedDirectory = path.join(dataDirectory, 'imported-skills');
  mkdirSync(importedDirectory, { recursive: true });
  const run = execImpl ?? ((file, args, options) => execFileAsync(file, args, options));

  async function importSkill({ source, kind } = {}) {
    if (typeof source !== 'string' || !source.trim() || source.length > 500)
      throw fail(400, 'SKILL_IMPORT_INVALID', '请给出技能来源（git 地址或 npm 包名）。');
    source = source.trim();
    kind = kind ?? (source.startsWith('http') || source.endsWith('.git') ? 'git' : 'npm');
    if (kind !== 'git' && kind !== 'npm')
      throw fail(400, 'SKILL_IMPORT_INVALID', 'kind 仅接受 git 或 npm。');
    await mkdir(importedDirectory, { recursive: true });
    const staging = await mkdtemp(path.join(importedDirectory, '.staging-'));
    try {
      let root;
      if (kind === 'npm') {
        const at = source.lastIndexOf('@');
        const name = at > 0 ? source.slice(0, at) : source;
        const version = at > 0 ? source.slice(at + 1) : 'latest';
        if (!/^(@[\w.-]+\/)?[\w.-]+$/.test(name))
          throw fail(400, 'SKILL_IMPORT_INVALID', 'npm 包名无效。');
        const meta = await fetchImpl(
          `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
        );
        if (!meta.ok)
          throw fail(502, 'SKILL_IMPORT_FETCH_FAILED', `npm 查包失败（HTTP ${meta.status}）。`);
        const tarball = (await meta.json())?.dist?.tarball;
        if (typeof tarball !== 'string')
          throw fail(502, 'SKILL_IMPORT_FETCH_FAILED', 'npm 包没有 tarball 地址。');
        await extractTarGz(await fetchBytes(tarball, fetchImpl), staging);
        root = await unwrapRoot(staging);
      } else {
        const github = githubTarball(source);
        if (github) {
          await extractTarGz(await fetchBytes(github.url, fetchImpl), staging);
          root = await unwrapRoot(staging);
          if (github.subdir) root = path.join(root, ...github.subdir.split('/'));
        } else if (/^https:\/\//.test(source)) {
          // Non-GitHub git host: real clone where a git binary
          // exists (desktop); the phone honestly cannot.
          try {
            await run('git', ['clone', '--depth', '1', source, staging], { timeout: 120_000 });
          } catch (error) {
            throw fail(
              502,
              'SKILL_IMPORT_FETCH_FAILED',
              `git 拉取失败（本机可能没有 git；GitHub 地址走 tarball 不需要 git）：${error?.message ?? error}`,
            );
          }
          await rm(path.join(staging, '.git'), { recursive: true, force: true });
          root = staging;
        } else {
          throw fail(400, 'SKILL_IMPORT_INVALID', 'git 来源应为 https 地址。');
        }
      }
      const installed = await installSkills(root, importedDirectory);
      return { installed, source, kind };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  return { importSkill, importedDirectory };
}
