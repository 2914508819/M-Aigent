import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { AppError } from '../server/errors.mjs';
import { ROOT_CONVERSATION_ID, ROOT_PROJECT_ID } from '../shared/chat-contract.mjs';
import { BridgeRegistry } from './bridges.mjs';
import { createLocalSystemBridge } from './local-system-bridge.mjs';
import { ToolRuntime } from './tool-runtime.mjs';
import { ToolJournal } from './tool-journal.mjs';
import { SkillRegistry } from './skills.mjs';
import { createSkillImporter } from './skill-import.mjs';
import { McpConnections } from './mcp-client.mjs';
import { workspaceToolDefinitions } from './workspace-tools.mjs';
import { localUpdateToolDefinitions } from './local-update-tools.mjs';
import { computeToolDefinitions } from './compute-tools.mjs';
import { PersonaMemoryStore, memoryToolDefinitions } from './persona-memory.mjs';
import { ToolSettingsStore, publicToolSettings } from './tool-settings.mjs';
import {
  OWN_BRIDGE_ID,
  OwnBridgeClient,
  createOwnBridge,
  ownBridgeToolDefinitions,
} from './own-bridge.mjs';
import { subagentToolDefinitions } from './subagent-tools.mjs';
import {
  ConnectorStore,
  githubToolDefinitions,
  resolveTestGateRoot,
  ownSourceRoot,
  TEST_GATE_TIMEOUT_MS,
} from './connectors.mjs';
import {
  SYSTEM_BRIDGE_PROTOCOL_VERSION,
  CAPABILITY_SCHEMA_VERSION,
  fields,
  identifier,
} from './validation.mjs';

const bundledSkills = fileURLToPath(new URL('../../skills/', import.meta.url));

async function loadConfig(filename) {
  if (!filename) return {};
  let handle;
  try {
    const stat = await lstat(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024)
      throw new Error('invalid config file');
    handle = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > 64 * 1024)
      throw new Error('config changed');
    const bytes = await handle.readFile();
    if (bytes.length > 64 * 1024) throw new Error('oversized config');
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    fields(value, ['schemaVersion', 'skills', 'mcpServers'], '能力配置');
    if (value.schemaVersion !== CAPABILITY_SCHEMA_VERSION)
      throw new Error('unsupported config version');
    if (value.skills !== undefined && (!Array.isArray(value.skills) || value.skills.length > 32))
      throw new Error('invalid skill roots');
    if (
      value.mcpServers !== undefined &&
      (!Array.isArray(value.mcpServers) || value.mcpServers.length > 16)
    )
      throw new Error('invalid MCP connections');
    return {
      ...value,
      skills: value.skills?.map((source) => ({
        ...source,
        directory: path.resolve(path.dirname(path.resolve(filename)), source.directory),
      })),
    };
  } catch (error) {
    throw new AppError(
      500,
      'CAPABILITY_CONFIG_INVALID',
      '能力配置文件未通过校验，请检查本机配置。',
      {},
      { cause: error },
    );
  } finally {
    await handle?.close();
  }
}

