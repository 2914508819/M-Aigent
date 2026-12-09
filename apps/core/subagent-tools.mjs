// Subagent tools, Muse-style. The main conversation delegates a
// self-contained task and keeps chatting; the child runs its own agent
// loop in its own conversation and the result returns as a handoff
// message. Depth is capped at 1: these tools are removed from a
// child's tool table, and the handler refuses nested spawns outright.
// The handler is injected by the server (late-bound) so the capability
// service stays free of model/conversation orchestration.

export const SUBAGENT_TOOL_NAMES = Object.freeze([
  'subagent_spawn',
  'subagent_list',
  'subagent_send',
  'subagent_close',
]);

export function subagentToolDefinitions(handler) {
  return [
    {
      id: 'subagent.spawn',
      name: 'subagent_spawn',
      sideEffects: 'write',
      risk: 'read',
      description:
        '派一个子代理在后台独立干活，主对话不阻塞、可以继续聊天。task 必须是自包含的任务说明（子代理看不到主对话上下文，把背景、目标、约束、期望产出写全）。子代理在同一项目目录、用同一模型（可用 model 指定其他模型）、授权档位不超过主对话；完成后结果会以交接消息回到主对话。并发有上限，子代理不能再派子代理。适合可独立并行的长任务；简单一步能做完的事不要派。',
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', minLength: 1, maxLength: 4000 },
          label: { type: 'string', maxLength: 80 },
          model: { type: 'string', maxLength: 256 },
          permissionMode: {
            type: 'string',
            enum: ['read-only', 'workspace', 'auto-review', 'full'],
          },
        },
        required: ['task'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      execute: (args, context) => handler.spawn(args, context),
    },
    {
      id: 'subagent.list',
      name: 'subagent_list',
      sideEffects: 'none',
      risk: 'read',
      description: '查看子代理列表：运行中/已完成/失败/已停止、任务摘要、耗时与结果摘要。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: { type: 'object' },
      execute: (args, context) => handler.list(args, context),
    },
    {
      id: 'subagent.send',
      name: 'subagent_send',
      sideEffects: 'write',
      risk: 'read',
      description:
        '给子代理追加指令。运行中时排队在本轮结束后作为下一轮执行；已结束时在它的会话里开新一轮继续。',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 128 },
          message: { type: 'string', minLength: 1, maxLength: 4000 },
        },
        required: ['id', 'message'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      execute: (args, context) => handler.send(args, context),
    },
    {
      id: 'subagent.close',
      name: 'subagent_close',
      sideEffects: 'write',
      risk: 'read',
      description: '停止一个正在运行的子代理。已生成的部分内容会保留在交接消息里。',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string', minLength: 1, maxLength: 128 } },
        required: ['id'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      execute: (args, context) => handler.close(args, context),
    },
  ];
}
