import { constants, readFileSync } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { AppError } from '../server/errors.mjs';

// Persona + memory files, Muse-style: plain Markdown the user owns.
// Global files live in the data directory; project files live in the
// project directory (root project = workspace root). Injection order on
// every send: system prompt -> persona (SOUL) -> memory -> history,
// global before project within each layer. Global SYSTEM.md/SOUL.md are
// seeded on first creation from the bundled defaults in ./defaults/
// (English system prompt adapted from the owner's assistant prompt,
// identity M-Aigent, product-specific sections removed; clean Chinese
// persona); project
// files and MEMORY.md start as comment-only templates so nothing is
// injected twice. Existing user files are never overwritten; a global
// file still holding the exact pre-default comment template, or the
// previous bundled default verbatim, is upgraded once,
// since it contains no user content.

export const PERSONA_FILE_MAX_BYTES = 128 * 1024;
// Per-kind injection caps: the bundled default system prompt is long,
// so `system` gets room to inject whole; soul/memory stay tighter.
export const INJECT_SECTION_MAX_CHARS = { system: 36_000, soul: 8_000, memory: 12_000 };
export const INJECT_TOTAL_MAX_CHARS = 56_000;

export const PERSONA_FILES = [
  { scope: 'global', kind: 'system', filename: 'SYSTEM.md', label: '全局系统提示词' },
  { scope: 'project', kind: 'system', filename: 'SYSTEM.md', label: '项目系统提示词' },
  { scope: 'global', kind: 'soul', filename: 'SOUL.md', label: '全局人设' },
  { scope: 'project', kind: 'soul', filename: 'SOUL.md', label: '项目人设' },
  { scope: 'global', kind: 'memory', filename: 'MEMORY.md', label: '全局记忆' },
  { scope: 'project', kind: 'memory', filename: 'MEMORY.md', label: '项目记忆' },
];

// Comment-only templates: project files, MEMORY.md, and the pre-default
// global files (kept verbatim so untouched installs can be upgraded).
const TEMPLATES = {
  system: `<!-- 系统提示词：写在这里的内容会在每次发送时作为 system 注入，
     排在人设与记忆之前。留空（只有注释）则不注入。 -->
`,
  soul: `<!-- 人设（SOUL）：写助手的名字、性格、说话风格与边界。
     每次发送时作为 system 注入，排在系统提示词之后、记忆之前。
     默认空白，不预设性格；删掉注释写正文即可生效。 -->
`,
  memory: `<!-- 记忆（MEMORY）：写值得长期记住的事实、偏好与约定。
     每次发送时作为 system 注入，排在人设之后、对话历史之前。
     助手可用 memory_append 工具往这里追加（写入需按授权档位审批）。 -->
`,
};

// Bundled defaults for the global SYSTEM.md / SOUL.md, shipped in
// ./defaults/ and seeded on first creation / restore-default.
function loadDefault(kind) {
  try {
    return readFileSync(
      new URL(`./defaults/${kind === 'system' ? 'SYSTEM' : 'SOUL'}.md`, import.meta.url),
      'utf8',
    );
  } catch {
    return TEMPLATES[kind];
  }
}
export const DEFAULT_PERSONA_CONTENT = { system: loadDefault('system'), soul: loadDefault('soul') };

// SHA-256 of previous bundled defaults, kept so untouched installs
// upgrade to the current default while any user-edited file is
// preserved: the pre-English Chinese system default (0.1.9.1) and
// the 2.7.0 defaults and the 2.7.1/2.7.2 detail-first defaults
// (2.7.3 reverted to short, result-only answering; bubbles stay) and
// the pre-2.9.5 system default (2.9.5 adds background-mode
// delegation: foreground chat, subagents do the work) and the
// 2.9.5 system default (2.9.6: handoffs are hidden notes the main
// agent synthesizes; children inherit the permission tier).
const LEGACY_DEFAULT_SHA256 = {
  system: [
    '3d669f220356351956d8b62a5bae85035b4d49353b5f01ffacc0dc6f22f614fa',
    '666154a5e559ade579fd1fadcfbae0fb15180e401744235363803ded0cbaf20c',
    '757a0653f0955f776a93b37202b39b759ffe8643d8466f512a4242f381222c02',
    'c385bcb61402ad0a85c0230d40c764c6b750d7877027c99310a0bb6482a46b38',
    '1ccddb382df10aeaabcfdd4b07fbd20f0d341b57d71ef794a61a11ab70c2c50a',
  ],
  soul: [
    'dd6524a9140784d069653c185a974d059d2c058d6593e720cc28183a83094977',
    '2a2aa596b23da69b743060f39aa0825049a45b5f276e26741555cf9c72b9637f',
  ],
};

