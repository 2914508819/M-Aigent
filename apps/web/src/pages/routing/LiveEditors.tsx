import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { Modal } from '../../components';
import { checkHttpAddress, modelIdsInDraft, moveCandidate, normalizeRedactionKind, MODEL_PROTOCOLS } from '../../domain/model-gateway';
import type { GatewayGroup, GatewayGroupInput, GatewayProtocol, GatewayProvider, GatewayProviderInput, GatewayRedactRule } from '../../gateway-runtime';

export type GatewayMutation = (operation: () => Promise<unknown>) => Promise<boolean>;
export const GROUP_ROUTINGS = [
  ['', '智能 · Magpie 默认'], ['order', '按顺序'], ['manual', '手动指定'],
  ['rotate', '轮换'], ['usage', '最少用量'], ['pace', '配额节奏'],
  ['weight', '权重'], ['free', '免费优先'], ['fast', '最快响应'],
  ['cheap', '最低价格'], ['drain', '依次用尽'], ['pace-drain', '按节奏用尽'],
  ['expiring', '即将过期免费额度优先'], ['free-cheap', '免费后最低价格'], ['fit', '最小合适上下文'],
] as const;

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return <><label className="field-label" htmlFor={id}>{label}</label>{children}</>;
}
function Actions({ blocked, onClose, label = '保存到 Magpie' }: { blocked: boolean; onClose: () => void; label?: string }) {
  return <div className="modal-actions"><button className="button button-secondary" type="button" onClick={onClose}>取消</button><button className="button button-primary" type="submit" disabled={blocked}>{label}</button></div>;
}
function useSubmission(onSave: () => Promise<boolean>, onClose: () => void) {
  const active = useRef(false);
  const lock = useRef(false);
  const [error, setError] = useState('');
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (lock.current) return;
    lock.current = true;
    setError('');
    try {
      if (await onSave()) { if (active.current) onClose(); }
      else if (active.current) setError('提交未确认，请先核对页面提示与最新目录；未自动重试。');
    } catch (error) {
      if (active.current) setError(error instanceof Error ? error.message : '请核对填写内容。');
    } finally { lock.current = false; }
  }
  return { submit, error };
}

export function LiveProviderEditor({ provider, blocked, save, onClose }: { provider?: GatewayProvider; blocked: boolean; save: (value: GatewayProviderInput) => Promise<boolean>; onClose: () => void }) {
  const [id, setId] = useState(provider?.id ?? '');
  const [name, setName] = useState(provider?.name ?? '');
  const [protocol, setProtocol] = useState<GatewayProtocol>((MODEL_PROTOCOLS.find(({ id }) => provider?.protocols.includes(id))?.id ?? 'chat'));
  const [address, setAddress] = useState('');
  const [key, setKey] = useState('');
  const [models, setModels] = useState(provider?.models.join('\n') ?? '');
  const [enabled, setEnabled] = useState(provider?.enabled !== false);
  function close() { setKey(''); onClose(); }
  const submission = useSubmission(async () => {
    const secret = key;
    setKey('');
    if (blocked) return false;
    if (!name.trim()) throw new Error('请填写供应商名称。');
    const endpoint = address.trim();
    if (!provider && !endpoint) throw new Error('新供应商请填写服务地址。');
    if (endpoint) { const check = checkHttpAddress(endpoint); if (!check.ok) throw new Error(check.error); }
    const ids = modelIdsInDraft(models);
    if (ids.some((value) => value.length > 200)) throw new Error('每个模型 ID 最多 200 个字符。');
    return save({ id: id.trim(), name: name.trim(), models: ids, new: !provider, off: !enabled, ...(endpoint ? { [protocol]: endpoint } : {}), ...(secret ? { key: secret } : {}) });
  }, close);
  return <Modal title={provider ? '编辑供应商' : '添加供应商'} subtitle="供应商配置由内置 Magpie 管理，目录不回传地址或密钥。" onClose={close}>
    <form onSubmit={(event) => void submission.submit(event)} autoComplete="off">
      <Field id="live-provider-id" label="供应商 ID"><input id="live-provider-id" className="text-input monospace" data-autofocus value={id} disabled={Boolean(provider) || blocked} maxLength={100} onChange={(event) => setId(event.target.value)} placeholder="新建可自填；留空由 Magpie 生成" /></Field>
      <Field id="live-provider-name" label="供应商名称"><input id="live-provider-name" className="text-input" value={name} disabled={blocked} maxLength={80} onChange={(event) => setName(event.target.value)} required /></Field>
      <Field id="live-provider-protocol" label="协议"><select id="live-provider-protocol" className="text-input" value={protocol} disabled={blocked} onChange={(event) => setProtocol(event.target.value as GatewayProtocol)}>{MODEL_PROTOCOLS.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}</select></Field>
      <Field id="live-provider-address" label="服务地址"><input id="live-provider-address" className="text-input monospace" value={address} disabled={blocked} maxLength={2048} onChange={(event) => setAddress(event.target.value)} placeholder={provider ? '留空保留现有地址；填写仅更新所选协议' : 'https://api.example.com/v1'} spellCheck={false} /></Field>
      <p className="field-hint">{provider ? `现有协议：${provider.protocols.join('、') || '未声明'}。地址留空保留原值，其他协议不变。` : '地址以 http:// 或 https:// 开头。'}</p>
      <Field id="live-provider-key" label="API Key（可选）"><input id="live-provider-key" className="text-input monospace" type="password" autoComplete="new-password" value={key} disabled={blocked} maxLength={4096} onChange={(event) => setKey(event.target.value)} placeholder="留空不提交，保留现有密钥" /></Field>
      <p className="field-hint">提交或关闭即清空密钥输入；不写入浏览器存储。</p>
      <Field id="live-provider-models" label="模型 ID"><textarea id="live-provider-models" className="text-input form-textarea" value={models} disabled={blocked} maxLength={16000} onChange={(event) => setModels(event.target.value)} placeholder="每行一个，或逗号分隔" spellCheck={false} /></Field>
      <label className="field-label"><input type="checkbox" checked={enabled} disabled={blocked} onChange={(event) => setEnabled(event.target.checked)} /> 启用供应商</label>
      {submission.error && <p className="form-error" role="alert">{submission.error}</p>}
      <Actions blocked={blocked} onClose={close} />
    </form>
  </Modal>;
}