/** Node owns orchestration; registered bridges own platform-specific implementation. */
export async function createCapabilityService(options) {
  const { adapter, chatStore, dataDirectory } = options;
  const config = await loadConfig(options.configPath ?? process.env.MAIGENT_CAPABILITIES_CONFIG);
  const bridges = new BridgeRegistry();
  // Imported skills (3.3.3 npm/git 拉取) live in the data
  // directory and are scanned fresh on every list, so an import
  // is loadable immediately. Explicit skillRoots (tests) stay
  // exact; otherwise imported joins bundled/configured roots.
  const skillImporter =
    options.skillImporter ??
    (dataDirectory
      ? createSkillImporter({ dataDirectory, fetchImpl: options.skillImportFetch })
      : null);
  const skills = new SkillRegistry({
    roots: options.skillRoots ?? [
      ...(config.skills ?? [{ id: 'bundled', directory: bundledSkills }]),
      ...(skillImporter ? [{ id: 'imported', directory: skillImporter.importedDirectory }] : []),
    ],
  });
  const mcp = new McpConnections();
  const journal = options.journal ?? new ToolJournal({ dataDirectory });
  let runtime;
  let ownBridgeClient;
  let personaMemory;
  const failures = [];
  // Tool context is ALWAYS derived from the calling conversation's own
  // projectId (a subagent child conversation carries the parent's
  // project). A missing conversationId is a programming error: never
  // silently fall back to the root conversation / workspace root,
  // which made read-only subagents list the host root instead of
  // their project directory (BUG-1, 0.2.1.1 report).
  const resolveContext = async (conversationId) => {
    if (typeof conversationId !== 'string' || !conversationId)
      throw new AppError(
        500,
        'PROJECT_CONTEXT_MISSING',
        '工具调用缺少会话上下文，无法确定项目目录，已拒绝执行。',
      );
    identifier(conversationId, 'conversationId');
    const { conversation } = await chatStore.getConversation(conversationId);
    if (!conversation?.projectId)
      throw new AppError(
        500,
        'PROJECT_CONTEXT_MISSING',
        '当前会话没有所属项目，无法确定项目目录，已拒绝执行。',
      );
    return {
      sessionId: conversation.id,
      conversationId: conversation.id,
      projectId: conversation.projectId,
    };
  };
  const toolSettings = options.toolSettings ?? new ToolSettingsStore(dataDirectory);
  // Connector framework (3.5.8): external services behind a
  // per-connector switch + local-only credentials. GitHub first.
  const connectors = options.connectors ?? new ConnectorStore(dataDirectory);
  // Host-side project directory resolution for workspace tools. The model
  // only ever supplies paths relative to this directory.
  const resolveProjectDirectory = async (projectId) => {
    if (typeof projectId !== 'string' || !projectId)
      throw new AppError(
        500,
        'PROJECT_CONTEXT_MISSING',
        '缺少 projectId，无法确定项目目录，已拒绝执行（不会回落到工作根）。',
      );
    if (projectId === ROOT_PROJECT_ID) return adapter.rootDirectory;
    const result = await adapter.getProject(projectId);
    if (!result || result.missing || result.project?.directoryStatus === 'missing') return null;
    return result.project.directory;
  };
  try {
    await journal.initialize();
    const primary = options.systemBridge ?? createLocalSystemBridge({ adapter });
    bridges.register(primary);
    // Own bridge (自有桥): registered beside local-system so the
    // bridge catalog/status show it as a first-class adapter. Host
    // capabilities stay honestly unavailable until a host app
    // implements the loopback protocol (see own-bridge.mjs).
    ownBridgeClient =
      options.ownBridgeClient ??
      new OwnBridgeClient({
        resolveConfig: async () => (await toolSettings.get()).ownBridge,
        fetchImpl: options.ownBridgeFetch,
      });
    bridges.register(createOwnBridge({ client: ownBridgeClient }));
    for (const bridge of options.additionalBridges ?? []) bridges.register(bridge);
    runtime = new ToolRuntime({ bridges, skills, mcp, journal, resolveContext });
    for (const bridge of bridges.list()) {
      // Own-bridge capabilities get curated host_* tool definitions
      // below; the generic namespaced registration would duplicate them.
      if (bridge.id === OWN_BRIDGE_ID) continue;
      for (const capability of bridge.capabilities) {
        // Only the primary bridge receives short built-in IDs; other systems stay explicitly namespaced.
        const id =
          bridge.id === primary.descriptor.id ? capability.name : `${bridge.id}:${capability.name}`;
        runtime.registerBuiltin({
          id,
          name: id.replace(/[.:-]/g, '_'),
          description: capability.description,
          sideEffects: capability.sideEffects ?? 'unknown',
          requiresApproval: capability.requiresApproval === true,
          ...(capability.timeoutMs !== undefined ? { timeoutMs: capability.timeoutMs } : {}),
          risk:
            capability.name === 'project.create'
              ? 'write'
              : capability.sideEffects === 'none' || capability.name === 'project.inspect'
                ? 'read'
                : 'write',
          inputSchema:
            capability.name === 'project.create'
              ? {
                  type: 'object',
                  properties: {
                    name: { type: 'string', minLength: 1, maxLength: 48 },
                    operationId: { type: 'string', minLength: 1, maxLength: 128 },
                  },
                  required: ['name', 'operationId'],
                  additionalProperties: false,
                }
              : capability.inputSchema,
          outputSchema: { type: 'object' },
          bridge: { id: bridge.id, capability: capability.name },
          execute: (args, context) =>
            bridges.execute(
              bridge.id,
              {
                protocolVersion: SYSTEM_BRIDGE_PROTOCOL_VERSION,
                operationId: context.callId,
                capability: capability.name,
                arguments: args,
              },
              context,
            ),
        });
      }
    }
    const skillProperties = {
      name: { type: 'string', minLength: 1, maxLength: 64 },
      sourceId: { type: 'string', minLength: 1, maxLength: 128 },
    };
    runtime.registerBuiltin({
      id: 'skill.load',
      name: 'skill',
      sideEffects: 'none',
      risk: 'read',
      description: '按名称加载当前会话可见技能的完整指令，不执行技能附带脚本。',
      inputSchema: {
        type: 'object',
        properties: skillProperties,
        required: ['name'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      execute: (args, context) => skills.load(args, context),
    });
    runtime.registerBuiltin({
      id: 'skill.resource.read',
      name: 'skill_resource_read',
      sideEffects: 'none',
      risk: 'read',
      description: '按需读取所选技能目录内的 UTF-8 参考资料，不执行资源文件。',
      inputSchema: {
        type: 'object',
        properties: { ...skillProperties, path: { type: 'string', minLength: 1, maxLength: 512 } },
        required: ['name', 'path'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      execute: (args, context) => skills.readResource(args, context),
    });
    if (skillImporter)
      runtime.registerBuiltin({
        id: 'skill.import',
        name: 'skill_import',
        sideEffects: 'write',
        risk: 'write',
        description:
          '从 git（GitHub 地址）或 npm 拉取导入技能包，装进导入技能库后立即可用。不执行包内脚本。',
        inputSchema: {
          type: 'object',
          properties: {
            source: { type: 'string', minLength: 1, maxLength: 500 },
            kind: { type: 'string', enum: ['git', 'npm'] },
          },
          required: ['source'],
          additionalProperties: false,
        },
        outputSchema: { type: 'object' },
        execute: (args) => skillImporter.importSkill(args),
      });
    for (const definition of workspaceToolDefinitions(resolveProjectDirectory, {
      // Android only: shell_exec `node ...` -> host independent
      // Node process (3.4.5). Desktop keeps the real shell/node.
      nodeExec:
        process.env.MAIGENT_EMBEDDED_ANDROID === '1'
          ? async (argv, cwd, timeoutMs, context) => {
              const envelope = await ownBridgeClient.invoke(
                'host.node.exec',
                { argv, cwd, timeoutMs },
                { signal: context.signal, operationId: context.callId },
              );
              if (!envelope?.ok)
                throw new AppError(
                  502,
                  envelope?.code ?? 'NODE_EXEC_FAILED',
                  envelope?.output ?? '独立 Node 进程执行失败。',
                  { knownFailure: true },
                );
              return envelope.value;
            }
          : null,
    }))
      runtime.registerBuiltin(definition);
    for (const definition of localUpdateToolDefinitions({
      client: ownBridgeClient,
      dataDirectory,
      resolveProjectDirectory,
    }))
      runtime.registerBuiltin(definition);
    // Compute tools (http/json/script/sqlite): registered capabilities
    // instead of bundled native binaries — Android SELinux W^X forbids
    // executing from the app data directory. Contract:
    // docs/tool-plugin-contract.md.
    for (const definition of computeToolDefinitions(resolveProjectDirectory))
      runtime.registerBuiltin(definition);
    // Persona/memory files (SYSTEM/SOUL/MEMORY.md). The memory tools are
    // confined to MEMORY.md; persona files are user-edited only.
    personaMemory =
      options.personaMemory ?? new PersonaMemoryStore({ dataDirectory, resolveProjectDirectory });
    for (const definition of memoryToolDefinitions(personaMemory))
      runtime.registerBuiltin(definition);
    // Rolling-summary originals (3.3.8): summaries replace older
    // rounds in the sent copy only; this tool reads the stored
    // originals back by round range when a detail matters.
    runtime.registerBuiltin({
      id: 'history.read_rounds',
      name: 'history_read_rounds',
      description:
        '按轮次读取本对话的原始记录（滚动摘要覆盖的旧轮次原文）。摘要与原文冲突时以原文为准；需要旧细节时先用这个查。',
      sideEffects: 'none',
      risk: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          fromRound: { type: 'integer', minimum: 1 },
          toRound: { type: 'integer', minimum: 1 },
        },
        required: ['fromRound', 'toRound'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const { conversation } = await chatStore.getConversation(context.conversationId);
        const kept = conversation.messages.filter(
          (message) =>
            message.kind !== 'receipt' &&
            message.status !== 'failed' &&
            typeof message.text === 'string' &&
            message.text.trim(),
        );
        let round = 0;
        const lines = [];
        for (const message of kept) {
          if (message.role === 'user' || round === 0) round += 1;
          if (round < args.fromRound) continue;
          if (round > args.toRound) break;
          lines.push(
            `【第${round}轮 ${message.role === 'user' ? '用户' : '助手'}】${message.text.slice(0, 4000)}`,
          );
        }
        return {
          fromRound: args.fromRound,
          toRound: args.toRound,
          totalRounds: round,
          text: lines.join('\n\n').slice(0, 60_000) || '（该轮次范围无记录）',
        };
      },
    });
    // Subagents (Muse-style delegation): handler is injected by the
    // server, which owns conversations and the model loop. Children
    // never see these tools (depth cap 1, enforced in the agent loop
    // and again in the handler).
    if (options.subagentHandler)
      for (const definition of subagentToolDefinitions(options.subagentHandler))
        runtime.registerBuiltin(definition);
    for (const definition of ownBridgeToolDefinitions(ownBridgeClient))
      runtime.registerBuiltin(definition);
    for (const definition of githubToolDefinitions({
      store: connectors,
      resolveProjectDirectory,
      fetchImpl: options.connectorFetch,
      // Connector test gate (3.6.3): on Android the main process
      // is embedded Node — spawn(process.execPath) cannot start a
      // second Node there. Route the gate through the host's
      // independent :nodeexec process instead (same formal entry,
      // same no-bypass semantics: busy/timeout/non-zero all block
      // the push with the real output tail).
      ...(options.connectorRunTests
        ? { runTests: options.connectorRunTests }
        : process.env.MAIGENT_EMBEDDED_ANDROID === '1'
          ? {
              runTests: async (
                cwd,
                {
                  timeoutMs = TEST_GATE_TIMEOUT_MS,
                  allowOwnRootFallback = false,
                  onProgress = null,
                  signal = null,
                  logFile = null,
                } = {},
              ) => {
                // Resolve the source tree from the project
                // directory (3.7.3): nested M-Aigent/, an ancestor
                // source root, or — for a self-repair push to the
                // MAI repo — the running slot's own source root.
                // The slot's formal entry runs against that tree
                // via --root. No tree at all: honest block.
                const startedAt = Date.now();
                const stamp = (result) => ({
                  ...result,
                  logFile,
                  durationMs: Date.now() - startedAt,
                  startedAt: new Date(startedAt).toISOString(),
                });
                const slotRoot = ownSourceRoot();
                const testRoot = resolveTestGateRoot(cwd, { allowOwnRootFallback });
                if (!testRoot) {
                  return stamp({
                    ok: false,
                    exitCode: null,
                    timedOut: false,
                    output:
                      '项目目录及其 M-Aigent 子目录/上级目录都没有 tests/，测试门槛无法执行。已取消推送（不会静默跳过）。',
                  });
                }
                // host.node.exec is one blocking invoke with no
                // stdout stream, so progress is elapsed-time
                // reporting (3.7.6) — the gate is visibly alive
                // with its budget, not a silent multi-minute hang.
                const progressTimer = setInterval(() => {
                  try {
                    onProgress?.(
                      `已运行 ${Math.round((Date.now() - startedAt) / 1000)}s / 预算 ${Math.round(timeoutMs / 1000)}s（独立 Node 进程，输出在结束时回传）`,
                    );
                  } catch { /* visibility only */ }
                }, 30_000);
                progressTimer.unref?.();
                let envelope;
                try {
                  envelope = await ownBridgeClient.invoke(
                    'host.node.exec',
                    {
                      argv: [
                        path.join(slotRoot, 'scripts', 'run-tests.mjs'),
                        '--root',
                        testRoot,
                        ...(logFile ? ['--log-file', logFile] : []),
                      ],
                      cwd: testRoot,
                      timeoutMs,
                    },
                    { signal },
                  );
                } catch (error) {
                  return stamp({
                    ok: false,
                    exitCode: null,
                    timedOut: false,
                    aborted: signal?.aborted === true,
                    testRoot,
                    output: `测试无法启动（独立 Node 进程）：${error?.message ?? error}。已取消推送。`,
                  });
                } finally {
                  clearInterval(progressTimer);
                }
                if (!envelope?.ok)
                  return stamp({
                    ok: false,
                    exitCode: null,
                    timedOut: false,
                    testRoot,
                    output:
                      `测试无法启动（${envelope?.code ?? 'NODE_EXEC_FAILED'}）：` +
                      `${envelope?.output ?? '独立 Node 进程执行失败。'}已取消推送。`,
                  });
                const value = envelope.value ?? {};
                const output = [value.stdout, value.stderr].filter(Boolean).join('\n').slice(-8000);
                if (value.timedOut)
                  return stamp({
                    ok: false,
                    exitCode: value.exitCode ?? null,
                    timedOut: true,
                    testRoot,
                    output: `${output}\n测试超时（${Math.round(timeoutMs / 1000)} 秒）已被终止，已取消推送。`.slice(-8000),
                  });
                return stamp({
                  ok: value.exitCode === 0,
                  exitCode: value.exitCode ?? null,
                  timedOut: false,
                  output,
                  testRoot,
                });
              },
            }
          : {}),
      // Connector activity is island-visible via host notify;
      // desktop/no-host runs skip silently.
      notifyActivity: async (text) => {
        await ownBridgeClient.invoke('host.notify', { title: '连接器活动', text });
      },
      // Gate result persistence (3.7.6): root/exitCode/timedOut/
      // duration + redacted output tail land in tool-logs.json
      // even when the conversation already timed out — the
      // 2026-12-31 probe failure left no output anywhere.
      gateLogDirectory: dataDirectory
        ? path.join(dataDirectory, 'test-gate-logs')
        : null,
      recordGateLog: async (gate) => {
        await toolSettings.record({
          conversationId: gate.conversationId,
          callId: gate.callId,
          tool: 'github_push',
          kind: 'builtin',
          status: gate.ok ? 'succeeded' : 'failed',
          durationMs: gate.durationMs,
          argumentsSummary: `testGate root=${gate.testRoot ?? '未知'}`,
          summary:
            `测试门槛${gate.ok ? '通过' : '未通过'} exitCode=${gate.exitCode ?? '无'} ` +
            `timedOut=${gate.timedOut} aborted=${gate.aborted} startedAt=${gate.startedAt}`,
          detail: gate.logFile
            ? `完整测试日志：${gate.logFile}\n${gate.output ?? ''}`
            : gate.output,
        });
      },
    }))
      runtime.registerBuiltin(definition);
    for (const server of options.mcpServers ?? config.mcpServers ?? []) {
      try {
        await mcp.connect(server);
      } catch {
        failures.push({
          connectionId: typeof server?.id === 'string' ? server.id : null,
          code: 'MCP_CONNECTION_FAILED',
          message: '该 MCP 连接未就绪，请检查可信服务配置。',
        });
      }
    }
  } catch (error) {
    await Promise.allSettled([runtime?.close(), mcp.close(), skills.close(), bridges.close()]);
    await journal.close();
    throw error;
  }
  let closing;
  // Enriched tool view shared by the catalog API, tool settings and the
  // agent loop: kind (builtin/mcp/skill), stable settings key, risk level
  // (read/write/execute), enabled state and the model-facing input schema.
  async function toolCatalog() {
    const settings = await toolSettings.get();
    const ownBridgeConfigured = Boolean(
      settings.ownBridge?.configured ||
      process.env.MAIGENT_BRIDGE_URL ||
      process.env.MAIGENT_BRIDGE_TOKEN ||
      process.env.MAIGENT_BRIDGE_TOKEN_FILE ||
      process.env.MAIGENT_EMBEDDED_ANDROID === '1',
    );
    const connectorGates = {};
    for (const entry of await connectors.publicList())
      connectorGates[entry.id] = { enabled: entry.enabled, configured: entry.configured };
    return (await runtime.listTools()).map((tool) => {
      const definition = tool.definition ?? {};
      const isMcp = tool.reference.kind === 'mcp';
      const isSkill =
        tool.reference.kind === 'builtin' &&
        ['skill.load', 'skill.resource.read'].includes(tool.reference.toolId);
      const isBridge = definition.group === 'bridge';
      const key = isMcp
        ? `mcp:${tool.reference.connectionId}/${tool.reference.remoteName}`
        : definition.name;
      const risk = isMcp
        ? definition.annotations?.readOnlyHint === true
          ? 'read'
          : definition.annotations?.destructiveHint === true
            ? 'execute'
            : 'write'
        : (definition.risk ?? (definition.sideEffects === 'none' ? 'read' : 'write'));
      return {
        ...tool,
        kind: isMcp ? 'mcp' : isBridge ? 'bridge' : isSkill ? 'skill' : 'builtin',
        key,
        name: definition.name,
        description: typeof definition.description === 'string' ? definition.description : '',
        inputSchema: definition.inputSchema ?? { type: 'object', properties: {} },
        sideEffects: definition.sideEffects ?? (isMcp ? 'unknown' : 'none'),
        risk,
        requiresApproval: definition.requiresApproval === true,
        ...(definition.capability ? { capability: definition.capability } : {}),
        ...(definition.timeoutMs !== undefined ? { timeoutMs: definition.timeoutMs } : {}),
        ...(definition.approvalPrompt ? { approvalPrompt: definition.approvalPrompt } : {}),
        // Own-bridge tools are unavailable until the host is configured;
        // the stored enable preference is preserved separately for the UI.
        ...(definition.connector ? { connector: definition.connector } : {}),
        available: isBridge
          ? ownBridgeConfigured
          : definition.connector
            ? Boolean(
                connectorGates[definition.connector]?.enabled &&
                connectorGates[definition.connector]?.configured,
              )
            : true,
        ...(isBridge && !ownBridgeConfigured
          ? {
              unavailableReason:
                '自有桥宿主尚未接入：真机能力待宿主 App，配置宿主地址与 token 后检测。',
            }
          : definition.connector &&
              !(
                connectorGates[definition.connector]?.enabled &&
                connectorGates[definition.connector]?.configured
              )
            ? {
                unavailableReason: connectorGates[definition.connector]?.configured
                  ? '连接器开关是关的，AI 不能自己打开；请用户在设置页「连接器」里打开。'
                  : '连接器未连接：请用户在设置页「连接器」里填写凭据并打开开关。',
              }
            : {}),
        enabledPreference: settings.tools[key]?.enabled ?? definition.defaultEnabled ?? true,
        enabled:
          (settings.tools[key]?.enabled ?? definition.defaultEnabled ?? true) &&
          (!isBridge || ownBridgeConfigured) &&
          (!definition.connector ||
            Boolean(
              connectorGates[definition.connector]?.enabled &&
              connectorGates[definition.connector]?.configured,
            )),
      };
    });
  }
  async function mergedToolSettings() {
    const settings = await toolSettings.get();
    const tools = {};
    for (const tool of await toolCatalog()) tools[tool.key] = { enabled: tool.enabled };
    // Keep overrides for tools that are not currently registered (e.g. an
    // MCP server that is offline) so re-enabling later is not lost.
    for (const [key, value] of Object.entries(settings.tools)) tools[key] ??= value;
    return { ...publicToolSettings(settings), tools, connectors: await connectors.publicList() };
  }
  return {
    runtime,
    bridges,
    skills,
    skillImporter,
    mcp,
    journal,
    toolSettings,
    connectors,
    personaMemory,
    resolveContext,
    resolveProjectDirectory,
    agentConfig: {
      // Explicit constructor override (tests/internal); null means the
      // persisted toolRoundLimit setting decides (default 50).
      maxSteps:
        Number.isSafeInteger(options.maxToolSteps) && options.maxToolSteps > 0
          ? options.maxToolSteps
          : null,
      // 10min default (3.7.6): a 120s approval window expired
      // while the user was away and ate into long-tool budgets;
      // approval wait is before dispatch, not execution time.
      approvalTimeoutMs:
        Number.isSafeInteger(options.approvalTimeoutMs) && options.approvalTimeoutMs > 0
          ? Math.min(options.approvalTimeoutMs, 600_000)
          : 600_000,
    },
    toolCatalog,
    async getToolSettings() {
      return mergedToolSettings();
    },
    async updateToolSettings(patch) {
      const { connectors: connectorPatches, ...rest } = patch ?? {};
      if (connectorPatches !== undefined) {
        if (
          !connectorPatches ||
          typeof connectorPatches !== 'object' ||
          Array.isArray(connectorPatches)
        )
          throw new AppError(400, 'INVALID_CONNECTOR_PATCH', 'connectors 应为对象。');
        for (const [id, connectorPatch] of Object.entries(connectorPatches))
          await connectors.update(id, connectorPatch);
      }
      if (Object.keys(rest).length) await toolSettings.update(rest);
      return mergedToolSettings();
    },
    ownBridgeStatus(force = false) {
      return ownBridgeClient.status({ force });
    },
    // Chat link / webpage card: opens the 内建浏览器 by default
    // (foreground BrowserActivity via host.browser.push
    // foreground=true); external stays available for the browser
    // menu path. User-initiated, so no approval card; the host
    // still validates the URL.
    async openBrowserLink(url, mode, keepCurrent = false) {
      if (mode === 'external') return ownBridgeClient.invoke('host.browser.external', { url });
      // keepCurrent: webpage-card tap (2.9.0) — foreground the
      // browser as it stands; host must not reload the card url
      // over whatever page the agent/user has since reached.
      return ownBridgeClient.invoke('host.browser.push', {
        url,
        foreground: true,
        ...(keepCurrent ? { keepCurrent: true } : {}),
      });
    },
    // Task-end system notification (3.0.4): subagent terminal state
    // -> host.task.notify over the own bridge. Gated by the
    // taskEndNotification setting (default on). Every failure —
    // setting off, desktop run, old APK without the capability,
    // bridge unreachable — is a silent skip envelope, never a
    // throw into the subagent completion/handoff path.
    async notifyTaskEnd(payload) {
      try {
        const settings = await toolSettings.get();
        if (settings.taskEndNotification === false)
          return { ok: false, skipped: true, reason: 'disabled' };
        return await ownBridgeClient.invoke('host.task.notify', payload ?? {});
      } catch {
        return { ok: false, skipped: true, reason: 'bridge_unavailable' };
      }
    },
    // Reply-done system notification (3.1.0): Node posts it itself
    // when a conversation reply completes, via host.notify (the
    // heads-up channel with the inline reply button; the host
    // skips it while the app is foreground). Gated by the
    // replyDoneNotification setting (default on); every failure is
    // a silent skip, never a throw into the reply path.
    async notifyReplyDone(payload, { coveredByTaskNotification = false } = {}) {
      try {
        const settings = await toolSettings.get();
        if (settings.replyDoneNotification === false)
          return { ok: false, skipped: true, reason: 'disabled' };
        // Subagent handoff summary: the task-end notification for
        // the same event already pinged — don't double-notify.
        // If that toggle is off, this one still covers it.
        if (coveredByTaskNotification && settings.taskEndNotification !== false)
          return { ok: false, skipped: true, reason: 'task_notification' };
        return await ownBridgeClient.invoke('host.notify', payload ?? {});
      } catch {
        return { ok: false, skipped: true, reason: 'bridge_unavailable' };
      }
    },
    // One live-preview frame for the webpage card window (2.7.19).
    async browserPreview() {
      return ownBridgeClient.invoke('host.browser.preview', {});
    },
    recordToolLog(entry) {
      return toolSettings.record(entry);
    },
    listToolLogs(limit) {
      return toolSettings.list(limit);
    },
    async catalog(conversationId = ROOT_CONVERSATION_ID) {
      // Explicit default for the tools-page catalog only; tool
      // execution always passes the real conversation id.
      const context = await resolveContext(conversationId);
      const settings = await toolSettings.get();
      return {
        schemaVersion: CAPABILITY_SCHEMA_VERSION,
        conversationId,
        projectId: context.projectId,
        bridges: bridges.list(),
        tools: await toolCatalog(),
        skills: await skills.list(context),
        mcpConnections: mcp.listConnections(),
        diagnostics: failures,
        ownBridge: publicToolSettings(settings).ownBridge,
        connectors: await connectors.publicList(),
        approvalMode: settings.approvalMode,
        permissionMode: settings.permissionMode,
        toolsEnabledDefault: settings.toolsEnabledDefault,
        inferenceChannel: settings.inferenceChannel ?? 'direct',
        toolRoundLimit: settings.toolRoundLimit === undefined ? 50 : settings.toolRoundLimit,
        subagentLimit: settings.subagentLimit === undefined ? 3 : settings.subagentLimit,
        taskEndNotification: settings.taskEndNotification !== false,
        replyDoneNotification: settings.replyDoneNotification !== false,
        summaryEveryRounds: settings.summaryEveryRounds ?? 10,
        summaryKeepRecentRounds: settings.summaryKeepRecentRounds ?? 6,
        agentLoopConnected: true,
      };
    },
    async systemCommand(capability, args) {
      const result = await bridges.execute(options.systemBridge?.descriptor.id ?? 'local-system', {
        protocolVersion: SYSTEM_BRIDGE_PROTOCOL_VERSION,
        operationId: randomUUID(),
        capability,
        arguments: args,
      });
      if (result.state !== 'succeeded')
        throw new AppError(
          result.error.status ?? 502,
          result.error.code,
          result.error.message,
          result.error.details ?? {},
        );
      return result.value;
    },
    close() {
      closing ??= (async () => {
        await runtime.close();
        const results = await Promise.allSettled([mcp.close(), skills.close(), bridges.close()]);
        await journal.close();
        const failure = results.find((result) => result.status === 'rejected');
        if (failure) throw failure.reason;
      })();
      return closing;
    },
  };
}
