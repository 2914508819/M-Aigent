import { createReadStream } from 'node:fs';
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';

// Attachment store: uploaded bytes live under
// <dataDirectory>/attachments/<conversationId>/<id><ext> with a JSON
// sidecar at <id>.meta.json — a disjoint namespace, because the old
// <id>.json sidecar overwrote the body of .json uploads (3.4.2).
// Legacy <id>.json sidecars still read; a legacy .json attachment
// whose body was overwritten reports lost instead of serving the
// metadata as the file. Messages only carry {id,name,mime,size,kind}.
// Serving is read-only, whitelist-typed, and Range-capable so video
// seeking works. Project media (tool-generated files) is served from
// inside the conversation's project directory only.

export const ATTACHMENT_TYPES = new Map([
  ['.png', { mime: 'image/png', kind: 'image', maxBytes: 10 * 1024 * 1024 }],
  ['.jpg', { mime: 'image/jpeg', kind: 'image', maxBytes: 10 * 1024 * 1024 }],
  ['.jpeg', { mime: 'image/jpeg', kind: 'image', maxBytes: 10 * 1024 * 1024 }],
  ['.gif', { mime: 'image/gif', kind: 'image', maxBytes: 10 * 1024 * 1024 }],
  ['.webp', { mime: 'image/webp', kind: 'image', maxBytes: 10 * 1024 * 1024 }],
  // Phone-photo formats: stored/served as images, never as files.
  // The web client re-encodes these to JPEG when it can decode them;
  // these entries cover the cannot-decode path.
  ['.heic', { mime: 'image/heic', kind: 'image', maxBytes: 15 * 1024 * 1024 }],
  ['.heif', { mime: 'image/heif', kind: 'image', maxBytes: 15 * 1024 * 1024 }],
  ['.avif', { mime: 'image/avif', kind: 'image', maxBytes: 15 * 1024 * 1024 }],
  ['.bmp', { mime: 'image/bmp', kind: 'image', maxBytes: 15 * 1024 * 1024 }],
  ['.tif', { mime: 'image/tiff', kind: 'image', maxBytes: 20 * 1024 * 1024 }],
  ['.tiff', { mime: 'image/tiff', kind: 'image', maxBytes: 20 * 1024 * 1024 }],
  ['.jfif', { mime: 'image/jpeg', kind: 'image', maxBytes: 10 * 1024 * 1024 }],
  ['.apng', { mime: 'image/png', kind: 'image', maxBytes: 10 * 1024 * 1024 }],
  ['.ico', { mime: 'image/x-icon', kind: 'image', maxBytes: 2 * 1024 * 1024 }],
  ['.mkv', { mime: 'video/x-matroska', kind: 'video', maxBytes: 50 * 1024 * 1024 }],
  ['.mp4', { mime: 'video/mp4', kind: 'video', maxBytes: 50 * 1024 * 1024 }],
  ['.webm', { mime: 'video/webm', kind: 'video', maxBytes: 50 * 1024 * 1024 }],
  ['.mov', { mime: 'video/quicktime', kind: 'video', maxBytes: 50 * 1024 * 1024 }],
  ['.mp3', { mime: 'audio/mpeg', kind: 'audio', maxBytes: 30 * 1024 * 1024 }],
  ['.wav', { mime: 'audio/wav', kind: 'audio', maxBytes: 30 * 1024 * 1024 }],
  ['.ogg', { mime: 'audio/ogg', kind: 'audio', maxBytes: 30 * 1024 * 1024 }],
  ['.m4a', { mime: 'audio/mp4', kind: 'audio', maxBytes: 30 * 1024 * 1024 }],
  ['.pdf', { mime: 'application/pdf', kind: 'file', maxBytes: 30 * 1024 * 1024 }],
  ['.txt', { mime: 'text/plain', kind: 'file', maxBytes: 10 * 1024 * 1024 }],
  ['.md', { mime: 'text/markdown', kind: 'file', maxBytes: 10 * 1024 * 1024 }],
  ['.json', { mime: 'application/json', kind: 'file', maxBytes: 10 * 1024 * 1024 }],
  ['.csv', { mime: 'text/csv', kind: 'file', maxBytes: 10 * 1024 * 1024 }],
  ['.zip', { mime: 'application/zip', kind: 'file', maxBytes: 50 * 1024 * 1024 }],
  // Archives the assistant hands back as download cards (3.6.8:
  // .tar.gz was missing, so every handover package 404'd with
  // MEDIA_NOT_FOUND even though the file existed). Compound names
  // resolve by final extension (.tar.gz -> .gz); the display name
  // keeps the full name. Served as-is with nosniff; download cards
  // force attachment disposition.
  ['.gz', { mime: 'application/gzip', kind: 'file', maxBytes: 50 * 1024 * 1024 }],
  ['.tgz', { mime: 'application/gzip', kind: 'file', maxBytes: 50 * 1024 * 1024 }],
  ['.tar', { mime: 'application/x-tar', kind: 'file', maxBytes: 50 * 1024 * 1024 }],
  ['.bz2', { mime: 'application/x-bzip2', kind: 'file', maxBytes: 50 * 1024 * 1024 }],
  ['.xz', { mime: 'application/x-xz', kind: 'file', maxBytes: 50 * 1024 * 1024 }],
  ['.7z', { mime: 'application/x-7z-compressed', kind: 'file', maxBytes: 50 * 1024 * 1024 }],
  ['.rar', { mime: 'application/vnd.rar', kind: 'file', maxBytes: 50 * 1024 * 1024 }],
  ['.docx', {
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    kind: 'file',
    maxBytes: 50 * 1024 * 1024,
  }],
  ['.xlsx', {
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    kind: 'file',
    maxBytes: 50 * 1024 * 1024,
  }],
  ['.pptx', {
    mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    kind: 'file',
    maxBytes: 50 * 1024 * 1024,
  }],
  ['.epub', { mime: 'application/epub+zip', kind: 'file', maxBytes: 50 * 1024 * 1024 }],
  // Text/code files: previewable read-only in the chat file card.
  // Served as text/plain (even .html/.svg-adjacent markup) so preview
  // can never execute as a page.
  ...[
    '.js',
    '.mjs',
    '.cjs',
    '.ts',
    '.tsx',
    '.jsx',
    '.py',
    '.html',
    '.htm',
    '.css',
    '.java',
    '.c',
    '.h',
    '.cpp',
    '.hpp',
    '.go',
    '.rs',
    '.sh',
    '.yml',
    '.yaml',
    '.toml',
    '.xml',
    '.sql',
    '.log',
    '.ini',
    '.patch',
    '.diff',
  ].map((ext) => [ext, { mime: 'text/plain', kind: 'file', maxBytes: 10 * 1024 * 1024 }]),
  ['.svg', { mime: 'image/svg+xml', kind: 'image', maxBytes: 10 * 1024 * 1024 }],
  ['.apk', { mime: 'application/vnd.android.package-archive', kind: 'file', maxBytes: 50 * 1024 * 1024 }],
]);

