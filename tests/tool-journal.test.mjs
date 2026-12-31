import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { ToolJournal } from '../apps/core/tool-journal.mjs';
import { AppError } from '../apps/server/errors.mjs';

const APPLICATION_ID = 0x544a4e4c;
const claim = (overrides = {}) => ({
  callId: 'call-one',
  sessionId: 'session-one',
  projectId: 'project-one',
  fingerprint: 'fingerprint-one',
  source: 'mcp',
  name: 'fixture-tool',
  ...overrides,
});
const error = (status, code) => (failure) => {
  assert.ok(failure instanceof AppError);
  assert.equal(failure.status, status);
  assert.equal(failure.code, code);
  return true;
};

async function fixture(t, { boot = true, ...options } = {}) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'm-aigent-tool-journal-'));
  const dataDirectory = path.join(temporary, 'data');
  await mkdir(dataDirectory, { mode: 0o750 });
  const journals = new Set();
  const f = {
    temporary,
    dataDirectory,
    dataMode: (await lstat(dataDirectory)).mode & 0o777,
    databasePath: path.join(dataDirectory, options.filename ?? 'tool-calls.sqlite'),
    make(overrides = {}, Class = ToolJournal) {
      const journal = new Class({ dataDirectory, ...options, ...overrides });
      journals.add(journal);
      return journal;
    },
    async boot(overrides = {}) {
      const journal = f.make(overrides);
      await journal.initialize();
      f.journal = journal;
      return journal;
    },
  };
  t.after(async () => {
    for (const journal of journals) await journal.close();
    await rm(temporary, { recursive: true, force: true });
  });
  if (boot) await f.boot();
  return f;
}

function inspect(filename, action, { readOnly = true } = {}) {
  const db = new DatabaseSync(filename, { readOnly });
  try {
    return action(db);
  } finally {
    db.close();
  }
}

async function invalidPreserves(f) {
  const before = await readFile(f.databasePath);
  const stat = await lstat(f.databasePath);
  const directory = await readdir(f.dataDirectory);
  const journal = f.make();
  await assert.rejects(journal.initialize(), error(500, 'TOOL_JOURNAL_INVALID'));
  assert.deepEqual(await readFile(f.databasePath), before);
  assert.equal((await lstat(f.databasePath)).ino, stat.ino);
  assert.deepEqual(await readdir(f.dataDirectory), directory);
  assert.equal(journal.db, null);
  assert.equal(journal.fileFd, null);
  assert.equal(journal.dataFd, null);
  await journal.close();
  await journal.close();
  await assert.rejects(journal.initialize(), error(503, 'TOOL_JOURNAL_CLOSED'));
}

test('initialize/claim expose only the fixed public record and retain private schema identity', async (t) => {
  const f = await fixture(t, { filename: 'custom-tools.sqlite' });
  const j = f.journal;
  const initial = j.claim(claim());
  assert.equal(initial.created, true);
  assert.deepEqual(Object.keys(initial.record).sort(), [
    'callId',
    'createdAt',
    'name',
    'projectId',
    'sessionId',
    'source',
    'state',
    'updatedAt',
  ]);
  assert.deepEqual(initial.record, {
    callId: 'call-one',
    sessionId: 'session-one',
    projectId: 'project-one',
    source: 'mcp',
    name: 'fixture-tool',
    state: 'queued',
    createdAt: initial.record.createdAt,
    updatedAt: initial.record.createdAt,
  });
  assert.equal(new Date(initial.record.createdAt).toISOString(), initial.record.createdAt);
  assert.equal(await j.initialize(), j);
  assert.equal(j.get('call-one').state, 'queued', 'repeated initialize is not a restart');
  assert.deepEqual(j.claim(claim()), { created: false, record: initial.record });
  assert.deepEqual(j.get('call-one'), initial.record);
  initial.record.state = 'succeeded';
  assert.equal(j.get('call-one').state, 'queued', 'records are detached snapshots');
  inspect(f.databasePath, (db) => {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(db.prepare('PRAGMA application_id').get().application_id, APPLICATION_ID);
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    assert.deepEqual(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
        .all()
        .map((r) => r.name),
      ['tool_calls'],
    );
  });
  assert.equal((await lstat(f.databasePath)).mode & 0o777, 0o600);
  assert.equal(
    (await lstat(f.dataDirectory)).mode & 0o777,
    f.dataMode,
    'existing directory mode is unchanged',
  );
});

