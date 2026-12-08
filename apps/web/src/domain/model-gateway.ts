// UI drafts, not Magpie wire payloads. The management adapter owns translation,
// validation against the actual gateway version, and every remote side effect.
export type RoutingTab = 'providers' | 'usage' | 'redaction' | 'plugins' | 'settings' | 'magpie';
export type ModelProtocol = 'chat' | 'responses' | 'anthropic' | 'gemini';
export type CandidateStrategy = 'order' | 'manual';

export interface ProviderDraft {
  name: string;
  protocol: ModelProtocol;
  address: string;
  models: string;
}

export const MODEL_PROTOCOLS: { id: ModelProtocol; label: string }[] = [
  { id: 'chat', label: 'OpenAI · Chat Completions' },
  { id: 'responses', label: 'OpenAI · Responses' },
  { id: 'anthropic', label: 'Anthropic · Messages' },
  { id: 'gemini', label: 'Google · Gemini' },
];

export const GATEWAY_UI_STATUS = {
  source: 'magpie',
  management: 'not_connected',
  inference: 'not_connected',
  label: 'Magpie 未接入',
} as const;

export type DraftCheck = { ok: true; value: string } | { ok: false; error: string };

/** Syntax only: this function never checks reachability, permissions or identity. */
export function checkHttpAddress(value: string): DraftCheck {
  const text = value.trim();
  if (!/^https?:\/\//i.test(text) || text.length > 2048 || /[\s\u0000-\u001f\u007f]/u.test(text))
    return { ok: false, error: '请填写有效的 http:// 或 https:// 地址。' };
  try {
    const url = new URL(text);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname)
      return { ok: false, error: '地址需以 http:// 或 https:// 开头。' };
    if (url.username || url.password) return { ok: false, error: '请使用不含账号或密钥的地址。' };
    if (url.search || url.hash) return { ok: false, error: '服务地址不包含查询参数或页面片段。' };
    return { ok: true, value: url.href };
  } catch {
    return { ok: false, error: '地址格式有误，请核对主机和端口。' };
  }
}

export function modelIdsInDraft(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[\s,，]+/u)
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ];
}

export function checkProviderDraft(draft: ProviderDraft): DraftCheck {
  if (!draft.name.trim() || draft.name.trim().length > 80)
    return { ok: false, error: '供应商名称需为 1–80 个字符。' };
  if (!MODEL_PROTOCOLS.some(({ id }) => id === draft.protocol))
    return { ok: false, error: '请选择支持的协议。' };
  const address = checkHttpAddress(draft.address);
  if (!address.ok) return address;
  const ids = modelIdsInDraft(draft.models);
  if (draft.models.length > 4096 || ids.length > 50 || ids.some((id) => id.length > 200))
    return { ok: false, error: '模型 ID 最多 50 个，每个不超过 200 个字符。' };
  return { ok: true, value: '草稿格式有效；尚未提交到 Magpie。' };
}

export function addCandidate(candidates: readonly string[], value: string): DraftCheck {
  const id = value.trim();
  if (!id || id.length > 200 || /\s/u.test(id))
    return { ok: false, error: '请填写不含空白的模型入口 ID，最多 200 个字符。' };
  if (candidates.length >= 16) return { ok: false, error: '当前编辑器最多预览 16 个候选。' };
  if (candidates.includes(id)) return { ok: false, error: '这个候选已经在列表中。' };
  return { ok: true, value: id };
}

export function moveCandidate(candidates: readonly string[], from: number, to: number): string[] {
  const copy = [...candidates];
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 0 ||
    to < 0 ||
    from >= copy.length ||
    to >= copy.length
  )
    return copy;
  const [member] = copy.splice(from, 1);
  copy.splice(to, 0, member);
  return copy;
}

export interface RedactionPrefixDraft {
  kind: string;
  prefix: string;
}

// Mirrors the documented kind normalization for the draft label, not the full
// masking engine. Regex rules remain Go RE2's responsibility on the gateway.
export function normalizeRedactionKind(value: string): string {
  let kind = value
    .trim()
    .toUpperCase()
    .replace(/[ .-]/g, '_')
    .replace(/[^A-Z0-9_]/g, '')
    .replace(/^_+|_+$/g, '');
  if (!kind) return 'CUSTOM';
  if (!/^[A-Z]/.test(kind)) kind = `CUSTOM_${kind}`;
  return kind.slice(0, 24).replace(/_+$/g, '');
}

/** Bounded, literal prefix preview, not Magpie's full masking result. */
export function previewPrefixRedaction(text: string, draft: RedactionPrefixDraft): DraftCheck {
  const prefix = draft.prefix.trim();
  const bytes = new TextEncoder().encode(prefix).length;
  if (bytes < 3 || bytes > 64) return { ok: false, error: '匹配前缀需为 3–64 个 UTF-8 字节。' };
  if (text.length > 4000 || draft.kind.length > 80)
    return { ok: false, error: '预览文本最多 4000 个字符，内容类型最多 80 个字符。' };
  const placeholder = `【${normalizeRedactionKind(draft.kind)}】`;
  let cursor = 0;
  let output = '';
  while (cursor < text.length) {
    const start = text.indexOf(prefix, cursor);
    if (start < 0) {
      output += text.slice(cursor);
      break;
    }
    let end = start + prefix.length;
    while (end < text.length && /[A-Za-z0-9_-]/.test(text[end])) end++;
    if (end - start - prefix.length < 8) {
      output += text.slice(cursor, start + 1);
      cursor = start + 1;
      continue;
    }
    output += text.slice(cursor, start) + placeholder;
    cursor = end;
  }
  return { ok: true, value: output };
}
