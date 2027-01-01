import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile, chmod, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { AppError } from '../server/errors.mjs';
import { APP_VERSION } from './version.mjs';

// Connector framework (3.5.8): the uniform layer for external
// services. The framework owns registration, credentials, the
// per-connector switch and tool exposure; a concrete connector
// only owns its API. GitHub is the first connector (self-repair
// source push); mail/calendar/drive later just add a declaration
// plus tool definitions here, no foundation changes.
//
// Credential semantics follow the Secure Vault model: values live
// only in a private local file (0600), the public view never
// echoes them, the AI only ever sees "configured or not", and the
// real value is injected at call time inside this module — never
// in logs, conversation, tool arguments or pushed source.

const STORE_FILE = 'connectors.json';
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const failure = (status, code, message, details) => new AppError(status, code, message, details);

/**
 * Connector declarations. credentialFields/configFields drive the
 * settings UI; tools carry the risk grade the approval layer uses
 * (read = automatic, write = approval / full-permission semantics).
 */
export const CONNECTOR_DECLARATIONS = Object.freeze([
  Object.freeze({
    id: 'github',
    name: 'GitHub',
    description:
      '自修复源码直推 main：改完、测试过、直推仓库，用户拉取构建拿最新版。' +
      'token 建议只给目标仓库 contents 写权限。',
    credentialFields: Object.freeze([
      Object.freeze({ key: 'token', label: '访问 token', secret: true }),
    ]),
    configFields: Object.freeze([
      Object.freeze({ key: 'repo', label: '仓库（owner/name）', default: '2914508819/M-Aigent' }),
      Object.freeze({
        key: 'testGate',
        label: '测试门槛（auto 必跑 / skip 用户明确跳过）',
        default: 'auto',
      }),
    ]),
    tools: Object.freeze([
      Object.freeze({ name: 'github_status', label: 'GitHub 仓库状态', risk: 'read' }),
      Object.freeze({ name: 'github_push', label: '推送源码到 GitHub', risk: 'write' }),
    ]),
  }),
]);

const DECLARATION_BY_ID = new Map(CONNECTOR_DECLARATIONS.map((entry) => [entry.id, entry]));
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function defaultState(declaration) {
  return {
    enabled: false,
    config: Object.fromEntries(declaration.configFields.map((field) => [field.key, field.default])),
    credentials: {},
  };
}

export class ConnectorStore {
  #directory;
  #state = null;
  #queue = Promise.resolve();

  constructor(dataDirectory) {
    this.#directory = dataDirectory;
  }