// Uploads of any other type are stored as generic files (the picker
// is */* — an extension whitelist greys out .md/.apk/code files in
// Android's chooser). Served as octet-stream with nosniff, so an
// unknown payload can never render/execute inline. Project-media
// serving (resolveProjectMedia) stays whitelist-only: the model
// linking a project path must not expose arbitrary files.
export const GENERIC_ATTACHMENT_TYPE = {
  mime: 'application/octet-stream',
  kind: 'file',
  maxBytes: 50 * 1024 * 1024,
};

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const inside = (root, target) => target === root || target.startsWith(`${root}${path.sep}`);

export function sanitizeAttachmentName(name) {
  const base = path.basename(String(name ?? '').replace(/\\/g, '/'));
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 200);
  return cleaned || '附件';
}

export function attachmentTypeFor(name) {
  return ATTACHMENT_TYPES.get(path.extname(String(name ?? '')).toLowerCase()) ?? null;
}

// Light magic-byte sniff for images so a renamed executable cannot pose
// as a picture the model/browser will render.
function sniffImage(buffer, mime) {
  if (mime === 'image/png')
    return buffer
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mime === 'image/jpeg') return buffer[0] === 0xff && buffer[1] === 0xd8;
  if (mime === 'image/gif') return buffer.subarray(0, 4).toString('latin1') === 'GIF8';
  if (mime === 'image/webp')
    return (
      buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
      buffer.subarray(8, 12).toString('latin1') === 'WEBP'
    );
  if (mime === 'image/heic' || mime === 'image/heif' || mime === 'image/avif') {
    // ISO-BMFF: ftyp box with a heic/heif/avif family brand.
    if (buffer.subarray(4, 8).toString('latin1') !== 'ftyp') return false;
    const brands = buffer.subarray(8, Math.min(buffer.length, 64)).toString('latin1');
    return /heic|heix|hevc|heim|heis|hevm|hevs|mif1|mif2|msf1|avif|avis/.test(brands);
  }
  if (mime === 'image/bmp') return buffer[0] === 0x42 && buffer[1] === 0x4d;
  if (mime === 'image/tiff')
    return (
      (buffer[0] === 0x49 && buffer[1] === 0x49 && buffer[2] === 0x2a && buffer[3] === 0x00) ||
      (buffer[0] === 0x4d && buffer[1] === 0x4d && buffer[2] === 0x00 && buffer[3] === 0x2a)
    );
  if (mime === 'image/x-icon')
    return buffer[0] === 0x00 && buffer[1] === 0x00 && buffer[2] === 0x01 && buffer[3] === 0x00;
  return true;
}

