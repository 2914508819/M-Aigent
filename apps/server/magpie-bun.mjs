// Magpie plugin Bun on Android (3.3.4).
//
// Magpie downloads its Bun runtime into its cache
// (<cache>/magpie/bun/<version>/magpie-bun, already chmod 755 by
// Magpie itself) and execs it for `bun add` / the plugin host.
// Android W^X forbids exec from the app data dir, so installs died
// with "fork/exec .../magpie-bun: permission denied" — not a chmod
// problem. The APK ships a tiny wrapper executable in
// nativeLibraryDir (libbunwrap.so, the one exec-able location);
// pointing Magpie at it via $MAGPIE_BUN makes the wrapper re-exec
// the real Bun through /system/bin/linker64, the same way this
// server spawns the downloaded Magpie binary.
//
// Catch: with $MAGPIE_BUN set Magpie never downloads Bun itself,
// so on a fresh install we must fetch Bun first (same release +
// SHA-256 Magpie pins for its android build) or leave MAGPIE_BUN
// unset and let Magpie's own download happen (that first install
// then fails at exec, and the next start picks the wrapper up).
import { createHash } from 'node:crypto';
import { chmod, mkdir, readdir, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

// Pinned to the Bun the embedded Magpie expects (vendor
// internal/plugin/bun.go BunVersion + bunSums android entry).
export const MAGPIE_BUN_VERSION = '1.4.2';
const BUN_ZIP = 'bun-linux-aarch64-android.zip';
const BUN_ZIP_SHA256 =
  'a1c7e2983f1bb65146beb256a4d72449f23042412bc2cf278aa6397ba27e0274';
const BUN_ZIP_URL =
  `https://github.com/oven-sh/bun/releases/download/bun-v${MAGPIE_BUN_VERSION}/${BUN_ZIP}`;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_ZIP_BYTES = 200 * 1024 * 1024;

export function bunRootIn(cacheDirectory) {
  return path.join(cacheDirectory, 'magpie', 'bun');
}

function versionParts(name) {
  return /^\d+\.\d+\.\d+$/.test(name) ? name.split('.').map(Number) : null;
}

/** Newest downloaded magpie-bun under the bun root, or null. */
export async function findExistingBun(cacheDirectory) {
  const root = bunRootIn(cacheDirectory);
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  let best = null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const parts = versionParts(entry.name);
    if (!parts) continue;
    const candidate = path.join(root, entry.name, 'magpie-bun');
    const info = await stat(candidate).catch(() => null);
    if (!info?.isFile() || info.size === 0) continue;
    if (
      !best ||
      parts[0] > best.parts[0] ||
      (parts[0] === best.parts[0] &&
        (parts[1] > best.parts[1] ||
          (parts[1] === best.parts[1] && parts[2] > best.parts[2])))
    )
      best = { parts, path: candidate };
  }
  return best?.path ?? null;
}

/** The `bun` entry of a Bun release zip, as a Buffer. */
export function extractBunFromZip(zip) {
  if (!Buffer.isBuffer(zip) || zip.length < 22) throw new Error('bun zip too small');
  // End of central directory: scan back for its signature.
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65_536); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('bun zip has no central directory');
  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('bun zip directory corrupt');
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.toString('utf8', offset + 46, offset + 46 + nameLength);
    if (path.posix.basename(name) === 'bun') {
      if (zip.readUInt32LE(localOffset) !== 0x04034b50)
        throw new Error('bun zip local header corrupt');
      const localName = zip.readUInt16LE(localOffset + 26);
      const localExtra = zip.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localName + localExtra;
      const data = zip.subarray(start, start + compressedSize);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return inflateRawSync(data);
      throw new Error(`bun zip uses unsupported method ${method}`);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  throw new Error('bun zip has no bun entry');
}

async function downloadBun(cacheDirectory, fetchImpl) {
  const response = await fetchImpl(BUN_ZIP_URL, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    redirect: 'follow',
  });
  if (!response.ok) throw new Error(`bun download HTTP ${response.status}`);
  const zip = Buffer.from(await response.arrayBuffer());
  if (zip.length > MAX_ZIP_BYTES) throw new Error('bun zip too large');
  const digest = createHash('sha256').update(zip).digest('hex');
  if (digest !== BUN_ZIP_SHA256) throw new Error('bun zip SHA-256 mismatch');
  const binary = extractBunFromZip(zip);
  const directory = path.join(bunRootIn(cacheDirectory), MAGPIE_BUN_VERSION);
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, 'magpie-bun');
  const tmp = `${target}.part`;
  await writeFile(tmp, binary, { mode: 0o755 });
  await rename(tmp, target);
  return target;
}

/**
 * Env that routes Magpie's plugin Bun through the APK wrapper, or
 * {} when that cannot work yet (no wrapper, or Bun neither on disk
 * nor downloadable — Magpie then falls back to its own download).
 * Never throws: plugin support must not block Magpie starting.
 */
export async function prepareMagpieBunEnv({
  cacheDirectory,
  wrapperPath,
  fetchImpl = fetch,
  log = console.log,
} = {}) {
  try {
    if (!wrapperPath) return {};
    const wrapper = await stat(wrapperPath).catch(() => null);
    if (!wrapper?.isFile()) return {};
    let bun = await findExistingBun(cacheDirectory);
    if (!bun) {
      log('[magpie] 插件 Bun 尚未下载，预下载 android 版供包装器转发…');
      bun = await downloadBun(cacheDirectory, fetchImpl);
      log(`[magpie] 插件 Bun ${MAGPIE_BUN_VERSION} 已就绪：${bun}`);
    }
    // Magpie already writes it 755; re-assert in case an older
    // download or a restore dropped the bit.
    await chmod(bun, 0o755).catch(() => {});
    return {
      MAGPIE_BUN: wrapperPath,
      MAIGENT_BUN_REAL: bun,
      MAIGENT_BUN_ROOT: bunRootIn(cacheDirectory),
    };
  } catch (error) {
    log(
      `[magpie] 插件 Bun 包装未启用（${error?.message ?? error}）；` +
        'Magpie 将自行下载 Bun，装插件若报 permission denied，重启服务后再试。',
    );
    return {};
  }
}