test('claim atomically deduplicates and conflicts on each fingerprint/context field', async (t) => {
  const f = await fixture(t);
  const j = f.journal;
  const initial = j.claim(claim());
  for (const field of ['fingerprint', 'sessionId', 'projectId', 'source', 'name']) {
    assert.throws(
      () => j.claim(claim({ [field]: `different-${field}` })),
      error(409, 'TOOL_CALL_CONFLICT'),
    );
    assert.deepEqual(j.get('call-one'), initial.record);
  }
  const finished = j.update('call-one', { state: 'succeeded' });
  assert.deepEqual(j.claim(claim()), { created: false, record: finished });
  assert.equal(
    inspect(f.databasePath, (db) => db.prepare('SELECT count(*) AS n FROM tool_calls').get().n),
    1,
  );
  const sqlId = "call'); DROP TABLE tool_calls; --";
  assert.equal(j.claim(claim({ callId: sqlId })).created, true);
  assert.equal(j.get(sqlId).callId, sqlId);
  assert.equal(j.get('call-one').state, 'succeeded');
});

test('get/update missing records, state validation, and machine-only error codes', async (t) => {
  const f = await fixture(t);
  const j = f.journal;
  assert.throws(() => j.get('missing'), error(404, 'TOOL_CALL_NOT_FOUND'));
  assert.throws(() => j.update('missing', { state: 'failed' }), error(404, 'TOOL_CALL_NOT_FOUND'));
  for (const field of ['callId', 'sessionId', 'projectId', 'fingerprint', 'source', 'name']) {
    for (const value of ['', 'nul\0byte', '\ud800']) {
      assert.throws(() => j.claim(claim({ [field]: value })), error(400, 'TOOL_CALL_INVALID'));
    }
  }
  j.claim(claim());
  for (const state of [
    'waiting_input',
    'running',
    'outcome_unknown',
    'cancelled',
    'succeeded',
    'queued',
  ]) {
    assert.equal(j.update('call-one', { state }).state, state);
  }
  const failed = j.update('call-one', { state: 'failed', errorCode: 'MCP_TRANSPORT_CLOSED' });
  assert.equal(failed.errorCode, 'MCP_TRANSPORT_CLOSED');
  assert.equal(failed.createdAt, j.get('call-one').createdAt);
  assert.ok(failed.updatedAt >= failed.createdAt);
  assert.throws(() => j.update('call-one', { state: 'invalid' }), error(400, 'TOOL_CALL_INVALID'));
  assert.throws(
    () => j.update('call-one', { state: 'failed', errorCode: 'Bearer very-secret-value' }),
    error(400, 'TOOL_CALL_INVALID'),
  );
  assert.throws(() => j.get(''), error(400, 'TOOL_CALL_INVALID'));
  assert.throws(() => j.claim(null), error(400, 'TOOL_CALL_INVALID'));
  assert.throws(() => j.update('call-one', null), error(400, 'TOOL_CALL_INVALID'));
  const cleared = j.update('call-one', { state: 'succeeded' });
  assert.equal(
    Object.hasOwn(cleared, 'errorCode'),
    false,
    'omitting errorCode clears the previous code',
  );
});