  #serialize(task) {
    const next = this.#queue.then(task, task);
    this.#queue = next.catch(() => {});
    return next;
  }

  async #load() {
    if (this.#state) return this.#state;
    let parsed = null;
    try {
      parsed = JSON.parse(await readFile(path.join(this.#directory, STORE_FILE), 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT')
        throw failure(500, 'CONNECTORS_INVALID', '连接器存储文件损坏，请检查数据目录。');
    }
    const state = {};
    for (const declaration of CONNECTOR_DECLARATIONS) {
      const entry = defaultState(declaration);
      const raw = record(parsed?.connectors?.[declaration.id])
        ? parsed.connectors[declaration.id]
        : {};
      entry.enabled = raw.enabled === true;
      for (const field of declaration.configFields) {
        const value = raw.config?.[field.key];
        if (typeof value === 'string' && value && value.length <= 256)
          entry.config[field.key] = value;
      }
      for (const field of declaration.credentialFields) {
        const value = raw.credentials?.[field.key];
        if (typeof value === 'string' && value) entry.credentials[field.key] = value.slice(0, 1024);
      }
      state[declaration.id] = entry;
    }
    this.#state = state;
    return state;
  }

  async #persist(state) {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const target = path.join(this.#directory, STORE_FILE);
    const tmp = `${target}.tmp-${randomBytes(6).toString('hex')}`;
    try {
      await writeFile(tmp, `${JSON.stringify({ connectors: state }, null, 2)}\n`, { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, target);
      await chmod(target, 0o600);
    } catch {
      await rm(tmp, { force: true }).catch(() => {});
      throw failure(500, 'CONNECTORS_WRITE_FAILED', '连接器设置保存失败，请重试。');
    }
  }

  /** Public view: declarations + switch/config/configured flags. Never secret values. */
  async publicList() {
    const state = await this.#load();
    return CONNECTOR_DECLARATIONS.map((declaration) => {
      const entry = state[declaration.id];
      const configured = declaration.credentialFields.every((field) =>
        Boolean(entry.credentials[field.key]),
      );
      return {
        id: declaration.id,
        name: declaration.name,
        description: declaration.description,
        enabled: entry.enabled,
        configured,
        config: { ...entry.config },
        credentialFields: declaration.credentialFields.map((field) => ({
          key: field.key,
          label: field.label,
          secret: field.secret,
          configured: Boolean(entry.credentials[field.key]),
        })),
        configFields: declaration.configFields.map((field) => ({ ...field })),
        tools: declaration.tools.map((tool) => ({ ...tool })),
      };
    });
  }

  /** { enabled, configured } for catalog exposure decisions. */
  async gateState(id) {
    const state = await this.#load();
    const declaration = DECLARATION_BY_ID.get(id);
    const entry = state[id];
    return {
      enabled: entry?.enabled === true,
      configured: declaration
        ? declaration.credentialFields.every((field) => Boolean(entry.credentials[field.key]))
        : false,
    };
  }

  /**
   * User-side update only (settings UI). Patch per connector:
   * { enabled?, config?: {repo}, credentials?: {token: string|null} }.
   * Empty-string credential = keep; null = clear (deleting the
   * credential also drops the connector back to 未连接).
   */
  async update(id, patch) {
    const declaration = DECLARATION_BY_ID.get(id);
    if (!declaration) throw failure(404, 'CONNECTOR_NOT_FOUND', `没有 ${id} 这个连接器。`);
    if (!record(patch)) throw failure(400, 'INVALID_CONNECTOR_PATCH', '连接器设置应为对象。');
    for (const key of Object.keys(patch)) {
      if (!['enabled', 'config', 'credentials'].includes(key))
        throw failure(400, 'INVALID_CONNECTOR_PATCH', `连接器设置不接受 ${key} 字段。`);
    }
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean')
      throw failure(400, 'INVALID_CONNECTOR_PATCH', 'enabled 应为布尔值。');
    if (patch.config !== undefined) {
      if (!record(patch.config)) throw failure(400, 'INVALID_CONNECTOR_PATCH', 'config 应为对象。');
      for (const [key, value] of Object.entries(patch.config)) {
        if (!declaration.configFields.some((field) => field.key === key))
          throw failure(400, 'INVALID_CONNECTOR_PATCH', `config 不接受 ${key} 字段。`);
        if (typeof value !== 'string' || value.length > 256)
          throw failure(400, 'INVALID_CONNECTOR_PATCH', `config.${key} 应为字符串。`);
        if (key === 'testGate' && value && !['auto', 'skip'].includes(value.trim()))
          throw failure(400, 'INVALID_CONNECTOR_PATCH', '测试门槛只能是 auto 或 skip。');
        if (key === 'repo' && value && !REPO_RE.test(value.trim()))
          throw failure(400, 'INVALID_CONNECTOR_PATCH', '仓库应为 owner/name 格式。');
      }
    }
    if (patch.credentials !== undefined) {
      if (!record(patch.credentials))
        throw failure(400, 'INVALID_CONNECTOR_PATCH', 'credentials 应为对象。');
      for (const [key, value] of Object.entries(patch.credentials)) {
        if (!declaration.credentialFields.some((field) => field.key === key))
          throw failure(400, 'INVALID_CONNECTOR_PATCH', `credentials 不接受 ${key} 字段。`);
        if (value !== null && (typeof value !== 'string' || value.length > 1024))
          throw failure(400, 'INVALID_CONNECTOR_PATCH', `credentials.${key} 应为字符串或 null。`);
      }
    }
    return this.#serialize(async () => {
      const state = structuredClone(await this.#load());
      const entry = state[id];
      if (patch.enabled !== undefined) entry.enabled = patch.enabled;
      for (const [key, value] of Object.entries(patch.config ?? {})) {
        const field = declaration.configFields.find((item) => item.key === key);
        entry.config[key] = value.trim() || field.default;
      }
      for (const [key, value] of Object.entries(patch.credentials ?? {})) {
        if (value === null) delete entry.credentials[key];
        else if (value.trim()) entry.credentials[key] = value.trim();
      }
      await this.#persist(state);
      this.#state = state;
      return this.publicList();
    });
  }

  /**
   * Runtime gate + credential injection. Throws honestly when the
   * switch is off or credentials are missing — the AI cannot open
   * the switch itself, and full-permission mode does not override
   * a closed connector switch. Returns config + credentials for
   * immediate use inside the connector implementation only.
   */
  async require(id) {
    const declaration = DECLARATION_BY_ID.get(id);
    if (!declaration) throw failure(404, 'CONNECTOR_NOT_FOUND', `没有 ${id} 这个连接器。`);
    const state = await this.#load();
    const entry = state[id];
    if (!entry.enabled)
      throw failure(
        403,
        'CONNECTOR_DISABLED',
        `${declaration.name} 连接器开关是关的，已拒绝。AI 不能自己打开；请用户在「工具 → 连接器」里打开。不要重试绕过。`,
        { knownFailure: true },
      );
    const missing = declaration.credentialFields.filter((field) => !entry.credentials[field.key]);
    if (missing.length)
      throw failure(
        409,
        'CONNECTOR_NOT_CONFIGURED',
        `${declaration.name} 连接器未配置凭据：缺 ${missing.map((field) => field.label).join('、')}。请用户在「工具 → 连接器」里填写。`,
        { knownFailure: true },
      );
    return { config: { ...entry.config }, credentials: { ...entry.credentials } };
  }
}

// --- GitHub connector -------------------------------------------------

// Likely-secret shapes scanned in pushed content before anything
// leaves the device. The connector's own token is checked too.
const SECRET_SCAN = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/,
];

