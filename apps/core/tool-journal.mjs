import {
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { AppError } from '../server/errors.mjs';

const SCHEMA_VERSION = 2;
const APPLICATION_ID = 0x544a4e4c; // TJNL
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const DIRECTORY = constants.O_DIRECTORY ?? 0;
const STATES = new Set([
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'outcome_unknown',
  'waiting_input',
]);
const TABLE_SCHEMA = `CREATE TABLE tool_calls (
  call_id TEXT PRIMARY KEY NOT NULL,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  source TEXT NOT NULL,
  name TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'outcome_unknown', 'waiting_input')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  error_code TEXT,
  detail TEXT
) STRICT`;
// v1 (pre-3.7.6) had no detail column: a late gate failure was
// recorded as bare state+error_code, output lost. v2 adds a
// bounded detail tail; existing v1 databases migrate in place.
const TABLE_SCHEMA_V1 = TABLE_SCHEMA.replace(',\n  detail TEXT', '');
// Whitespace-insensitive around punctuation too: ALTER TABLE
// rewrites the stored CREATE text with different spacing than
// a fresh v2 create, and both must validate as the same schema.
const normalizeSchema = (value) =>
  value.replace(/\s+/g, ' ').replace(/\s*([(),])\s*/g, '$1').trim();
const identity = (stat) => `${stat.dev}:${stat.ino}`;
const fingerprintHash = (value) => createHash('sha256').update(value).digest('hex');
const isText = (value) =>
  typeof value === 'string' && value.length > 0 && value.isWellFormed() && !value.includes('\0');
const isErrorCode = (value) =>
  typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(value);
const isTimestamp = (value) => {
  if (typeof value !== 'string') return false;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) && time.toISOString() === value;
};
const exists = (filename) => {
  try {
    return lstatSync(filename, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};
const invalid = (cause) =>
  new AppError(
    500,
    'TOOL_JOURNAL_INVALID',
    '工具调用日志损坏、结构异常或路径异常；已有文件已保留，请检查后重启服务。',
    {},
    { cause },
  );
const invalidInput = () => new AppError(400, 'TOOL_CALL_INVALID', '工具调用日志字段格式错误。');
const notFound = () => new AppError(404, 'TOOL_CALL_NOT_FOUND', '未找到该工具调用记录。');

function publicRecord(row) {
  return {
    callId: row.call_id,
    sessionId: row.session_id,
    projectId: row.project_id,
    source: row.source,
    name: row.name,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.error_code === null ? {} : { errorCode: row.error_code }),
    ...(row.detail ? { detail: row.detail } : {}),
  };
}

/**
 * Durable deduplication/status boundary, not a tool executor or a result cache.
 * Use one service instance per database. A claim is durable before its caller runs
 * the tool; an existing claim never grants permission to execute it again.
 * Linux dirfd anchoring and inode checks narrow replacement races, rather than
 * promising a race-free filesystem boundary on every platform.
 */
export class ToolJournal {
  constructor({ dataDirectory, filename = 'tool-calls.sqlite', maxRecords = 10000 } = {}) {
    if (
      !isText(dataDirectory) ||
      !isText(filename) ||
      filename === '.' ||
      filename === '..' ||
      /[/\\]/.test(filename) ||
      !Number.isSafeInteger(maxRecords) ||
      maxRecords < 0
    )
      throw new AppError(400, 'TOOL_JOURNAL_CONFIG_INVALID', '工具调用日志配置格式错误。');
    this.configuredData = path.resolve(dataDirectory);
    this.filename = filename;
    this.maxRecords = maxRecords;
    this.db = null;
    this.dataFd = null;
    this.fileFd = null;
    this.closed = false;
    this.createdFile = false;
  }

  async initialize() {
    if (this.closed) throw new AppError(503, 'TOOL_JOURNAL_CLOSED', '工具调用日志已关闭。');
    if (this.db) return this._run(() => this);
    try {
      // The service owns directory creation. In particular, do not mkdir through
      // a missing/replaced/symbolic data path here.
      const data = lstatSync(this.configuredData, { bigint: true });
      if (!data.isDirectory() || data.isSymbolicLink()) throw new Error('invalid data directory');
      this.dataDirectory = realpathSync(this.configuredData);
      this.dataIdentity = identity(data);
      this.dataFd = openSync(this.dataDirectory, constants.O_RDONLY | DIRECTORY | NOFOLLOW);
      if (identity(fstatSync(this.dataFd, { bigint: true })) !== this.dataIdentity)
        throw new Error('data directory changed during open');
      this.databasePath = path.join(this.dataDirectory, this.filename);
      const filename = this._anchoredPath(this.filename);
      const before = exists(filename);
      if (before && (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n))
        throw new Error('database must be a regular private file');
      this._checkSidecars(!before);
      // Only a successful O_EXCL creation authorizes schema initialization.
      this.fileFd = openSync(
        filename,
        constants.O_RDWR | NOFOLLOW | (before ? 0 : constants.O_CREAT | constants.O_EXCL),
        0o600,
      );
      this.createdFile = !before;
      const opened = fstatSync(this.fileFd, { bigint: true });
      this.fileIdentity = identity(opened);
      if (
        !opened.isFile() ||
        opened.nlink !== 1n ||
        (before && identity(before) !== this.fileIdentity) ||
        (before ? opened.size === 0n : opened.size !== 0n)
      )
        throw new Error('database is empty, replaced, or not a private regular file');
      this._assertPaths();
      const options = {
        enableForeignKeyConstraints: true,
        enableDoubleQuotedStringLiterals: false,
        allowExtension: false,
        timeout: 5000,
      };
      if (before) {
        // Inspect existing bytes read-only first: opening a foreign/corrupt file
        // must not initialize it or run writable crash recovery against it.
        this.db = new DatabaseSync(filename, { ...options, readOnly: true });
        this._validateDatabase();
        this._assertPaths();
        this.db.close();
        this.db = null;
      }
      this._assertPaths();
      this.db = new DatabaseSync(filename, options);
      if (before) this._validateDatabase();
      this.db.exec(
        'PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;',
      );
      if (before && this.db.prepare('PRAGMA user_version').get().user_version === 1) {
        this._transaction(() => {
          this.db.exec('ALTER TABLE tool_calls ADD COLUMN detail TEXT;');
          this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
        });
        this._validateDatabase();
      }
      if (!before) {
        if (
          this.db.prepare('PRAGMA user_version').get().user_version !== 0 ||
          this.db.prepare('PRAGMA application_id').get().application_id !== 0 ||
          this.db.prepare('SELECT name FROM sqlite_schema').all().length !== 0
        )
          throw new Error('new database changed before initialization');
        this.db.exec('PRAGMA journal_mode = DELETE;');
        this._transaction(() => {
          this.db.exec(`${TABLE_SCHEMA};`);
          this.db.exec(
            `PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${SCHEMA_VERSION};`,
          );
        });
        fsyncSync(this.dataFd);
      }
      this._transaction(() => {
        const timestamp = new Date().toISOString();
        this.db
          .prepare(
            `UPDATE tool_calls SET state = 'outcome_unknown',
             updated_at = CASE WHEN updated_at > ? THEN updated_at ELSE ? END
             WHERE state IN ('queued', 'running')`,
          )
          .run(timestamp, timestamp);
      });
      this._assertPaths();
      return this;
    } catch (error) {
      this.closed = true;
      if (this.db) {
        try {
          this.db.close();
        } catch {
          /* preserve the initialization error */
        }
        this.db = null;
      }
      this._removeOwnEmptyFile();
      this._closeHandles();
      throw invalid(error);
    }
  }

  _anchoredPath(name) {
    return path.join(
      process.platform === 'linux' ? `/proc/self/fd/${this.dataFd}` : this.dataDirectory,
      name,
    );
  }

  _checkSidecars(rejectExisting = false) {
    for (const suffix of ['-journal', '-wal', '-shm']) {
      const sidecar = exists(this._anchoredPath(`${this.filename}${suffix}`));
      if (
        sidecar &&
        (rejectExisting || !sidecar.isFile() || sidecar.isSymbolicLink() || sidecar.nlink !== 1n)
      )
        throw new Error('database sidecar is unexpected or not a private regular file');
    }
  }

  _assertPaths() {
    try {
      const configured = lstatSync(this.configuredData, { bigint: true });
      const data = lstatSync(this.dataDirectory, { bigint: true });
      if (
        !configured.isDirectory() ||
        configured.isSymbolicLink() ||
        identity(configured) !== this.dataIdentity ||
        !data.isDirectory() ||
        data.isSymbolicLink() ||
        identity(data) !== this.dataIdentity ||
        realpathSync(this.configuredData) !== this.dataDirectory ||
        identity(fstatSync(this.dataFd, { bigint: true })) !== this.dataIdentity
      )
        throw new Error('data directory identity changed');
      const file = lstatSync(this._anchoredPath(this.filename), { bigint: true });
      if (
        !file.isFile() ||
        file.isSymbolicLink() ||
        file.nlink !== 1n ||
        identity(file) !== this.fileIdentity ||
        realpathSync(this.databasePath) !== this.databasePath ||
        identity(fstatSync(this.fileFd, { bigint: true })) !== this.fileIdentity
      )
        throw new Error('database identity changed');
      this._checkSidecars();
    } catch (error) {
      throw new AppError(
        500,
        'TOOL_JOURNAL_CHANGED',
        '工具调用日志或数据目录已变更；本次调用结果未确认，请保留调用 ID 核对。',
        {},
        { cause: error },
      );
    }
  }

  _validateDatabase() {
    this.db.exec('PRAGMA trusted_schema = OFF;');
    const userVersion = this.db.prepare('PRAGMA user_version').get().user_version;
    if (
      ![1, SCHEMA_VERSION].includes(userVersion) ||
      this.db.prepare('PRAGMA application_id').get().application_id !== APPLICATION_ID
    )
      throw new Error('unsupported database identity or schema version');
    const schema = this.db
      .prepare("SELECT type, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
      .all();
    const expected = userVersion === 1 ? TABLE_SCHEMA_V1 : TABLE_SCHEMA;
    if (
      schema.length !== 1 ||
      schema[0].type !== 'table' ||
      normalizeSchema(schema[0].sql ?? '') !== normalizeSchema(expected)
    )
      throw new Error('database schema does not match version');
    if (this.db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok')
      throw new Error('database quick_check failed');
    for (const row of this.db.prepare('SELECT * FROM tool_calls').iterate()) {
      if (
        ![row.call_id, row.session_id, row.project_id, row.source, row.name].every(isText) ||
        !/^[a-f0-9]{64}$/.test(row.fingerprint) ||
        !STATES.has(row.state) ||
        !isTimestamp(row.created_at) ||
        !isTimestamp(row.updated_at) ||
        row.updated_at < row.created_at ||
        (row.error_code !== null && !isErrorCode(row.error_code)) ||
        (row.detail !== undefined && row.detail !== null &&
          (typeof row.detail !== 'string' || row.detail.length > 4000))
      )
        throw new Error('invalid persisted tool call record');
    }
  }

  _transaction(action) {
    this._assertPaths();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this._assertPaths();
      this.db.exec('COMMIT');
      this._assertPaths();
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* preserve the original error, including uncertain commit failures */
      }
      throw error;
    }
  }

  _run(action) {
    if (this.closed) throw new AppError(503, 'TOOL_JOURNAL_CLOSED', '工具调用日志已关闭。');
    if (!this.db) throw new AppError(503, 'TOOL_JOURNAL_NOT_READY', '工具调用日志尚未初始化。');
    try {
      this._assertPaths();
      return action();
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        500,
        'TOOL_JOURNAL_FAILED',
        '工具调用日志读写失败；请保留调用 ID 核对结果并检查存储状态。',
        {},
        { cause: error },
      );
    }
  }

  claim(input) {
    return this._run(() => {
      if (
        !input ||
        typeof input !== 'object' ||
        !['callId', 'sessionId', 'projectId', 'fingerprint', 'source', 'name'].every((key) =>
          isText(input[key]),
        )
      )
        throw invalidInput();
      // Never stringify input: it may contain arguments, credentials, or results.
      const { callId, sessionId, projectId, source, name } = input;
      const fingerprint = fingerprintHash(input.fingerprint);
      return this._transaction(() => {
        const previous = this.db.prepare('SELECT * FROM tool_calls WHERE call_id = ?').get(callId);
        if (previous) {
          if (
            previous.fingerprint !== fingerprint ||
            previous.session_id !== sessionId ||
            previous.project_id !== projectId ||
            previous.source !== source ||
            previous.name !== name
          )
            throw new AppError(
              409,
              'TOOL_CALL_CONFLICT',
              '工具调用 ID 与已登记的调用指纹或上下文冲突。',
            );
          return { created: false, record: publicRecord(previous) };
        }
        if (
          this.db.prepare('SELECT count(*) AS count FROM tool_calls').get().count >= this.maxRecords
        )
          throw new AppError(
            503,
            'TOOL_JOURNAL_CAPACITY',
            '工具调用日志容量已满；已有去重记录已保留，请检查后处理。',
          );
        const timestamp = new Date().toISOString();
        this.db
          .prepare(
            `INSERT INTO tool_calls
             (call_id, session_id, project_id, fingerprint, source, name, state, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
          )
          .run(callId, sessionId, projectId, fingerprint, source, name, timestamp, timestamp);
        return {
          created: true,
          record: publicRecord(
            this.db.prepare('SELECT * FROM tool_calls WHERE call_id = ?').get(callId),
          ),
        };
      });
    });
  }

  update(callId, patch) {
    return this._run(() => {
      if (
        !isText(callId) ||
        !patch ||
        typeof patch !== 'object' ||
        !STATES.has(patch.state) ||
        (patch.errorCode !== undefined && !isErrorCode(patch.errorCode)) ||
        (patch.detail !== undefined &&
          patch.detail !== null &&
          (typeof patch.detail !== 'string' || patch.detail.length > 4000))
      )
        throw invalidInput();
      return this._transaction(() => {
        const previous = this.db.prepare('SELECT * FROM tool_calls WHERE call_id = ?').get(callId);
        if (!previous) throw notFound();
        const timestamp = new Date(
          Math.max(Date.now(), Date.parse(previous.updated_at)),
        ).toISOString();
        this.db
          .prepare(
            'UPDATE tool_calls SET state = ?, updated_at = ?, error_code = ?, detail = ? WHERE call_id = ?',
          )
          .run(patch.state, timestamp, patch.errorCode ?? null, patch.detail ?? null, callId);
        return publicRecord(
          this.db.prepare('SELECT * FROM tool_calls WHERE call_id = ?').get(callId),
        );
      });
    });
  }

  get(callId) {
    return this._run(() => {
      if (!isText(callId)) throw invalidInput();
      const row = this.db.prepare('SELECT * FROM tool_calls WHERE call_id = ?').get(callId);
      if (!row) throw notFound();
      return publicRecord(row);
    });
  }

  _removeOwnEmptyFile() {
    if (!this.createdFile || this.fileFd === null || this.dataFd === null) return;
    try {
      const opened = fstatSync(this.fileFd, { bigint: true });
      const filename = this._anchoredPath(this.filename);
      const current = exists(filename);
      if (
        current?.isFile() &&
        !current.isSymbolicLink() &&
        current.nlink === 1n &&
        current.size === 0n &&
        opened.size === 0n &&
        identity(current) === identity(opened)
      ) {
        unlinkSync(filename);
        fsyncSync(this.dataFd);
      }
    } catch {
      /* best effort only; never remove a replacement or an existing file */
    }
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

  async close() {
    if (this.closed && !this.db && this.fileFd === null && this.dataFd === null) return;
    this.closed = true;
    const failure = this._closeHandles();
    if (failure)
      throw new AppError(
        500,
        'TOOL_JOURNAL_FAILED',
        '工具调用日志关闭失败。',
        {},
        { cause: failure },
      );
  }
}
