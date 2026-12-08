import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { isMap, isScalar, parseDocument, visit } from 'yaml';
import { AppError } from '../server/errors.mjs';

const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const READ_CHUNK = 64 * 1024;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const DIRECTORY_FLAGS = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | NO_FOLLOW;
const FILE_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | NO_FOLLOW;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function fail(status, code, message, details = {}, cause) {
  return new AppError(status, code, message, details, cause ? { cause } : {});
}

function checkSignal(signal) {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('技能操作已取消。', 'AbortError');
  }
}

function validName(name) {
  return (
    typeof name === 'string' && name.length >= 1 && name.length <= 64 && NAME_PATTERN.test(name)
  );
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function changed() {
  return fail(409, 'SKILL_CHANGED', '技能文件或目录在读取期间发生变更，请重新加载。');
}

function filesystemError(error, signal) {
  checkSignal(signal);
  if (error instanceof AppError) return error;
  if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
    return fail(404, 'SKILL_NOT_FOUND', '技能或资源不存在。', {}, error);
  }
  if (error?.code === 'ELOOP') {
    return fail(422, 'SKILL_SYMLINK', '技能与资源路径中存在符号链接。', {}, error);
  }
  return fail(
    error?.code === 'EACCES' || error?.code === 'EPERM' ? 403 : 500,
    'SKILL_READ_FAILED',
    '读取技能来源失败。',
    {},
    error,
  );
}

function requireType(stat, directory = false) {
  if (stat.isSymbolicLink()) {
    throw fail(422, 'SKILL_SYMLINK', '技能与资源路径中存在符号链接。');
  }
  if (directory ? !stat.isDirectory() : !stat.isFile()) {
    throw fail(
      422,
      'SKILL_INVALID_FILE_TYPE',
      directory ? '技能路径应为目录。' : '技能与资源应为普通文件。',
    );
  }
}

// Linux descriptor-relative paths pin the parent inode during each child open.
// Other platforms additionally verify the canonical path before and after I/O.
function childPath(directory, name) {
  return process.platform === 'linux'
    ? `/proc/self/fd/${directory.handle.fd}/${name}`
    : path.join(directory.path, name);
}

function directoryPath(directory) {
  return process.platform === 'linux' ? `/proc/self/fd/${directory.handle.fd}` : directory.path;
}

async function verifyDirectory(directory, signal) {
  checkSignal(signal);
  const current = await lstat(directory.path, { bigint: true });
  requireType(current, true);
  if (!sameFile(current, directory.stat) || (await realpath(directory.path)) !== directory.path) {
    throw changed();
  }
  checkSignal(signal);
}

