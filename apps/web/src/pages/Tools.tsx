import { useState, type FormEvent } from 'react';
import {
  ArrowUpRight,
  Brain,
  ChevronRight,
  Code2,
  Folder,
  Globe2,
  Layers3,
  Link2,
  Plug,
  Plus,
  Search,
  Settings2,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { Badge, Modal, Switch, Tabs } from '../components';
import { uid } from '../domain/project';
import type { DemoTool, ToolCategory, UpdateWorkspace } from '../domain/types';

const categories = [
  { id: 'mcp' as const, label: 'MCP', icon: Plug },
  { id: 'http' as const, label: 'HTTP API', icon: Globe2 },
  { id: 'script' as const, label: '脚本', icon: Terminal },
  { id: 'builtin' as const, label: '内置能力', icon: Layers3 },
];
const categoryNames = {
  mcp: 'MCP 服务',
  http: 'HTTP API',
  script: '脚本工具',
  builtin: '内置能力',
};
const toolIcons = {
  globe: Globe2,
  folder: Folder,
  search: Search,
  plug: Plug,
  code: Code2,
  brain: Brain,
};

export function ToolsPage({
  tools,
  hints,
  update,
  notify,
}: {
  tools: DemoTool[];
  hints: boolean;
  update: UpdateWorkspace;
  notify: (text: string) => void;
}) {
  const [category, setCategory] = useState<ToolCategory>('mcp');
  const [query, setQuery] = useState('');
  const [adding, setAdding] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [transport, setTransport] = useState('stdio');
  const [error, setError] = useState('');
  const detail = tools.find((tool) => tool.id === detailId);
  const selected = tools.filter(
    (tool) =>
      tool.category === category &&
      `${tool.name}${tool.description}`.toLowerCase().includes(query.toLowerCase()),
  );
  function resetForm() {
    setAdding(false);
    setName('');
    setEndpoint('');
    setTransport('stdio');
    setError('');
  }
  function addTool(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || !endpoint.trim()) return;
    if (category === 'http' || (category === 'mcp' && transport === 'streamable-http')) {
      try {
        const parsed = new URL(endpoint);
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error();
      } catch {
        setError('请填写 http:// 或 https:// 开头的完整地址。');
        return;
      }
    }
    const tool: DemoTool = {
      id: uid('tool'),
      name: name.trim(),
      category,
      description: '你添加的本地配置示例。尚未连接服务、发现工具或运行命令。',
      detail: `${category === 'mcp' ? transport : category === 'http' ? 'HTTP' : '脚本'} · ${endpoint.trim()}`,
      icon: category === 'script' ? 'code' : 'plug',
      marked: false,
      count: 0,
    };
    update((current) => ({ ...current, tools: [...current.tools, tool] }));
    resetForm();
    notify('已保存工具配置示例，尚未建立连接或执行命令。');
  }
  return (
    <div className="page-container tools-page">
      <h1 className="sr-only">工具</h1>
      <div className="page-toolbar">
        <Tabs
          items={categories.map((item) => ({
            ...item,
            count: tools.filter((tool) => tool.category === item.id).length,
          }))}
          active={category}
          onChange={(next) => {
            setCategory(next);
            setQuery('');
          }}
          label="工具分类"
        />
        {category !== 'builtin' && (
          <button
            className="button button-primary button-small"
            type="button"
            onClick={() => setAdding(true)}
          >
            <Plus size={16} />
            添加{categoryNames[category]}
          </button>
        )}
      </div>
      <div className="tab-panel" role="tabpanel" aria-label={categoryNames[category]}>
        <p className="panel-note">配置示例，尚未绑定后端工具目录。</p>
        <div className="list-toolbar">
          <div className="section-counter">
            <h2>{categoryNames[category]}</h2>
            <span>{selected.length} 个配置示例</span>
          </div>
          <label className="search-input tools-search">
            <Search size={15} />
            <input
              aria-label="搜索工具"
              placeholder="搜索工具…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
        </div>
        <div className="tool-grid">
          {selected.map((tool, index) => {
            const Icon = toolIcons[tool.icon as keyof typeof toolIcons] ?? Plug;
            return (
              <article className="tool-card" key={tool.id}>
                <div className="card-topline">
                  <span className={`tool-icon ${['purple', 'teal', 'amber', 'blue'][index % 4]}`}>
                    <Icon size={25} strokeWidth={1.5} />
                  </span>
                  <Badge tone={tool.marked ? 'purple' : 'neutral'}>
                    <span className={tool.marked ? 'tiny-dot' : 'offline-dot'} />
                    {tool.marked ? '演示已启用' : '未接入'}
                  </Badge>
                </div>
                <h3>{tool.name}</h3>
                {hints && <p>{tool.description}</p>}
                <div className="tool-detail">
                  <Link2 size={12} />
                  <span>{tool.detail}</span>
                </div>
                <div className="tool-card-footer">
                  <span>{tool.count > 0 ? `${tool.count} 项能力 · 示例` : '尚未发现工具'}</span>
                  <button
                    type="button"
                    aria-label={`查看配置 ${tool.name}`}
                    onClick={() => setDetailId(tool.id)}
                  >
                    查看配置
                    <ArrowUpRight size={14} />
                  </button>
                </div>
              </article>
            );
          })}
          {category !== 'builtin' && !query && (
            <button type="button" className="add-tool-card" onClick={() => setAdding(true)}>
              <span>
                <Plus size={24} strokeWidth={1.3} />
              </span>
              <strong>添加{categoryNames[category]}</strong>
              <p>本地配置示例</p>
              <span className="add-tool-arrow">
                配置
                <ChevronRight size={13} />
              </span>
            </button>
          )}
        </div>
        {selected.length === 0 && query && (
          <div className="empty-list">
            <Search size={28} />
            <h3>还没有找到这个工具</h3>
            <p>试试另一个关键词。</p>
          </div>
        )}
        <div className="subtle-notice">
          <ShieldCheck size={14} />
          本轮工具与数量均为配置示例，没有建立 MCP / API 连接，也不会执行脚本。
        </div>
      </div>
      {adding && (
        <Modal
          title={`添加${categoryNames[category]}`}
          subtitle="保存本地配置示例，不连接服务或运行命令。"
          onClose={resetForm}
        >
          <form onSubmit={addTool}>
            <label className="field-label" htmlFor="tool-name">
              显示名称
            </label>
            <input
              className="text-input"
              id="tool-name"
              data-autofocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
              maxLength={60}
              placeholder="例如：我的资料服务"
            />
            {category === 'mcp' && (
              <>
                <label className="field-label" htmlFor="tool-transport">
                  传输方式
                </label>
                <select
                  id="tool-transport"
                  className="text-input"
                  value={transport}
                  onChange={(event) => {
                    setTransport(event.target.value);
                    setError('');
                  }}
                >
                  <option value="stdio">stdio · 本地程序</option>
                  <option value="streamable-http">Streamable HTTP · 远程服务</option>
                </select>
              </>
            )}
            <label className="field-label" htmlFor="tool-endpoint">
              {category === 'http' || (category === 'mcp' && transport === 'streamable-http')
                ? '服务地址'
                : '启动命令（仅作为文本保存）'}
            </label>
            <input
              id="tool-endpoint"
              className="text-input monospace"
              value={endpoint}
              onChange={(event) => {
                setEndpoint(event.target.value);
                setError('');
              }}
              required
              maxLength={500}
              placeholder={
                category === 'http' || transport === 'streamable-http'
                  ? 'https://example.com/mcp'
                  : category === 'mcp'
                    ? 'npx my-mcp-server'
                    : 'node scripts/my-tool.mjs'
              }
            />
            <p className="field-hint">
              不在此原型中收集密钥。凭据存储、连接测试与工具发现留待核心实现。
            </p>
            {error && (
              <p role="alert" className="form-error">
                {error}
              </p>
            )}
            <div className="modal-actions">
              <button type="button" className="button button-secondary" onClick={resetForm}>
                取消
              </button>
              <button type="submit" className="button button-primary">
                保存配置示例
              </button>
            </div>
          </form>
        </Modal>
      )}
      {detail && (
        <Modal
          title={detail.name}
          subtitle={`${categoryNames[detail.category]} · 本地配置示例`}
          onClose={() => setDetailId(null)}
        >
          <div className="tool-modal-icon">
            <Settings2 size={25} />
          </div>
          <p className="detail-text">{detail.description}</p>
          <div className="directory-preview">
            <Code2 size={15} />
            <code>{detail.detail}</code>
          </div>
          <div className="setting-row">
            <div className="setting-description">
              <h3>标记演示启用</h3>
              <p>只改变界面标记，不建立实际连接。</p>
            </div>
            <Switch
              checked={detail.marked}
              label={`标记演示启用 ${detail.name}`}
              onChange={() =>
                update((current) => ({
                  ...current,
                  tools: current.tools.map((tool) =>
                    tool.id === detail.id ? { ...tool, marked: !tool.marked } : tool,
                  ),
                }))
              }
            />
          </div>
          <p className="field-hint">
            真实工具调用需由核心注册、发现和执行；原型不会把此标记报告为连接成功。
          </p>
          <button
            type="button"
            className="button button-primary full-width"
            onClick={() => setDetailId(null)}
          >
            完成
          </button>
        </Modal>
      )}
    </div>
  );
}
