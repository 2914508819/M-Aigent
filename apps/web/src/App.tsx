import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Activity,
  Check,
  ChevronRight,
  Folder,
  FolderPlus,
  GitBranch,
  Layers3,
  Menu,
  MessageCircle,
  MessageCirclePlus,
  MoreHorizontal,
  Network,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings2,
  Sun,
  Moon,
  Trash2,
  X,
} from 'lucide-react';
import { Badge, IconButton, Modal } from './components';
import { useWorkspace } from './store';
import { useConversations } from './useConversations';
import {
  mergeConversations,
  searchConversations,
  type ConversationSearchResult,
} from './conversation-runtime';
import { freshState } from './data/demo';
import { projectDirectory, projectFolder, ROOT_PROJECT_ID, uid } from './domain/project';
import {
  ApiError,
  branchDirectoryProject,
  createDirectoryProject,
  deleteDirectoryProject,
  inspectProjectOperation,
  loadWorkspace,
  mergeWorkspace,
  pinDirectoryProject,
  renameDirectoryProject,
  toLocalProject,
  type ServerProject,
  type WorkspaceSnapshot,
} from './runtime';
import type { Conversation, Page, PermissionMode, Project, StatusTab } from './domain/types';
import { ChatPage } from './pages/Chat';
import { LinkOpenDialog } from './link-open';
import { deriveAiStatus, pipelineStage } from './ai-status';
import { toolDisplayName } from './tool-names';
import { SubagentMonitor } from './subagent-monitor';
import { StatusPage } from './pages/Status';
import { ToolsPage } from './pages/Tools';
import { RoutingPage } from './pages/Routing';
import { SettingsPage } from './pages/Settings';
import packageJson from '../../../package.json';

const BUNDLED_VERSION = packageJson.version;

// Three-segment versions (segments carry at 10, but numeric comparison
// per segment still orders them correctly; a leftover four-segment page
// still compares segment-wise). Only a strictly newer server
// version means the open page is stale; an older server (rollback or a
// partial update) must not claim "有新版本".
function isNewerVersion(candidate: string, current: string): boolean {
  const a = candidate.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const b = current.split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return false;
}

const navigation = [
  { id: 'chat', label: '对话', icon: MessageCircle },
  { id: 'status', label: '状态', icon: Activity },
  { id: 'tools', label: '工具', icon: Layers3 },
  { id: 'routing', label: '路由', icon: Network },
  { id: 'settings', label: '设置', icon: Settings2 },
] as const;

function currentPage(): Page {
  const hash = location.hash.slice(1);
  if (hash.startsWith('chat/')) return 'chat';
  return navigation.some((item) => item.id === hash) ? (hash as Page) : 'chat';
}

// Task-end notification tap target (3.0.4): the Android host opens
// the workbench at #chat/<conversationId>; select that conversation
// once it is present in the workspace, then the normal page-hash
// sync rewrites the hash back to plain #chat.
function hashConversationId(): string | null {
  const hash = location.hash.slice(1);
  if (!hash.startsWith('chat/')) return null;
  const id = decodeURIComponent(hash.slice('chat/'.length)).trim();
  return id || null;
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

type MenuTarget =
  | { kind: 'project'; project: Project }
  | { kind: 'conversation'; project: Project; conversation: Conversation };

function ItemMenu({
  label,
  pinned,
  pinDisabled,
  renameDisabled,
  deleteDisabled,
  disabledTitle,
  onPin,
  onRename,
  onBranch,
  onDelete,
}: {
  label: string;
  pinned: boolean;
  pinDisabled?: boolean;
  renameDisabled?: boolean;
  deleteDisabled?: boolean;
  disabledTitle?: string;
  onPin: () => void;
  onRename: () => void;
  onBranch: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<'down' | 'up'>('down');
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({});
  const buttonRef = useRef<HTMLButtonElement>(null);
  const toggle = () => {
    if (!open && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      // Reserve room for the floating bottom nav; flip up when the menu
      // would not fit below the button.
      const menuHeight = 176;
      const bottomReserve = 96;
      const flipUp = window.innerHeight - rect.bottom - bottomReserve < menuHeight;
      setPlacement(flipUp ? 'up' : 'down');
      setMenuStyle({
        right: Math.max(8, window.innerWidth - rect.right),
        ...(flipUp ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }),
      });
    }
    setOpen((value) => !value);
  };
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [open]);
  const run = (action: () => void) => () => {
    setOpen(false);
    action();
  };
  return (
    <span className="item-menu-wrap">
      <button
        type="button"
        ref={buttonRef}
        className="item-menu-button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggle}
      >
        <MoreHorizontal size={18} />
      </button>
      {open && (
        <>
          <button
            type="button"
            className="item-menu-scrim"
            aria-label="关闭菜单"
            onClick={() => setOpen(false)}
          />
          <span
            className={`item-menu item-menu-${placement}`}
            data-placement={placement}
            style={menuStyle}
            role="menu"
            aria-label={label}
          >
            <button
              type="button"
              role="menuitem"
              disabled={pinDisabled}
              title={pinDisabled ? disabledTitle : undefined}
              onClick={run(onPin)}
            >
              <Pin size={13} /> {pinned ? '取消置顶' : '置顶'}
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={renameDisabled}
              title={renameDisabled ? disabledTitle : undefined}
              onClick={run(onRename)}
            >
              <Pencil size={13} /> 重命名
            </button>
            <button type="button" role="menuitem" onClick={run(onBranch)}>
              <GitBranch size={13} /> 分支
            </button>
            <button
              type="button"
              role="menuitem"
              className="item-menu-danger"
              disabled={deleteDisabled}
              title={deleteDisabled ? disabledTitle : undefined}
              onClick={run(onDelete)}
            >
              <Trash2 size={13} /> 删除
            </button>
          </span>
        </>
      )}
    </span>
  );
}

