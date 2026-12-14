// Live AI activity for the chat secondary bar: derived only from real
// stream state (pending approvals, running tool steps, reasoning/text
// deltas, outbox), never invented. Priority: waiting on the user
// (approval) > a tool actually running > thinking / replying > idle.
// Tool calls surface in this bar (2.9.5, background mode): the detail
// reads 工具：<中文名> [只读/写入/执行], and under 完全权限 that is
// ALL it shows — no arguments, no step counts, no English ID, no
// timer on the right (the subagent monitor ring lives there now).
// Between tool rounds the most recent tool stays in the detail, so
// 正在思考 · 工具：网页脚本 [写入] names the last call while the
// model thinks about its result.
import type { StreamingState } from './useConversations';
import type { PermissionMode } from './domain/types';
import { toolDisplayName } from './tool-names.ts';

export type AiStatusKind = 'idle' | 'thinking' | 'replying' | 'approval' | 'tool';

export interface AiStatus {
  kind: AiStatusKind;
  /** Short verb phrase, e.g. 正在思考 / 申请权限 / 编写文件. */
  label: string;
  /** Concrete detail: 工具：中文名 [风险] · 参数 · 第 x/y 步. */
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
  skill: '加载技能',
  skill_resource_read: '读取技能',
  subagent_spawn: '派子代理干活',
  subagent_send: '指挥子代理',
  subagent_list: '查看子代理',
  subagent_close: '关闭子代理',
  host_ui_dump: '看手机界面',
  host_screenshot: '截屏',
  host_click: '点手机屏幕',
  host_type: '在手机输入',
  host_key: '按手机按键',
  host_swipe: '滑手机屏幕',
  host_launch: '打开应用',
  host_device: '读设备信息',
  host_apps: '列应用',
  host_clipboard_read: '读剪贴板',
  host_clipboard_write: '写剪贴板',
  host_notify: '发通知',
  browser_open: '打开网页',
  browser_read: '读网页',
  browser_click: '点网页',
  browser_type: '在网页输入',
  browser_screenshot: '截网页',
  browser_eval: '在网页执行脚本',
  browser_push: '推送网页卡片',
  host_ask: '向你提问',
  host_location: '读位置',
};

const RISK_LABEL: Record<string, string> = {
  read: '只读',
  write: '写入',
  execute: '执行',
};

function toolVerb(name: string): string {
  if (TOOL_VERBS[name]) return TOOL_VERBS[name];
  if (name.startsWith('host.ui.')) return '操作手机界面';
  if (name === 'host.app.launch') return '打开应用';
  if (name.startsWith('host.')) return '调用设备能力';
  return '执行工具';
}

/** 工具：中文名 [风险] — the one-line tool call shown in the bar. */
function toolCall(name: string, risk?: string): string {
  const riskLabel = risk ? RISK_LABEL[risk] : undefined;
  return `工具：${toolDisplayName(name)}${riskLabel ? ` [${riskLabel}]` : ''}`;
}

function joinDetail(parts: Array<string | undefined | false>): string | undefined {
  const kept = parts.filter((part): part is string => Boolean(part));
  return kept.length ? kept.join(' · ') : undefined;
}

export function deriveAiStatus(
  sending: boolean,
  streaming: StreamingState | undefined,
  permissionMode?: PermissionMode | null,
): AiStatus {
  // 完全权限 = background silent mode: tool name + risk only.
  const silent = permissionMode === 'full';
  const steps = streaming?.toolSteps ?? [];
  const settled = steps.filter((step) =>
    ['succeeded', 'failed', 'denied', 'timeout'].includes(step.status),
  ).length;
  const stepPosition = (callId: string) => {
    const index = steps.findIndex((step) => step.callId === callId);
    return index >= 0 ? `第 ${index + 1}/${steps.length} 步` : undefined;
  };
  const approvals = streaming?.approvals ?? [];
  const pending = approvals.find((item) => !item.decision);
  if (pending)
    return {
      kind: 'approval',
      label: '申请权限',
      detail: silent
        ? toolCall(pending.name, pending.risk)
        : joinDetail([
            pending.subagent ? `子代理「${pending.subagent}」` : undefined,
            toolCall(pending.name, pending.risk),
            pending.approvalPrompt || pending.summary || undefined,
            stepPosition(pending.callId),
          ]),
    };
  const awaiting = steps.find((step) => step.status === 'awaiting_approval');
  if (awaiting)
    return {
      kind: 'approval',
      label: '申请权限',
      detail: silent
        ? toolCall(awaiting.name, awaiting.risk)
        : joinDetail([
            toolCall(awaiting.name, awaiting.risk),
            awaiting.argumentsSummary || undefined,
            stepPosition(awaiting.callId),
          ]),
    };
  const running = [...steps].reverse().find((step) => step.status === 'running');
  if (running)
    return {
      kind: 'tool',
      label: silent ? '正在思考' : toolVerb(running.name),
      detail: silent
        ? toolCall(running.name, running.risk)
        : joinDetail([
            toolCall(running.name, running.risk),
            running.argumentsSummary || undefined,
            stepPosition(running.callId),
            settled > 0 ? `已完成 ${settled} 步` : undefined,
          ]),
    };
  if (!sending) return { kind: 'idle', label: '空闲' };
  // Most recent tool call stays named while the model thinks between
  // rounds (or starts replying), instead of step-count bookkeeping.
  const lastStep = steps[steps.length - 1];
  const lastTool = lastStep ? toolCall(lastStep.name, lastStep.risk) : undefined;
  const timeline = streaming?.timeline ?? [];
  const last = timeline[timeline.length - 1];
  if (streaming?.text && last?.kind === 'text')
    return {
      kind: 'replying',
      label: '正在回复',
      detail: silent
        ? lastTool
        : joinDetail([
            lastTool,
            `已输出 ${streaming.text.length} 字`,
            steps.length ? `工具 ${settled}/${steps.length} 步` : undefined,
          ]),
    };
  return {
    kind: 'thinking',
    label: silent ? '正在思考' : '思考问题',
    detail: silent
      ? lastTool
      : joinDetail([
          lastTool,
          steps.length
            ? `工具 ${settled}/${steps.length} 步，等待下一轮`
            : streaming?.reasoning
              ? '推理中'
              : '等待模型响应',
          streaming?.reasoning ? `推理 ${streaming.reasoning.length} 字` : undefined,
        ]),
  };
}