export class AttachmentStore {
  constructor(dataDirectory) {
    this.root = path.join(dataDirectory, 'attachments');
  }

  #dir(conversationId) {
    if (!SAFE_ID.test(conversationId))
      throw new AppError(400, 'INVALID_CONVERSATION_ID', '会话 ID 无效。');
    return path.join(this.root, conversationId);
  }

  async save(conversationId, rawName, buffer) {
    const name = sanitizeAttachmentName(rawName);
    const type = attachmentTypeFor(name) ?? GENERIC_ATTACHMENT_TYPE;
    if (!buffer.length) throw new AppError(400, 'ATTACHMENT_EMPTY', '附件内容为空。');
    if (buffer.length > type.maxBytes)
      throw new AppError(
        413,
        'ATTACHMENT_TOO_LARGE',
        `该类型附件上限 ${Math.round(type.maxBytes / 1024 / 1024)}MB。`,
      );
    if (type.kind === 'image' && !sniffImage(buffer, type.mime))
      throw new AppError(415, 'ATTACHMENT_CONTENT_MISMATCH', '图片内容与扩展名不符。');
    const id = `att-${randomUUID()}`;
    // Only a clean extension goes into the stored file name; anything
    // else (spaces, overlong) is dropped, the display name keeps it.
    const rawExt = path.extname(name).toLowerCase();
    const ext = /^\.[a-z0-9]{1,16}$/.test(rawExt) ? rawExt : '';
    const dir = this.#dir(conversationId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(dir, `${id}${ext}`), buffer, { mode: 0o600 });
    const ref = { id, name, mime: type.mime, size: buffer.length, kind: type.kind };
    await writeFile(path.join(dir, `${id}.meta.json`), JSON.stringify({ ...ref, ext }), {
      mode: 0o600,
    });
    return ref;
  }

  /** Meta + on-disk layout ('meta' = <id>.meta.json, 'legacy' =
   * <id>.json sidecar from before 3.4.2). */
  async #metaEntry(conversationId, id) {
    if (!SAFE_ID.test(id)) return null;
    for (const [layout, fileName] of [
      ['meta', `${id}.meta.json`],
      ['legacy', `${id}.json`],
    ]) {
      let meta;
      try {
        meta = JSON.parse(await readFile(path.join(this.#dir(conversationId), fileName), 'utf8'));
      } catch {
        continue;
      }
      // Whitelist types plus generic uploads (clean ext or none,
      // octet-stream / apk mime recorded at save time).
      const generic =
        (meta.ext === '' || /^\.[a-z0-9]{1,16}$/.test(meta.ext ?? '')) &&
        [GENERIC_ATTACHMENT_TYPE.mime, 'application/vnd.android.package-archive'].includes(
          meta.mime,
        );
      if (meta.id !== id || (!ATTACHMENT_TYPES.has(meta.ext) && !generic)) return null;
      return { meta, layout };
    }
    return null;
  }

  async #meta(conversationId, id) {
    return (await this.#metaEntry(conversationId, id))?.meta ?? null;
  }

  /** Absolute file path + ref, or null. Never escapes the store. */
  async resolve(conversationId, id) {
    const entry = await this.#metaEntry(conversationId, id);
    if (!entry) return null;
    const { meta, layout } = entry;
    // Legacy .json upload: body and sidecar shared <id>.json, the
    // sidecar write won, the original bytes are gone. Say so instead
    // of serving metadata as the file.
    if (layout === 'legacy' && meta.ext === '.json') return { lost: true, ref: meta };
    const file = path.join(this.#dir(conversationId), `${id}${meta.ext}`);
    if (!inside(this.root, file)) return null;
    try {
      const info = await stat(file);
      if (!info.isFile()) return null;
      return { file, size: info.size, ref: meta };
    } catch {
      return null;
    }
  }

  /** Image bytes for multimodal model input (bounded by upload caps).
   * Only formats vision upstreams accept; HEIC/TIFF/BMP originals
   * (client could not decode them) stay display-only attachments. */
  async readImage(conversationId, ref) {
    if (!ref || typeof ref !== 'object' || ref.kind !== 'image') return null;
    const resolved = await this.resolve(conversationId, ref.id);
    if (!resolved || resolved.lost) return null;
    if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(resolved.ref.mime))
      return null;
    const buffer = await readFile(resolved.file);
    return { mime: resolved.ref.mime, dataBase64: buffer.toString('base64') };
  }

  async removeConversation(conversationId) {
    if (!SAFE_ID.test(conversationId)) return;
    await rm(path.join(this.root, conversationId), { recursive: true, force: true });
  }

  /** Copy only the listed attachments (branch-at-message keeps a
   * prefix; the dropped tail's files must not follow). */
  async copyConversationAttachments(sourceId, targetId, ids) {
    if (!SAFE_ID.test(sourceId) || !SAFE_ID.test(targetId) || !ids?.length) return;
    const targetDir = this.#dir(targetId);
    for (const id of ids) {
      const entry = await this.#metaEntry(sourceId, id);
      if (!entry) continue;
      const { meta, layout } = entry;
      await mkdir(targetDir, { recursive: true, mode: 0o700 });
      // Legacy lost .json: only the sidecar exists; copying it as the
      // body would resurrect metadata-as-file in the branch.
      if (!(layout === 'legacy' && meta.ext === '.json'))
        await cp(
          path.join(this.#dir(sourceId), `${id}${meta.ext}`),
          path.join(targetDir, `${id}${meta.ext}`),
          { force: false, errorOnExist: false },
        ).catch(() => {});
      const metaName = layout === 'meta' ? `${id}.meta.json` : `${id}.json`;
      await cp(path.join(this.#dir(sourceId), metaName), path.join(targetDir, metaName), {
        force: false,
        errorOnExist: false,
      }).catch(() => {});
    }
  }

  /** Delete the listed attachment files (rollback/edit orphans). The
   * caller passes only ids no remaining message references. */
  async removeAttachments(conversationId, ids) {
    if (!SAFE_ID.test(conversationId) || !ids?.length) return;
    const dir = this.#dir(conversationId);
    let names;
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    const wanted = new Set(ids);
    for (const name of names) {
      const id = name.endsWith('.meta.json')
        ? name.slice(0, -'.meta.json'.length)
        : name.replace(/\.[^.]+$/, '');
      if (wanted.has(id)) await rm(path.join(dir, name), { force: true }).catch(() => {});
    }
  }

  /** Branch: copy the whole attachment dir so the branch owns its files. */
  async copyConversation(sourceId, targetId) {
    if (!SAFE_ID.test(sourceId) || !SAFE_ID.test(targetId)) return;
    try {
      await cp(path.join(this.root, sourceId), path.join(this.root, targetId), {
        recursive: true,
        force: false,
        errorOnExist: false,
      });
    } catch {
      // No attachments yet: nothing to copy.
    }
  }
}

/**
 * Resolve a project-relative media path (assistant convention:
 * ![说明](相对路径) / [文件](相对路径)) inside the project directory.
 * Returns { file, size, mime, name } or null; traversal/symlink escape
 * and non-whitelist types are refused.
 */
export async function resolveProjectMedia(projectDirectory, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.length > 512) return null;
  const root = path.resolve(projectDirectory);
  // Candidates: as given, then percent-decoded once. Older clients
  // double-encoded non-ASCII names (react-markdown encodes the href,
  // the card encoded again), so a Chinese file name can arrive still
  // percent-encoded after the query string is decoded.
  const candidates = [relativePath];
  if (/%[0-9A-Fa-f]{2}/.test(relativePath)) {
    try {
      const decoded = decodeURIComponent(relativePath);
      if (decoded !== relativePath) candidates.push(decoded);
    } catch {
      // Malformed encoding: only the raw candidate.
    }
  }
  // Traversal segments are refused outright, even when the suffix
  // search below could land back inside the project.
  if (
    candidates.some((candidate) =>
      candidate.replace(/\\/g, '/').split('/').includes('..'),
    )
  )
    return null;
  for (const candidate of candidates) {
    const resolved = await resolveInsideProject(root, candidate);
    if (resolved) return resolved;
    // Models often emit the absolute filesystem path of a project
    // file (3.6.8). An absolute path inside this project is the same
    // file; strip the root and resolve the remainder. Absolute paths
    // outside the project never resolve directly.
    if (path.isAbsolute(candidate)) {
      const absolute = path.resolve(candidate);
      if (inside(root, absolute) && absolute !== root) {
        const resolvedAbsolute = await resolveInsideProject(root, path.relative(root, absolute));
        if (resolvedAbsolute) return resolvedAbsolute;
      }
    }
  }
  // Last resort: the model linked a path that does not match where
  // the file actually sits (bare name for a subfolder file, an
  // absolute path from another root, a dropped prefix segment).
  // Search the project tree for a unique file whose project-relative
  // path ends with the longest suffix of the linked path; ambiguous
  // matches stay 404 rather than serving the wrong file.
  const segments = candidates
    .at(-1)
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment && segment !== '.' && segment !== '..');
  for (let length = segments.length; length >= 1; length -= 1) {
    const suffix = segments.slice(-length).join('/');
    const found = await findUniqueBySuffix(root, suffix, {
      skipRootFile: length === 1 && segments.length === 1,
    });
    if (found) return resolveInsideProject(root, found);
    // A longer suffix that matched ambiguously must not fall through
    // to a shorter one that could pick a different file.
    if (found === AMBIGUOUS) return null;
  }
  return null;
}

