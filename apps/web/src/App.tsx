import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Activity,
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Command,
  Folder,
  FolderPlus,
  Layers3,
  Menu,
  MessageCircle,
  Network,
  Plus,
  Search,
  Settings2,
  Sparkles,
  Sun,
  Moon,
  X,
} from 'lucide-react';
import { Badge, IconButton, Modal } from './components';
import { useWorkspace } from './store';
import { useConversations } from './useConversations';
import { mergeConversations } from './conversation-runtime';
import { freshState } from './data/demo';
import { projectDirectory, projectFolder, ROOT_PROJECT_ID, uid } from './domain/project';
import {
  ApiError,
  createDirectoryProject,
  inspectProjectOperation,
  loadWorkspace,
  mergeWorkspace,
  toLocalProject,
  type ServerProject,
  type WorkspaceSnapshot,
} from './runtime';
import type { Page, Project, StatusTab } from './domain/types';
import { ChatPage } from './pages/Chat';
import { StatusPage } from './pages/Status';
import { ToolsPage } from './pages/Tools';
import { RoutingPage } from './pages/Routing';
import { SettingsPage } from './pages/Settings';

const navigation = [
  { id: 'chat', label: '对话', icon: MessageCircle },
  { id: 'status', label: '状态', icon: Activity },
  { id: 'tools', label: '工具', icon: Layers3 },
  { id: 'routing', label: '路由', icon: Network },
  { id: 'settings', label: '设置', icon: Settings2 },
] as const;

function currentPage(): Page {
  const hash = location.hash.slice(1);
  return navigation.some((item) => item.id === hash) ? (hash as Page) : 'chat';
}

const PENDING_PROJECT_KEY = 'm-aigent.project-create.v1';
interface ProjectAttempt {
  name: string;
  operationId: string;
}
function pendingProject(): ProjectAttempt | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(PENDING_PROJECT_KEY) || 'null');
    return value && typeof value.name === 'string' && typeof value.operationId === 'string'
      ? value
      : null;
  } catch {
    return null;
  }
}

