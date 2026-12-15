import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, unlink } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { GBK_TABLE_BASE64 } from './gbk-table.mjs';
import {
  displayPath,
  existingTarget,
  knownToolError as known,
  lexicalTarget,
  projectRoot,
} from './workspace-tools.mjs';

// Compute tools (0.2.6.0): the answer to "shell can only read/write" on
// Android, where SELinux W^X forbids executing binaries from the app data
// directory and toybox ships no curl/jq/python/sqlite. Instead of bundling
// native binaries into the APK, capabilities are registered as tools and
// run in-process on the embedded Node runtime. Every tool declares a risk
// level, so the existing permission modes (read-only / workspace / ask /
// full) and approval cards apply unchanged. See
// docs/tool-plugin-contract.md for the contract these definitions follow.

export const HTTP_RESPONSE_MAX_BYTES = 1024 * 1024;
export const HTTP_DOWNLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const SCRIPT_MAX_TIMEOUT_MS = 60_000;
export const SCRIPT_MAX_FILES = 20;
export const SCRIPT_READ_TOTAL_MAX_BYTES = 8 * 1024 * 1024;
export const SCRIPT_EMIT_MAX_BYTES = 256 * 1024;
export const SQLITE_MAX_ROWS = 500;

// --- HTTP ---------------------------------------------------------------

function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  const kind = isIP(host);
  if (kind === 4) {
    const [a, b] = host.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (kind === 6)
    return (
      host === '::1' || host.startsWith('fe8') || host.startsWith('fc') || host.startsWith('fd')
    );
  return false;
}

function checkedUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw known(400, 'INVALID_URL', 'url 不是合法 URL。');
  }
  if (!['http:', 'https:'].includes(url.protocol))
    throw known(400, 'INVALID_URL', '仅支持 http/https URL。');
  if (isPrivateHost(url.hostname))
    throw known(
      403,
      'PRIVATE_HOST_BLOCKED',
      '已拒绝访问本机/内网地址（防 SSRF 打到桥与本地服务）。公网 URL 不受影响。',
    );
  return url;
}

const BLOCKED_HEADERS = new Set(['host', 'content-length', 'connection', 'cookie']);
function checkedHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (BLOCKED_HEADERS.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  return out;
}

async function httpExchange(args, context, { methods }) {
  const method = args.method ?? methods[0];
  if (!methods.includes(method))
    throw known(400, 'INVALID_METHOD', `该工具仅支持 ${methods.join('/')}。`);
  const timeoutMs = args.timeoutMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;
  let url = checkedUrl(args.url);
  const redirects = [];
  for (let hop = 0; hop <= 5; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw known(504, 'HTTP_TIMEOUT', `请求超过 ${timeoutMs}ms 上限。`);
    const signals = [AbortSignal.timeout(remaining)];
    if (context.signal) signals.push(context.signal);
    let response;
    try {
      response = await fetch(url, {
        method: hop === 0 ? method : 'GET',
        headers: checkedHeaders(args.headers),
        body: hop === 0 && args.body !== undefined ? args.body : undefined,
        redirect: 'manual',
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      if (context.signal?.aborted) throw error;
      throw known(502, 'HTTP_FETCH_FAILED', `请求失败：${error.cause?.message ?? error.message}`);
    }
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.get('location')) {
      const next = checkedUrl(new URL(response.headers.get('location'), url).href);
      redirects.push({ from: url.href, status: response.status, to: next.href });
      await response.body?.cancel().catch(() => {});
      url = next;
      continue;
    }
    return { response, finalUrl: url.href, redirects };
  }
  throw known(502, 'HTTP_TOO_MANY_REDIRECTS', '重定向超过 5 次。');
}

async function readCapped(response, maxBytes) {
  const chunks = [];
  let total = 0;
  let truncated = false;
  if (response.body) {
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > maxBytes) {
        truncated = true;
        const keep = chunk.subarray(0, chunk.length - (total - maxBytes));
        if (keep.length) chunks.push(keep);
        await response.body.cancel().catch(() => {});
        break;
      }
      chunks.push(chunk);
    }
  }
  return { buffer: Buffer.concat(chunks), total, truncated };
}

const headerView = (response) =>
  Object.fromEntries([...response.headers.entries()].filter(([name]) => name !== 'set-cookie'));

// --- JSON ---------------------------------------------------------------

function parseJsonPath(query) {
  if (!query || query === '$' || query === '.') return [];
  const parts = [];
  const pattern = /(?:^|\.)([A-Za-z_$][\w$]*)|\[(\d+)\]|\["([^"]+)"\]|\['([^']+)'\]/g;
  let consumed = query.startsWith('$') ? 1 : 0;
  let match;
  while ((match = pattern.exec(query))) {
    if (match.index !== consumed && !(consumed === 0 && match.index === 0))
      throw known(400, 'INVALID_JSON_QUERY', `无法解析查询路径：${query}`);
    consumed = pattern.lastIndex;
    parts.push(match[2] !== undefined ? Number(match[2]) : (match[1] ?? match[3] ?? match[4]));
  }
  if (!parts.length || consumed !== query.length)
    throw known(400, 'INVALID_JSON_QUERY', `无法解析查询路径：${query}（示例 .a.b[0]）`);
  return parts;
}

// --- Script -------------------------------------------------------------