const AMBIGUOUS = Symbol('ambiguous-media-match');

async function resolveInsideProject(root, relativePath) {
  const type = attachmentTypeFor(relativePath);
  if (!type) return null;
  const file = path.resolve(root, relativePath);
  if (!inside(root, file) || file === root) return null;
  try {
    const { realpath } = await import('node:fs/promises');
    const actualRoot = await realpath(root);
    const actualFile = await realpath(file);
    if (!inside(actualRoot, actualFile)) return null;
    const info = await stat(actualFile);
    if (!info.isFile() || info.size > 64 * 1024 * 1024) return null;
    return {
      file: actualFile,
      size: info.size,
      mime: type.mime,
      kind: type.kind,
      name: path.basename(relativePath),
    };
  } catch {
    return null;
  }
}

const SEARCH_SKIP_DIRS = new Set(['node_modules', '.git', '.data', 'dist', '.cache']);

async function findUniqueBySuffix(root, suffix, { skipRootFile = false } = {}) {
  const matches = [];
  async function walk(dir, depth) {
    if (depth > 6 || matches.length > 1) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (matches.length > 1) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SEARCH_SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.'))
          await walk(full, depth + 1);
      } else if (entry.isFile()) {
        if (skipRootFile && dir === root) continue;
        const relative = path.relative(root, full).split(path.sep).join('/');
        if (relative === suffix || relative.endsWith(`/${suffix}`)) matches.push(relative);
      }
    }
  }
  await walk(root, 0);
  if (matches.length > 1) return AMBIGUOUS;
  return matches.length === 1 ? matches[0] : null;
}

/** Serve a file with correct Content-Type and single-Range support. */
export function serveMediaFile(request, response, { file, size, mime, name, download }) {
  const disposition = `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`;
  const headers = {
    // Stored refs carry the bare mime; text previews need a charset.
    'Content-Type':
      mime.startsWith('text/') && !mime.includes('charset') ? `${mime}; charset=utf-8` : mime,
    'Accept-Ranges': 'bytes',
    'Content-Disposition': disposition,
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
    // SVG can carry script; sandbox it so inline preview is inert.
    ...(mime === 'image/svg+xml' ? { 'Content-Security-Policy': 'sandbox' } : {}),
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    let end = range[1] && range[2] ? Number(range[2]) : size - 1;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start > end ||
      start >= size
    ) {
      response.writeHead(416, { 'Content-Range': `bytes */${size}` });
      response.end();
      return;
    }
    end = Math.min(end, size - 1);
    response.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': String(end - start + 1),
    });
    if (request.method === 'HEAD') return response.end();
    createReadStream(file, { start, end }).pipe(response);
    return;
  }
  response.writeHead(200, { ...headers, 'Content-Length': String(size) });
  if (request.method === 'HEAD') return response.end();
  createReadStream(file).pipe(response);
}