export function scanForSecrets(files, ownSecrets = []) {
  const hits = [];
  for (const file of files) {
    const content = String(file.content ?? '');
    if (ownSecrets.some((secret) => secret && content.includes(secret)))
      hits.push({ path: file.path, reason: '包含连接器自身凭据' });
    else if (SECRET_SCAN.some((pattern) => pattern.test(content)))
      hits.push({ path: file.path, reason: '疑似密钥/token' });
    if (/(^|\/)\.env(\.|$)/.test(file.path) || /(^|\/)(credentials|secrets?)\./i.test(file.path))
      hits.push({ path: file.path, reason: '疑似凭据文件' });
  }
  return hits;
}

// Test gate (3.6.2, root resolution 3.7.3): spawn the formal
// platform-aware entry with the current Node binary — Android has
// no npm, and `npm test` on desktop delegates to the same script.
// No bypass switch: spawn failure, timeout and non-zero exit all
// block the push. The only skip is the user-set connector config
// testGate=skip (settings UI only; the AI cannot set it), and a
// skipped gate is reported as skipped, never as tests run.
export const SELF_REPO = '2914508819/M-Aigent';
// Timeout alignment (3.7.6): device probe 2026-12-31 — the gate
// budget was 600s but the tool response budget capped at 120s,
// so the conversation timed out at ~157s (incl. approval wait)
// while the gate ran on detached and failed at ~319s with its
// output lost. One budget chain now: gate 30min (phone full
// suite is far slower than desktop's ~220s; the 3.7.0 device
// run was only ~1/3 done at 600s), tool = gate + GitHub API
// overhead, bridge/host caps above the gate (own-bridge.mjs,
// BridgeServer.kt). Progress is reported while the gate runs
// and the gate result is persisted, so a late outcome is never
// a black box again.
export const TEST_GATE_TIMEOUT_MS = 1_800_000;
export const GITHUB_PUSH_TIMEOUT_MS = TEST_GATE_TIMEOUT_MS + 180_000;
export const ownSourceRoot = () =>
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const hasTestTree = (dir) =>
  Boolean(dir) &&
  (existsSync(path.join(dir, 'tests')) ||
    existsSync(path.join(dir, 'scripts', 'run-tests.mjs')));

// A tree whose package.json declares dependencies but which has no
// node_modules cannot run its suite (device 3.7.4: the gate picked
// a stale unpacked M-Aigent/ tree inside the project workspace —
// old tests without the no-git skip, and routing.test.tsx died on
// the missing react package). Such a tree is not a usable gate:
// for a self-repair push the running slot (deps installed by
// pull-build) is the tree under repair anyway.
const hasInstalledDeps = (dir) => {
  if (!existsSync(path.join(dir, 'package.json'))) return true;
  return existsSync(path.join(dir, 'node_modules'));
};