async function openDirectory(filePath, signal, parent, name) {
  checkSignal(signal);
  if (parent && process.platform !== 'linux') await verifyDirectory(parent, signal);
  const target = parent ? childPath(parent, name) : filePath;
  const initial = await lstat(target, { bigint: true });
  requireType(initial, true);
  checkSignal(signal);
  const handle = await open(target, DIRECTORY_FLAGS);
  try {
    const stat = await handle.stat({ bigint: true });
    requireType(stat, true);
    if (!sameFile(initial, stat)) throw changed();
    const directory = { handle, path: filePath, stat };
    if (parent && process.platform !== 'linux') {
      await verifyDirectory(parent, signal);
      await verifyDirectory(directory, signal);
    }
    checkSignal(signal);
    return directory;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function openRoot(source, signal) {
  checkSignal(signal);
  const initial = await lstat(source.directory, { bigint: true });
  requireType(initial, true);
  const canonical = await realpath(source.directory);
  const directory = await openDirectory(canonical, signal);
  if (!sameFile(initial, directory.stat)) {
    await directory.handle.close();
    throw changed();
  }
  return directory;
}

async function verifyRoot(root, source, signal) {
  await verifyDirectory(root, signal);
  const current = await lstat(source.directory, { bigint: true });
  requireType(current, true);
  if (!sameFile(current, root.stat) || (await realpath(source.directory)) !== root.path) {
    throw changed();
  }
  checkSignal(signal);
}

async function readText(directory, name, maxBytes, signal) {
  checkSignal(signal);
  if (process.platform !== 'linux') await verifyDirectory(directory, signal);
  const target = childPath(directory, name);
  const initial = await lstat(target, { bigint: true });
  requireType(initial);
  if (initial.size > BigInt(maxBytes)) {
    throw fail(413, 'SKILL_TOO_LARGE', '技能或资源超出读取大小上限。', { maxBytes });
  }
  checkSignal(signal);
  const handle = await open(target, FILE_FLAGS);
  try {
    const before = await handle.stat({ bigint: true });
    requireType(before);
    if (!sameFile(initial, before)) throw changed();
    if (before.size > BigInt(maxBytes)) {
      throw fail(413, 'SKILL_TOO_LARGE', '技能或资源超出读取大小上限。', { maxBytes });
    }
    const chunks = [];
    let size = 0;
    while (size <= maxBytes) {
      checkSignal(signal);
      const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK, maxBytes + 1 - size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, size);
      checkSignal(signal);
      if (bytesRead === 0) break;
      size += bytesRead;
      if (size > maxBytes) {
        throw fail(413, 'SKILL_TOO_LARGE', '技能或资源超出读取大小上限。', { maxBytes });
      }
      chunks.push(buffer.subarray(0, bytesRead));
    }
    const after = await handle.stat({ bigint: true });
    const current = await lstat(target, { bigint: true });
    requireType(current);
    if (
      !sameFile(current, before) ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      BigInt(size) !== after.size
    ) {
      throw changed();
    }
    await verifyDirectory(directory, signal);
    const bytes = Buffer.concat(chunks, size);
    let text;
    try {
      text = utf8.decode(bytes);
    } catch (error) {
      throw fail(422, 'SKILL_INVALID_UTF8', '技能与资源应使用有效的 UTF-8 编码。', {}, error);
    }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) {
      throw fail(422, 'SKILL_INVALID_TEXT', '技能与资源应为文本，内容含有二进制控制字符。');
    }
    checkSignal(signal);
    return { text, fingerprint: `sha256:${createHash('sha256').update(bytes).digest('hex')}` };
  } finally {
    await handle.close();
  }
}

function metadata(content, directoryName) {
  const frontmatter = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content);
  if (!frontmatter) {
    throw fail(
      422,
      'SKILL_INVALID_METADATA',
      'SKILL.md 应以 YAML frontmatter 开始并包含 name 与 description。',
    );
  }
  let document;
  try {
    document = parseDocument(frontmatter[1], {
      version: '1.2',
      schema: 'core',
      strict: true,
      uniqueKeys: true,
      merge: false,
      prettyErrors: false,
      customTags: [],
    });
    if (document.errors.length || document.warnings.length) {
      throw new Error('Invalid YAML document');
    }
    visit(document, {
      Node(_key, node) {
        if (node.tag || node.anchor) throw new Error('YAML tags and anchors are disabled');
      },
      Alias() {
        throw new Error('YAML aliases are disabled');
      },
    });
    if (!isMap(document.contents)) throw new Error('Expected a YAML mapping');
  } catch (error) {
    throw fail(
      422,
      'SKILL_INVALID_YAML',
      '技能 frontmatter 应为无重复键、标签或别名的 YAML 映射。',
      {},
      error,
    );
  }
  const nameNode = document.get('name', true);
  const descriptionNode = document.get('description', true);
  const name = isScalar(nameNode) ? nameNode.value : undefined;
  const description = isScalar(descriptionNode) ? descriptionNode.value : undefined;
  if (!validName(name) || name !== directoryName) {
    throw fail(
      422,
      'SKILL_INVALID_METADATA',
      '技能名称应与父目录一致，使用 1–64 位小写 ASCII 字母、数字与单连字符。',
    );
  }
  if (
    typeof description !== 'string' ||
    !description.trim() ||
    Array.from(description).length > 1024
  ) {
    throw fail(
      422,
      'SKILL_INVALID_METADATA',
      '技能 description 应为非空且长度不超过 1024 的字符串。',
    );
  }
  return { name, description: description.trim() };
}

