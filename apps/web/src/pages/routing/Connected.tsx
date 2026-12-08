import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AlertCircle, Check, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { Badge } from '../../components';
import type {
  GatewayChannel,
  GatewayClient,
  GatewayGroup,
  GatewayModel,
  GatewayPlugin,
  GatewayProvider,
  GatewayRedactRule,
  GatewaySettings,
  GatewayStatus,
  GatewayUsage,
} from '../../gateway-runtime';
import type { GatewayMutation } from './LiveEditors';

export const channelLabel = (channel: GatewayChannel) =>
  ({
    ready: channel.error ? '部分可读' : '已读取',
    not_connected: '未连接',
    auth_required: '需要独立密钥',
    forbidden: '当前身份无此权限',
    unsupported: '此接口未提供',
    unavailable: '读取失败',
  })[channel.state];
const number = (value: number | null | undefined) =>
  typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('zh-CN') : '—';
const dollars = (value: number | null | undefined) =>
  typeof value === 'number' && Number.isFinite(value)
    ? `$${value.toLocaleString('en-US', { maximumFractionDigits: 6 })}`
    : '—';
const when = (value: string | null) => {
  if (!value) return '尚未核对';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '时间未知' : date.toLocaleString('zh-CN');
};

export function ReadNotice({ channel, object }: { channel: GatewayChannel; object: string }) {
  const state = channel.error
    ? channelLabel(channel)
    : channel.state === 'ready'
      ? '此目录尚未读取'
      : channelLabel(channel);
  return (
    <div className="gateway-read-notice" role="status">
      <AlertCircle size={17} />
      <span>
        {object}：{state}。{channel.error?.message ?? '没有把未读取当作空列表。'}
      </span>
    </div>
  );
}
export function useRead<T>(
  key: string,
  load: () => Promise<T>,
  enabled: boolean,
  onFailure: () => void,
) {
  const loader = useRef(load);
  const failure = useRef(onFailure);
  loader.current = load;
  failure.current = onFailure;
  const identity = `${key}:${enabled}`;
  const current = useRef(identity);
  current.current = identity;
  const [state, setState] = useState<{
    identity: string;
    data: T | null;
    busy: boolean;
    error: string;
  }>({ identity, data: null, busy: enabled, error: '' });
  useEffect(() => {
    let active = true;
    setState({ identity, data: null, busy: enabled, error: '' });
    if (enabled)
      void Promise.resolve()
        .then(() => loader.current())
        .then(
          (data) => {
            if (active && current.current === identity)
              setState({ identity, data, busy: false, error: '' });
          },
          (error: unknown) => {
            if (active && current.current === identity) {
              setState({
                identity,
                data: null,
                busy: false,
                error: error instanceof Error ? error.message : '网关读取失败。',
              });
              // One reconciliation is requested for this failed read, never a replay.
              failure.current();
            }
          },
        );
    return () => {
      active = false;
    };
  }, [identity, enabled]);
  // A changed connection, refresh or period hides the old result during render,
  // before the effect cleanup and new request have run.
  return state.identity === identity ? state : { identity, data: null, busy: enabled, error: '' };
}

export interface ReadPanelProps {
  client: GatewayClient;
  status: GatewayStatus;
  revision: number;
  readEnabled: boolean;
  onReadFailure: () => void;
  onMutate?: GatewayMutation;
  mutationBlocked?: boolean;
  openProvider?: (provider?: GatewayProvider) => void;
  openGroup?: (group?: GatewayGroup) => void;
  deleteProvider?: (provider: GatewayProvider) => void;
  deleteGroup?: (group: GatewayGroup) => void;
  openRule?: (
    rule: GatewayRedactRule | undefined,
    index: number,
    rules: GatewayRedactRule[],
  ) => void;
  deleteRule?: (rule: GatewayRedactRule, index: number, rules: GatewayRedactRule[]) => void;
  openPlugin?: () => void;
  deletePlugin?: (plugin: GatewayPlugin) => void;
}
function LoadState({ busy, error }: { busy: boolean; error: string }) {
  return busy ? (
    <p className="gateway-loading" role="status">
      正在读取 Magpie…
    </p>
  ) : error ? (
    <p className="gateway-read-notice" role="alert">
      {error} 未保留旧结果冒充本次读取。
    </p>
  ) : null;
}