export function App() {
  const { state, update, storageError, legacyArchive, saveLegacyArchive, legacyError } =
    useWorkspace();
  const [page, setPage] = useState<Page>(currentPage);
  const [pendingConversationId, setPendingConversationId] = useState<string | null>(
    hashConversationId,
  );
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerExpanded, setPickerExpanded] = useState<Set<string>>(new Set());
  const [statusTab, setStatusTab] = useState<StatusTab>('status');
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [serverVersion, setServerVersion] = useState('');
  const [projectAttempt, setProjectAttempt] = useState<ProjectAttempt | null>(pendingProject);
  const [projectName, setProjectName] = useState(() => pendingProject()?.name ?? '');
  const [projectError, setProjectError] = useState('');
  const [projectBusy, setProjectBusy] = useState(false);
  const projectLock = useRef(false);
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(
    () => new Set([state.activeProjectId]),
  );
  const [renameTarget, setRenameTarget] = useState<MenuTarget | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<MenuTarget | null>(null);
  const [menuBusy, setMenuBusy] = useState(false);
  const [menuError, setMenuError] = useState('');
  // Conversation search (drawer top): keyword over titles + bodies,
  // optionally filtered to one project. Clicking a result jumps to
  // that conversation and highlights the matched message.
  const [searchQuery, setSearchQuery] = useState('');
  const [searchProjectId, setSearchProjectId] = useState('');
  const [searchResults, setSearchResults] = useState<ConversationSearchResult[] | null>(null);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [searchFocus, setSearchFocus] = useState<{
    conversationId: string;
    messageId: string;
    nonce: number;
  } | null>(null);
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
  const activeProject = state.projects.find((project) => project.id === state.activeProjectId)!;
  const activeConversation = activeProject.conversations.find(
    (conversation) => conversation.id === state.activeConversationId,
  )!;
  const pageLabel = navigation.find((item) => item.id === page)!.label;
  // Active conversation is a subagent child (二级会话）: topbar
  // shows 一级名 / 二级名 and clicking returns to the parent;
  // its workflow stays visible even under 完全权限 (2.9.7).
  const activeSubagentLink = chats.subagentLinks.find(
    (link) => link.conversationId === activeConversation.id,
  );
  const parentConversation = activeSubagentLink
    ? activeProject.conversations.find(
        (conversation) => conversation.id === activeSubagentLink.parentConversationId,
      )
    : undefined;
  // Live AI activity for the chat secondary bar, from real stream
  // state of the active conversation (approvals / tool steps /
  // reasoning / text), plus how long this turn has been running.
  // Only an in-flight send counts as working. A failed/待核对 outbox
  // entry stays for 核对并重试; counting it kept 正在思考 + the pause
  // button up forever, and pause could not stop a run that had
  // already settled (暂停停不下).
  const chatSending =
    chats.outbox.some(
      (message) => message.conversationId === activeConversation.id && message.status === 'sending',
    ) ||
    chats.regenerating.has(activeConversation.id) ||
    // Browser handover wake turn running server-side (2.7.19).
    chats.wakeActive.has(activeConversation.id);
  // Permission tier of the active conversation, reported up by the
  // chat page. No
  // turn timer any more (2.9.5) — the right end of the bar is the
  // subagent monitor ring.
  const [chatPermissionMode, setChatPermissionMode] = useState<PermissionMode | null>(null);
  const [subbarExpanded, setSubbarExpanded] = useState(false);
  const aiStatus = deriveAiStatus(
    chatSending,
    chats.streaming[activeConversation.id],
    chatPermissionMode,
  );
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
    let active = true;
    const checkVersion = () => {
      fetch('/api/health', { cache: 'no-store' })
        .then((response) => (response.ok ? response.json() : null))
        .then((health) => {
          if (active && health?.version) setServerVersion(String(health.version));
        })
        .catch(() => {});
    };
    checkVersion();
    const timer = window.setInterval(checkVersion, 60_000);
    document.addEventListener('visibilitychange', checkVersion);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', checkVersion);
    };
  }, []);
  useEffect(() => {
    // Bottom-nav pages are peers, not a stack: replace the current
    // history entry instead of pushing one per switch, so the system
    // back key at a root page leaves the WebView for the host app
    // instead of walking back through every tab visited. Preserve
    // history.state so an open overlay's marker survives.
    try {
      window.history.replaceState(window.history.state, '', `#${page}`);
    } catch {
      // History unavailable (rare embedded webviews): page state
      // still drives the UI, the hash just won't reflect it.
    }
    document.title = `M·Aigent · ${page === 'chat' ? activeProject.name : pageLabel}`;
  }, [page, activeProject.name, pageLabel]);
  useEffect(() => {
    const onHash = () => {
      setPage(currentPage());
      const id = hashConversationId();
      if (id) setPendingConversationId(id);
    };
    const onKey = (event: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"]') && (event.ctrlKey || event.metaKey)) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSidebarOpen(true);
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
    document.documentElement.dataset.uiScale = state.settings.uiScale ?? 'small';
  }, [state.settings.uiScale]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(''), 4300);
    return () => clearTimeout(timer);
  }, [toast]);

  function navigate(next: Page) {
    setPage(next);
    setSidebarOpen(false);
  }
  useEffect(() => {
    const query = searchQuery.trim();
    if (!query) {
      setSearchResults(null);
      setSearchError('');
      setSearchBusy(false);
      return;
    }
    let alive = true;
    setSearchBusy(true);
    const timer = setTimeout(() => {
      searchConversations(query, searchProjectId)
        .then((result) => {
          if (!alive) return;
          setSearchResults(result.results);
          setSearchError('');
        })
        .catch((error: Error) => {
          if (!alive) return;
          setSearchResults([]);
          setSearchError(error.message);
        })
        .finally(() => {
          if (alive) setSearchBusy(false);
        });
    }, 300);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [searchQuery, searchProjectId]);
  function openSearchResult(result: ConversationSearchResult) {
    const project = state.projects.find((item) => item.id === result.projectId);
    if (!project) {
      setToast('该会话所属项目不在当前工作区，无法打开。');
      return;
    }
    if (result.messageId)
      setSearchFocus({
        conversationId: result.conversationId,
        messageId: result.messageId,
        nonce: Date.now(),
      });
    selectProject(project, result.conversationId);
  }
  function selectProject(project: Project, conversationId?: string) {
    // Default landing is a 一级会话， never a subagent child (2.9.7).
    const isChild = (id: string) => subagentByConversation.has(id);
    const id =
      conversationId ??
      project.conversations.find(
        (chat) => chat.id === project.lastConversationId && !isChild(chat.id),
      )?.id ??
      project.conversations.find((chat) => !isChild(chat.id))?.id ??
      project.conversations[0]?.id ??
      state.activeConversationId;
    setExpandedProjects((current) => new Set(current).add(project.id));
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
  useEffect(() => {
    if (!pendingConversationId) return;
    const project = state.projects.find((item) =>
      item.conversations.some((chat) => chat.id === pendingConversationId),
    );
    if (project) {
      setPendingConversationId(null);
      selectProject(project, pendingConversationId);
    } else if (runtime && !runtimeLoading) {
      // Workspace loaded and the conversation is not in it (deleted
      // since the notification): stay where we are, drop the target.
      setPendingConversationId(null);
    }
    // selectProject is stable enough for this one-shot jump.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingConversationId, state.projects, runtime, runtimeLoading]);
  function newConversation() {
    if (activeProject.kind === 'project' || activeProject.kind === 'root') {
      void chats.createInProject(activeProject.id);
      navigate('chat');
    } else {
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
    setExpandedProjects((current) => new Set(current).add(record.id));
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
  function toggleExpanded(projectId: string) {
    setExpandedProjects((current) => {
      const next = new Set(current);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  }
  async function runMenuAction(action: () => Promise<void>) {
    if (menuBusy) return;
    setMenuBusy(true);
    setMenuError('');
    try {
      await action();
    } catch (error) {
      setToast(`操作失败：${(error as Error).message}`);
      setMenuError((error as Error).message);
    } finally {
      setMenuBusy(false);
    }
  }
  function isNotFound(error: unknown) {
    return (
      error instanceof ApiError &&
      (error.status === 404 ||
        error.code === 'PROJECT_NOT_FOUND' ||
        error.code === 'CONVERSATION_NOT_FOUND')
    );
  }
  const projectHint = (project: Project) => ({
    name: project.name,
    directory: project.directory,
  });
  const isServerBacked = (project: Project) =>
    project.kind === 'project' ||
    (project.kind !== 'root' &&
      (project.directory.startsWith('/') || /^[A-Za-z]:[\\/]/.test(project.directory)));
  function sortConversations(project: Project) {
    return [...project.conversations].sort(
      (a, b) =>
        Number(b.pinned ?? false) - Number(a.pinned ?? false) ||
        (b.createdAt ?? '').localeCompare(a.createdAt ?? ''),
    );
  }
  // Subagent child conversations wrap into their parent (2.9.7):
  // listed indented under the 一级会话 in sidebar + picker, never
  // as siblings. A child whose parent is gone (deleted) falls
  // back to top level so it stays reachable.
  const subagentByConversation = new Map(
    chats.subagentLinks.map((link) => [link.conversationId, link]),
  );
  function nestedConversations(project: Project) {
    const sorted = sortConversations(project);
    const ids = new Set(sorted.map((conversation) => conversation.id));
    const children = new Map<string, Conversation[]>();
    const roots: Conversation[] = [];
    for (const conversation of sorted) {
      const link = subagentByConversation.get(conversation.id);
      if (link && ids.has(link.parentConversationId)) {
        const list = children.get(link.parentConversationId) ?? [];
        list.push(conversation);
        children.set(link.parentConversationId, list);
      } else roots.push(conversation);
    }
    return roots.flatMap((conversation) => [
      { conversation, link: undefined as (typeof chats.subagentLinks)[number] | undefined },
      ...(children.get(conversation.id) ?? []).map((child) => ({
        conversation: child,
        link: subagentByConversation.get(child.id),
      })),
    ]);
  }
  const childDisplayTitle = (conversation: Conversation) =>
    conversation.title.replace(/^子(代理|会话)：/, '');
  function pinProject(project: Project) {
    void runMenuAction(async () => {
      const pinned = !project.pinned;
      if (isServerBacked(project)) {
        try {
          const record = await pinDirectoryProject(project.id, pinned, projectHint(project));
          setRuntime((snapshot) =>
            snapshot
              ? {
                  ...snapshot,
                  projects: snapshot.projects.map((item) =>
                    item.id === record.id ? record : item,
                  ),
                }
              : snapshot,
          );
        } catch (error) {
          if (!isNotFound(error)) throw error;
          // Ghost project: fall through to the local update below.
        }
      }
      update((current) => ({
        ...current,
        projects: current.projects.map((item) =>
          item.id === project.id ? { ...item, pinned } : item,
        ),
      }));
      setToast(pinned ? `已置顶项目「${project.name}」。` : `已取消置顶「${project.name}」。`);
    });
  }
  function branchProject(project: Project) {
    void runMenuAction(async () => {
      if (project.kind === 'root' || isServerBacked(project)) {
        let result;
        try {
          result = await branchDirectoryProject(project.id, projectHint(project));
        } catch (error) {
          if (!isNotFound(error) || project.kind === 'root') throw error;
          result = null;
        }
        if (result) {
          setRuntime((snapshot) =>
            snapshot
              ? {
                  ...snapshot,
                  projects: [
                    ...snapshot.projects.filter((item) => item.id !== result.project.id),
                    result.project,
                  ],
                }
              : snapshot,
          );
          update((current) =>
            mergeWorkspace(current, {
              rootDirectory: runtime?.rootDirectory ?? rootDirectory,
              projects: [
                ...(runtime?.projects.filter((item) => item.id !== result.project.id) ?? []),
                result.project,
              ],
            }),
          );
          chats.applyServerConversations(result.conversations);
          const first = result.conversations[0];
          update((current) => ({
            ...current,
            activeProjectId: result.project.id,
            activeConversationId: first?.id ?? current.activeConversationId,
          }));
          setExpandedProjects((current) => new Set(current).add(result.project.id));
          navigate('chat');
          setToast(`已分支为新项目「${result.project.name}」，会话已复制。`);
          return;
        }
      }
      const copy: Project = {
        ...project,
        kind: undefined,
        directoryStatus: 'unavailable',
        id: uid('project-local'),
        name: `${project.name} 分支`,
        pinned: false,
        conversations: project.conversations.map((chat) => ({
          ...chat,
          id: uid('conversation'),
          messages: chat.messages.map((message) => ({ ...message, id: uid('message') })),
        })),
      };
      copy.lastConversationId = copy.conversations[0].id;
      update((current) => ({
        ...current,
        projects: [...current.projects, copy],
        activeProjectId: copy.id,
        activeConversationId: copy.conversations[0].id,
      }));
      setExpandedProjects((current) => new Set(current).add(copy.id));
      navigate('chat');
      setToast(`已分支为新项目「${copy.name}」。`);
    });
  }
  function pinConversation(project: Project, conversation: Conversation) {
    void runMenuAction(async () => {
      const pinned = !conversation.pinned;
      let serverPinned = false;
      if (conversation.storage === 'server') {
        try {
          await chats.pinChat(conversation.id, pinned);
          serverPinned = true;
        } catch (error) {
          if (!isNotFound(error)) throw error;
        }
      }
      if (!serverPinned)
        update((current) => ({
          ...current,
          projects: current.projects.map((item) =>
            item.id === project.id
              ? {
                  ...item,
                  conversations: item.conversations.map((chat) =>
                    chat.id === conversation.id ? { ...chat, pinned } : chat,
                  ),
                }
              : item,
          ),
        }));
      setToast(pinned ? '已置顶会话。' : '已取消置顶会话。');
    });
  }
  function branchConversation(project: Project, conversation: Conversation) {
    void runMenuAction(async () => {
      if (conversation.storage === 'server') {
        try {
          const copy = await chats.branchChat(conversation.id);
          setExpandedProjects((current) => new Set(current).add(project.id));
          navigate('chat');
          setToast(`已分支为新会话「${copy.title}」。`);
          return;
        } catch (error) {
          if (!isNotFound(error)) throw error;
          // Ghost conversation: fall through to local branch below.
        }
      }
      const copy: Conversation = {
        ...conversation,
        id: uid('conversation'),
        title: `${conversation.title} 分支`,
        pinned: false,
        messages: conversation.messages.map((message) => ({ ...message, id: uid('message') })),
      };
      update((current) => ({
        ...current,
        projects: current.projects.map((item) =>
          item.id === project.id
            ? { ...item, conversations: [copy, ...item.conversations], lastConversationId: copy.id }
            : item,
        ),
        activeProjectId: project.id,
        activeConversationId: copy.id,
      }));
      navigate('chat');
      setToast(`已分支为新会话「${copy.title}」。`);
    });
  }
  function openRename(target: MenuTarget) {
    setMenuError('');
    setRenameTarget(target);
    setRenameValue(target.kind === 'project' ? target.project.name : target.conversation.title);
  }
  async function submitRename(event: FormEvent) {
    event.preventDefault();
    if (!renameTarget || menuBusy) return;
    const value = renameValue.trim();
    if (!value) {
      setMenuError('名称不能为空。');
      return;
    }
    await runMenuAction(async () => {
      if (renameTarget.kind === 'project') {
        const project = renameTarget.project;
        let renamedOnServer = false;
        if (isServerBacked(project)) {
          try {
            const record = await renameDirectoryProject(project.id, value, projectHint(project));
            renamedOnServer = true;
            setRuntime((snapshot) =>
              snapshot
                ? {
                    ...snapshot,
                    projects: snapshot.projects.map((item) =>
                      item.id === record.id ? record : item,
                    ),
                  }
                : snapshot,
            );
            update((current) => ({
              ...current,
              projects: current.projects.map((item) =>
                item.id === project.id
                  ? { ...item, name: record.name, directory: record.directory }
                  : item,
              ),
            }));
          } catch (error) {
            if (!isNotFound(error)) throw error;
          }
        }
        if (!renamedOnServer)
          update((current) => ({
            ...current,
            projects: current.projects.map((item) =>
              item.id === project.id ? { ...item, name: value } : item,
            ),
          }));
        setToast(`项目已改名为「${value}」。`);
      } else {
        const { project, conversation } = renameTarget;
        let renamedOnServer = false;
        if (conversation.storage === 'server') {
          try {
            await chats.renameChat(conversation.id, value);
            renamedOnServer = true;
          } catch (error) {
            if (!isNotFound(error)) throw error;
          }
        }
        if (!renamedOnServer)
          update((current) => ({
            ...current,
            projects: current.projects.map((item) =>
              item.id === project.id
                ? {
                    ...item,
                    conversations: item.conversations.map((chat) =>
                      chat.id === conversation.id ? { ...chat, title: value } : chat,
                    ),
                  }
                : item,
            ),
          }));
        setToast(`会话已改名为「${value}」。`);
      }
      setRenameTarget(null);
    });
  }
  async function confirmDelete() {
    if (!deleteTarget || menuBusy) return;
    await runMenuAction(async () => {
      if (deleteTarget.kind === 'project') {
        const project = deleteTarget.project;
        if (isServerBacked(project)) {
          try {
            await deleteDirectoryProject(project.id, projectHint(project));
          } catch (error) {
            if (!isNotFound(error)) throw error;
            // Ghost project already gone on the server: local removal below
            // is the success path, not an error for the user.
          }
          chats.forgetProject(project.id);
          setRuntime((snapshot) =>
            snapshot
              ? {
                  ...snapshot,
                  projects: snapshot.projects.filter((item) => item.id !== project.id),
                }
              : snapshot,
          );
        }
        update((current) => {
          const projects = current.projects.filter((item) => item.id !== project.id);
          if (current.activeProjectId !== project.id) return { ...current, projects };
          const root = projects.find((item) => item.id === ROOT_PROJECT_ID) ?? projects[0];
          return {
            ...current,
            projects,
            activeProjectId: root.id,
            activeConversationId:
              root.conversations.find((chat) => chat.id === root.lastConversationId)?.id ??
              root.conversations[0].id,
          };
        });
        setToast(`已删除项目「${project.name}」及其会话和项目目录。`);
      } else {
        const { project, conversation } = deleteTarget;
        let deletedOnServer = false;
        if (conversation.storage === 'server') {
          try {
            await chats.deleteChat(conversation.id);
            deletedOnServer = true;
          } catch (error) {
            if (!isNotFound(error)) throw error;
          }
        }
        if (!deletedOnServer)
          update((current) => {
            const projects = current.projects.map((item) => {
              if (item.id !== project.id) return item;
              const conversations = item.conversations.filter(
                (chat) => chat.id !== conversation.id,
              );
              return {
                ...item,
                conversations: conversations.length
                  ? conversations
                  : [{ id: uid('conversation'), title: '新的对话', messages: [] }],
              };
            });
            if (current.activeConversationId !== conversation.id) return { ...current, projects };
            const owner = projects.find((item) => item.id === project.id)!;
            return {
              ...current,
              projects,
              activeProjectId: owner.id,
              activeConversationId: owner.conversations[0].id,
            };
          });
        setToast(`已删除会话「${conversation.title}」。`);
      }
      setDeleteTarget(null);
      // Deleting from the drawer keeps the drawer open so the user can
      // keep managing projects; active project already fell back above.
    });
  }

  const sidebarProjects = [...state.projects].sort(
    (a, b) =>
      Number(b.pinned ?? false) - Number(a.pinned ?? false) ||
      Number(b.kind === 'root') - Number(a.kind === 'root'),
  );
  return (
    <div
      className={`app-shell ${state.settings.compact ? 'is-compact' : ''} ui-scale-${state.settings.uiScale ?? 'small'}`}
    >
      <LinkOpenDialog />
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
        <div className="sidebar-search">
          <label className="project-search">
            <Search size={14} aria-hidden="true" />
            <input
              aria-label="搜索对话"
              placeholder="搜索对话标题或内容…"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="search-clear"
                aria-label="清空搜索"
                onClick={() => setSearchQuery('')}
              >
                <X size={13} />
              </button>
            )}
          </label>
          {searchQuery.trim() && (
            <>
              <select
                className="search-project-filter"
                aria-label="按项目过滤搜索"
                value={searchProjectId}
                onChange={(event) => setSearchProjectId(event.target.value)}
              >
                <option value="">全部项目</option>
                {state.projects
                  .filter((project) => project.kind === 'root' || project.kind === 'project')
                  .map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
              </select>
              <div className="search-results" role="listbox" aria-label="搜索结果">
                {searchBusy && <p className="search-note">正在搜索…</p>}
                {!searchBusy && searchError && <p className="search-note">{searchError}</p>}
                {!searchBusy && !searchError && searchResults?.length === 0 && (
                  <p className="search-note">没有找到包含「{searchQuery.trim()}」的对话。</p>
                )}
                {searchResults?.map((result) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={false}
                    className="search-result"
                    key={`${result.conversationId}-${result.messageId ?? 'title'}`}
                    onClick={() => openSearchResult(result)}
                  >
                    <span className="search-result-title">{result.title}</span>
                    <span className="search-result-meta">
                      {state.projects.find((project) => project.id === result.projectId)?.name ??
                        result.projectId}
                      {' · '}
                      {new Date(result.createdAt).toLocaleString('zh-CN', {
                        month: 'numeric',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                      {result.matchedIn === 'title' ? ' · 标题命中' : ''}
                    </span>
                    <span className="search-result-snippet">{result.snippet}</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
        <div className="sidebar-projects">
          <div className="section-label">
            <span>项目</span>
            <button
              type="button"
              className="new-project-button"
              aria-label="新建项目"
              onClick={openNewProject}
            >
              <FolderPlus size={14} />
              创建新项目
            </button>
          </div>
          <div className="project-list">
            {sidebarProjects.map((project) => {
              const expanded = expandedProjects.has(project.id);
              const isRoot = project.kind === 'root';
              return (
                <div className="project-group" key={project.id}>
                  <div
                    className={`project-row ${activeProject.id === project.id ? 'selected' : ''}`}
                  >
                    <button
                      type="button"
                      className="project-expand"
                      aria-label={`${expanded ? '收起' : '展开'}项目「${project.name}」的会话`}
                      aria-expanded={expanded}
                      onClick={() => toggleExpanded(project.id)}
                    >
                      <ChevronRight size={16} className={expanded ? 'expanded' : ''} />
                    </button>
                    <button
                      type="button"
                      className={`project-item ${activeProject.id === project.id ? 'selected' : ''}`}
                      aria-current={activeProject.id === project.id ? 'true' : undefined}
                      onClick={() => selectProject(project)}
                    >
                      <Folder size={16} className={`folder-${project.color}`} />
                      <span>{project.name}</span>
                      {project.pinned && <Pin size={11} aria-label="已置顶" />}
                    </button>
                    <ItemMenu
                      label={`项目菜单：${project.name}`}
                      pinned={!!project.pinned}
                      pinDisabled={isRoot}
                      renameDisabled={isRoot}
                      deleteDisabled={isRoot}
                      disabledTitle="默认项目不能置顶、改名或删除"
                      onPin={() => pinProject(project)}
                      onRename={() => openRename({ kind: 'project', project })}
                      onBranch={() => branchProject(project)}
                      onDelete={() => {
                        setMenuError('');
                        setDeleteTarget({ kind: 'project', project });
                      }}
                    />
                  </div>
                  {expanded && (
                    <div className="conversation-list" aria-label={`「${project.name}」的会话`}>
                      {nestedConversations(project).map(({ conversation, link }) => (
                        <div
                          className={`conversation-row ${link ? 'subagent-child' : ''} ${
                            activeProject.id === project.id &&
                            activeConversation.id === conversation.id
                              ? 'selected'
                              : ''
                          }`}
                          key={conversation.id}
                        >
                          <button
                            type="button"
                            className="conversation-item"
                            aria-current={
                              activeProject.id === project.id &&
                              activeConversation.id === conversation.id
                                ? 'true'
                                : undefined
                            }
                            onClick={() => selectProject(project, conversation.id)}
                          >
                            <span>
                              {link
                                ? `${link.kind === 'session' ? '子会话' : '子代理'} · ${childDisplayTitle(conversation)}${link.status === 'running' ? '（运行中）' : ''}`
                                : conversation.title}
                            </span>
                            {conversation.pinned && <Pin size={10} aria-label="已置顶" />}
                          </button>
                          <ItemMenu
                            label={`会话菜单：${conversation.title}`}
                            pinned={!!conversation.pinned}
                            onPin={() => pinConversation(project, conversation)}
                            onRename={() =>
                              openRename({ kind: 'conversation', project, conversation })
                            }
                            onBranch={() => branchConversation(project, conversation)}
                            onDelete={() => {
                              setMenuError('');
                              setDeleteTarget({ kind: 'conversation', project, conversation });
                            }}
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </aside>
      <div className="workspace">
        {/* Topbar belongs to the chat page only: the other pages open
            with their own tab toolbar / sections, and a shared bar
            (breadcrumb + new chat + theme) was dead weight there. */}
        {page === 'chat' && (
          <>
            <header className="topbar chat-topbar">
              <div className="topbar-left">
                <IconButton
                  icon={Menu}
                  label="展开导航"
                  className="mobile-menu"
                  onClick={() => setSidebarOpen(true)}
                />
                {activeSubagentLink && parentConversation ? (
                  <button
                    type="button"
                    className="chat-topbar-picker"
                    aria-label="返回一级会话"
                    onClick={() => selectProject(activeProject, parentConversation.id)}
                  >
                    <span className="chat-topbar-folder" aria-hidden="true">
                      <Folder size={17} className={`folder-${activeProject.color}`} />
                    </span>
                    <span className="chat-topbar-project">{parentConversation.title}</span>
                    <span className="chat-topbar-conversation">
                      / {activeSubagentLink.kind === 'session' ? '子会话' : '子代理'} · {childDisplayTitle(activeConversation)}
                      {activeSubagentLink.status === 'running' ? '（运行中）' : ''}
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="chat-topbar-picker"
                    aria-label="选择项目会话"
                    aria-haspopup="dialog"
                    onClick={() => {
                      setPickerExpanded(new Set([activeProject.id]));
                      setPickerOpen(true);
                    }}
                  >
                    <span className="chat-topbar-folder" aria-hidden="true">
                      <Folder size={17} className={`folder-${activeProject.color}`} />
                    </span>
                    <span className="chat-topbar-project">{activeProject.name}</span>
                    <span className="chat-topbar-conversation">{activeConversation.title}</span>
                  </button>
                )}
              </div>
              <div className="topbar-right">
                <IconButton
                  icon={MessageCirclePlus}
                  label="新建会话"
                  onClick={() => newConversation()}
                />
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
              </div>
            </header>
            {/* Secondary chat bar: ONLY what the AI is doing right now
                (thinking / asking permission / tool call / replying /
                idle). The label is the current pipeline stage with
                its target （正在思考/测试 xx 功能/修复 xx/正在回复）,
                the detail the recent stage trail — never a bare
                tool name stuck on screen. The
                right end is the subagent monitor ring — spinning
                while a subagent works, plain ring when none, click
                for the subagent conversation items. No timer. */}
            {/* No expand/collapse button: tapping the bar itself
                toggles the tool-activity panel below it. */}
            <div
              className="chat-subbar"
              aria-label="AI 当前状态，点击展开或收起活动详情"
              aria-expanded={subbarExpanded}
              data-ai-status={aiStatus.kind}
              role="button"
              tabIndex={0}
              onClick={() => setSubbarExpanded((value) => !value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  setSubbarExpanded((value) => !value);
                }
              }}
            >
              <span
                className={`chat-subbar-status-dot chat-subbar-status-${aiStatus.kind}`}
                aria-hidden="true"
              />
              <span className="chat-subbar-status-label">{aiStatus.label}</span>
              {aiStatus.detail && (
                <span className="chat-subbar-status-detail" title={aiStatus.detail}>
                  {aiStatus.detail}
                </span>
              )}
              <span
                className="chat-subbar-monitor"
                onClick={(event) => event.stopPropagation()}
              >
                <SubagentMonitor
                  onOpenConversation={(projectId, conversationId) => {
                    void chats.refresh().then(() => {
                      update((current) => ({
                        ...current,
                        activeProjectId: projectId,
                        activeConversationId: conversationId,
                      }));
                      navigate('chat');
                    });
                  }}
                />
              </span>
            </div>
            {subbarExpanded && (
              <div className="chat-subbar-panel" aria-label="AI 活动详情">
                {(() => {
                  const live = chats.streaming[activeConversation.id];
                  const steps = [...(live?.toolSteps ?? [])].reverse().slice(0, 12);
                  const statusText: Record<string, string> = {
                    running: '运行中',
                    awaiting_approval: '等待授权',
                    succeeded: '已完成',
                    failed: '失败',
                    denied: '已拒绝',
                    timeout: '超时',
                  };
                  return (
                    <>
                      {steps.length === 0 && (
                        <div className="chat-subbar-panel-empty">
                          {chatSending
                            ? '暂无工具调用，正在思考或回复。'
                            : '当前空闲，没有正在跑的活动。'}
                        </div>
                      )}
                      {steps.map((step) => (
                        <div key={step.callId} className="chat-subbar-step">
                          <div className="chat-subbar-step-head">
                            <span>{pipelineStage(step)}</span>
                            <span className="chat-subbar-step-meta">
                              {toolDisplayName(step.name)} ·{' '}
                              {statusText[step.status] ?? step.status}
                              {step.durationMs != null
                                ? ` · ${(step.durationMs / 1000).toFixed(1)}s`
                                : ''}
                            </span>
                          </div>
                          {step.argumentsSummary && (
                            <div className="chat-subbar-step-body">{step.argumentsSummary}</div>
                          )}
                          {step.summary && (
                            <div className="chat-subbar-step-body chat-subbar-step-result">
                              {step.summary}
                            </div>
                          )}
                        </div>
                      ))}
                      {live?.reasoning && (
                        <div className="chat-subbar-step">
                          <div className="chat-subbar-step-head">
                            <span>思考摘录</span>
                          </div>
                          <div className="chat-subbar-step-body">{live.reasoning.slice(-600)}</div>
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
            )}
          </>
        )}
        {serverVersion && isNewerVersion(serverVersion, BUNDLED_VERSION) && (() => {
          // Refresh must cache-bust (3.5.4): plain location.reload()
          // in the host WebView can serve the cached index, and a
          // stale dist (version bumped, UI not rebuilt) reloads the
          // same old bundle forever. Remember the attempt; if the
          // banner survives a cache-busted reload, say so instead
          // of looping "刷新即可".
          const tried = (() => {
            try {
              return sessionStorage.getItem('m-aigent.reload-for-version') === serverVersion;
            } catch {
              return false;
            }
          })();
          const reload = () => {
            try {
              sessionStorage.setItem('m-aigent.reload-for-version', serverVersion);
            } catch { /* ignore */ }
            const url = new URL(location.href);
            url.searchParams.set('_v', serverVersion);
            url.searchParams.set('_t', String(Date.now()));
            location.assign(url.toString());
          };
          return (
            <div className="runtime-warning" role="alert">
              <span>
                {tried
                  ? `已刷新仍是旧界面（服务 ${serverVersion}，页面 ${BUNDLED_VERSION}）：更新包的 dist 未随版本重建，请拉取构建或重打含新 dist 的包。`
                  : `有新版本 ${serverVersion}（当前页面 ${BUNDLED_VERSION}），刷新即可使用新界面。`}
              </span>
              <button type="button" onClick={reload}>
                立即刷新
              </button>
            </div>
          );
        })()}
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
              conversation={activeConversation}
              subagentView={Boolean(activeSubagentLink)}
              searchFocus={searchFocus}
              notify={setToast}
              hints={state.settings.hints}
              enterBehavior={state.settings.enterBehavior ?? 'auto'}
              connected={!!runtime}
              chatReady={chats.ready}
              sending={chatSending}
              sendMessage={chats.send}
              appendMessage={chats.appendDuring}
              streaming={chats.streaming[activeConversation.id]}
              usageStats={chats.usageStats[activeConversation.id]}
              stopStreaming={() => chats.stopStreaming(activeConversation.id)}
              decideApproval={(approvalId, decision) =>
                void chats.decideApproval(activeConversation.id, approvalId, decision)
              }
              retryMessage={chats.retry}
              regenerateMessage={(messageId, model, permissionMode, reasoningEffort, fastMode) =>
                void chats.regenerate(
                  activeConversation.id,
                  messageId,
                  model,
                  permissionMode,
                  reasoningEffort,
                  fastMode,
                )
              }
              selectMessageVersion={(messageId, index) =>
                void chats.selectVersion(activeConversation.id, messageId, index)
              }
              branchMessage={(messageId) => chats.branchAtMessage(activeConversation.id, messageId)}
              rollbackMessage={(messageId) =>
                chats.rollbackMessage(activeConversation.id, messageId)
              }
              editMessage={(
                messageId,
                text,
                attachments,
                model,
                permissionMode,
                reasoningEffort,
                fastMode,
              ) =>
                chats.editMessage(
                  activeConversation.id,
                  messageId,
                  text,
                  attachments,
                  model,
                  permissionMode,
                  reasoningEffort,
                  fastMode,
                )
              }
              onPermissionModeChange={setChatPermissionMode}
              openMigration={() => navigate('settings')}
              openStatus={() => {
                setStatusTab('devices');
                navigate('status');
              }}
            />
          )}
          {page === 'status' && (
            <StatusPage
              notify={setToast}
              activeTab={statusTab}
              onTabChange={setStatusTab}
              projectId={activeProject.id}
              conversationId={activeConversation.id}
              conversationTitle={activeConversation.title}
              projects={state.projects
                .filter((project) => project.kind === 'project' || project.kind === 'root')
                .map((project) => ({ id: project.id, name: project.name }))}
              onOpenSettings={() => navigate('settings')}
              onOpenConversation={(projectId, conversationId) => {
                void chats.refresh().then(() => {
                  update((current) => ({
                    ...current,
                    activeProjectId: projectId,
                    activeConversationId: conversationId,
                  }));
                  navigate('chat');
                });
              }}
            />
          )}
          {page === 'tools' && <ToolsPage hints={state.settings.hints} notify={setToast} />}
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
        <nav className="floating-nav" aria-label="主导航">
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
      {pickerOpen && (
        <Modal
          title="选择项目会话"
          subtitle="展开项目，点会话切换。"
          onClose={() => setPickerOpen(false)}
        >
          <div className="picker-list" role="listbox" aria-label="项目会话列表">
            {sidebarProjects.map((project) => {
              const expanded = pickerExpanded.has(project.id);
              return (
                <div className="picker-group" key={project.id}>
                  <div
                    className={`picker-project-row ${activeProject.id === project.id ? 'selected' : ''}`}
                  >
                    <button
                      type="button"
                      className="project-expand"
                      aria-label={`${expanded ? '收起' : '展开'}项目「${project.name}」的会话`}
                      aria-expanded={expanded}
                      onClick={() =>
                        setPickerExpanded((current) => {
                          const next = new Set(current);
                          if (next.has(project.id)) next.delete(project.id);
                          else next.add(project.id);
                          return next;
                        })
                      }
                    >
                      <ChevronRight size={16} className={expanded ? 'expanded' : ''} />
                    </button>
                    <button
                      type="button"
                      className="picker-project"
                      aria-current={activeProject.id === project.id ? 'true' : undefined}
                      onClick={() => {
                        selectProject(project);
                        setPickerOpen(false);
                      }}
                    >
                      <Folder size={16} className={`folder-${project.color}`} />
                      <span>{project.name}</span>
                      {project.pinned && <Pin size={11} aria-label="已置顶" />}
                    </button>
                  </div>
                  {expanded && (
                    <div className="picker-conversations">
                      {nestedConversations(project).map(({ conversation, link }) => {
                        const selected =
                          activeProject.id === project.id &&
                          activeConversation.id === conversation.id;
                        return (
                          <button
                            type="button"
                            key={conversation.id}
                            className={`picker-conversation ${link ? 'subagent-child' : ''} ${selected ? 'selected' : ''}`}
                            aria-current={selected ? 'true' : undefined}
                            onClick={() => {
                              selectProject(project, conversation.id);
                              setPickerOpen(false);
                            }}
                          >
                            <span>
                              {link
                                ? `${link.kind === 'session' ? '子会话' : '子代理'} · ${childDisplayTitle(conversation)}${link.status === 'running' ? '（运行中）' : ''}`
                                : conversation.title}
                            </span>
                            {conversation.pinned && <Pin size={10} aria-label="已置顶" />}
                            {selected && <Check size={14} aria-label="当前会话" />}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Modal>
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
      {renameTarget && (
        <Modal
          title={renameTarget.kind === 'project' ? '重命名项目' : '重命名会话'}
          subtitle={
            renameTarget.kind === 'project' && renameTarget.project.kind === 'project'
              ? '项目目录会一并改名。'
              : undefined
          }
          onClose={() => {
            if (!menuBusy) setRenameTarget(null);
          }}
        >
          <form onSubmit={submitRename} aria-busy={menuBusy}>
            <label className="field-label" htmlFor="rename-name">
              新名称
            </label>
            <input
              className="text-input"
              id="rename-name"
              data-autofocus
              maxLength={renameTarget.kind === 'project' ? 48 : 120}
              value={renameValue}
              disabled={menuBusy}
              onChange={(event) => {
                setRenameValue(event.target.value);
                setMenuError('');
              }}
              required
            />
            {menuError && (
              <p className="form-error" role="alert">
                {menuError}
              </p>
            )}
            <div className="modal-actions">
              <button
                type="button"
                className="button button-secondary"
                disabled={menuBusy}
                onClick={() => setRenameTarget(null)}
              >
                取消
              </button>
              <button type="submit" className="button button-primary" disabled={menuBusy}>
                {menuBusy ? '保存中…' : '保存'}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {deleteTarget && (
        <Modal
          title={deleteTarget.kind === 'project' ? '删除这个项目？' : '删除这段会话？'}
          subtitle={
            deleteTarget.kind === 'project'
              ? `「${deleteTarget.project.name}」及其全部会话和项目目录将被删除。`
              : `「${deleteTarget.conversation.title}」的消息将被删除，不可恢复。`
          }
          onClose={() => {
            if (!menuBusy) setDeleteTarget(null);
          }}
        >
          {menuError && (
            <p className="form-error" role="alert">
              {menuError}
            </p>
          )}
          <div className="modal-actions">
            <button
              type="button"
              className="button button-secondary"
              disabled={menuBusy}
              onClick={() => setDeleteTarget(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="button button-danger"
              disabled={menuBusy}
              onClick={() => void confirmDelete()}
            >
              {menuBusy ? '删除中…' : '删除'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
