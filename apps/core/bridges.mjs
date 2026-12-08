import { AppError } from '../server/errors.mjs';
import {
  BRIDGE_PROTOCOL_VERSION,
  compileSchema,
  fields,
  freeze,
  identifier,
  isRecord,
  snapshot,
} from './validation.mjs';

const STATES = new Set(['succeeded', 'failed', 'cancelled', 'outcome_unknown']);

/** Transport-neutral system boundary. A driver may be Node, Rust, HTTP, stdio or a device bridge. */
export class BridgeRegistry {
  constructor() {
    this.entries = new Map();
    this.closed = false;
  }

  register(bridge) {
    if (this.closed) throw new AppError(503, 'BRIDGE_REGISTRY_CLOSED', '系统桥接目录已关闭。');
    if (!bridge || typeof bridge.execute !== 'function')
      throw new AppError(500, 'INVALID_BRIDGE', '桥接实现应提供 descriptor 与 execute。');
    const descriptor = snapshot(bridge.descriptor);
    if (
      !isRecord(descriptor) ||
      typeof descriptor.label !== 'string' ||
      typeof descriptor.transport !== 'string'
    )
      throw new AppError(500, 'INVALID_BRIDGE', '桥接描述需包含标识、名称和传输方式。');
    identifier(descriptor.id, 'bridge.id');
    if (descriptor.protocolVersion !== BRIDGE_PROTOCOL_VERSION)
      throw new AppError(409, 'BRIDGE_VERSION_MISMATCH', '系统桥接协议主版本不匹配。');
    if (this.entries.has(descriptor.id))
      throw new AppError(409, 'BRIDGE_CONFLICT', '此系统桥接 ID 已注册。');
    if (!Array.isArray(descriptor.capabilities) || descriptor.capabilities.length > 128)
      throw new AppError(500, 'INVALID_BRIDGE', '系统桥接需声明至多 128 项能力。');
    const capabilities = new Map();
    for (const capability of descriptor.capabilities) {
      if (!isRecord(capability))
        throw new AppError(500, 'INVALID_BRIDGE', '桥接能力描述应为对象。');
      identifier(capability.name, 'capability.name');
      if (
        capabilities.has(capability.name) ||
        typeof capability.description !== 'string' ||
        (capability.sideEffects !== undefined &&
          !['none', 'idempotent', 'unknown'].includes(capability.sideEffects))
      )
        throw new AppError(500, 'INVALID_BRIDGE', '桥接能力名称重复、缺少说明或副作用声明无效。');
      capabilities.set(capability.name, {
        definition: capability,
        input: compileSchema(capability.inputSchema),
        output: capability.outputSchema ? compileSchema(capability.outputSchema) : undefined,
      });
    }
    const entry = { descriptor: freeze(descriptor), capabilities, bridge };
    this.entries.set(descriptor.id, entry);
    return () => {
      if (this.entries.get(descriptor.id) === entry) this.entries.delete(descriptor.id);
    };
  }

  list() {
    return [...this.entries.values()].map(({ descriptor }) => snapshot(descriptor));
  }

  get(id) {
    const entry = this.entries.get(identifier(id, 'bridgeId'));
    if (!entry) throw new AppError(404, 'BRIDGE_NOT_FOUND', '指定系统桥接当前不可用。');
    return snapshot(entry.descriptor);
  }

  async execute(bridgeId, command, context = {}) {
    if (this.closed) throw new AppError(503, 'BRIDGE_REGISTRY_CLOSED', '系统桥接目录已关闭。');
    fields(command, ['protocolVersion', 'operationId', 'capability', 'arguments'], '桥接指令');
    if (command.protocolVersion !== BRIDGE_PROTOCOL_VERSION)
      throw new AppError(409, 'BRIDGE_VERSION_MISMATCH', '桥接指令版本不匹配。');
    identifier(command.operationId, 'operationId');
    identifier(command.capability, 'capability');
    const entry = this.entries.get(identifier(bridgeId, 'bridgeId'));
    if (!entry) throw new AppError(404, 'BRIDGE_NOT_FOUND', '指定系统桥接当前不可用。');
    const capability = entry.capabilities.get(command.capability);
    if (!capability) throw new AppError(404, 'CAPABILITY_NOT_FOUND', '系统桥接未声明此能力。');
    const detached = freeze(snapshot(command));
    capability.input(detached.arguments);
    const base = {
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      operationId: command.operationId,
      bridgeId,
      capability: command.capability,
    };
    if (context.signal?.aborted)
      return {
        ...base,
        state: 'cancelled',
        error: { code: 'ABORTED_BEFORE_DISPATCH', message: '指令尚未分发，调用已取消。' },
      };
    let result;
    try {
      result = snapshot(await entry.bridge.execute(detached, context));
      if (!isRecord(result) || !STATES.has(result.state))
        throw new AppError(502, 'INVALID_BRIDGE_OUTPUT', '桥接未返回有效的执行状态。');
      if (result.state === 'succeeded') {
        if (!Object.hasOwn(result, 'value'))
          throw new AppError(502, 'INVALID_BRIDGE_OUTPUT', '成功桥接结果缺少 value。');
        capability.output?.(result.value, 'INVALID_TOOL_OUTPUT');
      } else if (
        !isRecord(result.error) ||
        typeof result.error.code !== 'string' ||
        typeof result.error.message !== 'string'
      ) {
        throw new AppError(502, 'INVALID_BRIDGE_OUTPUT', '非成功桥接结果缺少错误说明。');
      }
      return freeze({ ...result, ...base });
    } catch (error) {
      // A thrown transport/driver exception does not establish whether a mutation happened.
      const known = error instanceof AppError;
      return freeze({
        ...base,
        state: capability.definition.sideEffects === 'none' ? 'failed' : 'outcome_unknown',
        error: {
          code: known ? error.code : 'BRIDGE_EXECUTION_UNKNOWN',
          message: known ? error.message : '桥接未能确认执行结果，请先核对原调用。',
          ...(known ? { status: error.status, details: snapshot(error.details) } : {}),
        },
      });
    }
  }

  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    const entries = [...this.entries.values()];
    this.entries.clear();
    this.closing = Promise.resolve().then(async () => {
      // Defer each invocation: one synchronous throw must not skip other drivers.
      const results = await Promise.allSettled(entries.map(async ({ bridge }) => bridge.close?.()));
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    });
    return this.closing;
  }
}