export function ConnectedProviders({
  client,
  status,
  revision,
  readEnabled,
  onReadFailure,
  onMutate,
  mutationBlocked = true,
  openProvider,
  openGroup,
  deleteProvider,
  deleteGroup,
}: ReadPanelProps) {
  const writeBlocked = mutationBlocked || !onMutate;
  const key = `read:${revision}`;
  const models = useRead(
    key,
    () => client.models(),
    readEnabled && status.capabilities.modelsRead,
    onReadFailure,
  );
  const providers = useRead(
    key,
    () => client.providers(),
    readEnabled && status.capabilities.providersRead,
    onReadFailure,
  );
  const groups = useRead(
    key,
    () => client.groups(),
    readEnabled && status.capabilities.groupsRead,
    onReadFailure,
  );
  const [query, setQuery] = useState('');
  const filtered =
    models.data?.models.filter((item) =>
      `${item.id} ${item.name}`.toLowerCase().includes(query.toLowerCase()),
    ) ?? [];
  return (
    <>
      <section className="gateway-card">
        <div className="gateway-card-toolbar">
          <h3>模型目录</h3>
          <div className="gateway-card-actions">
            {models.data && <Badge>{models.data.models.length} 个入口</Badge>}
            <label className="search-input gateway-search">
              <span className="sr-only">搜索模型目录</span>
              <input
                aria-label="搜索模型目录"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索模型 ID、名称…"
                maxLength={120}
              />
            </label>
          </div>
        </div>
        {!status.capabilities.modelsRead && (
          <ReadNotice channel={status.channels.models} object="模型目录" />
        )}
        <LoadState busy={models.busy} error={models.error} />
        {models.data && (
          <>
            <div className="gateway-table-wrap">
              <table className="gateway-table gateway-model-table">
                <thead>
                  <tr>
                    <th>模型入口 ID</th>
                    <th>名称</th>
                    <th>上下文</th>
                    <th>输入 / 输出</th>
                    <th>工具声明</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((model: GatewayModel) => (
                    <tr key={model.id}>
                      <td>
                        <code>{model.id}</code>
                      </td>
                      <td>{model.name || '—'}</td>
                      <td>{number(model.contextWindow)}</td>
                      <td>
                        {model.inputModalities.join(', ') || '—'} /{' '}
                        {model.outputModalities.join(', ') || '—'}
                      </td>
                      <td>
                        {model.toolCall === null ? '未知' : model.toolCall ? '支持' : '未声明支持'}
                      </td>
                    </tr>
                  ))}
                  {filtered.length === 0 && (
                    <tr>
                      <td colSpan={5}>{query ? '没有匹配的模型入口。' : '网关返回空模型目录。'}</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <p className="gateway-card-footnote">
              来源：Magpie 模型 API · {when(models.data.fetchedAt)}
              。能力来自目录声明，尚未发起模型测试或调用；不等于主脑已启用该模型。
            </p>
          </>
        )}
      </section>
      <section className="gateway-card">
        <div className="gateway-card-toolbar">
          <h3>供应商目录</h3>
          <div className="gateway-card-actions">
            <Badge>内置 Magpie</Badge>
            {openProvider && (
              <button
                className="button button-primary button-small"
                type="button"
                disabled={writeBlocked}
                onClick={() => openProvider()}
              >
                <Plus size={14} />
                添加供应商
              </button>
            )}
          </div>
        </div>
        {!status.capabilities.providersRead && (
          <ReadNotice channel={status.channels.management} object="供应商目录" />
        )}
        <LoadState busy={providers.busy} error={providers.error} />
        {providers.data && (
          <div className="gateway-table-wrap">
            <table className="gateway-table">
              <thead>
                <tr>
                  <th>供应商</th>
                  <th>状态</th>
                  <th>协议</th>
                  <th>已选模型</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {providers.data.providers.map((provider) => (
                  <tr key={provider.id}>
                    <td>{provider.name || provider.id}</td>
                    <td>
                      {provider.enabled === null ? '未知' : provider.enabled ? '启用' : '停用'}
                    </td>
                    <td>{provider.protocols.join(', ') || '—'}</td>
                    <td>{provider.models.length}</td>
                    <td>
                      <div className="gateway-card-actions">
                        {openProvider && (
                          <button
                            type="button"
                            className="button button-secondary button-small"
                            disabled={writeBlocked}
                            onClick={() => openProvider(provider)}
                          >
                            <Pencil size={13} />
                            编辑
                          </button>
                        )}
                        {deleteProvider && (
                          <button
                            type="button"
                            className="button button-secondary button-small"
                            disabled={writeBlocked}
                            aria-label={`删除供应商 ${provider.name || provider.id}`}
                            onClick={() => deleteProvider(provider)}
                          >
                            <Trash2 size={13} />
                            删除
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {providers.data.providers.length === 0 && (
                  <tr>
                    <td colSpan={5}>内置 Magpie 返回空供应商目录。</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="gateway-card">
        <div className="gateway-card-toolbar">
          <h3>路由组与候选</h3>
          <div className="gateway-card-actions">
            <Badge>内置 Magpie</Badge>
            {openGroup && (
              <button
                className="button button-primary button-small"
                type="button"
                disabled={writeBlocked}
                onClick={() => openGroup()}
              >
                <Plus size={14} />
                添加路由组
              </button>
            )}
          </div>
        </div>
        {!status.capabilities.groupsRead && (
          <ReadNotice channel={status.channels.management} object="路由组目录" />
        )}
        <LoadState busy={groups.busy} error={groups.error} />
        {groups.data && (
          <div className="gateway-table-wrap">
            <table className="gateway-table">
              <thead>
                <tr>
                  <th>路由组</th>
                  <th>策略</th>
                  <th>有序成员</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {groups.data.groups.map((group) => (
                  <tr key={group.id}>
                    <td>{group.name || group.id}</td>
                    <td>{group.routing || '网关默认'}</td>
                    <td>{group.members.length ? group.members.join(' → ') : '未返回成员'}</td>
                    <td>
                      <div className="gateway-card-actions">
                        {openGroup && (
                          <button
                            type="button"
                            className="button button-secondary button-small"
                            disabled={writeBlocked}
                            onClick={() => openGroup(group)}
                          >
                            <Pencil size={13} />
                            编辑
                          </button>
                        )}
                        {deleteGroup && (
                          <button
                            type="button"
                            className="button button-secondary button-small"
                            disabled={writeBlocked}
                            aria-label={`删除路由组 ${group.name || group.id}`}
                            onClick={() => deleteGroup(group)}
                          >
                            <Trash2 size={13} />
                            删除
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {groups.data.groups.length === 0 && (
                  <tr>
                    <td colSpan={4}>内置 Magpie 返回空路由组目录。</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function UsageTrend({ data }: { data: GatewayUsage }) {
  const valid =
    data.series.length > 0 &&
    data.series.every((item) => typeof item.calls === 'number' && Number.isFinite(item.calls));
  if (!valid)
    return <p className="gateway-read-notice">网关未返回完整请求时间序列，未绘制趋势。</p>;
  const width = 720;
  const height = 160;
  const max = Math.max(1, ...data.series.map((item) => item.calls!));
  const points = data.series
    .map(
      (item, index) =>
        `${24 + (index * (width - 48)) / Math.max(1, data.series.length - 1)},${height - 20 - (item.calls! / max) * (height - 40)}`,
    )
    .join(' ');
  return (
    <figure className="gateway-live-trend">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Magpie ${data.period}请求次数趋势，最大${max}次`}
      >
        <line
          x1="24"
          y1={height - 20}
          x2={width - 24}
          y2={height - 20}
          className="gateway-trend-axis"
        />
        <text x="24" y="16">
          {number(max)} 次
        </text>
        <polyline points={points} fill="none" className="gateway-trend-line" />
      </svg>
      <figcaption>
        {data.series[0]?.label || data.series[0]?.time} —{' '}
        {data.series.at(-1)?.label || data.series.at(-1)?.time} · 请求次数，基线 0
      </figcaption>
      <details>
        <summary>查看趋势数据</summary>
        <div className="gateway-table-wrap">
          <table className="gateway-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>请求次数</th>
              </tr>
            </thead>
            <tbody>
              {data.series.map((item, index) => (
                <tr key={index}>
                  <td>{item.label || item.time || '未知'}</td>
                  <td>{number(item.calls)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
export function ConnectedUsage({
  client,
  status,
  revision,
  readEnabled,
  onReadFailure,
}: ReadPanelProps) {
  const [period, setPeriod] = useState('today');
  const [group, setGroup] = useState('provider');
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const result = useRead(
    `read:${revision}:${period}:${tz}`,
    () => client.usage(period, tz),
    readEnabled && status.capabilities.usageRead,
    onReadFailure,
  );
  const data = result.data;
  const rows = (group === 'provider' ? data?.byProvider : data?.byModel) ?? [];
  return (
    <>
      <section className="gateway-card">
        <div className="gateway-card-toolbar">
          <h3>聚合用量</h3>
          <div className="filter-pills gateway-period" role="group" aria-label="统计范围">
            {[
              { id: 'today', label: '今日' },
              { id: '7d', label: '近 7 天' },
              { id: '30d', label: '近 30 天' },
            ].map(({ id, label }) => (
              <button
                key={id}
                type="button"
                aria-pressed={period === id}
                className={period === id ? 'active' : ''}
                onClick={() => setPeriod(id)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        {!status.capabilities.usageRead && (
          <ReadNotice channel={status.channels.usage} object="聚合用量" />
        )}
        <LoadState busy={result.busy} error={result.error} />
        {data && (
          <div className="gateway-live-metrics">
            {[
              ['请求次数', number(data.calls)],
              ['输入 Token', number(data.input)],
              ['输出 Token', number(data.output)],
              ['已计价估算 · USD', dollars(data.cost)],
            ].map(([label, value]) => (
              <div key={label}>
                <span>{label}</span>
                <strong>{value}</strong>
              </div>
            ))}
          </div>
        )}
        <p className="gateway-card-footnote">
          范围：内置 Magpie 的全部记录，不是 M·Aigent 独占用量。时区 {tz}；7/30
          天为网关日历范围。只读聚合，不读取对话正文或请求明细。
        </p>
        {data && (
          <p className="gateway-card-footnote">
            读取于 {when(data.fetchedAt)}；未计价请求：{number(data.unpriced)}
            。费用仅含已知价格部分，未知不补 0；输入/输出与缓存分列，不推定重复计入。
          </p>
        )}
      </section>
      {data && (
        <>
          <section className="gateway-card">
            <div className="gateway-card-toolbar">
              <h3>用量趋势</h3>
              <Badge>Magpie 实际记录</Badge>
            </div>
            <UsageTrend data={data} />
          </section>
          <section className="gateway-card">
            <div className="gateway-card-toolbar">
              <h3>聚合明细</h3>
              <label className="gateway-inline-select">
                <span>查看维度</span>
                <select
                  aria-label="用量统计维度"
                  value={group}
                  onChange={(event) => setGroup(event.target.value)}
                >
                  <option value="provider">按供应商</option>
                  <option value="model">按模型</option>
                </select>
              </label>
            </div>
            <div className="gateway-table-wrap">
              <table className="gateway-table">
                <thead>
                  <tr>
                    <th>{group === 'provider' ? '供应商' : '模型'}</th>
                    <th>请求</th>
                    <th>输入 Token</th>
                    <th>输出 Token</th>
                    <th>已计价 USD</th>
                    <th>未计价</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id}>
                      <td>{row.id}</td>
                      <td>{number(row.calls)}</td>
                      <td>{number(row.input)}</td>
                      <td>{number(row.output)}</td>
                      <td>{dollars(row.cost)}</td>
                      <td>{number(row.unpriced)}</td>
                    </tr>
                  ))}
                  {rows.length === 0 && (
                    <tr>
                      <td colSpan={6}>该维度没有返回聚合记录；不推定整个网关没有请求。</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <p className="gateway-card-footnote">
              缓存读取 Token：{number(data.cacheRead)}；缓存写入 Token：{number(data.cacheWrite)}。
            </p>
          </section>
        </>
      )}
    </>
  );
}

export function ConnectedRedaction({
  client,
  status,
  revision,
  readEnabled,
  onReadFailure,
  onMutate,
  mutationBlocked = true,
  openRule,
  deleteRule,
}: ReadPanelProps) {
  const result = useRead(
    `read:${revision}`,
    () => client.settings(),
    readEnabled && status.capabilities.redactionRead,
    onReadFailure,
  );
  const rules = result.data?.redactRules ?? [];
  const writeBlocked = mutationBlocked || !onMutate || !result.data;
  return (
    <section className="gateway-card">
      <div className="gateway-card-toolbar">
        <h3>脱敏规则</h3>
        <div className="gateway-card-actions">
          <Badge>内置 Magpie</Badge>
          {openRule && (
            <button
              className="button button-primary button-small"
              type="button"
              disabled={writeBlocked}
              onClick={() => openRule(undefined, rules.length, rules)}
            >
              <Plus size={14} />
              添加脱敏规则
            </button>
          )}
        </div>
      </div>
      {!status.capabilities.redactionRead && (
        <ReadNotice channel={status.channels.management} object="脱敏规则" />
      )}
      <LoadState busy={result.busy} error={result.error} />
      {result.data && (
        <>
          <div className="gateway-table-wrap">
            <table className="gateway-table">
              <thead>
                <tr>
                  <th>内容类型</th>
                  <th>匹配方式</th>
                  <th>规则</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {rules.map((rule, index) => (
                  <tr key={`${rule.kind}-${index}`}>
                    <td>{rule.kind || '—'}</td>
                    <td>{rule.regex ? 'RE2 正则' : '字面前缀'}</td>
                    <td>
                      <code>{rule.regex || rule.prefix || '—'}</code>
                    </td>
                    <td>
                      <div className="gateway-card-actions">
                        {openRule && (
                          <button
                            type="button"
                            className="button button-secondary button-small"
                            disabled={writeBlocked}
                            onClick={() => openRule(rule, index, rules)}
                          >
                            <Pencil size={13} />
                            编辑
                          </button>
                        )}
                        {deleteRule && (
                          <button
                            type="button"
                            className="button button-secondary button-small"
                            disabled={writeBlocked}
                            aria-label={`删除脱敏规则 ${rule.kind}`}
                            onClick={() => deleteRule(rule, index, rules)}
                          >
                            <Trash2 size={13} />
                            删除
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {rules.length === 0 && (
                  <tr>
                    <td colSpan={4}>内置 Magpie 返回空脱敏规则。</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="gateway-card-footnote">
            来源：内置 Magpie 设置 · {when(result.data.fetchedAt)}
            。保存后重新读取，规则执行与正则校验由 Magpie 负责。
          </p>
        </>
      )}
    </section>
  );
}

export function ConnectedPlugins({
  client,
  status,
  revision,
  readEnabled,
  onReadFailure,
  onMutate,
  mutationBlocked = true,
  openPlugin,
  deletePlugin,
}: ReadPanelProps) {
  const result = useRead(
    `read:${revision}`,
    () => client.plugins(),
    readEnabled && status.capabilities.pluginsRead,
    onReadFailure,
  );
  const [actionError, setActionError] = useState('');
  const writeBlocked = mutationBlocked || !onMutate;
  async function toggle(plugin: GatewayPlugin) {
    if (!onMutate || writeBlocked) return;
    setActionError('');
    try {
      await onMutate(() =>
        client.pluginAction({ action: 'toggle', id: plugin.id, on: !plugin.on }),
      );
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '插件状态更新失败。');
    }
  }
  return (
    <section className="gateway-card">
      <div className="gateway-card-toolbar">
        <h3>网关插件</h3>
        <div className="gateway-card-actions">
          <Badge>内置 Magpie</Badge>
          {openPlugin && (
            <button
              className="button button-primary button-small"
              type="button"
              disabled={writeBlocked}
              onClick={openPlugin}
            >
              <Plus size={14} />
              安装插件
            </button>
          )}
        </div>
      </div>
      {!status.capabilities.pluginsRead && (
        <ReadNotice channel={status.channels.management} object="网关插件" />
      )}
      <LoadState busy={result.busy} error={result.error} />
      {actionError && (
        <p className="gateway-read-notice" role="alert">
          {actionError}
        </p>
      )}
      {result.data && (
        <>
          <div className="gateway-table-wrap">
            <table className="gateway-table">
              <thead>
                <tr>
                  <th>插件</th>
                  <th>spec</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {result.data.plugins.map((plugin) => (
                  <tr key={plugin.id}>
                    <td>
                      {plugin.title || plugin.id}
                      {plugin.error && <div className="field-hint">{plugin.error}</div>}
                    </td>
                    <td>
                      <code>{plugin.spec || '本地插件（路径不展示）'}</code>
                    </td>
                    <td>{plugin.on ? '启用' : '停用'}</td>
                    <td>
                      <div className="gateway-card-actions">
                        <button
                          type="button"
                          className="button button-secondary button-small"
                          disabled={writeBlocked}
                          onClick={() => void toggle(plugin)}
                        >
                          {plugin.on ? '停用' : '启用'}
                        </button>
                        {deletePlugin && (
                          <button
                            type="button"
                            className="button button-secondary button-small"
                            disabled={writeBlocked}
                            aria-label={`删除插件 ${plugin.title || plugin.id}`}
                            onClick={() => deletePlugin(plugin)}
                          >
                            <Trash2 size={13} />
                            删除
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {result.data.plugins.length === 0 && (
                  <tr>
                    <td colSpan={4}>内置 Magpie 返回空插件目录。</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="gateway-card-footnote">
            来源：内置 Magpie 插件目录 · {when(result.data.fetchedAt)}
            。插件由 Magpie 安装与运行，不加载到 M·Aigent 主脑。
          </p>
        </>
      )}
    </section>
  );
}

const SETTINGS_BOOLEANS: { key: keyof GatewaySettings; label: string }[] = [
  { key: 'redact', label: '启用脱敏' },
  { key: 'redactPersonal', label: '脱敏个人信息' },
  { key: 'redactShape', label: '按形状脱敏' },
  { key: 'hideRequestText', label: '隐藏请求正文' },
  { key: 'noStats', label: '不记录统计' },
  { key: 'noUsageStats', label: '不记录用量统计' },
  { key: 'groupSink', label: '路由组沉底（groupSink）' },
];

function GatewaySettingsForm({
  initial,
  blocked,
  onMutate,
  client,
}: {
  initial: GatewaySettings;
  blocked: boolean;
  onMutate?: GatewayMutation;
  client: GatewayClient;
}) {
  const [draft, setDraft] = useState<GatewaySettings>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const disabled = blocked || busy || !onMutate;
  function update<K extends keyof GatewaySettings>(key: K, value: GatewaySettings[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
    setSaved(false);
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled || !onMutate) return;
    const patch = Object.fromEntries(
      (Object.keys(initial) as (keyof GatewaySettings)[])
        .filter((key) => draft[key] !== initial[key])
        .map((key) => [key, draft[key]]),
    ) as Partial<GatewaySettings>;
    if (Object.keys(patch).length === 0) {
      setError('');
      setSaved(true);
      return;
    }
    setBusy(true);
    setError('');
    try {
      if (await onMutate(() => client.saveSettings(patch))) setSaved(true);
      else setError('保存未确认，请先核对最新设置；未自动重试。');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '设置保存失败。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={(event) => void submit(event)}>
      <div className="gateway-two-column">
        <div>
          <label className="field-label" htmlFor="gateway-settings-theme">
            Magpie 主题
          </label>
          <select
            id="gateway-settings-theme"
            className="text-input"
            value={draft.theme}
            disabled={disabled}
            onChange={(event) => update('theme', event.target.value)}
          >
            <option value="">Magpie 默认</option>
            <option value="system">跟随系统</option>
            <option value="light">浅色</option>
            <option value="dark">深色</option>
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="gateway-settings-lang">
            Magpie 语言
          </label>
          <select
            id="gateway-settings-lang"
            className="text-input"
            value={draft.lang}
            disabled={disabled}
            onChange={(event) => update('lang', event.target.value)}
          >
            <option value="">Magpie 默认</option>
            <option value="system">跟随系统</option>
            <option value="zh">中文</option>
            <option value="en">English</option>
          </select>
        </div>
      </div>
      {SETTINGS_BOOLEANS.map(({ key, label }) => (
        <label className="field-label" key={key}>
          <input
            type="checkbox"
            checked={Boolean(draft[key])}
            disabled={disabled}
            onChange={(event) => update(key, event.target.checked as GatewaySettings[typeof key])}
          />{' '}
          {label}
        </label>
      ))}
      <div className="gateway-two-column">
        <div>
          <label className="field-label" htmlFor="gateway-settings-first-token">
            路由组首 Token 等待（0–600）
          </label>
          <input
            id="gateway-settings-first-token"
            className="text-input"
            type="number"
            min={0}
            max={600}
            value={draft.groupFirstToken}
            disabled={disabled}
            onChange={(event) => update('groupFirstToken', Number(event.target.value))}
          />
        </div>
        <div>
          <label className="field-label" htmlFor="gateway-settings-patience">
            路由组耐心（-1–240）
          </label>
          <input
            id="gateway-settings-patience"
            className="text-input"
            type="number"
            min={-1}
            max={240}
            value={draft.groupPatience}
            disabled={disabled}
            onChange={(event) => update('groupPatience', Number(event.target.value))}
          />
        </div>
      </div>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {saved && !error && (
        <p className="gateway-form-feedback" role="status">
          设置已保存并重新读取。
        </p>
      )}
      <div className="gateway-settings-actions">
        <button className="button button-primary" type="submit" disabled={disabled}>
          {busy ? '正在保存…' : '保存设置'}
        </button>
      </div>
    </form>
  );
}

export interface ConnectedSettingsProps extends ReadPanelProps {
  statusKnown: boolean;
  lifecycleBusy: boolean;
  lifecycleError: string;
  onConnect: () => void;
  onDisconnect: () => void;
}

export function ConnectedSettings(props: ConnectedSettingsProps) {
  const {
    client,
    status,
    revision,
    readEnabled,
    onReadFailure,
    onMutate,
    mutationBlocked = true,
    statusKnown,
    lifecycleBusy,
    lifecycleError,
    onConnect,
    onDisconnect,
  } = props;
  const result = useRead(
    `read:${revision}`,
    () => client.settings(),
    readEnabled && status.capabilities.redactionRead,
    onReadFailure,
  );
  const stateLabel = !statusKnown
    ? '状态待核对'
    : status.connected
      ? '运行中'
      : status.state === 'starting'
        ? '启动中'
        : status.state === 'stopping'
          ? '停止中'
          : status.state === 'failed'
            ? '启动失败'
            : '已停止';
  return (
    <>
      <section className="gateway-card gateway-settings-card">
        <div className="gateway-card-toolbar">
          <h3>内置 Magpie</h3>
          <Badge>{stateLabel}</Badge>
        </div>
        <p className="field-hint">
          Magpie 由 M·Aigent 管理独立进程、私有数据目录与随机本机端口；无需填写网关地址或管理密钥。
        </p>
        <div className="gateway-connection-facts">
          <div>
            <span>状态</span>
            <strong>{stateLabel}</strong>
          </div>
          <div>
            <span>版本</span>
            <strong>{status.version || '—'}</strong>
          </div>
          <div>
            <span>最近核对</span>
            <strong>{when(status.checkedAt)}</strong>
          </div>
          <div>
            <span>模型推理</span>
            <strong>尚未测试</strong>
          </div>
        </div>
        {(lifecycleError || status.error?.message) && (
          <p className="form-error" role="alert">
            {lifecycleError || status.error?.message}
          </p>
        )}
        <div className="gateway-settings-actions">
          <button
            className="button button-primary"
            type="button"
            disabled={lifecycleBusy || !statusKnown || status.connected}
            onClick={onConnect}
          >
            启动内置 Magpie
          </button>
          <button
            className="button button-secondary"
            type="button"
            disabled={lifecycleBusy || !statusKnown || !status.connected}
            onClick={onDisconnect}
          >
            停止内置 Magpie
          </button>
        </div>
      </section>
      <section className="gateway-card gateway-settings-card">
        <div className="gateway-card-toolbar">
          <h3>网关设置</h3>
          <Badge>内置 Magpie</Badge>
        </div>
        {!status.capabilities.redactionRead && (
          <ReadNotice channel={status.channels.management} object="网关设置" />
        )}
        <LoadState busy={result.busy} error={result.error} />
        {result.data && (
          <GatewaySettingsForm
            key={`${revision}:${result.data.fetchedAt}`}
            initial={result.data.settings}
            blocked={mutationBlocked}
            onMutate={onMutate}
            client={client}
          />
        )}
      </section>
    </>
  );
}

export function GatewayRefresh({ onClick, disabled }: { onClick: () => void; disabled: boolean }) {
  return (
    <button
      type="button"
      className="button button-secondary button-small"
      onClick={onClick}
      disabled={disabled}
    >
      <RefreshCw size={14} />
      刷新读取
    </button>
  );
}
export function GatewayLiveLabel() {
  return (
    <>
      <Check size={13} />
      内置 Magpie · 保存后重新读取
    </>
  );
}
