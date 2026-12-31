import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, lstat, realpath, open, unlink, readFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawn } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import { AppError, parseRetryAfterSec } from './errors.mjs';
import { CLIENT_USER_AGENT } from '../core/version.mjs';
import { androidNodeEnv } from '../core/android-node-env.mjs';
import { HEADER_PRESETS_JS } from './header-presets.mjs';
import { prepareMagpieBunEnv } from './magpie-bun.mjs';

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
const DEFAULT_STOP_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_REQUEST_BYTES = 1024 * 1024;
// Gateway inference carries the whole conversation (200 messages x 64k
// chars, plus base64 images): a long chat easily passes 1MB, and the
// old shared cap killed it instantly while direct inference (no cap)
// worked — read on device as "the proxy is broken" (3.3.6). Magpie's
// own gateway bound is far higher; 64MB covers image rounds without
// letting a runaway body eat the phone.
const MAX_GATEWAY_REQUEST_BYTES = 64 * 1024 * 1024;
const MAX_CONCURRENT = 8;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;
const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PLATFORM = process.platform === 'win32' ? 'windows' : process.platform;
const ARCH = process.arch === 'x64' ? 'amd64' : process.arch;
const DEFAULT_BINARY_PATH = path.join(
  PROJECT_ROOT,
  'runtime',
  'magpie',
  `${PLATFORM}-${ARCH}`,
  process.platform === 'win32' ? 'magpie.exe' : 'magpie',
);
// These are the web API's real methods, not the gateway's admin API. Keep this
// list deliberately narrower than Magpie's web server (no arbitrary proxy).
const MANAGEMENT_ROUTES = new Map([
  ['/api/providers', ['GET']],
  ['/api/groups', ['GET']],
  ['/api/settings', ['GET', 'POST']],
  ['/api/plugins', ['GET']],
  ['/api/provider/save', ['POST']],
  ['/api/providers/delete', ['POST']],
  ['/api/provider/off', ['POST']],
  ['/api/provider/on', ['POST']],
  ['/api/groups/save', ['POST']],
  ['/api/groups/delete', ['POST']],
  ['/api/settings/redact-rules', ['POST']],
  ['/api/plugins/add', ['POST']],
  ['/api/plugins/off', ['POST']],
  ['/api/plugins/remove', ['POST']],
]);

// M-Aigent embeds Magpie for model management; its Agents page is not
// used here, so the native UI is served without that nav entry. The
// self-update pill is hidden too: an embedded Magpie must never replace
// its own binary and restart outside M-Aigent's runtime management
// (that left the proxy pointing at a dead random port). Embedded
// upgrades ship with M-Aigent; the proxy also refuses update APIs. Magpie
// itself supports hiding nav pages (localStorage magpie.navHidden, read
// by navHides/start.js, which then opens Providers first); seed that
// before app.js runs, plus CSS so the entry never flashes, plus a
// MutationObserver fallback for deep links (?view=agents) that land on
// the Agents page anyway. Only the nav buttons are hidden, nothing else
// mentioning agents.
const HIDE_AGENTS_MARKER = 'data-m-aigent="hide-magpie-agents"';
const HIDE_AGENTS_SNIPPET = `<style ${HIDE_AGENTS_MARKER}>#nav button[data-view="agents"],#ptabs button[data-ptab="agents"],#update,#updateHide{display:none!important}</style><script ${HIDE_AGENTS_MARKER}>(function(){try{var k="magpie.navHidden",v=[];try{v=JSON.parse(localStorage.getItem(k)||"[]")}catch(e){}if(!Array.isArray(v))v=[];if(v.indexOf("agents")<0){v.push("agents");localStorage.setItem(k,JSON.stringify(v))}if(localStorage.getItem("magpie.lastView")==="agents")localStorage.setItem("magpie.lastView","providers")}catch(e){}var switched=false;function fix(){var u=document.getElementById("update");if(u&&!u.hidden)u.hidden=true;var uh=document.getElementById("updateHide");if(uh&&!uh.hidden)uh.hidden=true;var b=document.querySelector('#nav button[data-view="agents"]');if(b&&!b.hidden)b.hidden=true;var p=document.querySelector('#ptabs button[data-ptab="agents"]');if(p&&!p.hidden)p.hidden=true;if(!switched&&b&&b.classList.contains("on")){var t=document.querySelector('#nav button[data-view="providers"]');if(t){switched=true;t.click()}}}document.addEventListener("DOMContentLoaded",function(){fix();try{new MutationObserver(fix).observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:["class","hidden"]})}catch(e){}setTimeout(fix,500);setTimeout(fix,2000)})})();</script>`;

export function injectMagpieUiTweaks(html) {
  if (typeof html !== 'string' || html.includes(HIDE_AGENTS_MARKER)) return html;
  if (html.includes('</head>')) return html.replace('</head>', `${HIDE_AGENTS_SNIPPET}</head>`);
  if (html.includes('</body>')) return html.replace('</body>', `${HIDE_AGENTS_SNIPPET}</body>`);
  return html + HIDE_AGENTS_SNIPPET;
}

// Self-update / self-restart write APIs refused in embedded mode.
// /api/update/using is only page-presence reporting and stays allowed.
const EMBEDDED_BLOCKED_WRITES = new Set([
  '/api/update/install',
  '/api/update/check',
  '/api/restart',
  '/api/gateway/restart',
]);
export function isEmbeddedBlockedWrite(method, upstreamPath) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return false;
  return EMBEDDED_BLOCKED_WRITES.has(String(upstreamPath).split('?')[0]);
}
export const EMBEDDED_UPDATE_MESSAGE =
  '内嵌版 Magpie 由 M-Aigent 统一升级，不能在 Magpie 里自更新。请升级 M-Aigent 后重启。';

// The routing page is an iframe navigation; when the proxy cannot
// serve it yet (e.g. MAGPIE_DATA_BUSY while the old service still
// holds the data directory) a bare JSON error leaves the user with
// no way forward and no recovery. Page navigations get a short
// auto-refreshing waiting page instead; API/JSON callers keep the
// exact JSON error contract.
export function isPageNavigation(request) {
  if (!['GET', 'HEAD'].includes(request?.method)) return false;
  return String(request?.headers?.accept ?? '').includes('text/html');
}

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/gu, (char) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );

export function magpieWaitingPage(code, message = null) {
  const detail =
    code === 'MAGPIE_DATA_BUSY'
      ? '旧服务还没退出，正在等它释放数据目录，释放后会自动恢复。'
      : '内置 Magpie 正在启动或恢复，稍等会自动刷新。';
  // 3.7.4: a live lock holder is named (pid / start time / command)
  // instead of an anonymous busy error nobody can act on.
  const holder =
    code === 'MAGPIE_DATA_BUSY' && typeof message === 'string' && message
      ? `<p>${escapeHtml(message)}</p>`
      : '';
  return (
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta http-equiv="refresh" content="3"><title>路由页等待中</title></head>' +
    '<body style="font-family:system-ui,sans-serif;padding:24px;line-height:1.6;color:#333">' +
    '<h2 style="font-size:18px">路由页暂时打不开</h2>' +
    `<p>${detail}</p>` +
    holder +
    '<p>本页每 3 秒自动刷新；一直不恢复的话，去首页停掉服务再重新开启。</p>' +
    '</body></html>'
  );
}

function sendProxyError(request, response, status, code, message, details = null) {
  if (response.writableEnded) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  request.resume?.();
  if (isPageNavigation(request)) {
    const body = Buffer.from(magpieWaitingPage(code, message), 'utf8');
    response.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': String(body.length),
    });
    response.end(request.method === 'HEAD' ? undefined : body);
    return;
  }
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(
    JSON.stringify({ error: message, code, ...(details ? { details } : {}) }),
  );
}

const lockedDirectories = new Set();
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const failure = (status, code, message) => new AppError(status, code, message);
const changed = () => failure(409, 'MAGPIE_START_CHANGED', '内置 Magpie 操作已取消。');
const stopped = () => failure(499, 'MODEL_STREAM_STOPPED', '已停止生成。');
// 3.7.4: a busy error must name the live holder (pid, plus start
// time / command when known) so a stuck routing page is diagnosable
// instead of an anonymous MAGPIE_DATA_BUSY. Never invent a holder:
// with no verified record the message stays generic.
function holderDetails(holder) {
  if (!record(holder) || !Number.isSafeInteger(holder.pid) || holder.pid < 1) return null;
  const command =
    sanitizeUpstreamMessage(
      String(holder.command ?? holder.cmdline ?? '').replace(/\0/gu, ' '),
    )?.slice(0, 200) ?? null;
  return {
    ownerPid: holder.pid,
    ownerStartTicks: Number.isSafeInteger(holder.startTicks) ? holder.startTicks : null,
    ownerStartedAt:
      typeof holder.startedAt === 'string' && holder.startedAt ? holder.startedAt : null,
    ownerCommand: command,
    childPid:
      Number.isSafeInteger(holder.childPid) && holder.childPid > 0 ? holder.childPid : null,
  };
}

