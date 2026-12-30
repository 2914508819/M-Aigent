import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { AppError } from '../server/errors.mjs';
import { APP_VERSION } from './version.mjs';

const invalid = (message) => new AppError(400, 'MCP_INVALID_CONFIG', message);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function positiveInteger(value, name, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw invalid(`${name} 必须为有效正整数。`);
  }
  return value;
}

function identity(config) {
  if (
    !record(config) ||
    typeof config.id !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(config.id)
  ) {
    throw invalid('MCP 连接 ID 应为 1–128 位字母、数字或 . _ : -，首字符为字母或数字。');
  }
  if (config.label !== undefined && typeof config.label !== 'string') {
    throw invalid('MCP 连接 label 必须为字符串。');
  }
  return { id: config.id, label: config.label };
}

function stringMap(value, name) {
  if (value === undefined) return undefined;
  if (!record(value) || Object.values(value).some((item) => typeof item !== 'string')) {
    throw invalid(`MCP ${name} 必须为字符串键值对象。`);
  }
  return { ...value };
}

function transportFactory(config) {
  if (!record(config)) throw invalid('MCP 连接缺少 transport 配置。');
  if (config.type === 'stdio') {
    if (
      typeof config.command !== 'string' ||
      !config.command.trim() ||
      config.command.includes('\0')
    ) {
      throw invalid('MCP stdio command 必须为有效字符串。');
    }
    if (
      config.args !== undefined &&
      (!Array.isArray(config.args) ||
        config.args.some((item) => typeof item !== 'string' || item.includes('\0')))
    ) {
      throw invalid('MCP stdio args 必须为字符串数组。');
    }
    if (
      config.cwd !== undefined &&
      (typeof config.cwd !== 'string' || !config.cwd || config.cwd.includes('\0'))
    ) {
      throw invalid('MCP stdio cwd 必须为有效字符串。');
    }
    const parameters = {
      command: config.command,
      args: config.args ? [...config.args] : undefined,
      cwd: config.cwd,
      env: {
        ...stringMap(config.env, 'env'),
        // Android node shim paths only (3.6.5): an MCP stdio server
        // spawned as `node ...` via libnodeshim needs host paths to
        // re-exec; no other parent env leaks.
        ...(process.platform === 'android'
          ? Object.fromEntries(
              ['MAIGENT_NODE_SHIM', 'MAIGENT_APK_PATH', 'MAIGENT_FILES_DIR', 'MAIGENT_NODE_DIR']
                .filter((name) => process.env[name])
                .map((name) => [name, process.env[name]]),
            )
          : {}),
      },
      // The official transport adds only its small default environment allowlist.
      // Never spread process.env, and never inherit a remote server's stderr into logs.
      stderr: 'ignore',
    };
    return () => new StdioClientTransport(parameters);
  }
  if (config.type === 'streamable-http') {
    let url;
    try {
      url = new URL(config.url);
    } catch {
      throw invalid('MCP HTTP url 必须为有效 URL。');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw invalid('MCP HTTP url 必须使用 http/https，凭据应放在 headers。');
    }
    const headers = stringMap(config.headers, 'headers');
    try {
      new Headers(headers);
    } catch {
      throw invalid('MCP HTTP headers 格式无效。');
    }
    return () => new StreamableHTTPClientTransport(url, { requestInit: { headers } });
  }
  throw invalid('MCP transport.type 必须为 stdio 或 streamable-http。');
}

/**
 * A host-owned pool of official MCP v2 clients, not an MCP server or a model-facing
 * process launcher. Only trusted host configuration belongs in connect().
 *
 * Tool definitions are kept whole. listTools() reads a snapshot; refresh(id)
 * explicitly refetches every page through the SDK (including its validation cache
 * and default 64-page cap). Advertised list-change notifications invalidate and
 * refresh the snapshot; disconnects immediately unload it. maxTools is pool-wide.
 *
 * The SDK negotiates modern/legacy MCP. Calls request manual input_required
 * results and never treat them as completed calls; continuation/input collection
 * is deliberately left to the host. Return objects are exactly what the SDK
 * exposes: complete results may omit resultType, and official era/schema parsing
 * governs which extensions survive. The host does no additional field filtering.
 * SDK 2.4.0 itself currently raises ProtocolError for input_required on a tool
 * with outputSchema, and SdkError(RequestTimeout) for signal abort. Those errors
 * are preserved, without patching the SDK or replaying the call.
 */
export class McpConnections {
  #entries = new Map();
  #closed = false;
  #closePromise;
  #timeoutMs;
  #maxConnections;
  #maxTools;

