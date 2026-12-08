import { useState } from 'react';
import {
  Activity,
  ArrowRight,
  BarChart3,
  CircleHelp,
  Coins,
  Database,
  EyeOff,
  GitBranch,
  Globe2,
  KeyRound,
  Layers3,
  Link2,
  Network,
  Plug,
  Plus,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  type LucideIcon,
} from 'lucide-react';
import { Badge } from '../../components';
import type { RoutingEditor } from './Editors';

type OpenEditor = (editor: RoutingEditor) => void;

function Summary({ items }: { items: { label: string; icon: LucideIcon; hint: string }[] }) {
  return (
    <div className="gateway-summary">
      {items.map(({ label, icon: Icon, hint }) => (
        <article className="gateway-metric" key={label}>
          <div>
            <span>{label}</span>
            <Icon size={16} />
          </div>
          <strong aria-label={`${label}，尚未同步`}>—</strong>
          <small>{hint}</small>
        </article>
      ))}
    </div>
  );
}

function EmptyState({
  icon: Icon,
  title,
  description,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
}) {
  return (
    <div className="gateway-empty">
      <span className="gateway-empty-symbol">
        <Icon size={28} strokeWidth={1.3} />
      </span>
      <h3>{title}</h3>
      <p>{description}</p>
    </div>
  );
}

export function ProvidersPanel({ open, settings }: { open: OpenEditor; settings: () => void }) {
  const [query, setQuery] = useState('');
  return (
    <>
      <Summary
        items={[
          { label: '供应商', icon: Globe2, hint: '等待网关目录' },
          { label: '可用模型', icon: Layers3, hint: '来自模型目录' },
          { label: '模型入口', icon: GitBranch, hint: '模型或路由组' },
        ]}
      />
      <section className="gateway-card">
        <div className="gateway-card-toolbar">
          <h3>供应商目录</h3>
          <div className="gateway-card-actions">
            <label className="search-input gateway-search">
              <Search size={15} />
              <input
                aria-label="搜索供应商"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                maxLength={120}
                placeholder="搜索名称、模型…"
              />
            </label>
            <button
              className="button button-primary button-small"
              type="button"
              onClick={() => open('provider')}
            >
              <Plus size={15} />
              添加供应商
            </button>
          </div>
        </div>
        <EmptyState
          icon={Network}
          title={query ? '等待目录后再筛选' : '供应商尚未同步'}
          description={
            query
              ? '供应商尚未同步，搜索结果暂未生成。'
              : '连接 Magpie 后，这里会显示真实供应商与模型。'
          }
        />
        <button className="gateway-card-link" type="button" onClick={settings}>
          <Link2 size={14} />
          查看网关连接
          <ArrowRight size={14} />
        </button>
      </section>
      <div className="gateway-two-column">
        <section className="gateway-card gateway-choice-card">
          <div className="gateway-card-title">
            <span className="gateway-small-symbol">
              <Sparkles size={18} />
            </span>
            <h3>默认模型入口</h3>
            <Badge>待同步</Badge>
          </div>
          <p>选择一个模型，或把一个路由组作为统一入口。</p>
          <label className="field-label" htmlFor="gateway-default-model">
            模型 / 路由组
          </label>
          <select
            id="gateway-default-model"
            className="text-input"
            disabled
            value=""
            onChange={() => {}}
          >
            <option value="">等待模型目录</option>
          </select>
        </section>
        <section className="gateway-card">
          <div className="gateway-card-toolbar">
            <div className="gateway-card-title">
              <span className="gateway-small-symbol">
                <GitBranch size={18} />
              </span>
              <h3>候选顺序</h3>
            </div>
            <div className="gateway-card-actions">
              <Badge>待同步</Badge>
              <button
                className="button button-secondary button-small"
                type="button"
                onClick={() => open('candidates')}
              >
                编辑候选顺序
              </button>
            </div>
          </div>
          <div className="gateway-card-body">
            <p>固定指定使用首项，按序回退依次尝试候选。</p>
            <div className="gateway-order-preview" aria-label="候选结构示意，非实际配置">
              <span>
                <i>1</i>首选模型
              </span>
              <ArrowRight size={13} />
              <span>
                <i>2</i>备用模型
              </span>
            </div>
          </div>
        </section>
      </div>
    </>
  );
}