test('restart marks queued/running unknown, preserving terminal and waiting_input records', async (t) => {
  const f = await fixture(t);
  const originals = new Map();
  for (const state of [
    'queued',
    'running',
    'succeeded',
    'failed',
    'cancelled',
    'outcome_unknown',
    'waiting_input',
  ]) {
    const callId = `call-${state}`;
    f.journal.claim(claim({ callId }));
    originals.set(
      callId,
      f.journal.update(callId, {
        state,
        ...(state === 'failed' ? { errorCode: 'TOOL_FAILED' } : {}),
      }),
    );
  }
  await f.journal.close();
  const restarted = await f.boot();
  for (const [callId, original] of originals) {
    const current = restarted.get(callId);
    if (original.state === 'queued' || original.state === 'running') {
      assert.equal(current.state, 'outcome_unknown');
      assert.equal(current.createdAt, original.createdAt);
      assert.ok(current.updatedAt >= original.updatedAt);
    } else {
      assert.deepEqual(current, original);
    }
    assert.deepEqual(restarted.claim(claim({ callId })), { created: false, record: current });
  }
  await restarted.close();
  const secondRestart = await f.boot();
  assert.equal(secondRestart.claim(claim({ callId: 'call-running' })).created, false);
  assert.equal(secondRestart.get('call-running').state, 'outcome_unknown');
});