function resourceParts(value) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > 4096 ||
    /[\\:\u0000-\u001f\u007f]/u.test(value) ||
    path.posix.isAbsolute(value) ||
    path.win32.isAbsolute(value)
  ) {
    throw fail(400, 'SKILL_PATH_INVALID', '资源路径应为技能目录内的相对文本文件路径。');
  }
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw fail(400, 'SKILL_PATH_INVALID', '资源路径应为技能目录内的相对文本文件路径。');
  }
  return parts;
}

function reference(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !validName(value.name) ||
    (value.sourceId !== undefined && (typeof value.sourceId !== 'string' || !value.sourceId))
  ) {
    throw fail(400, 'SKILL_INVALID_REFERENCE', '请使用有效的技能名称与可选的来源 ID。');
  }
  return { name: value.name, sourceId: value.sourceId };
}

function diagnostic(source, error, name) {
  return {
    sourceId: source.id,
    code: error.code,
    message: error.message,
    ...(name === undefined ? {} : { name }),
  };
}

function compare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Explicit, one-level Agent Skills discovery; skill text is read afresh on every call. */
export class SkillRegistry {
  #roots;
  #maxBytes;
  #maxEntries;

  constructor({ roots = [], maxBytes = 262144, maxEntries = 200 } = {}) {
    if (
      !Array.isArray(roots) ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes <= 0 ||
      maxBytes >= Number.MAX_SAFE_INTEGER ||
      !Number.isSafeInteger(maxEntries) ||
      maxEntries <= 0
    ) {
      throw fail(400, 'SKILL_INVALID_CONFIG', '技能来源与大小、条目上限配置无效。');
    }
    const ids = new Set();
    this.#roots = roots.map((root) => {
      if (
        !root ||
        typeof root !== 'object' ||
        typeof root.id !== 'string' ||
        !root.id.trim() ||
        root.id.includes('\0') ||
        ids.has(root.id) ||
        typeof root.directory !== 'string' ||
        !root.directory.trim() ||
        root.directory.includes('\0') ||
        (root.projectId !== undefined && (typeof root.projectId !== 'string' || !root.projectId))
      ) {
        throw fail(400, 'SKILL_INVALID_CONFIG', '技能来源应含唯一 ID、目录与可选的项目 ID。');
      }
      ids.add(root.id);
      return Object.freeze({
        id: root.id,
        directory: path.resolve(root.directory),
        ...(root.projectId === undefined ? {} : { projectId: root.projectId }),
      });
    });
    this.#maxBytes = maxBytes;
    this.#maxEntries = maxEntries;
  }

  #visible(context) {
    return this.#roots.filter(
      (root) => root.projectId === undefined || root.projectId === context.projectId,
    );
  }

  async #inspect(root, name, signal, action) {
    const skill = await openDirectory(path.join(root.path, name), signal, root, name);
    try {
      const file = await readText(skill, 'SKILL.md', this.#maxBytes, signal);
      const info = metadata(file.text, name);
      checkSignal(signal);
      const result = await action(skill, info, file);
      await verifyDirectory(skill, signal);
      return result;
    } finally {
      await skill.handle.close();
    }
  }

  async #withSkill(source, name, signal, action) {
    let root;
    try {
      root = await openRoot(source, signal);
      const result = await this.#inspect(root, name, signal, action);
      await verifyRoot(root, source, signal);
      return result;
    } catch (error) {
      throw filesystemError(error, signal);
    } finally {
      await root?.handle.close();
    }
  }

  async #exists(source, name, signal) {
    let root;
    let skill;
    try {
      root = await openRoot(source, signal);
      skill = await openDirectory(path.join(root.path, name), signal, root, name);
      // lstat only: even a malformed SKILL.md participates in ambiguity resolution.
      await lstat(childPath(skill, 'SKILL.md'), { bigint: true });
      await verifyDirectory(skill, signal);
      await verifyRoot(root, source, signal);
      return true;
    } catch (error) {
      const failure = filesystemError(error, signal);
      if (failure.code === 'SKILL_NOT_FOUND') return false;
      throw failure;
    } finally {
      await skill?.handle.close();
      await root?.handle.close();
    }
  }

  async #select(value, context) {
    checkSignal(context.signal);
    const { name, sourceId } = reference(value);
    const visible = this.#visible(context);
    if (sourceId !== undefined) {
      const source = visible.find((root) => root.id === sourceId);
      if (!source) throw fail(404, 'SKILL_NOT_FOUND', '技能或来源不存在。', { name });
      return { source, name };
    }
    const candidates = [];
    for (const source of visible) {
      if (await this.#exists(source, name, context.signal)) candidates.push(source);
    }
    checkSignal(context.signal);
    if (candidates.length > 1) {
      throw fail(409, 'SKILL_AMBIGUOUS', '存在多个同名技能，请指定 sourceId。', {
        name,
        sourceIds: candidates.map((source) => source.id),
      });
    }
    if (!candidates.length) throw fail(404, 'SKILL_NOT_FOUND', '技能不存在。', { name });
    return { source: candidates[0], name };
  }

  async list(context = {}) {
    checkSignal(context.signal);
    const skills = [];
    const diagnostics = [];
    let entries = 0;
    for (const source of this.#visible(context)) {
      checkSignal(context.signal);
      if (entries >= this.#maxEntries) {
        diagnostics.push(
          diagnostic(source, fail(413, 'SKILL_ENTRY_LIMIT', '技能发现已达到目录条目上限。')),
        );
        continue;
      }
      let root;
      const summaries = [];
      try {
        root = await openRoot(source, context.signal);
        const directory = await opendir(directoryPath(root), { bufferSize: 16 });
        for await (const entry of directory) {
          checkSignal(context.signal);
          if (entries >= this.#maxEntries) {
            diagnostics.push(
              diagnostic(source, fail(413, 'SKILL_ENTRY_LIMIT', '技能发现已达到目录条目上限。')),
            );
            break;
          }
          entries += 1;
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          try {
            const summary = await this.#inspect(
              root,
              entry.name,
              context.signal,
              async (_skill, info) => ({
                ...info,
                sourceId: source.id,
                reference: { sourceId: source.id, name: info.name },
              }),
            );
            summaries.push(summary);
          } catch (error) {
            const failure = filesystemError(error, context.signal);
            // Ordinary directories with no SKILL.md are not skills.
            if (failure.code !== 'SKILL_NOT_FOUND')
              diagnostics.push(diagnostic(source, failure, entry.name));
          }
        }
        await verifyRoot(root, source, context.signal);
        skills.push(...summaries);
      } catch (error) {
        const failure = filesystemError(error, context.signal);
        diagnostics.push(
          diagnostic(
            source,
            failure.code === 'SKILL_NOT_FOUND'
              ? fail(404, 'SKILL_SOURCE_UNAVAILABLE', '配置的技能来源目录不存在。')
              : failure,
          ),
        );
      } finally {
        await root?.handle.close();
      }
    }
    checkSignal(context.signal);
    skills.sort((a, b) => compare(a.name, b.name) || compare(a.sourceId, b.sourceId));
    diagnostics.sort(
      (a, b) =>
        compare(a.sourceId, b.sourceId) ||
        compare(a.name ?? '', b.name ?? '') ||
        compare(a.code, b.code),
    );
    return { skills, diagnostics };
  }

  async load(value, context = {}) {
    const { source, name } = await this.#select(value, context);
    return this.#withSkill(source, name, context.signal, async (skill, info, file) => ({
      ...info,
      sourceId: source.id,
      content: file.text,
      resourceBase: { kind: 'directory', path: skill.path },
      fingerprint: file.fingerprint,
    }));
  }

  async readResource(value, context = {}) {
    checkSignal(context.signal);
    const parts = resourceParts(value?.path);
    const { source, name } = await this.#select(value, context);
    return this.#withSkill(source, name, context.signal, async (skill) => {
      let directory = skill;
      try {
        for (const part of parts.slice(0, -1)) {
          const parent = directory;
          directory = await openDirectory(
            path.join(parent.path, part),
            context.signal,
            parent,
            part,
          );
          if (parent !== skill) await parent.handle.close();
        }
        const file = await readText(directory, parts.at(-1), this.#maxBytes, context.signal);
        return { path: parts.join('/'), text: file.text, fingerprint: file.fingerprint };
      } finally {
        if (directory !== skill) await directory.handle.close();
      }
    });
  }

  async close() {}
}
