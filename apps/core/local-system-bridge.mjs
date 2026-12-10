import os from 'node:os';
import { AppError } from '../server/errors.mjs';
import { SYSTEM_BRIDGE_PROTOCOL_VERSION } from './validation.mjs';

const emptyInput = { type: 'object', additionalProperties: false };

/** The first bridge driver. Node core sends commands; only this adapter accesses local system APIs. */
export function createLocalSystemBridge({
  adapter,
  id = 'local-system',
  rootProjectId = 'root-workspace',
}) {
  const descriptor = {
    id,
    protocolVersion: SYSTEM_BRIDGE_PROTOCOL_VERSION,
    label: '本机 Node 系统桥',
    transport: 'in-process',
    system: { platform: os.platform(), architecture: os.arch(), implementation: 'node-adapter' },
    capabilities: [
      {
        name: 'system.describe',
        description: '读取当前桥接执行环境的真实平台与运行时信息；不代表原生手机设备状态。',
        inputSchema: emptyInput,
        outputSchema: { type: 'object' },
        sideEffects: 'none',
      },
      {
        name: 'workspace.inspect',
        description:
          '读取宿主工作根（hostRoot）与当前会话项目（currentProject.directory，文件工具的根）及已登记项目。hostRoot 不是项目根，不要拿它当当前目录；相对路径工具一律以 currentProject.directory 为根。',
        inputSchema: emptyInput,
        outputSchema: { type: 'object' },
        sideEffects: 'none',
      },
      {
        name: 'project.create',
        description: '按名称和稳定操作 ID 创建并登记项目；输入的完整业务规则由目录适配器校验。',
        // Preserve the existing directory REST validation and error vocabulary.
        inputSchema: {},
        outputSchema: { type: 'object' },
        sideEffects: 'idempotent',
      },
      {
        name: 'project.inspect',
        description: '按原始项目创建操作 ID 核对结果，可恢复登记状态，但不重放目录创建。',
        inputSchema: {
          type: 'object',
          properties: { operationId: { type: 'string' } },
          required: ['operationId'],
          additionalProperties: false,
        },
        outputSchema: { type: 'object' },
        sideEffects: 'idempotent',
      },
    ],
  };
  return {
    descriptor,
    async execute(command, context) {
      context.signal?.throwIfAborted();
      let value;
      switch (command.capability) {
        case 'system.describe':
          value = {
            platform: os.platform(),
            architecture: os.arch(),
            release: os.release(),
            runtime: { name: 'node', version: process.versions.node },
            bridgeId: id,
            transport: 'in-process',
          };
          break;
        case 'workspace.inspect': {
          // BUG-2: distinguish hostRoot (where projects live) from
          // currentProject.directory (this conversation's project
          // root, where file tools operate). Models conflated the
          // two and reported the host root as the project root.
          const workspace = await adapter.getWorkspace();
          const projectId = context?.projectId ?? null;
          let currentProject = null;
          if (projectId === rootProjectId) {
            currentProject = {
              id: rootProjectId,
              name: '默认项目',
              directory: workspace.rootDirectory,
            };
          } else if (projectId) {
            const found = workspace.projects.find((entry) => entry.id === projectId);
            if (found)
              currentProject = { id: found.id, name: found.name, directory: found.directory };
            else if (typeof adapter.getProject === 'function') {
              const result = await adapter.getProject(projectId).catch(() => null);
              if (result?.project && !result.missing)
                currentProject = {
                  id: result.project.id,
                  name: result.project.name,
                  directory: result.project.directory,
                };
            }
          }
          // No conversation context (the /api/workspace snapshot):
          // keep the plain workspace shape the UI consumes.
          if (!projectId) {
            value = workspace;
            break;
          }
          value = {
            hostRoot: workspace.rootDirectory,
            // Back-compat alias; hostRoot is the canonical name.
            rootDirectory: workspace.rootDirectory,
            currentProject,
            projects: workspace.projects,
            note: currentProject
              ? `当前会话项目根是 currentProject.directory（${currentProject.directory}）；hostRoot 只是宿主工作根，不是项目根。`
              : 'hostRoot 是宿主工作根，不是当前项目根；当前会话项目未知。',
          };
          break;
        }
        case 'project.create':
          value = await adapter.createProject(command.arguments);
          break;
        case 'project.inspect':
          value = await adapter.getOperation(command.arguments.operationId);
          break;
        default:
          throw new AppError(404, 'CAPABILITY_NOT_FOUND', '本机系统桥未实现此指令。');
      }
      return { state: 'succeeded', value };
    },
  };
}