/**
 * Find the source tree whose tests gate a push, starting from the
 * conversation's project directory (3.7.3). The project directory
 * is a workspace folder, not necessarily a source root: the MAI
 * source may sit nested under it (project/M-Aigent, the unpack
 * layout) or the project may be a subdirectory of the source.
 * When the push target is MAI itself and no project tree is found,
 * the running slot's own source root is the tree under repair, so
 * its tests are the gate. For any other repo there is no fallback:
 * running MAI's suite would prove nothing about that push.
 */
export function resolveTestGateRoot(cwd, { allowOwnRootFallback = false } = {}) {
  const candidates = [];
  if (typeof cwd === 'string' && cwd) {
    const base = path.resolve(cwd);
    candidates.push(base, path.join(base, 'M-Aigent'));
    let parent = path.dirname(base);
    while (parent !== path.dirname(parent)) {
      candidates.push(parent, path.join(parent, 'M-Aigent'));
      parent = path.dirname(parent);
    }
  }
  let firstTree = null;
  for (const candidate of candidates) {
    if (!hasTestTree(candidate)) continue;
    if (hasInstalledDeps(candidate)) return candidate;
    firstTree ??= candidate;
  }
  if (allowOwnRootFallback) {
    const own = ownSourceRoot();
    if (hasTestTree(own)) return own;
  }
  // No fallback allowed: still name the tree found so the runner's
  // dependency preflight can report the real problem (deps not
  // installed) instead of a misleading "no tests found".
  return firstTree;
}

export function defaultRunTests(
  cwd,
  {
    timeoutMs = TEST_GATE_TIMEOUT_MS,
    allowOwnRootFallback = false,
    onProgress = null,
    signal = null,
    logFile = null,
  } = {},
) {
  const startedAt = Date.now();
  const stamp = (result) => ({
    ...result,
    durationMs: Date.now() - startedAt,
    startedAt: new Date(startedAt).toISOString(),
  });
  return new Promise((resolve) => {
    const testRoot = resolveTestGateRoot(cwd, { allowOwnRootFallback });
    if (!testRoot) {
      resolve(stamp({
        ok: false,
        exitCode: null,
        timedOut: false,
        output:
          '项目目录及其 M-Aigent 子目录/上级目录都没有 tests/ 或 scripts/run-tests.mjs，' +
          '测试门槛无法执行。已取消推送（不会静默跳过；无测试项目请用户在「工具 → 连接器」把测试门槛设为 skip）。',
      }));
      return;
    }
    // Recursion guard: the gate spawning this package's own suite
    // from inside that suite would nest forever. The marker is set
    // on every gate spawn; a nested gate on the same root blocks
    // honestly instead of recursing.
    if (
      process.env.MAIGENT_CONNECTOR_TEST_GATE === '1' &&
      testRoot === ownSourceRoot()
    ) {
      resolve(stamp({
        ok: false,
        exitCode: null,
        timedOut: false,
        testRoot,
        output: '测试门槛已在运行中，拒绝嵌套执行自身测试套件。已取消推送。',
      }));
      return;
    }
    const projectScript = path.join(testRoot, 'scripts', 'run-tests.mjs');
    const script = existsSync(projectScript)
      ? projectScript
      : path.join(ownSourceRoot(), 'scripts', 'run-tests.mjs');
    let child;
    try {
      child = spawn(
        process.execPath,
        [script, '--root', testRoot, ...(logFile ? ['--log-file', logFile] : [])],
        {
          cwd: testRoot,
          shell: false,
          env: { ...process.env, MAIGENT_CONNECTOR_TEST_GATE: '1' },
        },
      );
    } catch (error) {
      resolve(stamp({
        ok: false,
        exitCode: null,
        timedOut: false,
        testRoot,
        output: `测试无法启动（${process.execPath} scripts/run-tests.mjs）：${error.message}。已取消推送。`,
      }));
      return;
    }
    let output = '';
    let settled = false;
    let timedOut = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(stamp({ timedOut, ...result, testRoot, logFile }));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      finish({
        ok: false,
        exitCode: null,
        output: `${output}\n测试超时（${Math.round(timeoutMs / 1000)} 秒）已被终止，已取消推送。`.slice(
          -8000,
        ),
      });
    }, timeoutMs);
    // User stop / tool abort kills the gate child instead of
    // leaving it detached to finish (and potentially push) late
    // behind a conversation that already reported timeout.
    const onAbort = () => {
      child.kill('SIGKILL');
      finish({
        ok: false,
        exitCode: null,
        aborted: true,
        output: `${output}\n测试门槛已被停止，已取消推送。`.slice(-8000),
      });
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener?.('abort', onAbort, { once: true });
    const onChunk = (chunk) => {
      const text = String(chunk);
      output = (output + text).slice(-8000);
      // Runner heartbeat (3.7.1) names pass/fail + current file;
      // forward the latest one as live gate progress (3.7.6).
      const lines = text.split('\n').filter((line) => line.includes('[run-tests] 进度'));
      if (lines.length) {
        try { onProgress?.(lines[lines.length - 1].trim().slice(0, 300)); } catch { /* progress never breaks the gate */ }
      }
    };
    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);
    child.on('error', (error) => {
      finish({
        ok: false,
        exitCode: null,
        output:
          `测试无法启动（${process.execPath} scripts/run-tests.mjs）：${error.message}。` +
          `已取消推送。${output ? `\n${output}` : ''}`,
      });
    });
    child.on('close', (code, childSignal) => {
      finish({
        ok: code === 0,
        exitCode: code,
        output: childSignal ? `${output}\n测试进程被信号 ${childSignal} 终止。`.slice(-8000) : output,
      });
    });
  });
}