const dataBusy = (holder = null) => {
  const details = holderDetails(holder);
  if (!details)
    return failure(409, 'MAGPIE_DATA_BUSY', '内置 Magpie 数据目录正在使用。');
  const parts = [`pid=${details.ownerPid}`];
  if (details.ownerStartedAt) parts.push(`启动于 ${details.ownerStartedAt}`);
  else if (details.ownerStartTicks !== null)
    parts.push(`startTicks=${details.ownerStartTicks}`);
  if (details.ownerCommand) parts.push(`命令 ${details.ownerCommand}`);
  if (details.childPid) parts.push(`Magpie 子进程 pid=${details.childPid}`);
  return new AppError(
    409,
    'MAGPIE_DATA_BUSY',
    `内置 Magpie 数据目录正在使用（持有者 ${parts.join('，')}）。`,
    details,
  );
};
const validTimeout = (value) =>
  Number.isSafeInteger(value) && value >= 1 && value <= MAX_TIMEOUT_MS;

// Upstream management errors are plain {error:"..."} with no code (gui fail()).
// Surface a readable reason, but strip anything key-shaped first.
export function sanitizeUpstreamMessage(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, '<redacted>')
    .replace(/\bBearer\s+\S+/giu, 'Bearer <redacted>')
    .replace(/https?:\/\/[^\s"'<>]+/giu, (url) => {
      try {
        const parsed = new URL(url);
        return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
      } catch {
        return '<url>';
      }
    })
    .replace(/\b[A-Za-z0-9_-]{40,}\b/gu, '<redacted>')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 300);
  return cleaned || null;
}

// Last lines of child output, sanitized, for logs/status. A single
// last line often hides the actual Go panic/error above it.
function outputTailLines(run, maxLines = 8) {
  const lines = (run?.outputTail ?? '')
    .split('\n')
    .map((line) => sanitizeUpstreamMessage(line))
    .filter(Boolean);
  return lines.slice(-maxLines);
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

async function privateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw failure(500, 'MAGPIE_DATA_INVALID', '内置 Magpie 数据目录不是普通目录。');
  return realpath(directory);
}

// A zombie still answers kill(pid, 0): an orphaned Magpie killed during
// reclaim can linger as a zombie when its new parent never wait()s it
// (Android app process), which used to read as "alive" forever and pin
// the data directory in MAGPIE_DATA_BUSY. /proc state Z/X is dead.
// startTicks (field 22) identifies a pid incarnation, so a reused pid
// is never mistaken for the lock owner.
async function processInfo(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return { alive: true, startTicks: null, cmdline: '' };
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error?.code === 'ESRCH') return { alive: false, startTicks: null, cmdline: '' };
  }
  let startTicks = null;
  let cmdline = '';
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
    if (fields[0] === 'Z' || fields[0] === 'X' || fields[0] === 'x')
      return { alive: false, startTicks: null, cmdline: '' };
    const ticks = Number(fields[19]);
    if (Number.isSafeInteger(ticks) && ticks > 0) startTicks = ticks;
  } catch {}
  try {
    cmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8');
  } catch {}
  return { alive: true, startTicks, cmdline };
}

// Same pid, different incarnation (startTicks differ) is a reused pid.
function sameIncarnation(info, startTicks) {
  if (!info.alive) return false;
  if (!Number.isSafeInteger(startTicks) || info.startTicks === null) return true;
  return info.startTicks === startTicks;
}

const SERVER_CMDLINE = /com\.maigent\.host|server\.mjs|launcher\.mjs|apps[/\\]server[/\\]/;

async function readLockFile(filename) {
  // Returns { owner } for a valid record, { corrupt: true, mtimeMs }
  // for an unreadable/half-written file, or null when absent.
  let stat;
  try {
    stat = await lstat(filename);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096)
    return { corrupt: true, mtimeMs: stat.mtimeMs, size: stat.size };
  try {
    const owner = JSON.parse(await readFile(filename, 'utf8'));
    if (!record(owner) || typeof owner.token !== 'string' || !Number.isSafeInteger(owner.pid))
      return { corrupt: true, mtimeMs: stat.mtimeMs, size: stat.size };
    return { owner, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return { corrupt: true, mtimeMs: stat.mtimeMs, size: stat.size };
  }
}

// A lock creator writes its owner record right after the wx create
// (atomically, via rename), so a corrupt file is either that brief
// window or a crash mid-write. Give a fresh file a short grace period
// to become valid; an old corrupt file is stale and reclaimable
// instead of pinning the directory busy forever.
async function settledLockFile(filename) {
  let result = await readLockFile(filename);
  // 3.7.4: on a loaded phone the creator's wx-create -> record-write
  // window can pass the old 2s grace, and deleting that fresh file
  // stole a live lock (two Magpies on one data directory). Wait
  // while the file is still fresh (mtime keeps moving as the record
  // lands), bounded so a crashed creator still reclaims: an old,
  // unchanged corrupt file is stale.
  const deadline = Date.now() + 10_000;
  while (result?.corrupt && Date.now() - result.mtimeMs < 3000 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    result = await readLockFile(filename);
  }
  return result;
}

// Unlink only the exact record that was judged stale. Between the
// judgement and the unlink the old owner may have released and a
// fresh owner created its lock; deleting by name alone would steal
// that live lock. A changed record is a live holder: busy, named.
async function unlinkLockIfUnchanged(filename, expected) {
  const current = await readLockFile(filename);
  if (!current) return true;
  const same =
    expected?.owner && current.owner
      ? current.owner.token === expected.owner.token &&
        current.owner.pid === expected.owner.pid
      : Boolean(expected?.corrupt && current.corrupt) &&
        current.mtimeMs === expected.mtimeMs &&
        current.size === expected.size;
  if (!same) throw dataBusy(current.owner ?? null);
  await unlink(filename).catch(() => {});
  return true;
}

async function writeLockFile(filename, owner) {
  // Temp + rename: a kill mid-write leaves the old or the new complete
  // record, never a truncated one.
  const temporary = `${filename}.${owner.token}.tmp`;
  const handle = await open(temporary, 'w', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(owner)}\n`);
  } finally {
    await handle.close();
  }
  await rename(temporary, filename);
}

// 3.7.4: write the complete owner record through the wx handle
// itself. The old empty-file-then-rename left a window where the
// lock looked corrupt; under load that window outlived the reclaim
// grace and a second instance deleted a live lock.
async function createLockFile(filename, owner) {
  const handle = await open(filename, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(owner)}\n`);
  } finally {
    await handle.close();
  }
}

async function selfOwnerRecord(token) {
  const self = await processInfo(process.pid);
  return {
    pid: process.pid,
    token,
    startTicks: self.startTicks,
    startedAt: new Date().toISOString(),
    command:
      sanitizeUpstreamMessage(self.cmdline.replace(/\0/gu, ' '))?.slice(0, 200) ?? null,
    childPid: null,
    childStartTicks: null,
  };
}