export function App() {
  const { state, update, storageError, legacyArchive, saveLegacyArchive, legacyError } =
    useWorkspace();
  const [page, setPage] = useState<Page>(currentPage);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [statusTab, setStatusTab] = useState<StatusTab>('tasks');
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [projectAttempt, setProjectAttempt] = useState<ProjectAttempt | null>(pendingProject);
  const [projectName, setProjectName] = useState(() => pendingProject()?.name ?? '');
  const [projectError, setProjectError] = useState('');
  const [projectBusy, setProjectBusy] = useState(false);
  const projectLock = useRef(false);
  const [continueOpen, setContinueOpen] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [continueBusy, setContinueBusy] = useState(false);
  const [continueError, setContinueError] = useState('');
  const [runtime, setRuntime] = useState<WorkspaceSnapshot | null>(null);
  const [runtimeError, setRuntimeError] = useState('');
  const [runtimeLoading, setRuntimeLoading] = useState(true);
  const [toast, setToast] = useState('');
  const chats = useConversations({
    state,
    update,
    runtime,
    notify: setToast,
    legacyArchive,
    saveLegacyArchive,
  });
  const searchRef = useRef<HTMLInputElement>(null);
  const activeProject = state.projects.find((project) => project.id === state.activeProjectId)!;
  const activeConversation = activeProject.conversations.find(
    (conversation) => conversation.id === state.activeConversationId,
  )!;
  const pageLabel = navigation.find((item) => item.id === page)!.label;
  const rootDirectory =
    runtime?.rootDirectory ??
    state.projects.find((project) => project.id === ROOT_PROJECT_ID)!.directory;

  useEffect(() => {
    let active = true;
    loadWorkspace()
      .then((snapshot) => {
        if (!active) return;
        setRuntime(snapshot);
        setRuntimeError('');
        update((current) => mergeWorkspace(current, snapshot));
      })
      .catch((error: Error) => {
        if (active) setRuntimeError(error.message);
      })
      .finally(() => {
        if (active) setRuntimeLoading(false);
      });
    return () => {
      active = false;
    };
  }, [update]);

  useEffect(() => {
    location.hash = page;
    document.title = `M·Aigent · ${page === 'chat' ? activeProject.name : pageLabel}`;
  }, [page, activeProject.name, pageLabel]);
  useEffect(() => {
    const onHash = () => setPage(currentPage());
    const onKey = (event: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"]') && (event.ctrlKey || event.metaKey)) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSidebarOpen(true);
        setTimeout(() => searchRef.current?.focus(), 0);
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'j') {
        event.preventDefault();
        newConversationRef.current();
      }
      if (event.key === 'Escape') setSidebarOpen(false);
    };
    window.addEventListener('hashchange', onHash);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      document.documentElement.dataset.theme =
        state.settings.theme === 'system'
          ? media.matches
            ? 'dark'
            : 'light'
          : state.settings.theme;
    };
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [state.settings.theme]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(''), 4300);
    return () => clearTimeout(timer);
  }, [toast]);

  function navigate(next: Page) {
    setPage(next);
    setSidebarOpen(false);
  }
  function selectProject(project: Project, conversationId?: string) {
    const id =
      conversationId ??
      project.conversations.find((chat) => chat.id === project.lastConversationId)?.id ??
      project.conversations[0]?.id ??
      state.activeConversationId;
    update((current) => ({
      ...current,
      activeProjectId: project.id,
      activeConversationId: id,
      projects: current.projects.map((item) =>
        item.id === project.id ? { ...item, lastConversationId: id } : item,
      ),
    }));
    navigate('chat');
  }
  function newConversation() {
    if (activeProject.kind === 'project') {
      void chats.createInProject(activeProject.id);
      navigate('chat');
    } else {
      // No project selected yet: guide to creating one instead of
      // silently starting a conversation in the root directory.
      openNewProject();
    }
  }
  const newConversationRef = useRef(newConversation);
  newConversationRef.current = newConversation;
  async function refreshRuntime() {
    setRuntimeLoading(true);
    try {
      const snapshot = await loadWorkspace();
      setRuntime(snapshot);
      setRuntimeError('');
      update((current) => mergeWorkspace(current, snapshot));
      return snapshot;
    } catch (error) {
      setRuntimeError((error as Error).message);
      setRuntime(null);
      update((current) => ({
        ...current,
        projects: current.projects.map((project) =>
          project.kind ? { ...project, directoryStatus: 'unverified' } : project,
        ),
      }));
      throw error;
    } finally {
      setRuntimeLoading(false);
    }
  }
  function rememberAttempt(attempt: ProjectAttempt | null) {
    setProjectAttempt(attempt);
    try {
      if (attempt) sessionStorage.setItem(PENDING_PROJECT_KEY, JSON.stringify(attempt));
      else sessionStorage.removeItem(PENDING_PROJECT_KEY);
    } catch {
      // In-memory recovery remains available when session storage is read-only.
    }
  }
  function openNewProject() {
    setProjectError('');
    setNewProjectOpen(true);
    setSidebarOpen(false);
    if (!runtime) void refreshRuntime().catch(() => {});
  }
  async function completeProject(record: ServerProject) {
    const conversation = await chats.ensureProject(record.id);
    const local = toLocalProject(record);
    update((current) => {
      const existing = current.projects.find((project) => project.id === record.id);
      const project = existing ? toLocalProject(record, existing) : local;
      const conversationId =
        project.conversations.find((chat) => chat.id === project.lastConversationId)?.id ??
        project.conversations[0].id;
      const merged = mergeConversations(
        {
          ...current,
          projects: existing
            ? current.projects.map((item) => (item.id === project.id ? project : item))
            : [...current.projects, project],
          activeProjectId: project.id,
          activeConversationId: conversationId,
        },
        [conversation],
      );
      return { ...merged, activeProjectId: project.id, activeConversationId: conversation.id };
    });
    setRuntime((snapshot) =>
      snapshot
        ? {
            ...snapshot,
            projects: [...snapshot.projects.filter((project) => project.id !== record.id), record],
          }
        : snapshot,
    );
    rememberAttempt(null);
    setProjectName('');
    setProjectError('');
    setNewProjectOpen(false);
    navigate('chat');
    setToast(`项目目录已就绪：${record.directory}，已开启项目对话。`);
  }
  async function createProject(event: FormEvent) {
    event.preventDefault();
    if (projectLock.current) return;
    try {
      projectFolder(projectName);
    } catch (error) {
      setProjectError((error as Error).message);
      return;
    }
    projectLock.current = true;
    setProjectBusy(true);
    setProjectError('');
    try {
      await refreshRuntime();
      const attempt = projectAttempt ?? {
        name: projectName.normalize('NFKC').trim(),
        operationId: uid('create-project'),
      };
      if (projectAttempt) {
        const result = await inspectProjectOperation(attempt.operationId);
        if (result) {
          await completeProject(result);
          return;
        }
      }
      rememberAttempt(attempt);
      const result = await createDirectoryProject(attempt.name, attempt.operationId);
      await completeProject(result);
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.code !== 'OPERATION_OUTCOME_UNKNOWN' &&
        ([400, 409, 413, 415, 422].includes(error.status) || error.operationStatus === 'failed')
      )
        rememberAttempt(null);
      setProjectError((error as Error).message);
    } finally {
      projectLock.current = false;
      setProjectBusy(false);
    }
  }
  function openContinue() {
    setSelectedProjectId(activeProject.kind ? activeProject.id : '');
    setContinueError('');
    setContinueOpen(true);
    setSidebarOpen(false);
    void refreshRuntime().catch(() => {});
  }
  async function continueProject(event: FormEvent) {
    event.preventDefault();
    if (!selectedProjectId || continueBusy) return;
    setContinueBusy(true);
    setContinueError('');
    try {
      const snapshot = await refreshRuntime();
      const available =
        selectedProjectId === ROOT_PROJECT_ID ||
        snapshot.projects.some(
          (project) => project.id === selectedProjectId && project.directoryStatus === 'ready',
        );
      if (!available) throw new Error('该项目目录已缺失或暂不可用，请选择其他项目。');
      const records = await chats.refresh(snapshot);
      update((current) => {
        const synced = mergeConversations(mergeWorkspace(current, snapshot), records);
        const project = synced.projects.find((item) => item.id === selectedProjectId)!;
        return {
          ...synced,
          activeProjectId: project.id,
          activeConversationId:
            project.conversations.find((chat) => chat.id === project.lastConversationId)?.id ??
            project.conversations[0].id,
        };
      });
      setContinueOpen(false);
      navigate('chat');
      setToast('已切换到所选项目，接着上次的对话继续。');
    } catch (error) {
      setContinueError((error as Error).message);
    } finally {
      setContinueBusy(false);
    }
  }

  const filteredProjects = state.projects.filter((project) =>
    project.name.toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <div className={`app-shell ${state.settings.compact ? 'is-compact' : ''}`}>
      {sidebarOpen && (
        <button
          className="sidebar-scrim"
          aria-label="收起侧栏"
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <aside className={`sidebar ${sidebarOpen ? 'open' : ''}`} aria-label="工作空间导航">
        <a
          className="brand"
          href="#chat"
          onClick={() => navigate('chat')}
          aria-label="M·Aigent 首页"
        >
          <span className="brand-mark">
            m<span>✦</span>
          </span>
          <span className="brand-name">M·Aigent</span>
        </a>
        <button className="workspace-selector" type="button" onClick={() => setAboutOpen(true)}>
          <span className="workspace-avatar">
            <Sparkles size={17} />
          </span>
          <span>
            我的工作空间<small>本地工作空间</small>
          </span>
          <ChevronDown size={14} />
        </button>
        <nav className="primary-nav" aria-label="主导航">
          {navigation.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              className={`nav-item ${page === id ? 'active' : ''}`}
              aria-current={page === id ? 'page' : undefined}
              onClick={() => navigate(id)}
            >
              <Icon size={19} strokeWidth={1.7} />
              <span>{label}</span>
              {id === 'chat' && <span className="nav-shortcut">⌘ J</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-projects">
          <div className="section-label">
            <span>我的项目</span>
            <IconButton icon={Plus} label="添加项目" onClick={openNewProject} />
          </div>
          <label className="project-search">
            <Search size={14} />
            <input
              ref={searchRef}
              aria-label="搜索项目"
              placeholder="搜索项目…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <kbd>⌘ K</kbd>
          </label>
          <div className="project-list">
            {filteredProjects.map((project) => (
              <div className="project-group" key={project.id}>
                <button
                  type="button"
                  className={`project-item ${activeProject.id === project.id ? 'selected' : ''}`}
                  onClick={() => selectProject(project)}
                >
                  <Folder size={16} className={`folder-${project.color}`} />
                  <span>{project.name}</span>
                  {activeProject.id === project.id ? (
                    <ChevronDown size={13} />
                  ) : (
                    <ChevronRight size={13} />
                  )}
                </button>
                {activeProject.id === project.id && (
                  <div className="conversation-list">
                    {project.conversations.map((conversation) => (
                      <button
                        type="button"
                        key={conversation.id}
                        className={activeConversation.id === conversation.id ? 'selected' : ''}
                        onClick={() => selectProject(project, conversation.id)}
                      >
                        <span className="conversation-dot" />
                        {conversation.title}
                      </button>
                    ))}
                    {project.kind === 'project' ? (
                      <button
                        type="button"
                        className="new-conversation"
                        disabled={chats.createBusy}
                        onClick={newConversation}
                      >
                        <Plus size={13} />
                        新建会话
                      </button>
                    ) : (
                      <button type="button" className="new-conversation" onClick={openNewProject}>
                        <FolderPlus size={13} />
                        创建项目后聊天
                      </button>
                    )}
                  </div>
                )}
              </div>
            ))}
            {filteredProjects.length === 0 && <p className="sidebar-empty">还没有找到这个项目</p>}
          </div>
          <button type="button" className="new-project-button" onClick={openNewProject}>
            <FolderPlus size={16} />
            创建新项目
            <Plus size={14} />
          </button>
        </div>
        <div className="sidebar-bottom">
          <button type="button" className="user-profile" onClick={() => navigate('settings')}>
            <span className="user-avatar">Y</span>
            <span>
              YG<small>个人工作空间</small>
            </span>
            <Settings2 size={16} />
          </button>
        </div>
      </aside>
      <div className="workspace">
        <header className="topbar">
          <div className="topbar-left">
            <IconButton
              icon={Menu}
              label="展开导航"
              className="mobile-menu"
              onClick={() => setSidebarOpen(true)}
            />
            <span className="breadcrumb-home">
              <Layers3 size={15} />
              工作空间
            </span>
            <ChevronRight size={13} className="breadcrumb-separator" />
            <span className="breadcrumb-current">
              {page === 'chat' ? activeProject.name : pageLabel}
            </span>
          </div>
          <div className="topbar-right">
            <span className="preview-indicator" title="工作空间服务连接状态">
              <i />
              {runtime ? '已连接' : runtimeLoading ? '连接中' : '服务离线'}
            </span>
            <span className="topbar-divider" />
            <IconButton
              icon={state.settings.theme === 'dark' ? Moon : Sun}
              label="切换明暗主题"
              onClick={() =>
                update((current) => ({
                  ...current,
                  settings: {
                    ...current.settings,
                    theme: document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark',
                  },
                }))
              }
            />
            <IconButton icon={CircleHelp} label="原型说明" onClick={() => setAboutOpen(true)} />
          </div>
        </header>
        {storageError && (
          <div className="storage-warning" role="alert">
            当前浏览器的本地存储不可写，修改仅保留在本次页面中。可以在设置中导出。
          </div>
        )}
        {runtimeError && (
          <div className="runtime-warning">
            <span>{runtimeError}</span>
            <button
              type="button"
              disabled={runtimeLoading}
              onClick={() => void refreshRuntime().catch(() => {})}
            >
              {runtimeLoading ? '正在核对…' : '重新连接'}
            </button>
          </div>
        )}
        {(chats.error || legacyError) && (
          <div className="runtime-warning" role="alert">
            <span>{legacyError || chats.error}</span>
            <button
              type="button"
              disabled={chats.loading || !runtime}
              onClick={() => void chats.refresh().catch(() => {})}
            >
              {chats.loading ? '正在加载会话…' : '重新加载会话'}
            </button>
          </div>
        )}
        <main
          className={`main-content ${page === 'chat' ? 'chat-main' : ''} ${page === 'routing' ? 'routing-main' : ''}`}
          id="main-content"
        >
          {page === 'chat' && (
            <ChatPage
              project={activeProject}
              projects={state.projects}
              conversation={activeConversation}
              update={update}
              notify={setToast}
              hints={state.settings.hints}
              connected={!!runtime}
              chatReady={chats.ready}
              sending={chats.outbox.some(
                (message) => message.conversationId === activeConversation.id,
              )}
              sendMessage={chats.send}
              retryMessage={chats.retry}
              openMigration={() => navigate('settings')}
              openNewProject={openNewProject}
              newConversation={newConversation}
              selectProject={(project) => selectProject(project)}
              openContinue={openContinue}
              openStatus={() => {
                setStatusTab('devices');
                navigate('status');
              }}
            />
          )}
          {page === 'status' && (
            <StatusPage
              state={state}
              update={update}
              notify={setToast}
              activeTab={statusTab}
              onTabChange={setStatusTab}
            />
          )}
          {page === 'tools' && (
            <ToolsPage
              tools={state.tools}
              hints={state.settings.hints}
              update={update}
              notify={setToast}
            />
          )}
          {page === 'routing' && <RoutingPage />}
          {page === 'settings' && (
            <SettingsPage
              state={state}
              update={update}
              notify={setToast}
              rootDirectory={rootDirectory}
              connected={!!runtime}
              legacyCount={chats.legacyCount}
              migrationComplete={chats.migrationComplete}
              migrationBusy={chats.migrationBusy}
              onMigrate={chats.migrate}
              onReset={() =>
                update((current) => ({
                  ...current,
                  tasks: freshState().tasks,
                  tools: freshState().tools,
                  memories: freshState().memories,
                  permissions: freshState().permissions,
                  settings: { ...freshState().settings, projectRoot: rootDirectory },
                }))
              }
            />
          )}
        </main>
        <nav className="mobile-nav" aria-label="移动端导航">
          {navigation.map(({ id, label, icon: Icon }) => (
            <button
              type="button"
              key={id}
              aria-current={page === id ? 'page' : undefined}
              className={page === id ? 'active' : ''}
              onClick={() => navigate(id)}
            >
              <Icon size={20} strokeWidth={1.8} />
              <span>{label}</span>
            </button>
          ))}
        </nav>
      </div>
      {toast && (
        <div className="toast" role="status">
          <span className="toast-icon">
            <Check size={15} />
          </span>
          {toast}
          <button type="button" onClick={() => setToast('')} aria-label="关闭提示">
            <X size={14} />
          </button>
        </div>
      )}
      {newProjectOpen && (
        <Modal
          title="新项目，叫什么名字？"
          subtitle="先创建独立的项目目录，再开启属于它的新会话。"
          onClose={() => {
            if (projectBusy) return;
            setNewProjectOpen(false);
            setProjectError('');
          }}
        >
          <form onSubmit={createProject} aria-busy={projectBusy}>
            <label className="field-label" htmlFor="project-name">
              项目名称
            </label>
            <input
              className="text-input"
              id="project-name"
              data-autofocus
              placeholder="这个项目叫什么？"
              maxLength={48}
              value={projectName}
              disabled={projectBusy || !!projectAttempt}
              onChange={(event) => {
                setProjectName(event.target.value);
                setProjectError('');
              }}
              required
            />
            <div className="field-label">将创建的项目目录</div>
            <div className="directory-preview">
              <Folder size={16} />
              <code>
                {(() => {
                  if (!runtime) return '等待 Node.js 确认根目录…';
                  try {
                    return projectDirectory(
                      projectName || '项目名称',
                      state.projects.map((project) => project.directory),
                      runtime.rootDirectory,
                    );
                  } catch {
                    return `${runtime.rootDirectory}/…`;
                  }
                })()}
              </code>
              <Badge>创建前预览</Badge>
            </div>
            <p className="field-hint">
              同名目录会自动添加序号；实际路径以服务创建结果为准。项目会话和消息保存在服务端。
            </p>
            {projectAttempt && (
              <p className="field-hint">
                上次创建结果待核对。将沿用同一操作编号检查，不重复创建目录。
              </p>
            )}
            {projectError && (
              <p className="form-error" role="alert">
                {projectError}
              </p>
            )}
            <div className="modal-actions">
              <button
                type="button"
                className="button button-secondary"
                disabled={projectBusy}
                onClick={() => setNewProjectOpen(false)}
              >
                稍后再说
              </button>
              <button
                type="submit"
                className="button button-primary"
                disabled={projectBusy || runtimeLoading}
              >
                <Plus size={16} />
                {projectBusy
                  ? '正在核对目录…'
                  : projectAttempt
                    ? '核对并继续'
                    : '创建项目并开始对话'}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {continueOpen && (
        <Modal
          title="接着哪个项目继续？"
          subtitle="查看项目目录，选择后回到上次的对话。"
          onClose={() => {
            if (!continueBusy) setContinueOpen(false);
          }}
        >
          <form onSubmit={continueProject} aria-busy={continueBusy || runtimeLoading}>
            <div className="field-label">当前项目目录</div>
            <div className="directory-preview">
              <Folder size={16} />
              <code>{activeProject.directory}</code>
              <Badge>{activeProject.kind ? '当前目录' : '旧版示例'}</Badge>
            </div>
            <div className="field-label" id="continue-project-label">
              选择要继续的项目
            </div>
            <div
              className="project-choices"
              role="radiogroup"
              aria-labelledby="continue-project-label"
            >
              {state.projects
                .filter((project) => project.kind)
                .map((project) => (
                  <label
                    className={`project-choice ${selectedProjectId === project.id ? 'selected' : ''}`}
                    key={project.id}
                  >
                    <input
                      type="radio"
                      name="continue-project"
                      value={project.id}
                      checked={selectedProjectId === project.id}
                      disabled={
                        continueBusy ||
                        runtimeLoading ||
                        !runtime ||
                        project.directoryStatus !== 'ready'
                      }
                      onChange={() => setSelectedProjectId(project.id)}
                    />
                    <Folder size={17} className={`folder-${project.color}`} />
                    <span className="project-choice-text">
                      <strong>{project.name}</strong>
                      <code>{project.directory}</code>
                      <small>
                        {project.conversations.length} 个对话 ·{' '}
                        {project.directoryStatus === 'ready'
                          ? '目录已就绪'
                          : project.directoryStatus === 'missing'
                            ? '目录已缺失'
                            : '目录待核对'}
                      </small>
                    </span>
                    {selectedProjectId === project.id && <Check size={16} />}
                  </label>
                ))}
            </div>
            <p className="field-hint">
              只列出真实登记的目录；旧版浏览器示例仍留在侧栏。继续前会再次核对目录状态。
            </p>
            {(continueError || runtimeError) && (
              <p className="form-error" role="alert">
                {continueError || runtimeError}
              </p>
            )}
            <div className="modal-actions">
              <button
                type="button"
                className="button button-secondary"
                disabled={continueBusy || runtimeLoading}
                onClick={() => void refreshRuntime().catch(() => {})}
              >
                刷新目录
              </button>
              <button
                type="submit"
                className="button button-primary"
                disabled={
                  !selectedProjectId ||
                  continueBusy ||
                  runtimeLoading ||
                  !runtime ||
                  state.projects.find((project) => project.id === selectedProjectId)
                    ?.directoryStatus !== 'ready'
                }
              >
                <MessageCircle size={16} />
                {continueBusy ? '正在核对…' : '继续对话'}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {aboutOpen && (
        <Modal
          title="这是你的工作空间，正在生长。"
          subtitle="M·Aigent · 服务端会话 0.1"
          onClose={() => setAboutOpen(false)}
        >
          <div className="about-illustration">
            <span className="brand-mark large">
              m<span>✦</span>
            </span>
          </div>
          <p className="about-text">
            独立的个人 Agent 工作空间，默认对接 Magpie
            网关；路由页提供精简管理界面，任务、会话与工具由 M·Aigent 组织。
          </p>
          <div className="about-facts">
            <span>
              <Check size={15} />
              真实目录由 Node.js 创建，项目登记保存在服务端
            </span>
            <span>
              <Check size={15} />
              会话与消息保存在服务端；偏好留在当前浏览器
            </span>
            <span>
              <Check size={15} />
              Magpie 内置状态、目录、用量与管理写入已接入；推理待接
            </span>
            <span>
              <Command size={15} />
              Agent 模型循环、通用执行与设备连接尚未接入
            </span>
          </div>
          <p className="field-hint">
            项目目录与会话存储已接入；任务、设备、授权和工具页仍含原型演示，模型循环尚未接通，不操作其他本地应用或手机。
          </p>
          <button
            type="button"
            className="button button-primary full-width"
            onClick={() => setAboutOpen(false)}
          >
            继续探索
          </button>
        </Modal>
      )}
    </div>
  );
}