test('a process that loses its response leaves a durable claim and never receives a fresh claim', async (t) => {
  const f = await fixture(t, { boot: false });
  const moduleUrl = new URL('../apps/core/tool-journal.mjs', import.meta.url).href;
  const script = `
    import { ToolJournal } from ${JSON.stringify(moduleUrl)};
    const journal = new ToolJournal({ dataDirectory: ${JSON.stringify(f.dataDirectory)} });
    await journal.initialize();
    journal.claim(${JSON.stringify(claim())});
    journal.update('call-one', { state: 'running' });
    process.exit(0);
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  const restarted = await f.boot();
  assert.equal(restarted.get('call-one').state, 'outcome_unknown');
  assert.equal(restarted.claim(claim()).created, false);
});

test('only index/status persist; parameters, skills, requestState, credentials, raw results stay absent', async (t) => {
  const f = await fixture(t);
  const secrets = [
    'sensitive-arguments-20fc',
    'sensitive-skill-body-5f32',
    'sensitive-request-state-d13a',
    'sensitive-credential-ba89',
    'sensitive-raw-result-e60f',
    'sensitive-fingerprint-text-4c31',
    'sensitive-error-message-83be',
  ];
  const input = claim({
    fingerprint: secrets[5],
    parameters: { command: secrets[0] },
    skillBody: secrets[1],
    requestState: { request: secrets[2] },
    credentials: { token: secrets[3] },
    result: secrets[4],
  });
  input.circular = input;
  Object.defineProperty(input, 'arguments', {
    get() {
      throw new Error('journal must not read payload fields');
    },
  });
  const result = f.journal.claim(input);
  f.journal.update('call-one', {
    state: 'failed',
    errorCode: 'TOOL_FAILED',
    error: { message: secrets[6] },
    requestState: { request: secrets[2] },
    result: secrets[4],
  });
  for (const secret of secrets) {
    assert.equal(JSON.stringify(result).includes(secret), false);
    assert.equal(JSON.stringify(f.journal.get('call-one')).includes(secret), false);
  }
  inspect(f.databasePath, (db) => {
    const row = db.prepare('SELECT * FROM tool_calls').get();
    assert.deepEqual(Object.keys(row).sort(), [
      'call_id',
      'created_at',
      'detail',
      'error_code',
      'fingerprint',
      'name',
      'project_id',
      'session_id',
      'source',
      'state',
      'updated_at',
    ]);
    assert.equal(row.fingerprint, createHash('sha256').update(secrets[5]).digest('hex'));
  });
  await f.journal.close();
  for (const filename of await readdir(f.dataDirectory)) {
    const bytes = await readFile(path.join(f.dataDirectory, filename));
    for (const secret of secrets) assert.equal(bytes.includes(Buffer.from(secret)), false);
  }
});

test('capacity never prunes unknown or terminal claims, including after a smaller-capacity restart', async (t) => {
  const f = await fixture(t, { maxRecords: 2 });
  f.journal.claim(claim());
  f.journal.update('call-one', { state: 'outcome_unknown' });
  const second = claim({ callId: 'call-two' });
  f.journal.claim(second);
  f.journal.update('call-two', { state: 'succeeded' });
  assert.throws(
    () => f.journal.claim(claim({ callId: 'call-three' })),
    error(503, 'TOOL_JOURNAL_CAPACITY'),
  );
  assert.equal(f.journal.claim(claim()).created, false);
  assert.equal(f.journal.claim(second).created, false);
  assert.throws(
    () => f.journal.claim(claim({ fingerprint: 'changed' })),
    error(409, 'TOOL_CALL_CONFLICT'),
  );
  await f.journal.close();
  const restarted = await f.boot({ maxRecords: 1 });
  assert.equal(restarted.get('call-one').state, 'outcome_unknown');
  assert.equal(restarted.get('call-two').state, 'succeeded');
  assert.equal(restarted.claim(claim()).created, false);
  assert.throws(
    () => restarted.claim(claim({ callId: 'call-three' })),
    error(503, 'TOOL_JOURNAL_CAPACITY'),
  );
  assert.throws(() => restarted.get('call-three'), error(404, 'TOOL_CALL_NOT_FOUND'));
});

test('maxRecords zero blocks new IDs without creating a claim', async (t) => {
  const f = await fixture(t, { maxRecords: 0 });
  assert.throws(() => f.journal.claim(claim()), error(503, 'TOOL_JOURNAL_CAPACITY'));
  assert.throws(() => f.journal.get('call-one'), error(404, 'TOOL_CALL_NOT_FOUND'));
});

test('existing zero-byte, corrupt, unversioned, wrong-version, foreign, and wrong-schema files are preserved', async (t) => {
  const cases = [
    ['zero-byte', async (f) => writeFile(f.databasePath, '')],
    ['corrupt', async (f) => writeFile(f.databasePath, Buffer.from('not sqlite\0keep-original'))],
    [
      'unversioned',
      async (f) =>
        inspect(f.databasePath, (db) => db.exec('CREATE TABLE unrelated (secret TEXT);'), {
          readOnly: false,
        }),
    ],
    [
      'wrong-version',
      async (f) => {
        await (await f.boot()).close();
        inspect(f.databasePath, (db) => db.exec('PRAGMA user_version = 3;'), { readOnly: false });
      },
    ],
    [
      'wrong-application-id',
      async (f) => {
        await (await f.boot()).close();
        inspect(f.databasePath, (db) => db.exec('PRAGMA application_id = 123;'), {
          readOnly: false,
        });
      },
    ],
    [
      'missing-application-id',
      async (f) => {
        await (await f.boot()).close();
        inspect(f.databasePath, (db) => db.exec('PRAGMA application_id = 0;'), { readOnly: false });
      },
    ],
    [
      'wrong-schema',
      async (f) => {
        await (await f.boot()).close();
        inspect(
          f.databasePath,
          (db) => db.exec('ALTER TABLE tool_calls ADD COLUMN raw_payload TEXT;'),
          { readOnly: false },
        );
      },
    ],
    [
      'extra-trigger',
      async (f) => {
        await (await f.boot()).close();
        inspect(
          f.databasePath,
          (db) =>
            db.exec('CREATE TRIGGER unexpected AFTER INSERT ON tool_calls BEGIN SELECT 1; END;'),
          { readOnly: false },
        );
      },
    ],
    [
      'invalid-record',
      async (f) => {
        const journal = await f.boot();
        journal.claim(claim());
        await journal.close();
        inspect(
          f.databasePath,
          (db) => db.exec("UPDATE tool_calls SET updated_at = 'not-a-date';"),
          { readOnly: false },
        );
      },
    ],
  ];
  for (const [name, setup] of cases) {
    await t.test(name, async (t) => {
      const f = await fixture(t, { boot: false });
      await setup(f);
      await invalidPreserves(f);
    });
  }
});

test('initialization requires an existing real directory, without creating or chmodding it', async (t) => {
  for (const kind of ['missing', 'regular-file', 'symbolic-directory']) {
    await t.test(kind, async (t) => {
      const f = await fixture(t, { boot: false });
      await rm(f.dataDirectory, { recursive: true });
      if (kind === 'regular-file') await writeFile(f.dataDirectory, 'preserve-directory-path-file');
      if (kind === 'symbolic-directory') {
        const outside = path.join(f.temporary, 'other-directory');
        await mkdir(outside);
        await symlink(outside, f.dataDirectory);
      }
      await assert.rejects(f.make().initialize(), error(500, 'TOOL_JOURNAL_INVALID'));
      if (kind === 'missing') await assert.rejects(lstat(f.dataDirectory), { code: 'ENOENT' });
      if (kind === 'regular-file')
        assert.equal(await readFile(f.dataDirectory, 'utf8'), 'preserve-directory-path-file');
      if (kind === 'symbolic-directory') assert.deepEqual(await readdir(f.dataDirectory), []);
    });
  }
});

test('database symlinks/hard links and sidecar symlinks are rejected without touching their targets', async (t) => {
  for (const kind of ['database-symlink', 'database-hardlink', '-journal', '-wal', '-shm']) {
    await t.test(kind, async (t) => {
      const f = await fixture(t, { boot: false });
      const outside = path.join(f.temporary, 'outside-original');
      const original = Buffer.from('preserve-linked-target');
      await writeFile(outside, original);
      if (kind === 'database-hardlink') {
        try {
          await link(outside, f.databasePath);
        } catch (error) {
          // Android app-data filesystem denies hard links outright
          // (device 3.7.1: EACCES) — the fixture cannot be built
          // there; the rejection path is covered where link works.
          if (['EACCES', 'EPERM', 'EXDEV', 'ENOTSUP'].includes(error?.code)) {
            t.skip(`hard link unsupported here (${error.code})`);
            return;
          }
          throw error;
        }
      }
      else
        await symlink(
          outside,
          kind === 'database-symlink' ? f.databasePath : `${f.databasePath}${kind}`,
        );
      await assert.rejects(f.make().initialize(), error(500, 'TOOL_JOURNAL_INVALID'));
      assert.deepEqual(await readFile(outside), original);
      if (kind.startsWith('-')) await assert.rejects(lstat(f.databasePath), { code: 'ENOENT' });
      else assert.deepEqual(await readFile(f.databasePath), original);
    });
  }
  await t.test('existing database sidecar', async (t) => {
    const f = await fixture(t);
    await f.journal.close();
    const original = await readFile(f.databasePath);
    const outside = path.join(f.temporary, 'outside-sidecar');
    await writeFile(outside, 'outside-sidecar-original');
    await symlink(outside, `${f.databasePath}-journal`);
    await invalidPreserves(f);
    assert.deepEqual(await readFile(f.databasePath), original);
    assert.equal(await readFile(outside, 'utf8'), 'outside-sidecar-original');
  });
});

test('a regular orphaned sidecar does not authorize initializing a new database', async (t) => {
  const f = await fixture(t, { boot: false });
  await writeFile(`${f.databasePath}-journal`, 'orphan-original');
  await assert.rejects(f.make().initialize(), error(500, 'TOOL_JOURNAL_INVALID'));
  assert.equal(await readFile(`${f.databasePath}-journal`, 'utf8'), 'orphan-original');
  await assert.rejects(lstat(f.databasePath), { code: 'ENOENT' });
});

test('live directory replacement prevents writes to a foreign replacement database', async (t) => {
  const f = await fixture(t);
  const original = f.journal;
  original.claim(claim());
  const moved = path.join(f.temporary, 'original-data');
  await rename(f.dataDirectory, moved);
  await mkdir(f.dataDirectory);
  const replacement = await f.boot();
  replacement.claim(claim({ callId: 'foreign-call' }));
  const before = await readFile(f.databasePath);
  assert.throws(
    () => original.claim(claim({ callId: 'new-call' })),
    error(500, 'TOOL_JOURNAL_CHANGED'),
  );
  assert.throws(
    () => original.update('call-one', { state: 'succeeded' }),
    error(500, 'TOOL_JOURNAL_CHANGED'),
  );
  assert.throws(() => original.get('call-one'), error(500, 'TOOL_JOURNAL_CHANGED'));
  await original.close();
  assert.deepEqual(await readFile(f.databasePath), before);
  assert.throws(() => replacement.get('call-one'), error(404, 'TOOL_CALL_NOT_FOUND'));
  inspect(path.join(moved, 'tool-calls.sqlite'), (db) => {
    assert.deepEqual(
      db
        .prepare('SELECT call_id, state FROM tool_calls')
        .all()
        .map((row) => ({ ...row })),
      [{ call_id: 'call-one', state: 'queued' }],
    );
  });
});

test('live database and sidecar replacements are detected before reading or writing', async (t) => {
  await t.test('database replaced with another real database', async (t) => {
    const f = await fixture(t);
    const original = f.journal;
    original.claim(claim());
    await rename(f.databasePath, path.join(f.dataDirectory, 'original.sqlite'));
    const replacement = await f.boot();
    replacement.claim(claim({ callId: 'foreign-call' }));
    const before = await readFile(f.databasePath);
    assert.throws(
      () => original.claim(claim({ callId: 'new-call' })),
      error(500, 'TOOL_JOURNAL_CHANGED'),
    );
    await original.close();
    assert.deepEqual(await readFile(f.databasePath), before);
    assert.equal(replacement.get('foreign-call').state, 'queued');
  });
  await t.test('database replaced with a symlink', async (t) => {
    const f = await fixture(t);
    await rename(f.databasePath, path.join(f.dataDirectory, 'original.sqlite'));
    const target = path.join(f.temporary, 'linked-target');
    await writeFile(target, 'preserve-live-target');
    await symlink(target, f.databasePath);
    assert.throws(() => f.journal.get('missing'), error(500, 'TOOL_JOURNAL_CHANGED'));
    await f.journal.close();
    assert.equal(await readFile(target, 'utf8'), 'preserve-live-target');
  });
  await t.test('journal sidecar replaced with a symlink', async (t) => {
    const f = await fixture(t);
    f.journal.claim(claim());
    const target = path.join(f.temporary, 'sidecar-target');
    await writeFile(target, 'preserve-live-sidecar');
    await symlink(target, `${f.databasePath}-wal`);
    assert.throws(
      () => f.journal.update('call-one', { state: 'running' }),
      error(500, 'TOOL_JOURNAL_CHANGED'),
    );
    await f.journal.close();
    assert.equal(await readFile(target, 'utf8'), 'preserve-live-sidecar');
  });
});

test('initialization failure removes only its own still-empty exclusively created file', async (t) => {
  class FailBeforeOpen extends ToolJournal {
    _assertPaths() {
      throw new Error('injected failure before opening sqlite');
    }
  }
  const f = await fixture(t, { boot: false });
  const own = f.make({}, FailBeforeOpen);
  await assert.rejects(own.initialize(), error(500, 'TOOL_JOURNAL_INVALID'));
  await assert.rejects(lstat(f.databasePath), { code: 'ENOENT' });
  assert.deepEqual(await readdir(f.dataDirectory), []);
  assert.equal(own.db, null);
  assert.equal(own.dataFd, null);
  assert.equal(own.fileFd, null);
  await writeFile(f.databasePath, '');
  const before = await lstat(f.databasePath);
  await assert.rejects(f.make({}, FailBeforeOpen).initialize(), error(500, 'TOOL_JOURNAL_INVALID'));
  assert.equal((await lstat(f.databasePath)).ino, before.ino);
  assert.equal((await readFile(f.databasePath)).length, 0);
});

test('failure cleanup preserves a zero-byte replacement with a different inode', async (t) => {
  class ReplaceBeforeOpen extends ToolJournal {
    _assertPaths() {
      renameSync(this.databasePath, `${this.databasePath}.original`);
      writeFileSync(this.databasePath, '');
      throw new Error('injected replacement during initialization');
    }
  }
  const f = await fixture(t, { boot: false });
  await assert.rejects(
    f.make({}, ReplaceBeforeOpen).initialize(),
    error(500, 'TOOL_JOURNAL_INVALID'),
  );
  const replacement = await lstat(f.databasePath);
  const original = await lstat(`${f.databasePath}.original`);
  assert.notEqual(replacement.ino, original.ino);
  assert.equal(replacement.size, 0);
  assert.equal(original.size, 0);
});

test('transaction failures roll back new claims and status updates without deleting other records', async (t) => {
  const f = await fixture(t);
  const j = f.journal;
  const original = j._assertPaths;
  const inject = () => {
    let calls = 0;
    j._assertPaths = function () {
      original.call(this);
      if (++calls === 3) throw new Error('injected precommit failure');
    };
  };
  inject();
  assert.throws(() => j.claim(claim()), error(500, 'TOOL_JOURNAL_FAILED'));
  j._assertPaths = original;
  assert.throws(() => j.get('call-one'), error(404, 'TOOL_CALL_NOT_FOUND'));
  assert.equal(j.claim(claim()).created, true);
  inject();
  assert.throws(
    () => j.update('call-one', { state: 'running' }),
    error(500, 'TOOL_JOURNAL_FAILED'),
  );
  j._assertPaths = original;
  assert.equal(j.get('call-one').state, 'queued');
  assert.equal(j.claim(claim()).created, false);
});

test('close is idempotent and operations on uninitialized/closed instances return service errors', async (t) => {
  const f = await fixture(t, { boot: false });
  const uninitialized = f.make();
  assert.throws(() => uninitialized.claim(claim()), error(503, 'TOOL_JOURNAL_NOT_READY'));
  assert.throws(() => uninitialized.get('call-one'), error(503, 'TOOL_JOURNAL_NOT_READY'));
  assert.throws(
    () => uninitialized.update('call-one', { state: 'running' }),
    error(503, 'TOOL_JOURNAL_NOT_READY'),
  );
  await Promise.all([uninitialized.close(), uninitialized.close()]);
  await assert.rejects(uninitialized.initialize(), error(503, 'TOOL_JOURNAL_CLOSED'));
  const initialized = await f.boot();
  initialized.claim(claim());
  await Promise.all([initialized.close(), initialized.close(), initialized.close()]);
  await initialized.close();
  assert.throws(() => initialized.claim(claim()), error(503, 'TOOL_JOURNAL_CLOSED'));
  assert.throws(() => initialized.get('call-one'), error(503, 'TOOL_JOURNAL_CLOSED'));
  assert.throws(
    () => initialized.update('call-one', { state: 'running' }),
    error(503, 'TOOL_JOURNAL_CLOSED'),
  );
  await assert.rejects(initialized.initialize(), error(503, 'TOOL_JOURNAL_CLOSED'));
});

test('invalid filenames/options never create files outside the configured directory', async (t) => {
  const f = await fixture(t, { boot: false });
  for (const filename of [
    '',
    '.',
    '..',
    '../escape.sqlite',
    '/absolute.sqlite',
    'nested/file',
    'nested\\file',
    'null\0byte',
  ]) {
    assert.throws(() => f.make({ filename }), error(400, 'TOOL_JOURNAL_CONFIG_INVALID'));
  }
  for (const maxRecords of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '1']) {
    assert.throws(() => f.make({ maxRecords }), error(400, 'TOOL_JOURNAL_CONFIG_INVALID'));
  }
  assert.throws(() => new ToolJournal(), error(400, 'TOOL_JOURNAL_CONFIG_INVALID'));
  assert.deepEqual(await readdir(f.dataDirectory), []);
});
