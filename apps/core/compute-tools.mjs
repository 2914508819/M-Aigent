import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, readFile, realpath, unlink } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  displayPath,
  existingTarget,
  knownToolError as known,
  lexicalTarget,
  projectRoot,
} from './workspace-tools.mjs';

// Compute tools (0.2.6.0): the answer to "shell can only read/write" on
// Android, where SELinux W^X forbids executing binaries from the app data
// directory and toybox ships no curl/jq/python/sqlite. Instead of bundling
// native binaries into the APK, capabilities are registered as tools and
// run in-process on the embedded Node runtime. Every tool declares a risk
// level, so the existing permission modes (read-only / workspace / ask /
// full) and approval cards apply unchanged. See
// docs/tool-plugin-contract.md for the contract these definitions follow.

export const HTTP_RESPONSE_MAX_BYTES = 1024 * 1024;
export const HTTP_DOWNLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const SCRIPT_MAX_TIMEOUT_MS = 60_000;
export const SQLITE_MAX_ROWS = 500;

// --- HTTP ---------------------------------------------------------------

function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  const kind = isIP(host);
  if (kind === 4) {
    const [a, b] = host.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (kind === 6) return host === '::1' || host.startsWith('fe8') || host.startsWith('fc') || host.startsWith('fd');
  return false;
}

function checkedUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw known(400, 'INVALID_URL', 'url 不是合法 URL。');
  }
  if (!['http:', 'https:'].includes(url.protocol))
    throw known(400, 'INVALID_URL', '仅支持 http/https URL。');
  if (isPrivateHost(url.hostname))
    throw known(
      403,
      'PRIVATE_HOST_BLOCKED',
      '已拒绝访问本机/内网地址（防 SSRF 打到桥与本地服务）。公网 URL 不受影响。',
    );
  return url;
}

const BLOCKED_HEADERS = new Set(['host', 'content-length', 'connection', 'cookie']);
function checkedHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (BLOCKED_HEADERS.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  return out;
}

async function httpExchange(args, context, { methods }) {
  const method = args.method ?? methods[0];
  if (!methods.includes(method))
    throw known(400, 'INVALID_METHOD', `该工具仅支持 ${methods.join('/')}。`);
  const timeoutMs = args.timeoutMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;
  let url = checkedUrl(args.url);
  const redirects = [];
  for (let hop = 0; hop <= 5; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw known(504, 'HTTP_TIMEOUT', `请求超过 ${timeoutMs}ms 上限。`);
    const signals = [AbortSignal.timeout(remaining)];
    if (context.signal) signals.push(context.signal);
    let response;
    try {
      response = await fetch(url, {
        method: hop === 0 ? method : 'GET',
        headers: checkedHeaders(args.headers),
        body: hop === 0 && args.body !== undefined ? args.body : undefined,
        redirect: 'manual',
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      if (context.signal?.aborted) throw error;
      throw known(502, 'HTTP_FETCH_FAILED', `请求失败：${error.cause?.message ?? error.message}`);
    }
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.get('location')) {
      const next = checkedUrl(new URL(response.headers.get('location'), url).href);
      redirects.push({ from: url.href, status: response.status, to: next.href });
      await response.body?.cancel().catch(() => {});
      url = next;
      continue;
    }
    return { response, finalUrl: url.href, redirects };
  }
  throw known(502, 'HTTP_TOO_MANY_REDIRECTS', '重定向超过 5 次。');
}

async function readCapped(response, maxBytes) {
  const chunks = [];
  let total = 0;
  let truncated = false;
  if (response.body) {
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > maxBytes) {
        truncated = true;
        const keep = chunk.subarray(0, chunk.length - (total - maxBytes));
        if (keep.length) chunks.push(keep);
        await response.body.cancel().catch(() => {});
        break;
      }
      chunks.push(chunk);
    }
  }
  return { buffer: Buffer.concat(chunks), total, truncated };
}

const headerView = (response) =>
  Object.fromEntries(
    [...response.headers.entries()].filter(([name]) => name !== 'set-cookie'),
  );

// --- JSON ---------------------------------------------------------------

