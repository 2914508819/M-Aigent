// Background-task summary for the Android floating bar (3.1.4,
// 目标清单第 4 条). The host polls GET /api/background-tasks while
// the app is backgrounded; /api/status is far too heavy for that
// (tool catalog, logs, persona files), so this is a tiny read-only
// projection of the two in-memory sources that already exist:
// SubagentManager's live count and activeGenerations.
//
// Counting rule: a running subagent also occupies an
// activeGenerations entry (tagged with `subagent: label`), so
// generations are counted only when they are NOT subagent runs —
// otherwise every child would be counted twice. What remains is
// main-conversation replies, wake turns and scheduled tasks, all
// of which read as 回复生成中 on the bar.

const clip = (value, max) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;

/**
 * @param {{subagents?: Array<object>, runningCount?: number,
 *   activeGenerations?: Iterable<object>}} input
 * @returns {{running: boolean, total: number, subagentCount: number,
 *   generationCount: number, label: string|null, detail: string|null}}
 *   label is the capsule text the host shows verbatim (null when
 *   nothing runs); detail is the newest running subagent's label,
 *   for a future richer bar — the host does not show it yet.
 */
export function summarizeBackgroundTasks({
  subagents = [],
  runningCount,
  activeGenerations = [],
} = {}) {
  const records = Array.isArray(subagents) ? subagents : [];
  const liveSubagents = records.filter((item) => item?.status === 'running');
  // runningCount (the manager's live map) is authoritative when
  // given; fall back to counting running records.
  const subagentCount =
    Number.isSafeInteger(runningCount) && runningCount >= 0
      ? runningCount
      : liveSubagents.length;
  let generationCount = 0;
  for (const generation of activeGenerations ?? []) {
    if (generation && !generation.subagent) generationCount += 1;
  }
  const total = subagentCount + generationCount;
  let label = null;
  if (subagentCount > 0 && generationCount > 0)
    label = `后台任务 · ${total} 个（子代理 ${subagentCount}）`;
  else if (subagentCount > 0) label = `子代理干活中 · ${subagentCount} 个`;
  else if (generationCount > 0) label = `回复生成中 · ${generationCount} 个`;
  return {
    running: total > 0,
    total,
    subagentCount,
    generationCount,
    label,
    detail: clip(liveSubagents[0]?.label, 40),
  };
}
