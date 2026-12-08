import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { AppError } from '../server/errors.mjs';
import { ROOT_CONVERSATION_ID } from '../shared/chat-contract.mjs';
import { BridgeRegistry } from './bridges.mjs';
import { createLocalSystemBridge } from './local-system-bridge.mjs';
import { ToolRuntime } from './tool-runtime.mjs';
import { ToolJournal } from './tool-journal.mjs';
import { SkillRegistry } from './skills.mjs';
import { McpConnections } from './mcp-client.mjs';
import {
  BRIDGE_PROTOCOL_VERSION,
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
  const skills = new SkillRegistry({
    roots: options.skillRoots ?? config.skills ?? [{ id: 'bundled', directory: bundledSkills }],
  });
  const mcp = new McpConnections();
  const journal = options.journal ?? new ToolJournal({ dataDirectory });
  let runtime;
  const failures = [];
  const resolveContext = async (conversationId = ROOT_CONVERSATION_ID) => {
    identifier(conversationId, 'conversationId');
    const { conversation } = await chatStore.getConversation(conversationId);
    return { sessionId: conversation.id, projectId: conversation.projectId };
  };
  try {
    await journal.initialize();
    const primary = options.systemBridge ?? createLocalSystemBridge({ adapter });
    bridges.register(primary);
    for (const bridge of options.additionalBridges ?? []) bridges.register(bridge);
    runtime = new ToolRuntime({ bridges, skills, mcp, journal, resolveContext });
    for (const bridge of bridges.list()) {
      for (const capability of bridge.capabilities) {
        // Only the primary bridge receives short built-in IDs; other systems stay explicitly namespaced.
        const id =
          bridge.id === primary.descriptor.id ? capability.name : `${bridge.id}:${capability.name}`;
        runtime.registerBuiltin({
          id,
          name: id.replace(/[.:-]/g, '_'),
          description: capability.description,
          sideEffects: capability.sideEffects ?? 'unknown',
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
                protocolVersion: BRIDGE_PROTOCOL_VERSION,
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
  return {
    runtime,
    bridges,
    skills,
    mcp,
    journal,
    resolveContext,
    async catalog(conversationId = ROOT_CONVERSATION_ID) {
      const context = await resolveContext(conversationId);
      return {
        schemaVersion: CAPABILITY_SCHEMA_VERSION,
        conversationId,
        projectId: context.projectId,
        bridges: bridges.list(),
        tools: await runtime.listTools(),
        skills: await skills.list(context),
        mcpConnections: mcp.listConnections(),
        diagnostics: failures,
        agentLoopConnected: false,
      };
    },
    async systemCommand(capability, args) {
      const result = await bridges.execute(options.systemBridge?.descriptor.id ?? 'local-system', {
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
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
