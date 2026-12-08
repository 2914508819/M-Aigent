import { useState, type FormEvent } from 'react';
import {
  Activity,
  ArrowUpRight,
  Brain,
  Check,
  CheckCircle2,
  Clock3,
  FileText,
  Folder,
  KeyRound,
  Laptop,
  ListTodo,
  Monitor,
  Pause,
  Play,
  Plus,
  Search,
  Server,
  ShieldCheck,
  Smartphone,
  Terminal,
  Trash2,
  Wifi,
} from 'lucide-react';
import { Badge, IconButton, Modal, Switch, Tabs } from '../components';
import { uid } from '../domain/project';
import type { DemoTask, StatusTab, UpdateWorkspace, WorkspaceState } from '../domain/types';

const permissionItems = [
  {
    id: 'files',
    title: '项目文件',
    icon: Folder,
    description: '在项目工作区内读取与整理资料。',
    scope: '范围：当前项目目录',
  },
  {
    id: 'network',
    title: '网络访问',
    icon: Wifi,
    description: '访问网页与已配置的外部服务。',
    scope: '范围：按工具与任务配置',
  },
  {
    id: 'shell',
    title: '命令执行',
    icon: Terminal,
    description: '在指定的 Linux 或 Windows 执行环境中运行程序。',
    scope: '范围：指定执行节点',
  },
  {
    id: 'devices',
    title: '设备操作',
    icon: Smartphone,
    description: '通过设备适配器读取界面与执行操作。',
    scope: '范围：指定设备与能力',
  },
];
const devices = [
  {
    id: 'linux',
    title: 'Linux 工作节点',
    type: '执行环境',
    icon: Server,
    description: '计划支持持久工作目录、进程与浏览器。',
    capabilities: ['文件与进程', '浏览器自动化', '后台任务'],
    color: 'purple',
  },
  {
    id: 'android',
    title: 'Android 设备',
    type: '设备节点',
    icon: Smartphone,
    description: '计划支持 Android 界面观察与应用操作。',
    capabilities: ['界面观察', '应用操作', '结果截图'],
    color: 'teal',
  },
  {
    id: 'windows',
    title: 'Windows',
    type: '部署 / 管理入口',
    icon: Monitor,
    description: '采用跨平台 Node.js 核心，具体执行器另行适配。',
    capabilities: ['Web 入口', 'Node.js 服务', 'Windows 执行器待实现'],
    color: 'blue',
  },
  {
    id: 'mac',
    title: 'macOS',
    type: '部署 / 管理入口',
    icon: Laptop,
    description: '复用同一套核心与界面，保留桌面封装的可能。',
    capabilities: ['Web 入口', 'Node.js 服务', '桌面壳待评估'],
    color: 'amber',
  },
];