// Kill an orphaned Magpie child of a dead owner. Verify identity first
// (cmdline or startTicks) so a reused pid is never signalled; a zombie
// child is already dead and needs nothing.
async function reclaimOrphanChild(owner) {
  const childPid = owner?.childPid;
  if (!Number.isSafeInteger(childPid) || childPid < 1) return;
  let info = await processInfo(childPid);
  if (!info.alive) return;
  const ticksMatch =
    Number.isSafeInteger(owner.childStartTicks) &&
    info.startTicks !== null &&
    info.startTicks === owner.childStartTicks;
  const ticksMismatch =
    Number.isSafeInteger(owner.childStartTicks) &&
    info.startTicks !== null &&
    info.startTicks !== owner.childStartTicks;
  // Segment-anchored: a bare /magpie/ substring also matches
  // unrelated processes whose path merely contains "magpie"
  // (e.g. a temp dir), and those must never be signalled.
  const isMagpie =
    /(?:^|[\s/\0\\])magpie(?:[-\s\0.]|$)|(?:^|[\s/\0\\])linker64(?:[\s\0]|$)/.test(
      info.cmdline,
    ) || ticksMatch;
  if (!isMagpie) {
    // A readable non-Magpie cmdline, or a startTicks mismatch, proves
    // the pid was reused: never signal it, the orphan is gone.
    if (info.cmdline || ticksMismatch) return;
    // 3.7.4: alive but unverifiable (no cmdline, no tick proof).
    // The old code silently proceeded and started a second Magpie
    // on the same data directory. Report busy naming the child pid
    // instead — never signal an unverified pid, never double-start.
    throw dataBusy({
      pid: childPid,
      startTicks: info.startTicks,
      command: null,
      childPid: null,
    });
  }
  console.error(
    `[magpie] 回收孤儿 Magpie 进程 pid=${childPid}（旧服务进程已退出，锁被占用）`,
  );
  try { process.kill(childPid, 'SIGTERM'); } catch {}
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    info = await processInfo(childPid);
    if (!info.alive) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try { process.kill(childPid, 'SIGKILL'); } catch {}
  const killDeadline = Date.now() + 1000;
  while (Date.now() < killDeadline) {
    info = await processInfo(childPid);
    if (!info.alive) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw dataBusy({ pid: childPid, startTicks: info.startTicks, cmdline: info.cmdline });
}

// Is this lock record's owner still the live server holding the data
// directory? Dead/zombie owner, our own pid left over from a previous
// incarnation, a reused pid (startTicks mismatch, or a legacy record
// whose pid now runs something that is not this server) are all stale.
async function inspectLockOwner(owner) {
  if (owner.pid === process.pid) return { alive: false, info: null };
  const info = await processInfo(owner.pid);
  if (!info.alive) return { alive: false, info };
  if (!sameIncarnation(info, owner.startTicks)) return { alive: false, info };
  // 3.7.4: a readable cmdline that is not this server proves pid
  // reuse whenever the incarnation cannot be tick-verified (legacy
  // record, or /proc stat unreadable for the new owner). A matching
  // startTicks still wins: that is the recorded incarnation even
  // under an unexpected command name.
  const tickVerified =
    Number.isSafeInteger(owner.startTicks) &&
    info.startTicks !== null &&
    info.startTicks === owner.startTicks;
  if (!tickVerified && info.cmdline && !SERVER_CMDLINE.test(info.cmdline))
    return { alive: false, info };
  return { alive: true, info };
}

async function lockOwnerAlive(owner) {
  return (await inspectLockOwner(owner)).alive;
}

// Holder record for a busy error: the lock record enriched with the
// live process's actual cmdline / startTicks when readable.
function liveHolder(owner, info) {
  return {
    ...owner,
    startTicks: info?.startTicks ?? owner.startTicks ?? null,
    command: info?.cmdline ? info.cmdline : (owner.command ?? null),
  };
}

// Serialize stale-owner recovery with a reclaim gate. The gate record
// carries its holder so a gate left behind by a killed process (or a
// legacy empty gate) is itself reclaimable instead of busy forever.
async function acquireReclaimGate(reclaimName) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const token = randomBytes(24).toString('hex');
    try {
      await createLockFile(reclaimName, await selfOwnerRecord(token));
      return async () => {
        const current = await readLockFile(reclaimName);
        if (current?.owner?.token === token) await unlink(reclaimName).catch(() => {});
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    const existing = await settledLockFile(reclaimName);
    if (!existing) continue;
    if (existing.owner) {
      const inspected = await inspectLockOwner(existing.owner);
      if (inspected.alive) throw dataBusy(liveHolder(existing.owner, inspected.info));
    }
    // Stale gate: dead/reused holder or old corrupt record. Unlink
    // only that exact record — a fresh gate created meanwhile is a
    // live holder, not ours to delete (3.7.4 race).
    try {
      await unlinkLockIfUnchanged(reclaimName, existing);
    } catch (error) {
      if (error?.code === 'MAGPIE_DATA_BUSY') continue;
      throw error;
    }
  }
  throw dataBusy();
}

// Force-takeover of a live lock owner (3.3.9). On Android the host
// stops the old :node service and starts a fresh one; if the old
// process does not actually exit (stopService is async and the host
// only slept 1.2s), the new service owns 4173 while the leftover old
// process keeps the Magpie lock judged "alive" forever and the
// routing page waits unbounded. After a grace period of continuous
// DATA_BUSY in a process that is still alive (a duplicate that lost
// the port bind exits/shuts down long before), the owner is a
// leftover: verify identity (same incarnation + server cmdline, or
// matching startTicks) and terminate it, then reclaim as stale.
// Never signal our own pid or an unverifiable/reused pid.
async function terminateLockOwner(owner) {
  if (owner.pid === process.pid) return false;
  const info = await processInfo(owner.pid);
  if (!info.alive) return true;
  if (!sameIncarnation(info, owner.startTicks)) return true;
  const verified =
    SERVER_CMDLINE.test(info.cmdline) ||
    (Number.isSafeInteger(owner.startTicks) &&
      info.startTicks !== null &&
      info.startTicks === owner.startTicks);
  if (!verified) return false;
  console.error(
    `[magpie] 旧服务进程 pid=${owner.pid} 长时间占用数据目录未退出，回收后接管`,
  );
  try { process.kill(owner.pid, 'SIGTERM'); } catch {}
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (!(await processInfo(owner.pid)).alive) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  try { process.kill(owner.pid, 'SIGKILL'); } catch {}
  const killDeadline = Date.now() + 1000;
  while (Date.now() < killDeadline) {
    if (!(await processInfo(owner.pid)).alive) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

// wx is the cross-process gate; the canonical-path set also covers multiple
// instances in one server. A separate wx gate serializes stale-owner recovery.
// 3.7.4: dead/zombie/reused-pid holders are reclaimed automatically; a
// live holder is never stolen (outside the Android leftover takeover
// after its grace period) and the busy error names it.
async function lockDirectory(directory, forceTakeover = false) {
  const filename = path.join(directory, '.magpie-runtime.lock');
  if (lockedDirectories.has(directory)) {
    // Same-process second instance: name the holder from its record.
    const existing = await readLockFile(filename).catch(() => null);
    throw dataBusy(existing?.owner ?? { pid: process.pid });
  }
  lockedDirectories.add(directory);
  const token = randomBytes(24).toString('hex');
  try {
    const owner = await selfOwnerRecord(token);
    try {
      await createLockFile(filename, owner);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const releaseGate = await acquireReclaimGate(`${filename}.reclaim`);
      try {
        const existing = await settledLockFile(filename);
        if (existing?.owner) {
          const inspected = await inspectLockOwner(existing.owner);
          if (inspected.alive) {
            if (!forceTakeover || !(await terminateLockOwner(existing.owner)))
              throw dataBusy(liveHolder(existing.owner, inspected.info));
            // Takeover killed the holder; re-verify it is really
            // gone before touching its record or child.
            const after = await inspectLockOwner(existing.owner);
            if (after.alive)
              throw dataBusy(liveHolder(existing.owner, after.info));
          }
          await reclaimOrphanChild(existing.owner);
        } else if (existing?.corrupt) {
          console.error('[magpie] 回收损坏的 Magpie 锁文件（旧进程写入中途退出）');
        }
        // Delete only the exact stale record judged above; a fresh
        // owner's lock created meanwhile must survive (busy, named).
        if (existing) await unlinkLockIfUnchanged(filename, existing);
        await createLockFile(filename, owner);
      } catch (caught) {
        if (caught?.code === 'EEXIST') {
          const current = await readLockFile(filename).catch(() => null);
          throw dataBusy(current?.owner ?? null);
        }
        throw caught;
      } finally {
        await releaseGate();
      }
    }
    const update = async (childPid) => {
      owner.childPid = childPid;
      owner.childStartTicks = childPid
        ? (await processInfo(childPid)).startTicks
        : null;
      await writeLockFile(filename, owner);
    };
    let released = false;
    return {
      owner,
      update,
      async release() {
        if (released) return;
        released = true;
        try {
          const current = await readLockFile(filename);
          if (current?.owner?.token === token) await unlink(filename);
        } finally {
          lockedDirectories.delete(directory);
        }
      },
    };
  } catch (error) {
    lockedDirectories.delete(directory);
    throw error;
  }
}

function requestOptions(options, gateway = false) {
  if (
    !record(options) ||
    Object.keys(options).some((key) => !['method', 'body', 'timeoutMs', 'signal'].includes(key))
  )
    throw failure(400, 'MAGPIE_INVALID_REQUEST', '内置 Magpie 请求参数无效。');
  if (
    options.signal !== undefined &&
    (typeof options.signal?.addEventListener !== 'function' ||
      typeof options.signal?.removeEventListener !== 'function')
  )
    throw failure(400, 'MAGPIE_INVALID_REQUEST', '内置 Magpie 请求参数无效。');
  const method = options.method ?? 'GET';
  if (!['GET', 'POST'].includes(method))
    throw failure(400, 'MAGPIE_INVALID_METHOD', '内置 Magpie 请求方法无效。');
  if (options.timeoutMs !== undefined && !validTimeout(options.timeoutMs))
    throw failure(400, 'MAGPIE_INVALID_TIMEOUT', '内置 Magpie 请求时限无效。');
  let body;
  if (options.body !== undefined) {
    if (method !== 'POST' || !record(options.body))
      throw failure(400, 'MAGPIE_INVALID_BODY', '内置 Magpie 请求正文无效。');
    try {
      body = JSON.stringify(options.body);
    } catch {
      throw failure(400, 'MAGPIE_INVALID_BODY', '内置 Magpie 请求正文无效。');
    }
    if (typeof body !== 'string')
      throw failure(400, 'MAGPIE_INVALID_BODY', '内置 Magpie 请求正文无效。');
    if (Buffer.byteLength(body) > (gateway ? MAX_GATEWAY_REQUEST_BYTES : MAX_REQUEST_BYTES))
      throw failure(413, 'MAGPIE_REQUEST_TOO_LARGE', '内置 Magpie 请求超过大小限制。');
  }
  return { method, body, timeoutMs: options.timeoutMs, signal: options.signal };
}

function gatewayPath(requestPath, periodOverride, tzOverride) {
  if (
    typeof requestPath !== 'string' ||
    requestPath.length > 1024 ||
    CONTROL.test(requestPath) ||
    requestPath.includes('#')
  )
    throw failure(400, 'MAGPIE_INVALID_PATH', '内置 Magpie 网关路径无效。');
  if (requestPath === '/v1/chat/completions' || requestPath === '/v1/responses') {
    if (periodOverride !== undefined || tzOverride !== undefined)
      throw failure(400, 'MAGPIE_INVALID_QUERY', '内置 Magpie 网关查询参数无效。');
    return requestPath;
  }
  if (requestPath === '/v1/models') {
    if (periodOverride !== undefined || tzOverride !== undefined)
      throw failure(400, 'MAGPIE_INVALID_QUERY', '内置 Magpie 网关查询参数无效。');
    return requestPath;
  }
  const [pathname, rawQuery = '', extra] = requestPath.split('?');
  if (pathname !== '/v1/magpie/usage' || extra !== undefined)
    throw failure(400, 'MAGPIE_INVALID_PATH', '内置 Magpie 网关路径无效。');
  const query = new URLSearchParams(rawQuery);
  if (
    [...query.keys()].some((key) => !['period', 'tz'].includes(key)) ||
    query.getAll('period').length > 1 ||
    query.getAll('tz').length > 1
  )
    throw failure(400, 'MAGPIE_INVALID_QUERY', '内置 Magpie 用量查询参数无效。');
  const period = periodOverride ?? query.get('period') ?? 'today';
  const tz = tzOverride ?? query.get('tz') ?? 'UTC';
  if (
    (periodOverride !== undefined &&
      query.has('period') &&
      query.get('period') !== periodOverride) ||
    (tzOverride !== undefined && query.has('tz') && query.get('tz') !== tzOverride) ||
    !['today', '7d', '30d'].includes(period) ||
    tz.length < 1 ||
    tz.length > 80 ||
    CONTROL.test(tz)
  )
    throw failure(400, 'MAGPIE_INVALID_QUERY', '内置 Magpie 用量查询参数无效。');
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
  } catch {
    throw failure(400, 'MAGPIE_INVALID_QUERY', '内置 Magpie 用量查询参数无效。');
  }
  return `${pathname}?${new URLSearchParams({ period, tz })}`;
}

export class EmbeddedMagpieRuntime {
  #binaryPath;
  #dataDirectory;
  #startupTimeoutMs;
  #stopTimeoutMs;
  #timeoutMs;
  #run = null;
  #state = 'stopped';
  #error = null;
  #closed = false;
  #tail = Promise.resolve();
  #latestIntent = null;
  #startPromise = null;
  #stopPromise = null;
  #closePromise = null;
  #starts = new Set();
  #desired = false;
  #restartAttempts = 0;
  #busyAttempts = 0;
  #busySince = null;
  #busyTakeoverMs;
  // Lock kept when dispose could not verify the Magpie child died
  // (3.7.4): releasing it would let a second Magpie onto the same
  // data directory. The next start re-checks the child and only
  // then releases / reclaims.
  #heldLock = null;
  #restartTimer = null;
  #stableTimer = null;
  #maxRestarts;
  #restartBaseDelayMs;

  constructor(options = {}) {
    if (!record(options))
      throw failure(500, 'MAGPIE_INVALID_RUNTIME_OPTIONS', '内置 Magpie 运行参数无效。');
    const {
      binaryPath = DEFAULT_BINARY_PATH,
      dataDirectory = path.join(PROJECT_ROOT, '.data', 'magpie'),
      startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
      stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
      timeoutMs = DEFAULT_TIMEOUT_MS,
      maxRestarts = 5,
      restartBaseDelayMs = 500,
      // Continuous DATA_BUSY after this long => terminate the
      // leftover lock owner and take over (see terminateLockOwner).
      // Default on only for the Android embedded host, where a
      // second live owner can only be a leftover old service;
      // desktop/multi-instance use keeps waiting. 0 disables.
      busyTakeoverMs = process.env.MAIGENT_EMBEDDED_ANDROID === '1' ? 45_000 : 0,
    } = options;
    if (
      [startupTimeoutMs, stopTimeoutMs, timeoutMs].some((value) => !validTimeout(value)) ||
      typeof binaryPath !== 'string' ||
      !binaryPath ||
      CONTROL.test(binaryPath) ||
      typeof dataDirectory !== 'string' ||
      !dataDirectory ||
      CONTROL.test(dataDirectory) ||
      !Number.isSafeInteger(maxRestarts) ||
      maxRestarts < 0 ||
      maxRestarts > 20 ||
      !validTimeout(restartBaseDelayMs) ||
      !Number.isSafeInteger(busyTakeoverMs) ||
      busyTakeoverMs < 0 ||
      busyTakeoverMs > MAX_TIMEOUT_MS
    )
      throw failure(500, 'MAGPIE_INVALID_RUNTIME_OPTIONS', '内置 Magpie 运行参数无效。');
    this.#binaryPath = path.resolve(binaryPath);
    this.#dataDirectory = path.resolve(dataDirectory);
    this.#startupTimeoutMs = startupTimeoutMs;
    this.#stopTimeoutMs = stopTimeoutMs;
    this.#timeoutMs = timeoutMs;
    this.#maxRestarts = maxRestarts;
    this.#restartBaseDelayMs = restartBaseDelayMs;
    this.#busyTakeoverMs = busyTakeoverMs;
  }

  status() {
    const run = this.#run;
    const visible = run && !run.exited && ['starting', 'running', 'stopping'].includes(this.#state);
    return {
      mode: 'embedded',
      state: this.#state,
      pid: visible ? (run.child?.pid ?? null) : null,
      address: visible && run.gatewayPort ? `http://127.0.0.1:${run.gatewayPort}` : null,
      webAddress: visible && run.webPort ? `http://127.0.0.1:${run.webPort}` : null,
      version: visible ? run.version : null,
      restartAttempts: this.#restartAttempts,
      error: this.#error ? { ...this.#error } : null,
    };
  }

  initialize() {
    return this.start();
  }

  // Every generation has its own child, lock and cancellation set. A stop
  // cancels immediately, then joins startup cleanup before a later start runs.
  start() {
    return this.#startIntent(false);
  }

  #startIntent(auto) {
    if (this.#closed)
      return Promise.reject(failure(503, 'MAGPIE_RUNTIME_CLOSED', '内置 Magpie 运行时已关闭。'));
    this.#desired = true;
    if (!auto) {
      this.#restartAttempts = 0;
      this.#busyAttempts = 0;
      this.#clearRestartTimer();
    }
    if (this.#latestIntent === 'start' && this.#startPromise) return this.#startPromise;
    if (this.#state === 'running' && this.#latestIntent !== 'stop')
      return Promise.resolve(this.status());
    const token = { cancelled: false };
    this.#starts.add(token);
    const promise = this.#tail
      .then(() => this.#start(token))
      .finally(() => {
        this.#starts.delete(token);
        if (this.#startPromise === promise) this.#startPromise = null;
      });
    this.#latestIntent = 'start';
    this.#startPromise = promise;
    this.#tail = promise.catch(() => {});
    return promise;
  }

  // Self-heal entry point: if Magpie was meant to be running (started
  // once, not explicitly stopped) but its child died — self-update
  // restart, crash, kill — bring it back on fresh random ports with a
  // fresh web cookie instead of reporting MAGPIE_NOT_RUNNING forever.
  async ensureRunning() {
    if (this.#closed) throw failure(503, 'MAGPIE_RUNTIME_CLOSED', '内置 Magpie 运行时已关闭。');
    if (this.#state === 'running' && this.#run && !this.#run.exited) return this.status();
    if (!this.#desired) throw failure(409, 'MAGPIE_NOT_RUNNING', '内置 Magpie 尚未运行。');
    this.#clearRestartTimer();
    return this.#startIntent(true);
  }

  // A request can race the child's death: state still says running but
  // the socket is dead. Dispose that generation and start a fresh one.
  async #recover(run) {
    if (!this.#desired || this.#closed) return false;
    this.#clearRestartTimer();
    if (this.#run === run && !run.exited) {
      this.#state = 'failed';
      this.#error = { code: 'MAGPIE_EXITED', message: '内置 Magpie 进程已退出。' };
      await this.#dispose(run).catch(() => {});
    }
    try {
      await this.#startIntent(true);
      return true;
    } catch (error) {
      // DATA_BUSY already scheduled its own unbounded busy retry in
      // #start; it must not also consume the capped restart budget.
      if (error?.code !== 'MAGPIE_DATA_BUSY') this.#scheduleRestart();
      return false;
    }
  }

  #clearRestartTimer() {
    if (this.#restartTimer) clearTimeout(this.#restartTimer);
    this.#restartTimer = null;
  }

  #scheduleRestart() {
    if (!this.#desired || this.#closed || this.#restartTimer) return;
    if (this.#restartAttempts >= this.#maxRestarts) return;
    const delay = Math.min(10_000, this.#restartBaseDelayMs * 2 ** this.#restartAttempts);
    this.#restartAttempts += 1;
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      if (!this.#desired || this.#closed) return;
      this.#startIntent(true).catch((error) => {
        if (error?.code !== 'MAGPIE_DATA_BUSY') this.#scheduleRestart();
      });
    }, delay);
    this.#restartTimer.unref?.();
  }

  // MAGPIE_DATA_BUSY means a live process still holds the data
  // directory — after a pull-build/restart that is usually the old
  // Node service that has not exited yet. That is a wait, not a
  // failure: retry with capped backoff for as long as it takes and
  // never consume the capped restart budget, so the runtime takes
  // over by itself once the old process releases the directory
  // instead of parking in `failed` until someone reloads a page.
  #scheduleBusyRetry() {
    if (!this.#desired || this.#closed || this.#restartTimer) return;
    const delay = Math.min(10_000, this.#restartBaseDelayMs * 2 ** Math.min(this.#busyAttempts, 10));
    this.#busyAttempts += 1;
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      if (!this.#desired || this.#closed) return;
      this.#startIntent(true).catch((error) => {
        // Still busy: #start scheduled the next busy retry. A
        // different failure falls back to the capped restart path.
        if (error?.code !== 'MAGPIE_DATA_BUSY') this.#scheduleRestart();
      });
    }, delay);
    this.#restartTimer.unref?.();
  }

  #assertCurrent(run) {
    if (this.#closed || run.token.cancelled || run !== this.#run) throw changed();
    if (run.exited || run.spawnError) {
      const tail = sanitizeUpstreamMessage(
        run.spawnErrorMessage ?? run.outputTail?.trim().split('\n').at(-1),
      );
      throw failure(
        503,
        'MAGPIE_EXITED',
        `内置 Magpie 进程已退出（退出码 ${run.exitCode ?? '?'}）${tail ? `：${tail}` : '。'}`,
      );
    }
  }

  async #start(token) {
    if (token.cancelled || this.#closed) throw changed();
    if (this.#run) await this.#dispose(this.#run);
    if (token.cancelled || this.#closed) throw changed();
    const run = {
      token,
      child: null,
      lock: null,
      cookie: null,
      version: null,
      gatewayPort: null,
      webPort: null,
      pending: new Set(),
      exited: false,
      spawnError: false,
      stopping: false,
      disposal: null,
    };
    this.#run = run;
    this.#state = 'starting';
    this.#error = null;
    try {
      const data = await privateDirectory(this.#dataDirectory);
      this.#assertCurrent(run);
      const forceTakeover =
        this.#busyTakeoverMs > 0 &&
        this.#busySince !== null &&
        Date.now() - this.#busySince >= this.#busyTakeoverMs;
      if (this.#heldLock) {
        const heldChildPid = this.#heldLock.owner?.childPid;
        const heldInfo = Number.isSafeInteger(heldChildPid)
          ? await processInfo(heldChildPid)
          : { alive: false, startTicks: null, cmdline: '' };
        const heldTicks = this.#heldLock.owner?.childStartTicks;
        const sameChild =
          heldInfo.alive &&
          (!Number.isSafeInteger(heldTicks) ||
            heldInfo.startTicks === null ||
            heldInfo.startTicks === heldTicks);
        if (sameChild)
          throw dataBusy({
            pid: heldChildPid,
            startTicks: heldInfo.startTicks,
            cmdline: heldInfo.cmdline,
          });
        // Child verified dead (or pid reused): release the held
        // lock, then acquire fresh below.
        await this.#heldLock.release().catch(() => {});
        this.#heldLock = null;
      }
      run.lock = await lockDirectory(data, forceTakeover);
      this.#assertCurrent(run);
      const stat = await lstat(this.#binaryPath).catch(() => null);
      if (!stat?.isFile() || stat.isSymbolicLink())
        throw failure(
          503,
          'MAGPIE_BINARY_MISSING',
          '内置 Magpie 尚未构建，请先运行 npm run build:magpie。',
        );
      run.gatewayPort = await freePort();
      do {
        run.webPort = await freePort();
      } while (run.webPort === run.gatewayPort);
      const config = await privateDirectory(path.join(data, 'config'));
      const cache = await privateDirectory(path.join(data, 'cache'));
      const state = await privateDirectory(path.join(data, 'state'));
      const runtime = await privateDirectory(path.join(data, 'runtime'));
      const tmp = await privateDirectory(path.join(data, 'tmp'));
      this.#assertCurrent(run);
      const webKey = randomBytes(24).toString('hex');
      // Android W^X also blocks Magpie exec'ing its downloaded
      // plugin Bun from the data dir ("bun add ... permission
      // denied"). Route it through the APK's nativeLibraryDir
      // wrapper (libbunwrap.so) which re-execs Bun via linker64;
      // prepareMagpieBunEnv pre-downloads Bun when missing, since
      // $MAGPIE_BUN set means Magpie skips its own download.
      const bunEnv =
        process.env.MAIGENT_MAGPIE_LINKER === '1' && process.env.MAIGENT_BUN_WRAPPER
          ? await prepareMagpieBunEnv({
              cacheDirectory: cache,
              wrapperPath: process.env.MAIGENT_BUN_WRAPPER,
            })
          : {};
      this.#assertCurrent(run);
      const env = {
        ...bunEnv,
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: data,
        USERPROFILE: data,
        XDG_CONFIG_HOME: config,
        XDG_CACHE_HOME: cache,
        XDG_STATE_HOME: state,
        XDG_RUNTIME_DIR: runtime,
        TMPDIR: tmp,
        MAGPIE_ADDR: `127.0.0.1:${run.gatewayPort}`,
        MAGPIE_WEB_KEY: webKey,
        // Full Magpie: account discovery stays on. Isolation comes from the
        // private HOME/XDG dirs above, so discovery only ever sees sign-ins
        // created inside this data directory, never the user's external
        // Magpie configuration.
        DO_NOT_TRACK: '1',
        NO_COLOR: '1',
        // Android has no /etc/ssl/certs; Go x509 needs the system CA
        // store pointed out or every provider TLS call fails.
        ...(process.env.MAIGENT_EMBEDDED_ANDROID === '1'
          ? { SSL_CERT_DIR: '/system/etc/security/cacerts' }
          : {}),
        // Opt-in: environments that can only reach the internet through a
        // proxy (e.g. a sandboxed VM) set MAIGENT_MAGPIE_PROXY_FROM_ENV=1 to
        // pass the standard proxy vars to Magpie. Off by default.
        ...(process.env.MAIGENT_MAGPIE_PROXY_FROM_ENV === '1'
          ? Object.fromEntries(
              [
                'HTTPS_PROXY',
                'HTTP_PROXY',
                'ALL_PROXY',
                'NO_PROXY',
                'https_proxy',
                'http_proxy',
                'all_proxy',
                'no_proxy',
              ]
                .filter((name) => process.env[name])
                .map((name) => [name, process.env[name]]),
            )
          : {}),
        // Windows needs these for normal process initialization; no ambient
        // provider keys, account discovery locations or proxy vars are copied.
        ...(process.platform === 'win32'
          ? { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }
          : {}),
      };
      // Android: a downloaded binary cannot exec from the app private
      // directory (W^X), so spawn it through the system linker when the
      // host asks for it (MAIGENT_MAGPIE_LINKER=1).
      const viaLinker = process.env.MAIGENT_MAGPIE_LINKER === '1';
      // A node shebang script (test fixture) cannot exec directly
      // under Android W^X either (EACCES, 3.6.5 full-suite); run it
      // with the current Node instead. Real Magpie is ELF, unaffected.
      let shebangNode = false;
      try {
        const handle = await open(this.#binaryPath, 'r');
        try {
          const head = Buffer.alloc(64);
          const { bytesRead } = await handle.read(head, 0, 64, 0);
          shebangNode = /^#!.*\bnode\b/.test(head.subarray(0, bytesRead).toString('utf8'));
        } finally {
          await handle.close();
        }
      } catch {
        /* missing binary: spawn error path reports it honestly */
      }
      console.log(
        `[magpie] 拉起 binary=${this.#binaryPath} viaLinker=${viaLinker} shebangNode=${shebangNode} ` +
          `gateway=127.0.0.1:${run.gatewayPort} web=127.0.0.1:${run.webPort} home=${data}`,
      );
      const child = spawn(
        shebangNode ? process.execPath : viaLinker ? '/system/bin/linker64' : this.#binaryPath,
        [
          ...(shebangNode || viaLinker ? [this.#binaryPath] : []),
          'serve',
          `--web=127.0.0.1:${run.webPort}`,
        ],
        {
        cwd: data,
        env: shebangNode
          ? {
              ...env,
              // Node shim re-exec needs host paths + Android runtime
              // env (3.6.5/3.7.0); slim env alone makes app_process
              // exit 0 silently without running the script.
              ...androidNodeEnv(),
            }
          : env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      run.child = child;
      // Capture output tail: on Android the child is spawned through
      // linker64 and used to die silently (non-PIE binary) with the
      // reason swallowed by resume(). Keep the tail for the log and
      // the status error so the real cause is visible.
      run.outputTail = '';
      const capture = (chunk) => {
        run.outputTail = (run.outputTail + chunk.toString('utf8')).slice(-8192);
      };
      child.stdout?.on('data', capture);
      child.stderr?.on('data', capture);
      run.exitPromise = new Promise((resolve) => {
        // 'close' waits for stdio pipes too. If the direct child is
        // killed (Android: the node shim) while its own child keeps
        // running, the orphan inherits stdout/stderr and 'close'
        // never fires — dispose/restart hung forever and the whole
        // device test suite stalled at the Magpie fixture (3.7.0
        // full suite, 600s timeout). Finish on 'exit' plus a short
        // drain grace instead: destroy the pipes, run the same
        // close logic exactly once.
        let finished = false;
        let drainTimer = null;
        const finishExit = () => {
          if (finished) return;
          finished = true;
          if (drainTimer) clearTimeout(drainTimer);
          child.stdout?.destroy();
          child.stderr?.destroy();
          run.exited = true;
          resolve();
          if (!run.stopping || run.startFailed) {
            const tail = outputTailLines(run);
            console.error(
              `[magpie] exited code=${run.exitCode ?? '?'} signal=${run.exitSignal ?? '-'} ` +
                `spawnError=${run.spawnErrorMessage ?? '-'}` +
                (tail.length ? `\n[magpie] output tail:\n${tail.join('\n')}` : ' (no output)'),
            );
          }
          if (this.#run === run && !run.stopping) {
            this.#state = 'failed';
            const tail = sanitizeUpstreamMessage(run.outputTail?.trim().split('\n').at(-1));
            this.#error = {
              code: 'MAGPIE_EXITED',
              message: `内置 Magpie 进程已退出（退出码 ${run.exitCode ?? '?'}）${tail ? `：${tail}` : '。'}`,
            };
            if (this.#stableTimer) clearTimeout(this.#stableTimer);
            this.#stableTimer = null;
            this.#cancel(run);
            void this.#dispose(run)
              .catch(() => {})
              .finally(() => this.#scheduleRestart());
          }
        };
        child.once('error', (error) => {
          run.spawnError = true;
          run.spawnErrorMessage = error?.message ?? String(error);
          // Spawn failure may never produce 'exit'; do not hang.
          drainTimer = setTimeout(finishExit, 1000);
          drainTimer.unref?.();
        });
        child.once('exit', (code, signal) => {
          run.exited = true;
          run.exitCode = code;
          run.exitSignal = signal;
          // Normal path: 'close' follows immediately once pipes
          // drain. Orphan-held pipes: finish anyway after grace.
          drainTimer = setTimeout(finishExit, 1000);
          drainTimer.unref?.();
        });
        child.once('close', finishExit);
      });
      if (child.pid) await run.lock.update(child.pid);
      await this.#waitUntilReady(run, webKey);
      this.#assertCurrent(run);
      this.#state = 'running';
      this.#busyAttempts = 0;
      this.#busySince = null;
      if (this.#stableTimer) clearTimeout(this.#stableTimer);
      this.#stableTimer = setTimeout(() => {
        this.#restartAttempts = 0;
        this.#stableTimer = null;
      }, 30_000);
      this.#stableTimer.unref?.();
      return this.status();
    } catch (error) {
      // Only our own fixed-message AppErrors leave this class. Native spawn/fs
      // errors contain absolute paths and must never become status or details.
      const safe =
        token.cancelled || this.#closed
          ? changed()
          : error instanceof AppError
            ? error
            : failure(503, 'MAGPIE_START_FAILED', '内置 Magpie 启动失败。');
      run.startFailed = true;
      if (!(token.cancelled || this.#closed)) {
        const tail = outputTailLines(run);
        console.error(
          `[magpie] 启动失败 code=${safe.code} message=${safe.message}` +
            (tail.length ? `\n[magpie] output tail:\n${tail.join('\n')}` : ' (no output)'),
        );
      }
      const busyWaiting =
        safe.code === 'MAGPIE_DATA_BUSY' && !(token.cancelled || this.#closed);
      if (this.#run === run) {
        // Busy is a wait for the old process to release the data
        // directory, not a terminal failure: stay `starting` while
        // the busy retry below keeps trying.
        this.#state =
          token.cancelled || this.#closed ? 'stopping' : busyWaiting ? 'starting' : 'failed';
        this.#error =
          token.cancelled || this.#closed
            ? null
            : {
                code: safe.code,
                message: safe.message,
                ...(safe.details && Object.keys(safe.details).length
                  ? { details: safe.details }
                  : {}),
              };
      }
      // Dispose must not mask the real start error or skip the busy
      // retry scheduling below (3.7.4).
      await this.#dispose(run).catch(() => {});
      if (busyWaiting) {
        if (this.#busySince === null) this.#busySince = Date.now();
        this.#scheduleBusyRetry();
      }
      throw safe;
    }
  }

  async #waitUntilReady(run, webKey) {
    const deadline = performance.now() + this.#startupTimeoutMs;
    while (performance.now() < deadline) {
      this.#assertCurrent(run);
      try {
        const remaining = () =>
          Math.max(1, Math.min(1000, Math.ceil(deadline - performance.now())));
        const root = await this.#requestRaw(run, run.gatewayPort, '/', { timeoutMs: remaining() });
        if (
          !record(root) ||
          root.name !== 'magpie' ||
          typeof root.version !== 'string' ||
          root.version.length < 1 ||
          root.version.length > 128 ||
          CONTROL.test(root.version)
        )
          throw failure(502, 'MAGPIE_IDENTITY_MISMATCH', '内置地址未返回有效的 Magpie 标识。');
        this.#assertCurrent(run);
        const signIn = await this.#requestRaw(
          run,
          run.webPort,
          `/?k=${encodeURIComponent(webKey)}`,
          {
            timeoutMs: remaining(),
            raw: true,
          },
        );
        const expected = `magpie_web_${run.webPort}=${webKey}`;
        const cookies = signIn.headers['set-cookie'] ?? [];
        if (
          ![200, 302, 303].includes(signIn.status) ||
          !cookies.some((cookie) => cookie.split(';', 1)[0] === expected)
        )
          throw failure(
            502,
            'MAGPIE_WEB_AUTH_FAILED',
            '内置 Magpie 管理页面未返回有效登录 Cookie。',
          );
        this.#assertCurrent(run);
        run.cookie = expected;
        run.version = root.version;
        return;
      } catch (error) {
        this.#assertCurrent(run);
        if (['MAGPIE_IDENTITY_MISMATCH', 'MAGPIE_WEB_AUTH_FAILED'].includes(error?.code))
          throw error;
        const delay = Math.min(50, deadline - performance.now());
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    const tail = outputTailLines(run, 3).join(' / ');
    throw failure(
      504,
      'MAGPIE_START_TIMEOUT',
      `内置 Magpie 启动超时（${this.#startupTimeoutMs}ms，进程${run.exited ? '已退出' : '仍在运行但未响应'}）${tail ? `：${tail}` : '。'}`,
    );
  }

  #cancel(run) {
    for (const cancel of [...run.pending]) cancel();
  }

  stop() {
    this.#desired = false;
    this.#busyAttempts = 0;
    this.#busySince = null;
    this.#clearRestartTimer();
    if (this.#stableTimer) clearTimeout(this.#stableTimer);
    this.#stableTimer = null;
    if (this.#latestIntent === 'stop' && this.#stopPromise) return this.#stopPromise;
    for (const token of this.#starts) token.cancelled = true;
    if (this.#run) {
      this.#run.token.cancelled = true;
      this.#cancel(this.#run);
      this.#state = 'stopping';
    }
    const promise = this.#tail
      .then(async () => {
        if (this.#run) await this.#dispose(this.#run);
        this.#state = 'stopped';
        this.#error = null;
        return this.status();
      })
      .finally(() => {
        if (this.#stopPromise === promise) this.#stopPromise = null;
      });
    this.#latestIntent = 'stop';
    this.#stopPromise = promise;
    this.#tail = promise.catch(() => {});
    return promise;
  }

  #dispose(run) {
    if (run.disposal) return run.disposal;
    run.stopping = true;
    run.cookie = null;
    this.#cancel(run);
    run.disposal = (async () => {
      try {
        const child = run.child;
        // Bounded wait (3.7.1): exitPromise finishes on exit+drain
        // grace even when an orphan holds the pipes, but never let
        // disposal itself hang unbounded — a stuck dispose blocks
        // stop/close/restart and, on device, the whole test suite.
        const boundedExit = async (budgetMs) => {
          if (!run.exitPromise) return;
          let timer;
          const timedOut = await Promise.race([
            run.exitPromise.then(() => false),
            new Promise((resolve) => {
              timer = setTimeout(() => resolve(true), budgetMs);
              timer.unref?.();
            }),
          ]);
          clearTimeout(timer);
          if (timedOut) {
            child?.stdout?.destroy();
            child?.stderr?.destroy();
            console.error(`[magpie] 收尾等待超时（${budgetMs}ms）。`);
          }
        };
        if (child && !run.exited) {
          const timer = setTimeout(() => {
            if (!run.exited) child.kill('SIGKILL');
          }, this.#stopTimeoutMs);
          try {
            child.kill('SIGTERM');
            await boundedExit(this.#stopTimeoutMs + 3000);
          } finally {
            clearTimeout(timer);
          }
        } else if (run.exitPromise) await boundedExit(3000);
        // 3.7.4: bounded teardown must not fake success. If the
        // child is still verifiably alive after SIGTERM+SIGKILL
        // budgets, keep the data lock held (next start re-checks
        // and reports busy naming the child) instead of releasing
        // it for a second Magpie on the same directory.
        let childAlive = false;
        if (child?.pid && !run.exited) {
          let info = await processInfo(child.pid);
          if (info.alive) {
            try { child.kill('SIGKILL'); } catch {}
            const deadline = Date.now() + 2000;
            while (info.alive && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 100));
              info = await processInfo(child.pid);
            }
          }
          childAlive = info.alive && !run.exited;
        }
        if (childAlive && run.lock) {
          this.#heldLock = run.lock;
          console.error(
            `[magpie] 子进程 pid=${child.pid} 收尾后仍存活，数据目录锁不释放，等待其退出后回收。`,
          );
        } else {
          await run.lock?.release();
          if (this.#heldLock === run.lock) this.#heldLock = null;
        }
      } catch {
        throw failure(503, 'MAGPIE_STOP_FAILED', '内置 Magpie 进程收尾失败。');
      } finally {
        if (this.#run === run) this.#run = null;
      }
    })();
    return run.disposal;
  }

  close() {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#closePromise = this.stop();
    return this.#closePromise;
  }

  #running() {
    if (this.#closed) throw failure(503, 'MAGPIE_RUNTIME_CLOSED', '内置 Magpie 运行时已关闭。');
    const run = this.#run;
    if (this.#state !== 'running' || !run || run.exited || run.token.cancelled || !run.cookie)
      throw failure(409, 'MAGPIE_NOT_RUNNING', '内置 Magpie 尚未运行。');
    return run;
  }

  async request(requestPath, options = {}) {
    const request = requestOptions(options);
    if (typeof requestPath !== 'string' || !MANAGEMENT_ROUTES.has(requestPath))
      throw failure(400, 'MAGPIE_INVALID_PATH', '内置 Magpie 管理路径无效。');
    if (!MANAGEMENT_ROUTES.get(requestPath).includes(request.method))
      throw failure(400, 'MAGPIE_INVALID_METHOD', '内置 Magpie 管理方法无效。');
    await this.ensureRunning();
    const run = this.#running();
    try {
      return await this.#requestRaw(run, run.webPort, requestPath, {
        ...request,
        headers: { Cookie: run.cookie },
      });
    } catch (error) {
      if (error?.code !== 'MAGPIE_UNAVAILABLE' || !(await this.#recover(run))) throw error;
      const fresh = this.#running();
      return this.#requestRaw(fresh, fresh.webPort, requestPath, {
        ...request,
        headers: { Cookie: fresh.cookie },
      });
    }
  }

  async gatewayRequest(requestPath, options = {}) {
    if (!record(options))
      throw failure(400, 'MAGPIE_INVALID_REQUEST', '内置 Magpie 请求参数无效。');
    const { period, tz, ...transport } = options;
    const request = requestOptions(transport, true);
    const path = gatewayPath(requestPath, period, tz);
    const allowed =
      (request.method === 'GET' && path !== '/v1/chat/completions' && path !== '/v1/responses') ||
      (request.method === 'POST' &&
        (path === '/v1/chat/completions' || path === '/v1/responses') &&
        request.body !== undefined);
    if (!allowed) throw failure(400, 'MAGPIE_INVALID_METHOD', '内置 Magpie 请求方法无效。');
    if (request.signal?.aborted) throw stopped();
    await this.ensureRunning();
    if (request.signal?.aborted) throw stopped();
    const run = this.#running();
    // Identify as M-Aigent: magpie passes a client's User-Agent upstream
    // for providers that allow it, and a provider's own custom headers
    // (e.g. a header preset) still win there. Without this the gateway
    // path carried no UA at all and relays read M-Aigent as a script.
    const identified = { ...request, headers: { 'User-Agent': CLIENT_USER_AGENT } };
    try {
      return await this.#requestRaw(run, run.gatewayPort, path, identified);
    } catch (error) {
      // A user stop destroys the gateway connection (real cancel);
      // never "recover" by replaying the request on a fresh run.
      if (request.signal?.aborted) throw stopped();
      if (error?.code !== 'MAGPIE_UNAVAILABLE' || !(await this.#recover(run))) throw error;
      const fresh = this.#running();
      return this.#requestRaw(fresh, fresh.gatewayPort, path, identified);
    }
  }

  // Full native Magpie web UI, proxied same-origin by the app server.
  // Only ever targets this run's random web port; the in-memory web key
  // cookie is injected here and never handed to the browser. `prefix` is
  // the public mount (e.g. /magpie) used to rewrite redirect locations.
  async proxyWeb(request, response, upstreamPath, { prefix = '', retried = false } = {}) {
    if (
      typeof upstreamPath !== 'string' ||
      !upstreamPath.startsWith('/') ||
      upstreamPath.startsWith('//') ||
      upstreamPath.includes('\\') ||
      CONTROL.test(upstreamPath)
    )
      throw failure(400, 'MAGPIE_INVALID_PATH', '内置 Magpie 页面路径无效。');
    if (isEmbeddedBlockedWrite(request.method, upstreamPath)) {
      request.resume?.();
      response.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(
        JSON.stringify({ error: EMBEDDED_UPDATE_MESSAGE, code: 'MAGPIE_EMBEDDED_UPDATE_DISABLED' }),
      );
      return;
    }
    // Serve M-Aigent's header-preset list instead of the Magpie
    // component's embedded copy (see header-presets.mjs).
    if (request.method === 'GET' && upstreamPath.split('?')[0].endsWith('/headerpresets.js')) {
      request.resume?.();
      response.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(HEADER_PRESETS_JS);
      return;
    }
    let run;
    try {
      await this.ensureRunning();
      run = this.#running();
    } catch (error) {
      // Page navigations get the auto-refreshing waiting page;
      // API callers keep the JSON error (see sendProxyError).
      const safe =
        error instanceof AppError
          ? error
          : failure(503, 'MAGPIE_UNAVAILABLE', '内置 Magpie 页面暂不可用。');
      sendProxyError(
        request,
        response,
        safe.status,
        safe.code,
        safe.message,
        safe.details && Object.keys(safe.details).length ? safe.details : null,
      );
      return;
    }
    const headers = { ...request.headers };
    for (const name of [
      'host',
      'cookie',
      'connection',
      'keep-alive',
      'proxy-authorization',
      'te',
      'trailer',
      'transfer-encoding',
      'upgrade',
      'x-m-aigent',
    ])
      delete headers[name];
    headers.host = `127.0.0.1:${run.webPort}`;
    headers.cookie = run.cookie;
    const upstreamPathname = upstreamPath.split('?')[0];
    const isMagpieIndex =
      prefix && (upstreamPathname === '/' || upstreamPathname === '/index.html');
    if (isMagpieIndex && request.method === 'GET') {
      // Always fetch the full unencoded page: a 304 or gzip body cannot
      // carry the injected nav tweak, and a cached pre-tweak page must
      // not be revalidated back into use.
      delete headers['accept-encoding'];
      delete headers['if-none-match'];
      delete headers['if-modified-since'];
    }
    // Magpie's own-page guard compares Origin/Referer with its Host.
    // Origin: null is a sandboxed plugin page's opaque origin; Magpie's
    // page service accepts only that exact value, so pass it through.
    if (headers.origin && headers.origin !== 'null')
      headers.origin = `http://127.0.0.1:${run.webPort}`;
    if (headers.referer) {
      try {
        const referer = new URL(headers.referer);
        headers.referer = `http://127.0.0.1:${run.webPort}${referer.pathname}${referer.search}`;
      } catch {
        delete headers.referer;
      }
    }
    const upstream = http.request(
      {
        hostname: '127.0.0.1',
        port: run.webPort,
        path: upstreamPath,
        method: request.method,
        headers,
        agent: false,
      },
      (incoming) => {
        const out = { ...incoming.headers };
        delete out.connection;
        delete out['keep-alive'];
        delete out['transfer-encoding'];
        // Never leak the web key cookie to the browser.
        if (Array.isArray(out['set-cookie'])) {
          out['set-cookie'] = out['set-cookie'].filter(
            (cookie) => !cookie.startsWith('magpie_web_'),
          );
          if (!out['set-cookie'].length) delete out['set-cookie'];
        }
        if (prefix && typeof out.location === 'string' && out.location.startsWith('/'))
          out.location = `${prefix}${out.location}`;
        const injectable =
          isMagpieIndex &&
          request.method === 'GET' &&
          incoming.statusCode === 200 &&
          String(out['content-type'] ?? '').includes('text/html') &&
          !out['content-encoding'];
        if (!injectable) {
          response.writeHead(incoming.statusCode ?? 502, out);
          incoming.pipe(response);
          incoming.once('error', () => response.destroy());
          return;
        }
        const chunks = [];
        let size = 0;
        let overflow = false;
        incoming.on('data', (chunk) => {
          if (overflow) {
            response.write(chunk);
            return;
          }
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            overflow = true;
            response.writeHead(incoming.statusCode ?? 502, out);
            for (const buffered of chunks) response.write(buffered);
            chunks.length = 0;
            response.write(chunk);
            return;
          }
          chunks.push(chunk);
        });
        incoming.once('end', () => {
          if (overflow) {
            response.end();
            return;
          }
          const body = Buffer.from(
            injectMagpieUiTweaks(Buffer.concat(chunks).toString('utf8')),
            'utf8',
          );
          delete out.etag;
          out['cache-control'] = 'no-store';
          out['content-length'] = String(body.length);
          response.writeHead(incoming.statusCode ?? 502, out);
          response.end(body);
        });
        incoming.once('error', () => response.destroy());
      },
    );
    upstream.once('error', () => {
      // Dead-child race: state said running, socket was dead. Recover
      // and replay idempotent reads once on the fresh generation.
      if (
        !retried &&
        ['GET', 'HEAD'].includes(request.method) &&
        !response.headersSent &&
        this.#desired &&
        !this.#closed
      ) {
        void this.#recover(run).then((recovered) => {
          if (recovered && !response.destroyed)
            return this.proxyWeb(request, response, upstreamPath, { prefix, retried: true });
          sendProxyError(request, response, 502, 'MAGPIE_UNAVAILABLE', '内置 Magpie 页面暂不可用。');
          return null;
        });
        return;
      }
      sendProxyError(request, response, 502, 'MAGPIE_UNAVAILABLE', '内置 Magpie 页面暂不可用。');
    });
    request.once('aborted', () => upstream.destroy());
    request.pipe(upstream);
  }

  // WebSocket (or other upgrade) passthrough for the native UI / plugin
  // pages. Same target and cookie rules as proxyWeb.
  async proxyUpgrade(request, socket, head, upstreamPath) {
    let run;
    try {
      await this.ensureRunning();
      run = this.#running();
    } catch {
      socket.destroy();
      return;
    }
    if (
      typeof upstreamPath !== 'string' ||
      !upstreamPath.startsWith('/') ||
      upstreamPath.startsWith('//') ||
      CONTROL.test(upstreamPath)
    ) {
      socket.destroy();
      return;
    }
    const upstream = net.connect(run.webPort, '127.0.0.1', () => {
      const lines = [`${request.method} ${upstreamPath} HTTP/1.1`];
      for (const [name, value] of Object.entries(request.headers)) {
        if (['host', 'cookie', 'origin'].includes(name) || value === undefined) continue;
        for (const entry of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${entry}`);
      }
      lines.push(`host: 127.0.0.1:${run.webPort}`);
      lines.push(`cookie: ${run.cookie}`);
      // Keep a sandboxed plugin page's Origin: null as-is (see proxyWeb).
      if (request.headers.origin)
        lines.push(
          request.headers.origin === 'null'
            ? 'origin: null'
            : `origin: http://127.0.0.1:${run.webPort}`,
        );
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.once('error', () => socket.destroy());
    socket.once('error', () => upstream.destroy());
  }

  #requestRaw(run, port, requestPath, options = {}) {
    if (run.pending.size >= MAX_CONCURRENT)
      return Promise.reject(failure(503, 'MAGPIE_BUSY', '内置 Magpie 请求已达并发上限。'));
    const {
      method = 'GET',
      body,
      timeoutMs = this.#timeoutMs,
      raw = false,
      headers = {},
      signal,
    } = options;
    if (signal?.aborted) return Promise.reject(stopped());
    return new Promise((resolve, reject) => {
      let done = false;
      let request;
      let response;
      let timer;
      let chunks = [];
      const onAbort = () => finish(stopped());
      const finish = (error, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        run.pending.delete(cancel);
        chunks = [];
        if (error) {
          reject(error);
          response?.destroy();
          request?.destroy();
        } else resolve(value);
      };
      const cancel = () => finish(changed());
      run.pending.add(cancel);
      // User stop = destroy the HTTP connection to Magpie, so its
      // request context cancels and it can abort the upstream call
      // instead of running to completion and billing the tokens.
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(
        () => finish(failure(504, 'MAGPIE_TIMEOUT', '内置 Magpie 请求超时。')),
        timeoutMs,
      );
      try {
        request = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: requestPath,
            method,
            agent: false,
            maxHeaderSize: 16 * 1024,
            headers: {
              Accept: 'application/json',
              ...(body === undefined
                ? {}
                : {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(body),
                  }),
              ...headers,
            },
          },
          (incoming) => {
            response = incoming;
            if (done) {
              incoming.destroy();
              return;
            }
            const status = incoming.statusCode ?? 0;
            if (
              (!raw && (status < 200 || status >= 300)) ||
              (raw && ![200, 302, 303].includes(status))
            ) {
              if (raw) {
                finish(failure(502, 'MAGPIE_MANAGEMENT_FAILED', '内置 Magpie 请求失败。'));
                return;
              }
              const errorChunks = [];
              let errorBytes = 0;
              incoming.on('data', (chunk) => {
                errorBytes += chunk.length;
                if (errorBytes <= 16 * 1024) errorChunks.push(chunk);
              });
              incoming.once('end', () => {
                let upstreamCode = null;
                let upstreamMessage = null;
                try {
                  const parsed = JSON.parse(Buffer.concat(errorChunks).toString('utf8'));
                  const code = parsed?.error?.code ?? parsed?.code;
                  if (typeof code === 'string' && /^[a-z0-9_.-]{1,64}$/iu.test(code))
                    upstreamCode = code;
                  upstreamMessage = sanitizeUpstreamMessage(
                    typeof parsed?.error === 'string'
                      ? parsed.error
                      : typeof parsed?.error?.message === 'string'
                        ? parsed.error.message
                        : typeof parsed?.message === 'string'
                          ? parsed.message
                          : null,
                  );
                } catch {}
                const error = failure(
                  502,
                  upstreamCode ?? 'MAGPIE_MANAGEMENT_FAILED',
                  upstreamCode
                    ? `模型网关请求失败（${upstreamCode}）。`
                    : upstreamMessage
                      ? `内置 Magpie 管理请求失败：${upstreamMessage}`
                      : '内置 Magpie 请求失败。',
                );
                error.upstreamStatus = status;
                // 3.5.7 stream-retry: carry Retry-After up so a 503
                // with retry-after > 10s is not retried blindly.
                const retryAfterSec = parseRetryAfterSec(incoming.headers['retry-after']);
                if (retryAfterSec !== null) error.retryAfterSec = retryAfterSec;
                if (upstreamMessage) error.upstreamMessage = upstreamMessage;
                finish(error);
              });
              incoming.once('error', () =>
                finish(failure(502, 'MAGPIE_MANAGEMENT_FAILED', '内置 Magpie 请求失败。')),
              );
              return;
            }
            if (
              !raw &&
              !/^application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/iu.test(
                incoming.headers['content-type'] ?? '',
              )
            ) {
              finish(failure(502, 'MAGPIE_INVALID_RESPONSE', '内置 Magpie 返回了无效 JSON。'));
              return;
            }
            let bytes = 0;
            incoming.on('data', (chunk) => {
              if (done) return;
              bytes += chunk.length;
              if (bytes > MAX_RESPONSE_BYTES)
                finish(failure(502, 'MAGPIE_RESPONSE_TOO_LARGE', '内置 Magpie 响应超过大小限制。'));
              else if (!raw) chunks.push(chunk);
            });
            incoming.once('end', () => {
              if (done) return;
              if (raw) {
                finish(null, { status, headers: incoming.headers });
                return;
              }
              try {
                const text = new TextDecoder('utf-8', { fatal: true }).decode(
                  Buffer.concat(chunks),
                );
                finish(null, JSON.parse(text));
              } catch {
                finish(failure(502, 'MAGPIE_INVALID_RESPONSE', '内置 Magpie 返回了无效 JSON。'));
              }
            });
            incoming.once('aborted', () =>
              finish(failure(502, 'MAGPIE_RESPONSE_INTERRUPTED', '内置 Magpie 响应中断。')),
            );
            incoming.once('error', () =>
              finish(failure(502, 'MAGPIE_RESPONSE_INTERRUPTED', '内置 Magpie 响应中断。')),
            );
          },
        );
        request.once('error', () =>
          finish(failure(503, 'MAGPIE_UNAVAILABLE', '内置 Magpie 暂不可用。')),
        );
        request.end(body);
      } catch {
        finish(failure(503, 'MAGPIE_UNAVAILABLE', '内置 Magpie 暂不可用。'));
      }
    });
  }
}

export function defaultEmbeddedMagpieOptions(dataDirectory = path.join(PROJECT_ROOT, '.data')) {
  // Android host app ships Magpie as a native library (only location the
  // OS lets an app exec from) and points us at it via env.
  const binaryPath = process.env.MAIGENT_MAGPIE_BINARY || DEFAULT_BINARY_PATH;
  return { binaryPath, dataDirectory: path.join(dataDirectory, 'magpie') };
}

export const embeddedMagpiePlatform = `${PLATFORM}-${ARCH}`;
export const embeddedMagpieHome = os.homedir;