const seedContent = (scope, kind) =>
  scope === 'global' && DEFAULT_PERSONA_CONTENT[kind]
    ? DEFAULT_PERSONA_CONTENT[kind]
    : TEMPLATES[kind];

const failure = (status, code, message) =>
  new AppError(status, code, message, { knownFailure: true });

const stripComments = (text) => text.replace(/<!--[\s\S]*?-->/g, '').trim();

// Keyword tokens for memory recall (3.3.7): latin/digit words plus CJK
// bigrams, so a Chinese query matches without word segmentation.
export function memoryTokens(text) {
  const lower = String(text ?? '').toLowerCase();
  const tokens = new Set(lower.match(/[a-z0-9_][a-z0-9_.-]{1,}/g) ?? []);
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) tokens.add(run);
    for (let i = 0; i + 1 < run.length; i += 1) tokens.add(run.slice(i, i + 2));
  }
  return [...tokens];
}

export class PersonaMemoryStore {
  #dataDirectory;
  #resolveProjectDirectory;

  constructor({ dataDirectory, resolveProjectDirectory }) {
    this.#dataDirectory = dataDirectory;
    this.#resolveProjectDirectory = resolveProjectDirectory;
  }

  async #directoryFor(scope, projectId) {
    if (scope === 'global') return this.#dataDirectory;
    const directory = await this.#resolveProjectDirectory(projectId);
    if (typeof directory !== 'string' || !directory)
      throw failure(404, 'PROJECT_DIRECTORY_NOT_FOUND', '当前项目目录不存在。');
    return directory;
  }

  #spec(scope, kind) {
    const spec = PERSONA_FILES.find((file) => file.scope === scope && file.kind === kind);
    if (!spec) throw failure(400, 'INVALID_PERSONA_FILE', 'scope/kind 不是有效的人设记忆文件。');
    return spec;
  }

  async #pathFor(scope, kind, projectId) {
    const spec = this.#spec(scope, kind);
    const directory = await this.#directoryFor(scope, projectId);
    return { spec, directory, file: path.join(directory, spec.filename) };
  }

  // Seed when absent (global system/soul get the bundled defaults);
  // never overwrite user content. A global system/soul file still
  // holding the exact pre-default comment template, or the previous
  // bundled default verbatim, has no user content, so it is upgraded
  // to the current default once.
  async #ensure(scope, kind, projectId) {
    const { spec, directory, file } = await this.#pathFor(scope, kind, projectId);
    await mkdir(directory, { recursive: true });
    try {
      await writeFile(file, seedContent(scope, kind), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (scope === 'global' && DEFAULT_PERSONA_CONTENT[kind]) {
        const stat = await lstat(file).catch(() => null);
        if (stat?.isFile() && !stat.isSymbolicLink() && stat.size <= PERSONA_FILE_MAX_BYTES) {
          const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
          try {
            const existing = await handle.readFile({ encoding: 'utf8' });
            const legacyHashes = LEGACY_DEFAULT_SHA256[kind] ?? [];
            const isLegacyDefault = legacyHashes.includes(
              createHash('sha256').update(existing, 'utf8').digest('hex'),
            );
            if (existing === TEMPLATES[kind] || isLegacyDefault)
              await writeFile(file, DEFAULT_PERSONA_CONTENT[kind], { mode: 0o600 });
          } finally {
            await handle.close();
          }
        }
      }
    }
    return { spec, file };
  }

  // Restore one file to its bundled default (global system/soul) or
  // comment template (everything else). Explicit user action only.
  async restoreDefault(scope, kind, projectId) {
    return this.write(scope, kind, projectId, seedContent(scope, kind));
  }

  async read(scope, kind, projectId) {
    const { spec, file } = await this.#ensure(scope, kind, projectId);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw failure(400, 'PERSONA_FILE_INVALID', `${spec.filename} 不是普通文件。`);
    if (stat.size > PERSONA_FILE_MAX_BYTES)
      throw failure(413, 'PERSONA_FILE_TOO_LARGE', `${spec.filename} 超过 128KB 上限。`);
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const content = await handle.readFile({ encoding: 'utf8' });
      return {
        scope,
        kind,
        filename: spec.filename,
        label: spec.label,
        path: file,
        content,
        bytes: stat.size,
        updatedAt: stat.mtime.toISOString(),
        injectable: stripComments(content).length > 0,
        hasDefault: Boolean(scope === 'global' && DEFAULT_PERSONA_CONTENT[kind]),
        isDefault: content === seedContent(scope, kind),
      };
    } finally {
      await handle.close();
    }
  }

  async list(projectId) {
    const files = [];
    for (const spec of PERSONA_FILES) files.push(await this.read(spec.scope, spec.kind, projectId));
    return files;
  }

  async write(scope, kind, projectId, content) {
    if (typeof content !== 'string')
      throw failure(400, 'INVALID_PERSONA_CONTENT', 'content 应为字符串。');
    if (Buffer.byteLength(content, 'utf8') > PERSONA_FILE_MAX_BYTES)
      throw failure(413, 'PERSONA_FILE_TOO_LARGE', '人设记忆文件上限 128KB。');
    const { file } = await this.#ensure(scope, kind, projectId);
    // Refuse to write through a symlink swapped in after ensure().
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw failure(400, 'PERSONA_FILE_INVALID', '目标不是普通文件，已拒绝写入。');
    const temporary = `${file}.tmp-${randomUUID()}`;
    await writeFile(temporary, content, { mode: 0o600 });
    await rename(temporary, file);
    return this.read(scope, kind, projectId);
  }

  async appendMemory(scope, projectId, text) {
    if (typeof text !== 'string' || !text.trim())
      throw failure(400, 'INVALID_MEMORY_TEXT', 'text 应为非空字符串。');
    const current = await this.read(scope, 'memory', projectId);
    const line = `- ${text.trim()}`;
    // Exact duplicate: keep one copy, say so instead of piling up.
    if (current.content.split('\n').some((entry) => entry.trim() === line))
      return { ...current, deduped: true };
    const base = stripComments(current.content) ? current.content.replace(/\s+$/, '') : '';
    const next = `${base ? `${base}\n` : ''}${line}\n`;
    return { ...(await this.write(scope, 'memory', projectId, next)), deduped: false };
  }

  async search(query, projectId, { kinds = null, limit = 50 } = {}) {
    const needle = String(query ?? '')
      .trim()
      .toLowerCase();
    if (!needle) return [];
    const tokens = memoryTokens(needle);
    const results = [];
    for (const file of await this.list(projectId)) {
      if (kinds && !kinds.includes(file.kind)) continue;
      let inComment = false;
      file.content.split('\n').forEach((line, index) => {
        const lower = line.toLowerCase();
        // Skip HTML comment blocks (seed templates) entirely.
        if (inComment) {
          if (lower.includes('-->')) inComment = false;
          return;
        }
        if (lower.trim().startsWith('<!--')) {
          if (!lower.includes('-->')) inComment = true;
          return;
        }
        if (!lower.trim()) return;
        let score = lower.includes(needle) ? 10 : 0;
        for (const token of tokens) if (lower.includes(token)) score += 1;
        // Any token hit qualifies; ranking puts multi-hit and
        // exact-phrase lines first. (A single CJK bigram like 团团
        // is often the whole signal.)
        if (score >= 1)
          results.push({
            scope: file.scope,
            kind: file.kind,
            filename: file.filename,
            label: file.label,
            line: index + 1,
            text: line.trim().slice(0, 300),
            score,
          });
      });
    }
    return results.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /**
   * System messages to prepend to history, in contract order:
   * system prompt -> persona -> memory (global before project).
   * Comment-only templates inject nothing. Length-capped per kind
   * (system gets room for the bundled default) and in total so a huge
   * file cannot blow up the request.
   */
  async contextMessages(projectId, queryText = '') {
    const messages = [];
    let total = 0;
    let memoryTruncated = false;
    for (const spec of PERSONA_FILES) {
      let file;
      try {
        file = await this.read(spec.scope, spec.kind, projectId);
      } catch {
        continue; // a missing project directory must not break chat
      }
      let body = stripComments(file.content);
      if (!body) continue;
      const sectionCap = INJECT_SECTION_MAX_CHARS[spec.kind] ?? 8_000;
      if (body.length > sectionCap) {
        if (spec.kind === 'memory') {
          // Memories append at the end: head-only truncation would
          // keep the oldest and drop the newest. Keep both ends.
          memoryTruncated = true;
          const head = Math.floor(sectionCap / 3);
          const tail = sectionCap - head;
          body =
            `${body.slice(0, head)}\n[${spec.label}过长，中间已省略，完整内容在 ${spec.filename}]\n` +
            body.slice(body.length - tail);
        } else {
          body = `${body.slice(0, sectionCap)}\n[${spec.label}过长，注入已截断]`;
        }
      }
      if (total + body.length > INJECT_TOTAL_MAX_CHARS) {
        const room = INJECT_TOTAL_MAX_CHARS - total;
        if (room <= 0) break;
        if (spec.kind === 'memory') {
          // Same head+tail rule under the total cap, and mark
          // truncation so relevant-memory recall kicks in.
          memoryTruncated = true;
          const head = Math.floor(room / 3);
          body =
            `${body.slice(0, head)}\n[人设记忆注入总量已达上限，中间已省略]\n` +
            body.slice(body.length - (room - head));
        } else {
          body = `${body.slice(0, room)}\n[人设记忆注入总量已达上限，后续已截断]`;
        }
      }
      total += body.length;
      messages.push({
        role: 'system',
        content: `[${spec.label} · ${spec.filename}]\n${body}`,
      });
    }
    // Recall (3.3.7): when memory was truncated, pull the lines most
    // relevant to the current user message back in, so important
    // facts survive the cap. Skipped when memory fit whole (already
    // injected above — no duplication).
    if (memoryTruncated && typeof queryText === 'string' && queryText.trim()) {
      try {
        const hits = await this.search(queryText, projectId, { kinds: ['memory'], limit: 8 });
        if (hits.length) {
          const lines = hits
            .map((hit) => hit.text)
            .join('\n')
            .slice(0, 3_000);
          messages.push({
            role: 'system',
            content: `[相关记忆 · 按当前消息召回]\n${lines}`,
          });
        }
      } catch {
        // Recall is best-effort; chat must not break on it.
      }
    }
    return messages;
  }
}