function parseJsonPath(query) {
  if (!query || query === '$' || query === '.') return [];
  const parts = [];
  const pattern = /(?:^|\.)([A-Za-z_$][\w$]*)|\[(\d+)\]|\["([^"]+)"\]|\['([^']+)'\]/g;
  let consumed = query.startsWith('$') ? 1 : 0;
  let match;
  while ((match = pattern.exec(query))) {
    if (match.index !== consumed && !(consumed === 0 && match.index === 0))
      throw known(400, 'INVALID_JSON_QUERY', `无法解析查询路径：${query}`);
    consumed = pattern.lastIndex;
    parts.push(match[2] !== undefined ? Number(match[2]) : (match[1] ?? match[3] ?? match[4]));
  }
  if (!parts.length || consumed !== query.length)
    throw known(400, 'INVALID_JSON_QUERY', `无法解析查询路径：${query}（示例 .a.b[0]）`);
  return parts;
}

// --- Script -------------------------------------------------------------

const SCRIPT_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');
(async () => {
  const logs = [];
  const context = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  });
  context.__inputJson = workerData.inputJson;
  context.__logs = logs;
  const bootstrap = new vm.Script(\`
    globalThis.input = JSON.parse(globalThis.__inputJson);
    delete globalThis.__inputJson;
    const push = (level) => (...items) => {
      if (globalThis.__logs.length < 200)
        globalThis.__logs.push(level + ': ' + items.map((i) =>
          typeof i === 'string' ? i : JSON.stringify(i)).join(' ').slice(0, 2000));
    };
    globalThis.console = { log: push('log'), info: push('info'), warn: push('warn'), error: push('error') };
  \`);
  bootstrap.runInContext(context);
  const script = new vm.Script('(async () => {\\n' + workerData.code + '\\n})()', {
    filename: 'script_run.js',
  });
  const value = await script.runInContext(context, { timeout: workerData.timeoutMs });
  let resultJson = null;
  if (value !== undefined) {
    resultJson = JSON.stringify(value);
    if (resultJson === undefined) throw new Error('返回值不可 JSON 序列化');
    if (resultJson.length > 262144) throw new Error('返回值超过 256KB 上限');
  }
  parentPort.postMessage({ ok: true, resultJson, logs });
})().catch((error) => {
  parentPort.postMessage({ ok: false, error: String(error && error.message || error) });
});
`;

function runScript(args, context) {
  const timeoutMs = args.timeoutMs ?? 10_000;
  return new Promise((resolve, reject) => {
    const worker = new Worker(SCRIPT_WORKER, {
      eval: true,
      workerData: {
        code: args.code,
        inputJson: JSON.stringify(args.input ?? null),
        timeoutMs,
      },
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
    });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      context.signal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      fn(value);
    };
    const timer = setTimeout(
      () =>
        finish(
          reject,
          known(504, 'SCRIPT_TIMEOUT', `脚本超过 ${timeoutMs}ms 上限，已终止 worker。`),
        ),
      timeoutMs + 1000,
    );
    const onAbort = () =>
      finish(reject, known(499, 'SCRIPT_CANCELLED', '脚本已取消，worker 已终止。'));
    if (context.signal?.aborted) return onAbort();
    context.signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (message) => {
      if (!message.ok)
        return finish(reject, known(400, 'SCRIPT_FAILED', `脚本执行失败：${message.error}`));
      finish(resolve, {
        result: message.resultJson === null ? null : JSON.parse(message.resultJson),
        logs: message.logs,
        timeoutMs,
      });
    });
    worker.once('error', (error) =>
      finish(reject, known(500, 'SCRIPT_WORKER_FAILED', `脚本 worker 失败：${error.message}`)),
    );
    worker.once('exit', (code) => {
      if (code !== 0)
        finish(
          reject,
          known(500, 'SCRIPT_WORKER_EXITED', `脚本 worker 异常退出（code=${code}，可能内存超限）。`),
        );
    });
  });
}

// --- SQLite -------------------------------------------------------------

async function openSqlite(target, { readOnly }) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    throw known(501, 'SQLITE_UNAVAILABLE', '当前 Node 运行时不带 node:sqlite。');
  }
  try {
    return new DatabaseSync(target, { readOnly });
  } catch (error) {
    throw known(400, 'SQLITE_OPEN_FAILED', `打开数据库失败：${error.message}`);
  }
}