const PATH_RE = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._\-/]+$/;

export function githubToolDefinitions({
  store,
  resolveProjectDirectory,
  fetchImpl = fetch,
  runTests = defaultRunTests,
  notifyActivity = null,
  recordGateLog = null,
  gateLogDirectory = null,
  apiBase = 'https://api.github.com',
} = {}) {
  async function api(token, method, pathname, body) {
    let response;
    try {
      response = await fetchImpl(`${apiBase}${pathname}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': `M-Aigent/${APP_VERSION}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      // Desensitized (3.6.1): only a bare errno-style code may
      // surface; error messages can embed URLs or reflected
      // content and must not bounce back into the conversation.
      const code = String(error?.cause?.code ?? '');
      throw failure(
        502,
        'GITHUB_NETWORK_FAILED',
        `连不上 GitHub${/^[A-Z][A-Z0-9_]{1,31}$/.test(code) ? `（${code}）` : ''}，未推送。检查网络后重试。`,
        { knownFailure: true },
      );
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      // Never reflect the remote response body/message: it is
      // untrusted content. Status + a fixed local hint only.
      const hint =
        response.status === 401
          ? '凭据无效或已过期，请在「工具 → 连接器」里更新 token'
          : response.status === 403
            ? '权限不足或触发限流，确认 token 对目标仓库有 contents 写权限'
            : response.status === 404
              ? '仓库或分支不存在，确认仓库配置与 token 可见范围'
              : response.status === 422
                ? '请求被 GitHub 拒绝（内容或引用不合法）'
                : '稍后重试';
      throw failure(
        response.status === 401 || response.status === 403 ? 403 : 502,
        'GITHUB_API_FAILED',
        `GitHub 接口返回 ${response.status}：${hint}。未完成，未假装成功。`,
        { knownFailure: true },
      );
    }
    return data;
  }

  async function announce(text) {
    // Island visibility for connector activity: best-effort host
    // notification; a desktop run without the host bridge skips.
    try {
      await notifyActivity?.(text);
    } catch {
      /* visibility must never break the operation itself */
    }
  }

  return [
    {
      id: 'github.status',
      name: 'github_status',
      connector: 'github',
      sideEffects: 'none',
      risk: 'read',
      description:
        '只读查看 GitHub 连接器目标仓库与 main 分支最新提交。连接器开关关或未填 token 时如实报错。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: { type: 'object' },
      async execute() {
        const { config, credentials } = await store.require('github');
        const repo = config.repo;
        const info = await api(credentials.token, 'GET', `/repos/${repo}`);
        const head = await api(credentials.token, 'GET', `/repos/${repo}/commits/main`);
        return {
          repo,
          defaultBranch: info.default_branch,
          private: info.private === true,
          head: {
            sha: head.sha,
            shortSha: String(head.sha).slice(0, 7),
            message: String(head.commit?.message ?? '')
              .split('\n')[0]
              .slice(0, 200),
            date: head.commit?.committer?.date ?? null,
          },
        };
      },
    },
    {
      id: 'github.push',
      name: 'github_push',
      connector: 'github',
      sideEffects: 'unknown',
      risk: 'write',
      // Gate (30min) + API overhead; without this the tool
      // response budget capped at 120s and the gate outlived
      // the conversation (3.7.6 device diagnosis).
      timeoutMs: GITHUB_PUSH_TIMEOUT_MS,
      description:
        '把文件变更直推 GitHub 仓库 main（自修复更新）。推送前自动跑项目测试，挂了不推；' +
        '推送前扫疑似密钥并拦截。连接器开关关或未填 token 时如实报错，AI 不能自己打开开关。',
      inputSchema: {
        type: 'object',
        properties: {
          message: { type: 'string', minLength: 1, maxLength: 200 },
          files: {
            type: 'array',
            minItems: 1,
            maxItems: 100,
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', minLength: 1, maxLength: 512 },
                content: { type: 'string', maxLength: 2_000_000 },
              },
              required: ['path', 'content'],
              additionalProperties: false,
            },
          },
          deletions: {
            type: 'array',
            maxItems: 100,
            items: { type: 'string', minLength: 1, maxLength: 512 },
          },
        },
        required: ['message', 'files'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const { config, credentials } = await store.require('github');
        const repo = config.repo;
        const files = args.files ?? [];
        const deletions = args.deletions ?? [];
        for (const file of [...files.map((item) => item.path), ...deletions]) {
          if (!PATH_RE.test(file))
            throw failure(400, 'GITHUB_BAD_PATH', `路径不合法：${file}`, { knownFailure: true });
        }
        const hits = scanForSecrets(files, [credentials.token]);
        if (hits.length)
          throw failure(
            403,
            'GITHUB_SECRET_BLOCKED',
            `推送已拦截，疑似密钥：${hits.map((hit) => `${hit.path}（${hit.reason}）`).join('、')}。先清掉再推。`,
            { knownFailure: true },
          );
        // Test gate: a red suite never reaches main, and an
        // unresolvable project directory never silently skips it
        // (3.7.3: directory empty used to bypass the gate). The
        // only skip is the user-set testGate=skip config, reported
        // as skipped in the result.
        const directory = await resolveProjectDirectory?.(context.projectId);
        const gateSkipped = config.testGate === 'skip';
        let gateResult = null;
        if (!gateSkipped) {
          if (typeof directory !== 'string' || !directory)
            throw failure(
              409,
              'GITHUB_TESTS_FAILED',
              '无法确定当前项目目录，测试门槛无法执行，已取消推送（不会静默跳过）。',
              { knownFailure: true },
            );
          // Visible from the first second (3.7.6): the gate is
          // the long leg (phone full suite, minutes to tens of
          // minutes), not the GitHub API. Progress rides the
          // tool segment + island; the result is persisted with
          // root/exitCode/timedOut/output tail so a late or
          // failed gate is diagnosable after the fact.
          const gateStartedAt = Date.now();
          const report = (text) => {
            try { context.reportProgress?.(text); } catch { /* progress is best-effort */ }
          };
          report(`测试门槛运行中（全量，预算 ${Math.round(TEST_GATE_TIMEOUT_MS / 60000)} 分钟）…`);
          await announce('GitHub 连接器：测试门槛运行中（全量）');
          let lastAnnounce = Date.now();
          // Complete gate log on disk (3.7.8): the returned
          // output is only a tail at every layer, which cut the
          // 3.7.7 device failure list away. The runner tees
          // everything to this file; its path rides the result,
          // the persisted gate log and the failure message.
          const gateLogFile = gateLogDirectory
            ? path.join(
                gateLogDirectory,
                `gate-${new Date(gateStartedAt).toISOString().replace(/[:.]/g, '-')}.log`,
              )
            : null;
          gateResult = await runTests(directory, {
            allowOwnRootFallback: repo === SELF_REPO,
            timeoutMs: TEST_GATE_TIMEOUT_MS,
            signal: context.signal,
            logFile: gateLogFile,
            onProgress: (line) => {
              report(`测试门槛 ${line.replace(/^\[run-tests\] 进度\s*/, '')}`);
              if (Date.now() - lastAnnounce > 120_000) {
                lastAnnounce = Date.now();
                void announce(
                  `GitHub 连接器：测试门槛已运行 ${Math.round((Date.now() - gateStartedAt) / 60000)} 分钟`,
                );
              }
            },
          });
          try {
            await recordGateLog?.({
              callId: context.callId ?? null,
              conversationId: context.conversationId ?? null,
              ok: gateResult.ok === true,
              testRoot: gateResult.testRoot ?? null,
              exitCode: gateResult.exitCode ?? null,
              timedOut: gateResult.timedOut === true,
              aborted: gateResult.aborted === true,
              startedAt: gateResult.startedAt ?? new Date(gateStartedAt).toISOString(),
              durationMs: gateResult.durationMs ?? Date.now() - gateStartedAt,
              logFile: gateResult.logFile ?? gateLogFile,
              output: String(gateResult.output ?? '').slice(-4000),
            });
          } catch { /* persistence must not flip the gate verdict */ }
          if (context.signal?.aborted)
            throw failure(
              409,
              'GITHUB_PUSH_ABORTED',
              '推送已被停止，测试门槛结果已记录，未访问 GitHub，未推送。',
              { knownFailure: true },
            );
          if (!gateResult.ok)
            throw failure(
              409,
              'GITHUB_TESTS_FAILED',
              `测试未通过，已取消推送（exitCode=${gateResult.exitCode ?? '无'} timedOut=${gateResult.timedOut === true} testRoot=${gateResult.testRoot ?? '未知'}）。` +
                `${(gateResult.logFile ?? gateLogFile) ? `完整测试日志：${gateResult.logFile ?? gateLogFile}。` : ''}测试输出尾部：\n${String(gateResult.output ?? '').slice(-2000)}`,
              { knownFailure: true },
            );
          report('测试门槛通过，正在推送…');
        }
        await announce(`GitHub 连接器：正在推送 ${files.length} 个文件到 ${repo} main`);
        const ref = await api(credentials.token, 'GET', `/repos/${repo}/git/ref/heads/main`);
        const baseSha = ref.object.sha;
        const baseCommit = await api(
          credentials.token,
          'GET',
          `/repos/${repo}/git/commits/${baseSha}`,
        );
        const tree = [];
        for (const file of files) {
          const blob = await api(credentials.token, 'POST', `/repos/${repo}/git/blobs`, {
            content: Buffer.from(file.content, 'utf8').toString('base64'),
            encoding: 'base64',
          });
          tree.push({ path: file.path, mode: '100644', type: 'blob', sha: blob.sha });
        }
        for (const pathToDelete of deletions)
          tree.push({ path: pathToDelete, mode: '100644', type: 'blob', sha: null });
        const newTree = await api(credentials.token, 'POST', `/repos/${repo}/git/trees`, {
          base_tree: baseCommit.tree.sha,
          tree,
        });
        const commitMessage = `[self-fix] v${APP_VERSION} ${String(args.message).trim().slice(0, 180)}`;
        const commit = await api(credentials.token, 'POST', `/repos/${repo}/git/commits`, {
          message: commitMessage,
          tree: newTree.sha,
          parents: [baseSha],
        });
        if (context.signal?.aborted)
          throw failure(
            409,
            'GITHUB_PUSH_ABORTED',
            '推送已被停止，未更新 main 引用，未推送（已创建的 blob/tree/commit 对象不影响分支）。',
            { knownFailure: true },
          );
        await api(credentials.token, 'PATCH', `/repos/${repo}/git/refs/heads/main`, {
          sha: commit.sha,
          force: false,
        });
        await announce(`GitHub 连接器：已直推 main ${String(commit.sha).slice(0, 7)}`);
        return {
          repo,
          branch: 'main',
          commit: commit.sha,
          shortCommit: String(commit.sha).slice(0, 7),
          message: commitMessage,
          files: files.map((file) => file.path),
          deletions,
          testsRun: !gateSkipped,
          testGate: gateSkipped ? 'skipped-by-user-config' : 'passed',
          ...(gateResult?.testRoot ? { testRoot: gateResult.testRoot } : {}),
          ...(gateResult
            ? {
                gateExitCode: gateResult.exitCode ?? null,
                gateDurationMs: gateResult.durationMs ?? null,
              }
            : {}),
        };
      },
    },
  ];
}
