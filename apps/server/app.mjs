import http from 'node:http';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { LocalDirectoryAdapter } from './local-directory-adapter.mjs';
import { EmbeddedMagpieRuntime, defaultEmbeddedMagpieOptions } from './magpie-runtime.mjs';
import { EmbeddedMagpieManagement } from './magpie-management.mjs';
import { MagpieAdapter } from './magpie-adapter.mjs';
import { AppError } from './errors.mjs';
import { ChatStore } from './chat-store.mjs';
import { createAboutService } from './about-update.mjs';
import { createGitOps } from './git-ops.mjs';
import { scheduleSelfRestart, consumeRestartLock } from './restart.mjs';
import { claimUpdateWake } from '../core/local-update-tools.mjs';
import { randomUUID } from 'node:crypto';
import { CHAT_LIMITS, ROOT_CONVERSATION_ID, ROOT_PROJECT_ID } from '../shared/chat-contract.mjs';
import { createCapabilityService } from '../core/capability-service.mjs';
import { fields } from '../core/validation.mjs';
import { APP_VERSION, BUILD_ID } from '../core/version.mjs';
import { ApprovalRegistry, runAgentLoop } from './agent-loop.mjs';
import {
  applyRollingSummary,
  compactHistory,
  undoRollingSegment,
  SUMMARY_SYSTEM_PROMPT,
} from './context-compaction.mjs';
import { argumentsSummary } from '../core/tool-settings.mjs';
import { AttachmentStore, resolveProjectMedia, serveMediaFile } from './attachments.mjs';
import { Scheduler } from './scheduler.mjs';
import { TaskBoard } from './task-board.mjs';
import { SubagentManager } from './subagents.mjs';
import { buildReplyDoneNotification, buildTaskEndNotification } from './task-notification.mjs';
import { summarizeBackgroundTasks } from './background-tasks.mjs';
import { SUBAGENT_TOOL_NAMES } from '../core/subagent-tools.mjs';
import {
  probeService,
  restartService as supervisorRestart,
  serviceStatus,
  startGuardian,
  startService as supervisorStart,
  stopGuardian,
  stopService as supervisorStop,
  supervisorConfig,
} from '../core/service-supervisor.mjs';

const repositoryDirectory = fileURLToPath(new URL('../../', import.meta.url));
const DEFAULT_BODY_LIMIT = 64 * 1024;
const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.ico', 'image/x-icon'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.wasm', 'application/wasm'],
]);
const inside = (root, target) => target === root || target.startsWith(`${root}${path.sep}`);
const statIdentity = (value) => `${value.dev}:${value.ino}`;
const GATEWAY_MUTATIONS = new Map([
  ['/api/model-gateway/providers/save', 'saveProvider'],
  ['/api/model-gateway/providers/delete', 'deleteProvider'],
  ['/api/model-gateway/groups/save', 'saveGroup'],
  ['/api/model-gateway/groups/delete', 'deleteGroup'],
  ['/api/model-gateway/redact-rules', 'saveRedactRules'],
]);

// Same CJK-aware token heuristic as the web UI (Chat.tsx).
function estimateTokens(text) {
  let cjk = 0;
  for (const ch of text) if (/[\u3400-\u9fff\uf900-\ufaff]/u.test(ch)) cjk += 1;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

function sendJson(response, status, value) {
  if (response.destroyed || response.writableEnded) return;
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  response.end(body);
}

function allowMethod(request, response, methods) {
  if (!methods.includes(request.method)) {
    response.setHeader('Allow', methods.join(', '));
    throw new AppError(405, 'METHOD_NOT_ALLOWED', `此接口仅接受 ${methods.join('、')} 请求。`);
  }
}

function requestLocation(request) {
  const host = request.headers.host;
  if (typeof host !== 'string' || !host || /[\s/\\@?#]/.test(host))
    throw new AppError(400, 'INVALID_HOST', '请求 Host 格式错误。');
  const protocol = request.socket.encrypted ? 'https:' : 'http:';
  let base;
  try {
    base = new URL(`${protocol}//${host}`);
  } catch {
    throw new AppError(400, 'INVALID_HOST', '请求 Host 格式错误。');
  }
  const target = request.url ?? '/';
  if (!target.startsWith('/') || target.startsWith('//'))
    throw new AppError(400, 'INVALID_PATH', '请求路径格式错误。');
  let pathname;
  try {
    pathname = decodeURIComponent(target.split('?')[0]);
  } catch {
    throw new AppError(400, 'INVALID_PATH', '请求路径包含错误的编码。');
  }
  if (request.headers.origin !== undefined) {
    // A Magpie plugin page's sandboxed frame sends Origin: null; its
    // token path is the credential Magpie enforces (3.3.5). Everywhere
    // else an opaque or foreign origin stays refused.
    const pluginPagePath =
      pathname.startsWith('/_magpie/plugin/') || pathname.startsWith('/magpie/_magpie/plugin/');
    if (!(pluginPagePath && request.headers.origin === 'null')) {
      let origin;
      try {
        origin = new URL(request.headers.origin);
      } catch {
        /* handled below */
      }
      if (
        !origin ||
        origin.origin === 'null' ||
        origin.origin !== base.origin ||
        origin.username ||
        origin.password ||
        origin.pathname !== '/' ||
        origin.search ||
        origin.hash
      )
        throw new AppError(403, 'ORIGIN_NOT_ALLOWED', '请求来源与当前服务不同源。');
    }
  }
  if (pathname.includes('\0') || pathname.includes('\\'))
    throw new AppError(400, 'INVALID_PATH', '请求路径包含受限字符。');
  if (pathname.split('/').some((segment) => segment === '..' || segment === '.'))
    throw new AppError(403, 'PATH_OUTSIDE_STATIC_ROOT', '请求路径超出静态资源目录。');
  return { pathname, origin: base.origin };
}

function requireMutationHeaders(request) {
  if (request.headers['x-m-aigent'] !== '1')
    throw new AppError(403, 'CLIENT_HEADER_REQUIRED', '变更请求请携带 X-M-Aigent: 1。');
  const contentType = request.headers['content-type'];
  if (
    typeof contentType !== 'string' ||
    contentType.split(';')[0].trim().toLowerCase() !== 'application/json'
  )
    throw new AppError(415, 'JSON_CONTENT_TYPE_REQUIRED', '变更请求请使用 application/json。');
  const charset = /;\s*charset\s*=\s*"?([^;"\s]+)/i.exec(contentType)?.[1];
  if (charset && !/^utf-?8$/i.test(charset))
    throw new AppError(415, 'UTF8_REQUIRED', 'JSON 请求体请使用 UTF-8 编码。');
}

function gatewayQuery(request, origin, allowed = []) {
  const parameters = new URL(request.url, origin).searchParams;
  for (const name of parameters.keys()) {
    if (!allowed.includes(name) || parameters.getAll(name).length !== 1)
      throw new AppError(400, 'INVALID_GATEWAY_QUERY', '网关接口仅接受指定的单值业务查询参数。');
  }
  return parameters;
}

function readJson(request, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let failed = false;
    const chunks = [];
    const fail = (error) => {
      if (failed) return;
      failed = true;
      chunks.length = 0;
      reject(error);
    };
    const length = request.headers['content-length'];
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > limit)) {
      fail(new AppError(413, 'BODY_TOO_LARGE', `JSON 请求体请控制在 ${limit} 字节以内。`));
      request.resume();
      return;
    }
    request.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit)
        fail(new AppError(413, 'BODY_TOO_LARGE', `JSON 请求体请控制在 ${limit} 字节以内。`));
      else chunks.push(chunk);
    });
    request.on('end', () => {
      if (failed) return;
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
        resolve(JSON.parse(text));
      } catch {
        fail(new AppError(400, 'INVALID_JSON', '请求体应为有效的 UTF-8 JSON。'));
      }
    });
    request.on('aborted', () => fail(new AppError(400, 'REQUEST_ABORTED', '请求体传输已中断。')));
    request.on('error', (error) =>
      fail(new AppError(400, 'REQUEST_READ_FAILED', '请求体读取失败。', {}, { cause: error })),
    );
  });
}

function staticHandler(directory) {
  let canonicalRoot;
  let rootIdentity;
  async function root() {
    try {
      const currentRoot = await realpath(directory);
      const stat = await lstat(currentRoot, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error('static root is not a directory');
      if (canonicalRoot && (currentRoot !== canonicalRoot || statIdentity(stat) !== rootIdentity))
        throw new AppError(503, 'STATIC_ROOT_CHANGED', '静态资源目录已变更，请重启服务后重试。');
      canonicalRoot = currentRoot;
      rootIdentity = statIdentity(stat);
      return canonicalRoot;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        503,
        'STATIC_UNAVAILABLE',
        '前端静态资源尚未就绪，请先构建 apps/web/dist。',
        {},
        { cause: error },
      );
    }
  }
  async function openFile(rootDirectory, filename) {
    const candidate = path.resolve(rootDirectory, `.${filename}`);
    if (!inside(rootDirectory, candidate))
      throw new AppError(403, 'PATH_OUTSIDE_STATIC_ROOT', '请求路径超出静态资源目录。');
    let handle;
    try {
      const actualPath = await realpath(candidate);
      if (!inside(rootDirectory, actualPath))
        throw new AppError(403, 'PATH_OUTSIDE_STATIC_ROOT', '静态资源链接指向目录外部。');
      handle = await open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile()) {
        await handle.close();
        return null;
      }
      const openedPath =
        process.platform === 'linux'
          ? await realpath(`/proc/self/fd/${handle.fd}`)
          : await realpath(candidate);
      if (!inside(rootDirectory, openedPath))
        throw new AppError(403, 'PATH_OUTSIDE_STATIC_ROOT', '静态资源在读取时发生目录外替换。');
      const currentRoot = await root();
      if (currentRoot !== rootDirectory)
        throw new AppError(503, 'STATIC_ROOT_CHANGED', '静态资源目录已变更。');
      return { handle, stat, filename: actualPath };
    } catch (error) {
      await handle?.close();
      if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) return null;
      if (error.code === 'ELOOP')
        throw new AppError(403, 'STATIC_SYMLINK', '静态资源符号链接未通过目录核对。');
      if (error instanceof AppError) throw error;
      throw new AppError(
        500,
        'STATIC_READ_FAILED',
        '静态资源读取失败，请检查文件权限。',
        {},
        { cause: error },
      );
    }
  }
  return async (request, response, pathname) => {
    allowMethod(request, response, ['GET', 'HEAD']);
    const rootDirectory = await root();
    let opened = await openFile(rootDirectory, pathname === '/' ? '/index.html' : pathname);
    const assetPath = pathname === '/assets' || pathname.startsWith('/assets/');
    const acceptsHtml =
      !request.headers.accept || /(?:text\/html|\*\/\*)/i.test(request.headers.accept);
    if (!opened && !assetPath && !path.extname(pathname) && acceptsHtml)
      opened = await openFile(rootDirectory, '/index.html');
    if (!opened) throw new AppError(404, 'STATIC_NOT_FOUND', '未找到所请求的静态资源。');
    const isIndex = path.basename(opened.filename) === 'index.html';
    const isHashedAsset =
      assetPath && /-[A-Za-z0-9_-]{8,}\.[^.]+$/.test(path.basename(opened.filename));
    response.writeHead(200, {
      'Content-Type':
        MIME.get(path.extname(opened.filename).toLowerCase()) ?? 'application/octet-stream',
      'Content-Length': String(opened.stat.size),
      // index.html must never be cached, otherwise mobile browsers keep
      // loading the previous build's hashed assets after an update.
      // Hashed assets are content-addressed, so they can be immutable.
      'Cache-Control': isIndex
        ? 'no-store, no-cache, must-revalidate'
        : isHashedAsset
          ? 'public, max-age=31536000, immutable'
          : 'no-cache',
      ...(isIndex ? { Pragma: 'no-cache', Expires: '0' } : {}),
    });
    if (request.method === 'HEAD') {
      await opened.handle.close();
      response.end();
      return;
    }
    await pipeline(opened.handle.createReadStream(), response);
  };
}