const jsonSafeRow = (row) =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      typeof value === 'bigint'
        ? Number(value)
        : value instanceof Uint8Array
          ? { base64: Buffer.from(value).toString('base64') }
          : value,
    ]),
  );

// --- Definitions --------------------------------------------------------

const headersSchema = {
  type: 'object',
  maxProperties: 32,
  additionalProperties: { type: 'string', maxLength: 4096 },
};
const timeoutSchema = { type: 'integer', minimum: 100, maximum: 110_000 };

export function computeToolDefinitions(resolveProjectDirectory) {
  return [
    {
      id: 'http.fetch',
      name: 'http_fetch',
      description:
        '抓取公网 http/https URL（GET/HEAD，自动跟随重定向并回报链路）。等价 curl -sSL；响应体有上限，JSON 响应自动解析到 json 字段。本机/内网地址被拒绝。',
      sideEffects: 'none',
      risk: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', minLength: 1, maxLength: 4096 },
          method: { type: 'string', enum: ['GET', 'HEAD'] },
          headers: headersSchema,
          maxBytes: { type: 'integer', minimum: 1, maximum: HTTP_RESPONSE_MAX_BYTES },
          timeoutMs: timeoutSchema,
        },
        required: ['url'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const { response, finalUrl, redirects } = await httpExchange(args, context, {
          methods: ['GET', 'HEAD'],
        });
        const { buffer, truncated } = await readCapped(
          response,
          args.maxBytes ?? 256 * 1024,
        );
        const contentType = response.headers.get('content-type') ?? '';
        const text = buffer.toString('utf8');
        let json = null;
        if (!truncated && /json/i.test(contentType)) {
          try {
            json = JSON.parse(text);
          } catch {}
        }
        return {
          status: response.status,
          finalUrl,
          redirects,
          headers: headerView(response),
          contentType,
          body: text,
          ...(json !== null ? { json } : {}),
          bytesRead: buffer.length,
          truncated,
        };
      },
    },
    {
      id: 'http.request',
      name: 'http_request',
      description:
        '向公网 URL 发 POST/PUT/PATCH/DELETE 请求（body 为字符串，JSON 请自行 stringify 并设 Content-Type）。有副作用，走审批。本机/内网地址被拒绝。',
      sideEffects: 'unknown',
      risk: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', minLength: 1, maxLength: 4096 },
          method: { type: 'string', enum: ['POST', 'PUT', 'PATCH', 'DELETE'] },
          headers: headersSchema,
          body: { type: 'string', maxLength: 256 * 1024 },
          maxBytes: { type: 'integer', minimum: 1, maximum: HTTP_RESPONSE_MAX_BYTES },
          timeoutMs: timeoutSchema,
        },
        required: ['url', 'method'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const { response, finalUrl, redirects } = await httpExchange(args, context, {
          methods: ['POST', 'PUT', 'PATCH', 'DELETE'],
        });
        const { buffer, truncated } = await readCapped(response, args.maxBytes ?? 256 * 1024);
        return {
          status: response.status,
          finalUrl,
          redirects,
          headers: headerView(response),
          body: buffer.toString('utf8'),
          bytesRead: buffer.length,
          truncated,
        };
      },
    },
    {
      id: 'http.download',
      name: 'http_download',
      description:
        '下载公网 URL 到当前项目目录内文件（相对路径，父目录自动创建），回报大小与 sha256。等价 curl -o；上限 10MB，防磁盘塞爆。',
      sideEffects: 'write',
      risk: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', minLength: 1, maxLength: 4096 },
          path: { type: 'string', minLength: 1, maxLength: 1024 },
          headers: headersSchema,
          maxBytes: { type: 'integer', minimum: 1, maximum: HTTP_DOWNLOAD_MAX_BYTES },
          timeoutMs: timeoutSchema,
        },
        required: ['url', 'path'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const root = await projectRoot(resolveProjectDirectory, context);
        const target = lexicalTarget(root, args.path);
        if (target === root) throw known(400, 'TOOL_PATH_NOT_FILE', '不能把项目根目录当作文件。');
        const parent = path.dirname(target);
        await mkdir(parent, { recursive: true });
        const actualParent = await realpath(parent).catch(() => null);
        if (!actualParent || !(actualParent === root || actualParent.startsWith(`${root}${path.sep}`)))
          throw known(403, 'PATH_OUTSIDE_PROJECT', '父目录经符号链接指向项目目录外，已拒绝。');
        const finalTarget = path.join(actualParent, path.basename(target));
        const existing = await lstat(finalTarget).catch(() => null);
        if (existing?.isSymbolicLink())
          throw known(403, 'PATH_OUTSIDE_PROJECT', '目标是符号链接，已拒绝写入。');
        const maxBytes = args.maxBytes ?? HTTP_DOWNLOAD_MAX_BYTES;
        const { response, finalUrl, redirects } = await httpExchange(
          { ...args, method: 'GET' },
          context,
          { methods: ['GET'] },
        );
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw known(502, 'HTTP_DOWNLOAD_FAILED', `下载失败，HTTP ${response.status}。`);
        }
        const hash = createHash('sha256');
        let total = 0;
        const stream = createWriteStream(finalTarget);
        try {
          for await (const chunk of response.body) {
            total += chunk.length;
            if (total > maxBytes) {
              await response.body.cancel().catch(() => {});
              throw known(413, 'HTTP_DOWNLOAD_TOO_LARGE', `下载超过 ${maxBytes} 字节上限，已中止并删除半成品。`);
            }
            hash.update(chunk);
            if (!stream.write(chunk))
              await new Promise((resolve) => stream.once('drain', resolve));
          }
          await new Promise((resolve, reject) => stream.end((e) => (e ? reject(e) : resolve())));
        } catch (error) {
          stream.destroy();
          await unlink(finalTarget).catch(() => {});
          throw error;
        }
        return {
          path: displayPath(root, finalTarget),
          projectRoot: root,
          status: response.status,
          finalUrl,
          redirects,
          size: total,
          sha256: hash.digest('hex'),
        };
      },
    },
    {
      id: 'json.query',
      name: 'json_query',
      description:
        '解析 JSON 并按路径取值（等价 jq）。text 与 path（项目内相对路径）二选一；query 形如 .a.b[0]，op=get 取值 / keys 列键 / length 长度 / type 类型。',
      sideEffects: 'none',
      risk: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', maxLength: 1024 * 1024 },
          path: { type: 'string', minLength: 1, maxLength: 1024 },
          query: { type: 'string', maxLength: 512 },
          op: { type: 'string', enum: ['get', 'keys', 'length', 'type'] },
        },
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        if ((args.text === undefined) === (args.path === undefined))
          throw known(400, 'INVALID_JSON_INPUT', 'text 与 path 恰好提供一个。');
        let raw = args.text;
        if (args.path !== undefined) {
          const root = await projectRoot(resolveProjectDirectory, context);
          const target = await existingTarget(root, args.path);
          const stat = await lstat(target);
          if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
            throw known(413, 'JSON_FILE_TOO_LARGE', 'JSON 文件不存在或超过 4MB 上限。');
          raw = await readFile(target, 'utf8');
        }
        let value;
        try {
          value = JSON.parse(raw);
        } catch (error) {
          throw known(400, 'INVALID_JSON', `JSON 解析失败：${error.message}`);
        }
        for (const part of parseJsonPath(args.query ?? '.')) {
          if (value === null || typeof value !== 'object' || !(part in value))
            throw known(404, 'JSON_PATH_NOT_FOUND', `路径不存在：${args.query}（断在 ${String(part)}）`);
          value = value[part];
        }
        const op = args.op ?? 'get';
        if (op === 'keys') {
          if (value === null || typeof value !== 'object')
            throw known(400, 'JSON_NOT_OBJECT', 'keys 仅适用于对象/数组。');
          return { keys: Object.keys(value) };
        }
        if (op === 'length')
          return {
            length:
              typeof value === 'string' || Array.isArray(value)
                ? value.length
                : value && typeof value === 'object'
                  ? Object.keys(value).length
                  : null,
          };
        if (op === 'type')
          return { type: Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value };
        const encoded = JSON.stringify(value);
        if (encoded.length > 256 * 1024)
          throw known(413, 'JSON_RESULT_TOO_LARGE', '结果超过 256KB，请用更深的 query 缩小范围。');
        return { value };
      },
    },
    {
      id: 'script.run',
      name: 'script_run',
      description:
        '在受控 worker 里跑一段 JavaScript（等价解释器）：无 require/process/fs/网络，input 为传入 JSON，console.log 收集到 logs，return 返回 JSON 值。支持 async/await、JSON/Math/Date/RegExp 等标准库。超时与内存有上限，崩了只死 worker。',
      sideEffects: 'execute',
      risk: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          code: { type: 'string', minLength: 1, maxLength: 64 * 1024 },
          input: {},
          timeoutMs: { type: 'integer', minimum: 100, maximum: SCRIPT_MAX_TIMEOUT_MS },
        },
        required: ['code'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      execute: (args, context) => runScript(args, context),
    },
    {
      id: 'sqlite.query',
      name: 'sqlite_query',
      description:
        '只读查询项目目录内的 SQLite 数据库（SELECT/WITH/PRAGMA/EXPLAIN，params 为 ? 占位参数数组）。数据库以 readOnly 打开，不会改文件。',
      sideEffects: 'none',
      risk: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 1024 },
          sql: { type: 'string', minLength: 1, maxLength: 8192 },
          params: { type: 'array', maxItems: 64 },
          maxRows: { type: 'integer', minimum: 1, maximum: SQLITE_MAX_ROWS },
        },
        required: ['path', 'sql'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        if (!/^\s*(select|with|pragma|explain)\b/i.test(args.sql) || /;\s*\S/.test(args.sql))
          throw known(400, 'SQLITE_READONLY', 'sqlite_query 仅接受单条 SELECT/WITH/PRAGMA/EXPLAIN；写操作用 sqlite_exec。');
        const root = await projectRoot(resolveProjectDirectory, context);
        const target = await existingTarget(root, args.path);
        const db = await openSqlite(target, { readOnly: true });
        try {
          const rows = db.prepare(args.sql).all(...(args.params ?? []));
          const maxRows = args.maxRows ?? 200;
          return {
            path: displayPath(root, target),
            rows: rows.slice(0, maxRows).map(jsonSafeRow),
            rowCount: rows.length,
            truncated: rows.length > maxRows,
          };
        } catch (error) {
          if (error.code) throw error;
          throw known(400, 'SQLITE_QUERY_FAILED', `查询失败：${error.message}`);
        } finally {
          db.close();
        }
      },
    },
    {
      id: 'sqlite.exec',
      name: 'sqlite_exec',
      description:
        '对项目目录内的 SQLite 数据库执行写语句（CREATE/INSERT/UPDATE/DELETE 等，params 为 ? 占位参数；文件不存在则创建）。回报 changes 与 lastInsertRowid。',
      sideEffects: 'write',
      risk: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 1024 },
          sql: { type: 'string', minLength: 1, maxLength: 8192 },
          params: { type: 'array', maxItems: 64 },
        },
        required: ['path', 'sql'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const root = await projectRoot(resolveProjectDirectory, context);
        const target = lexicalTarget(root, args.path);
        if (target === root) throw known(400, 'TOOL_PATH_NOT_FILE', '不能把项目根目录当作数据库。');
        const parent = path.dirname(target);
        await mkdir(parent, { recursive: true });
        const actualParent = await realpath(parent).catch(() => null);
        if (!actualParent || !(actualParent === root || actualParent.startsWith(`${root}${path.sep}`)))
          throw known(403, 'PATH_OUTSIDE_PROJECT', '父目录经符号链接指向项目目录外，已拒绝。');
        const finalTarget = path.join(actualParent, path.basename(target));
        const existing = await lstat(finalTarget).catch(() => null);
        if (existing?.isSymbolicLink())
          throw known(403, 'PATH_OUTSIDE_PROJECT', '目标是符号链接，已拒绝写入。');
        const db = await openSqlite(finalTarget, { readOnly: false });
        try {
          const result = db.prepare(args.sql).run(...(args.params ?? []));
          return {
            path: displayPath(root, finalTarget),
            changes: Number(result.changes),
            lastInsertRowid: Number(result.lastInsertRowid),
          };
        } catch (error) {
          throw known(400, 'SQLITE_EXEC_FAILED', `执行失败：${error.message}`);
        } finally {
          db.close();
        }
      },
    },
  ];
}
