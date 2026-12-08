import { useState, type FormEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, KeyRound, Plus, Trash2 } from 'lucide-react';
import { Badge, Modal } from '../../components';
import {
  addCandidate,
  checkProviderDraft,
  MODEL_PROTOCOLS,
  modelIdsInDraft,
  moveCandidate,
  normalizeRedactionKind,
  previewPrefixRedaction,
  type CandidateStrategy,
  type DraftCheck,
  type ProviderDraft,
} from '../../domain/model-gateway';

export type RoutingEditor = 'provider' | 'candidates' | 'redaction' | 'plugin';
const preventSubmit = (event: FormEvent) => event.preventDefault();

function DraftFeedback({ result }: { result: DraftCheck | null }) {
  if (!result) return null;
  return (
    <p
      className={result.ok ? 'gateway-form-feedback' : 'form-error'}
      role={result.ok ? 'status' : 'alert'}
    >
      {result.ok ? result.value : result.error}
    </p>
  );
}

function DraftActions({
  onClose,
  action = '保存到 Magpie',
}: {
  onClose: () => void;
  action?: string;
}) {
  return (
    <>
      <p className="field-hint gateway-draft-hint">
        管理接口待接入。编辑内容仅保留在弹窗中，关闭后丢弃。
      </p>
      <div className="modal-actions">
        <button className="button button-secondary" type="button" onClick={onClose}>
          取消
        </button>
        <button
          className="button button-primary"
          type="submit"
          disabled
          title="接入 Magpie 管理接口后可用"
        >
          {action}
        </button>
      </div>
    </>
  );
}

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <>
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      {children}
    </>
  );
}

function ProviderEditor({ onClose }: { onClose: () => void }) {
  const [draft, setDraft] = useState<ProviderDraft>({
    name: '',
    protocol: 'chat',
    address: '',
    models: '',
  });
  const [result, setResult] = useState<DraftCheck | null>(null);
  function update<K extends keyof ProviderDraft>(field: K, value: ProviderDraft[K]) {
    setDraft((current) => ({ ...current, [field]: value }));
    setResult(null);
  }
  return (
    <Modal
      title="添加供应商"
      subtitle="用自己的界面配置，连接与模型管理交给 Magpie。"
      onClose={onClose}
    >
      <form onSubmit={preventSubmit}>
        <div className="gateway-dialog-badge">
          <Badge>未提交的草稿</Badge>
        </div>
        <Field id="provider-name" label="供应商名称">
          <input
            id="provider-name"
            className="text-input"
            data-autofocus
            value={draft.name}
            maxLength={80}
            onChange={(event) => update('name', event.target.value)}
            placeholder="例如：我的模型服务"
          />
        </Field>
        <Field id="provider-protocol" label="协议">
          <select
            id="provider-protocol"
            className="text-input"
            value={draft.protocol}
            onChange={(event) =>
              update('protocol', event.target.value as ProviderDraft['protocol'])
            }
          >
            {MODEL_PROTOCOLS.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field id="provider-address" label="服务地址">
          <input
            id="provider-address"
            className="text-input monospace"
            value={draft.address}
            maxLength={2048}
            onChange={(event) => update('address', event.target.value)}
            placeholder="https://api.example.com/v1"
            spellCheck={false}
          />
        </Field>
        <div className="gateway-secret-note">
          <KeyRound size={15} />
          <span>密钥由 Magpie 管理。接入后再填写，此处暂不收集。</span>
        </div>
        <Field id="provider-models" label="模型 ID">
          <textarea
            id="provider-models"
            className="text-input form-textarea"
            value={draft.models}
            maxLength={4096}
            onChange={(event) => update('models', event.target.value)}
            placeholder="每行一个模型 ID，或使用逗号分隔"
            spellCheck={false}
          />
        </Field>
        <div className="gateway-draft-tools">
          <span>{modelIdsInDraft(draft.models).length} 个草稿模型 · 尚未读取服务目录</span>
          <button
            className="button button-quiet button-small"
            type="button"
            onClick={() => setResult(checkProviderDraft(draft))}
          >
            检查草稿格式
          </button>
        </div>
        <DraftFeedback result={result} />
        <DraftActions onClose={onClose} />
      </form>
    </Modal>
  );
}

function CandidateEditor({ onClose }: { onClose: () => void }) {
  const [strategy, setStrategy] = useState<CandidateStrategy>('order');
  const [members, setMembers] = useState<string[]>([]);
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  function add() {
    const result = addCandidate(members, input);
    if (!result.ok) return setError(result.error);
    setMembers((current) => [...current, result.value]);
    setInput('');
    setError('');
  }
  return (
    <Modal
      title="编辑候选顺序"
      subtitle="顺序回退与固定指定分开，规则最终由 Magpie 执行。"
      onClose={onClose}
    >
      <form onSubmit={preventSubmit}>
        <Field id="candidate-strategy" label="选择方式">
          <select
            id="candidate-strategy"
            className="text-input"
            data-autofocus
            value={strategy}
            onChange={(event) => setStrategy(event.target.value as CandidateStrategy)}
          >
            <option value="order">按顺序 · 先首选，再尝试备用</option>
            <option value="manual">固定指定 · 只使用第一项</option>
          </select>
        </Field>
        <p className="field-hint">
          {strategy === 'manual'
            ? '固定指定不自动切换到其他候选。'
            : '仅预览尝试顺序，不代表已启用自动回退。'}
        </p>
        <Field id="candidate-id" label="候选模型 ID">
          <div className="gateway-inline-input">
            <input
              id="candidate-id"
              className="text-input monospace"
              maxLength={200}
              value={input}
              onChange={(event) => {
                setInput(event.target.value);
                setError('');
              }}
              placeholder="provider/model"
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  add();
                }
              }}
            />
            <button className="button button-secondary" type="button" onClick={add}>
              <Plus size={14} />
              添加候选
            </button>
          </div>
        </Field>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <ol className="gateway-candidate-list" aria-label="候选顺序草稿">
          {members.map((member, index) => (
            <li key={member}>
              <span className="gateway-order-number">{index + 1}</span>
              <code>{member}</code>
              <div>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`上移 ${member}`}
                  disabled={index === 0}
                  onClick={() => setMembers(moveCandidate(members, index, index - 1))}
                >
                  <ArrowUp size={14} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`下移 ${member}`}
                  disabled={index === members.length - 1}
                  onClick={() => setMembers(moveCandidate(members, index, index + 1))}
                >
                  <ArrowDown size={14} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={`移除 ${member}`}
                  onClick={() => {
                    setMembers(members.filter((item) => item !== member));
                    setError('');
                  }}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </li>
          ))}
        </ol>
        {!members.length && (
          <p className="gateway-inline-empty">添加模型入口后，在这里调整优先顺序。</p>
        )}
        <DraftActions onClose={onClose} />
      </form>
    </Modal>
  );
}