export function LiveGroupEditor({ group, blocked, save, onClose }: { group?: GatewayGroup; blocked: boolean; save: (value: GatewayGroupInput) => Promise<boolean>; onClose: () => void }) {
  const [id, setId] = useState(group?.id ?? '');
  const [name, setName] = useState(group?.name ?? '');
  const [members, setMembers] = useState(group?.members ?? []);
  const [input, setInput] = useState('');
  const [routing, setRouting] = useState(group?.routing ?? '');
  const [memberError, setMemberError] = useState('');
  function add() {
    const value = input.trim();
    if (!value || /\s/u.test(value) || value.length > 200) return setMemberError('请填写不含空白的模型入口 ID，最多 200 个字符。');
    if (members.includes(value)) return setMemberError('该成员已经存在。');
    setMembers((current) => [...current, value]); setInput(''); setMemberError('');
  }
  const submission = useSubmission(async () => {
    if (blocked) return false;
    if (!name.trim() || members.length === 0) throw new Error('请填写路由组名称并添加至少一个成员。');
    return save({ id: id.trim(), name: name.trim(), members: [...members], routing, new: !group, ...(group ? { from: group.id } : {}) });
  }, onClose);
  return <Modal title={group ? '编辑路由组' : '添加路由组'} subtitle="成员顺序与策略交给 Magpie 执行。" onClose={onClose}>
    <form onSubmit={(event) => void submission.submit(event)}>
      <Field id="live-group-id" label="路由组 ID"><input id="live-group-id" className="text-input monospace" data-autofocus value={id} disabled={Boolean(group) || blocked} maxLength={100} onChange={(event) => setId(event.target.value)} placeholder="新建可自填；留空由 Magpie 生成" /></Field>
      <Field id="live-group-name" label="路由组名称"><input id="live-group-name" className="text-input" value={name} disabled={blocked} maxLength={100} onChange={(event) => setName(event.target.value)} required /></Field>
      <Field id="live-group-routing" label="路由策略"><select id="live-group-routing" className="text-input" value={routing} disabled={blocked} onChange={(event) => setRouting(event.target.value)}>{GROUP_ROUTINGS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}{!GROUP_ROUTINGS.some(([value]) => value === routing) && <option value={routing}>{routing} · 插件策略</option>}</select></Field>
      <p className="field-hint">手动指定遵循 Magpie 已选成员；尚未指定时使用第一项。按顺序策略依次尝试成员。</p>
      <Field id="live-group-member" label="成员模型入口 ID"><div className="gateway-inline-input"><input id="live-group-member" className="text-input monospace" value={input} disabled={blocked} maxLength={200} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); add(); } }} placeholder="provider/model 或 group/id" /><button className="button button-secondary" type="button" disabled={blocked} onClick={add}><Plus size={14} />添加成员</button></div></Field>
      {memberError && <p className="form-error" role="alert">{memberError}</p>}
      <ol className="gateway-candidate-list" aria-label="有序成员">{members.map((member, index) => <li key={member}><span className="gateway-order-number">{index + 1}</span><code>{member}</code><div><button type="button" className="icon-button" aria-label={`上移 ${member}`} disabled={blocked || index === 0} onClick={() => setMembers(moveCandidate(members, index, index - 1))}><ArrowUp size={14} /></button><button type="button" className="icon-button" aria-label={`下移 ${member}`} disabled={blocked || index === members.length - 1} onClick={() => setMembers(moveCandidate(members, index, index + 1))}><ArrowDown size={14} /></button><button type="button" className="icon-button" aria-label={`移除 ${member}`} disabled={blocked} onClick={() => setMembers(members.filter((item) => item !== member))}><Trash2 size={14} /></button></div></li>)}</ol>
      {submission.error && <p className="form-error" role="alert">{submission.error}</p>}
      <Actions blocked={blocked} onClose={onClose} />
    </form>
  </Modal>;
}

