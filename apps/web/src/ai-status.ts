// Live AI activity for the chat secondary bar, as a pipeline of
// stages （工序） derived only from real stream state: 正在思考 →
// 排查/执行/测试/修复 <target> → 正在回复. The label is the current
// stage with its target (command kind, file, host), never a bare
// tool name stuck on screen; the detail is the recent stage trail
// joined with →. Between tool rounds the bar goes back to 正在思考
// (or 排查失败原因 after a failed step) instead of keeping the last
// tool named forever, and text streaming after a tool means the
// stage is 正在回复 even if that step's settle event was missed.
import type { StreamingState } from './useConversations';
import type { PermissionMode } from './domain/types';
import { toolDisplayName } from './tool-names.ts';

export type AiStatusKind = 'idle' | 'thinking' | 'replying' | 'approval' | 'tool';

export interface AiStatus {
  kind: AiStatusKind;
  /** Current pipeline stage with target, e.g. 测试 ai-status 功能. */
  label: string;
  /** Recent stage trail: 工序：排查问题 → 修复 Chat.tsx → 测试功能. */
  detail?: string;
}

interface StageStep {
  name: string;
  argumentsSummary?: string;
  status?: string;
}

function clean(value: string, max = 30): string {
  const text = value.replace(/["'`]/g, '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function baseName(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean);
  return clean(parts[parts.length - 1] ?? path, 28);
}

/** Value of `key=` in an argumentsSummary, up to the next known key. */
function argValue(summary: string, keys: string[]): string {
  for (const key of keys) {
    const match = summary.match(
      new RegExp(
        `(?:^| )${key}=([\\s\\S]*?)(?= (?:timeout|cwd|path|content|risk|limit|maxChars|index|selector|submit|multiple)=|$)`,
      ),
    );
    if (match?.[1]?.trim()) return match[1].trim();
  }
  return '';
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return clean(url.split('/')[0] ?? url, 28);
  }
}

/** Classify a shell command into a pipeline stage with its target. */
function shellStage(command: string): string {
  const cmd = command.trim();
  const lower = cmd.toLowerCase();
  const testFile = cmd.match(/([\w.-]+)\.test\.[a-z]+/i)?.[1];
  if (
    /\b(node\s+--test|npm\s+(run\s+)?test|vitest|jest|pytest|gradlew?\s+.*test|go\s+test|cargo\s+test)\b/.test(
      lower,
    )
  )
    return testFile ? `测试 ${testFile} 功能` : '测试功能';
  if (/typecheck|tsc\b/.test(lower)) return '检查类型';
  if (/assemble|gradlew?\b.*\b(build|assemble)/.test(lower)) return '构建 APK';
  if (/\b(npm\s+run\s+build|vite\s+build|webpack|rollup|esbuild)\b/.test(lower)) return '构建项目';
  if (/\b(npm\s+(ci|install)|pnpm\s+install|yarn\s+install|pip3?\s+install)\b/.test(lower))
    return '安装依赖';
  if (/\bgit\s+(diff|status|log|show)\b/.test(lower)) return '查看改动';
  if (/\bgit\s+(push|commit|add)\b/.test(lower)) return '提交改动';
  if (/\b(curl|wget)\b/.test(lower)) {
    const url = cmd.match(/https?:\/\/[^\s"']+/)?.[0];
    return url ? `检查 ${hostOf(url)} 接口` : '检查接口';
  }
  if (/\b(sed\s+-i|perl\s+-i|patch\b|apply_patch)\b/.test(lower)) {
    const file = cmd.match(/[\w./-]+\.[a-z]{1,5}\b/g)?.pop();
    return file ? `修复 ${baseName(file)}` : '修复问题';
  }
  if (
    /\b(grep|rg|find|ls|cat|head|tail|wc|du|df|ps|env|which)\b/.test(lower) ||
    /sed\s+-n/.test(lower)
  ) {
    const file = cmd.match(/[\w./-]+\.[a-z]{1,5}\b/g)?.pop();
    return file ? `排查 ${baseName(file)}` : '排查问题';
  }
  if (/\b(rm|mv|cp|mkdir|touch|chmod|ln)\b/.test(lower)) return '整理文件';
  const script = cmd.match(/\b(?:node|python3?|bash|sh)\s+([\w./-]+\.[a-z]+)/i)?.[1];
  if (script) return `运行 ${baseName(script)}`;
  if (/\b(node|python3?)\s+-[ec]\b/.test(lower)) return '执行脚本检查';
  const tail = cmd.split(/&&|;/).pop()?.trim() ?? cmd;
  const head = tail
    .replace(/^(\w+=\S+\s+)+/, '')
    .replace(/^sudo\s+/, '')
    .split(/\s+/)[0];
  return head ? `执行 ${baseName(head)} 命令` : '执行命令';
}

/** One tool step as a pipeline stage phrase with its target. */
export function pipelineStage(step: StageStep, afterFailure = false): string {
  const summary = step.argumentsSummary ?? '';
  const path = argValue(summary, ['path', 'file', 'filePath', 'directory', 'dir']);
  const url = argValue(summary, ['url']);
  switch (step.name) {
    case 'shell_exec':
      return shellStage(argValue(summary, ['command', 'cmd']) || summary);
    case 'file_write':
      return path
        ? afterFailure
          ? `修复 ${baseName(path)} 问题`
          : `编写 ${baseName(path)}`
        : afterFailure
          ? '修复问题'
          : '编写文件';
    case 'file_read':
      return path ? `查看 ${baseName(path)}` : '读取文件';
    case 'file_list':
      return path ? `查看 ${baseName(path)} 目录` : '查看目录';
    case 'script_run':
      return /test|测试/.test(summary) ? '测试功能' : '运行脚本';
    case 'http_fetch':
      return url ? `访问 ${hostOf(url)}` : '访问网络';
    case 'http_request':
      return url ? `请求 ${hostOf(url)} 接口` : '发送请求';
    case 'http_download':
      return url ? `下载 ${baseName(hostOf(url) + new URL(url, 'http://x').pathname)}` : '下载文件';
    case 'browser_open':
      return url ? `打开 ${hostOf(url)}` : '打开网页';
    case 'browser_read':
      return '读取网页';
    case 'browser_click':
      return '点击网页';
    case 'browser_type':
      return '在网页输入';
    case 'browser_screenshot':
      return '截取网页';
    case 'browser_eval':
      return '在网页执行脚本';
    case 'browser_push':
      return '推送网页卡片';
    case 'subagent_spawn': {
      const task = argValue(summary, ['task', 'title', 'name', 'prompt']);
      return task ? `派子代理：${clean(task, 18)}` : '派子代理干活';
    }
    case 'subagent_send':
      return '指挥子代理';
    case 'subagent_list':
      return '查看子代理';
    case 'subagent_close':
      return '关闭子代理';
    case 'memory_search': {
      const query = argValue(summary, ['query', 'q']);
      return query ? `搜索记忆：${clean(query, 18)}` : '搜索记忆';
    }
    case 'memory_read':
      return '读取记忆';
    case 'memory_write':
    case 'memory_append':
      return '写入记忆';
    case 'host_notify':
      return '发通知';
    case 'host_screenshot':
      return '截屏看手机';
    case 'host_ui_dump':
      return '看手机界面';
    case 'host_click':
      return '点手机屏幕';
    case 'host_type':
      return '在手机输入';
    case 'host_swipe':
      return '滑手机屏幕';
    case 'host_key':
      return '按手机按键';
    case 'host_launch':
      return '打开应用';
    case 'host_root':
      return 'Root 执行命令';
    case 'host_vscreen_status':
      return '查虚拟屏';
    case 'host_vscreen_create':
      return '创建虚拟屏';
    case 'host_vscreen_launch':
      return '虚拟屏打开应用';
    case 'host_vscreen_see':
      return '看虚拟屏';
    case 'host_vscreen_dump':
      return '读虚拟屏控件';
    case 'host_vscreen_tap':
      return '点虚拟屏';
    case 'host_vscreen_swipe':
      return '滑虚拟屏';
    case 'host_vscreen_type':
      return '虚拟屏输入';
    case 'host_vscreen_key':
      return '虚拟屏按键';
    case 'host_vscreen_close':
      return '关闭虚拟屏';
    case 'host_apps':
      return '列应用';
    case 'host_device':
      return '读设备信息';
    case 'host_clipboard_read':
      return '读剪贴板';
    case 'host_clipboard_write':
      return '写剪贴板';
    case 'host_ask':
      return '向你提问';
    case 'host_location':
      return '读位置';
    case 'json_query':
    case 'sqlite_query':
      return '查询数据';
    case 'sqlite_exec':
      return '写入数据';
    case 'skill':
    case 'skill_resource_read':
      return '加载技能';
    default:
      if (step.name.startsWith('host.ui.')) return '操作手机界面';
      if (step.name.startsWith('host.')) return '调用设备能力';
      return `执行${toolDisplayName(step.name)}`;
  }
}

/** Stage trail for the detail line: last few stages, deduped. */
function stageTrail(steps: StageStep[], current?: string): string | undefined {
  const stages: string[] = [];
  let afterFailure = false;
  for (const step of steps) {
    const stage = pipelineStage(step, afterFailure);
    if (stages[stages.length - 1] !== stage) stages.push(stage);
    afterFailure = ['failed', 'timeout'].includes(step.status ?? '');
  }
  if (current && stages[stages.length - 1] !== current) stages.push(current);
  if (!stages.length) return undefined;
  return `工序：${stages.slice(-4).join(' → ')}`;
}

export function deriveAiStatus(
  sending: boolean,
  streaming: StreamingState | undefined,
  permissionMode?: PermissionMode | null,
): AiStatus {
  void permissionMode; // Pipeline stages show the same at every tier.
  const steps = streaming?.toolSteps ?? [];
  const timeline = streaming?.timeline ?? [];
  const lastTimeline = timeline[timeline.length - 1];
  const approvals = streaming?.approvals ?? [];
  const pending = approvals.find((item) => !item.decision);
  if (pending) {
    const stage = pipelineStage({
      name: pending.name,
      argumentsSummary: pending.summary || '',
    });
    return {
      kind: 'approval',
      label: '等待授权',
      detail: stageTrail(steps, stage),
    };
  }
  const awaiting = steps.find((step) => step.status === 'awaiting_approval');
  if (awaiting)
    return {
      kind: 'approval',
      label: '等待授权',
      detail: stageTrail(steps),
    };
  if (!sending) return { kind: 'idle', label: '空闲' };
  const runningIndex = steps.map((step) => step.status).lastIndexOf('running');
  // A running tool is 工作中 (its pipeline stage), never 正在回复,
  // even if reply text already streamed before the tool call.
  if (runningIndex < 0 && streaming?.text && lastTimeline?.kind === 'text')
    return {
      kind: 'replying',
      label: '正在回复',
      detail: stageTrail(steps, '正在回复'),
    };
  if (runningIndex >= 0) {
    const afterFailure = steps
      .slice(0, runningIndex)
      .some((step, index, prior) =>
        index === prior.length - 1 ? ['failed', 'timeout'].includes(step.status) : false,
      );
    return {
      kind: 'tool',
      label: pipelineStage(steps[runningIndex], afterFailure),
      detail: stageTrail(steps),
    };
  }
  const lastStep = steps[steps.length - 1];
  if (lastStep && ['failed', 'timeout'].includes(lastStep.status))
    return {
      kind: 'thinking',
      label: '排查失败原因',
      detail: stageTrail(steps, '排查失败原因'),
    };
  return {
    kind: 'thinking',
    label: '正在思考',
    detail: stageTrail(steps, '正在思考') ?? (streaming?.reasoning ? '推理中' : '等待模型响应'),
  };
}
