// Background-task summary for the Android floating bar + live
// island (3.1.4 bar, 3.1.8 island, 3.1.9 content/status split).
// The host polls GET /api/background-tasks while backgrounded;
// /api/status is far too heavy for that, so this is a tiny
// read-only projection of the in-memory sources that already
// exist: SubagentManager records, activeGenerations and the live
// run snapshots (tool steps + streamed text).
//
// What each surface shows (user, 2026-12-19):
// - floating bar: actual CONTENT — the running tool with its
//   target, else the tail of the reply being written, else the
//   task/prompt being worked on. Never a bare count/status.
// - island: STATUS only — one of 工作中 / 已回复 / 看屏幕 /
//   提问 / 虚拟屏 (已回复 is host-side, shown briefly when work
//   drains to zero; here status is null when nothing runs).
//   3.2.2: 看屏幕 (eye glyph) covers host_vscreen_see too, and
//   screen/vscreen steps latch for a few seconds after ending —
//   a screenshot tool often finishes inside one 2s host poll, and
//   the user must still see that the AI looked. The virtual
//   display's own existence is probed host-side from the daemon
//   and forces the island there; this status only refines it.
//
// Counting rule unchanged: a running subagent also occupies an
// activeGenerations entry (tagged `subagent`), so generations
// count only when NOT subagent runs.

