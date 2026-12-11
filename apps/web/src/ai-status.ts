// Live AI activity for the chat secondary bar: derived only from real
// stream state (pending approvals, running tool steps, reasoning/text
// deltas, outbox), never invented. Priority: waiting on the user
// (approval) > a tool actually running > thinking / replying > idle.
import type { StreamingState } from './useConversations';

export type AiStatusKind = 'idle' | 'thinking' | 'replying' | 'approval' | 'tool';

export interface AiStatus {
  kind: AiStatusKind;
  /** Short verb phrase, e.g. 思考问题 / 申请权限 / 编写文件. */
  label: string;
  /** Optional concrete detail: tool name, path summary, subagent. */
  detail?: string;
}

// Human verb per built-in tool; unknown tools (MCP, plugins) fall back
// to 执行工具 with the real tool name as detail.
const TOOL_VERBS: Record<string, string> = {
  file_write: '编写文件',
  file_read: '读取文件',
  file_list: '查看目录',
  shell_exec: '执行命令',
  script_run: '运行脚本',
  http_fetch: '访问网络',
  http_request: '发送请求',
  http_download: '下载文件',
  json_query: '查询数据',
  sqlite_query: '查询数据',
  sqlite_exec: '写入数据',
  memory_write: '写入记忆',
  memory_append: '写入记忆',
  memory_read: '读取记忆',
  memory_search: '搜索记忆',
  skill_resource_read: '读取技能',
  subagent_spawn: '派子代理干活',
  subagent_send: '指挥子代理',
  subagent_list: '查看子代理',
  subagent_close: '关闭子代理',
};

function toolVerb(name: string): string {
  if (TOOL_VERBS[name]) return TOOL_VERBS[name];
  if (name.startsWith('host.ui.')) return '操作手机界面';
  if (name === 'host.app.launch') return '打开应用';
  if (name.startsWith('host.')) return '调用设备能力';
  return '执行工具';
}

export function deriveAiStatus(
  sending: boolean,
  streaming: StreamingState | undefined,
): AiStatus {
  const approvals = streaming?.approvals ?? [];
  const pending = approvals.find((item) => !item.decision);
  if (pending)
    return {
      kind: 'approval',
      label: '申请权限',
      detail: pending.subagent
        ? `子代理「${pending.subagent}」· ${pending.name}`
        : pending.name,
    };
  const steps = streaming?.toolSteps ?? [];
  const awaiting = steps.find((step) => step.status === 'awaiting_approval');
  if (awaiting) return { kind: 'approval', label: '申请权限', detail: awaiting.name };
  const running = [...steps].reverse().find((step) => step.status === 'running');
  if (running) {
    const verb = toolVerb(running.name);
    const detail =
      verb === '执行工具'
        ? running.name
        : running.argumentsSummary
          ? `${running.name} · ${running.argumentsSummary}`
          : running.name;
    return { kind: 'tool', label: verb, detail };
  }
  if (!sending) return { kind: 'idle', label: '空闲' };
  // Text already flowing and it is the latest timeline item: replying.
  // Reasoning deltas (or nothing yet, or between tool rounds): thinking.
  const timeline = streaming?.timeline ?? [];
  const last = timeline[timeline.length - 1];
  if (streaming?.text && last?.kind === 'text') return { kind: 'replying', label: '正在回复' };
  return { kind: 'thinking', label: '思考问题' };
}