/** Returns an initialized, not-yet-listening http.Server. No long-running service starts on import. */
export async function createApp(options = {}) {
  const rootDirectory = options.rootDirectory ?? process.env.MAIGENT_ROOT ?? os.homedir();
  const dataDirectory =
    options.dataDirectory ??
    process.env.MAIGENT_DATA_DIR ??
    path.join(repositoryDirectory, '.data');
  const staticDirectory = path.resolve(
    options.staticDirectory ?? path.join(repositoryDirectory, 'apps/web/dist'),
  );
  const bodyLimit = options.bodyLimit ?? DEFAULT_BODY_LIMIT;
  if (!Number.isSafeInteger(bodyLimit) || bodyLimit < 1)
    throw new AppError(500, 'INVALID_BODY_LIMIT', 'bodyLimit 应为正整数字节数。');
  const autoStartEmbedded =
    options.autoStartEmbedded === undefined ? true : options.autoStartEmbedded;
  if (typeof autoStartEmbedded !== 'boolean')
    throw new AppError(500, 'INVALID_AUTO_START_EMBEDDED', 'autoStartEmbedded 应为布尔值。');
  const adapter = options.adapter ?? new LocalDirectoryAdapter({ rootDirectory, dataDirectory });
  let chatStore;
  let capabilities;
  let modelGateway;
  // Live run context per conversation (permission tier, model,
  // unattended, depth, parent stream) so subagent_spawn inherits the
  // parent's ceiling instead of amplifying it. Depth 1 = subagent.
  const runContexts = new Map();
  let subagentManager = null;
  const PERMISSION_RANK = { off: 0, 'read-only': 1, 'auto-review': 2, workspace: 3, full: 4 };
  const subagentHandler = {
    async spawn(args, context) {
      if (!subagentManager) throw new AppError(503, 'SUBAGENT_NOT_READY', '子代理尚未就绪。');
      const parent = runContexts.get(context.conversationId);
      if (parent?.depth >= 1 || subagentManager.isSubagentConversation(context.conversationId))
        throw new AppError(
          403,
          'SUBAGENT_NESTED_FORBIDDEN',
          '子代理不能再派子代理（嵌套深度上限 1）。请自己完成，或把结果交回主对话再派。',
        );
      const settings = await capabilities.getToolSettings();
      const parentPermission =
        parent?.permissionMode && parent.permissionMode in PERMISSION_RANK
          ? parent.permissionMode
          : settings.permissionMode;
      if (!context.projectId)
        throw new AppError(
          500,
          'PROJECT_CONTEXT_MISSING',
          '父会话缺少 projectId，无法确定子代理项目目录，已拒绝派活。',
        );
      const item = await subagentManager.spawn({
        task: args.task,
        label: args.label,
        kind: args.kind ?? 'ephemeral',
        model: args.model ?? parent?.model ?? undefined,
        parentConversationId: context.conversationId,
        projectId: context.projectId,
        // Inherit the parent conversation's tier exactly (2.9.6):
        // a requested lower tier in the spawn arguments used to
        // strand the child read-only / asking for approvals while
        // the main conversation sat at 完全权限. The child works
        // with the same authorization the user gave the parent —
        // no more, no less.
        permissionMode: parentPermission,
        reasoningEffort: parent?.reasoningEffort ?? undefined,
        fastMode: parent?.fastMode === true,
        unattended: parent?.unattended === true,
      });
      return {
        id: item.id,
        label: item.label,
        kind: item.kind,
        status: item.status,
        note:
          item.kind === 'session'
            ? '子会话已在后台运行（长期保留，可 subagent_send 续跑）。主代理留在前台：简短告诉用户已派活，继续接问题和聊天，不要轮询等待。每轮完成结果以隐藏交接通知回到你这里，届时再汇总汇报，不要原样转发回报。'
            : '一次性子代理已在后台运行（跑完交接即丢弃，不能续跑）。主代理留在前台：简短告诉用户已派活，继续接问题和聊天，不要轮询等待。完成后结果以隐藏交接通知回到你这里，届时再汇总汇报，不要原样转发子代理回报。',
      };
    },
    async list() {
      if (!subagentManager) return { subagents: [] };
      return {
        subagents: subagentManager.list().map((item) => ({
          id: item.id,
          label: item.label,
          kind: item.kind ?? 'ephemeral',
          status: item.status,
          task: item.task.slice(0, 300),
          conversationId: item.conversationId,
          durationMs: item.durationMs,
          result: item.result ? item.result.slice(0, 2000) : null,
          error: item.error,
        })),
      };
    },
    async send(args, context) {
      if (!subagentManager) throw new AppError(503, 'SUBAGENT_NOT_READY', '子代理尚未就绪。');
      if (runContexts.get(context.conversationId)?.depth >= 1)
        throw new AppError(403, 'SUBAGENT_NESTED_FORBIDDEN', '子代理不能指挥其他子代理。');
      const item = await subagentManager.send(args.id, args.message);
      return { id: item.id, status: item.status, queued: item.queued };
    },
    async close(args, context) {
      if (!subagentManager) throw new AppError(503, 'SUBAGENT_NOT_READY', '子代理尚未就绪。');
      if (runContexts.get(context.conversationId)?.depth >= 1)
        throw new AppError(403, 'SUBAGENT_NESTED_FORBIDDEN', '子代理不能停止其他子代理。');
      const item = subagentManager.get(args.id);
      if (!item) throw new AppError(404, 'SUBAGENT_NOT_FOUND', '未找到该子代理。');
      return { id: args.id, stopped: subagentManager.close(args.id), status: item.status };
    },
  };
  try {
    await adapter.initialize();
    // Own a private runtime; never discover or connect to an existing user gateway.
    modelGateway =
      options.modelGateway ??
      new EmbeddedMagpieManagement({
        dataDirectory: adapter.dataDirectory ?? dataDirectory,
        runtime:
          options.magpieRuntime ??
          new EmbeddedMagpieRuntime({
            ...defaultEmbeddedMagpieOptions(adapter.dataDirectory ?? dataDirectory),
            ...options.magpieOptions,
          }),
      });
    chatStore =
      options.chatStore ??
      new ChatStore({
        rootDirectory: adapter.rootDirectory,
        dataDirectory: adapter.dataDirectory ?? dataDirectory,
        adapter,
      });
    await chatStore.initialize();
    capabilities = await createCapabilityService({
      ...options.capabilityOptions,
      adapter,
      chatStore,
      dataDirectory: adapter.dataDirectory ?? dataDirectory,
      subagentHandler,
    });
    // Fixtures may keep the owned runtime stopped; injected gateways retain their own lifecycle.
    if (options.modelGateway != null || autoStartEmbedded) await modelGateway.initialize?.();
  } catch (error) {
    // Initialization may have acquired descriptors before a later subsystem fails.
    await Promise.allSettled([
      Promise.resolve().then(() => capabilities?.close()),
      Promise.resolve().then(() => modelGateway?.close()),
    ]);
    await Promise.allSettled([
      Promise.resolve().then(() => chatStore?.close()),
      Promise.resolve().then(() => adapter.close()),
    ]);
    throw error;
  }
  const bootId = randomUUID();
  // A/B slot boot-instance nonce (3.4.4): the Android host generates
  // one per pending-slot flip, passes it via MAIGENT_BOOT_NONCE when
  // starting the new slot, and only confirms the slot when /api/health
  // echoes it back. Version alone cannot tell a same-version rebuild
  // (self-repair without a version bump) from a still-running old
  // process. M-Aigent's own identifier; absent on desktop/normal
  // starts, where health reports null.
  const bootNonce =
    typeof process.env.MAIGENT_BOOT_NONCE === 'string' &&
    /^[A-Za-z0-9-]{8,128}$/.test(process.env.MAIGENT_BOOT_NONCE)
      ? process.env.MAIGENT_BOOT_NONCE
      : null;
  let appRef = null;
  // Self-restart is only enabled when the process was started as the real
  // server (server.mjs main / launcher). Embedded/test instances must never
  // exit their host process.
  const restartService =
    options.selfRestart === true
      ? async (wake) => {
          const address = appRef?.address();
          if (!address || typeof address !== 'object')
            throw new Error('服务尚未监听，无法确定重启端口。');
          scheduleSelfRestart({
            projectDirectory: repositoryDirectory,
            dataDirectory: adapter.dataDirectory ?? dataDirectory,
            host: address.address,
            port: address.port,
            wake,
          });
          // Give the HTTP response time to flush, then shut down cleanly
          // and exit so the guardian can take over the port.
          setTimeout(() => {
            appRef
              .shutdown()
              .catch(() => {})
              .finally(() => process.exit(0));
          }, 800);
        }
      : undefined;
  const aboutService =
    options.aboutService ??
    createAboutService({
      projectDirectory: repositoryDirectory,
      dataDirectory: adapter.dataDirectory ?? dataDirectory,
      magpieStop:
        typeof modelGateway.disconnect === 'function' ? () => modelGateway.disconnect() : undefined,
      magpieStart:
        typeof modelGateway.connect === 'function' ? () => modelGateway.connect({}) : undefined,
      restartService,
    });
  const gitOps = options.gitOps ?? createGitOps({ projectDirectory: repositoryDirectory });
  // Own bridge service supervision: health / 拉起 / 停止 / 重启 /
  // guardian, shared with the standalone bridge process
  // (scripts/bridge.mjs). Config follows the actual listen address
  // when known so status-page actions target this very service.
  const bridgeSupervisor = options.bridgeSupervisor ?? {};
  const supervisorCfg = () => {
    if (bridgeSupervisor.config) return bridgeSupervisor.config;
    const address = appRef?.address();
    return supervisorConfig(process.env, {
      projectDirectory: repositoryDirectory,
      dataDirectory: adapter.dataDirectory ?? dataDirectory,
      ...(address && typeof address === 'object'
        ? { host: address.address === '::' ? '127.0.0.1' : address.address, port: address.port }
        : {}),
      ...(bridgeSupervisor.command ? { command: bridgeSupervisor.command } : {}),
    });
  };
  const supervisorDeps = bridgeSupervisor.deps ?? {};
  const selfStop =
    options.selfRestart === true
      ? () => {
          setTimeout(() => {
            appRef
              .shutdown()
              .catch(() => {})
              .finally(() => process.exit(0));
          }, 800);
        }
      : undefined;
  async function bridgeServiceAction(action) {
    const config = supervisorCfg();
    if (action === 'health') {
      const health = await probeService(config);
      return {
        ok: health.running,
        action,
        ...health,
        message: health.running
          ? `健康检查通过：M-Aigent ${health.version ?? ''} 运行中。`
          : health.reachable
            ? '端口有响应但不是 M-Aigent。'
            : '健康检查未通过：服务未运行，可点「拉起服务」。',
        service: await serviceStatus(config, supervisorDeps),
      };
    }
    if (action === 'start') {
      const result = await supervisorStart(config, supervisorDeps);
      return { ...result, service: await serviceStatus(config, supervisorDeps) };
    }
    if (action === 'stop') {
      const result = await supervisorStop(config, supervisorDeps);
      if (!result.ok && result.self && selfStop) {
        selfStop();
        return {
          ok: true,
          action,
          stopping: true,
          message: '服务正在停止。桥守护若在运行，会把它拉回来；想彻底停请先停守护。',
        };
      }
      return { ...result, service: await serviceStatus(config, supervisorDeps) };
    }
    if (action === 'restart') {
      // Inside the real server, restart goes through the existing
      // guardian handoff (scheduleSelfRestart); the supervisor path
      // is for the standalone bridge / external control.
      if (restartService) {
        const result = await aboutService.restartApp();
        return {
          ok: result.restarting === true,
          action,
          restarting: result.restarting === true,
          message: result.message,
        };
      }
      const result = await supervisorRestart(config, supervisorDeps);
      return { ...result, service: await serviceStatus(config, supervisorDeps) };
    }
    if (action === 'guardian-start') {
      const result = startGuardian(config, supervisorDeps);
      return { ...result, service: await serviceStatus(config, supervisorDeps) };
    }
    if (action === 'guardian-stop') {
      const result = stopGuardian(config);
      return { ...result, service: await serviceStatus(config, supervisorDeps) };
    }
    throw new AppError(400, 'INVALID_BRIDGE_ACTION', '桥服务动作不识别。');
  }
  const serveStatic = staticHandler(staticDirectory);
  const approvals = new ApprovalRegistry();
  const bootAt = Date.now();
  // In-flight generations for the status page 任务 tab (real data).
  const activeGenerations = new Map();
  // Live streaming runs that accept mid-generation user appends
  // (纠偏): queue + pending-append count per conversation. The agent
  // loop drains the queue before its next model round; appends that
  // arrive after its final drain auto-run as a follow-up turn in the
  // same stream, so an append is never lost or duplicated.
  const activeRuns = new Map();
  // Live snapshot for a server-side run with no SSE client (wake
  // turn, subagent child): deltas/tool steps/approvals accumulate
  // here and the generation endpoint serves them, so opening that
  // conversation shows the workflow as it happens instead of
  // nothing until the finished reply lands (2.9.7: 子代理干活要
  // 显示工作流）.
  const createLiveSnapshot = () => {
    const live = { text: '', reasoning: '', toolSteps: [], approvals: [], timeline: [] };
    const text = (chunk) => {
      live.text += chunk;
      const last = live.timeline.at(-1);
      if (last?.kind === 'text') last.text += chunk;
      else live.timeline.push({ kind: 'text', text: chunk });
    };
    const event = (name, data) => {
      if (name === 'tool_call') {
        const exists = live.toolSteps.some((step) => step.callId === data.callId);
        if (exists) {
          for (const step of live.toolSteps)
            if (step.callId === data.callId) {
              step.status = data.status;
              if (data.progress) step.progress = data.progress;
            }
        } else {
          live.toolSteps.push({
            callId: data.callId,
            name: data.name,
            argumentsSummary: data.argumentsSummary ?? '',
            risk: data.risk ?? 'write',
            status: data.status,
            ...(data.progress ? { progress: data.progress } : {}),
          });
          live.timeline.push({ kind: 'tool', callId: data.callId });
        }
      } else if (name === 'tool_result') {
        const step = live.toolSteps.find((entry) => entry.callId === data.callId);
        if (step) {
          step.status = data.status;
          step.durationMs = data.durationMs;
          step.summary = data.summary;
          delete step.progress;
          // Island latch (3.2.2): background-tasks keeps a finished
          // screen/vscreen step's island state for a few seconds.
          step.endedAt = Date.now();
        } else {
          live.toolSteps.push({
            callId: data.callId,
            name: data.name,
            argumentsSummary: '',
            risk: 'write',
            status: data.status,
            durationMs: data.durationMs,
            summary: data.summary,
            endedAt: Date.now(),
          });
          live.timeline.push({ kind: 'tool', callId: data.callId });
        }
      } else if (name === 'approval_request') {
        if (!live.approvals.some((item) => item.approvalId === data.approvalId)) {
          live.approvals.push({ ...data });
          live.timeline.push({ kind: 'approval', approvalId: data.approvalId });
        }
      } else if (name === 'webpage_card') {
        live.timeline.push({
          kind: 'webpage',
          url: data.url,
          ...(data.title ? { title: data.title } : {}),
          ...(data.message ? { message: data.message } : {}),
          ...(data.thumbnail ? { thumbnail: data.thumbnail } : {}),
        });
      } else if (name === 'tools_fallback') {
        live.text = '';
        live.timeline = live.timeline.filter((item) => item.kind !== 'text');
        live.timeline.push({
          kind: 'note',
          text: data?.reason || '该模型不支持工具，已回退纯聊天',
        });
        live.toolsFallback = data?.reason || '该模型不支持工具，已回退纯聊天';
      }
    };
    const reset = () => {
      live.text = '';
      live.reasoning = '';
      live.toolSteps = [];
      live.approvals = [];
      live.timeline = [];
      delete live.toolsFallback;
    };
    return { live, text, event, reset };
  };
  // Generation lifecycle log (ids + reason only, never content or
  // credentials): why a run ended must be answerable after the fact
  // instead of a bare 已停止生成. Ring of the last 100 events, also
  // mirrored to stdout so the host boot log carries it.
  const generationLog = [];
  const logGeneration = (event) => {
    const entry = { at: new Date().toISOString(), ...event };
    generationLog.push(entry);
    if (generationLog.length > 100) generationLog.splice(0, generationLog.length - 100);
    console.log(`[generation] ${JSON.stringify(entry)}`);
  };
  const attachmentStore = new AttachmentStore(adapter.dataDirectory ?? dataDirectory);

  // Reply-done notification (3.1.0): Node posts it itself when a
  // conversation reply completes (normal send, wake turn, scheduled
  // task) — the model never has to remember host_notify. Fire and
  // forget; notifyReplyDone never throws, and the host skips it
  // while the app is in the foreground.
  const notifyReplyDone = (conversationId, replyText, options) => {
    void capabilities
      .notifyReplyDone(buildReplyDoneNotification(conversationId, replyText), options)
      .catch(() => {});
  };

  // Scheduled tasks: each run opens a fresh conversation in the task's
  // project and runs the agent loop unattended (approval-needing tools
  // are auto-denied and recorded, never left hanging).
  const runScheduledTask = async (task, { signal }) => {
    if (typeof modelGateway.chat !== 'function')
      throw new AppError(409, 'MODEL_NOT_CONFIGURED', '尚未配置可用模型，定时任务无法运行。');
    const conversationId = `scheduled-${randomUUID()}`;
    await chatStore.createConversation({
      id: conversationId,
      projectId: task.projectId,
      title: `定时任务：${task.name}`.slice(0, 120),
    });
    const userMessageId = `scheduled-user-${randomUUID()}`;
    const saved = await chatStore.appendUserMessage(conversationId, {
      id: userMessageId,
      text: task.prompt,
    });
    const generationId = randomUUID();
    activeGenerations.set(generationId, {
      id: generationId,
      conversationId,
      model: task.model ?? null,
      startedAt: new Date().toISOString(),
      scheduledTask: task.name,
      prompt: String(task.prompt ?? '').slice(0, 200),
    });
    const snapshot = createLiveSnapshot();
    const startedAt = Date.now();
    // No activeRuns entry here: scheduled runs have no live append
    // queue and must not be mistaken for an interactive run (browser
    // event routing, append endpoint) — progress is on the status
    // page via activeGenerations.
    activeRuns.set(conversationId, {
      queue: [],
      pending: 0,
      accepting: false,
      live: snapshot.live,
      generationId,
      startedAt: new Date().toISOString(),
      stop: () => false,
    });
    runContexts.set(conversationId, {
      depth: 0,
      projectId: task.projectId,
      permissionMode: task.permissionMode,
      model: task.model ?? undefined,
      unattended: true,
    });
    try {
      const reply = await runAgentLoop({
        ...(await rollingSummaryProps(conversationId)),
        modelGateway,
        capabilities,
        approvals,
        conversationId,
        history: await withPersonaContext(
          conversationId,
          await modelHistory(conversationId, saved.conversation.messages),
        ),
        model: task.model ?? process.env.MAIGENT_MODEL,
        permissionMode: task.permissionMode,
        unattended: true,
        signal,
        sendEvent: snapshot.event,
        onDelta: snapshot.text,
        onReasoning: (text) => {
          snapshot.live.reasoning += text;
        },
      });
      await chatStore.appendAssistantMessage(conversationId, {
        text: reply.content || '（模型没有返回文本）',
        toolSteps: reply.toolStepDetails,
        segments: reply.segments,
        ...(reply.toolsFallback ? { note: reply.fallbackReason || '该模型不支持工具，已回退纯聊天' } : {}),
        stats: {
          model: reply.model ?? task.model,
          durationMs: Date.now() - startedAt,
          usage: reply.usage ?? null,
        },
        anchorUserMessageId: userMessageId,
      });
      notifyReplyDone(conversationId, reply.content);
      return { conversationId };
    } catch (error) {
      const partial =
        typeof error?.partialContent === 'string' && error.partialContent.trim()
          ? error.partialContent
          : null;
      await chatStore
        .appendAssistantMessage(conversationId, {
          text: partial
            ? `${partial}\n\n[定时任务生成中断：${String(error?.message ?? '运行失败。').slice(0, 300)}]`
            : `定时任务运行失败（${error?.code ?? 'MODEL_CALL_FAILED'}）：${String(error?.message ?? '运行失败。').slice(0, 300)}`,
          status: partial ? 'completed' : 'failed',
          toolSteps: error?.toolStepDetails ?? [],
          segments: error?.segments ?? [],
          stats: { model: task.model, durationMs: Date.now() - startedAt },
          anchorUserMessageId: userMessageId,
        })
        .catch(() => {});
      error.conversationId = conversationId;
      throw error;
    } finally {
      activeGenerations.delete(generationId);
      activeRuns.delete(conversationId);
      runContexts.delete(conversationId);
    }
  };
  let scheduler = null;

  // Model history from stored messages: receipts and failed replies
  // never reach the model, and an assistant row mirrors its currently
  // selected version, so switched-away versions stay out too.
  const modelHistory = async (conversationId, messages) => {
    // 3.3.7: no more silent slice(-20). The full history goes to the
    // compaction layer, which summarises older turns when over the
    // threshold and says so; the stored record is never trimmed.
    const kept = messages.filter(
      (message) =>
        message.kind !== 'receipt' &&
        message.status !== 'failed' &&
        typeof message.text === 'string' &&
        (message.text.trim() || message.attachments?.length),
    );
    // Only the most recent image-bearing messages carry image payloads;
    // older ones keep their [附件：…] text marker.
    const imageMessageIds = new Set(
      kept
        .filter(
          (message) =>
            message.role === 'user' &&
            message.attachments?.some(
              (entry) => typeof entry === 'object' && entry.kind === 'image',
            ),
        )
        .slice(-4)
        .map((message) => message.id),
    );
    const history = [];
    for (const message of kept) {
      const names = (message.attachments ?? []).map((entry) =>
        typeof entry === 'string' ? entry : entry.name,
      );
      const images = [];
      if (message.role === 'user' && imageMessageIds.has(message.id)) {
        for (const entry of message.attachments ?? []) {
          if (typeof entry === 'object' && entry.kind === 'image') {
            const image = await attachmentStore.readImage(conversationId, entry);
            if (image) images.push(image);
          }
        }
      }
      history.push({
        role: message.role,
        content:
          names.length && message.role === 'user'
            ? `${message.text}${message.text ? '\n' : ''}[附件：${names.join('、')}]`
            : message.text,
        ...(images.length ? { images } : {}),
      });
    }
    return history;
  };

  // Persona/memory injection: system prompt -> SOUL -> MEMORY -> history.
  const withPersonaContext = async (conversationId, history) => {
    try {
      const { conversation } = await chatStore.getConversation(conversationId);
      const lastUserText =
        [...history].reverse().find((message) => message.role === 'user')?.content ?? '';
      const context = await capabilities.personaMemory.contextMessages(
        conversation.projectId,
        typeof lastUserText === 'string' ? lastUserText : '',
      );
      return context.length ? [...context, ...history] : history;
    } catch {
      return history;
    }
  };

  // Rolling summary (3.3.8): load persisted segments for a send and
  // hand the loop a save callback. Failures degrade to no segments.
  const rollingSummaryProps = async (conversationId) => {
    let state = null;
    try {
      state = (await chatStore.getRollingSummary(conversationId)).state;
    } catch {
      state = null;
    }
    return {
      rollingSummaryState: state,
      onRollingSummaryState: async (next) => {
        await chatStore.saveRollingSummary(conversationId, next);
      },
    };
  };

  // 内建浏览器接管/交还通知 (2.7.17, quiet in 2.7.18): the host
  // BrowserActivity posts takeover/handover events here. They are
  // stored as hidden user rows — model history carries them, the
  // chat UI never renders them (user: 偷偷发给 AI，不用摆到对话里).
  // Assist flow (browser_push assist=true): the agent stops, a
  // 3-minute takeover countdown runs; takeover cancels it and the
  // agent waits for handover, handover wakes it, and expiry wakes
  // it to continue on its own instead of waiting forever.
  const wakeRunning = new Set();
  const wakeControllers = new Map();
  const BROWSER_ASSIST_TIMEOUT_MS = (() => {
    const value = Number(process.env.MAIGENT_BROWSER_ASSIST_TIMEOUT_MS);
    return Number.isSafeInteger(value) && value > 0 ? value : 180_000;
  })();
  const browserAssistPending = new Map();
  const browserUserControl = new Set();
  const resolveBrowserConversation = async (url) => {
    const active = [...activeRuns.entries()].find(([, run]) => run.accepting);
    if (active) return active[0];
    const { conversations } = await chatStore.listConversations();
    const usable = conversations
      .filter(
        (conversation) =>
          !conversation.id.startsWith('scheduled-') &&
          !conversation.id.startsWith('subagent-conv-'),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const hasCard = (conversation, wanted) =>
      conversation.messages.some((message) =>
        message.segments?.some(
          (segment) => segment.type === 'webpage' && (!wanted || segment.url === wanted),
        ),
      );
    const match =
      (url && usable.find((conversation) => hasCard(conversation, url))) ||
      usable.find((conversation) => hasCard(conversation, null)) ||
      usable[0];
    if (match) return match.id;
    await chatStore.createConversation({
      id: ROOT_CONVERSATION_ID,
      projectId: ROOT_PROJECT_ID,
    });
    return ROOT_CONVERSATION_ID;
  };
  // Server-side wake turn: a hidden note (browser handover, assist
  // timeout, subagent handoff) wakes the conversation's own agent
  // for one turn. The note is delivered TO the main agent — it is
  // never rendered as the assistant talking (2.9.6: 交接给主对话，
  // 不是夺舍主对话和用户聊天）; the main agent reads it and
  // reports in its own voice.
  const wakeConversation = async (conversationId, userMessageId, options = {}) => {
    if (typeof modelGateway.chat !== 'function' || wakeRunning.has(conversationId)) return false;
    wakeRunning.add(conversationId);
    const generationId = randomUUID();
    const controller = new AbortController();
    wakeControllers.set(conversationId, controller);
    const startedAt = Date.now();
    // Live snapshot of the woken turn (2.7.19): this run has no
    // SSE client, so its deltas/tool steps used to be discarded
    // and the chat showed nothing until the finished reply landed
    // （交还后 AI 干活没输出，干完才显示）. The run now records a
    // snapshot the generation endpoint serves; the chat page polls
    // it and renders the same streaming bubble as a normal send.
    const snapshot = createLiveSnapshot();
    const { live } = snapshot;
    const liveText = snapshot.text;
    const liveEvent = snapshot.event;
    const resetLive = snapshot.reset;
    const run = {
      queue: [],
      pending: 0,
      accepting: true,
      // No live SSE client: approvals surface through the pending
      // poll in the chat page; progress rides run.live instead.
      sendEvent: liveEvent,
      live,
      browserWake: true,
      wakeKind: options.kind ?? 'browser',
      generationId,
      startedAt: new Date(startedAt).toISOString(),
      stop: () => {
        if (controller.signal.aborted) return false;
        controller.abort();
        return true;
      },
    };
    activeRuns.set(conversationId, run);
    activeGenerations.set(generationId, {
      id: generationId,
      conversationId,
      model: null,
      startedAt: run.startedAt,
      browserHandover: (options.kind ?? 'browser') === 'browser',
      wakeKind: options.kind ?? 'browser',
    });
    try {
      const { conversation } = await chatStore.getConversation(conversationId);
      runContexts.set(conversationId, {
        depth: 0,
        projectId: conversation.projectId,
        permissionMode:
          options.permissionMode && options.permissionMode in PERMISSION_RANK
            ? options.permissionMode
            : (await capabilities.getToolSettings()).permissionMode,
        model: options.model ?? undefined,
        reasoningEffort: options.reasoningEffort ?? undefined,
        fastMode: options.fastMode === true,
        unattended: options.unattended === true,
      });
      const appendModelMessages = async (items) => {
        const { conversation: current } = await chatStore.getConversation(conversationId);
        const wanted = new Map(items.map((item, index) => [item.id, index]));
        const stored = current.messages
          .filter((message) => wanted.has(message.id))
          .sort((a, b) => wanted.get(a.id) - wanted.get(b.id));
        const history = await modelHistory(conversationId, stored);
        return history.map((entry, index) => ({
          ...entry,
          id: stored[index]?.id,
          text: stored[index]?.text ?? entry.content,
          ...(stored[index]?.hidden ? { hidden: true } : {}),
        }));
      };
      const drainAppend = async () => {
        if (!run.queue.length) return [];
        return appendModelMessages(run.queue.splice(0));
      };
      let history = await modelHistory(conversationId, conversation.messages);
      let anchorUserMessageId = userMessageId;
      let lastReplyContent = '';
      for (;;) {
        const reply = await runAgentLoop({
          ...(await rollingSummaryProps(conversationId)),
          modelGateway,
          capabilities,
          approvals,
          conversationId,
          history: await withPersonaContext(conversationId, history),
          // Same model the conversation last used, else service default.
          model:
            options.model ??
            [...conversation.messages].reverse().find((message) => message.stats?.model)?.stats
              .model ??
            process.env.MAIGENT_MODEL,
          permissionMode:
            options.permissionMode && options.permissionMode in PERMISSION_RANK
              ? options.permissionMode
              : (await capabilities.getToolSettings()).permissionMode,
          reasoningEffort: options.reasoningEffort,
          fastMode: options.fastMode === true,
          unattended: options.unattended === true,
          signal: controller.signal,
          sendEvent: liveEvent,
          drainAppend,
          onDelta: liveText,
          onReasoning: (text) => {
            live.reasoning += text;
          },
        });
        lastReplyContent = reply.content || '';
        await chatStore.appendAssistantMessage(conversationId, {
          text: reply.content || '（模型没有返回文本）',
          toolSteps: reply.toolStepDetails,
          segments: reply.segments,
          ...(reply.toolsFallback ? { note: reply.fallbackReason || '该模型不支持工具，已回退纯聊天' } : {}),
          stats: {
            model: reply.model ?? null,
            durationMs: Date.now() - startedAt,
            usage: reply.usage ?? null,
          },
          anchorUserMessageId,
        });
        // Persisted: the chat now renders this reply from history,
        // so the live snapshot restarts empty for any follow-up turn.
        resetLive();
        while (run.pending > 0) await new Promise((resolve) => setTimeout(resolve, 10));
        // Takeover already happened mid-generation: the hidden note
        // is persisted for the handover wake's history; do not run
        // a follow-up turn just to say "waiting".
        if (
          reply.browserAssist &&
          run.queue.length &&
          run.queue.every((item) => item.browserEvent === 'takeover')
        )
          run.queue.splice(0);
        if (reply.browserAssist && !run.queue.length && !controller.signal.aborted)
          startBrowserAssist(conversationId, reply.browserAssist);
        if (!run.queue.length || controller.signal.aborted) break;
        const appends = await appendModelMessages(run.queue.splice(0));
        history = [
          ...history,
          { role: 'assistant', content: reply.content },
          ...appends.map((append) => ({ role: 'user', content: append.content })),
        ];
        anchorUserMessageId = appends.at(-1)?.id ?? anchorUserMessageId;
      }
      notifyReplyDone(conversationId, lastReplyContent, {
        coveredByTaskNotification: options.kind === 'subagent',
      });
      return true;
    } catch (error) {
      const partial =
        typeof error?.partialContent === 'string' && error.partialContent.trim()
          ? error.partialContent
          : null;
      await chatStore
        .appendAssistantMessage(conversationId, {
          text: partial
            ? `${partial}\n\n[${options.kind === 'subagent' ? '子代理交接后汇总中断' : options.kind === 'task' ? '任务执行中断' : '浏览器交还后生成中断'}：${String(error?.message ?? '运行失败。').slice(0, 300)}]`
            : `${options.kind === 'subagent' ? '子代理交接后汇总失败' : options.kind === 'task' ? '任务执行失败' : '浏览器交还后生成失败'}（${error?.code ?? 'MODEL_CALL_FAILED'}）：${String(error?.message ?? '运行失败。').slice(0, 300)}`,
          status: partial ? 'completed' : 'failed',
          toolSteps: error?.toolStepDetails ?? [],
          segments: error?.segments ?? [],
          stats: { durationMs: Date.now() - startedAt },
          anchorUserMessageId: userMessageId,
        })
        .catch(() => {});
      return false;
    } finally {
      run.accepting = false;
      if (activeRuns.get(conversationId) === run) activeRuns.delete(conversationId);
      activeGenerations.delete(generationId);
      runContexts.delete(conversationId);
      wakeRunning.delete(conversationId);
      wakeControllers.delete(conversationId);
    }
  };
  const cancelBrowserAssist = (conversationId) => {
    const pending = browserAssistPending.get(conversationId);
    if (pending?.timer) clearTimeout(pending.timer);
    browserAssistPending.delete(conversationId);
  };
  const expireBrowserAssist = async (conversationId) => {
    const pending = browserAssistPending.get(conversationId);
    if (!pending || pending.state !== 'waiting') return;
    browserAssistPending.delete(conversationId);
    const page = [pending.title, pending.url].filter(Boolean).join(' ');
    const minutes = Math.max(1, Math.round(BROWSER_ASSIST_TIMEOUT_MS / 60_000));
    const text =
      `[内建浏览器] 协助倒计时结束：用户 ${minutes} 分钟内没有接手浏览器` +
      `${page ? `（当前页面：${page}）` : ''}。不要再干等，请你自己继续完成原任务：` +
      '先 browser_read 核对页面，能自己做的自己做；确实做不了就换一种不需要用户操作的方式，或直接说明卡在哪里。';
    const messageId = `browser-assist-timeout-${randomUUID()}`;
    const run = activeRuns.get(conversationId);
    if (run?.accepting) {
      run.pending += 1;
      try {
        const saved = await chatStore.appendUserMessage(
          conversationId,
          { id: messageId, text },
          { append: true, hidden: true },
        );
        if (!saved.replayed) run.queue.push({ id: messageId, browserEvent: 'timeout' });
      } finally {
        run.pending -= 1;
      }
      return;
    }
    await chatStore.appendUserMessage(conversationId, { id: messageId, text }, { hidden: true });
    void wakeConversation(conversationId, messageId);
  };
  // Arm the takeover countdown after an assist push stopped the
  // agent. If the user already holds the browser (took over while
  // the reply was still generating), there is nothing to count
  // down: wait for handover instead.
  const startBrowserAssist = (conversationId, info) => {
    cancelBrowserAssist(conversationId);
    if (browserUserControl.has(conversationId)) {
      browserAssistPending.set(conversationId, { ...info, state: 'taken', timer: null });
      return 'taken';
    }
    const timer = setTimeout(() => {
      void expireBrowserAssist(conversationId).catch(() => {});
    }, BROWSER_ASSIST_TIMEOUT_MS);
    timer.unref?.();
    browserAssistPending.set(conversationId, { ...info, state: 'waiting', timer });
    return 'waiting';
  };
  const browserControlEvent = async ({ event, url, title, eventId }) => {
    const conversationId = await resolveBrowserConversation(url);
    const page = [title, url].filter(Boolean).join(' ');
    let assistNote = '';
    if (event === 'takeover') {
      browserUserControl.add(conversationId);
      const pending = browserAssistPending.get(conversationId);
      if (pending?.state === 'waiting') {
        if (pending.timer) clearTimeout(pending.timer);
        pending.state = 'taken';
        pending.timer = null;
        assistNote = '协助倒计时已取消，';
      }
    } else {
      browserUserControl.delete(conversationId);
      cancelBrowserAssist(conversationId);
    }
    const text =
      event === 'takeover'
        ? `[内建浏览器] 用户已接管浏览器，正在亲自操作${page ? `（当前页面：${page}）` : ''}，可能在登录或过验证码。${assistNote}浏览器工具已暂停，等待用户交还通知；不要调用 browser_* 工具，也不要催促用户。`
        : `[内建浏览器] 用户已交还浏览器，协助已完成${page ? `（当前页面：${page}）` : ''}。请先用 browser_read 核对页面当前状态，再继续原任务；不要重复要求用户操作已经完成的部分。`;
    const messageId = `browser-control-${
      String(eventId || randomUUID())
        .replace(/[^A-Za-z0-9_-]/g, '')
        .slice(0, 80) || randomUUID()
    }`;
    const run = activeRuns.get(conversationId);
    if (run?.accepting) {
      run.pending += 1;
      try {
        const saved = await chatStore.appendUserMessage(
          conversationId,
          { id: messageId, text },
          { append: true, hidden: true },
        );
        // Quiet delivery: no append_received bubble in the chat.
        if (!saved.replayed) run.queue.push({ id: messageId, browserEvent: event });
        return { conversationId, delivered: 'hidden-append', replayed: saved.replayed };
      } finally {
        run.pending -= 1;
      }
    }
    const saved = await chatStore.appendUserMessage(
      conversationId,
      { id: messageId, text },
      { hidden: true },
    );
    if (event === 'handover' && !saved.replayed) {
      // Fire and forget: the host only needs the event accepted;
      // the reply persists into the conversation when done.
      void wakeConversation(conversationId, messageId);
      return { conversationId, delivered: 'wake', replayed: false };
    }
    return { conversationId, delivered: 'hidden-saved', replayed: saved.replayed };
  };

  // Subagents: each child gets its own conversation in the parent's
  // project and its own agent loop (subagent_* tools removed, depth
  // cap 1). Approval cards are labelled and listed for the main
  // conversation; unattended parents (scheduled tasks) pass
  // unattended down so approval-needing tools auto-deny. The child
  // inherits the parent conversation's permission tier exactly.
  // The result returns to the main agent as a hidden handoff note
  // (queued mid-generation, or waking it when idle) — never as an
  // assistant message in the chat.
  const runSubagent = async (item, { signal, messages, onActivity }) => {
    if (typeof modelGateway.chat !== 'function')
      throw new AppError(409, 'MODEL_NOT_CONFIGURED', '尚未配置可用模型，子代理无法运行。');
    let conversationId = item.conversationId;
    if (!conversationId) {
      conversationId = `subagent-conv-${randomUUID()}`;
      await chatStore.createConversation({
        id: conversationId,
        projectId: item.projectId,
        title: `${item.kind === 'session' ? '子会话' : '子代理'}：${item.label}`.slice(0, 120),
      });
      item.conversationId = conversationId;
    }
    let lastContent = '';
    for (const message of messages) {
      const userMessageId = `subagent-user-${randomUUID()}`;
      const saved = await chatStore.appendUserMessage(conversationId, {
        id: userMessageId,
        text: message.slice(0, 4000),
      });
      const generationId = randomUUID();
      activeGenerations.set(generationId, {
        id: generationId,
        conversationId,
        model: item.model,
        startedAt: new Date().toISOString(),
        subagent: item.label,
      });
      const parentStream = runContexts.get(item.parentConversationId)?.sendEvent;
      runContexts.set(conversationId, {
        depth: 1,
        // Child root comes from the child's own conversation
        // projectId; permission tier never affects root resolution.
        projectId: item.projectId,
        permissionMode: item.permissionMode,
        model: item.model ?? undefined,
        reasoningEffort: item.reasoningEffort ?? undefined,
        fastMode: item.fastMode === true,
        unattended: item.unattended,
      });
      const startedAt = Date.now();
      // Live workflow snapshot (2.9.7): opening the child's
      // conversation while it works shows tool steps / text as
      // they happen, via the generation endpoint — same mechanism
      // as the wake turn. accepting stays false: appends and
      // browser-event routing must not mistake the child for an
      // interactive run; liveActive only marks "generation live".
      const snapshot = createLiveSnapshot();
      const liveRun = {
        queue: [],
        pending: 0,
        accepting: false,
        liveActive: true,
        subagent: true,
        live: snapshot.live,
        generationId,
        startedAt: new Date(startedAt).toISOString(),
        sendEvent: snapshot.event,
        stop: () => subagentManager?.close(item.id) ?? false,
      };
      activeRuns.set(conversationId, liveRun);
      try {
        const reply = await runAgentLoop({
          ...(await rollingSummaryProps(conversationId)),
          modelGateway,
          capabilities,
          approvals,
          conversationId,
          history: await withPersonaContext(
            conversationId,
            await modelHistory(conversationId, saved.conversation.messages),
          ),
          model: item.model ?? process.env.MAIGENT_MODEL,
          reasoningEffort: item.reasoningEffort ?? undefined,
          fastMode: item.fastMode === true,
          permissionMode: item.permissionMode,
          unattended: item.unattended,
          excludeTools: SUBAGENT_TOOL_NAMES,
          approvalLabel: item.label,
          signal,
          // Any event / text / reasoning is activity (2.9.8): the
          // status page shows 上次活动 and flags 安静中 after 2 min
          // without it. Memory-only refresh, persisted at run end.
          sendEvent: (event, data) => {
            onActivity?.();
            snapshot.event(event, data);
            // Surface approval cards in the parent stream when it is
            // still live; otherwise the pending-approvals poll in the
            // main conversation picks them up, labelled.
            if (event === 'approval_request') parentStream?.(event, data);
          },
          onDelta: (text) => {
            onActivity?.();
            snapshot.text(text);
          },
          onReasoning: (text) => {
            onActivity?.();
            snapshot.live.reasoning += text;
          },
        });
        lastContent = reply.content || '（子代理没有返回文本）';
        await chatStore.appendAssistantMessage(conversationId, {
          text: lastContent,
          toolSteps: reply.toolStepDetails,
          segments: reply.segments,
          ...(reply.toolsFallback ? { note: reply.fallbackReason || '该模型不支持工具，已回退纯聊天' } : {}),
          stats: {
            model: reply.model ?? item.model,
            durationMs: Date.now() - startedAt,
            usage: reply.usage ?? null,
          },
          anchorUserMessageId: userMessageId,
        });
        // Persisted: history renders it now, clear the live copy.
        snapshot.reset();
      } catch (error) {
        const partial =
          typeof error?.partialContent === 'string' && error.partialContent.trim()
            ? error.partialContent
            : null;
        await chatStore
          .appendAssistantMessage(conversationId, {
            text: partial
              ? `${partial}\n\n[子代理生成中断：${String(error?.message ?? '运行失败。').slice(0, 300)}]`
              : `子代理运行失败（${error?.code ?? 'MODEL_CALL_FAILED'}）：${String(error?.message ?? '运行失败。').slice(0, 300)}`,
            status: partial ? 'completed' : 'failed',
            toolSteps: error?.toolStepDetails ?? [],
            segments: error?.segments ?? [],
            stats: { model: item.model, durationMs: Date.now() - startedAt },
            anchorUserMessageId: userMessageId,
          })
          .catch(() => {});
        snapshot.reset();
        error.conversationId = conversationId;
        throw error;
      } finally {
        if (activeRuns.get(conversationId) === liveRun) activeRuns.delete(conversationId);
        activeGenerations.delete(generationId);
        runContexts.delete(conversationId);
      }
    }
    return { content: lastContent, conversationId };
  };
  subagentManager = new SubagentManager({
    dataDirectory: adapter.dataDirectory ?? dataDirectory,
    runner: runSubagent,
    getLimit: async () => (await capabilities.getToolSettings()).subagentLimit,
    // Task-end notification (3.0.4): fire-and-forget from the
    // manager; notifyTaskEnd itself never throws. Approvals are
    // untouched — they stay in-app, this is terminal states only.
    onTerminal: async (item) => {
      const payload = buildTaskEndNotification(item);
      if (payload) await capabilities.notifyTaskEnd(payload);
    },
    onError: options.onError ?? console.error,
    // One-shot discard (3.7.2): delete the throwaway conversation
    // so it leaves the conversation list/picker for good. Sessions
    // never reach here.
    onDiscard: async (item) => {
      if (item.conversationId)
        await chatStore.deleteConversation(item.conversationId).catch(() => {});
    },
    onHandoff: async (item) => {
      // Handoff goes TO the main agent as a hidden note (2.9.6),
      // never persisted as an assistant message impersonating it
      // in the chat （夺舍）, and the child's raw task flow/result
      // never renders in the conversation — the full record lives
      // on the status page / in the child's own conversation.
      // Main agent generating: queue as a hidden append it reads
      // next round. Idle: wake it for one turn to synthesize and
      // report in its own voice, at the tier the child inherited.
      const seconds =
        item.durationMs != null ? `，耗时 ${Math.round(item.durationMs / 1000)} 秒` : '';
      const head =
        item.status === 'completed'
          ? `[子代理交接]「${item.label}」已完成${seconds}。`
          : item.status === 'stopped'
            ? `[子代理交接]「${item.label}」已被停止${seconds}。`
            : `[子代理交接]「${item.label}」运行失败${seconds}：${item.error ?? '未知错误'}`;
      // 3.3.3: truncation is stated, never silent. The handoff
      // carries the first 8000 chars; when the stored result is
      // longer (or was itself clipped at the 20000 save cap) the
      // main agent is told the real length and where the rest
      // lives, instead of summarizing a half result as whole.
      const resultChars = item.resultChars ?? item.result?.length ?? 0;
      const handoffTruncated = (item.result?.length ?? 0) > 8000;
      const truncationNote = handoffTruncated
        ? `\n\n（交接截断明说：子代理结果共 ${resultChars} 字，此处只带前 8000 字，未完。` +
          `完整保存的 ${item.result.length} 字${item.kind === 'session' ? '在状态页该子会话记录与子会话里' : '只在本次交接里（一次性子代理交接后即丢弃）'}；` +
          '汇总前先意识到后半段没看到，不要把半截当完整结论。）'
        : item.resultTruncated
          ? `\n\n（结果保存截断明说：子代理结果共 ${resultChars} 字，保存上限 20000 字，尾部已截掉。）`
          : '';
      const body = item.result
        ? `\n\n子代理回报：\n${item.result.slice(0, 8000)}${truncationNote}`
        : '';
      const text =
        `${head}${body}\n\n` +
        '这是后台子代理交回给你的结果，不是用户消息，也不要原样转发或复述子代理的任务流。' +
        '请你作为主代理向用户汇总：先给结果，做完了什么、没验证什么、需要用户决定什么；' +
        '失败/被停止就如实说，并决定是重新派活还是自己补完。完整记录在状态页，用户想看会去那里。';
      const messageId = `subagent-handoff-${item.id}-${item.runs ?? 1}`;
      const run = activeRuns.get(item.parentConversationId);
      if (run?.accepting) {
        run.pending += 1;
        try {
          const saved = await chatStore.appendUserMessage(
            item.parentConversationId,
            { id: messageId, text },
            { append: true, hidden: true },
          );
          if (!saved.replayed) run.queue.push({ id: messageId, subagentHandoff: item.id });
        } finally {
          run.pending -= 1;
        }
        return;
      }
      const saved = await chatStore.appendUserMessage(
        item.parentConversationId,
        { id: messageId, text },
        { hidden: true },
      );
      if (!saved.replayed)
        void wakeConversation(item.parentConversationId, messageId, {
          kind: 'subagent',
          permissionMode: item.permissionMode,
          reasoningEffort: item.reasoningEffort ?? undefined,
          fastMode: item.fastMode === true,
          unattended: item.unattended === true,
          model: item.model ?? undefined,
        });
    },
  });
  await subagentManager.initialize();

  scheduler =
    options.disableScheduler === true
      ? null
      : new Scheduler({
          dataDirectory: adapter.dataDirectory ?? dataDirectory,
          runner: runScheduledTask,
          onError: options.onError ?? console.error,
          ...(options.schedulerOptions ?? {}),
        });
  if (scheduler) await scheduler.initialize();

  // Task board (3.1.3): 任务 tab. A task's text lands in its
  // conversation as a normal user message (deterministic id, so a
  // restart re-run never duplicates it). 'now' while the
  // conversation is generating appends into the live run （追加）;
  // otherwise the conversation is woken for one turn, same model
  // and permission inheritance as other wake turns. 'queue' tasks
  // are only started by the board while the conversation is idle.
  const runBoardTask = async (task) => {
    const messageId = `taskboard-${task.id}`;
    const run = activeRuns.get(task.conversationId);
    if (task.mode === 'now' && run?.accepting) {
      run.pending += 1;
      try {
        const saved = await chatStore.appendUserMessage(
          task.conversationId,
          { id: messageId, text: task.text },
          { append: true },
        );
        if (!saved.replayed) run.queue.push({ id: messageId });
      } finally {
        run.pending -= 1;
      }
      return;
    }
    await chatStore.appendUserMessage(task.conversationId, { id: messageId, text: task.text });
    const ok = await wakeConversation(task.conversationId, messageId, { kind: 'task' });
    if (!ok)
      throw new AppError(
        409,
        'TASK_RUN_FAILED',
        '任务执行失败：模型未配置、对话正忙或生成中断，详情看对话里的回复。',
      );
  };
  const taskBoard = new TaskBoard({
    dataDirectory: adapter.dataDirectory ?? dataDirectory,
    runner: runBoardTask,
    isBusy: (conversationId) => activeRuns.has(conversationId) || wakeRunning.has(conversationId),
    onError: options.onError ?? console.error,
  });
  await taskBoard.initialize();

  // Restart judgment lock (3.3.3): AI self-restart wakes its
  // conversation once the new process is up; user restart (or a
  // stale/absent lock) is a normal start, no wake. The wake note
  // is hidden, deterministic-id, delivered TO the agent.
  try {
    const lock = consumeRestartLock(adapter.dataDirectory ?? dataDirectory);
    if (lock?.kind === 'ai' && lock.conversationId) {
      const messageId = `self-restart-wake-${lock.id}`;
      const text =
        '[自重启唤醒] M-Aigent 服务已按你的请求自重启完成。' +
        (lock.message ? `你重启前留的话：${lock.message}` : '继续重启前的工作。');
      const saved = await chatStore.appendUserMessage(
        lock.conversationId,
        { id: messageId, text },
        { hidden: true },
      );
      if (!saved.replayed)
        void wakeConversation(lock.conversationId, messageId, { kind: 'restart' });
    }
  } catch (error) {
    (options.onError ?? console.error)(error);
  }

  // Local-update wake (3.4.9): local_update_install kills this
  // process mid-tool-call, so the restart lock above never gets
  // written on that path and the agent was never pulled back —
  // the update landed, the conversation just sat on the old
  // failed reply. Claim the pre-install resume record instead
  // and wake the same conversation once, success or fallback.
  try {
    const resume = await claimUpdateWake(adapter.dataDirectory ?? dataDirectory);
    if (resume?.conversationId) {
      const messageId = `local-update-wake-${resume.sha256?.slice(0, 16) ?? 'x'}-${Date.parse(resume.startedAt ?? '') || 0}`;
      const text =
        `[本地更新唤醒] 服务已重启，当前运行版本 ${APP_VERSION}。` +
        '你之前调用 local_update_install 安装本地更新包，安装过程重启了服务，那次工具调用没有返回。' +
        '先调用 local_update_status 确认更新结果（confirmed / fell-back / 失败原因），再继续任务；' +
        '不要重复安装同一个包，不要重复已完成的工具调用。' +
        (resume.taskNote ? `你安装前留的任务说明：${resume.taskNote}` : '');
      const saved = await chatStore.appendUserMessage(
        resume.conversationId,
        { id: messageId, text },
        { hidden: true },
      );
      if (!saved.replayed)
        void wakeConversation(resume.conversationId, messageId, { kind: 'restart' });
    }
  } catch (error) {
    (options.onError ?? console.error)(error);
  }

  // Shared SSE model reply for a fresh send and for regenerate/retry
  // (which persists as a new version of the same assistant message).
  // persist({ text, status, toolSteps, note }) stores the reply and
  // returns { conversation }.
  async function streamModelReply({
    request,
    response,
    conversationId,
    history,
    model,
    reasoningEffort,
    fastMode,
    toolsEnabled,
    permissionMode,
    initialConversation,
    replayed = false,
    statusCode = 201,
    persist,
    // Extra fields merged into the final done/error event (edit uses
    // it to hand the client its 「编辑前」 backup branch).
    doneExtras,
  }) {
    request.setTimeout(0);
    response.setTimeout(0);
    response.writeHead(statusCode, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    response.socket?.setNoDelay(true);
    const sendEvent = (event, data) => {
      if (!response.destroyed && !response.writableEnded)
        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    sendEvent('saved', { conversation: initialConversation, replayed });
    const generationId = randomUUID();
    activeGenerations.set(generationId, {
      id: generationId,
      conversationId,
      model: model ?? null,
      startedAt: new Date().toISOString(),
      prompt: String(
        [...(initialConversation?.messages ?? [])]
          .reverse()
          .find((message) => message?.role === 'user')?.text ?? '',
      ).slice(0, 200),
    });
    // Live snapshot mirrors the SSE stream so the floating bar /
    // island poll can show actual content while backgrounded.
    const snapshot = createLiveSnapshot();
    const emitEvent = (event, data) => {
      snapshot.event(event, data);
      sendEvent(event, data);
    };
    const controller = new AbortController();
    runContexts.set(conversationId, {
      depth: subagentManager?.isSubagentConversation(conversationId) ? 1 : 0,
      projectId: initialConversation?.projectId,
      permissionMode:
        permissionMode && permissionMode in PERMISSION_RANK
          ? permissionMode
          : (await capabilities.getToolSettings()).permissionMode,
      model: model ?? undefined,
      reasoningEffort: reasoningEffort ?? undefined,
      fastMode: fastMode === true,
      unattended: false,
      sendEvent,
    });
    let partial = '';
    let finished = false;
    // Disconnect is NOT a stop signal (0.2.6.9): leaving the
    // workbench, switching pages or a dropped SSE connection used to
    // abort the run and surface as 已停止生成 mid-task. The run now
    // continues server-side and persists its reply; only the
    // explicit stop endpoint (user pressed 暂停) aborts it.
    let clientConnected = true;
    let stopReason = null;
    const heartbeat = setInterval(() => sendEvent('heartbeat', {}), 5_000);
    response.on('close', () => {
      if (!finished && clientConnected) {
        clientConnected = false;
        logGeneration({
          event: 'client_disconnected',
          generationId,
          conversationId,
          note: '生成继续在服务端运行，不取消',
        });
      }
    });
    const startedAt = Date.now();
    let firstDeltaAt = null;
    const markFirstDelta = () => {
      if (firstDeltaAt === null) firstDeltaAt = Date.now();
    };
    const run = {
      queue: [],
      pending: 0,
      accepting: true,
      sendEvent: emitEvent,
      live: snapshot.live,
      generationId,
      startedAt: new Date(startedAt).toISOString(),
      stop: (reason = 'user_stop') => {
        if (finished || controller.signal.aborted) return false;
        stopReason = reason;
        logGeneration({ event: 'stop_requested', generationId, conversationId, reason });
        controller.abort();
        return true;
      },
    };
    activeRuns.set(conversationId, run);
    // A fresh user turn supersedes a pending assist countdown: the
    // user engaged in chat instead of taking over the browser.
    cancelBrowserAssist(conversationId);
    logGeneration({ event: 'started', generationId, conversationId, model: model ?? null });
    const appendModelMessages = async (items) => {
      const { conversation } = await chatStore.getConversation(conversationId);
      const wanted = new Map(items.map((item, index) => [item.id, index]));
      const stored = conversation.messages
        .filter((message) => wanted.has(message.id))
        .sort((a, b) => wanted.get(a.id) - wanted.get(b.id));
      const history = await modelHistory(conversationId, stored);
      // Carry id/text/attachments alongside the model content so the
      // loop can record the breakpoint bubble segment for each append.
      return history.map((entry, index) => ({
        ...entry,
        id: stored[index]?.id,
        text: stored[index]?.text ?? entry.content,
        ...(stored[index]?.attachments?.length ? { attachments: stored[index].attachments } : {}),
        ...(stored[index]?.hidden ? { hidden: true } : {}),
      }));
    };
    const drainAppend = async () => {
      if (!run.queue.length) return [];
      const items = run.queue.splice(0);
      return appendModelMessages(items);
    };
    try {
      const runOnce = async (turnHistory) =>
        runAgentLoop({
          ...(await rollingSummaryProps(conversationId)),
          modelGateway,
          capabilities,
          approvals,
          conversationId,
          history: await withPersonaContext(conversationId, turnHistory),
          model,
          reasoningEffort,
          fastMode: fastMode === true,
          toolsEnabled,
          permissionMode,
          signal: controller.signal,
          sendEvent: emitEvent,
          drainAppend,
          onAppendInjected: (appends) =>
            sendEvent('append_injected', {
              messageIds: (appends ?? []).map((append) => append.id).filter(Boolean),
              message: '已追加，模型已在下一轮看到你的纠偏。',
            }),
          onDelta: (text) => {
            markFirstDelta();
            partial += text;
            snapshot.text(text);
            sendEvent('delta', { text });
          },
          onReasoning: (text) => {
            markFirstDelta();
            snapshot.live.reasoning += text;
            sendEvent('reasoning', { text });
          },
        });
      let currentHistory = history;
      let reply = await runOnce(currentHistory);
      const replies = [{ reply, anchorUserMessageId: null }];
      let result = null;
      let persistedCount = 0;
      // Follow-up turns for appends that arrived after the loop's
      // final drain (pure-text finish / during persist). Each is a
      // real next turn in the same stream, explicitly announced.
      for (;;) {
        while (run.pending > 0) await new Promise((resolve) => setTimeout(resolve, 10));
        if (
          reply.browserAssist &&
          run.queue.length &&
          run.queue.every((item) => item.browserEvent === 'takeover')
        )
          run.queue.splice(0);
        if (run.queue.length && !controller.signal.aborted) {
          const items = run.queue.splice(0);
          sendEvent('append_next_turn', {
            message: '追加已排队，本轮结束后自动作为下一轮发送。',
          });
          const appends = await appendModelMessages(items);
          // Breakpoint bubble at the end of the reply it interrupted;
          // the follow-up reply then renders after the user bubble.
          if (!Array.isArray(reply.segments)) reply.segments = [];
          for (const append of appends)
            if (append.id && !append.hidden)
              reply.segments.push({
                type: 'append',
                messageId: append.id,
                text: append.text ?? append.content,
                ...(append.attachments?.length ? { attachments: append.attachments } : {}),
              });
          currentHistory = [
            ...currentHistory,
            { role: 'assistant', content: reply.content },
            ...appends.map((append) => ({
              role: 'user',
              content: append.hidden
                ? append.content
                : `[用户在你生成中追加了消息，断点插入。必须在后续回复中明确回应或执行这条追加，不要当作没看到，也不要只继续原任务]\n${append.content}`,
              ...(append.images?.length ? { images: append.images } : {}),
            })),
          ];
          reply = await runOnce(currentHistory);
          replies.push({ reply, anchorUserMessageId: items.at(-1)?.id ?? null });
          continue;
        }
        if (persistedCount < replies.length) {
          for (const [index, entry] of replies.entries()) {
            if (index < persistedCount) continue;
            const payload = {
              text: entry.reply.content,
              status: 'completed',
              toolSteps: entry.reply.toolStepDetails,
              segments: entry.reply.segments,
              ...(entry.reply.toolsFallback || entry.reply.mediaFallback
                ? {
                    note:
                      entry.reply.fallbackReason ||
                      (entry.reply.toolsFallback
                        ? '该模型不支持工具，已回退纯聊天'
                        : '该模型可能不支持图片，已仅发送文本'),
                  }
                : {}),
              stats: {
                model: entry.reply.model ?? model,
                durationMs: Date.now() - startedAt,
                usage: entry.reply.usage ?? null,
              },
            };
            result =
              index === 0
                ? await persist(payload)
                : await chatStore.appendAssistantMessage(conversationId, {
                    ...payload,
                    anchorUserMessageId: entry.anchorUserMessageId,
                  });
            persistedCount = index + 1;
          }
          continue;
        }
        break;
      }
      // Assist push stopped the agent: arm the 3-minute takeover
      // countdown now that the card reply is persisted.
      if (reply.browserAssist && !controller.signal.aborted)
        startBrowserAssist(conversationId, reply.browserAssist);
      run.accepting = false;
      finished = true;
      const sumUsage = (key) =>
        replies.reduce(
          (total, entry) =>
            entry.reply.usage?.[key] == null ? total : (total ?? 0) + entry.reply.usage[key],
          null,
        );
      sendEvent('done', {
        conversation: result.conversation,
        replayed,
        model: reply.model,
        usage: replies.some((entry) => entry.reply.usage)
          ? {
              promptTokens: sumUsage('promptTokens'),
              completionTokens: sumUsage('completionTokens'),
              totalTokens: sumUsage('totalTokens'),
              cachedTokens: sumUsage('cachedTokens'),
            }
          : null,
        durationMs: Date.now() - startedAt,
        ttftMs: firstDeltaAt === null ? null : firstDeltaAt - startedAt,
        toolSteps: replies.reduce((total, entry) => total + entry.reply.toolSteps, 0),
        toolMs: replies.reduce((total, entry) => total + entry.reply.toolMs, 0),
        toolStepDetails: replies.flatMap((entry) => entry.reply.toolStepDetails),
        segments: replies.flatMap((entry) => entry.reply.segments),
        toolsFallback: replies.some((entry) => entry.reply.toolsFallback),
        mediaFallback: replies.some((entry) => entry.reply.mediaFallback),
        appendedTurns: replies.length - 1,
        ...(doneExtras ? doneExtras() : {}),
      });
      logGeneration({
        event: 'completed',
        generationId,
        conversationId,
        durationMs: Date.now() - startedAt,
        toolSteps: replies.reduce((total, entry) => total + entry.reply.toolSteps, 0),
        appendedTurns: replies.length - 1,
        clientConnected,
      });
      notifyReplyDone(conversationId, replies.at(-1)?.reply.content);
    } catch (error) {
      finished = true;
      const stopped = controller.signal.aborted || error?.code === 'MODEL_STREAM_STOPPED';
      const terminationReason = stopped
        ? (stopReason ?? 'stopped')
        : typeof error?.code === 'string'
          ? error.code
          : 'MODEL_CALL_FAILED';
      logGeneration({
        event: stopped ? 'stopped' : 'failed',
        generationId,
        conversationId,
        reason: terminationReason,
        durationMs: Date.now() - startedAt,
        toolSteps: error?.toolSteps ?? 0,
        clientConnected,
      });
      const generated =
        typeof error?.partialContent === 'string' && error.partialContent
          ? error.partialContent
          : partial;
      const modelError = {
        code: stopped
          ? 'MODEL_STREAM_STOPPED'
          : typeof error?.code === 'string'
            ? error.code
            : 'MODEL_CALL_FAILED',
        message: stopped
          ? '已停止生成。'
          : typeof error?.message === 'string' && error.message
            ? error.message.slice(0, 500)
            : '模型调用失败。',
      };
      // Appends queued but never drained (error/stop before the next
      // round) still get their breakpoint bubble at the end of the
      // partial reply instead of floating before it.
      if (run.queue.length) {
        const items = run.queue.splice(0);
        try {
          const appends = await appendModelMessages(items);
          if (!Array.isArray(error.segments)) error.segments = [];
          for (const append of appends)
            if (append.id && !append.hidden)
              error.segments.push({
                type: 'append',
                messageId: append.id,
                text: append.text ?? append.content,
                ...(append.attachments?.length ? { attachments: append.attachments } : {}),
              });
        } catch {}
      }
      // Keep already-generated text when stopped, or when tool steps
      // already ran before a later round failed. A user stop is not
      // a reply failure even with zero partial text (gateway channel
      // streams nothing until the end): persist it as a completed
      // 已停止生成 reply, never 模型调用失败.
      const keepPartial = generated.trim() && (stopped || (error?.toolSteps ?? 0) > 0);
      const stoppedNote =
        stopReason === 'user_stop'
          ? '已停止生成（你点了暂停）'
          : `已停止生成（${terminationReason}）`;
      try {
        const result = await persist({
          text: stopped
            ? generated.trim()
              ? `${generated}\n\n[${stoppedNote}]`
              : `[${stoppedNote}]`
            : keepPartial
              ? `${generated}\n\n[生成中断：${modelError.message}]`
              : `模型调用失败（${modelError.code}）：${modelError.message}`,
          status: stopped || keepPartial ? 'completed' : 'failed',
          toolSteps: error?.toolStepDetails ?? [],
          segments: error?.segments ?? [],
          ...(error?.toolsFallback ? { note: '该模型不支持工具，已回退纯聊天仍失败' } : {}),
          stats: { model, durationMs: Date.now() - startedAt, usage: error?.usage ?? null },
        });
        sendEvent(stopped || keepPartial ? 'done' : 'error', {
          conversation: result.conversation,
          replayed,
          modelError,
          stopped,
          terminationReason,
          durationMs: Date.now() - startedAt,
          ttftMs: firstDeltaAt === null ? null : firstDeltaAt - startedAt,
          toolSteps: error?.toolSteps ?? 0,
          toolMs: error?.toolMs ?? 0,
          toolStepDetails: error?.toolStepDetails ?? [],
          segments: error?.segments ?? [],
          usage: error?.usage ?? null,
          toolsFallback: error?.toolsFallback === true,
          ...(doneExtras ? doneExtras() : {}),
        });
      } catch {
        sendEvent('error', { modelError, stopped });
      }
    } finally {
      run.accepting = false;
      if (activeRuns.get(conversationId) === run) activeRuns.delete(conversationId);
      activeGenerations.delete(generationId);
      runContexts.delete(conversationId);
      clearInterval(heartbeat);
      if (!response.destroyed && !response.writableEnded) response.end();
    }
  }
  const app = http.createServer(
    { requestTimeout: 300_000, headersTimeout: 15_000 },
    async (request, response) => {
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Referrer-Policy', 'same-origin');
      try {
        const { pathname, origin } = requestLocation(request);
        const conversationId = () =>
          new URL(request.url, origin).searchParams.get('conversationId') ?? ROOT_CONVERSATION_ID;
        // Full native Magpie web UI, same-origin under /magpie/. Its page
        // calls absolute /api/* paths, so unknown /api/* (not M-Aigent's
        // own namespaces below) also proxies to the embedded web port.
        // Plugin pages/panels/icons and artifact links are likewise
        // absolute /_magpie/plugin/<token>/... and /_magpie/a/... URLs
        // handed out by Magpie's /api (3.3.5: without this branch they
        // fell into M-Aigent's static handler as STATIC_NOT_FOUND).
        const magpieProxy =
          typeof modelGateway.proxyWeb === 'function' && modelGateway.webProxyAvailable;
        const proxyWriteAllowed = () =>
          ['GET', 'HEAD', 'OPTIONS'].includes(request.method) ||
          request.headers.origin === origin ||
          request.headers['sec-fetch-site'] === 'same-origin' ||
          // A plugin page runs in a sandboxed (opaque-origin) frame, so
          // its service writes carry Origin: null. The per-run token in
          // the path is the credential and Magpie enforces it (its page
          // service accepts only Origin: null), so let exactly that
          // through on the plugin prefix.
          ((pathname.startsWith('/_magpie/plugin/') ||
            pathname.startsWith('/magpie/_magpie/plugin/')) &&
            request.headers.origin === 'null');
        if (pathname === '/magpie') {
          response.writeHead(302, { Location: '/magpie/' });
          response.end();
        } else if (pathname.startsWith('/magpie/')) {
          if (!magpieProxy) throw new AppError(503, 'MAGPIE_NOT_RUNNING', '内置 Magpie 尚未运行。');
          if (!proxyWriteAllowed())
            throw new AppError(403, 'ORIGIN_NOT_ALLOWED', '请求来源与当前服务不同源。');
          await modelGateway.proxyWeb(request, response, request.url.slice('/magpie'.length), {
            prefix: '/magpie',
          });
        } else if (pathname.startsWith('/_magpie/plugin/') || pathname.startsWith('/_magpie/a/')) {
          if (!magpieProxy) throw new AppError(503, 'MAGPIE_NOT_RUNNING', '内置 Magpie 尚未运行。');
          if (!proxyWriteAllowed())
            throw new AppError(403, 'ORIGIN_NOT_ALLOWED', '请求来源与当前服务不同源。');
          await modelGateway.proxyWeb(request, response, request.url);
        } else if (pathname === '/api/health') {
          allowMethod(request, response, ['GET']);
          sendJson(response, 200, {
            status: 'ok',
            service: 'm-aigent',
            bootId,
            rootDirectory: adapter.rootDirectory,
            version: APP_VERSION,
            buildId: BUILD_ID,
            bootNonce,
          });
        } else if (pathname === '/api/about') {
          allowMethod(request, response, ['GET']);
          sendJson(response, 200, await aboutService.info());
        } else if (pathname === '/api/about/update-app/stream') {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const payload = await readJson(request, bodyLimit);
          fields(payload, []);
          response.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          });
          const sendEvent = (event, data) => {
            if (!response.destroyed && !response.writableEnded)
              response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
          };
          const heartbeat = setInterval(() => sendEvent('heartbeat', {}), 10_000);
          heartbeat.unref?.();
          try {
            const result = await aboutService.updateApp((entry) => sendEvent('step', entry));
            sendEvent('done', { ...result, bootId });
          } catch (error) {
            sendEvent('error', {
              error: error?.message ?? '更新失败。',
              code: error?.code ?? 'UPDATE_FAILED',
            });
          } finally {
            clearInterval(heartbeat);
            response.end();
          }
        } else if (
          pathname === '/api/about/check-app-update' ||
          pathname === '/api/about/update-app' ||
          pathname === '/api/about/update-magpie' ||
          pathname === '/api/about/restart'
        ) {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const payload = await readJson(request, bodyLimit);
          // 3.3.3 judgment lock: only the restart endpoint takes
          // an optional wake note (AI self-restart). Everything
          // else stays field-free; a plain restart is the user's.
          fields(
            payload,
            pathname === '/api/about/restart' ? ['initiator', 'conversationId', 'message'] : [],
          );
          if (
            pathname === '/api/about/restart' &&
            payload.initiator !== undefined &&
            payload.initiator !== 'ai' &&
            payload.initiator !== 'user'
          )
            throw new AppError(400, 'INVALID_RESTART', 'initiator 仅接受 ai 或 user。');
          const action =
            pathname === '/api/about/check-app-update'
              ? 'checkAppUpdate'
              : pathname === '/api/about/update-app'
                ? 'updateApp'
                : pathname === '/api/about/restart'
                  ? 'restartApp'
                  : 'updateMagpie';
          sendJson(response, 200, {
            ...(await aboutService[action](
              action === 'restartApp'
                ? {
                    initiator: payload.initiator,
                    conversationId: payload.conversationId,
                    message: payload.message,
                  }
                : undefined,
            )),
            bootId,
          });
        } else if (pathname === '/api/git/status') {
          allowMethod(request, response, ['GET']);
          sendJson(response, 200, await gitOps.status());
        } else if (
          pathname === '/api/git/snapshot' ||
          pathname === '/api/git/branch' ||
          pathname === '/api/git/diff' ||
          pathname === '/api/git/commit' ||
          pathname === '/api/git/push' ||
          pathname === '/api/git/rollback'
        ) {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const payload = await readJson(request, bodyLimit);
          fields(payload, ['label', 'name', 'ref', 'message', 'confirm']);
          const result =
            pathname === '/api/git/snapshot'
              ? await gitOps.snapshot(payload.label)
              : pathname === '/api/git/branch'
                ? await gitOps.createDevBranch(payload.name)
                : pathname === '/api/git/diff'
                  ? await gitOps.diff(payload.ref)
                  : pathname === '/api/git/commit'
                    ? await gitOps.commit(payload)
                    : pathname === '/api/git/push'
                      ? await gitOps.push(payload)
                      : await gitOps.rollback(payload);
          sendJson(response, 200, result);
        } else if (pathname === '/api/model-gateway') {
          allowMethod(request, response, ['GET']);
          gatewayQuery(request, origin);
          sendJson(response, 200, modelGateway.status());
        } else if (pathname === '/api/model-gateway/connect') {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          gatewayQuery(request, origin);
          const payload = await readJson(request, bodyLimit);
          fields(
            payload,
            modelGateway instanceof MagpieAdapter ? ['address', 'apiKey', 'adminKey'] : [],
            '网关启动请求',
          );
          sendJson(response, 200, await modelGateway.connect(payload));
        } else if (pathname === '/api/model-gateway/disconnect') {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          gatewayQuery(request, origin);
          fields(await readJson(request, bodyLimit), [], '网关断开请求');
          sendJson(response, 200, await modelGateway.disconnect());
        } else if (pathname === '/api/model-gateway/models') {
          allowMethod(request, response, ['GET']);
          gatewayQuery(request, origin);
          sendJson(response, 200, await modelGateway.models());
        } else if (pathname === '/api/model-gateway/providers') {
          allowMethod(request, response, ['GET']);
          gatewayQuery(request, origin);
          sendJson(response, 200, await modelGateway.providers());
        } else if (pathname === '/api/model-gateway/groups') {
          allowMethod(request, response, ['GET']);
          gatewayQuery(request, origin);
          sendJson(response, 200, await modelGateway.groups());
        } else if (GATEWAY_MUTATIONS.has(pathname)) {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          gatewayQuery(request, origin);
          const payload = await readJson(request, bodyLimit);
          sendJson(response, 200, await modelGateway[GATEWAY_MUTATIONS.get(pathname)](payload));
        } else if (pathname === '/api/model-gateway/settings') {
          allowMethod(request, response, ['GET', 'POST']);
          gatewayQuery(request, origin);
          if (request.method === 'GET') sendJson(response, 200, await modelGateway.settings());
          else {
            requireMutationHeaders(request);
            sendJson(
              response,
              200,
              await modelGateway.saveSettings(await readJson(request, bodyLimit)),
            );
          }
        } else if (pathname === '/api/model-gateway/plugins') {
          allowMethod(request, response, ['GET', 'POST']);
          gatewayQuery(request, origin);
          if (request.method === 'GET') sendJson(response, 200, await modelGateway.plugins());
          else {
            requireMutationHeaders(request);
            sendJson(
              response,
              200,
              await modelGateway.pluginAction(await readJson(request, bodyLimit)),
            );
          }
        } else if (pathname === '/api/model-gateway/usage') {
          allowMethod(request, response, ['GET']);
          const parameters = gatewayQuery(request, origin, ['period', 'tz']);
          sendJson(
            response,
            200,
            await modelGateway.usage({
              period: parameters.get('period') ?? 'today',
              tz: parameters.get('tz') ?? 'UTC',
            }),
          );
        } else if (pathname === '/api/status') {
          allowMethod(request, response, ['GET']);
          let projectId =
            new URL(request.url, origin).searchParams.get('projectId') ?? ROOT_PROJECT_ID;
          // A stale projectId (e.g. WebView cache from another instance,
          // like the phone's old /root install) must not take the whole
          // status page down with 当前项目目录不存在 — fall back to root.
          let personaFiles;
          try {
            personaFiles = await capabilities.personaMemory.list(projectId);
          } catch (error) {
            if (error?.code !== 'PROJECT_DIRECTORY_NOT_FOUND') throw error;
            projectId = ROOT_PROJECT_ID;
            personaFiles = await capabilities.personaMemory.list(projectId);
          }
          const settings = await capabilities.getToolSettings();
          const catalog = await capabilities.toolCatalog();
          const byKind = {};
          for (const tool of catalog) {
            byKind[tool.kind] ??= { total: 0, enabled: 0 };
            byKind[tool.kind].total += 1;
            if (tool.enabled) byKind[tool.kind].enabled += 1;
          }
          sendJson(response, 200, {
            tasks: {
              active: [...activeGenerations.values()],
              generationLog: generationLog.slice(-30).reverse(),
              logs: await capabilities.listToolLogs(50),
              scheduled: scheduler ? scheduler.list().tasks : [],
              scheduledRuns: scheduler ? scheduler.list().runs : [],
              subagents: await (async () => {
                const records = subagentManager ? subagentManager.list() : [];
                if (!records.length) return records;
                // Topology view (3.1.2): node labels need real
                // conversation titles, not raw ids.
                let titles = new Map();
                try {
                  const ids = records.flatMap((item) =>
                    [item.parentConversationId, item.conversationId].filter(Boolean),
                  );
                  const { titles: byId } = await chatStore.conversationTitles(ids);
                  titles = new Map(Object.entries(byId));
                } catch {}
                return records.map((item) => ({
                  ...item,
                  parentConversationTitle: titles.get(item.parentConversationId) ?? null,
                  conversationTitle: item.conversationId
                    ? (titles.get(item.conversationId) ?? null)
                    : null,
                }));
              })(),
              subagentLimit: settings.subagentLimit ?? 3,
              timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'local',
              scheduledNote: scheduler
                ? '调度器运行中：到点自动开会话运行，结果在对应项目会话里查看。'
                : '调度器已禁用。',
            },
            permissions: {
              permissionMode: settings.permissionMode,
              inferenceChannel: settings.inferenceChannel,
              toolRoundLimit: settings.toolRoundLimit,
              toolsByKind: byKind,
              toolsTotal: catalog.length,
              toolsEnabled: catalog.filter((tool) => tool.enabled).length,
              ownBridge: settings.ownBridge,
            },
            device: {
              platform: process.platform,
              arch: process.arch,
              node: process.version,
              version: APP_VERSION,
              uptimeSeconds: Math.floor((Date.now() - bootAt) / 1000),
              rootDirectory: adapter.rootDirectory,
              dataDirectory: adapter.dataDirectory ?? dataDirectory,
              ownBridge: await capabilities.ownBridgeStatus(false),
              service: await serviceStatus(supervisorCfg(), supervisorDeps),
            },
            projectId,
            personaFiles: personaFiles.map(({ content, ...meta }) => meta),
          });
        } else if (pathname === '/api/scheduled-tasks') {
          if (!scheduler) throw new AppError(503, 'SCHEDULER_DISABLED', '定时任务调度器已禁用。');
          allowMethod(request, response, ['GET', 'POST']);
          if (request.method === 'GET') sendJson(response, 200, scheduler.list());
          else {
            requireMutationHeaders(request);
            const task = await scheduler.create(await readJson(request, bodyLimit));
            sendJson(response, 201, { task });
          }
        } else if (/^\/api\/scheduled-tasks\/[^/]+\/run$/.test(pathname)) {
          if (!scheduler) throw new AppError(503, 'SCHEDULER_DISABLED', '定时任务调度器已禁用。');
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          fields(await readJson(request, bodyLimit), [], '立即运行定时任务请求');
          sendJson(response, 202, await scheduler.runNow(pathname.split('/')[3]));
        } else if (/^\/api\/scheduled-tasks\/[^/]+$/.test(pathname)) {
          if (!scheduler) throw new AppError(503, 'SCHEDULER_DISABLED', '定时任务调度器已禁用。');
          allowMethod(request, response, ['PUT', 'DELETE']);
          requireMutationHeaders(request);
          const taskId = pathname.split('/')[3];
          if (request.method === 'PUT') {
            const task = await scheduler.update(taskId, await readJson(request, bodyLimit));
            sendJson(response, 200, { task });
          } else {
            fields(await readJson(request, bodyLimit), [], '删除定时任务请求');
            sendJson(response, 200, await scheduler.remove(taskId));
          }
        } else if (pathname === '/api/task-board') {
          allowMethod(request, response, ['GET']);
          const params = new URL(request.url, origin).searchParams;
          sendJson(
            response,
            200,
            taskBoard.list(params.get('projectId') ?? '', params.get('conversationId') ?? ''),
          );
        } else if (pathname === '/api/task-board/tasks') {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const payload = await readJson(request, bodyLimit);
          fields(payload, ['projectId', 'conversationId', 'text', 'mode'], '新建任务请求');
          // The task must bind to a real conversation, not a stale id.
          await chatStore.getConversation(payload.conversationId);
          sendJson(response, 201, { task: await taskBoard.createTask(payload) });
        } else if (pathname === '/api/task-board/clear-finished') {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const payload = await readJson(request, bodyLimit);
          fields(payload, ['conversationId'], '清理已完成任务请求');
          sendJson(response, 200, await taskBoard.clearFinished(payload.conversationId));
        } else if (/^\/api\/task-board\/tasks\/[^/]+\/(run|cancel)$/.test(pathname)) {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          fields(await readJson(request, bodyLimit), [], '任务操作请求');
          const taskId = pathname.split('/')[4];
          const task = pathname.endsWith('/run')
            ? await taskBoard.runTaskNow(taskId)
            : await taskBoard.cancelTask(taskId);
          sendJson(response, 200, { task });
        } else if (/^\/api\/task-board\/tasks\/[^/]+$/.test(pathname)) {
          allowMethod(request, response, ['DELETE']);
          requireMutationHeaders(request);
          fields(await readJson(request, bodyLimit), [], '删除任务请求');
          sendJson(response, 200, await taskBoard.deleteTask(pathname.split('/')[4]));
        } else if (pathname === '/api/task-board/goals') {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const payload = await readJson(request, bodyLimit);
          fields(payload, ['projectId', 'title', 'note'], '新建目标请求');
          sendJson(response, 201, { goal: await taskBoard.createGoal(payload) });
        } else if (/^\/api\/task-board\/goals\/[^/]+$/.test(pathname)) {
          allowMethod(request, response, ['PUT', 'DELETE']);
          requireMutationHeaders(request);
          const goalId = pathname.split('/')[4];
          if (request.method === 'PUT') {
            const payload = await readJson(request, bodyLimit);
            fields(payload, ['title', 'note', 'status'], '更新目标请求');
            sendJson(response, 200, { goal: await taskBoard.updateGoal(goalId, payload) });
          } else {
            fields(await readJson(request, bodyLimit), [], '删除目标请求');
            sendJson(response, 200, await taskBoard.deleteGoal(goalId));
          }
        } else if (pathname === '/api/persona-memory') {
          allowMethod(request, response, ['GET', 'PUT']);
          if (request.method === 'GET') {
            const params = new URL(request.url, origin).searchParams;
            let projectId = params.get('projectId') ?? ROOT_PROJECT_ID;
            const query = params.get('q');
            const readPersona = (id) =>
              query
                ? capabilities.personaMemory
                    .search(query, id)
                    .then((results) => ({ results, projectId: id }))
                : capabilities.personaMemory.list(id).then((files) => ({ files, projectId: id }));
            let persona;
            try {
              persona = await readPersona(projectId);
            } catch (error) {
              if (error?.code !== 'PROJECT_DIRECTORY_NOT_FOUND') throw error;
              projectId = ROOT_PROJECT_ID;
              persona = await readPersona(projectId);
            }
            sendJson(response, 200, persona);
          } else {
            requireMutationHeaders(request);
            const payload = await readJson(request, 256 * 1024);
            fields(
              payload,
              ['scope', 'kind', 'projectId', 'content', 'restoreDefault'],
              '人设记忆保存请求',
            );
            const file = payload.restoreDefault
              ? await capabilities.personaMemory.restoreDefault(
                  payload.scope,
                  payload.kind,
                  payload.projectId ?? ROOT_PROJECT_ID,
                )
              : await capabilities.personaMemory.write(
                  payload.scope,
                  payload.kind,
                  payload.projectId ?? ROOT_PROJECT_ID,
                  payload.content,
                );
            sendJson(response, 200, { file });
          }
        } else if (pathname === '/api/context-estimate') {
          // Context-window breakdown for the composer ring: system
          // prompt (persona/memory injection) and enabled tool
          // definitions, estimated from their real text with the same
          // CJK-aware heuristic the UI uses for dialogue. Estimates,
          // labelled as such client-side; never invented constants.
          allowMethod(request, response, ['GET']);
          const params = new URL(request.url, origin).searchParams;
          let projectId = params.get('projectId') ?? ROOT_PROJECT_ID;
          let context;
          try {
            context = await capabilities.personaMemory.contextMessages(projectId);
          } catch {
            projectId = ROOT_PROJECT_ID;
            context = await capabilities.personaMemory.contextMessages(projectId);
          }
          const catalog = await capabilities.toolCatalog();
          const toolText = catalog
            .filter((tool) => tool.enabled)
            .map(
              (tool) =>
                `${tool.name}\n${tool.description ?? ''}\n${JSON.stringify(tool.inputSchema ?? {})}`,
            )
            .join('\n');
          sendJson(response, 200, {
            systemTokens: estimateTokens(context.map((m) => m.content).join('\n')),
            toolTokens: estimateTokens(toolText),
            toolsEnabled: catalog.filter((tool) => tool.enabled).length,
          });
        } else if (pathname === '/api/capabilities') {
          allowMethod(request, response, ['GET']);
          sendJson(response, 200, await capabilities.catalog(conversationId()));
        } else if (pathname === '/api/bridges') {
          allowMethod(request, response, ['GET']);
          sendJson(response, 200, { schemaVersion: 1, bridges: capabilities.bridges.list() });
        } else if (pathname === '/api/skills') {
          allowMethod(request, response, ['GET']);
          const context = await capabilities.resolveContext(conversationId());
          sendJson(response, 200, await capabilities.skills.list(context));
        } else if (pathname === '/api/skills/import') {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const payload = await readJson(request, bodyLimit);
          fields(payload, ['source', 'kind'], '导入技能请求');
          if (!capabilities.skillImporter)
            throw new AppError(503, 'SKILL_IMPORT_UNAVAILABLE', '技能导入未启用。');
          sendJson(response, 201, await capabilities.skillImporter.importSkill(payload));
        } else if (pathname === '/api/mcp/connections') {
          allowMethod(request, response, ['GET']);
          sendJson(response, 200, { connections: capabilities.mcp.listConnections() });
        } else if (pathname === '/api/tools/settings') {
          allowMethod(request, response, ['GET', 'PUT']);
          if (request.method === 'GET')
            sendJson(response, 200, await capabilities.getToolSettings());
          else {
            requireMutationHeaders(request);
            sendJson(
              response,
              200,
              await capabilities.updateToolSettings(await readJson(request, bodyLimit)),
            );
          }
        } else if (pathname === '/api/tools/bridge/status') {
          allowMethod(request, response, ['GET']);
          const force = new URL(request.url, origin).searchParams.get('force') === '1';
          sendJson(response, 200, {
            ...(await capabilities.ownBridgeStatus(force)),
            service: await serviceStatus(supervisorCfg(), supervisorDeps),
          });
        } else if (pathname === '/api/bridge/service') {
          allowMethod(request, response, ['GET', 'POST']);
          if (request.method === 'GET') {
            sendJson(response, 200, {
              service: await serviceStatus(supervisorCfg(), supervisorDeps),
              ownBridge: await capabilities.ownBridgeStatus(false),
            });
          } else {
            requireMutationHeaders(request);
            const payload = await readJson(request, bodyLimit);
            fields(payload, ['action'], '桥服务操作请求');
            if (
              !['health', 'start', 'stop', 'restart', 'guardian-start', 'guardian-stop'].includes(
                payload.action,
              )
            )
              throw new AppError(
                400,
                'INVALID_BRIDGE_ACTION',
                'action 仅接受 health、start、stop、restart、guardian-start 或 guardian-stop。',
              );
            sendJson(response, 200, await bridgeServiceAction(payload.action));
          }
        } else if (pathname === '/api/browser/open') {
          // Chat link / webpage card: 内建浏览器 by default (2.7.17).
          // Host validates the URL (public http/https).
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const payload = await readJson(request, bodyLimit);
          fields(payload, ['url', 'mode', 'keepCurrent'], '打开链接请求');
          const url = typeof payload.url === 'string' ? payload.url.trim() : '';
          if (!/^https?:\/\/[^\s]+$/i.test(url) || url.length > 2000)
            throw new AppError(400, 'INVALID_URL', '只打开公开 http/https 链接。');
          if (!['internal', 'external'].includes(payload.mode))
            throw new AppError(400, 'INVALID_MODE', 'mode 仅接受 internal 或 external。');
          // Webpage card (2.9.0): keepCurrent brings the built-in
          // browser forward as it stands instead of navigating it
          // back to the card url; url is only the no-page fallback.
          if (payload.keepCurrent !== undefined && typeof payload.keepCurrent !== 'boolean')
            throw new AppError(400, 'INVALID_KEEP_CURRENT', 'keepCurrent 仅接受布尔值。');
          const envelope = await capabilities.openBrowserLink(
            url,
            payload.mode,
            payload.keepCurrent === true,
          );
          sendJson(response, envelope.ok ? 200 : 502, envelope);
        } else if (pathname === '/api/browser/preview') {
          // Live webpage-card window (2.7.19): one small frame of
          // what the built-in browser shows right now, polled by
          // visible cards in the chat.
          allowMethod(request, response, ['GET']);
          const envelope = await capabilities.browserPreview();
          sendJson(response, envelope.ok ? 200 : 502, envelope);
        } else if (pathname === '/api/browser/control-event') {
          // Host BrowserActivity takeover/handover: tell the agent
          // the user is operating the page, and on handover that
          // assistance is done (wakes a turn when idle).
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const payload = await readJson(request, bodyLimit);
          fields(payload, ['event', 'url', 'title', 'eventId'], '浏览器接管事件请求');
          if (!['takeover', 'handover'].includes(payload.event))
            throw new AppError(400, 'INVALID_EVENT', 'event 仅接受 takeover 或 handover。');
          const url =
            typeof payload.url === 'string' && /^https?:\/\/[^\s]+$/i.test(payload.url.trim())
              ? payload.url.trim().slice(0, 2000)
              : '';
          sendJson(
            response,
            202,
            await browserControlEvent({
              event: payload.event,
              url,
              title: typeof payload.title === 'string' ? payload.title.trim().slice(0, 300) : '',
              eventId: typeof payload.eventId === 'string' ? payload.eventId : '',
            }),
          );
        } else if (pathname === '/api/tools/logs') {
          allowMethod(request, response, ['GET']);
          const limitParam = new URL(request.url, origin).searchParams.get('limit');
          const limit = limitParam === null ? 100 : Number(limitParam);
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
            throw new AppError(400, 'INVALID_LOG_LIMIT', 'limit 请填写 1–200 的整数。');
          sendJson(response, 200, { logs: await capabilities.listToolLogs(limit) });
        } else if (pathname === '/api/background-tasks') {
          // Floating bar (3.1.4): the Android host polls this while
          // backgrounded. Deliberately tiny — /api/status builds the
          // tool catalog and log tails and must not be polled.
          allowMethod(request, response, ['GET']);
          sendJson(
            response,
            200,
            summarizeBackgroundTasks({
              subagents: subagentManager ? subagentManager.list() : [],
              runningCount: subagentManager ? subagentManager.runningCount : 0,
              activeGenerations: activeGenerations.values(),
              liveRuns: activeRuns.values(),
            }),
          );
        } else if (pathname === '/api/subagents') {
          allowMethod(request, response, ['GET']);
          sendJson(response, 200, {
            subagents: subagentManager ? subagentManager.list() : [],
            runningCount: subagentManager ? subagentManager.runningCount : 0,
          });
        } else if (/^\/api\/subagents\/[^/]+\/close$/.test(pathname)) {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          fields(await readJson(request, bodyLimit), [], '停止子代理请求');
          const subagentId = pathname.split('/')[3];
          const item = subagentManager?.get(subagentId);
          if (!item) throw new AppError(404, 'SUBAGENT_NOT_FOUND', '未找到该子代理。');
          sendJson(response, 200, {
            id: subagentId,
            stopped: subagentManager.close(subagentId),
            status: item.status,
          });
        } else if (pathname === '/api/tool-approvals/pending') {
          allowMethod(request, response, ['GET']);
          sendJson(response, 200, { approvals: approvals.list() });
        } else if (/^\/api\/tool-approvals\/[^/]+$/.test(pathname)) {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const payload = await readJson(request, bodyLimit);
          fields(payload, ['decision'], '工具审批请求');
          if (!['approve', 'deny'].includes(payload.decision))
            throw new AppError(
              400,
              'INVALID_APPROVAL_DECISION',
              "decision 仅接受 'approve' 或 'deny'。",
            );
          const approvalId = pathname.split('/')[3];
          if (!approvals.decide(approvalId, payload.decision))
            throw new AppError(404, 'APPROVAL_NOT_FOUND', '该审批不存在、已处理或已超时。');
          sendJson(response, 200, { approvalId, decision: payload.decision });
        } else if (pathname === '/api/tool-calls') {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const payload = await readJson(request, bodyLimit);
          const startedAt = Date.now();
          const result = await capabilities.runtime.invoke(payload);
          await capabilities.recordToolLog({
            conversationId: payload.conversationId,
            tool:
              payload.tool?.kind === 'mcp'
                ? payload.tool.remoteName
                : (payload.tool?.toolId ?? 'unknown'),
            kind: payload.tool?.kind ?? 'builtin',
            status:
              result.state === 'succeeded'
                ? result.result?.value?.timedOut
                  ? 'timeout'
                  : 'succeeded'
                : 'failed',
            durationMs: Date.now() - startedAt,
            argumentsSummary: argumentsSummary(payload.arguments ?? {}),
            summary: result.error?.message ?? result.state,
          });
          sendJson(response, 200, result);
        } else if (/^\/api\/tool-calls\/[^/]+\/cancel$/.test(pathname)) {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const payload = await readJson(request, bodyLimit);
          fields(payload, ['conversationId'], '取消调用请求');
          sendJson(
            response,
            200,
            await capabilities.runtime.cancel(pathname.split('/')[3], payload.conversationId),
          );
        } else if (/^\/api\/tool-calls\/[^/]+$/.test(pathname)) {
          allowMethod(request, response, ['GET']);
          sendJson(
            response,
            200,
            await capabilities.runtime.getCall(pathname.split('/')[3], conversationId()),
          );
        } else if (pathname === '/api/workspace') {
          allowMethod(request, response, ['GET']);
          sendJson(response, 200, await capabilities.systemCommand('workspace.inspect', {}));
        } else if (pathname === '/api/projects') {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const payload = await readJson(request, bodyLimit);
          const result = await capabilities.systemCommand('project.create', payload);
          sendJson(response, result.replayed ? 200 : 201, result);
        } else if (/^\/api\/projects\/[^/]+\/(rename|pin|branch|delete)$/.test(pathname)) {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const [, , , projectId, action] = pathname.split('/');
          const payload = await readJson(request, bodyLimit);
          if (projectId === ROOT_PROJECT_ID && action !== 'branch')
            throw new AppError(400, 'ROOT_PROJECT_PROTECTED', '默认项目不能改名、置顶或删除。');
          if (action === 'rename') {
            sendJson(response, 200, await adapter.renameProject(projectId, payload));
          } else if (action === 'pin') {
            sendJson(response, 200, await adapter.setProjectPinned(projectId, payload));
          } else if (action === 'delete') {
            fields(payload, ['name', 'directory'], '删除项目请求');
            const result = await adapter.deleteProject(projectId, payload);
            const removed = await chatStore.deleteProjectConversations(projectId);
            for (const id of removed.deleted) await attachmentStore.removeConversation(id);
            sendJson(response, 200, result);
          } else {
            fields(payload, ['name', 'directory'], '分支项目请求');
            const sourceName =
              projectId === ROOT_PROJECT_ID
                ? '默认对话'
                : (await adapter.getProject(projectId, payload)).project.name;
            const branchName = `${sourceName} 分支`.slice(0, 48).trim();
            const created = await adapter.createProject({
              name: branchName,
              operationId: `branch-${randomUUID()}`,
            });
            const copied = await chatStore.branchProjectConversations(
              projectId,
              created.project.id,
            );
            for (const copy of copied.copies ?? [])
              if (copy.sourceId) await attachmentStore.copyConversation(copy.sourceId, copy.id);
            sendJson(response, 201, {
              project: created.project,
              conversations: copied.conversations,
            });
          }
        } else if (pathname.startsWith('/api/projects/operations/')) {
          allowMethod(request, response, ['GET']);
          const operationId = pathname.slice('/api/projects/operations/'.length);
          sendJson(
            response,
            200,
            await capabilities.systemCommand('project.inspect', { operationId }),
          );
        } else if (/^\/api\/conversations\/[^/]+\/attachments$/.test(pathname)) {
          // Raw-body upload: bytes are stored server-side, the message
          // only carries the returned reference.
          allowMethod(request, response, ['POST']);
          if (request.headers['x-m-aigent'] !== '1')
            throw new AppError(403, 'CLIENT_HEADER_REQUIRED', '变更请求请携带 X-M-Aigent: 1。');
          const id = pathname.split('/')[3];
          await chatStore.getConversation(id);
          const name = new URL(request.url, origin).searchParams.get('name') ?? '';
          const chunks = [];
          let size = 0;
          for await (const chunk of request) {
            size += chunk.length;
            if (size > 50 * 1024 * 1024)
              throw new AppError(413, 'ATTACHMENT_TOO_LARGE', '附件上限 50MB。');
            chunks.push(chunk);
          }
          const ref = await attachmentStore.save(id, name, Buffer.concat(chunks));
          sendJson(response, 201, { attachment: ref });
        } else if (/^\/api\/attachments\/[^/]+\/[^/]+$/.test(pathname)) {
          allowMethod(request, response, ['GET', 'HEAD']);
          const [, , , conversationId, attachmentId] = pathname.split('/');
          const resolved = await attachmentStore.resolve(conversationId, attachmentId);
          if (!resolved) throw new AppError(404, 'ATTACHMENT_NOT_FOUND', '未找到该附件。');
          if (resolved.lost)
            throw new AppError(
              410,
              'ATTACHMENT_BODY_LOST',
              '该 JSON 附件原文已被旧版本覆盖，请重新上传。',
            );
          serveMediaFile(request, response, {
            file: resolved.file,
            size: resolved.size,
            mime: resolved.ref.mime,
            name: resolved.ref.name,
            download: new URL(request.url, origin).searchParams.get('download') === '1',
          });
        } else if (pathname === '/api/media') {
          // Tool-generated media convention: assistant references a
          // project-relative path; only files inside that conversation's
          // project directory are served.
          allowMethod(request, response, ['GET', 'HEAD']);
          const params = new URL(request.url, origin).searchParams;
          const conversationId = params.get('conversationId') ?? '';
          const relativePath = params.get('path') ?? '';
          const { conversation } = await chatStore.getConversation(conversationId);
          const project =
            conversation.projectId === ROOT_PROJECT_ID
              ? { directory: adapter.rootDirectory }
              : (await adapter.getProject(conversation.projectId)).project;
          const resolved = await resolveProjectMedia(project.directory, relativePath);
          if (!resolved) throw new AppError(404, 'MEDIA_NOT_FOUND', '未找到该媒体文件。');
          serveMediaFile(request, response, {
            ...resolved,
            download: params.get('download') === '1',
          });
        } else if (pathname === '/api/conversations') {
          allowMethod(request, response, ['GET', 'POST']);
          if (request.method === 'GET')
            sendJson(response, 200, await chatStore.listConversations());
          else {
            requireMutationHeaders(request);
            const result = await chatStore.createConversation(await readJson(request, bodyLimit));
            sendJson(response, result.replayed ? 200 : 201, result);
          }
        } else if (pathname === '/api/conversations/import') {
          // "import" remains a valid conversation ID: GET reads it, POST migrates.
          allowMethod(request, response, ['GET', 'POST']);
          if (request.method === 'GET')
            sendJson(response, 200, await chatStore.getConversation('import'));
          else {
            requireMutationHeaders(request);
            const result = await chatStore.importConversations(
              await readJson(request, CHAT_LIMITS.importBodyBytes),
            );
            sendJson(response, result.replayed ? 200 : 201, result);
          }
        } else if (/^\/api\/conversations\/[^/]+\/rolling-summary\/undo$/.test(pathname)) {
          // Undo the last rolling-summary segment (3.3.8): its rounds
          // come back verbatim on the next send. Originals never left.
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const [, , , conversationId] = pathname.split('/');
          const payload = await readJson(request, bodyLimit);
          fields(payload, [], '撤销摘要请求');
          const { state } = await chatStore.getRollingSummary(conversationId);
          const { state: next, removed } = undoRollingSegment(state);
          await chatStore.saveRollingSummary(conversationId, next);
          sendJson(response, 200, {
            removed: removed
              ? { fromRound: removed.fromRound, toRound: removed.toRound }
              : null,
            throughRound: next.throughRound,
          });
        } else if (/^\/api\/conversations\/[^/]+\/(rename|pin|branch|delete)$/.test(pathname)) {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const [, , , conversationId, action] = pathname.split('/');
          const payload = await readJson(request, bodyLimit);
          if (action === 'rename')
            sendJson(response, 200, await chatStore.renameConversation(conversationId, payload));
          else if (action === 'pin')
            sendJson(response, 200, await chatStore.setConversationPinned(conversationId, payload));
          else {
            fields(payload, [], action === 'branch' ? '分支会话请求' : '删除会话请求');
            const result =
              action === 'branch'
                ? await chatStore.branchConversation(conversationId)
                : await chatStore.deleteConversation(conversationId);
            if (action === 'branch')
              await attachmentStore.copyConversation(conversationId, result.conversation.id);
            else await attachmentStore.removeConversation(conversationId);
            sendJson(response, action === 'branch' ? 201 : 200, result);
          }
        } else if (
          /^\/api\/conversations\/[^/]+\/messages\/[^/]+\/(branch|rollback)$/.test(pathname)
        ) {
          // Long-press user message: 分支 forks a new conversation with
          // only the messages up to this one (original untouched);
          // 删除 rolls back to the previous turn, deleting this user
          // message and everything after it.
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const [, , , id, , messageId, action] = pathname.split('/');
          const payload = await readJson(request, bodyLimit);
          fields(payload, [], action === 'branch' ? '分支消息请求' : '回滚消息请求');
          if (action === 'branch') {
            const result = await chatStore.branchConversationAt(id, messageId);
            await attachmentStore.copyConversationAttachments(
              id,
              result.conversation.id,
              result.attachmentIds,
            );
            sendJson(response, 201, { conversation: result.conversation });
          } else {
            const result = await chatStore.rollbackConversation(id, messageId);
            await attachmentStore.removeAttachments(id, result.removedAttachmentIds);
            sendJson(response, 200, { conversation: result.conversation });
          }
        } else if (/^\/api\/conversations\/[^/]+\/messages\/[^/]+\/edit\/stream$/.test(pathname)) {
          // Long-press 编辑, sent from the composer: rewrite this user
          // message, drop everything after its reply (old reply kept
          // as a version, later turns backed up into a branch), then
          // stream the regenerated reply as a new version.
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const [, , , id, , messageId] = pathname.split('/');
          const payload = await readJson(request, bodyLimit);
          fields(
            payload,
            [
              'text',
              'attachments',
              'model',
              'toolsEnabled',
              'permissionMode',
              'reasoningEffort',
              'fastMode',
            ],
            '编辑消息请求',
          );
          if (typeof modelGateway.chat !== 'function')
            throw new AppError(409, 'MODEL_NOT_CONFIGURED', '尚未配置可用模型。');
          const edited = await chatStore.editUserMessage(id, messageId, payload);
          if (edited.backupConversation)
            await attachmentStore.copyConversationAttachments(
              id,
              edited.backupConversation.id,
              edited.backupAttachmentIds,
            );
          await attachmentStore.removeAttachments(id, edited.removedAttachmentIds);
          const anchorIndex = edited.conversation.messages.findIndex(
            (message) => message.id === messageId,
          );
          await streamModelReply({
            request,
            response,
            conversationId: id,
            history: await modelHistory(id, edited.conversation.messages.slice(0, anchorIndex + 1)),
            model:
              typeof payload.model === 'string' && payload.model
                ? payload.model
                : process.env.MAIGENT_MODEL,
            toolsEnabled: payload.toolsEnabled,
            reasoningEffort: payload.reasoningEffort,
            fastMode: payload.fastMode === true,
            permissionMode: payload.permissionMode,
            initialConversation: edited.conversation,
            doneExtras: () =>
              edited.backupConversation ? { backupConversation: edited.backupConversation } : {},
            persist: (reply) =>
              edited.assistantMessageId
                ? chatStore.addAssistantVersion(id, edited.assistantMessageId, reply)
                : chatStore.appendAssistantMessage(id, {
                    ...reply,
                    anchorUserMessageId: messageId,
                  }),
          });
        } else if (
          /^\/api\/conversations\/[^/]+\/messages\/[^/]+\/regenerate\/stream$/.test(pathname)
        ) {
          // Retry/regenerate: a new version under the original user
          // message, never a new user turn. History is the context up
          // to that user message (current versions only).
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const [, , , id, , messageId] = pathname.split('/');
          const payload = await readJson(request, bodyLimit);
          fields(
            payload,
            ['model', 'toolsEnabled', 'permissionMode', 'reasoningEffort', 'fastMode'],
            '重新生成请求',
          );
          if (
            payload.model !== undefined &&
            (typeof payload.model !== 'string' ||
              payload.model.length > 512 ||
              /[\s#\u0000-\u001f\u007f]/.test(payload.model))
          )
            throw new AppError(400, 'INVALID_MODEL', 'model 请使用不含空白的模型 ID 字符串。');
          if (payload.toolsEnabled !== undefined && typeof payload.toolsEnabled !== 'boolean')
            throw new AppError(400, 'INVALID_TOOLS_ENABLED', 'toolsEnabled 请使用布尔值。');
          if (
            payload.permissionMode !== undefined &&
            !['read-only', 'workspace', 'full', 'auto-review', 'off'].includes(
              payload.permissionMode,
            )
          )
            throw new AppError(
              400,
              'INVALID_PERMISSION_MODE',
              'permissionMode 不是有效的授权档位。',
            );
          if (
            payload.reasoningEffort !== undefined &&
            !['auto', 'off', 'low', 'medium', 'high', 'max'].includes(payload.reasoningEffort)
          )
            throw new AppError(
              400,
              'INVALID_REASONING_EFFORT',
              'reasoningEffort 不是有效的推理等级。',
            );
          if (payload.fastMode !== undefined && typeof payload.fastMode !== 'boolean')
            throw new AppError(400, 'INVALID_FAST_MODE', 'fastMode 请使用布尔值。');
          const { conversation } = await chatStore.getConversation(id);
          const assistantIndex = conversation.messages.findIndex(
            (message) => message.id === messageId,
          );
          const assistant = conversation.messages[assistantIndex];
          if (!assistant || assistant.role !== 'assistant' || assistant.kind === 'receipt')
            throw new AppError(404, 'MESSAGE_NOT_FOUND', '未找到该助手消息。');
          const anchorIndex = conversation.messages
            .slice(0, assistantIndex)
            .map((message, index) => ({ message, index }))
            .filter(({ message }) => message.role === 'user')
            .at(-1)?.index;
          if (anchorIndex === undefined)
            throw new AppError(400, 'MESSAGE_NOT_REGENERABLE', '该消息没有对应的用户消息。');
          if (typeof modelGateway.chat !== 'function')
            throw new AppError(409, 'MODEL_NOT_CONFIGURED', '尚未配置可用模型。');
          await streamModelReply({
            request,
            response,
            conversationId: id,
            history: await modelHistory(id, conversation.messages.slice(0, anchorIndex + 1)),
            model:
              typeof payload.model === 'string' && payload.model
                ? payload.model
                : process.env.MAIGENT_MODEL,
            toolsEnabled: payload.toolsEnabled,
            reasoningEffort: payload.reasoningEffort,
            fastMode: payload.fastMode === true,
            permissionMode: payload.permissionMode,
            initialConversation: conversation,
            persist: (reply) => chatStore.addAssistantVersion(id, messageId, reply),
          });
        } else if (/^\/api\/conversations\/[^/]+\/messages\/[^/]+\/version$/.test(pathname)) {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const [, , , id, , messageId] = pathname.split('/');
          const payload = await readJson(request, bodyLimit);
          fields(payload, ['index'], '切换回复版本请求');
          sendJson(
            response,
            200,
            await chatStore.selectAssistantVersion(id, messageId, payload.index),
          );
        } else if (/^\/api\/conversations\/[^/]+\/generation$/.test(pathname)) {
          // Is a generation still running server-side for this
          // conversation? Lets a reconnected client resume watching
          // instead of assuming the reply died with its connection.
          allowMethod(request, response, ['GET']);
          const id = pathname.split('/')[3];
          const run = activeRuns.get(id);
          sendJson(response, 200, {
            active: Boolean(run?.accepting || run?.liveActive),
            generationId: run?.generationId ?? null,
            startedAt: run?.startedAt ?? null,
            queuedAppends: run?.queue.length ?? 0,
            // Server-side run with no SSE client (wake turn, or a
            // subagent child working in its own conversation):
            // serve its live snapshot so the chat renders the
            // workflow while it works (2.9.7).
            ...(run?.browserWake
              ? { browserWake: true, wakeKind: run.wakeKind ?? 'browser', live: run.live ?? null }
              : run?.subagent
                ? { subagent: true, live: run.live ?? null }
                : {}),
          });
        } else if (/^\/api\/conversations\/[^/]+\/generation\/stop$/.test(pathname)) {
          // The ONLY client-driven cancellation: user pressed 暂停.
          // Plain disconnects no longer abort (see streamModelReply).
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const id = pathname.split('/')[3];
          const payload = await readJson(request, bodyLimit);
          fields(payload, [], '停止生成请求');
          const run = activeRuns.get(id);
          sendJson(response, 200, { stopped: run ? run.stop('user_stop') : false });
        } else if (/^\/api\/conversations\/[^/]+\/messages\/append$/.test(pathname)) {
          // Mid-generation append (纠偏): saved immediately (idempotent
          // by message id), queued into the live run. The agent loop
          // injects it before its next model round; if the reply was
          // already finishing, the stream auto-runs it as the next
          // turn. No live run -> 409 and nothing is saved, so the
          // client can send it as a normal message instead.
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const id = pathname.split('/')[3];
          const payload = await readJson(request, bodyLimit);
          const run = activeRuns.get(id);
          if (!run?.accepting)
            throw new AppError(409, 'NO_ACTIVE_GENERATION', '当前没有正在生成的回复，请直接发送。');
          run.pending += 1;
          try {
            const saved = await chatStore.appendUserMessage(id, payload, { append: true });
            if (!saved.replayed) run.queue.push({ id: payload.id });
            const storedAppend = saved.conversation.messages.find(
              (message) => message.id === payload.id,
            );
            run.sendEvent('append_received', {
              messageId: payload.id,
              text: storedAppend?.text ?? payload.text ?? '',
              ...(storedAppend?.attachments?.length
                ? { attachments: storedAppend.attachments }
                : {}),
              message: '已追加，模型会在下一轮看到；若本轮已结束将自动作为下一轮发送。',
            });
            sendJson(response, 202, {
              conversation: saved.conversation,
              queued: !saved.replayed,
              replayed: saved.replayed,
              note: '已追加：模型会在下一工具轮/下一段看到你的纠偏；若本轮已结束，将自动作为下一轮发送。',
            });
          } finally {
            run.pending -= 1;
          }
        } else if (/^\/api\/conversations\/[^/]+\/messages\/stream$/.test(pathname)) {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const id = pathname.split('/')[3];
          const payload = await readJson(request, bodyLimit);
          const saved = await chatStore.appendUserMessage(id, payload);
          const messages = saved.conversation.messages;
          const userIndex = messages.findIndex((message) => message.id === payload.id);
          const alreadyAnswered =
            userIndex >= 0 &&
            messages.slice(userIndex + 1).some((message) => message.role === 'assistant');
          if (alreadyAnswered || typeof modelGateway.chat !== 'function') {
            request.setTimeout(0);
            response.setTimeout(0);
            response.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-store',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
            });
            response.socket?.setNoDelay(true);
            response.write(
              `event: saved\ndata: ${JSON.stringify({ conversation: saved.conversation, replayed: saved.replayed })}\n\n`,
            );
            response.write(
              `event: done\ndata: ${JSON.stringify({ conversation: saved.conversation, replayed: true })}\n\n`,
            );
            response.end();
          } else {
            await streamModelReply({
              request,
              response,
              conversationId: id,
              history: await modelHistory(id, messages),
              // No model in payload (notification inline reply):
              // keep the conversation's last-used model.
              model:
                typeof payload.model === 'string' && payload.model
                  ? payload.model
                  : ([...messages].reverse().find((message) => message.stats?.model)?.stats.model ??
                    process.env.MAIGENT_MODEL),
              toolsEnabled: payload.toolsEnabled,
              reasoningEffort: payload.reasoningEffort,
              fastMode: payload.fastMode === true,
              permissionMode: payload.permissionMode,
              initialConversation: saved.conversation,
              replayed: saved.replayed,
              statusCode: saved.replayed ? 200 : 201,
              persist: (reply) =>
                chatStore.appendAssistantMessage(id, {
                  ...reply,
                  anchorUserMessageId: payload.id,
                }),
            });
          }
        } else if (/^\/api\/conversations\/[^/]+\/messages$/.test(pathname)) {
          allowMethod(request, response, ['POST']);
          requireMutationHeaders(request);
          const id = pathname.split('/')[3];
          const payload = await readJson(request, bodyLimit);
          if (typeof modelGateway.chat !== 'function') {
            const result = await chatStore.appendMessage(id, payload);
            sendJson(response, result.replayed ? 200 : 201, result);
          } else {
            const saved = await chatStore.appendUserMessage(id, payload);
            const messages = saved.conversation.messages;
            const userIndex = messages.findIndex((message) => message.id === payload.id);
            const alreadyAnswered =
              userIndex >= 0 &&
              messages.slice(userIndex + 1).some((message) => message.role === 'assistant');
            if (alreadyAnswered) {
              sendJson(response, 200, { conversation: saved.conversation, replayed: true });
            } else {
              const history = await modelHistory(id, messages);
              const startedAt = Date.now();
              try {
                const selectedModel =
                  typeof payload.model === 'string' && payload.model
                    ? payload.model
                    : process.env.MAIGENT_MODEL;
                const channel =
                  (await capabilities.getToolSettings()).inferenceChannel === 'gateway'
                    ? 'gateway'
                    : 'direct';
                // Same rolling summary + compaction as the agent path.
                const toolSettings = await capabilities.getToolSettings();
                let summaryFailure = null;
                const summarize = async (transcript, systemPrompt = SUMMARY_SYSTEM_PROMPT) => {
                  if (summaryFailure) throw summaryFailure;
                  const input = {
                    channel,
                    ...(selectedModel ? { model: selectedModel } : {}),
                    reasoningEffort: 'low',
                    messages: [
                      { role: 'system', content: systemPrompt },
                      { role: 'user', content: transcript },
                    ],
                  };
                  try {
                    if (typeof modelGateway.chatStream === 'function') {
                      let text = '';
                      const reply = await modelGateway.chatStream(input, {
                        onDelta: (delta) => {
                          text += delta;
                        },
                        onReasoning: () => {},
                      });
                      return text || reply?.content || '';
                    }
                    const summaryReply = await modelGateway.chat(input);
                    return summaryReply?.content ?? '';
                  } catch (error) {
                    summaryFailure = error;
                    throw error;
                  }
                };
                const rollingProps = await rollingSummaryProps(id);
                const rolling = await applyRollingSummary(
                  await withPersonaContext(id, history),
                  {
                    summarize,
                    state: rollingProps.rollingSummaryState,
                    everyRounds: toolSettings.summaryEveryRounds,
                    keepRecentRounds: toolSettings.summaryKeepRecentRounds,
                  },
                );
                if (rolling.report.newSegments.length || rolling.report.ancientMerged || rolling.report.invalidated || rolling.report.degraded)
                  await rollingProps
                    .onRollingSummaryState(rolling.state)
                    .catch(() => {});
                const compacted = await compactHistory(rolling.messages, { summarize });
                const reply = await modelGateway.chat({
                  channel,
                  ...(selectedModel ? { model: selectedModel } : {}),
                  ...(payload.reasoningEffort && payload.reasoningEffort !== 'auto'
                    ? { reasoningEffort: payload.reasoningEffort }
                    : {}),
                  ...(payload.fastMode === true ? { fastMode: true } : {}),
                  messages: compacted.messages,
                });
                const result = await chatStore.appendAssistantMessage(id, {
                  text: reply.content,
                  anchorUserMessageId: payload.id,
                  stats: {
                    model: reply.model ?? selectedModel,
                    durationMs: Date.now() - startedAt,
                    usage: reply.usage ?? null,
                  },
                });
                sendJson(response, saved.replayed ? 200 : 201, {
                  conversation: result.conversation,
                  replayed: saved.replayed,
                  model: reply.model,
                });
              } catch (error) {
                const modelError = {
                  code: typeof error?.code === 'string' ? error.code : 'MODEL_CALL_FAILED',
                  message:
                    typeof error?.message === 'string' && error.message
                      ? error.message.slice(0, 500)
                      : '模型调用失败。',
                };
                const result = await chatStore.appendAssistantMessage(id, {
                  text: `模型调用失败（${modelError.code}）：${modelError.message}`,
                  status: 'failed',
                  anchorUserMessageId: payload.id,
                  stats: { durationMs: Date.now() - startedAt },
                });
                sendJson(response, saved.replayed ? 200 : 201, {
                  conversation: result.conversation,
                  replayed: saved.replayed,
                  modelError,
                });
              }
            }
          }
        } else if (pathname === '/api/search/conversations') {
          allowMethod(request, response, ['GET']);
          const params = new URL(request.url, origin).searchParams;
          sendJson(
            response,
            200,
            await chatStore.searchConversations({
              query: params.get('q') ?? '',
              projectId: params.get('projectId') ?? '',
              limit: params.get('limit') ?? undefined,
              offset: params.get('offset') ?? undefined,
            }),
          );
        } else if (/^\/api\/conversations\/[^/]+$/.test(pathname)) {
          allowMethod(request, response, ['GET']);
          sendJson(response, 200, await chatStore.getConversation(pathname.split('/')[3]));
        } else if (pathname === '/api' || pathname.startsWith('/api/')) {
          // M-Aigent's own namespaces are handled above; anything else
          // under /api/ belongs to the full Magpie web UI when it runs.
          const ownNamespace =
            pathname === '/api' ||
            /^\/api\/(conversations|projects|search|tool-calls|tools|tool-approvals|mcp|model-gateway|health|capabilities|status|persona-memory|context-estimate|scheduled-tasks|task-board|subagents|background-tasks|bridges|bridge|skills|workspace|about|attachments|media)(\/|$)/.test(
              pathname,
            );
          if (!ownNamespace && magpieProxy) {
            if (!proxyWriteAllowed())
              throw new AppError(403, 'ORIGIN_NOT_ALLOWED', '请求来源与当前服务不同源。');
            await modelGateway.proxyWeb(request, response, request.url);
          } else {
            throw new AppError(404, 'API_NOT_FOUND', '未找到所请求的 API。');
          }
        } else {
          await serveStatic(request, response, pathname);
        }
      } catch (error) {
        if (response.headersSent) {
          if (!response.destroyed) response.destroy();
          return;
        }
        const failure =
          error instanceof AppError
            ? error
            : new AppError(500, 'INTERNAL_ERROR', '服务处理请求时发生错误，请检查服务日志。');
        if (!(error instanceof AppError)) (options.onError ?? console.error)(error);
        if (!request.complete) {
          response.setHeader('Connection', 'close');
          request.resume();
        }
        sendJson(response, failure.status, {
          error: failure.message,
          code: failure.code,
          ...failure.details,
        });
      }
    },
  );
  // WebSocket upgrades for the full Magpie UI / its plugin pages.
  app.on('upgrade', (request, socket, head) => {
    try {
      const { pathname, origin } = requestLocation(request);
      // Sandboxed plugin-page frames send Origin: null (see proxyWeb
      // branch above); their service WebSockets live under the token
      // path, which Magpie itself guards.
      const sameOrigin =
        request.headers.origin === undefined ||
        request.headers.origin === origin ||
        (pathname.startsWith('/_magpie/plugin/') && request.headers.origin === 'null');
      if (!sameOrigin || typeof modelGateway.proxyUpgrade !== 'function') {
        socket.destroy();
        return;
      }
      if (pathname.startsWith('/magpie/'))
        modelGateway.proxyUpgrade(request, socket, head, request.url.slice('/magpie'.length));
      else if (
        pathname.startsWith('/api/') ||
        pathname.startsWith('/_magpie/plugin/') ||
        pathname.startsWith('/_magpie/a/')
      )
        modelGateway.proxyUpgrade(request, socket, head, request.url);
      else socket.destroy();
    } catch {
      socket.destroy();
    }
  });
  let shuttingDown;
  let closingStores;
  let closingGateway;
  const closeGateway = () => {
    closingGateway ??= Promise.resolve().then(() => modelGateway.close());
    return closingGateway;
  };
  const closeStores = () => {
    closingStores ??= (async () => {
      // Stop the scheduler (aborting unattended runs) before stores close.
      await scheduler?.close().catch(() => {});
      taskBoard.close();
      await subagentManager?.closeAll().catch(() => {});
      // Wake turns (browser handover / subagent handoff summary)
      // write to the chat store; abort and drain them before the
      // store closes under them. A handoff landing during closeAll
      // can start one last wake, hence the loop.
      const wakeDeadline = Date.now() + 5000;
      while (wakeRunning.size && Date.now() < wakeDeadline) {
        for (const controller of wakeControllers.values()) controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const results = await Promise.allSettled([
        Promise.resolve().then(() => capabilities.close()),
        closeGateway(),
      ]);
      results.push(
        ...(await Promise.allSettled([
          Promise.resolve().then(() => chatStore.close()),
          Promise.resolve().then(() => adapter.close()),
        ])),
      );
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    })();
    return closingStores;
  };
  appRef = app;
  Object.defineProperties(app, {
    directoryAdapter: { value: adapter },
    chatStore: { value: chatStore },
    capabilityService: { value: capabilities },
    modelGateway: { value: modelGateway },
    scheduler: { value: scheduler },
    subagents: { value: subagentManager },
    config: {
      value: Object.freeze({
        rootDirectory: adapter.rootDirectory,
        dataDirectory: adapter.dataDirectory ?? dataDirectory,
        staticDirectory,
        bodyLimit,
        autoStartEmbedded,
        importBodyLimit: CHAT_LIMITS.importBodyBytes,
      }),
    },
    shutdown: {
      value: () => {
        shuttingDown ??= (async () => {
          // Abort gateway requests before waiting for HTTP clients to drain.
          void closeGateway().catch(() => {});
          try {
            if (app.listening) {
              await new Promise((resolve, reject) => {
                app.close((error) => (error ? reject(error) : resolve()));
                app.closeIdleConnections();
              });
            }
          } finally {
            await closeStores();
          }
        })();
        return shuttingDown;
      },
    },
    [Symbol.asyncDispose]: { value: () => app.shutdown() },
  });
  // Standard server.close() starts cleanup once; shutdown()/async disposal also await it.
  app.on('close', () => {
    closeStores().catch((error) => (options.onError ?? console.error)(error));
  });
  return app;
}