export function LiveRedactEditor({ rule, blocked, save, onClose }: { rule?: GatewayRedactRule; blocked: boolean; save: (value: GatewayRedactRule) => Promise<boolean>; onClose: () => void }) {
  const [kind, setKind] = useState(rule?.kind ?? 'CUSTOM');
  const [match, setMatch] = useState<'prefix' | 'regex'>(rule?.regex ? 'regex' : 'prefix');
  const [value, setValue] = useState(rule?.regex || rule?.prefix || '');
  const submission = useSubmission(async () => {
    if (blocked) return false;
    const text = value.trim();
    if (match === 'prefix') { const bytes = new TextEncoder().encode(text).length; if (bytes < 3 || bytes > 64) throw new Error('前缀需为 3–64 个 UTF-8 字节。'); }
    else if (!text || text.length > 300) throw new Error('RE2 正则需为 1–300 个字符，编译由 Magpie 检查。');
    return save({ kind: normalizeRedactionKind(kind), [match]: text });
  }, onClose);
  return <Modal title={rule ? '编辑脱敏规则' : '添加脱敏规则'} subtitle="真实字段为 kind 与 prefix / regex；正则由 Magpie 的 RE2 引擎校验。" onClose={onClose}><form onSubmit={(event) => void submission.submit(event)}>
    <Field id="live-redact-kind" label="内容类型"><input id="live-redact-kind" className="text-input monospace" data-autofocus value={kind} disabled={blocked} maxLength={80} onChange={(event) => setKind(event.target.value)} /></Field>
    <Field id="live-redact-match" label="匹配方式"><select id="live-redact-match" className="text-input" value={match} disabled={blocked} onChange={(event) => { setMatch(event.target.value as 'prefix' | 'regex'); setValue(''); }}><option value="prefix">字面前缀</option><option value="regex">RE2 正则</option></select></Field>
    <Field id="live-redact-value" label={match === 'prefix' ? '匹配前缀' : 'RE2 正则'}><input id="live-redact-value" className="text-input monospace" value={value} disabled={blocked} maxLength={match === 'prefix' ? 64 : 300} onChange={(event) => setValue(event.target.value)} spellCheck={false} /></Field>
    <p className="field-hint">{match === 'prefix' ? '前缀后至少 8 位字母、数字、下划线或连字符才匹配。' : '有捕获组时替换第一组，否则替换整个匹配；保存在网关校验成功后生效。'}</p>
    {submission.error && <p className="form-error" role="alert">{submission.error}</p>}
    <Actions blocked={blocked} onClose={onClose} />
  </form></Modal>;
}

export function LivePluginEditor({ blocked, install, onClose }: { blocked: boolean; install: (spec: string) => Promise<boolean>; onClose: () => void }) {
  const [spec, setSpec] = useState('');
  const submission = useSubmission(async () => {
    if (blocked) return false;
    const value = spec.trim();
    if (!value || value.length > 200 || /\s/u.test(value)) throw new Error('请填写不含空白的插件 spec，最多 200 个字符。');
    return install(value);
  }, onClose);
  return <Modal title="安装插件" subtitle="插件由内置 Magpie 安装与运行，不加载到 M·Aigent 主脑。" onClose={onClose}><form onSubmit={(event) => void submission.submit(event)} autoComplete="off">
    <Field id="live-plugin-spec" label="插件 spec"><input id="live-plugin-spec" className="text-input monospace" data-autofocus value={spec} disabled={blocked} maxLength={200} onChange={(event) => setSpec(event.target.value)} placeholder="@scope/plugin@1.2.3 或 github:owner/repo" spellCheck={false} /></Field>
    <p className="field-hint">支持包名 / 固定版本与 GitHub 短 spec；本门面不接收本地文件路径或任意 URL。安装可能持续较久；结果待核对时先刷新目录，不重复提交。</p>
    {submission.error && <p className="form-error" role="alert">{submission.error}</p>}
    <Actions blocked={blocked} onClose={onClose} label="安装到 Magpie" />
  </form></Modal>;
}

export function ConfirmGatewayDelete({ title, blocked, remove, onClose }: { title: string; blocked: boolean; remove: () => Promise<boolean>; onClose: () => void }) {
  const submission = useSubmission(remove, onClose);
  return <Modal title="确认删除" onClose={onClose}><form onSubmit={(event) => void submission.submit(event)}><p>删除 {title}？成功后将重新读取网关目录。</p>{submission.error && <p className="form-error" role="alert">{submission.error}</p>}<Actions blocked={blocked} onClose={onClose} label="确认删除" /></form></Modal>;
}