const clean = (value) =>
  typeof value === 'string'
    ? value
        .replace(/```[\s\S]*?(```|$)/g, ' ')
        .replace(/<message_break\s*\/?>/g, ' ')
        .replace(/[#>*_`|]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
    : '';

/** Head clip for task/prompt text. */
const clipHead = (value, max) => {
  const text = clean(value);
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/** Tail clip for a reply being written: the newest words matter. */
const clipTail = (value, max) => {
  const text = clean(value);
  if (!text) return null;
  return text.length > max ? `…${text.slice(-(max - 1))}` : text;
};

const argValue = (summary, key) => {
  const match = String(summary ?? '').match(
    new RegExp(`(?:^| )${key}=([\\s\\S]*?)(?= (?:timeout|cwd|path|content|risk|limit|maxChars|index|selector|submit|multiple)=|$)`),
  );
  return match?.[1]?.trim() ?? '';
};

const baseName = (path) => path.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? path;

/** One running tool step as content: what is being done, to what. */
function toolContent(step) {
  const summary = step?.argumentsSummary ?? '';
  const path = argValue(summary, 'path') || argValue(summary, 'file');
  const url = argValue(summary, 'url');
  const host = (() => {
    try {
      return url ? new URL(url).hostname : '';
    } catch {
      return '';
    }
  })();
  switch (step?.name) {
    case 'shell_exec':
    case 'host_root': {
      const command = argValue(summary, 'command') || argValue(summary, 'cmd') || summary;
      return clipHead(`执行 ${command}`, 72);
    }
    case 'file_write':
      return path ? `编写 ${baseName(path)}` : '编写文件';
    case 'file_read':
      return path ? `查看 ${baseName(path)}` : '读取文件';
    case 'file_list':
      return path ? `查看 ${baseName(path)} 目录` : '查看目录';
    case 'browser_open':
      return host ? `打开 ${host}` : '打开网页';
    case 'browser_read':
      return '读取网页';
    case 'browser_click':
      return '点击网页';
    case 'browser_type': {
      const text = argValue(summary, 'text');
      return text ? clipHead(`在网页输入 ${text}`, 72) : '在网页输入';
    }
    case 'browser_screenshot':
      return '截取网页';
    case 'browser_eval':
      return '在网页执行脚本';
    case 'subagent_spawn': {
      const task = argValue(summary, 'task');
      return task ? clipHead(`派子代理：${task}`, 72) : '派子代理干活';
    }
    case 'host_vscreen_see':
      return '看虚拟屏画面';
    case 'host_vscreen_dump':
      return '读虚拟屏控件树';
    case 'host_vscreen_launch': {
      const pkg = argValue(summary, 'package') || argValue(summary, 'packageName');
      return pkg ? clipHead(`虚拟屏启动 ${pkg}`, 72) : '虚拟屏启动应用';
    }
    case 'host_screenshot':
      return '截屏看手机';
    case 'host_ui_dump':
      return '看手机界面';
    case 'host_ocr':
      return 'OCR 识别屏幕文字';
    case 'host_locate':
      return '定位屏幕文字';
    case 'host_ask': {
      const question = argValue(summary, 'question');
      return question ? clipHead(`提问：${question}`, 72) : '向你提问';
    }
    case 'host_notify': {
      const text = argValue(summary, 'text') || argValue(summary, 'title');
      return text ? clipHead(`发通知：${text}`, 72) : '发通知';
    }
    default: {
      if (typeof step?.name === 'string' && step.name.includes('vscreen'))
        return '虚拟屏操作中';
      const detail = clipHead(summary, 48);
      return detail ? `${step?.name ?? '工具'} ${detail}` : (step?.name ?? null);
    }
  }
}

const SCREEN_TOOLS = new Set([
  'host_screenshot',
  'host_ui_dump',
  'host_ocr',
  'host_locate',
  'host.ui.ocr',
  'host.ui.locate',
  'browser_screenshot',
  'host.ui.screenshot',
  'host.ui.dump',
  // Looking at the virtual screen is still looking at a screen:
  // the eye glyph outranks the phone-clone glyph while it runs.
  'host_vscreen_see',
  'host_vscreen_dump',
]);

// A finished screen/vscreen step keeps its island state this long
// (3.2.2): the host polls every 2s and a screenshot can start and
// end inside one interval — unlatched, the eye would never show.
// 3.2.6: 6s -> 12s. In a see/tap loop the eye flipped back to
// 虚拟屏 between looks, re-posting (flashing) the island every
// few seconds over the main screen; a longer latch keeps the
// eye up through the loop and the island still.
const ISLAND_LATCH_MS = 12_000;

/** Island status from live runs; priority 提问 > 看屏幕 > 虚拟屏 > 工作中. */
function deriveStatus(liveRuns, total, now = Date.now()) {
  if (total <= 0) return null;
  let screen = false;
  let vscreen = false;
  for (const run of liveRuns) {
    const live = run?.live;
    if (!live) continue;
    if ((live.approvals ?? []).some((item) => item && !item.decision)) return '提问';
    for (const step of live.toolSteps ?? []) {
      if (step?.status === 'awaiting_approval' || step?.name === 'host_ask')
        if (step?.status === 'running' || step?.status === 'awaiting_approval')
          return '提问';
      const active =
        step?.status === 'running' ||
        (Number.isFinite(step?.endedAt) && now - step.endedAt < ISLAND_LATCH_MS);
      if (!active || typeof step.name !== 'string') continue;
      if (SCREEN_TOOLS.has(step.name) || step.name.startsWith('host.ui.'))
        screen = true;
      else if (step.name.includes('vscreen')) vscreen = true;
    }
  }
  if (screen) return '看屏幕';
  if (vscreen) return '虚拟屏';
  return '工作中';
}

/** Floating-bar content: newest real work, never a count. */
function deriveContent({ liveRuns, liveSubagents, generations }) {
  // Newest live run first (insertion order = start order).
  for (const run of [...liveRuns].reverse()) {
    const live = run?.live;
    if (!live) continue;
    const running = [...(live.toolSteps ?? [])]
      .reverse()
      .find((step) => step?.status === 'running' || step?.status === 'awaiting_approval');
    if (running) {
      const content = toolContent(running);
      if (content) return content;
    }
    const replyTail = clipTail(live.text, 72);
    if (replyTail) return replyTail;
  }
  // No live snapshot content yet: the task/prompt itself is content.
  const subagent = liveSubagents[0];
  if (subagent) return clipHead(subagent.label || subagent.task, 72);
  for (const generation of [...generations].reverse()) {
    if (!generation || generation.subagent) continue;
    const content =
      clipHead(generation.prompt, 72) ??
      (generation.scheduledTask ? `定时任务：${generation.scheduledTask}` : null);
    if (content) return content;
  }
  return null;
}

/**
 * @param {{subagents?: Array<object>, runningCount?: number,
 *   activeGenerations?: Iterable<object>, liveRuns?: Iterable<object>}} input
 * @returns {{running: boolean, total: number, subagentCount: number,
 *   generationCount: number, label: string|null, detail: string|null,
 *   status: string|null, content: string|null}}
 *   label/content = floating-bar text (actual content);
 *   status = island status word; detail = secondary note.
 */
export function summarizeBackgroundTasks({
  subagents = [],
  runningCount,
  activeGenerations = [],
  liveRuns = [],
  now,
} = {}) {
  const records = Array.isArray(subagents) ? subagents : [];
  const liveSubagents = records.filter((item) => item?.status === 'running');
  const subagentCount =
    Number.isSafeInteger(runningCount) && runningCount >= 0
      ? runningCount
      : liveSubagents.length;
  const generations = [...(activeGenerations ?? [])];
  const generationCount = generations.filter(
    (generation) => generation && !generation.subagent,
  ).length;
  const total = subagentCount + generationCount;
  const runs = [...(liveRuns ?? [])].filter((run) => run?.live);
  const content =
    total > 0 ? deriveContent({ liveRuns: runs, liveSubagents, generations }) : null;
  return {
    running: total > 0,
    total,
    subagentCount,
    generationCount,
    label: content,
    detail: total > 1 ? `另有 ${total - 1} 个任务` : null,
    status: deriveStatus(runs, total, now),
    content,
  };
}
