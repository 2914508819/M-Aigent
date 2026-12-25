// Local update package tools (3.4.5): inspect / install / status
// for self-repair without GitHub. The host does the heavy lifting
// (unpack, build, A/B flip, health confirm, fallback); these tools
// are the model-facing contract plus the session-resume record:
// before install we persist conversation/project/task note into
// the data directory, so after the restart (success or fallback)
// the same conversation can query what happened and continue —
// completed tool calls are never replayed (tool journal).
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../server/errors.mjs';

const known = (status, code, message) =>
  new AppError(status, code, message, { knownFailure: true });

export function updateStateFile(dataDirectory) {
  return path.join(dataDirectory, 'local-update-state.json');
}

export async function readUpdateState(dataDirectory) {
  if (!dataDirectory) return null;
  try {
    return JSON.parse(await readFile(updateStateFile(dataDirectory), 'utf8'));
  } catch {
    return null;
  }
}

async function writeUpdateState(dataDirectory, state) {
  if (!dataDirectory) return;
  await mkdir(dataDirectory, { recursive: true });
  await writeFile(updateStateFile(dataDirectory), JSON.stringify(state, null, 2));
}

// Boot wake claim (3.4.9): local_update_install stops the very
// Node process running the agent turn, so the tool call NEVER
// returns and nothing in the old process can schedule a wake.
// The resume record written before install is the only thread
// across the restart — the new boot claims it here (exactly
// once: state flips to 'resumed' before the wake runs) and
// wakes the conversation to check local_update_status and
// continue. A record older than 2h (install build cap is
// 20 min) is stale: mark it and do not wake late.
const WAKE_MAX_AGE_MS = 2 * 60 * 60_000;
export async function claimUpdateWake(dataDirectory, now = Date.now()) {
  const saved = await readUpdateState(dataDirectory);
  if (!saved || !['installing', 'installed-pending-boot'].includes(saved.state)) return null;
  if (typeof saved.conversationId !== 'string' || !saved.conversationId) return null;
  const startedAt = Date.parse(saved.startedAt ?? '');
  if (!Number.isFinite(startedAt) || now - startedAt > WAKE_MAX_AGE_MS) {
    await writeUpdateState(dataDirectory, { ...saved, state: 'stale' }).catch(() => {});
    return null;
  }
  const claimed = { ...saved, state: 'resumed', wakeAt: new Date(now).toISOString() };
  await writeUpdateState(dataDirectory, claimed);
  return claimed;
}

function envelopeValue(envelope, what) {
  if (!envelope?.ok)
    throw known(
      502,
      envelope?.code ?? 'LOCAL_UPDATE_FAILED',
      envelope?.output ?? `${what}失败（宿主未返回原因）。`,
    );
  return envelope.value ?? { output: envelope.output };
}

export function localUpdateToolDefinitions({ client, dataDirectory, resolveProjectDirectory }) {
  const resolveArchive = async (args, context) => {
    if (typeof args.path !== 'string' || !args.path)
      throw known(400, 'INVALID_ARGUMENT', '需要 path（项目目录内的更新包相对路径）。');
    const root = await resolveProjectDirectory(context.projectId);
    if (!root) throw known(404, 'PROJECT_DIRECTORY_NOT_FOUND', '当前会话所属项目目录不存在。');
    const target = path.resolve(root, args.path);
    if (target !== root && !target.startsWith(`${root}${path.sep}`))
      throw known(403, 'PATH_OUTSIDE_PROJECT', '更新包必须在当前项目目录内。');
    if (!/\.(tar\.gz|tgz|zip)$/i.test(target))
      throw known(400, 'INVALID_ARGUMENT', '只支持 .tar.gz / .tgz / .zip 更新包。');
    return target;
  };
  return [
    {
      id: 'local.update.inspect',
      name: 'local_update_inspect',
      description:
        '检查项目目录内的本地更新包（.tar.gz/.tgz/.zip）：SHA-256、目标版本、与当前槽位的文件差异摘要、是否需要构建。不安装、不改动运行槽位。自修复打包后先 inspect 再 install。',
      sideEffects: 'none',
      risk: 'read',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1, maxLength: 512 } },
        required: ['path'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const target = await resolveArchive(args, context);
        const envelope = await client.invoke(
          'host.local_update.inspect',
          { path: target },
          { signal: context.signal, operationId: context.callId },
        );
        return envelopeValue(envelope, '检查更新包');
      },
    },
    {
      id: 'local.update.install',
      name: 'local_update_install',
      description:
        '安装本地更新包到 A/B 备用槽并重启服务：宿主解包、构建、快照、切槽、健康确认（版本+buildId），失败自动退回旧槽。必须先 local_update_inspect 并传回其 sha256；安装需用户确认。安装前会持久化当前会话/项目/任务说明，重启后用 local_update_status 查结果并继续，不要重复已完成的工具调用。',
      sideEffects: 'unknown',
      risk: 'execute',
      requiresApproval: true,
      timeoutMs: 1_275_000,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 512 },
          sha256: { type: 'string', pattern: '^[0-9a-fA-F]{64}$' },
          taskNote: { type: 'string', maxLength: 2000 },
        },
        required: ['path', 'sha256'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const target = await resolveArchive(args, context);
        const record = {
          state: 'installing',
          conversationId: context.conversationId,
          projectId: context.projectId,
          archive: target,
          sha256: args.sha256.toLowerCase(),
          taskNote: args.taskNote ?? '',
          startedAt: new Date().toISOString(),
        };
        await writeUpdateState(dataDirectory, record);
        let envelope;
        try {
          envelope = await client.invoke(
            'host.local_update.install',
            {
              path: target,
              sha256: record.sha256,
              conversationId: context.conversationId,
              projectId: context.projectId,
              taskNote: record.taskNote,
            },
            { signal: context.signal, operationId: context.callId },
          );
        } catch (error) {
          // Host refused/failed before killing this process: the
          // record must not stay 'installing', or the next boot
          // would wake the conversation for an update that never
          // restarted anything. (A successful install kills this
          // process mid-invoke, so this catch never runs then.)
          await writeUpdateState(dataDirectory, {
            ...record,
            state: 'failed',
            error: String(error?.message ?? error).slice(0, 500),
            finishedAt: new Date().toISOString(),
          }).catch(() => {});
          throw error;
        }
        let value;
        try {
          value = envelopeValue(envelope, '安装更新包');
        } catch (error) {
          await writeUpdateState(dataDirectory, {
            ...record,
            state: 'failed',
            error: String(error?.message ?? error).slice(0, 500),
            finishedAt: new Date().toISOString(),
          }).catch(() => {});
          throw error;
        }
        await writeUpdateState(dataDirectory, {
          ...record,
          state: value.state ?? 'installed-pending-boot',
          targetVersion: value.targetVersion ?? null,
          buildId: value.buildId ?? null,
          finishedAt: new Date().toISOString(),
        });
        return value;
      },
    },
    {
      id: 'local.update.status',
      name: 'local_update_status',
      description:
        '查本地更新状态：当前/备用槽版本与 buildId、待确认状态、上次更新结果与失败原因、更新前保存的会话/任务说明。服务重启恢复后先查这个再继续。',
      sideEffects: 'none',
      risk: 'read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const saved = await readUpdateState(dataDirectory);
        const envelope = await client.invoke(
          'host.local_update.status',
          {},
          { signal: context.signal, operationId: context.callId },
        );
        const host = envelope?.ok ? (envelope.value ?? {}) : { unavailable: envelope?.output };
        return { host, saved };
      },
    },
  ];
}
