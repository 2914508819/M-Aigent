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
        '派后台活，主对话不阻塞、可以继续聊天。两种机制先选对：kind=ephemeral（默认，一次性子代理）——单次任务跑完交接结果后即丢弃，不进会话列表、不留拓扑节点、不能续跑；kind=session（子会话）——长期/多轮任务开一个持续存在的子会话，之后用 subagent_send 一轮轮续跑，最多 3 个子会话同时运行，会留在会话选择器和拓扑图里。判断：一次交代清、跑完拿结果就完事的用 ephemeral；需要反复追加指令、跨多轮跟进、保留上下文的用 session。后台模式默认动作：多步骤、耗时或工具密集的活（排查、写/改代码、多页浏览、批量文件、测试）都派出去，主代理留在前台接用户问题、聊天和汇报；简单问题、一步能做完的事直接答，不要派。派之前先把用户的问题优化成规范的自包含任务说明再传：目标一句话、背景与用户给的关键事实、确切名称/路径/版本、约束（不许碰什么、未经用户同意不推送/不发布）、期望产出（回报什么、什么格式）。子代理/子会话看不到主对话上下文，说明里没写的它就不知道。两者都在同一项目目录、用同一模型（可用 model 指定其他模型）、授权档位直接继承主对话（主对话完全权限，它也是完全权限，不用单独授权，也不要传 permissionMode 降档）；每轮完成结果以隐藏交接通知回到主代理，由主代理汇总汇报，不要轮询等它。并发有上限，子代理/子会话不能再派子代理。',
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', minLength: 1, maxLength: 4000 },
          kind: {
            type: 'string',
            enum: ['ephemeral', 'session'],
            description:
              'ephemeral=一次性子代理（默认，跑完交接即丢弃）；session=长期子会话（保留会话、可 subagent_send 续跑，最多 3 并发）。',
          },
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
      description: '查看子会话（全部）与运行中的一次性子代理：状态、任务摘要、耗时与结果摘要。已完成的一次性子代理已丢弃，不会出现。',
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
        '给子会话追加指令续跑（或给运行中的一次性子代理排队追加，本轮结束后作为下一轮执行）。一次性子代理跑完即丢弃，结束后不能再 send；长期任务一开始就用 kind=session。',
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
      description: '停止一个正在运行的子代理/子会话本轮。已生成的部分内容会保留在交接消息里；子会话本身保留，可再 send 续跑。',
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