function RedactionEditor({ onClose }: { onClose: () => void }) {
  const [kind, setKind] = useState('CUSTOM');
  const [prefix, setPrefix] = useState('');
  const [text, setText] = useState('');
  const [result, setResult] = useState<DraftCheck | null>(null);
  function changed(change: () => void) {
    change();
    setResult(null);
  }
  return (
    <Modal
      title="添加脱敏规则"
      subtitle="按 Magpie 的内容类型与前缀起草，真实保存与测试留给网关。"
      onClose={onClose}
    >
      <form onSubmit={preventSubmit}>
        <Field id="redaction-kind" label="内容类型">
          <input
            id="redaction-kind"
            className="text-input monospace"
            data-autofocus
            value={kind}
            maxLength={80}
            onChange={(event) => changed(() => setKind(event.target.value))}
            placeholder="CUSTOM 或 API_KEY"
          />
        </Field>
        <p className="field-hint">
          占位类型：{normalizeRedactionKind(kind)} · 自动整理为大写字母、数字与下划线。
        </p>
        <Field id="redaction-prefix" label="匹配前缀">
          <input
            id="redaction-prefix"
            className="text-input monospace"
            value={prefix}
            maxLength={64}
            onChange={(event) => changed(() => setPrefix(event.target.value))}
            placeholder="例如：oc_sk_"
            spellCheck={false}
          />
        </Field>
        <p className="field-hint">
          前缀后至少再有 8 位字母、数字、下划线或连字符。此编辑器暂不填写 RE2 正则规则。
        </p>
        <Field id="redaction-preview" label="待预览文本">
          <textarea
            id="redaction-preview"
            className="text-input form-textarea"
            value={text}
            maxLength={4000}
            onChange={(event) => changed(() => setText(event.target.value))}
            placeholder="输入一小段文本，查看前缀匹配示意"
          />
        </Field>
        <div className="gateway-draft-tools">
          <span>本地前缀示意 · 不含网关例外词与处理策略</span>
          <button
            className="button button-quiet button-small"
            type="button"
            onClick={() => setResult(previewPrefixRedaction(text, { kind, prefix }))}
          >
            本地预览
          </button>
        </div>
        {result &&
          (result.ok ? (
            <section className="gateway-preview" role="region" aria-label="脱敏预览结果">
              <span>预览结果</span>
              <pre>{result.value || '（空文本）'}</pre>
              <p>仅本地前缀预览，未调用 Magpie。</p>
            </section>
          ) : (
            <p className="form-error" role="alert">
              {result.error}
            </p>
          ))}
        <DraftActions onClose={onClose} />
      </form>
    </Modal>
  );
}

function PluginEditor({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('');
  return (
    <Modal
      title="安装插件"
      subtitle="安装由 Magpie 执行，不在 M·Aigent 主脑中加载第三方插件。"
      onClose={onClose}
    >
      <form onSubmit={preventSubmit}>
        <Field id="plugin-package" label="插件包名">
          <input
            id="plugin-package"
            className="text-input monospace"
            data-autofocus
            value={name}
            maxLength={200}
            onChange={(event) => setName(event.target.value)}
            placeholder="@scope/package"
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
        <div className="gateway-plugin-summary">
          <Badge>未提交</Badge>
          <p>插件信息、所需登录与运行依赖，将在接入网关后读取。</p>
        </div>
        <DraftActions onClose={onClose} action="安装到 Magpie" />
      </form>
    </Modal>
  );
}

export function RoutingEditorDialog({
  editor,
  onClose,
}: {
  editor: RoutingEditor;
  onClose: () => void;
}) {
  switch (editor) {
    case 'provider':
      return <ProviderEditor onClose={onClose} />;
    case 'candidates':
      return <CandidateEditor onClose={onClose} />;
    case 'redaction':
      return <RedactionEditor onClose={onClose} />;
    case 'plugin':
      return <PluginEditor onClose={onClose} />;
  }
}
