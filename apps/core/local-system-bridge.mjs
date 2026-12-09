import os from 'node:os';
import { AppError } from '../server/errors.mjs';
import { SYSTEM_BRIDGE_PROTOCOL_VERSION } from './validation.mjs';

const emptyInput = { type: 'object', additionalProperties: false };

/** The first bridge driver. Node core sends commands; only this adapter accesses local system APIs. */
export function createLocalSystemBridge({ adapter, id = 'local-system' }) {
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
        description: '读取当前工作根目录及已登记项目，不递归扫描未登记目录。',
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
        case 'workspace.inspect':
          value = await adapter.getWorkspace();
          break;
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
