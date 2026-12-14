// Subagent tools, Muse-style. The main conversation delegates a
// self-contained task and keeps chatting; the child runs its own agent
// loop in its own conversation, inheriting the parent's permission
// tier exactly; the result returns to the main agent as a hidden
// handoff note it synthesizes — never as a chat message. Depth is capped at 1: these tools are removed from a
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
        '派一个子代理在后台独立干活，主对话不阻塞、可以继续聊天。后台模式默认动作：多步骤、耗时或工具密集的活（排查、写/改代码、多页浏览、批量文件、测试）都派给子代理，主代理留在前台接用户问题、聊天和汇报；简单问题、一步能做完的事直接答，不要派。派之前先把用户的问题优化成规范的自包含任务说明再传：目标一句话、背景与用户给的关键事实、确切名称/路径/版本、约束（不许碰什么、未经用户同意不推送/不发布）、期望产出（回报什么、什么格式）。子代理看不到主对话上下文，说明里没写的它就不知道。子代理在同一项目目录、用同一模型（可用 model 指定其他模型）、授权档位直接继承主对话（主对话完全权限，子代理也是完全权限，不用单独授权，也不要传 permissionMode 降档）；完成后结果以隐藏交接通知回到主代理，由主代理汇总汇报，不要轮询等它。并发有上限，子代理不能再派子代理。',
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', minLength: 1, maxLength: 4000 },
          label: { type: 'string', maxLength: 80 },
          model: { type: 'string', maxLength: 256 },
          // Accepted for compatibility, ignored: the child always
          // inherits the parent conversation's permission tier.
          permissionMode: {
            type: 'string',
            enum: ['read-only', 'workspace', 'auto-review', 'full'],
            description: '已忽略：子代理授权档位直接继承主对话，不要传。',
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
