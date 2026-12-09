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
    '会话数据库损坏、结构异常或不可读；原文件已保留，请检查数据后重启服务。',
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
            "SELECT type, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all();
        const expected = TABLE_SCHEMA.map(normalizeSchema).sort();
        if (
          schema.length !== expected.length ||
          schema.some((entry) => entry.type !== 'table') ||
          JSON.stringify(schema.map((entry) => normalizeSchema(entry.sql)).sort()) !==
            JSON.stringify(expected)
        )
          throw databaseInvalid(new Error('schema definition does not match version'));
        const storedBinding = this.db
          .prepare("SELECT value FROM chat_metadata WHERE key = 'root_binding'")
          .get();
        if (!storedBinding || storedBinding.value !== binding)
          throw new AppError(
            409,
            'CHAT_ROOT_MISMATCH',
            '已存会话与当前项目根目录不一致，请恢复原根目录或使用独立数据目录。',
          );
        const pinnedRow = this.db
          .prepare("SELECT value FROM chat_metadata WHERE key = 'pinned_conversations'")
          .get();
        if (pinnedRow) {
          let pinned;
          try {
            pinned = JSON.parse(pinnedRow.value);
          } catch {
            throw databaseInvalid(new Error('pinned conversations metadata is not JSON'));
          }
          if (
            !Array.isArray(pinned) ||
            pinned.some((id) => typeof id !== 'string' || !id) ||
            new Set(pinned).size !== pinned.length
          )
            throw databaseInvalid(new Error('pinned conversations metadata is invalid'));
          this.pinnedIds = new Set(pinned);
        }
        if (this.db.prepare('PRAGMA foreign_key_check').all().length)
          throw databaseInvalid(new Error('foreign key check failed'));
        // Validate persisted public records before returning them to any client.
        const records = this._snapshot();
        const seed = records.find((entry) => entry.id === ROOT_CONVERSATION_ID);
        if (!seed || seed.projectId !== ROOT_PROJECT_ID)
          throw databaseInvalid(new Error('missing root conversation'));
        for (const conversation of records) this._validateStoredConversation(conversation);
        for (const row of this.db.prepare('SELECT creation_hash FROM conversations').all())
          if (!/^[a-f0-9]{64}$/.test(row.creation_hash))
            throw new Error('invalid creation fingerprint');
        for (const row of this.db
          .prepare('SELECT id, role, text, attachments_json, payload_hash FROM messages')
          .all()) {
          const expectedHash =
            row.role === 'user'
              ? hash({ id: row.id, text: row.text, attachments: JSON.parse(row.attachments_json) })
              : null;
          if (row.payload_hash !== expectedHash) throw new Error('invalid message fingerprint');
        }
        this.db
          .prepare('SELECT id, payload_hash, conversation_ids_json FROM migrations')
          .all()
          .forEach((entry) => {
            validateChatId(entry.id, 'migrationId');
            if (!/^[a-f0-9]{64}$/.test(entry.payload_hash))
              throw new Error('invalid migration hash');
            const ids = JSON.parse(entry.conversation_ids_json);
            if (
              !Array.isArray(ids) ||
              ids.some((id) => !records.some((record) => record.id === id))
            )
              throw new Error('invalid migration result');
          });
        // Drop pin flags for conversations that no longer exist (e.g. a
        // delete that committed before its metadata cleanup in an older run).
        const existing = new Set(records.map((record) => record.id));
        if ([...this.pinnedIds].some((id) => !existing.has(id))) {
          this.pinnedIds = new Set([...this.pinnedIds].filter((id) => existing.has(id)));
          this._transaction(() => this._persistPinned());
        }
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

  _toolSteps(messageId) {
    const row = this.db
      .prepare('SELECT value FROM chat_metadata WHERE key = ?')
      .get(`tool_steps:${messageId}`);
    if (!row) return undefined;
    try {
      const steps = JSON.parse(row.value);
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
    } catch {
      return undefined;
    }
  }

  _conversation(id) {
    const row = this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
    if (!row) throw new AppError(404, 'CONVERSATION_NOT_FOUND', '未找到该会话。');
    const messages = this.db
      .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY ordinal')
      .all(id)
      .map((entry) => {
        const attachments = JSON.parse(entry.attachments_json);
        if (!Array.isArray(attachments))
          throw databaseInvalid(new Error('stored attachments must be an array'));
        const toolSteps = entry.role === 'assistant' ? this._toolSteps(entry.id) : undefined;
        return {
          id: entry.id,
          role: entry.role,
          text: entry.text,
          ...(attachments.length ? { attachments } : {}),
          ...(toolSteps ? { toolSteps } : {}),
          status: entry.status,
          kind: entry.kind,
          createdAt: entry.created_at,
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
      ...(row.source_json === null ? {} : { source: JSON.parse(row.source_json) }),
      ...(this.pinnedIds.has(row.id) ? { pinned: true } : {}),
    };
  }

  _snapshot() {
    return this.db
      .prepare('SELECT id FROM conversations ORDER BY rowid')
      .all()
      .map((row) => this._conversation(row.id));
  }

  _validateStoredConversation(conversation) {
    validateImportInput({
      migrationId: 'stored-check',
      conversations: [
        {
          id: conversation.id,
          projectId: conversation.projectId,
          title: conversation.title,
          messages: [],
          ...(conversation.source !== undefined ? { source: conversation.source } : {}),
        },
      ],
    });
    // Persisted history can exceed a single migration's 2000-message request limit.
    for (const message of conversation.messages)
      validateImportInput({
        migrationId: 'stored-check',
        conversations: [
          {
            id: conversation.id,
            projectId: conversation.projectId,
            title: conversation.title,
            messages: [
              {
                id: message.id,
                role: message.role,
                text: message.text,
                ...(message.attachments ? { attachments: message.attachments } : {}),
              },
            ],
          },
        ],
      });
    const validTime = (value) =>
      typeof value === 'string' &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString() === value;
    if (
      !validTime(conversation.createdAt) ||
      !validTime(conversation.updatedAt) ||
      conversation.messages.some(
        (entry) =>
          !validTime(entry.createdAt) ||
          !validTime(entry.updatedAt) ||
          !['completed', 'sending', 'failed'].includes(entry.status) ||
          !['message', 'receipt', 'legacy'].includes(entry.kind),
      )
    )
      throw new Error('invalid stored timestamps or message state');
  }

  listConversations() {
    return this._serialize(async () => {
      await this._requireProjects([]);
      return { schemaVersion: CHAT_SCHEMA_VERSION, conversations: this._snapshot() };
    });
  }

  getConversation(id) {
    return this._serialize(async () => {
      validateChatId(id, 'conversation.id');
      await this._requireProjects([]);
      return { conversation: this._conversation(id) };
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
            ? (input.text.trim() || `附件记录：${input.attachments.join('、')}`).slice(0, 15)
            : conversation.title;
        this.db
          .prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?')
          .run(nextTitle, timestamp, conversationId);
        return { conversation: this._conversation(conversationId), replayed: false };
      });
    });
  }

  appendUserMessage(conversationId, payload) {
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
        const nextTitle =
          firstUser && conversation.title === DEFAULT_CONVERSATION_TITLE
            ? (input.text.trim() || `附件记录：${input.attachments.join('、')}`).slice(0, 15)
            : conversation.title;
        this.db
          .prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?')
          .run(nextTitle, timestamp, conversationId);
        return { conversation: this._conversation(conversationId), replayed: false };
      });
    });
  }

  appendAssistantMessage(conversationId, { text, status = 'completed', toolSteps } = {}) {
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
        if (Array.isArray(toolSteps) && toolSteps.length) {
          const clean = toolSteps.slice(0, 32).map((step) => ({
            name: String(step?.name ?? 'tool').slice(0, 128),
            status: ['succeeded', 'failed', 'denied', 'timeout'].includes(step?.status)
              ? step.status
              : 'failed',
            durationMs: Number.isFinite(step?.durationMs) ? Math.round(step.durationMs) : 0,
            summary: String(step?.summary ?? '').slice(0, 300),
          }));
          this.db
            .prepare(
              'INSERT INTO chat_metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
            )
            .run(`tool_steps:${id}`, JSON.stringify(clean));
        }
        this.db
          .prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
          .run(timestamp, conversationId);
        return { conversation: this._conversation(conversationId), replayed: false };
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
    source.messages.forEach((message, index) => {
      this._insertMessage(
        id,
        {
          id: `message-${randomUUID()}`,
          role: message.role,
          text: message.text,
          attachments: message.attachments ?? [],
        },
        index,
        message.kind,
        message.createdAt,
        message.status,
      );
    });
    this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(timestamp, id);
  }

  _deleteConversationRows(id) {
    for (const row of this.db.prepare('SELECT id FROM messages WHERE conversation_id = ?').all(id))
      this.db.prepare('DELETE FROM chat_metadata WHERE key = ?').run(`tool_steps:${row.id}`);
    this.db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id);
    this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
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
          return id;
        });
        if (!copies.length) {
          const id = `conversation-${randomUUID()}`;
          this._insertConversation({
            id,
            projectId: targetProjectId,
            title: DEFAULT_CONVERSATION_TITLE,
          });
          copies.push(id);
        }
        this._persistPinned();
        return { conversations: copies.map((id) => this._conversation(id)) };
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