// Bootstrap source runs INSIDE the vm context, so every constructor it
// defines (TextEncoder/TextDecoder/Buffer/crypto/console/emit) belongs
// to the context realm — no host object or host function is handed in,
// only a JSON string (input/files/writeFiles/random pool). That keeps
// `constructor.constructor` from reaching the host realm and keeps
// require/process/fetch undefined (contract §4.6 red line, regression
// tested). Encoding APIs are pure JS implementations: the embedded
// Node is jitless and the vm realm ships none of these globals.
const SCRIPT_BOOTSTRAP = String.raw`
(() => {
  const data = JSON.parse(globalThis.__dataJson);
  delete globalThis.__dataJson;
  const logs = [];
  const emits = new Map();
  const declaredWrites = new Set(data.writeFiles);

  // ---- byte helpers ----
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  function bytesToBase64(bytes, urlSafe) {
    const table = urlSafe ? B64URL : B64;
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
      out += table[a >> 2];
      out += table[((a & 3) << 4) | ((b ?? 0) >> 4)];
      out += b === undefined ? '=' : table[((b & 15) << 2) | ((c ?? 0) >> 6)];
      out += c === undefined ? '=' : table[c & 63];
    }
    return urlSafe ? out.replace(/=+$/, '') : out;
  }
  function base64ToBytes(text) {
    const clean = String(text).replace(/[\t\n\f\r ]/g, '');
    if (/[^A-Za-z0-9+/_-]/.test(clean.replace(/=+$/, '')))
      throw new Error('Invalid base64 string');
    const body = clean.replace(/=+$/, '');
    const out = [];
    let acc = 0, bits = 0;
    for (const ch of body) {
      let value = B64.indexOf(ch);
      if (value < 0) value = B64URL.indexOf(ch);
      if (value < 0) throw new Error('Invalid base64 string');
      acc = (acc << 6) | value;
      bits += 6;
      if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); }
    }
    return new Uint8Array(out);
  }
  function encodeUtf8(text) {
    const out = [];
    for (let i = 0; i < text.length; i++) {
      let cp = text.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
          i++;
        } else cp = 0xfffd;
      } else if (cp >= 0xdc00 && cp <= 0xdfff) cp = 0xfffd;
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
      else if (cp < 0x10000)
        out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
      else
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    }
    return new Uint8Array(out);
  }
  function decodeUtf8(bytes, fatal) {
    let out = '';
    let i = 0;
    const fail = () => { if (fatal) throw new TypeError('The encoded data was not valid UTF-8'); return '�'; };
    while (i < bytes.length) {
      const a = bytes[i];
      if (a < 0x80) { out += String.fromCharCode(a); i++; continue; }
      let cp, extra, min;
      if ((a & 0xe0) === 0xc0) { cp = a & 31; extra = 1; min = 0x80; }
      else if ((a & 0xf0) === 0xe0) { cp = a & 15; extra = 2; min = 0x800; }
      else if ((a & 0xf8) === 0xf0) { cp = a & 7; extra = 3; min = 0x10000; }
      else { out += fail(); i++; continue; }
      let ok = i + extra < bytes.length;
      if (ok) {
        for (let j = 1; j <= extra; j++) {
          const b = bytes[i + j];
          if ((b & 0xc0) !== 0x80) { ok = false; break; }
          cp = (cp << 6) | (b & 63);
        }
      }
      if (!ok || cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        out += fail(); i++; continue;
      }
      out += String.fromCodePoint(cp);
      i += extra + 1;
    }
    return out;
  }
  function encodeUtf16le(text) {
    const out = new Uint8Array(text.length * 2);
    for (let i = 0; i < text.length; i++) {
      const cp = text.charCodeAt(i);
      out[i * 2] = cp & 255;
      out[i * 2 + 1] = cp >> 8;
    }
    return out;
  }
  function decodeUtf16le(bytes, fatal) {
    let out = '';
    const even = bytes.length - (bytes.length % 2);
    for (let i = 0; i < even; i += 2)
      out += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
    if (bytes.length % 2) {
      if (fatal) throw new TypeError('The encoded data was not valid UTF-16LE');
      out += '�';
    }
    return out;
  }
  const decodeLatin1 = (bytes) => {
    let out = '';
    for (let i = 0; i < bytes.length; i += 8192)
      out += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return out;
  };
  const encodeLatin1 = (text) => {
    const out = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 255;
    return out;
  };
  // GBK (WHATWG index passed in as data; decoded lazily).
  // gb18030 label maps here too: double-byte range only, the
  // four-byte gb18030 sequences are not decoded.
  let gbkTable = null;
  let gbkReverse = null;
  function loadGbkTable() {
    if (gbkTable) return gbkTable;
    const bytes = base64ToBytes(data.gbkTable);
    gbkTable = decodeUtf16le(bytes, false);
    return gbkTable;
  }
  function decodeGbk(bytes, fatal) {
    const table = loadGbkTable();
    let out = '';
    let i = 0;
    while (i < bytes.length) {
      const a = bytes[i];
      if (a < 0x80) { out += String.fromCharCode(a); i++; continue; }
      if (a === 0x80) { out += '\u20ac'; i++; continue; }
      const b = bytes[i + 1];
      if (a >= 0x81 && a <= 0xfe && b !== undefined && b >= 0x40 && b <= 0xfe && b !== 0x7f) {
        const index = (a - 0x81) * 190 + (b < 0x7f ? b - 0x40 : b - 0x41);
        out += table[index];
        i += 2;
        continue;
      }
      if (fatal) throw new TypeError('The encoded data was not valid GBK');
      out += '\ufffd';
      i++;
    }
    return out;
  }
  function encodeGbk(text) {
    if (!gbkReverse) {
      const table = loadGbkTable();
      gbkReverse = new Map();
      for (let index = 0; index < table.length; index++) {
        const ch = table[index];
        if (!gbkReverse.has(ch)) gbkReverse.set(ch, index);
      }
    }
    const out = [];
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (cp < 0x80) { out.push(cp); continue; }
      if (cp === 0x20ac) { out.push(0x80); continue; }
      const index = gbkReverse.get(ch);
      if (index === undefined) { out.push(0x3f); continue; }
      const lead = 0x81 + Math.floor(index / 190);
      const rest = index % 190;
      out.push(lead, rest < 0x3f ? rest + 0x40 : rest + 0x41);
    }
    return new Uint8Array(out);
  }
  function normalizeEncoding(label) {
    const name = String(label ?? 'utf-8').trim().toLowerCase();
    if (['utf-8', 'utf8', 'unicode-1-1-utf-8', 'unicode11utf8', 'unicode20utf8', 'x-unicode20utf8'].includes(name)) return 'utf-8';
    if (['utf-16le', 'utf-16', 'ucs-2', 'ucs2'].includes(name)) return 'utf-16le';
    if (['latin1', 'iso-8859-1', 'iso8859-1', 'iso88591', 'binary', 'windows-1252', 'ascii', 'us-ascii'].includes(name)) return 'latin1';
    if (['gbk', 'gb2312', 'gb_2312', 'gb-2312', 'gb18030', 'x-gbk', 'chinese', 'csiso58gb231280'].includes(name)) return 'gbk';
    if (['base64'].includes(name)) return 'base64';
    if (['base64url'].includes(name)) return 'base64url';
    if (['hex'].includes(name)) return 'hex';
    return null;
  }
  function toBytes(input) {
    if (input === undefined) return new Uint8Array(0);
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    throw new TypeError('Expected ArrayBuffer or TypedArray');
  }

  class TextEncoder {
    get encoding() { return 'utf-8'; }
    encode(text = '') { return encodeUtf8(String(text)); }
    encodeInto(text, destination) {
      const bytes = encodeUtf8(String(text));
      const written = Math.min(bytes.length, destination.length);
      destination.set(bytes.subarray(0, written));
      return { read: String(text).length, written };
    }
  }
  class TextDecoder {
    #encoding; #fatal; #ignoreBOM;
    constructor(label = 'utf-8', options = {}) {
      const encoding = normalizeEncoding(label);
      if (!encoding || encoding === 'base64' || encoding === 'base64url' || encoding === 'hex')
        throw new RangeError('Unsupported encoding: ' + label);
      this.#encoding = encoding;
      this.#fatal = Boolean(options && options.fatal);
      this.#ignoreBOM = Boolean(options && options.ignoreBOM);
    }
    get encoding() { return this.#encoding; }
    get fatal() { return this.#fatal; }
    get ignoreBOM() { return this.#ignoreBOM; }
    decode(input) {
      let bytes = toBytes(input);
      if (!this.#ignoreBOM) {
        if (this.#encoding === 'utf-8' && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
          bytes = bytes.subarray(3);
        else if (this.#encoding === 'utf-16le' && bytes[0] === 0xff && bytes[1] === 0xfe)
          bytes = bytes.subarray(2);
      }
      if (this.#encoding === 'utf-8') return decodeUtf8(bytes, this.#fatal);
      if (this.#encoding === 'utf-16le') return decodeUtf16le(bytes, this.#fatal);
      if (this.#encoding === 'gbk') return decodeGbk(bytes, this.#fatal);
      return decodeLatin1(bytes);
    }
  }

  function invalidChar() {
    const error = new Error('The string to be encoded contains characters outside of the Latin1 range.');
    error.name = 'InvalidCharacterError';
    return error;
  }
  function btoa(text) {
    const value = String(text);
    const bytes = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const cp = value.charCodeAt(i);
      if (cp > 255) throw invalidChar();
      bytes[i] = cp;
    }
    return bytesToBase64(bytes, false);
  }
  function atob(text) {
    return decodeLatin1(base64ToBytes(text));
  }

  // Read-only Buffer subset: from/toString/length/slice/equals/concat/
  // isBuffer (+ alloc/byteLength/compare). No allocUnsafe, no fs/memory
  // accessors — bytes only ever come from values the script already has.
  class Buffer extends Uint8Array {
    static from(value, encodingOrOffset, length) {
      if (typeof value === 'string') {
        const encoding = normalizeEncoding(encodingOrOffset ?? 'utf-8') ?? 'utf-8';
        if (encoding === 'base64' || encoding === 'base64url') return new Buffer(base64ToBytes(value));
        if (encoding === 'hex') {
          const clean = value.replace(/[^0-9a-fA-F]/g, '');
          const bytes = new Uint8Array(Math.floor(clean.length / 2));
          for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
          return new Buffer(bytes);
        }
        if (encoding === 'utf-16le') return new Buffer(encodeUtf16le(value));
        if (encoding === 'gbk') return new Buffer(encodeGbk(value));
        if (encoding === 'latin1') return new Buffer(encodeLatin1(value));
        return new Buffer(encodeUtf8(value));
      }
      if (value instanceof ArrayBuffer) {
        const offset = encodingOrOffset ?? 0;
        return new Buffer(new Uint8Array(value, offset, length));
      }
      if (ArrayBuffer.isView(value)) return new Buffer(toBytes(value));
      if (Array.isArray(value)) return new Buffer(Uint8Array.from(value));
      throw new TypeError('Buffer.from: unsupported value');
    }
    static alloc(size, fill = 0) {
      const buffer = new Buffer(size);
      if (fill) buffer.fill(typeof fill === 'number' ? fill & 255 : 0);
      return buffer;
    }
    static concat(list, totalLength) {
      const parts = list.map((item) => toBytes(item));
      const total = totalLength ?? parts.reduce((sum, part) => sum + part.length, 0);
      const out = new Buffer(total);
      let offset = 0;
      for (const part of parts) {
        if (offset >= total) break;
        out.set(part.subarray(0, total - offset), offset);
        offset += part.length;
      }
      return out;
    }
    static isBuffer(value) { return value instanceof Buffer; }
    static byteLength(text, encoding = 'utf-8') { return Buffer.from(String(text), encoding).length; }
    static isEncoding(name) { return normalizeEncoding(name) !== null; }
    toString(encoding = 'utf-8', start = 0, end = this.length) {
      const bytes = new Uint8Array(this.buffer, this.byteOffset, this.byteLength)
        .subarray(Math.max(0, start), Math.max(0, end));
      const name = normalizeEncoding(encoding) ?? 'utf-8';
      if (name === 'base64') return bytesToBase64(bytes, false);
      if (name === 'base64url') return bytesToBase64(bytes, true);
      if (name === 'hex') return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
      if (name === 'utf-16le') return decodeUtf16le(bytes, false);
      if (name === 'gbk') return decodeGbk(bytes, false);
      if (name === 'latin1') return decodeLatin1(bytes);
      return decodeUtf8(bytes, false);
    }
    slice(start = 0, end = this.length) {
      const from = start < 0 ? Math.max(0, this.length + start) : Math.min(start, this.length);
      const to = end < 0 ? Math.max(0, this.length + end) : Math.min(end, this.length);
      return new Buffer(this.buffer, this.byteOffset + from, Math.max(0, to - from));
    }
    equals(other) {
      const bytes = toBytes(other);
      if (bytes.length !== this.length) return false;
      for (let i = 0; i < this.length; i++) if (this[i] !== bytes[i]) return false;
      return true;
    }
    compare(other) {
      const bytes = toBytes(other);
      const shared = Math.min(this.length, bytes.length);
      for (let i = 0; i < shared; i++) if (this[i] !== bytes[i]) return this[i] < bytes[i] ? -1 : 1;
      return this.length === bytes.length ? 0 : this.length < bytes.length ? -1 : 1;
    }
    toJSON() { return { type: 'Buffer', data: [...this] }; }
  }

  // Randomness: host seeds a byte pool per run (data only); crypto
  // consumes it inside the context. Exhaustion is an honest error.
  const pool = base64ToBytes(data.randomPool);
  let poolOffset = 0;
  function randomFill(bytes) {
    if (poolOffset + bytes.length > pool.length)
      throw new Error('crypto random pool exhausted for this script run');
    bytes.set(pool.subarray(poolOffset, poolOffset + bytes.length));
    poolOffset += bytes.length;
    return bytes;
  }
  // crypto.subtle.digest: pure-JS SHA-256 / SHA-1 / MD5 (the vm
  // realm has no host crypto; file checksum verification is the
  // use case). Async signature matches WebCrypto.
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const rotl = (x, n) => (x << n) | (x >>> (32 - n));
  function padMessage(bytes, littleEndianLength) {
    const bitLength = bytes.length * 8;
    const total = (((bytes.length + 9 + 63) >> 6) << 6);
    const out = new Uint8Array(total);
    out.set(bytes);
    out[bytes.length] = 0x80;
    const view = new DataView(out.buffer);
    if (littleEndianLength) {
      view.setUint32(total - 8, bitLength >>> 0, true);
      view.setUint32(total - 4, Math.floor(bitLength / 4294967296), true);
    } else {
      view.setUint32(total - 4, bitLength >>> 0, false);
      view.setUint32(total - 8, Math.floor(bitLength / 4294967296), false);
    }
    return out;
  }
  function wordsToBytes(words, littleEndian) {
    const out = new Uint8Array(words.length * 4);
    const view = new DataView(out.buffer);
    words.forEach((word, i) => view.setUint32(i * 4, word >>> 0, littleEndian));
    return out;
  }
  const SHA256_K = [
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
  function sha256(bytes) {
    const h = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    const padded = padMessage(bytes, false);
    const view = new DataView(padded.buffer);
    const w = new Uint32Array(64);
    for (let block = 0; block < padded.length; block += 64) {
      for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4, false);
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      let [a, b, c, d, e, f, g, hh] = h;
      for (let i = 0; i < 64; i++) {
        const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const temp1 = (hh + s1 + ch + SHA256_K[i] + w[i]) | 0;
        const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (s0 + maj) | 0;
        hh = g; g = f; f = e; e = (d + temp1) | 0;
        d = c; c = b; b = a; a = (temp1 + temp2) | 0;
      }
      h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
      h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
    }
    return wordsToBytes(h, false);
  }
  function sha1(bytes) {
    const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
    const padded = padMessage(bytes, false);
    const view = new DataView(padded.buffer);
    const w = new Uint32Array(80);
    for (let block = 0; block < padded.length; block += 64) {
      for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4, false);
      for (let i = 16; i < 80; i++)
        w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
      let [a, b, c, d, e] = h;
      for (let i = 0; i < 80; i++) {
        let f, k;
        if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
        else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
        else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
        else { f = b ^ c ^ d; k = 0xca62c1d6; }
        const temp = (rotl(a, 5) + f + e + k + w[i]) | 0;
        e = d; d = c; c = rotl(b, 30); b = a; a = temp;
      }
      h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0;
      h[3] = (h[3] + d) | 0; h[4] = (h[4] + e) | 0;
    }
    return wordsToBytes(h, false);
  }
  const MD5_S = [
    7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,
    5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
    4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,
    6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
  const MD5_K = Array.from({ length: 64 }, (_, i) =>
    Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296));
  function md5(bytes) {
    const h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
    const padded = padMessage(bytes, true);
    const view = new DataView(padded.buffer);
    for (let block = 0; block < padded.length; block += 64) {
      const m = [];
      for (let i = 0; i < 16; i++) m.push(view.getUint32(block + i * 4, true));
      let [a, b, c, d] = h;
      for (let i = 0; i < 64; i++) {
        let f, g;
        if (i < 16) { f = (b & c) | (~b & d); g = i; }
        else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
        else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
        else { f = c ^ (b | ~d); g = (7 * i) % 16; }
        const temp = d;
        d = c;
        c = b;
        b = (b + rotl((a + f + MD5_K[i] + m[g]) | 0, MD5_S[i])) | 0;
        a = temp;
      }
      h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0;
      h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    }
    return wordsToBytes(h, true);
  }
  const subtle = Object.freeze({
    async digest(algorithm, data) {
      const name = String(
        typeof algorithm === 'string' ? algorithm : algorithm && algorithm.name,
      ).toUpperCase();
      const bytes = toBytes(data);
      if (name === 'SHA-256') return sha256(bytes).buffer;
      if (name === 'SHA-1') return sha1(bytes).buffer;
      if (name === 'MD5') return md5(bytes).buffer;
      throw new Error('Unsupported digest algorithm: ' + name + ' (SHA-256/SHA-1/MD5)');
    },
  });
  const crypto = Object.freeze({
    subtle,
    randomUUID() {
      const bytes = randomFill(new Uint8Array(16));
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
      return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
    },
    getRandomValues(view) {
      if (!ArrayBuffer.isView(view) || view instanceof DataView)
        throw new TypeError('getRandomValues expects an integer TypedArray');
      if (view.byteLength > 65536) throw new Error('getRandomValues quota exceeded (65536 bytes)');
      randomFill(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
      return view;
    },
  });

  const push = (level) => (...items) => {
    if (logs.length < 200)
      logs.push(level + ': ' + items.map((item) =>
        typeof item === 'string' ? item : JSON.stringify(item)).join(' ').slice(0, 2000));
  };

  globalThis.input = data.input;
  globalThis.files = Object.freeze(data.files);
  globalThis.emit = (path, content) => {
    if (!declaredWrites.has(path))
      throw new Error('emit path not declared in writeFiles: ' + path);
    if (typeof content !== 'string') throw new TypeError('emit content must be a string');
    const bytes = encodeUtf8(content).length;
    if (bytes > 262144) throw new Error('emit content exceeds 256KB limit: ' + path);
    emits.set(path, content);
    return bytes;
  };
  globalThis.console = { log: push('log'), info: push('info'), warn: push('warn'), error: push('error') };
  globalThis.TextEncoder = TextEncoder;
  globalThis.TextDecoder = TextDecoder;
  globalThis.atob = atob;
  globalThis.btoa = btoa;
  globalThis.Buffer = Buffer;
  globalThis.crypto = crypto;

  return () => JSON.stringify({
    logs,
    emits: [...emits.entries()].map(([path, content]) => ({ path, content })),
  });
})()
`;