export function UsagePanel() {
  const [period, setPeriod] = useState('today');
  const [group, setGroup] = useState('provider');
  return (
    <>
      <Summary
        items={[
          { label: '请求次数', icon: Activity, hint: '等待用量同步' },
          { label: 'Token 用量', icon: Database, hint: '输入与输出' },
          { label: '预估费用', icon: Coins, hint: '缺少价格时保持未知' },
          { label: '缓存命中', icon: Layers3, hint: '按实际返回展示' },
        ]}
      />
      <section className="gateway-card">
        <div className="gateway-card-toolbar">
          <h3>用量趋势</h3>
          <div className="gateway-card-actions">
            <Badge>尚未同步</Badge>
            <div className="filter-pills gateway-period" role="group" aria-label="统计范围">
              {[
                { id: 'today', label: '今日' },
                { id: 'week', label: '近 7 天' },
                { id: 'month', label: '近 30 天' },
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
        </div>
        <div className="gateway-chart-empty">
          <BarChart3 size={30} strokeWidth={1.2} />
          <h3>等待第一份用量记录</h3>
          <p>尚未读取网关用量，不以示例曲线代替真实统计。</p>
        </div>
      </section>
      <section className="gateway-card">
        <div className="gateway-card-toolbar">
          <h3>用量明细</h3>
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
                <th>费用</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td colSpan={5}>用量尚未同步，暂无可展示的明细。</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p className="gateway-card-footnote">费用为估算；缺少用量或单价时显示“—”。</p>
      </section>
    </>
  );
}

export function RedactionPanel({ open }: { open: OpenEditor }) {
  return (
    <>
      <section className="gateway-privacy-banner">
        <span>
          <ShieldCheck size={26} strokeWidth={1.4} />
        </span>
        <div>
          <h3>脱敏状态，等待网关确认。</h3>
          <p>本地预览不代表实际请求已受规则处理。</p>
        </div>
        <Badge>未同步</Badge>
      </section>
      <div className="gateway-two-column">
        <section className="gateway-card gateway-feature-card">
          <EyeOff size={20} />
          <h3>规则与例外</h3>
          <p>统一查看网关规则和允许保留的内容，避免在多个地方维护配置。</p>
          <span>来源 · Magpie</span>
        </section>
        <section className="gateway-card gateway-feature-card">
          <ShieldCheck size={20} />
          <h3>处理方式</h3>
          <p>替换、提醒或阻止等实际策略，以网关配置与返回结果为准。</p>
          <span>当前状态 · 待同步</span>
        </section>
      </div>
      <section className="gateway-card">
        <div className="gateway-card-toolbar">
          <h3>脱敏规则</h3>
          <div className="gateway-card-actions">
            <Badge>等待同步</Badge>
            <button
              className="button button-primary button-small"
              type="button"
              onClick={() => open('redaction')}
            >
              <Plus size={15} />
              添加脱敏规则
            </button>
          </div>
        </div>
        <EmptyState
          icon={EyeOff}
          title="脱敏规则尚未同步"
          description="连接后读取已有规则；也可以打开编辑器预览文本替换。"
        />
      </section>
    </>
  );
}

export function PluginsPanel({ open }: { open: OpenEditor }) {
  const [view, setView] = useState('installed');
  const [query, setQuery] = useState('');
  return (
    <>
      <div className="gateway-plugin-note">
        <Plug size={21} />
        <div>
          <h3>Magpie 插件</h3>
          <p>这里不是 Agent 的 MCP 或 Skill 工具目录，插件由 Magpie 运行。</p>
        </div>
        <Badge>网关扩展</Badge>
      </div>
      <section className="gateway-card">
        <div className="gateway-card-toolbar gateway-plugin-toolbar">
          <div className="filter-pills" role="group" aria-label="插件视图">
            <button
              type="button"
              aria-pressed={view === 'installed'}
              className={view === 'installed' ? 'active' : ''}
              onClick={() => setView('installed')}
            >
              已安装
            </button>
            <button
              type="button"
              aria-pressed={view === 'discover'}
              className={view === 'discover' ? 'active' : ''}
              onClick={() => setView('discover')}
            >
              发现
            </button>
          </div>
          <div className="gateway-card-actions">
            <label className="search-input gateway-search">
              <Search size={15} />
              <input
                aria-label="搜索插件"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                maxLength={120}
                placeholder="搜索插件…"
              />
            </label>
            <button
              className="button button-primary button-small"
              type="button"
              onClick={() => open('plugin')}
            >
              <Plus size={15} />
              安装插件
            </button>
          </div>
        </div>
        <EmptyState
          icon={Plug}
          title={view === 'installed' ? '等待插件列表' : '插件目录尚未同步'}
          description={
            query
              ? '目录尚未读取，暂未生成搜索结果。'
              : view === 'installed'
                ? '尚未读取已安装插件，不把未同步当作零安装。'
                : '插件目录、版本与可用状态将在接入后读取。'
          }
        />
      </section>
    </>
  );
}

export function GatewaySettingsPanel() {
  return (
    <>
      <section className="gateway-card gateway-settings-card">
        <div className="gateway-card-title">
          <span className="gateway-small-symbol">
            <Link2 size={18} />
          </span>
          <h3>内置 Magpie</h3>
          <Badge>未注入客户端</Badge>
        </div>
        <p className="field-hint">
          Magpie 随 M·Aigent
          内置运行，由应用管理独立进程、私有数据目录与随机本机端口；无需填写网关地址或管理密钥。当前预览未注入网关客户端，启停与设置保存不可用。
        </p>
        <div className="gateway-connection-facts">
          <div>
            <span>运行方式</span>
            <strong>内置进程</strong>
          </div>
          <div>
            <span>管理接口</span>
            <strong>同源 API</strong>
          </div>
          <div>
            <span>模型调用</span>
            <strong>尚未测试</strong>
          </div>
        </div>
        <div className="gateway-settings-actions">
          <button
            className="button button-primary"
            type="button"
            disabled
            title="注入网关客户端后可用"
          >
            启动内置 Magpie
          </button>
        </div>
      </section>
      <div className="gateway-two-column">
        <section className="gateway-card gateway-feature-card">
          <SlidersHorizontal size={20} />
          <h3>选择与决策</h3>
          <p>手动选择为主，自动决策另行开启；任务分工仍由 M·Aigent 管理。</p>
          <Badge>手动优先 · 设计已定</Badge>
        </section>
        <section className="gateway-card gateway-feature-card">
          <KeyRound size={20} />
          <h3>凭据与配置</h3>
          <p>供应商密钥和模型配置交由 Magpie 持有，不保存到浏览器草稿。</p>
          <Badge>单一配置来源</Badge>
        </section>
      </div>
      <div className="gateway-boundary-note">
        <CircleHelp size={15} />
        <span>这里的设置只面向模型网关。主题、工作空间与对话数据仍在主导航的“设置”中管理。</span>
        <Settings2 size={16} />
      </div>
    </>
  );
}
