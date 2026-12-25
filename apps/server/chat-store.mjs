import {
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
} from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  CHAT_LIMITS,
  CHAT_SCHEMA_VERSION,
  ROOT_PROJECT_ID,
  ROOT_CONVERSATION_ID,
  DEFAULT_CONVERSATION_TITLE,
  STORAGE_RECEIPT_TEXT,
  ChatContractError,
  validateChatId,
  validateConversationInput,
  validatePinInput,
  validateRenameInput,
  validateUserMessageInput,
  validateImportInput,
} from '../shared/chat-contract.mjs';
import { AppError } from './errors.mjs';

export const CHAT_DATABASE_FILE = 'chat.sqlite';
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const DIRECTORY = constants.O_DIRECTORY ?? 0;
const TABLE_SCHEMA = [
  `CREATE TABLE chat_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`,
  `CREATE TABLE conversations (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    source_json TEXT,
    creation_hash TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    text TEXT NOT NULL,
    attachments_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('completed', 'failed', 'sending')),
    kind TEXT NOT NULL CHECK (kind IN ('message', 'receipt', 'legacy')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    payload_hash TEXT,
    UNIQUE (conversation_id, ordinal)
  ) STRICT`,
  `CREATE TABLE migrations (
    id TEXT PRIMARY KEY,
    payload_hash TEXT NOT NULL,
    conversation_ids_json TEXT NOT NULL
  ) STRICT`,
];
const normalizeSchema = (value) => value.replace(/\s+/g, ' ').trim();
const identity = (stat) => `${stat.dev}:${stat.ino}`;
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const safeSource = (json) => {
  try {
    const source = JSON.parse(json);
    return source &&
      typeof source.legacyProjectId === 'string' &&
      typeof source.legacyProjectName === 'string'
      ? {
          source: {
            legacyProjectId: source.legacyProjectId,
            legacyProjectName: source.legacyProjectName,
          },
        }
      : {};
  } catch {
    return {};
  }
};
const exists = (filename) => {
  try {
    return lstatSync(filename, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};
const databaseInvalid = (cause) =>
  new AppError(
    500,
    'CHAT_DATABASE_INVALID',
    '会话数据库损坏、结构异常或不可读；原文件已保留，请检查数据后重启服务。' +
      (cause?.message ? `（原因：${String(cause.message).slice(0, 300)}）` : ''),
    {},
    { cause },
  );
const contractFailure = (error) =>
  error instanceof ChatContractError
    ? new AppError(error.status, error.code, error.message, {}, { cause: error })
    : error;

/**
 * Replaceable persistence boundary, not an executor. Uses one serialized connection and
 * short synchronous SQLite transactions. Do not share its dataDirectory between running
 * app processes (the directory catalog has the same single-instance contract).
 * Inode/path checks and Linux dirfd anchoring narrow replacement races; they are not a
 * claim of a race-free filesystem boundary on every platform.
 */
export class ChatStore {
  constructor({ rootDirectory, dataDirectory, adapter }) {
    this.configuredRoot = path.resolve(rootDirectory);
    this.configuredData = path.resolve(dataDirectory);
    this.rootDirectory = this.configuredRoot;
    this.dataDirectory = this.configuredData;
    this.adapter = adapter;
    this.db = null;
    this.dataFd = null;
    this.fileFd = null;
    this.closed = false;
    this.tail = Promise.resolve();
    // Pinned conversation ids live in chat_metadata (no schema bump needed
    // for a display-order flag); loaded during initialize().
    this.pinnedIds = new Set();
  }

  async initialize() {
    if (this.db) return this;
    if (this.closed) throw new AppError(503, 'CHAT_STORE_CLOSED', '会话存储已关闭。');
    try {
      this.rootDirectory = realpathSync(this.configuredRoot);
      const root = lstatSync(this.rootDirectory, { bigint: true });
      if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('invalid chat root');
      this.rootIdentity = identity(root);
      mkdirSync(this.configuredData, { recursive: true, mode: 0o700 });
      const data = lstatSync(this.configuredData, { bigint: true });
      if (!data.isDirectory() || data.isSymbolicLink())
        throw new AppError(503, 'CHAT_DATA_DIRECTORY_INVALID', '会话数据目录应为真实目录。');
      this.dataDirectory = realpathSync(this.configuredData);
      this.dataIdentity = identity(data);
      this.dataFd = openSync(this.dataDirectory, constants.O_RDONLY | DIRECTORY | NOFOLLOW);
      if (identity(fstatSync(this.dataFd, { bigint: true })) !== this.dataIdentity)
        throw new Error('chat data directory changed during open');
      this.databasePath = path.join(this.dataDirectory, CHAT_DATABASE_FILE);
      const filename = this._anchoredPath(CHAT_DATABASE_FILE);
      const before = exists(filename);
      if (before && (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n))
        throw databaseInvalid(
          new Error('database must be a regular file without additional links'),
        );
      this.fileFd = openSync(
        filename,
        constants.O_RDWR | NOFOLLOW | (before ? 0 : constants.O_CREAT | constants.O_EXCL),
        0o600,
      );
      const opened = fstatSync(this.fileFd, { bigint: true });
      if (
        !opened.isFile() ||
        opened.nlink !== 1n ||
        (before && identity(before) !== identity(opened))
      )
        throw databaseInvalid(new Error('database changed during open'));
      this.fileIdentity = identity(opened);
      this._assertPaths();
      this.db = new DatabaseSync(filename, {
        enableForeignKeyConstraints: true,
        enableDoubleQuotedStringLiterals: false,
        allowExtension: false,
        timeout: 5000,
      });
      // Inspect first: no destructive recovery, truncation, automatic rename, or reset.
      this.db.exec('PRAGMA trusted_schema = OFF;');
      const check = this.db.prepare('PRAGMA quick_check(1)').get();
      if (check?.quick_check !== 'ok') throw databaseInvalid(new Error('quick_check failed'));
      const version = this.db.prepare('PRAGMA user_version').get().user_version;
      if (version !== 0 && version !== CHAT_SCHEMA_VERSION)
        throw new AppError(
          500,
          'CHAT_SCHEMA_VERSION_UNSUPPORTED',
          `会话数据库 schema 版本 ${version} 尚未支持；原文件已保留。`,
        );
      if (version === 0 && before)
        throw databaseInvalid(new Error('existing database has no supported schema version'));
      this.db.exec(
        'PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;',
      );
      const binding = JSON.stringify({
        rootDirectory: this.rootDirectory,
        rootIdentity: this.rootIdentity,
      });
      if (version === 0) {
        this.db.exec('PRAGMA journal_mode = DELETE;');
        this._transaction(() => {
          this.db.exec(`${TABLE_SCHEMA.join(';\n')};`);
          this.db
            .prepare('INSERT INTO chat_metadata (key, value) VALUES (?, ?)')
            .run('root_binding', binding);
          this.db.exec(`PRAGMA user_version = ${CHAT_SCHEMA_VERSION};`);
          this._insertConversation({
            id: ROOT_CONVERSATION_ID,
            projectId: ROOT_PROJECT_ID,
            title: DEFAULT_CONVERSATION_TITLE,
          });
        });
        fsyncSync(this.dataFd);
      } else {
        const schema = this.db
          .prepare(
            "SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all();
        // Required tables must match this schema version exactly, but
        // extra tables/indexes (left by another version) must not brick
        // startup: they are ignored, never dropped.
        const expected = new Map(
          TABLE_SCHEMA.map((sql) => [/^CREATE TABLE (\w+)/.exec(sql)[1], normalizeSchema(sql)]),
        );
        const tables = new Map(
          schema.filter((entry) => entry.type === 'table').map((entry) => [entry.name, entry]),
        );
        if (
          [...expected].some(
            ([name, sql]) => !tables.has(name) || normalizeSchema(tables.get(name).sql) !== sql,
          )
        )
          throw databaseInvalid(new Error('schema definition does not match version'));
        const storedBinding = this.db
          .prepare("SELECT value FROM chat_metadata WHERE key = 'root_binding'")
          .get();
        if (storedBinding && storedBinding.value !== binding)
          throw new AppError(
            409,
            'CHAT_ROOT_MISMATCH',
            '已存会话与当前项目根目录不一致，请恢复原根目录或使用独立数据目录。',
          );
        const repairs = [];
        if (!storedBinding) {
          this.db
            .prepare('INSERT INTO chat_metadata (key, value) VALUES (?, ?)')
            .run('root_binding', binding);
          repairs.push('补写缺失的 root_binding');
        }
        const pinnedRow = this.db
          .prepare("SELECT value FROM chat_metadata WHERE key = 'pinned_conversations'")
          .get();
        if (pinnedRow) {
          let pinned = null;
          try {
            pinned = JSON.parse(pinnedRow.value);
          } catch {
            pinned = null;
          }
          if (!Array.isArray(pinned)) {
            repairs.push('置顶元数据损坏，已重置');
            pinned = [];
          }
          this.pinnedIds = new Set(pinned.filter((id) => typeof id === 'string' && id));
          if (JSON.stringify([...this.pinnedIds]) !== pinnedRow.value)
            this._transaction(() => this._persistPinned());
        }
        // Record-level self-heal: rows written by older/other code paths
        // (long assistant replies, mime parameters, stale fingerprints,
        // orphan rows, ...) are normalized in place instead of bricking
        // startup. Structural damage above still fails closed.
        repairs.push(...this._repairStoredRecords());
        if (this.db.prepare('PRAGMA foreign_key_check').all().length)
          throw databaseInvalid(new Error('foreign key check failed after repair'));
        const records = this._snapshot();
        const seed = records.find((entry) => entry.id === ROOT_CONVERSATION_ID);
        if (!seed || seed.projectId !== ROOT_PROJECT_ID)
          throw databaseInvalid(new Error('missing root conversation after repair'));
        for (const conversation of records) this._validateStoredConversation(conversation);
        // Drop pin flags for conversations that no longer exist (e.g. a
        // delete that committed before its metadata cleanup in an older run).
        const existing = new Set(records.map((record) => record.id));
        if ([...this.pinnedIds].some((id) => !existing.has(id))) {
          this.pinnedIds = new Set([...this.pinnedIds].filter((id) => existing.has(id)));
          this._transaction(() => this._persistPinned());
          repairs.push('清理已删除会话的置顶标记');
        }
        if (repairs.length)
          console.warn(
            `[chat-store] 会话数据库自愈修复 ${repairs.length} 项：${repairs.join('；')}`,
          );
      }
      this._assertPaths();
      return this;
    } catch (error) {
      this.closed = true;
      this._closeHandles();
      if (error instanceof AppError) throw error;
      throw databaseInvalid(error);
    }
  }

  _anchoredPath(name) {
    return path.join(
      process.platform === 'linux' ? `/proc/self/fd/${this.dataFd}` : this.dataDirectory,
      name,
    );
  }

  _assertPaths() {
    try {
      const root = lstatSync(this.rootDirectory, { bigint: true });
      if (
        !root.isDirectory() ||
        root.isSymbolicLink() ||
        identity(root) !== this.rootIdentity ||
        realpathSync(this.configuredRoot) !== this.rootDirectory
      )
        throw new Error('root identity changed');
    } catch (error) {
      throw new AppError(
        409,
        'ROOT_CHANGED',
        '项目根目录已变更，请检查后重启服务。',
        {},
        { cause: error },
      );
    }
    try {
      const data = lstatSync(this.dataDirectory, { bigint: true });
      if (
        !data.isDirectory() ||
        data.isSymbolicLink() ||
        identity(data) !== this.dataIdentity ||
        realpathSync(this.configuredData) !== this.dataDirectory ||
        identity(fstatSync(this.dataFd, { bigint: true })) !== this.dataIdentity
      )
        throw new Error('data directory identity changed');
      const file = lstatSync(this._anchoredPath(CHAT_DATABASE_FILE), { bigint: true });
      if (
        !file.isFile() ||
        file.isSymbolicLink() ||
        file.nlink !== 1n ||
        identity(file) !== this.fileIdentity ||
        realpathSync(this.databasePath) !== this.databasePath ||
        identity(fstatSync(this.fileFd, { bigint: true })) !== this.fileIdentity
      )
        throw new Error('database file identity changed');
      // SQLite may read crash-recovery sidecars; inspect them before opening/using it.
      for (const suffix of ['-journal', '-wal', '-shm']) {
        const sidecar = exists(this._anchoredPath(`${CHAT_DATABASE_FILE}${suffix}`));
        if (sidecar && (!sidecar.isFile() || sidecar.isSymbolicLink() || sidecar.nlink !== 1n))
          throw new Error('database sidecar is not a regular private file');
      }
    } catch (error) {
      throw new AppError(
        500,
        'CHAT_STORAGE_CHANGED',
        '会话数据库或数据目录已被替换或失去访问权限；本次结果未确认，请保留消息 ID 核对。',
        {},
        { cause: error },
      );
    }
  }

  _transaction(action) {
    const pinnedBefore = new Set(this.pinnedIds);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this._assertPaths();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.pinnedIds = pinnedBefore;
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* preserve the original failure */
      }
      throw error;
    }
  }

  _serialize(action) {
    if (this.closed)
      return Promise.reject(new AppError(503, 'CHAT_STORE_CLOSED', '会话存储正在关闭。'));
    const result = this.tail.then(async () => {
      try {
        this._assertPaths();
        return await action();
      } catch (error) {
        error = contractFailure(error);
        if (error instanceof AppError) throw error;
        if (/malformed|not a database|corrupt/i.test(error.message ?? '')) {
          this.closed = true;
          this._closeHandles();
          throw databaseInvalid(error);
        }
        throw new AppError(
          500,
          'CHAT_STORAGE_FAILED',
          '会话存储处理失败；请保留消息或迁移 ID 核对结果并检查磁盘状态。',
          {},
          { cause: error },
        );
      }
    });
    this.tail = result.catch(() => {});
    return result;
  }

  async _requireProjects(ids) {
    const workspace = await this.adapter.getWorkspace();
    const known = new Set([ROOT_PROJECT_ID, ...workspace.projects.map((entry) => entry.id)]);
    for (const id of ids)
      if (!known.has(id))
        throw new AppError(
          404,
          'PROJECT_NOT_FOUND',
          '未找到已登记项目；会话仅接受根工作区或已登记项目。',
        );
    this._assertPaths();
  }

  _insertConversation(input, timestamp = new Date().toISOString()) {
    const creation = { id: input.id, projectId: input.projectId, title: input.title };
    this.db
      .prepare(
        'INSERT INTO conversations (id, project_id, title, created_at, updated_at, source_json, creation_hash) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        input.id,
        input.projectId,
        input.title,
        timestamp,
        timestamp,
        input.source ? JSON.stringify(input.source) : null,
        hash(creation),
      );
  }

  _insertMessage(conversationId, input, ordinal, kind, timestamp, status = 'completed') {
    this.db
      .prepare(
        'INSERT INTO messages (id, conversation_id, ordinal, role, text, attachments_json, status, kind, created_at, updated_at, payload_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        input.id,
        conversationId,
        ordinal,
        input.role,
        input.text,
        JSON.stringify(input.attachments ?? []),
        status,
        kind,
        timestamp,
        timestamp,
        input.role === 'user'
          ? hash({ id: input.id, text: input.text, attachments: input.attachments ?? [] })
          : null,
      );
  }

  _cleanToolSteps(steps) {
    if (!Array.isArray(steps)) return undefined;
    const clean = steps
      .filter(
        (step) =>
          step &&
          typeof step.name === 'string' &&
          ['succeeded', 'failed', 'denied', 'timeout'].includes(step.status) &&
          Number.isFinite(step.durationMs) &&
          typeof step.summary === 'string',
      )
      .slice(0, 32)
      .map((step) => ({
        name: step.name.slice(0, 128),
        status: step.status,
        durationMs: Math.round(step.durationMs),
        summary: step.summary.slice(0, 300),
      }));
    return clean.length ? clean : undefined;
  }

  _toolSteps(messageId) {
    const row = this.db
      .prepare('SELECT value FROM chat_metadata WHERE key = ?')
      .get(`tool_steps:${messageId}`);
    if (!row) return undefined;
    try {
      return this._cleanToolSteps(JSON.parse(row.value));
    } catch {
      return undefined;
    }
  }

  _persistToolSteps(messageId, toolSteps) {
    const clean = this._cleanToolSteps(toolSteps);
    if (clean) {
      this.db
        .prepare(
          'INSERT INTO chat_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run(`tool_steps:${messageId}`, JSON.stringify(clean));
    } else {
      this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`tool_steps:${messageId}`);
    }
    return clean;
  }

  // Ordered reply segments (text / tool / approval as they happened),
  // stored like tool steps so history renders interleaved.
  _cleanSegments(segments) {
    if (!Array.isArray(segments)) return undefined;
    const clean = [];
    for (const segment of segments.slice(0, 256)) {
      if (!segment || typeof segment !== 'object') continue;
      if (segment.type === 'text' && typeof segment.text === 'string' && segment.text)
        clean.push({ type: 'text', text: segment.text.slice(0, 100_000) });
      else if (
        segment.type === 'tool' &&
        typeof segment.name === 'string' &&
        ['running', 'awaiting_approval', 'succeeded', 'failed', 'denied', 'timeout'].includes(
          segment.status,
        )
      )
        clean.push({
          type: 'tool',
          name: segment.name.slice(0, 128),
          status: segment.status,
          ...(Number.isFinite(segment.durationMs)
            ? { durationMs: Math.round(segment.durationMs) }
            : {}),
          ...(typeof segment.summary === 'string'
            ? { summary: segment.summary.slice(0, 300) }
            : {}),
          ...(['read', 'write', 'execute'].includes(segment.risk) ? { risk: segment.risk } : {}),
          ...(typeof segment.argumentsSummary === 'string'
            ? { argumentsSummary: segment.argumentsSummary.slice(0, 300) }
            : {}),
        });
      else if (
        segment.type === 'append' &&
        typeof segment.messageId === 'string' &&
        typeof segment.text === 'string'
      )
        // Breakpoint user bubble: a mid-generation append rendered
        // inside the reply at the point it arrived, not as a
        // standalone message before the reply.
        clean.push({
          type: 'append',
          messageId: segment.messageId.slice(0, 256),
          text: segment.text.slice(0, 100_000),
          ...(Array.isArray(segment.attachments) && segment.attachments.length
            ? {
                attachments: segment.attachments
                  .filter(
                    (entry) =>
                      entry &&
                      typeof entry === 'object' &&
                      typeof entry.id === 'string' &&
                      typeof entry.name === 'string',
                  )
                  .slice(0, 12)
                  .map((entry) => ({
                    id: entry.id.slice(0, 256),
                    name: entry.name.slice(0, 512),
                    mime: typeof entry.mime === 'string' ? entry.mime.slice(0, 128) : '',
                    size: Number.isFinite(entry.size) ? Math.max(0, Math.round(entry.size)) : 0,
                    kind: ['image', 'video', 'audio', 'file'].includes(entry.kind)
                      ? entry.kind
                      : 'file',
                  })),
              }
            : {}),
        });
      else if (
        segment.type === 'webpage' &&
        typeof segment.url === 'string' &&
        /^https?:\/\//i.test(segment.url)
      )
        // Webpage card pushed by browser_push into the conversation.
        clean.push({
          type: 'webpage',
          url: segment.url.slice(0, 2000),
          ...(typeof segment.title === 'string' && segment.title
            ? { title: segment.title.slice(0, 300) }
            : {}),
          ...(typeof segment.message === 'string' && segment.message
            ? { message: segment.message.slice(0, 300) }
            : {}),
          ...(typeof segment.thumbnail === 'string' &&
          segment.thumbnail.length <= 262_144 &&
          /^[A-Za-z0-9+/]+={0,2}$/.test(segment.thumbnail)
            ? { thumbnail: segment.thumbnail }
            : {}),
        });
      else if (segment.type === 'approval' && typeof segment.name === 'string')
        clean.push({
          type: 'approval',
          name: segment.name.slice(0, 128),
          ...(['read', 'write', 'execute'].includes(segment.risk) ? { risk: segment.risk } : {}),
          ...(typeof segment.summary === 'string'
            ? { summary: segment.summary.slice(0, 300) }
            : {}),
          ...(typeof segment.approvalPrompt === 'string'
            ? { approvalPrompt: segment.approvalPrompt.slice(0, 300) }
            : {}),
          ...(['approve', 'deny', 'timeout'].includes(segment.decision)
            ? { decision: segment.decision }
            : {}),
          ...(typeof segment.subagent === 'string'
            ? { subagent: segment.subagent.slice(0, 80) }
            : {}),
        });
    }
    // Only worth storing when order actually interleaves something;
    // a lone text segment duplicates the message text.
    return clean.some((segment) => segment.type !== 'text') ? clean : undefined;
  }

  _segments(messageId) {
    const row = this.db
      .prepare('SELECT value FROM chat_metadata WHERE key = ?')
      .get(`segments:${messageId}`);
    if (!row) return undefined;
    try {
      return this._cleanSegments(JSON.parse(row.value));
    } catch {
      return undefined;
    }
  }

  _persistSegments(messageId, segments) {
    const clean = this._cleanSegments(segments);
    if (clean) {
      this.db
        .prepare(
          'INSERT INTO chat_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run(`segments:${messageId}`, JSON.stringify(clean));
    } else {
      this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`segments:${messageId}`);
    }
    return clean;
  }

  // Mid-generation append flag: the standalone row is the durable
  // record, but the UI hides it while generating / when the reply's
  // segments carry it as a breakpoint bubble.
  _isAppend(messageId) {
    return Boolean(
      this.db.prepare('SELECT value FROM chat_metadata WHERE key = ?').get(`append:${messageId}`),
    );
  }

  _persistAppendFlag(messageId, flag) {
    if (flag)
      this.db
        .prepare(
          'INSERT INTO chat_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run(`append:${messageId}`, '1');
    else this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`append:${messageId}`);
  }

  // Hidden system-to-model note (2.7.18): browser takeover/handover
  // and assist-countdown events are stored as user rows so model
  // history carries them, but the chat UI must never render them —
  // the user asked for these to be sent to the AI quietly, not
  // posted into the conversation.
  _isHidden(messageId) {
    return Boolean(
      this.db.prepare('SELECT value FROM chat_metadata WHERE key = ?').get(`hidden:${messageId}`),
    );
  }

  _persistHiddenFlag(messageId, flag) {
    if (flag)
      this.db
        .prepare(
          'INSERT INTO chat_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run(`hidden:${messageId}`, '1');
    else this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`hidden:${messageId}`);
  }

  _messageNote(messageId) {
    const row = this.db
      .prepare('SELECT value FROM chat_metadata WHERE key = ?')
      .get(`message_note:${messageId}`);
    return row && typeof row.value === 'string' && row.value ? row.value.slice(0, 300) : undefined;
  }

  _persistMessageNote(messageId, note) {
    if (typeof note === 'string' && note) {
      this.db
        .prepare(
          'INSERT INTO chat_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run(`message_note:${messageId}`, note.slice(0, 300));
    } else {
      this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`message_note:${messageId}`);
    }
  }

  // Per-reply output stats (model / duration / token usage as reported
  // by the upstream), shown under the assistant message. Stored like
  // the note so old databases keep working; absent on older replies.
  _cleanMessageStats(stats) {
    if (!stats || typeof stats !== 'object') return undefined;
    const num = (value) => (Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined);
    const usage = stats.usage && typeof stats.usage === 'object' ? stats.usage : stats;
    const clean = {
      ...(typeof stats.model === 'string' && stats.model
        ? { model: stats.model.slice(0, 200) }
        : {}),
      ...(num(stats.durationMs) !== undefined ? { durationMs: num(stats.durationMs) } : {}),
      ...(num(usage.promptTokens) !== undefined ? { promptTokens: num(usage.promptTokens) } : {}),
      ...(num(usage.completionTokens) !== undefined
        ? { completionTokens: num(usage.completionTokens) }
        : {}),
      ...(num(usage.totalTokens) !== undefined ? { totalTokens: num(usage.totalTokens) } : {}),
      ...(num(usage.cachedTokens) !== undefined ? { cachedTokens: num(usage.cachedTokens) } : {}),
    };
    return Object.keys(clean).length ? clean : undefined;
  }

  _messageStats(messageId) {
    const row = this.db
      .prepare('SELECT value FROM chat_metadata WHERE key = ?')
      .get(`message_stats:${messageId}`);
    if (!row) return undefined;
    try {
      return this._cleanMessageStats(JSON.parse(row.value));
    } catch {
      return undefined;
    }
  }

  _persistMessageStats(messageId, stats) {
    const clean = this._cleanMessageStats(stats);
    if (clean) {
      this.db
        .prepare(
          'INSERT INTO chat_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run(`message_stats:${messageId}`, JSON.stringify(clean));
    } else {
      this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`message_stats:${messageId}`);
    }
    return clean;
  }

  // Reply version groups (regenerate/retry without a new user turn, and
  // the anchor a future conversation-rollback can build on). One group
  // per user message, stored in chat_metadata like tool steps so old
  // databases keep working without a schema bump:
  //   reply_versions:<userMessageId> =
  //     { assistantMessageId, currentIndex,
  //       versions: [{ id, text, status, userText?, userAttachments?,
  //                    toolSteps?, note?, createdAt }] }
  // Each version pairs the user text that produced it with its reply
  // (an edit creates a new pair), so the <1/2> switcher under the user
  // message and the one under the reply are the same group: switching
  // either mirrors BOTH rows. Ordering, search and model history only
  // ever see the selected pair.
  _replyGroup(anchorUserMessageId) {
    const row = this.db
      .prepare('SELECT value FROM chat_metadata WHERE key = ?')
      .get(`reply_versions:${anchorUserMessageId}`);
    if (!row) return null;
    try {
      const group = JSON.parse(row.value);
      if (
        !group ||
        typeof group.assistantMessageId !== 'string' ||
        !Array.isArray(group.versions) ||
        !group.versions.length ||
        group.versions.some(
          (version) =>
            !version ||
            typeof version.id !== 'string' ||
            typeof version.text !== 'string' ||
            !['completed', 'failed'].includes(version.status),
        )
      )
        return null;
      const currentIndex = Number.isInteger(group.currentIndex)
        ? Math.min(Math.max(group.currentIndex, 0), group.versions.length - 1)
        : group.versions.length - 1;
      return {
        assistantMessageId: group.assistantMessageId,
        currentIndex,
        versions: group.versions.map((version) => ({
          id: version.id,
          text: version.text,
          status: version.status,
          ...(this._cleanToolSteps(version.toolSteps)
            ? { toolSteps: this._cleanToolSteps(version.toolSteps) }
            : {}),
          ...(this._cleanSegments(version.segments)
            ? { segments: this._cleanSegments(version.segments) }
            : {}),
          ...(typeof version.note === 'string' && version.note
            ? { note: version.note.slice(0, 300) }
            : {}),
          ...(this._cleanMessageStats(version.stats)
            ? { stats: this._cleanMessageStats(version.stats) }
            : {}),
          ...(typeof version.userText === 'string'
            ? {
                userText: version.userText,
                userAttachments: Array.isArray(version.userAttachments)
                  ? version.userAttachments
                  : [],
              }
            : {}),
          createdAt:
            typeof version.createdAt === 'string' ? version.createdAt : new Date(0).toISOString(),
        })),
      };
    } catch {
      return null;
    }
  }

  _persistReplyGroup(anchorUserMessageId, group) {
    // Keep the newest 20 versions; dropping the oldest shifts the
    // current pointer with it.
    while (group.versions.length > 20) {
      group.versions.shift();
      group.currentIndex = Math.max(0, group.currentIndex - 1);
    }
    this.db
      .prepare(
        'INSERT INTO chat_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(`reply_versions:${anchorUserMessageId}`, JSON.stringify(group));
  }

  _mirrorReplyVersion(group, timestamp, anchorUserMessageId) {
    const current = group.versions[group.currentIndex];
    this.db
      .prepare('UPDATE messages SET text = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(current.text, current.status, timestamp, group.assistantMessageId);
    // Paired user text: switching versions rewrites the anchor user
    // row too, so both <1/2> switchers move together.
    if (anchorUserMessageId && typeof current.userText === 'string') {
      const userAttachments = Array.isArray(current.userAttachments) ? current.userAttachments : [];
      this.db
        .prepare(
          'UPDATE messages SET text = ?, attachments_json = ?, payload_hash = ?, updated_at = ? WHERE id = ?',
        )
        .run(
          current.userText,
          JSON.stringify(userAttachments),
          hash({ id: anchorUserMessageId, text: current.userText, attachments: userAttachments }),
          timestamp,
          anchorUserMessageId,
        );
    }
    this._persistToolSteps(group.assistantMessageId, current.toolSteps);
    this._persistSegments(group.assistantMessageId, current.segments);
    this._persistMessageNote(group.assistantMessageId, current.note);
    this._persistMessageStats(group.assistantMessageId, current.stats);
  }

  _conversation(id) {
    const row = this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
    if (!row) throw new AppError(404, 'CONVERSATION_NOT_FOUND', '未找到该会话。');
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY ordinal')
      .all(id);
    // Version position per assistant row, from the group anchored at
    // its user message.
    const versionByAssistant = new Map();
    for (const row of rows) {
      if (row.role !== 'user') continue;
      const group = this._replyGroup(row.id);
      if (group) {
        const position = {
          versionIndex: group.currentIndex,
          versionCount: group.versions.length,
        };
        versionByAssistant.set(group.assistantMessageId, position);
        // Same group, second entry point under the user message.
        versionByAssistant.set(row.id, position);
        // 3.4.9: the selected version's own timestamp. The row's
        // created_at stays at the FIRST version, so a retry at
        // 15:50 still displayed 15:45 next to its new 耗时 —
        // time and duration looked like they belonged to
        // different runs (they did).
        const current = group.versions[group.currentIndex];
        if (current?.createdAt && !current.createdAt.startsWith('1970-'))
          versionByAssistant.set(`${group.assistantMessageId}:createdAt`, current.createdAt);
      }
    }
    const messages = rows.map((entry) => {
      let attachments = [];
      try {
        const parsed = JSON.parse(entry.attachments_json);
        if (Array.isArray(parsed)) attachments = parsed;
      } catch {
        attachments = [];
      }
      const toolSteps = entry.role === 'assistant' ? this._toolSteps(entry.id) : undefined;
      const segments = entry.role === 'assistant' ? this._segments(entry.id) : undefined;
      const note = entry.role === 'assistant' ? this._messageNote(entry.id) : undefined;
      const stats = entry.role === 'assistant' ? this._messageStats(entry.id) : undefined;
      const version = versionByAssistant.get(entry.id);
      const append = entry.role === 'user' ? this._isAppend(entry.id) : false;
      const hidden = entry.role === 'user' ? this._isHidden(entry.id) : false;
      return {
        id: entry.id,
        role: entry.role,
        text: entry.text,
        ...(attachments.length ? { attachments } : {}),
        ...(toolSteps ? { toolSteps } : {}),
        ...(segments ? { segments } : {}),
        ...(note ? { note } : {}),
        ...(stats ? { stats } : {}),
        ...(version && version.versionCount > 1 ? version : {}),
        ...(append ? { append: true } : {}),
        ...(hidden ? { hidden: true } : {}),
        status: entry.status,
        kind: entry.kind,
        createdAt:
          (entry.role === 'assistant' &&
            versionByAssistant.get(`${entry.id}:createdAt`)) ||
          entry.created_at,
        updatedAt: entry.updated_at,
      };
    });
    return {
      id: row.id,
      projectId: row.project_id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      messages,
      ...(row.source_json === null ? {} : safeSource(row.source_json)),
      ...(this.pinnedIds.has(row.id) ? { pinned: true } : {}),
    };
  }

  _snapshot() {
    return this.db
      .prepare('SELECT id FROM conversations ORDER BY rowid')
      .all()
      .map((row) => this._conversation(row.id));
  }

  // Normalize one stored attachment entry, or return null to drop it.
  // Stored rows may carry mime parameters ("text/plain; charset=utf-8"),
  // unsanitized names, or stale kinds from older write paths; serving
  // them must not depend on import-request validation.
  _cleanStoredAttachment(entry) {
    const cleanName = (name) =>
      typeof name === 'string'
        ? name
            .replace(/[/\\\u0000-\u001f\u007f]/g, '')
            .trim()
            .slice(0, 255)
        : '';
    if (typeof entry === 'string') return cleanName(entry) || null;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    if (typeof entry.id !== 'string' || !entry.id) return null;
    const name = cleanName(entry.name) || '附件';
    const mime =
      typeof entry.mime === 'string' ? entry.mime.split(';')[0].trim().toLowerCase() : '';
    return {
      id: entry.id,
      name,
      mime: /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime)
        ? mime
        : 'application/octet-stream',
      size:
        Number.isSafeInteger(entry.size) && entry.size >= 0
          ? Math.min(entry.size, 64 * 1024 * 1024)
          : 0,
      kind: ['image', 'video', 'audio', 'file'].includes(entry.kind) ? entry.kind : 'file',
    };
  }

  // Record-level self-heal run once at startup (see initialize). Every
  // fix is logged by the caller; message text is never truncated or
  // dropped except orphan rows whose conversation is already gone.
  _repairStoredRecords() {
    const repairs = [];
    const note = (label, count) => {
      if (count) repairs.push(`${label} ×${count}`);
    };
    const validTime = (value) =>
      typeof value === 'string' &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString() === value;
    const fixTime = (value, fallback) => {
      if (validTime(value)) return value;
      const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
      return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
    };
    this._transaction(() => {
      const now = new Date().toISOString();
      let count = 0;
      for (const row of this.db.prepare('SELECT * FROM conversations').all()) {
        const title =
          typeof row.title === 'string' && row.title.trim()
            ? row.title
            : DEFAULT_CONVERSATION_TITLE;
        const createdAt = fixTime(row.created_at, now);
        const updatedAt = fixTime(row.updated_at, createdAt);
        let sourceJson = row.source_json;
        if (sourceJson !== null && !safeSource(sourceJson).source) sourceJson = null;
        const creationHash = /^[a-f0-9]{64}$/.test(row.creation_hash)
          ? row.creation_hash
          : hash({ id: row.id, projectId: row.project_id, title });
        if (
          title !== row.title ||
          createdAt !== row.created_at ||
          updatedAt !== row.updated_at ||
          sourceJson !== row.source_json ||
          creationHash !== row.creation_hash
        ) {
          this.db
            .prepare(
              'UPDATE conversations SET title = ?, created_at = ?, updated_at = ?, source_json = ?, creation_hash = ? WHERE id = ?',
            )
            .run(title, createdAt, updatedAt, sourceJson, creationHash, row.id);
          count++;
        }
      }
      note('会话记录规范化', count);

      // Root seed: recreate if deleted, re-home if misfiled.
      const seed = this.db
        .prepare('SELECT * FROM conversations WHERE id = ?')
        .get(ROOT_CONVERSATION_ID);
      if (!seed) {
        this._insertConversation({
          id: ROOT_CONVERSATION_ID,
          projectId: ROOT_PROJECT_ID,
          title: DEFAULT_CONVERSATION_TITLE,
        });
        repairs.push('重建缺失的根会话');
      } else if (seed.project_id !== ROOT_PROJECT_ID) {
        this.db
          .prepare('UPDATE conversations SET project_id = ? WHERE id = ?')
          .run(ROOT_PROJECT_ID, ROOT_CONVERSATION_ID);
        repairs.push('根会话项目归位');
      }

      // Orphan messages (conversation already gone) cannot be served;
      // drop them with their metadata instead of failing FK check.
      const orphans = this.db
        .prepare(
          'SELECT id FROM messages WHERE conversation_id NOT IN (SELECT id FROM conversations)',
        )
        .all()
        .map((row) => row.id);
      if (orphans.length) this._deleteMessageRows(orphans);
      note('清理孤儿消息', orphans.length);

      count = 0;
      for (const row of this.db.prepare('SELECT * FROM messages').all()) {
        let attachments = null;
        try {
          const parsed = JSON.parse(row.attachments_json);
          if (Array.isArray(parsed))
            attachments = parsed.map((entry) => this._cleanStoredAttachment(entry)).filter(Boolean);
        } catch {
          attachments = null;
        }
        if (attachments === null) attachments = [];
        const attachmentsJson = JSON.stringify(attachments);
        const createdAt = fixTime(row.created_at, now);
        const updatedAt = fixTime(row.updated_at, createdAt);
        const payloadHash =
          row.role === 'user' ? hash({ id: row.id, text: row.text, attachments }) : null;
        if (
          attachmentsJson !== row.attachments_json ||
          createdAt !== row.created_at ||
          updatedAt !== row.updated_at ||
          payloadHash !== row.payload_hash
        ) {
          this.db
            .prepare(
              'UPDATE messages SET attachments_json = ?, created_at = ?, updated_at = ?, payload_hash = ? WHERE id = ?',
            )
            .run(attachmentsJson, createdAt, updatedAt, payloadHash, row.id);
          count++;
        }
      }
      note('消息记录规范化（附件/时间/指纹）', count);

      count = 0;
      const conversationIds = new Set(
        this.db
          .prepare('SELECT id FROM conversations')
          .all()
          .map((row) => row.id),
      );
      for (const row of this.db.prepare('SELECT * FROM migrations').all()) {
        let ids = null;
        try {
          const parsed = JSON.parse(row.conversation_ids_json);
          if (Array.isArray(parsed)) ids = parsed.filter((id) => conversationIds.has(id));
        } catch {
          ids = null;
        }
        if (ids === null || !/^[a-f0-9]{64}$/.test(row.payload_hash)) {
          this.db.prepare('DELETE FROM migrations WHERE id = ?').run(row.id);
          count++;
        } else if (JSON.stringify(ids) !== row.conversation_ids_json) {
          this.db
            .prepare('UPDATE migrations SET conversation_ids_json = ? WHERE id = ?')
            .run(JSON.stringify(ids), row.id);
          count++;
        }
      }
      note('迁移记录清理', count);
    });
    return repairs;
  }

  // Stored-history validation is deliberately NOT import validation:
  // assistant replies are written up to 100k chars while a migration
  // request caps text at 20k, so reusing validateImportInput here
  // bricked startup after any long reply (2.9.2 fix). Only the shape
  // needed to serve records safely is checked; _repairStoredRecords
  // has already normalized everything repairable.
  _validateStoredConversation(conversation) {
    const validTime = (value) =>
      typeof value === 'string' &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString() === value;
    const bad = (what) => {
      throw new Error(`invalid stored ${what} in conversation ${conversation?.id}`);
    };
    if (!conversation || typeof conversation.id !== 'string' || !conversation.id)
      bad('conversation id');
    if (typeof conversation.projectId !== 'string' || !conversation.projectId) bad('project id');
    if (typeof conversation.title !== 'string' || !conversation.title.trim()) bad('title');
    if (!validTime(conversation.createdAt) || !validTime(conversation.updatedAt))
      bad('conversation timestamps');
    if (!Array.isArray(conversation.messages)) bad('messages');
    for (const message of conversation.messages) {
      if (typeof message.id !== 'string' || !message.id) bad('message id');
      if (!['user', 'assistant'].includes(message.role)) bad('message role');
      if (typeof message.text !== 'string') bad('message text');
      if (
        message.attachments !== undefined &&
        (!Array.isArray(message.attachments) ||
          message.attachments.some((entry) => !this._cleanStoredAttachment(entry)))
      )
        bad('message attachments');
      if (!validTime(message.createdAt) || !validTime(message.updatedAt)) bad('message timestamps');
      if (!['completed', 'sending', 'failed'].includes(message.status)) bad('message status');
      if (!['message', 'receipt', 'legacy'].includes(message.kind)) bad('message kind');
    }
  }

  listConversations() {
    return this._serialize(async () => {
      await this._requireProjects([]);
      return { schemaVersion: CHAT_SCHEMA_VERSION, conversations: this._snapshot() };
    });
  }

  /** Titles for just these conversations (3.4.2): the status page
   * polls every few seconds and only needs subagent node labels —
   * listConversations() expanded every message of every conversation
   * for that. Missing ids are simply absent from the map. */
  conversationTitles(ids) {
    return this._serialize(async () => {
      const wanted = [...new Set((ids ?? []).filter((id) => typeof id === 'string' && id))];
      if (!wanted.length) return { titles: {} };
      const rows = this.db
        .prepare(
          `SELECT id, title FROM conversations WHERE id IN (${wanted.map(() => '?').join(',')})`,
        )
        .all(...wanted);
      return { titles: Object.fromEntries(rows.map((row) => [row.id, row.title])) };
    });
  }

  getConversation(id) {
    return this._serialize(async () => {
      validateChatId(id, 'conversation.id');
      await this._requireProjects([]);
      return { conversation: this._conversation(id) };
    });
  }

  // Rolling summary state (3.3.8): per-conversation segments in
  // chat_metadata, no schema bump. Originals stay in messages; the
  // state only steers what a send carries.
  getRollingSummary(id) {
    return this._serialize(async () => {
      validateChatId(id, 'conversation.id');
      await this._requireProjects([]);
      const row = this.db
        .prepare('SELECT value FROM chat_metadata WHERE key = ?')
        .get(`rolling_summary:${id}`);
      if (!row) return { state: null };
      try {
        return { state: JSON.parse(row.value) };
      } catch {
        return { state: null };
      }
    });
  }

  saveRollingSummary(id, state) {
    return this._serialize(async () => {
      validateChatId(id, 'conversation.id');
      await this._requireProjects([]);
      const segments = Array.isArray(state?.segments) ? state.segments : [];
      if (!segments.length) {
        this.db
          .prepare('DELETE FROM chat_metadata WHERE key = ?')
          .run(`rolling_summary:${id}`);
        return { state: null };
      }
      const clean = {
        version: 1,
        throughRound: Number.isSafeInteger(state.throughRound) ? state.throughRound : 0,
        segments: segments.slice(0, 512).map((segment) => ({
          fromRound: segment.fromRound,
          toRound: segment.toRound,
          text: String(segment.text ?? '').slice(0, 16_000),
          ancient: segment.ancient === true,
          createdAt: typeof segment.createdAt === 'string' ? segment.createdAt : null,
        })),
      };
      this.db
        .prepare(
          'INSERT INTO chat_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run(`rolling_summary:${id}`, JSON.stringify(clean));
      return { state: clean };
    });
  }

  /**
   * Keyword search over conversation titles and message bodies.
   * Plain substring match (no semantic/vector search): the query is
   * always a bound parameter and LIKE wildcards in it are escaped, so
   * user input can never widen the match or inject SQL. One result
   * per matching message, plus one per title-only match; newest
   * first, hard-capped page size.
   */
  searchConversations({ query, projectId = '', limit = 30, offset = 0 } = {}) {
    return this._serialize(async () => {
      const text = typeof query === 'string' ? query.trim() : '';
      if (!text) throw new AppError(400, 'SEARCH_QUERY_REQUIRED', '请输入要搜索的关键词。');
      if (text.length > 200)
        throw new AppError(400, 'SEARCH_QUERY_TOO_LONG', '搜索关键词太长，最多 200 字。');
      const pageSize = Math.min(50, Math.max(1, Math.trunc(Number(limit)) || 30));
      const pageOffset = Math.min(1000, Math.max(0, Math.trunc(Number(offset)) || 0));
      if (projectId) validateChatId(projectId, 'projectId');
      await this._requireProjects([]);
      const pattern = `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      const projectClause = projectId ? ' AND c.project_id = ?' : '';
      const projectArgs = projectId ? [projectId] : [];
      const snippet = (value) => {
        const flat = value.replace(/\s+/g, ' ').trim();
        const index = flat.toLowerCase().indexOf(text.toLowerCase());
        if (index < 0) return flat.slice(0, 120);
        const start = Math.max(0, index - 40);
        const end = Math.min(flat.length, index + text.length + 60);
        return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
      };
      const messageRows = this.db
        .prepare(
          `SELECT c.id AS conversation_id, c.project_id, c.title, c.updated_at,
                  m.id AS message_id, m.role, m.text, m.created_at
             FROM messages m JOIN conversations c ON c.id = m.conversation_id
            WHERE m.kind = 'message' AND m.text LIKE ? ESCAPE '\\'
              AND NOT EXISTS (SELECT 1 FROM chat_metadata h
                               WHERE h.key = 'hidden:' || m.id)${projectClause}
            ORDER BY m.created_at DESC, m.ordinal DESC
            LIMIT ? OFFSET ?`,
        )
        .all(pattern, ...projectArgs, pageSize + 1, pageOffset);
      const titleRows = this.db
        .prepare(
          `SELECT c.id AS conversation_id, c.project_id, c.title, c.updated_at
             FROM conversations c
            WHERE c.title LIKE ? ESCAPE '\\'${projectClause}
              AND NOT EXISTS (
                SELECT 1 FROM messages m
                 WHERE m.conversation_id = c.id AND m.kind = 'message'
                   AND m.text LIKE ? ESCAPE '\\')
            ORDER BY c.updated_at DESC
            LIMIT ?`,
        )
        .all(pattern, ...projectArgs, pattern, pageSize + 1);
      const results = [
        ...messageRows.map((row) => ({
          conversationId: row.conversation_id,
          projectId: row.project_id,
          title: row.title,
          messageId: row.message_id,
          role: row.role,
          matchedIn: 'message',
          snippet: snippet(row.text),
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        })),
        ...titleRows.map((row) => ({
          conversationId: row.conversation_id,
          projectId: row.project_id,
          title: row.title,
          messageId: null,
          role: null,
          matchedIn: 'title',
          snippet: snippet(row.title),
          createdAt: row.updated_at,
          updatedAt: row.updated_at,
        })),
      ]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, pageSize);
      return {
        query: text,
        results,
        limit: pageSize,
        offset: pageOffset,
        hasMore: messageRows.length > pageSize || titleRows.length > pageSize,
      };
    });
  }

  createConversation(payload) {
    return this._serialize(async () => {
      const input = validateConversationInput(payload);
      await this._requireProjects([input.projectId]);
      return this._transaction(() => {
        const existing = this.db
          .prepare('SELECT creation_hash FROM conversations WHERE id = ?')
          .get(input.id);
        if (existing) {
          if (existing.creation_hash !== hash(input))
            throw new AppError(409, 'CONVERSATION_CONFLICT', '该会话 ID 已用于其他项目或标题。');
          return { conversation: this._conversation(input.id), replayed: true };
        }
        this._insertConversation(input);
        return { conversation: this._conversation(input.id), replayed: false };
      });
    });
  }

  appendMessage(conversationId, payload) {
    return this._serialize(async () => {
      validateChatId(conversationId, 'conversation.id');
      const input = validateUserMessageInput(payload);
      const conversation = this._conversation(conversationId);
      await this._requireProjects([conversation.projectId]);
      return this._transaction(() => {
        const previous = this.db
          .prepare('SELECT conversation_id, role, payload_hash FROM messages WHERE id = ?')
          .get(input.id);
        if (previous) {
          if (
            previous.conversation_id !== conversationId ||
            previous.role !== 'user' ||
            previous.payload_hash !== hash(input)
          )
            throw new AppError(409, 'MESSAGE_CONFLICT', '该消息 ID 已用于其他内容或会话。');
          return { conversation: this._conversation(conversationId), replayed: true };
        }
        const timestamp = new Date().toISOString();
        const ordinal = this.db
          .prepare(
            'SELECT COALESCE(MAX(ordinal), -1) + 1 AS next FROM messages WHERE conversation_id = ?',
          )
          .get(conversationId).next;
        const firstUser = !this.db
          .prepare("SELECT id FROM messages WHERE conversation_id = ? AND role = 'user' LIMIT 1")
          .get(conversationId);
        this._insertMessage(
          conversationId,
          { ...input, role: 'user' },
          ordinal,
          'message',
          timestamp,
        );
        let receiptId;
        do {
          receiptId = `receipt-${randomUUID()}`;
        } while (this.db.prepare('SELECT id FROM messages WHERE id = ?').get(receiptId));
        this._insertMessage(
          conversationId,
          { id: receiptId, role: 'assistant', text: STORAGE_RECEIPT_TEXT, attachments: [] },
          ordinal + 1,
          'receipt',
          timestamp,
        );
        const nextTitle =
          firstUser && conversation.title === DEFAULT_CONVERSATION_TITLE
            ? (
                input.text.trim() ||
                `附件记录：${input.attachments.map((a) => (typeof a === 'string' ? a : a.name)).join('、')}`
              ).slice(0, 15)
            : conversation.title;
        this.db
          .prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?')
          .run(nextTitle, timestamp, conversationId);
        return { conversation: this._conversation(conversationId), replayed: false };
      });
    });
  }

  appendUserMessage(conversationId, payload, { append = false, hidden = false } = {}) {
    return this._serialize(async () => {
      validateChatId(conversationId, 'conversation.id');
      const input = validateUserMessageInput(payload);
      const conversation = this._conversation(conversationId);
      await this._requireProjects([conversation.projectId]);
      return this._transaction(() => {
        const previous = this.db
          .prepare('SELECT conversation_id, role, payload_hash FROM messages WHERE id = ?')
          .get(input.id);
        if (previous) {
          if (
            previous.conversation_id !== conversationId ||
            previous.role !== 'user' ||
            previous.payload_hash !== hash(input)
          )
            throw new AppError(409, 'MESSAGE_CONFLICT', '该消息 ID 已用于其他内容或会话。');
          return { conversation: this._conversation(conversationId), replayed: true };
        }
        const timestamp = new Date().toISOString();
        const ordinal = this.db
          .prepare(
            'SELECT COALESCE(MAX(ordinal), -1) + 1 AS next FROM messages WHERE conversation_id = ?',
          )
          .get(conversationId).next;
        // Hidden system notes must neither title the conversation nor
        // count as its first user message.
        const firstUser =
          !hidden &&
          !this.db
            .prepare(
              "SELECT m.id FROM messages m LEFT JOIN chat_metadata h ON h.key = 'hidden:' || m.id WHERE m.conversation_id = ? AND m.role = 'user' AND h.key IS NULL LIMIT 1",
            )
            .get(conversationId);
        this._insertMessage(
          conversationId,
          { ...input, role: 'user' },
          ordinal,
          'message',
          timestamp,
        );
        if (append) this._persistAppendFlag(input.id, true);
        if (hidden) this._persistHiddenFlag(input.id, true);
        const nextTitle =
          firstUser && conversation.title === DEFAULT_CONVERSATION_TITLE
            ? (
                input.text.trim() ||
                `附件记录：${input.attachments.map((a) => (typeof a === 'string' ? a : a.name)).join('、')}`
              ).slice(0, 15)
            : conversation.title;
        this.db
          .prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?')
          .run(nextTitle, timestamp, conversationId);
        return { conversation: this._conversation(conversationId), replayed: false };
      });
    });
  }

  appendAssistantMessage(
    conversationId,
    { text, status = 'completed', toolSteps, segments, note, stats, anchorUserMessageId } = {},
  ) {
    return this._serialize(async () => {
      validateChatId(conversationId, 'conversation.id');
      if (typeof text !== 'string' || !text || text.length > 100_000)
        throw new AppError(400, 'INVALID_MESSAGE', '助手消息内容无效。');
      if (!['completed', 'failed'].includes(status))
        throw new AppError(400, 'INVALID_MESSAGE', '助手消息状态无效。');
      const conversation = this._conversation(conversationId);
      await this._requireProjects([conversation.projectId]);
      return this._transaction(() => {
        const timestamp = new Date().toISOString();
        const ordinal = this.db
          .prepare(
            'SELECT COALESCE(MAX(ordinal), -1) + 1 AS next FROM messages WHERE conversation_id = ?',
          )
          .get(conversationId).next;
        let id;
        do {
          id = `assistant-${randomUUID()}`;
        } while (this.db.prepare('SELECT id FROM messages WHERE id = ?').get(id));
        this._insertMessage(
          conversationId,
          { id, role: 'assistant', text, attachments: [] },
          ordinal,
          'message',
          timestamp,
          status,
        );
        // Tool step summaries live in chat_metadata keyed by message id:
        // no messages-table schema change, old databases keep working.
        const cleanSteps = this._persistToolSteps(
          id,
          Array.isArray(toolSteps)
            ? toolSteps.map((step) => ({
                name: String(step?.name ?? 'tool'),
                status: step?.status,
                durationMs: step?.durationMs,
                summary: String(step?.summary ?? ''),
              }))
            : undefined,
        );
        const cleanSegments = this._persistSegments(id, segments);
        this._persistMessageNote(id, note);
        const cleanStats = this._persistMessageStats(id, stats);
        // Anchor the reply in a version group under its user message so
        // retry/regenerate adds a version instead of a new turn. Only
        // when the anchor is a user message of this conversation and no
        // group exists yet (the first reply for that turn).
        if (typeof anchorUserMessageId === 'string' && anchorUserMessageId) {
          const anchor = this.db
            .prepare('SELECT * FROM messages WHERE id = ? AND conversation_id = ? AND role = ?')
            .get(anchorUserMessageId, conversationId, 'user');
          if (anchor && !this._replyGroup(anchorUserMessageId)) {
            this._persistReplyGroup(anchorUserMessageId, {
              assistantMessageId: id,
              currentIndex: 0,
              versions: [
                {
                  id: `version-${randomUUID()}`,
                  text,
                  status,
                  ...(cleanSteps ? { toolSteps: cleanSteps } : {}),
                  ...(cleanSegments ? { segments: cleanSegments } : {}),
                  ...(typeof note === 'string' && note ? { note: note.slice(0, 300) } : {}),
                  ...(cleanStats ? { stats: cleanStats } : {}),
                  userText: anchor.text,
                  userAttachments: JSON.parse(anchor.attachments_json),
                  createdAt: timestamp,
                },
              ],
            });
          }
        }
        this.db
          .prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
          .run(timestamp, conversationId);
        return { conversation: this._conversation(conversationId), replayed: false };
      });
    });
  }

  // Locate the version group for an assistant message: the group
  // anchored at the nearest preceding user message, seeded from the
  // current row when the reply predates version groups.
  _replyGroupForAssistant(conversationId, assistantMessageId) {
    const row = this.db
      .prepare('SELECT * FROM messages WHERE id = ? AND conversation_id = ?')
      .get(assistantMessageId, conversationId);
    if (!row || row.role !== 'assistant' || row.kind === 'receipt')
      throw new AppError(404, 'MESSAGE_NOT_FOUND', '未找到该助手消息。');
    const anchor = this.db
      .prepare(
        "SELECT * FROM messages WHERE conversation_id = ? AND role = 'user' AND ordinal < ? ORDER BY ordinal DESC LIMIT 1",
      )
      .get(conversationId, row.ordinal);
    if (!anchor) throw new AppError(400, 'MESSAGE_NOT_REGENERABLE', '该消息没有对应的用户消息。');
    let group = this._replyGroup(anchor.id);
    if (!group || group.assistantMessageId !== assistantMessageId) {
      const toolSteps = this._toolSteps(assistantMessageId);
      const segments = this._segments(assistantMessageId);
      const note = this._messageNote(assistantMessageId);
      const stats = this._messageStats(assistantMessageId);
      group = {
        assistantMessageId,
        currentIndex: 0,
        versions: [
          {
            id: `version-${randomUUID()}`,
            text: row.text,
            status: row.status === 'failed' ? 'failed' : 'completed',
            ...(toolSteps ? { toolSteps } : {}),
            ...(segments ? { segments } : {}),
            ...(note ? { note } : {}),
            ...(stats ? { stats } : {}),
            userText: anchor.text,
            userAttachments: JSON.parse(anchor.attachments_json),
            createdAt: row.created_at,
          },
        ],
      };
    }
    return { anchorUserMessageId: anchor.id, group };
  }

  /** Append a regenerated/retry reply as a new version of the same
   * assistant message. No new user message, no new ordinal. */
  addAssistantVersion(
    conversationId,
    assistantMessageId,
    { text, status, toolSteps, segments, note, stats } = {},
  ) {
    return this._serialize(async () => {
      validateChatId(conversationId, 'conversation.id');
      validateChatId(assistantMessageId, 'message.id');
      if (typeof text !== 'string' || !text || text.length > 100_000)
        throw new AppError(400, 'INVALID_MESSAGE', '助手消息内容无效。');
      if (!['completed', 'failed'].includes(status))
        throw new AppError(400, 'INVALID_MESSAGE', '助手消息状态无效。');
      const conversation = this._conversation(conversationId);
      await this._requireProjects([conversation.projectId]);
      return this._transaction(() => {
        const timestamp = new Date().toISOString();
        const { anchorUserMessageId, group } = this._replyGroupForAssistant(
          conversationId,
          assistantMessageId,
        );
        const cleanSteps = this._cleanToolSteps(
          Array.isArray(toolSteps)
            ? toolSteps.map((step) => ({
                name: String(step?.name ?? 'tool'),
                status: step?.status,
                durationMs: step?.durationMs,
                summary: String(step?.summary ?? ''),
              }))
            : undefined,
        );
        const cleanSegments = this._cleanSegments(segments);
        const cleanStats = this._cleanMessageStats(stats);
        const anchorRow = this.db
          .prepare('SELECT * FROM messages WHERE id = ?')
          .get(anchorUserMessageId);
        group.versions.push({
          id: `version-${randomUUID()}`,
          text,
          status,
          // Pair with the anchor text as it stands now: unchanged for
          // a rewrite, the edited text after a long-press edit.
          ...(anchorRow
            ? {
                userText: anchorRow.text,
                userAttachments: JSON.parse(anchorRow.attachments_json),
              }
            : {}),
          ...(cleanSteps ? { toolSteps: cleanSteps } : {}),
          ...(cleanSegments ? { segments: cleanSegments } : {}),
          ...(typeof note === 'string' && note ? { note: note.slice(0, 300) } : {}),
          ...(cleanStats ? { stats: cleanStats } : {}),
          createdAt: timestamp,
        });
        group.currentIndex = group.versions.length - 1;
        this._persistReplyGroup(anchorUserMessageId, group);
        this._mirrorReplyVersion(group, timestamp, anchorUserMessageId);
        this.db
          .prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
          .run(timestamp, conversationId);
        return { conversation: this._conversation(conversationId), replayed: false };
      });
    });
  }

  /** Switch the current version pointer; the assistant row (and thus
   * model history) mirrors the selected version only. */
  selectAssistantVersion(conversationId, assistantMessageId, index) {
    return this._serialize(async () => {
      validateChatId(conversationId, 'conversation.id');
      validateChatId(assistantMessageId, 'message.id');
      if (!Number.isInteger(index) || index < 0)
        throw new AppError(400, 'INVALID_VERSION_INDEX', '版本序号无效。');
      const conversation = this._conversation(conversationId);
      await this._requireProjects([conversation.projectId]);
      return this._transaction(() => {
        // Either entry point works: the assistant row id (switcher
        // under the reply) or the anchor user id (switcher under the
        // user message) — same group, both rows mirror.
        const target = this.db
          .prepare('SELECT * FROM messages WHERE id = ? AND conversation_id = ?')
          .get(assistantMessageId, conversationId);
        let anchorUserMessageId;
        let group;
        if (target?.role === 'user') {
          anchorUserMessageId = target.id;
          group = this._replyGroup(anchorUserMessageId);
          if (!group) throw new AppError(404, 'MESSAGE_NOT_FOUND', '该消息没有版本组。');
        } else {
          ({ anchorUserMessageId, group } = this._replyGroupForAssistant(
            conversationId,
            assistantMessageId,
          ));
        }
        if (index >= group.versions.length)
          throw new AppError(400, 'INVALID_VERSION_INDEX', '版本序号超出范围。');
        group.currentIndex = index;
        const timestamp = new Date().toISOString();
        this._persistReplyGroup(anchorUserMessageId, group);
        this._mirrorReplyVersion(group, timestamp, anchorUserMessageId);
        const anchorIndex = conversation.messages.findIndex(
          (message) => message.id === anchorUserMessageId,
        );
        if (anchorIndex >= 0)
          this._invalidateRollingSummaryFrom(
            conversationId,
            this._roundOfMessage(conversation.messages, anchorIndex),
          );
        this.db
          .prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
          .run(timestamp, conversationId);
        return { conversation: this._conversation(conversationId) };
      });
    });
  }

  _persistPinned() {
    this.db
      .prepare(
        "INSERT INTO chat_metadata (key, value) VALUES ('pinned_conversations', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(JSON.stringify([...this.pinnedIds]));
  }

  _copyConversation(source, { id, projectId, title, timestamp }) {
    this._insertConversation(
      { id, projectId, title, ...(source.source ? { source: source.source } : {}) },
      timestamp,
    );
    const idMap = new Map();
    source.messages.forEach((message, index) => {
      const newId = `message-${randomUUID()}`;
      idMap.set(message.id, newId);
      this._insertMessage(
        id,
        {
          id: newId,
          role: message.role,
          text: message.text,
          attachments: message.attachments ?? [],
        },
        index,
        message.kind,
        message.createdAt,
        message.status,
      );
      if (message.toolSteps) this._persistToolSteps(newId, message.toolSteps);
      if (message.segments) this._persistSegments(newId, message.segments);
      if (message.note) this._persistMessageNote(newId, message.note);
      if (message.stats) this._persistMessageStats(newId, message.stats);
    });
    // Breakpoint append segments reference the append message id:
    // remap to copied ids (and carry the append flag) so the branch
    // hides the standalone bubble exactly like the source.
    for (const message of source.messages) {
      if (message.append) this._persistAppendFlag(idMap.get(message.id), true);
      if (message.hidden) this._persistHiddenFlag(idMap.get(message.id), true);
      if (!message.segments?.some((segment) => segment.type === 'append')) continue;
      this._persistSegments(
        idMap.get(message.id),
        message.segments.map((segment) =>
          segment.type === 'append'
            ? { ...segment, messageId: idMap.get(segment.messageId) ?? segment.messageId }
            : segment,
        ),
      );
    }
    // Carry reply version groups across the branch, remapped to the
    // copied anchor/assistant ids (variant ids are re-minted).
    for (const message of source.messages) {
      if (message.role !== 'user') continue;
      const group = this._replyGroup(message.id);
      if (!group || !idMap.has(group.assistantMessageId)) continue;
      this._persistReplyGroup(idMap.get(message.id), {
        assistantMessageId: idMap.get(group.assistantMessageId),
        currentIndex: group.currentIndex,
        versions: group.versions.map((version) => ({
          ...version,
          id: `version-${randomUUID()}`,
          ...(version.segments
            ? {
                segments: version.segments.map((segment) =>
                  segment.type === 'append'
                    ? { ...segment, messageId: idMap.get(segment.messageId) ?? segment.messageId }
                    : segment,
                ),
              }
            : {}),
        })),
      });
    }
    this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(timestamp, id);
  }

  // Delete message rows plus every metadata record keyed by them
  // (tool steps, segments, note, stats, reply version group).
  _deleteMessageRows(ids) {
    for (const messageId of ids) {
      this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`tool_steps:${messageId}`);
      this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`segments:${messageId}`);
      this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`message_note:${messageId}`);
      this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`message_stats:${messageId}`);
      this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`reply_versions:${messageId}`);
      this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`append:${messageId}`);
      this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`hidden:${messageId}`);
      this.db.prepare('DELETE FROM messages WHERE id = ?').run(messageId);
    }
  }

  // Uploaded-attachment ids referenced by a message list (legacy plain
  // names carry no file). Used to copy only kept attachments into a
  // branch and to clean up files a rollback/edit orphaned.
  _attachmentIds(messages) {
    const ids = new Set();
    for (const message of messages)
      for (const entry of message.attachments ?? [])
        if (entry && typeof entry === 'object' && typeof entry.id === 'string') ids.add(entry.id);
    return ids;
  }

  _userMessageIndex(conversation, messageId) {
    const index = conversation.messages.findIndex((message) => message.id === messageId);
    if (index < 0 || conversation.messages[index].role !== 'user')
      throw new AppError(404, 'MESSAGE_NOT_FOUND', '未找到该用户消息。');
    return index;
  }

  // Round number (1-based, model-history numbering) of the message
  // at `index`: rounds start at user messages among the messages
  // modelHistory would keep (no receipts/failed/empty).
  _roundOfMessage(messages, index) {
    let round = 0;
    for (let i = 0; i <= index && i < messages.length; i += 1) {
      const message = messages[i];
      if (
        message.kind === 'receipt' ||
        message.status === 'failed' ||
        !(message.text?.trim() || message.attachments?.length)
      )
        continue;
      if (message.role === 'user' || round === 0) round += 1;
    }
    return Math.max(1, round);
  }

  // Rolling-summary invalidation (3.4.2): history changed from
  // `fromRound` on, so segments covering those rounds are stale and
  // must not revive when the conversation regrows. Runs inside the
  // caller's transaction.
  _invalidateRollingSummaryFrom(id, fromRound) {
    const row = this.db
      .prepare('SELECT value FROM chat_metadata WHERE key = ?')
      .get(`rolling_summary:${id}`);
    if (!row) return;
    let state;
    try {
      state = JSON.parse(row.value);
    } catch {
      return;
    }
    const segments = (Array.isArray(state?.segments) ? state.segments : []).filter(
      (segment) => Number.isSafeInteger(segment?.toRound) && segment.toRound < fromRound,
    );
    if (segments.length === (state.segments?.length ?? 0)) return;
    if (!segments.length) {
      this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`rolling_summary:${id}`);
      return;
    }
    this.db
      .prepare('UPDATE chat_metadata SET value = ? WHERE key = ?')
      .run(
        JSON.stringify({
          version: 1,
          throughRound: segments[segments.length - 1].toRound,
          segments,
        }),
        `rolling_summary:${id}`,
      );
  }

  _deleteConversationRows(id) {
    this._deleteMessageRows(
      this.db
        .prepare('SELECT id FROM messages WHERE conversation_id = ?')
        .all(id)
        .map((row) => row.id),
    );
    this.db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id);
    this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`rolling_summary:${id}`);
    // Migration records reference conversation ids; keep them consistent so
    // a restart does not reject the database after a delete.
    for (const row of this.db.prepare('SELECT id, conversation_ids_json FROM migrations').all()) {
      const ids = JSON.parse(row.conversation_ids_json);
      if (ids.includes(id))
        this.db
          .prepare('UPDATE migrations SET conversation_ids_json = ? WHERE id = ?')
          .run(JSON.stringify(ids.filter((entry) => entry !== id)), row.id);
    }
    if (this.pinnedIds.delete(id)) this._persistPinned();
  }

  renameConversation(id, payload) {
    return this._serialize(async () => {
      validateChatId(id, 'conversation.id');
      const input = validateRenameInput(payload);
      const conversation = this._conversation(id);
      await this._requireProjects([conversation.projectId]);
      return this._transaction(() => {
        this.db
          .prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?')
          .run(input.title, new Date().toISOString(), id);
        return { conversation: this._conversation(id) };
      });
    });
  }

  setConversationPinned(id, payload) {
    return this._serialize(async () => {
      validateChatId(id, 'conversation.id');
      const input = validatePinInput(payload);
      const conversation = this._conversation(id);
      await this._requireProjects([conversation.projectId]);
      return this._transaction(() => {
        if (input.pinned) this.pinnedIds.add(id);
        else this.pinnedIds.delete(id);
        this._persistPinned();
        return { conversation: this._conversation(id) };
      });
    });
  }

  branchConversation(id) {
    return this._serialize(async () => {
      validateChatId(id, 'conversation.id');
      const source = this._conversation(id);
      await this._requireProjects([source.projectId]);
      return this._transaction(() => {
        const timestamp = new Date().toISOString();
        const branchId = `conversation-${randomUUID()}`;
        const title = `${source.title} 分支`.slice(0, CHAT_LIMITS.title);
        this._copyConversation(source, {
          id: branchId,
          projectId: source.projectId,
          title,
          timestamp,
        });
        return { conversation: this._conversation(branchId) };
      });
    });
  }

  /** Long-press 分支: fork a new conversation holding only the
   * messages up to and including this user message; everything after
   * it is dropped from the branch. The original conversation is not
   * touched. Returns the attachment ids the branch kept so the caller
   * copies just those files (not the dropped tail's). */
  branchConversationAt(id, messageId) {
    return this._serialize(async () => {
      validateChatId(id, 'conversation.id');
      validateChatId(messageId, 'message.id');
      const source = this._conversation(id);
      await this._requireProjects([source.projectId]);
      const index = this._userMessageIndex(source, messageId);
      const kept = source.messages.slice(0, index + 1);
      return this._transaction(() => {
        const timestamp = new Date().toISOString();
        const branchId = `conversation-${randomUUID()}`;
        const title = `${source.title} 分支`.slice(0, CHAT_LIMITS.title);
        this._copyConversation(
          { ...source, messages: kept },
          { id: branchId, projectId: source.projectId, title, timestamp },
        );
        return {
          conversation: this._conversation(branchId),
          attachmentIds: [...this._attachmentIds(kept)],
        };
      });
    });
  }

  /** Long-press 删除: roll back to the turn before this user message
   * by deleting it and everything after it (rows + metadata). Returns
   * attachment ids orphaned by the deletion for file cleanup. */
  rollbackConversation(id, messageId) {
    return this._serialize(async () => {
      validateChatId(id, 'conversation.id');
      validateChatId(messageId, 'message.id');
      const source = this._conversation(id);
      await this._requireProjects([source.projectId]);
      const index = this._userMessageIndex(source, messageId);
      const kept = source.messages.slice(0, index);
      const removed = source.messages.slice(index);
      const keptAttachmentIds = this._attachmentIds(kept);
      const removedAttachmentIds = [...this._attachmentIds(removed)].filter(
        (attachmentId) => !keptAttachmentIds.has(attachmentId),
      );
      return this._transaction(() => {
        this._deleteMessageRows(removed.map((message) => message.id));
        this._invalidateRollingSummaryFrom(id, this._roundOfMessage(source.messages, index));
        this.db
          .prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
          .run(new Date().toISOString(), id);
        return { conversation: this._conversation(id), removedAttachmentIds };
      });
    });
  }

  /** Long-press 编辑, applied when the edited message is sent: rewrite
   * this user message in place and drop everything after its reply so
   * the conversation regrows from here. Nothing is lost:
   *  - the old reply stays as a switchable version (the caller appends
   *    the regenerated reply as a new version of the same row), and
   *  - when later turns exist they are first copied whole into a
   *    visible 「编辑前」 backup branch conversation.
   * Returns the edited conversation (history = up to the anchor), the
   * assistant row to version-append into (null when there was no reply
   * yet), the backup conversation if one was made, and orphaned
   * attachment ids for file cleanup. */
  editUserMessage(id, messageId, payload) {
    return this._serialize(async () => {
      validateChatId(id, 'conversation.id');
      validateChatId(messageId, 'message.id');
      const input = validateUserMessageInput({ ...payload, id: messageId });
      const source = this._conversation(id);
      await this._requireProjects([source.projectId]);
      const index = this._userMessageIndex(source, messageId);
      const anchor = source.messages[index];
      const reply = source.messages[index + 1];
      const keptReply =
        reply && reply.role === 'assistant' && reply.kind !== 'receipt' ? reply : null;
      const subsequent = source.messages.slice(index + 1 + (keptReply ? 1 : 0));
      const meaningfulSubsequent = subsequent.some((message) => message.kind !== 'receipt');
      return this._transaction(() => {
        const timestamp = new Date().toISOString();
        let backupConversation = null;
        let backupAttachmentIds = [];
        if (meaningfulSubsequent) {
          const backupId = `conversation-${randomUUID()}`;
          const title = `${source.title} 编辑前`.slice(0, CHAT_LIMITS.title);
          this._copyConversation(source, {
            id: backupId,
            projectId: source.projectId,
            title,
            timestamp,
          });
          backupConversation = this._conversation(backupId);
          backupAttachmentIds = [...this._attachmentIds(source.messages)];
        }
        // Seed the version group from the old reply before anything
        // changes, so the pre-edit reply remains switchable.
        if (keptReply) {
          const { anchorUserMessageId, group } = this._replyGroupForAssistant(id, keptReply.id);
          // Legacy versions predate pairing: they were all produced
          // by the pre-edit user text, so pair them with it before
          // the anchor row is rewritten below.
          for (const version of group.versions)
            if (typeof version.userText !== 'string') {
              version.userText = anchor.text;
              version.userAttachments = anchor.attachments ?? [];
            }
          this._persistReplyGroup(anchorUserMessageId, group);
        }
        this._deleteMessageRows(subsequent.map((message) => message.id));
        this._invalidateRollingSummaryFrom(id, this._roundOfMessage(source.messages, index));
        this.db
          .prepare(
            'UPDATE messages SET text = ?, attachments_json = ?, payload_hash = ?, updated_at = ? WHERE id = ?',
          )
          .run(
            input.text,
            JSON.stringify(input.attachments),
            hash({ id: messageId, text: input.text, attachments: input.attachments }),
            timestamp,
            messageId,
          );
        this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(timestamp, id);
        const conversation = this._conversation(id);
        const keptAttachmentIds = this._attachmentIds(conversation.messages);
        // Attachments paired with older versions stay switchable, so
        // their files are not orphans either.
        const group = this._replyGroup(messageId);
        for (const version of group?.versions ?? [])
          for (const attachmentId of this._attachmentIds([
            { attachments: version.userAttachments ?? [] },
          ]))
            keptAttachmentIds.add(attachmentId);
        const orphaned = new Set([
          ...this._attachmentIds(subsequent),
          ...this._attachmentIds([anchor]),
        ]);
        const removedAttachmentIds = [...orphaned].filter(
          (attachmentId) => !keptAttachmentIds.has(attachmentId),
        );
        return {
          conversation,
          assistantMessageId: keptReply?.id ?? null,
          backupConversation,
          backupAttachmentIds,
          removedAttachmentIds,
        };
      });
    });
  }

  deleteConversation(id) {
    return this._serialize(async () => {
      validateChatId(id, 'conversation.id');
      const conversation = this._conversation(id);
      await this._requireProjects([conversation.projectId]);
      return this._transaction(() => {
        this._deleteConversationRows(id);
        // A project always keeps at least one conversation; deleting the
        // last one (including the root seed) recreates an empty default.
        const remaining = this.db
          .prepare('SELECT id FROM conversations WHERE project_id = ? LIMIT 1')
          .get(conversation.projectId);
        let replacement = null;
        if (!remaining) {
          const replacementId =
            conversation.projectId === ROOT_PROJECT_ID
              ? ROOT_CONVERSATION_ID
              : `conversation-${randomUUID()}`;
          this._insertConversation({
            id: replacementId,
            projectId: conversation.projectId,
            title: DEFAULT_CONVERSATION_TITLE,
          });
          replacement = this._conversation(replacementId);
        }
        return { deleted: id, projectId: conversation.projectId, conversation: replacement };
      });
    });
  }

  branchProjectConversations(sourceProjectId, targetProjectId) {
    return this._serialize(async () => {
      validateChatId(sourceProjectId, 'projectId');
      validateChatId(targetProjectId, 'projectId');
      // The source may be a ghost project whose registration is gone; its
      // conversations (if any) still branch. Only the target must exist.
      await this._requireProjects([targetProjectId]);
      return this._transaction(() => {
        const timestamp = new Date().toISOString();
        const sources = this._snapshot().filter(
          (conversation) => conversation.projectId === sourceProjectId,
        );
        const copies = sources.map((source) => {
          const id = `conversation-${randomUUID()}`;
          this._copyConversation(source, {
            id,
            projectId: targetProjectId,
            title: source.title,
            timestamp,
          });
          if (this.pinnedIds.has(source.id)) this.pinnedIds.add(id);
          return { sourceId: source.id, id };
        });
        if (!copies.length) {
          const id = `conversation-${randomUUID()}`;
          this._insertConversation({
            id,
            projectId: targetProjectId,
            title: DEFAULT_CONVERSATION_TITLE,
          });
          copies.push({ sourceId: null, id });
        }
        this._persistPinned();
        return {
          conversations: copies.map((copy) => this._conversation(copy.id)),
          copies,
        };
      });
    });
  }

  deleteProjectConversations(projectId) {
    return this._serialize(async () => {
      validateChatId(projectId, 'projectId');
      // The project registration may already be gone; deleting its
      // conversations must not depend on it still being registered.
      return this._transaction(() => {
        const ids = this.db
          .prepare('SELECT id FROM conversations WHERE project_id = ?')
          .all(projectId)
          .map((row) => row.id);
        for (const id of ids) this._deleteConversationRows(id);
        return { deleted: ids };
      });
    });
  }

  importConversations(payload) {
    return this._serialize(async () => {
      const input = validateImportInput(payload);
      await this._requireProjects(input.conversations.map((entry) => entry.projectId));
      const fingerprint = hash(input);
      return this._transaction(() => {
        const previous = this.db
          .prepare('SELECT * FROM migrations WHERE id = ?')
          .get(input.migrationId);
        if (previous) {
          if (previous.payload_hash !== fingerprint)
            throw new AppError(
              409,
              'MIGRATION_CONFLICT',
              '该 migrationId 已用于其他迁移内容；原记录已保留。',
            );
          return {
            conversations: JSON.parse(previous.conversation_ids_json).map((id) =>
              this._conversation(id),
            ),
            replayed: true,
          };
        }
        const timestamp = new Date().toISOString();
        for (const conversation of input.conversations) {
          const existing = this.db
            .prepare('SELECT id FROM conversations WHERE id = ?')
            .get(conversation.id);
          if (existing) {
            const current = this._conversation(conversation.id);
            const logical = {
              id: current.id,
              projectId: current.projectId,
              title: current.title,
              messages: current.messages.map((entry) => ({
                id: entry.id,
                role: entry.role,
                text: entry.text,
                attachments: entry.attachments ?? [],
              })),
              ...(current.source ? { source: current.source } : {}),
            };
            if (hash(logical) !== hash(conversation))
              throw new AppError(
                409,
                'CONVERSATION_CONFLICT',
                '迁移会话 ID 与现有会话内容冲突；本次迁移已回滚。',
              );
            continue;
          }
          this._insertConversation(conversation, timestamp);
          for (const [index, message] of conversation.messages.entries()) {
            if (this.db.prepare('SELECT id FROM messages WHERE id = ?').get(message.id))
              throw new AppError(
                409,
                'MESSAGE_CONFLICT',
                '迁移消息 ID 与现有消息冲突；本次迁移已回滚。',
              );
            this._insertMessage(conversation.id, message, index, 'legacy', timestamp);
          }
        }
        const ids = input.conversations.map((entry) => entry.id);
        this.db
          .prepare(
            'INSERT INTO migrations (id, payload_hash, conversation_ids_json) VALUES (?, ?, ?)',
          )
          .run(input.migrationId, fingerprint, JSON.stringify(ids));
        return { conversations: ids.map((id) => this._conversation(id)), replayed: false };
      });
    });
  }

  _closeHandles() {
    let failure;
    if (this.db) {
      try {
        this.db.close();
      } catch (error) {
        failure = error;
      }
      this.db = null;
    }
    for (const field of ['fileFd', 'dataFd']) {
      if (this[field] !== null) {
        try {
          closeSync(this[field]);
        } catch (error) {
          failure ??= error;
        }
        this[field] = null;
      }
    }
    return failure;
  }

  close() {
    this.closing ??= (async () => {
      this.closed = true;
      await this.tail;
      const failure = this._closeHandles();
      if (failure) throw failure;
    })();
    return this.closing;
  }
}