  constructor({ timeoutMs = 30000, maxConnections = 16, maxTools = 1000 } = {}) {
    this.#timeoutMs = positiveInteger(timeoutMs, 'timeoutMs', 2147483647);
    this.#maxConnections = positiveInteger(maxConnections, 'maxConnections');
    this.#maxTools = positiveInteger(maxTools, 'maxTools');
  }

  async connect(config) {
    const descriptor = identity(config);
    const factory = transportFactory(config.transport);
    return this.#open(descriptor, config.transport.type, factory);
  }

  /** Ownership transfers only after a unique id and pool capacity are reserved. */
  async connectTransport(config) {
    const descriptor = identity(config);
    const transport = config.transport;
    if (
      !transport ||
      ['start', 'send', 'close'].some((method) => typeof transport[method] !== 'function')
    ) {
      throw invalid('MCP 自定义 transport 必须实现官方 Transport 接口。');
    }
    return this.#open(descriptor, 'custom', () => transport);
  }

  listConnections() {
    return [...this.#entries.values()].map((entry) => this.#summary(entry));
  }

  async listTools({ connectionId } = {}) {
    const entries =
      connectionId === undefined
        ? [...this.#entries.values()].filter((entry) => entry.status === 'connected')
        : [this.#connected(connectionId)];
    await Promise.all(
      entries.map(async (entry) => {
        if (entry.dirty || entry.refreshPromise) await this.#refreshEntry(entry);
      }),
    );
    return entries.flatMap((entry) => this.#toolSnapshot(entry));
  }

  async refresh(id) {
    const entry = this.#connected(id);
    this.#invalidate(entry);
    await this.#refreshEntry(entry);
    return this.#toolSnapshot(entry);
  }

  async callTool(request, context = {}) {
    if (!record(request) || typeof request.name !== 'string' || !request.name) {
      throw invalid('MCP 工具调用必须包含原始 name。');
    }
    if (!record(context)) throw invalid('MCP 调用 context 必须为对象。');
    const timeout = positiveInteger(context.timeoutMs ?? this.#timeoutMs, 'timeoutMs', 2147483647);
    const entry = this.#connected(request.connectionId);
    if (entry.dirty || entry.refreshPromise) await this.#refreshEntry(entry);
    const definition = entry.tools.find((tool) => tool.name === request.name);
    // Do not turn isError into an exception, flatten content, or discard extensions.
    // SDK protocol/transport/validation errors intentionally retain their classes.
    return entry.client.callTool(
      {
        name: request.name,
        ...(request.arguments === undefined ? {} : { arguments: request.arguments }),
      },
      {
        timeout,
        signal: context.signal,
        allowInputRequired: true,
        ...(definition === undefined ? {} : { toolDefinition: definition }),
      },
    );
  }

  async disconnect(id) {
    const entry = this.#entries.get(id);
    if (!entry) return;
    if (entry.disconnectPromise) return entry.disconnectPromise;
    entry.removed = true;
    entry.status = 'disconnecting';
    entry.tools = [];
    entry.dirty = false;
    entry.disconnectPromise = (async () => {
      let failure;
      try {
        await this.#dispose(entry);
      } catch (error) {
        failure = error;
      }
      // A transport can finish starting after the first close. Wait for the
      // bounded handshake and close once more, so cancellation never leaks it.
      await entry.openPromise?.catch(() => {});
      try {
        await this.#dispose(entry);
      } catch (error) {
        failure ??= error;
      } finally {
        if (this.#entries.get(id) === entry) this.#entries.delete(id);
      }
      if (failure) throw failure;
    })();
    return entry.disconnectPromise;
  }

  async close() {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#closePromise = (async () => {
      const results = await Promise.allSettled(
        [...this.#entries.keys()].map((id) => this.disconnect(id)),
      );
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    })();
    return this.#closePromise;
  }

  #summary(entry) {
    return {
      id: entry.id,
      ...(entry.label === undefined ? {} : { label: entry.label }),
      transport: entry.kind,
      status: entry.status,
      toolCount: entry.tools.length,
      ...(entry.diagnostic ? { diagnostic: { ...entry.diagnostic } } : {}),
    };
  }

  #toolSnapshot(entry) {
    if (entry.status !== 'connected' || entry.removed) return [];
    return entry.tools.map((definition) => ({
      connectionId: entry.id,
      definition: structuredClone(definition),
    }));
  }

  #connected(id) {
    const entry = this.#entries.get(id);
    if (!entry) throw new AppError(404, 'MCP_CONNECTION_NOT_FOUND', 'MCP 连接不存在。');
    if (entry.status !== 'connected' || entry.removed) {
      throw new AppError(409, 'MCP_CONNECTION_UNAVAILABLE', 'MCP 连接当前未就绪。');
    }
    return entry;
  }

  #invalidate(entry) {
    entry.epoch += 1;
    entry.dirty = true;
    entry.tools = [];
  }

  #newClient(entry) {
    const client = new Client(
      { name: 'm-aigent', version: APP_VERSION },
      {
        capabilities: {},
        versionNegotiation: { mode: 'auto', probe: { timeoutMs: this.#timeoutMs } },
        inputRequired: { autoFulfill: false },
        listChanged: {
          tools: {
            autoRefresh: false,
            debounceMs: 0,
            onChanged: () => {
              if (entry.removed || entry.status === 'disconnected') return;
              this.#invalidate(entry);
              if (entry.status === 'connected') void this.#refreshEntry(entry).catch(() => {});
            },
          },
        },
      },
    );
    client.onclose = () => {
      entry.tools = [];
      entry.dirty = false;
      if (!entry.removed) {
        entry.status = 'disconnected';
        entry.diagnostic = { code: 'MCP_CONNECTION_CLOSED', message: 'MCP 连接已断开。' };
      }
    };
    client.onerror = () => {
      // Never reflect remote messages, URLs, headers, env or command arguments.
      entry.diagnostic = { code: 'MCP_CONNECTION_ERROR', message: 'MCP 连接发生协议或传输错误。' };
    };
    return client;
  }

  #open(descriptor, kind, factory) {
    if (this.#closed) throw new AppError(409, 'MCP_CLIENT_CLOSED', 'MCP 客户端池已关闭。');
    if (this.#entries.has(descriptor.id)) {
      throw new AppError(409, 'MCP_CONNECTION_EXISTS', 'MCP 连接 id 已存在。');
    }
    if (this.#entries.size >= this.#maxConnections) {
      throw new AppError(409, 'MCP_CONNECTION_LIMIT', 'MCP 连接数量已达上限。');
    }
    const entry = {
      ...descriptor,
      kind,
      status: 'connecting',
      tools: [],
      dirty: true,
      epoch: 0,
      removed: false,
    };
    this.#entries.set(entry.id, entry);
    entry.openPromise = (async () => {
      try {
        entry.transport = factory();
        entry.client = this.#newClient(entry);
        await entry.client.connect(entry.transport, { timeout: this.#timeoutMs });
        if (entry.removed || entry.status === 'disconnected') {
          throw new AppError(409, 'MCP_CONNECTION_UNAVAILABLE', 'MCP 连接建立过程已结束。');
        }
        entry.status = 'connected';
        await this.#refreshEntry(entry);
        this.#connected(entry.id);
        return this.#summary(entry);
      } catch (error) {
        entry.removed = true;
        entry.tools = [];
        await this.#dispose(entry).catch(() => {});
        if (this.#entries.get(entry.id) === entry) this.#entries.delete(entry.id);
        throw error;
      }
    })();
    return entry.openPromise;
  }

  async #refreshEntry(entry) {
    if (entry.refreshPromise) return entry.refreshPromise;
    const pending = (async () => {
      do {
        this.#connected(entry.id);
        entry.dirty = false;
        const epoch = entry.epoch;
        try {
          // No cursor means SDK-native pagination AND complete output-validator cache.
          const result = await entry.client.listTools(undefined, {
            timeout: this.#timeoutMs,
            cacheMode: 'refresh',
          });
          this.#connected(entry.id);
          if (epoch !== entry.epoch) {
            entry.dirty = true;
            continue;
          }
          const otherTools = [...this.#entries.values()].reduce(
            (count, other) => count + (other === entry ? 0 : other.tools.length),
            0,
          );
          if (result.tools.length + otherTools > this.#maxTools) {
            throw new AppError(409, 'MCP_TOOL_LIMIT', 'MCP 工具数量已达上限。');
          }
          entry.tools = result.tools;
          entry.diagnostic = undefined;
        } catch (error) {
          entry.tools = [];
          entry.dirty = entry.status === 'connected' && !entry.removed;
          if (entry.dirty) {
            entry.diagnostic = {
              code: 'MCP_TOOLS_REFRESH_FAILED',
              message: 'MCP 工具目录刷新失败。',
            };
          }
          throw error;
        }
      } while (entry.dirty);
    })();
    entry.refreshPromise = pending;
    try {
      await pending;
    } finally {
      if (entry.refreshPromise === pending) entry.refreshPromise = undefined;
    }
  }

  async #dispose(entry) {
    if (entry.disposePromise) return entry.disposePromise;
    const pending = (async () => {
      let failure;
      try {
        await entry.client?.close();
      } catch (error) {
        failure = error;
      }
      try {
        await entry.transport?.close();
      } catch (error) {
        failure ??= error;
      }
      if (failure) throw failure;
    })();
    entry.disposePromise = pending;
    try {
      await pending;
    } finally {
      if (entry.disposePromise === pending) entry.disposePromise = undefined;
    }
  }
}