export function StatusPage({
  state,
  update,
  notify,
  activeTab: tab,
  onTabChange: setTab,
}: {
  state: WorkspaceState;
  update: UpdateWorkspace;
  notify: (text: string) => void;
  activeTab: StatusTab;
  onTabChange: (tab: StatusTab) => void;
}) {
  const [filter, setFilter] = useState('all');
  const [memoryQuery, setMemoryQuery] = useState('');
  const [modal, setModal] = useState<'task' | 'memory' | null>(null);
  const [detail, setDetail] = useState<{ title: string; text: string } | null>(null);
  const [name, setName] = useState('');
  const [content, setContent] = useState('');
  const tabs = [
    { id: 'tasks' as const, label: '任务', icon: ListTodo, count: state.tasks.length },
    { id: 'permissions' as const, label: '授权', icon: KeyRound },
    { id: 'devices' as const, label: '设备', icon: Monitor },
    { id: 'memory' as const, label: '记忆', icon: Brain },
  ];
  function addEntry(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return;
    if (modal === 'task') {
      const task: DemoTask = {
        id: uid('task'),
        title: name.trim(),
        project: state.projects.find((project) => project.id === state.activeProjectId)!.name,
        description: content.trim() || '这是一条本地演示任务，未提交给执行器。',
        status: 'waiting',
        progress: 0,
      };
      update((current) => ({ ...current, tasks: [...current.tasks, task] }));
      notify('演示任务已保存，未启动后台执行。');
    } else {
      update((current) => ({
        ...current,
        memories: [
          ...current.memories,
          { id: uid('memory'), title: name.trim(), content: content.trim(), category: '偏好' },
        ],
      }));
      notify('已保存一条浏览器本地演示记忆。');
    }
    setModal(null);
    setName('');
    setContent('');
  }
  function toggleTask(task: DemoTask) {
    update((current) => ({
      ...current,
      tasks: current.tasks.map((item) =>
        item.id === task.id
          ? { ...item, status: item.status === 'running' ? 'waiting' : 'running' }
          : item,
      ),
    }));
    notify('已切换演示状态；没有运行或停止真实进程。');
  }
  const filteredTasks = state.tasks.filter((task) => filter === 'all' || task.status === filter);
  return (
    <div className="page-container status-page">
      <h1 className="sr-only">状态</h1>
      <div className="page-toolbar">
        <Tabs items={tabs} active={tab} onChange={setTab} label="状态分类" />
        <Badge tone="purple">
          <span className="tiny-dot" />
          演示数据
        </Badge>
      </div>
      <div
        className="tab-panel"
        role="tabpanel"
        aria-label={tabs.find((item) => item.id === tab)?.label}
      >
        {tab === 'tasks' && (
          <>
            <div className="stats-grid">
              {[
                { label: '全部任务', value: state.tasks.length, icon: ListTodo, color: 'purple' },
                {
                  label: '示例进行中',
                  value: state.tasks.filter((task) => task.status === 'running').length,
                  icon: Activity,
                  color: 'teal',
                },
                {
                  label: '等待继续',
                  value: state.tasks.filter((task) => task.status === 'waiting').length,
                  icon: Clock3,
                  color: 'amber',
                },
                {
                  label: '示例已完成',
                  value: state.tasks.filter((task) => task.status === 'completed').length,
                  icon: CheckCircle2,
                  color: 'blue',
                },
              ].map(({ label, value, icon: Icon, color }) => (
                <div className="stat-card" key={label}>
                  <span className={`stat-icon ${color}`}>
                    <Icon size={19} />
                  </span>
                  <div>
                    <span>{label}</span>
                    <strong>{value.toString().padStart(2, '0')}</strong>
                  </div>
                  <span className="stat-decoration">↗</span>
                </div>
              ))}
            </div>
            <div className="list-toolbar">
              <div className="filter-pills" aria-label="任务筛选">
                {[
                  { id: 'all', text: '全部' },
                  { id: 'running', text: '进行中' },
                  { id: 'waiting', text: '等待中' },
                  { id: 'completed', text: '已完成' },
                ].map((item) => (
                  <button
                    type="button"
                    key={item.id}
                    className={filter === item.id ? 'active' : ''}
                    onClick={() => setFilter(item.id)}
                  >
                    {item.text}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="button button-primary button-small"
                onClick={() => setModal('task')}
              >
                <Plus size={15} />
                添加演示任务
              </button>
            </div>
            <div className="task-list">
              {filteredTasks.map((task) => (
                <article className="task-card" key={task.id}>
                  <span
                    className={`task-symbol ${task.status === 'completed' ? 'teal' : task.status === 'waiting' ? 'amber' : 'purple'}`}
                  >
                    {task.status === 'completed' ? (
                      <Check size={21} />
                    ) : task.status === 'waiting' ? (
                      <Clock3 size={21} />
                    ) : (
                      <SparklesIcon />
                    )}
                  </span>
                  <div className="task-content">
                    <div className="task-title">
                      <h3>{task.title}</h3>
                      <Badge
                        tone={
                          task.status === 'running'
                            ? 'purple'
                            : task.status === 'completed'
                              ? 'green'
                              : 'amber'
                        }
                      >
                        {task.status === 'running'
                          ? '进行中 · 示例'
                          : task.status === 'completed'
                            ? '已完成 · 示例'
                            : '等待中 · 示例'}
                      </Badge>
                    </div>
                    <p>{task.description}</p>
                    <div className="task-meta">
                      <span>
                        <Folder size={12} />
                        {task.project}
                      </span>
                      <span>本地原型</span>
                    </div>
                    {task.status === 'running' && (
                      <div className="progress-track">
                        <span style={{ width: `${task.progress}%` }} />
                      </div>
                    )}
                  </div>
                  <IconButton
                    icon={
                      task.status === 'completed'
                        ? ArrowUpRight
                        : task.status === 'running'
                          ? Pause
                          : Play
                    }
                    label={
                      task.status === 'completed'
                        ? `查看记录 ${task.title}`
                        : task.status === 'running'
                          ? `暂停演示 ${task.title}`
                          : `继续演示 ${task.title}`
                    }
                    onClick={() =>
                      task.status === 'completed'
                        ? setDetail({
                            title: task.title,
                            text: `${task.description}\n\n这是一条 UI 演示记录，没有对应的真实执行日志或生成文件。`,
                          })
                        : toggleTask(task)
                    }
                  />
                </article>
              ))}
              {filteredTasks.length === 0 && (
                <div className="empty-list">
                  <ListTodo size={28} />
                  <h3>暂无演示任务</h3>
                  <p>这个分类还没有演示任务。</p>
                </div>
              )}
            </div>
            <div className="subtle-notice">
              <ShieldCheck size={14} />
              这里展示状态与交互，不代表后台正在执行任务。真实调度将在核心阶段接入。
            </div>
          </>
        )}
        {tab === 'permissions' && (
          <>
            <div className="notice-card">
              <ShieldCheck size={19} />
              <div>
                <strong>本轮开关仅用于体验</strong>
                <p>这些设置不会申请或更改 Android、Linux、Windows、macOS 的系统权限。</p>
              </div>
              <Badge>未接入权限服务</Badge>
            </div>
            <div className="settings-card permission-card">
              {permissionItems.map(({ id, title, icon: Icon, description, scope }) => (
                <div className="permission-row" key={id}>
                  <span className="permission-icon">
                    <Icon size={21} />
                  </span>
                  <div className="setting-description">
                    <h3>
                      {title}
                      <Badge>演示开关</Badge>
                    </h3>
                    <p>{description}</p>
                    <small>{scope}</small>
                  </div>
                  <Switch
                    checked={state.permissions[id]}
                    label={`${title}演示授权`}
                    onChange={() => {
                      update((current) => ({
                        ...current,
                        permissions: { ...current.permissions, [id]: !current.permissions[id] },
                      }));
                      notify('演示偏好已保存，系统权限未发生变化。');
                    }}
                  />
                </div>
              ))}
            </div>
          </>
        )}
        {tab === 'devices' && (
          <>
            <div className="device-grid">
              {devices.map(({ id, title, type, icon: Icon, description, capabilities, color }) => (
                <article className="device-card" key={id}>
                  <div className="card-topline">
                    <span className={`device-icon ${color}`}>
                      <Icon size={25} strokeWidth={1.5} />
                    </span>
                    <Badge>
                      <span className="offline-dot" />
                      待接入
                    </Badge>
                  </div>
                  <span className="card-eyebrow">{type}</span>
                  <h3>{title}</h3>
                  <p>{description}</p>
                  <div className="capability-tags">
                    {capabilities.map((capability) => (
                      <span key={capability}>{capability}</span>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="card-footer-button"
                    onClick={() =>
                      setDetail({
                        title: `${title} · 接入规划`,
                        text: `${description}\n\n计划能力：${capabilities.join('、')}。\n\n本轮只有界面与能力规划，尚未连接、检测或操作这台设备，也未完成该平台运行测试。`,
                      })
                    }
                  >
                    查看接入规划
                    <ArrowUpRight size={15} />
                  </button>
                </article>
              ))}
            </div>
          </>
        )}
        {tab === 'memory' && (
          <>
            <div className="list-toolbar memory-toolbar">
              <label className="search-input memory-search">
                <Search size={16} />
                <input
                  aria-label="搜索记忆"
                  placeholder="搜索记忆…"
                  value={memoryQuery}
                  onChange={(event) => setMemoryQuery(event.target.value)}
                />
              </label>
              <button
                type="button"
                className="button button-primary button-small"
                onClick={() => setModal('memory')}
              >
                <Plus size={15} />
                添加记忆
              </button>
            </div>
            <div className="memory-grid">
              {state.memories
                .filter((memory) =>
                  `${memory.title}${memory.content}`
                    .toLowerCase()
                    .includes(memoryQuery.toLowerCase()),
                )
                .map((memory) => (
                  <article className="memory-card" key={memory.id}>
                    <div className="card-topline">
                      <Badge
                        tone={
                          memory.category === '偏好'
                            ? 'purple'
                            : memory.category === '习惯'
                              ? 'green'
                              : 'amber'
                        }
                      >
                        {memory.category}
                      </Badge>
                      <IconButton
                        icon={Trash2}
                        label={`移除记忆 ${memory.title}`}
                        onClick={() => {
                          update((current) => ({
                            ...current,
                            memories: current.memories.filter((item) => item.id !== memory.id),
                          }));
                          notify('已从浏览器演示数据中移除。');
                        }}
                      />
                    </div>
                    <h3>{memory.title}</h3>
                    <p>{memory.content}</p>
                    <div className="memory-source">
                      <Brain size={12} />
                      本地演示记忆
                    </div>
                  </article>
                ))}
            </div>
            {!state.memories.some((memory) =>
              `${memory.title}${memory.content}`.toLowerCase().includes(memoryQuery.toLowerCase()),
            ) && (
              <div className="empty-list">
                <Brain size={28} />
                <h3>没有找到这条记忆</h3>
                <p>换个关键词，或添加一条新的本地记忆。</p>
              </div>
            )}
            <div className="subtle-notice">
              <FileText size={14} />
              记忆保存在当前浏览器中，不会自动发送给 AI 供应商。
            </div>
          </>
        )}
      </div>
      {modal && (
        <Modal
          title={modal === 'task' ? '添加一件想做的事' : '留下一条值得记住的事'}
          subtitle="仅保存到当前浏览器的演示数据。"
          onClose={() => {
            setModal(null);
            setName('');
            setContent('');
          }}
        >
          <form onSubmit={addEntry}>
            <label className="field-label" htmlFor="entry-title">
              {modal === 'task' ? '任务名称' : '记忆标题'}
            </label>
            <input
              id="entry-title"
              className="text-input"
              required
              maxLength={80}
              data-autofocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="给它一个简单的名字"
            />
            <label className="field-label" htmlFor="entry-content">
              {modal === 'task' ? '补充说明' : '记忆内容'}
            </label>
            <textarea
              id="entry-content"
              className="text-input form-textarea"
              value={content}
              onChange={(event) => setContent(event.target.value)}
              maxLength={1000}
              required={modal === 'memory'}
              placeholder="可以慢慢说…"
            />
            <div className="modal-actions">
              <button
                className="button button-secondary"
                type="button"
                onClick={() => setModal(null)}
              >
                取消
              </button>
              <button className="button button-primary" type="submit">
                保存到本地
              </button>
            </div>
          </form>
        </Modal>
      )}
      {detail && (
        <Modal title={detail.title} onClose={() => setDetail(null)}>
          <p className="detail-text">{detail.text}</p>
          <button
            type="button"
            className="button button-primary full-width"
            onClick={() => setDetail(null)}
          >
            知道了
          </button>
        </Modal>
      )}
    </div>
  );
}
function SparklesIcon() {
  return <Activity size={21} />;
}