/**
 * Memory tools for the agent loop. Deliberately separate from the
 * workspace file tools: the model can only touch MEMORY.md (global or
 * current project), never SYSTEM/SOUL and never arbitrary data-dir
 * files. Reads are read-risk; writes are write-risk so the permission
 * tiers gate them like file_write.
 */
export function memoryToolDefinitions(store) {
  const scopeProperty = {
    type: 'string',
    enum: ['global', 'project'],
    description: 'global=全局记忆，project=当前项目记忆，默认 project',
  };
  const scopeOf = (args) => (args.scope === 'global' ? 'global' : 'project');
  return [
    {
      id: 'memory.read',
      name: 'memory_read',
      description:
        '读取记忆文件 MEMORY.md（全局或当前项目）。记忆已随每次发送注入，内容可能已在上下文中。',
      sideEffects: 'none',
      risk: 'read',
      inputSchema: {
        type: 'object',
        properties: { scope: scopeProperty },
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const file = await store.read(scopeOf(args), 'memory', context.projectId);
        return { scope: file.scope, filename: file.filename, content: file.content };
      },
    },
    {
      id: 'memory.search',
      name: 'memory_search',
      description:
        '在人设与记忆文件中按关键词搜索（多词/中文均可），按相关度返回命中的行。重要事记在记忆里、用时先搜这里。',
      sideEffects: 'none',
      risk: 'read',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', minLength: 1, maxLength: 200 } },
        required: ['query'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        return { results: await store.search(args.query, context.projectId) };
      },
    },
    {
      id: 'memory.append',
      name: 'memory_append',
      description:
        '往记忆文件 MEMORY.md 追加一条长期记忆（全局或当前项目）。只记值得长期保留的事实、偏好与约定。',
      sideEffects: 'unknown',
      risk: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', minLength: 1, maxLength: 2000 },
          scope: scopeProperty,
        },
        required: ['text'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const file = await store.appendMemory(scopeOf(args), context.projectId, args.text);
        return {
          scope: file.scope,
          filename: file.filename,
          bytes: file.bytes,
          appended: !file.deduped,
          ...(file.deduped ? { deduped: true, note: '已有相同记忆，未重复写入' } : {}),
        };
      },
    },
    {
      id: 'memory.write',
      name: 'memory_write',
      description: '整体重写记忆文件 MEMORY.md（全局或当前项目），会覆盖原有内容，慎用。',
      sideEffects: 'unknown',
      risk: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          content: { type: 'string', maxLength: PERSONA_FILE_MAX_BYTES },
          scope: scopeProperty,
        },
        required: ['content'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const file = await store.write(scopeOf(args), 'memory', context.projectId, args.content);
        return { scope: file.scope, filename: file.filename, bytes: file.bytes, written: true };
      },
    },
  ];
}