const SCRIPT_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');
(async () => {
  const context = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  });
  context.__dataJson = workerData.dataJson;
  const collect = new vm.Script(workerData.bootstrap, { filename: 'script_bootstrap.js' })
    .runInContext(context);
  const script = new vm.Script('(async () => {\\n' + workerData.code + '\\n})()', {
    filename: 'script_run.js',
  });
  const value = await script.runInContext(context, { timeout: workerData.timeoutMs });
  let resultJson = null;
  if (value !== undefined) {
    resultJson = JSON.stringify(value);
    if (resultJson === undefined) throw new Error('返回值不可 JSON 序列化');
    if (resultJson.length > 262144) throw new Error('返回值超过 256KB 上限');
  }
  parentPort.postMessage({ ok: true, resultJson, collectedJson: collect() });
})().catch((error) => {
  parentPort.postMessage({ ok: false, error: String(error && error.message || error) });
});
`;

function declaredPaths(value, field) {
  const paths = value ?? [];
  if (!Array.isArray(paths) || paths.length > SCRIPT_MAX_FILES)
    throw known(
      400,
      'SCRIPT_FILES_INVALID',
      `${field} 应为不超过 ${SCRIPT_MAX_FILES} 项的路径数组。`,
    );
  const seen = new Set();
  for (const entry of paths) {
    if (typeof entry !== 'string' || !entry || entry.length > 1024)
      throw known(400, 'SCRIPT_FILES_INVALID', `${field} 每项应为 1–1024 字符的相对路径。`);
    if (seen.has(entry)) throw known(400, 'SCRIPT_FILES_INVALID', `${field} 路径重复：${entry}`);
    seen.add(entry);
  }
  return paths;
}

// Pre-read declared files host-side (worker only receives contents).
// Same confinement as file_read: existingTarget realpath check, NOFOLLOW
// open, dev/ino re-check, binary rejection. Total cap protects the
// tight-memory phone from one giant preload.
async function readDeclaredFiles(root, readFiles) {
  const files = {};
  let total = 0;
  for (const relative of readFiles) {
    const target = await existingTarget(root, relative);
    const stat = await lstat(target);
    if (!stat.isFile()) throw known(400, 'TOOL_PATH_NOT_FILE', `该路径不是文件：${relative}`);
    total += stat.size;
    if (total > SCRIPT_READ_TOTAL_MAX_BYTES)
      throw known(
        413,
        'SCRIPT_READ_TOO_LARGE',
        `readFiles 总大小超过 ${SCRIPT_READ_TOTAL_MAX_BYTES} 字节上限。`,
      );
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino)
        throw known(409, 'TOOL_PATH_CHANGED', `文件在读取时发生变化，请重试：${relative}`);
      const buffer = await handle.readFile();
      if (buffer.includes(0))
        throw known(415, 'TOOL_BINARY_FILE', `该文件疑似二进制，readFiles 仅读取文本：${relative}`);
      try {
        files[relative] = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      } catch {
        throw known(415, 'TOOL_BINARY_FILE', `该文件不是 UTF-8 文本：${relative}`);
      }
    } finally {
      await handle.close();
    }
  }
  return files;
}

// Validate declared write targets before the script runs, so a bad path
// fails fast and the approval card shows exactly what may be written.
function validateWriteTargets(root, writeFiles) {
  const targets = new Map();
  for (const relative of writeFiles) {
    const target = lexicalTarget(root, relative);
    if (target === root) throw known(400, 'TOOL_PATH_NOT_FILE', '不能把项目根目录当作文件写入。');
    if (targets.has(target))
      throw known(400, 'SCRIPT_FILES_INVALID', `writeFiles 路径指向同一文件：${relative}`);
    targets.set(target, relative);
  }
  return targets;
}

// Host-side write-back for emit(): only pre-declared paths, same
// confinement as file_write (parent realpath inside project, symlink
// target refused, NOFOLLOW). All targets are preflighted before any
// byte is written.
async function writeEmittedFiles(root, emits) {
  const prepared = [];
  for (const { path: relative, content } of emits) {
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > SCRIPT_EMIT_MAX_BYTES)
      throw known(
        413,
        'TOOL_WRITE_TOO_LARGE',
        `emit 内容超过 ${SCRIPT_EMIT_MAX_BYTES} 字节上限：${relative}`,
      );
    const target = lexicalTarget(root, relative);
    const parent = path.dirname(target);
    await mkdir(parent, { recursive: true });
    const actualParent = await realpath(parent).catch(() => null);
    if (!actualParent || !(actualParent === root || actualParent.startsWith(`${root}${path.sep}`)))
      throw known(403, 'PATH_OUTSIDE_PROJECT', '父目录经符号链接指向项目目录外，已拒绝。');
    const finalTarget = path.join(actualParent, path.basename(target));
    const existing = await lstat(finalTarget).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (existing?.isSymbolicLink())
      throw known(403, 'PATH_OUTSIDE_PROJECT', '目标是符号链接，已拒绝写入。');
    if (existing && !existing.isFile())
      throw known(400, 'TOOL_PATH_NOT_FILE', `该路径不是文件：${relative}`);
    prepared.push({ relative, content, bytes, finalTarget });
  }
  const written = [];
  for (const item of prepared) {
    const flags =
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);
    const handle = await open(item.finalTarget, flags, 0o644);
    try {
      await handle.write(item.content, null, 'utf8');
      const stat = await handle.stat();
      written.push({
        path: displayPath(root, item.finalTarget),
        bytesWritten: item.bytes,
        size: stat.size,
      });
    } finally {
      await handle.close();
    }
  }
  return written;
}

async function runScript(args, context, resolveProjectDirectory) {
  const timeoutMs = args.timeoutMs ?? 10_000;
  const readFiles = declaredPaths(args.readFiles, 'readFiles');
  const writeFiles = declaredPaths(args.writeFiles, 'writeFiles');
  let root = null;
  let files = {};
  if (readFiles.length || writeFiles.length) {
    root = await projectRoot(resolveProjectDirectory, context);
    validateWriteTargets(root, writeFiles);
    files = await readDeclaredFiles(root, readFiles);
  }
  const outcome = await new Promise((resolve, reject) => {
    const worker = new Worker(SCRIPT_WORKER, {
      eval: true,
      workerData: {
        code: args.code,
        bootstrap: SCRIPT_BOOTSTRAP,
        dataJson: JSON.stringify({
          input: args.input ?? null,
          files,
          writeFiles,
          randomPool: randomBytes(256 * 1024).toString('base64'),
          gbkTable: GBK_TABLE_BASE64,
        }),
        timeoutMs,
      },
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
    });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      context.signal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      fn(value);
    };
    const timer = setTimeout(
      () =>
        finish(
          reject,
          known(504, 'SCRIPT_TIMEOUT', `脚本超过 ${timeoutMs}ms 上限，已终止 worker。`),
        ),
      timeoutMs + 1000,
    );
    const onAbort = () =>
      finish(reject, known(499, 'SCRIPT_CANCELLED', '脚本已取消，worker 已终止。'));
    if (context.signal?.aborted) return onAbort();
    context.signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (message) => {
      if (!message.ok)
        return finish(reject, known(400, 'SCRIPT_FAILED', `脚本执行失败：${message.error}`));
      finish(resolve, {
        result: message.resultJson === null ? null : JSON.parse(message.resultJson),
        collected: JSON.parse(message.collectedJson),
      });
    });
    worker.once('error', (error) =>
      finish(reject, known(500, 'SCRIPT_WORKER_FAILED', `脚本 worker 失败：${error.message}`)),
    );
    worker.once('exit', (code) => {
      if (code !== 0)
        finish(
          reject,
          known(
            500,
            'SCRIPT_WORKER_EXITED',
            `脚本 worker 异常退出（code=${code}，可能内存超限）。`,
          ),
        );
    });
  });
  // Writes land only after the script succeeded; a failed script emits
  // nothing to disk.
  const writtenFiles = outcome.collected.emits.length
    ? await writeEmittedFiles(root, outcome.collected.emits)
    : [];
  return {
    result: outcome.result,
    logs: outcome.collected.logs,
    timeoutMs,
    ...(readFiles.length ? { readFiles } : {}),
    ...(writtenFiles.length ? { writtenFiles } : {}),
  };
}

// --- SQLite -------------------------------------------------------------

async function openSqlite(target, { readOnly }) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    throw known(501, 'SQLITE_UNAVAILABLE', '当前 Node 运行时不带 node:sqlite。');
  }
  try {
    return new DatabaseSync(target, { readOnly });
  } catch (error) {
    throw known(400, 'SQLITE_OPEN_FAILED', `打开数据库失败：${error.message}`);
  }
}

const jsonSafeRow = (row) =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      typeof value === 'bigint'
        ? Number(value)
        : value instanceof Uint8Array
          ? { base64: Buffer.from(value).toString('base64') }
          : value,
    ]),
  );

// --- Definitions --------------------------------------------------------

const headersSchema = {
  type: 'object',
  maxProperties: 32,
  additionalProperties: { type: 'string', maxLength: 4096 },
};
const timeoutSchema = { type: 'integer', minimum: 100, maximum: 110_000 };

export function computeToolDefinitions(resolveProjectDirectory) {
  return [
    {
      id: 'http.fetch',
      name: 'http_fetch',
      description:
        '抓取公网 http/https URL（GET/HEAD，自动跟随重定向并回报链路）。等价 curl -sSL；响应体有上限，JSON 响应自动解析到 json 字段。本机/内网地址被拒绝。',
      sideEffects: 'none',
      risk: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', minLength: 1, maxLength: 4096 },
          method: { type: 'string', enum: ['GET', 'HEAD'] },
          headers: headersSchema,
          maxBytes: { type: 'integer', minimum: 1, maximum: HTTP_RESPONSE_MAX_BYTES },
          timeoutMs: timeoutSchema,
        },
        required: ['url'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const { response, finalUrl, redirects } = await httpExchange(args, context, {
          methods: ['GET', 'HEAD'],
        });
        const { buffer, truncated } = await readCapped(response, args.maxBytes ?? 256 * 1024);
        const contentType = response.headers.get('content-type') ?? '';
        const text = buffer.toString('utf8');
        let json = null;
        if (!truncated && /json/i.test(contentType)) {
          try {
            json = JSON.parse(text);
          } catch {}
        }
        return {
          status: response.status,
          finalUrl,
          redirects,
          headers: headerView(response),
          contentType,
          body: text,
          ...(json !== null ? { json } : {}),
          bytesRead: buffer.length,
          truncated,
        };
      },
    },
    {
      id: 'http.request',
      name: 'http_request',
      description:
        '向公网 URL 发 POST/PUT/PATCH/DELETE 请求（body 为字符串，JSON 请自行 stringify 并设 Content-Type）。有副作用，走审批。本机/内网地址被拒绝。',
      sideEffects: 'unknown',
      risk: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', minLength: 1, maxLength: 4096 },
          method: { type: 'string', enum: ['POST', 'PUT', 'PATCH', 'DELETE'] },
          headers: headersSchema,
          body: { type: 'string', maxLength: 256 * 1024 },
          maxBytes: { type: 'integer', minimum: 1, maximum: HTTP_RESPONSE_MAX_BYTES },
          timeoutMs: timeoutSchema,
        },
        required: ['url', 'method'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const { response, finalUrl, redirects } = await httpExchange(args, context, {
          methods: ['POST', 'PUT', 'PATCH', 'DELETE'],
        });
        const { buffer, truncated } = await readCapped(response, args.maxBytes ?? 256 * 1024);
        return {
          status: response.status,
          finalUrl,
          redirects,
          headers: headerView(response),
          body: buffer.toString('utf8'),
          bytesRead: buffer.length,
          truncated,
        };
      },
    },
    {
      id: 'http.download',
      name: 'http_download',
      description:
        '下载公网 URL 到当前项目目录内文件（相对路径，父目录自动创建），回报大小与 sha256。等价 curl -o；上限 10MB，防磁盘塞爆。',
      sideEffects: 'write',
      risk: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', minLength: 1, maxLength: 4096 },
          path: { type: 'string', minLength: 1, maxLength: 1024 },
          headers: headersSchema,
          maxBytes: { type: 'integer', minimum: 1, maximum: HTTP_DOWNLOAD_MAX_BYTES },
          timeoutMs: timeoutSchema,
        },
        required: ['url', 'path'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const root = await projectRoot(resolveProjectDirectory, context);
        const target = lexicalTarget(root, args.path);
        if (target === root) throw known(400, 'TOOL_PATH_NOT_FILE', '不能把项目根目录当作文件。');
        const parent = path.dirname(target);
        await mkdir(parent, { recursive: true });
        const actualParent = await realpath(parent).catch(() => null);
        if (
          !actualParent ||
          !(actualParent === root || actualParent.startsWith(`${root}${path.sep}`))
        )
          throw known(403, 'PATH_OUTSIDE_PROJECT', '父目录经符号链接指向项目目录外，已拒绝。');
        const finalTarget = path.join(actualParent, path.basename(target));
        const existing = await lstat(finalTarget).catch(() => null);
        if (existing?.isSymbolicLink())
          throw known(403, 'PATH_OUTSIDE_PROJECT', '目标是符号链接，已拒绝写入。');
        const maxBytes = args.maxBytes ?? HTTP_DOWNLOAD_MAX_BYTES;
        const { response, finalUrl, redirects } = await httpExchange(
          { ...args, method: 'GET' },
          context,
          { methods: ['GET'] },
        );
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw known(502, 'HTTP_DOWNLOAD_FAILED', `下载失败，HTTP ${response.status}。`);
        }
        const hash = createHash('sha256');
        let total = 0;
        const stream = createWriteStream(finalTarget);
        try {
          for await (const chunk of response.body) {
            total += chunk.length;
            if (total > maxBytes) {
              await response.body.cancel().catch(() => {});
              throw known(
                413,
                'HTTP_DOWNLOAD_TOO_LARGE',
                `下载超过 ${maxBytes} 字节上限，已中止并删除半成品。`,
              );
            }
            hash.update(chunk);
            if (!stream.write(chunk)) await new Promise((resolve) => stream.once('drain', resolve));
          }
          await new Promise((resolve, reject) => stream.end((e) => (e ? reject(e) : resolve())));
        } catch (error) {
          stream.destroy();
          await unlink(finalTarget).catch(() => {});
          throw error;
        }
        return {
          path: displayPath(root, finalTarget),
          projectRoot: root,
          status: response.status,
          finalUrl,
          redirects,
          size: total,
          sha256: hash.digest('hex'),
        };
      },
    },
    {
      id: 'json.query',
      name: 'json_query',
      description:
        '解析 JSON 并按路径取值（等价 jq）。text 与 path（项目内相对路径）二选一；query 形如 .a.b[0]，op=get 取值 / keys 列键 / length 长度 / type 类型。',
      sideEffects: 'none',
      risk: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', maxLength: 1024 * 1024 },
          path: { type: 'string', minLength: 1, maxLength: 1024 },
          query: { type: 'string', maxLength: 512 },
          op: { type: 'string', enum: ['get', 'keys', 'length', 'type'] },
        },
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        if ((args.text === undefined) === (args.path === undefined))
          throw known(400, 'INVALID_JSON_INPUT', 'text 与 path 恰好提供一个。');
        let raw = args.text;
        if (args.path !== undefined) {
          const root = await projectRoot(resolveProjectDirectory, context);
          const target = await existingTarget(root, args.path);
          const stat = await lstat(target);
          if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
            throw known(413, 'JSON_FILE_TOO_LARGE', 'JSON 文件不存在或超过 4MB 上限。');
          raw = await readFile(target, 'utf8');
        }
        let value;
        try {
          value = JSON.parse(raw);
        } catch (error) {
          throw known(400, 'INVALID_JSON', `JSON 解析失败：${error.message}`);
        }
        for (const part of parseJsonPath(args.query ?? '.')) {
          if (value === null || typeof value !== 'object' || !(part in value))
            throw known(
              404,
              'JSON_PATH_NOT_FOUND',
              `路径不存在：${args.query}（断在 ${String(part)}）`,
            );
          value = value[part];
        }
        const op = args.op ?? 'get';
        if (op === 'keys') {
          if (value === null || typeof value !== 'object')
            throw known(400, 'JSON_NOT_OBJECT', 'keys 仅适用于对象/数组。');
          return { keys: Object.keys(value) };
        }
        if (op === 'length')
          return {
            length:
              typeof value === 'string' || Array.isArray(value)
                ? value.length
                : value && typeof value === 'object'
                  ? Object.keys(value).length
                  : null,
          };
        if (op === 'type')
          return { type: Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value };
        const encoded = JSON.stringify(value);
        if (encoded.length > 256 * 1024)
          throw known(413, 'JSON_RESULT_TOO_LARGE', '结果超过 256KB，请用更深的 query 缩小范围。');
        return { value };
      },
    },
    {
      id: 'script.run',
      name: 'script_run',
      description:
        '在受控 worker 里跑一段 JavaScript（等价解释器）：无 require/process/fs/网络，input 为传入 JSON，console.log 收集到 logs，return 返回 JSON 值。含 TextEncoder/TextDecoder（utf-8/utf-16le/latin1/gbk，gb18030 按 gbk 双字节解）、atob/btoa、Buffer 只读子集（from/toString/slice/equals/concat/isBuffer，支持 gbk）、crypto.randomUUID/getRandomValues/subtle.digest（SHA-256/SHA-1/MD5）。readFiles 预声明项目内相对路径（≤20 项、总计 ≤8MB），内容以 files[路径] 注入；writeFiles 预声明输出路径，脚本内 emit(路径, 内容) 提交、宿主校验后落盘（单文件 ≤256KB）。超时与内存有上限，崩了只死 worker。',
      sideEffects: 'execute',
      risk: 'execute',
      inputSchema: {
        type: 'object',
        properties: {
          code: { type: 'string', minLength: 1, maxLength: 64 * 1024 },
          input: {},
          readFiles: {
            type: 'array',
            maxItems: SCRIPT_MAX_FILES,
            items: { type: 'string', minLength: 1, maxLength: 1024 },
          },
          writeFiles: {
            type: 'array',
            maxItems: SCRIPT_MAX_FILES,
            items: { type: 'string', minLength: 1, maxLength: 1024 },
          },
          timeoutMs: { type: 'integer', minimum: 100, maximum: SCRIPT_MAX_TIMEOUT_MS },
        },
        required: ['code'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      execute: (args, context) => runScript(args, context, resolveProjectDirectory),
    },
    {
      id: 'sqlite.query',
      name: 'sqlite_query',
      description:
        '只读查询项目目录内的 SQLite 数据库（SELECT/WITH/PRAGMA/EXPLAIN，params 为 ? 占位参数数组）。数据库以 readOnly 打开，不会改文件。',
      sideEffects: 'none',
      risk: 'read',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 1024 },
          sql: { type: 'string', minLength: 1, maxLength: 8192 },
          params: { type: 'array', maxItems: 64 },
          maxRows: { type: 'integer', minimum: 1, maximum: SQLITE_MAX_ROWS },
        },
        required: ['path', 'sql'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        if (!/^\s*(select|with|pragma|explain)\b/i.test(args.sql) || /;\s*\S/.test(args.sql))
          throw known(
            400,
            'SQLITE_READONLY',
            'sqlite_query 仅接受单条 SELECT/WITH/PRAGMA/EXPLAIN；写操作用 sqlite_exec。',
          );
        const root = await projectRoot(resolveProjectDirectory, context);
        const target = await existingTarget(root, args.path);
        const db = await openSqlite(target, { readOnly: true });
        try {
          const rows = db.prepare(args.sql).all(...(args.params ?? []));
          const maxRows = args.maxRows ?? 200;
          return {
            path: displayPath(root, target),
            rows: rows.slice(0, maxRows).map(jsonSafeRow),
            rowCount: rows.length,
            truncated: rows.length > maxRows,
          };
        } catch (error) {
          if (error.code) throw error;
          throw known(400, 'SQLITE_QUERY_FAILED', `查询失败：${error.message}`);
        } finally {
          db.close();
        }
      },
    },
    {
      id: 'sqlite.exec',
      name: 'sqlite_exec',
      description:
        '对项目目录内的 SQLite 数据库执行写语句（CREATE/INSERT/UPDATE/DELETE 等，params 为 ? 占位参数；文件不存在则创建）。回报 changes 与 lastInsertRowid。',
      sideEffects: 'write',
      risk: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, maxLength: 1024 },
          sql: { type: 'string', minLength: 1, maxLength: 8192 },
          params: { type: 'array', maxItems: 64 },
        },
        required: ['path', 'sql'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      async execute(args, context) {
        const root = await projectRoot(resolveProjectDirectory, context);
        const target = lexicalTarget(root, args.path);
        if (target === root) throw known(400, 'TOOL_PATH_NOT_FILE', '不能把项目根目录当作数据库。');
        const parent = path.dirname(target);
        await mkdir(parent, { recursive: true });
        const actualParent = await realpath(parent).catch(() => null);
        if (
          !actualParent ||
          !(actualParent === root || actualParent.startsWith(`${root}${path.sep}`))
        )
          throw known(403, 'PATH_OUTSIDE_PROJECT', '父目录经符号链接指向项目目录外，已拒绝。');
        const finalTarget = path.join(actualParent, path.basename(target));
        const existing = await lstat(finalTarget).catch(() => null);
        if (existing?.isSymbolicLink())
          throw known(403, 'PATH_OUTSIDE_PROJECT', '目标是符号链接，已拒绝写入。');
        const db = await openSqlite(finalTarget, { readOnly: false });
        try {
          const result = db.prepare(args.sql).run(...(args.params ?? []));
          return {
            path: displayPath(root, finalTarget),
            changes: Number(result.changes),
            lastInsertRowid: Number(result.lastInsertRowid),
          };
        } catch (error) {
          throw known(400, 'SQLITE_EXEC_FAILED', `执行失败：${error.message}`);
        } finally {
          db.close();
        }
      },
    },
  ];
}
