import { JSDOM } from 'jsdom';
import { beforeEach, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost:4173/',
  pretendToBeVisual: true,
});
for (const key of [
  'window',
  'document',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'Node',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'MutationObserver',
  'getComputedStyle',
  'localStorage',
  'sessionStorage',
  'location',
  'File',
  'FileList',
]) {
  Object.defineProperty(globalThis, key, {
    value: (dom.window as any)[key],
    configurable: true,
    writable: true,
  });
}
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
  value: true,
  configurable: true,
  writable: true,
});
let coarsePointerMock = false;
const media = (query: string) => ({
  matches: coarsePointerMock && query.includes('coarse'),
  media: '',
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {
    return true;
  },
});
Object.defineProperty(dom.window, 'matchMedia', { value: media, configurable: true, writable: true });
Object.defineProperty(globalThis, 'matchMedia', { value: media, configurable: true, writable: true });
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const { render, within, cleanup, waitFor, act, fireEvent, getQueriesForElement } =
  await import('@testing-library/react');
const userEvent = (await import('@testing-library/user-event')).default;
// isolation:'none' runs both .tsx suites in one process; the
// library's `screen` binds to the document present at first
// import, so query the current document.body dynamically.
const screen: any = new Proxy(
  {},
  { get: (_target, prop) => (getQueriesForElement(document.body) as any)[prop] },
);
const { App } = await import('../apps/web/src/App');
const { disconnectedGateway } = await import('../apps/web/src/gateway-runtime');
const KEY = 'm-aigent.ui-preview.v1';
const LEGACY_KEY = 'm-aigent.legacy-conversations.v1';
const OUTBOX_KEY = 'm-aigent.message-outbox.v1';
function outbox(): any[] {
  return JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]');
}
function state() {
  return JSON.parse(localStorage.getItem(KEY)!);
}
async function start() {
  const user = userEvent.setup({ document: dom.window.document });
  await act(async () => {
    render(<App />);
  });
  return user;
}
async function navigate(user: ReturnType<typeof userEvent.setup>, name: string | RegExp) {
  await user.click(
    within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name }),
  );
}
function assertSelectedTab(group: string, name: string | RegExp) {
  const list = screen.getByRole('tablist', { name: group, exact: true });
  const selected = within(list).getByRole('tab', { name, selected: true });
  assert.equal(list.querySelectorAll('.tab.active').length, 1);
  assert.equal(list.querySelectorAll('[aria-selected="true"]').length, 1);
  assert.equal(list.querySelector('.tab.active'), selected);
  for (const tab of within(list).getAllByRole('tab')) {
    assert.equal(tab.getAttribute('aria-selected'), tab === selected ? 'true' : 'false');
    assert.equal(tab.classList.contains('active'), tab === selected);
  }
  return selected;
}
const ROOT_PROJECT = 'root-workspace';
const ROOT_CONVERSATION = 'root-first-chat';
interface ServerMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  attachments?: string[];
  toolSteps?: { name: string; status: string; durationMs: number; summary: string }[];
  segments?: any[];
  status: 'completed' | 'failed';
  kind: 'message' | 'receipt' | 'legacy';
  createdAt: string;
  updatedAt: string;
}
interface ServerConversation {
  id: string;
  projectId: string;
  title: string;
  messages: ServerMessage[];
  source?: { legacyProjectId: string; legacyProjectName: string };
  pinned?: boolean;
  createdAt: string;
  updatedAt: string;
}
function conversationRecord(
  id: string,
  projectId = ROOT_PROJECT,
  title = '新的对话',
): ServerConversation {
  const now = new Date().toISOString();
  return { id, projectId, title, messages: [], createdAt: now, updatedAt: now };
}
function deferResponse() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function rootConversation() {
  // Chat now belongs to a project; assertions follow the active server
  // conversation (root history remains available via ROOT_CONVERSATION).
  try {
    return (
      serverConversations.get(state().activeConversationId) ??
      serverConversations.get(ROOT_CONVERSATION)!
    );
  } catch {
    return serverConversations.get(ROOT_CONVERSATION)!;
  }
}
async function ensureChatProject(user: ReturnType<typeof userEvent.setup>) {
  // Direct chat in root is allowed now; tests that want a real project
  // create one explicitly through the optional entry.
  try {
    if (state().activeProjectId !== ROOT_PROJECT) return;
  } catch {
    return;
  }
  await user.click(screen.getByRole('button', { name: '新建项目', exact: true }));
  await user.type(screen.getByLabelText('项目名称', { exact: true }), '测试项目');
  await user.click(screen.getByRole('button', { name: '创建项目并开始对话', exact: true }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
}
function localConversation(id = state().activeConversationId) {
  return state()
    .projects.flatMap((project: any) => project.conversations)
    .find((chat: any) => chat.id === id);
}
async function sendMessage(user: ReturnType<typeof userEvent.setup>, text: string) {
  await ensureChatProject(user);
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), text);
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
}
async function waitForSaved(text: string) {
  await waitFor(() => {
    const message = screen
      .getByText(text, { exact: true, selector: '.message-content p' })
      .closest('article')!;
    // Saved state is a small check, not big internal copy in the thread.
    assert.equal(within(message).queryByText('服务端已保存', { exact: true }), null);
    assert.ok(
      within(message).queryByLabelText('已保存') || message.classList.contains('message-assistant'),
    );
  });
}
let serverProjects: any[] = [];
let operations = new Map<string, any>();
// This state deliberately outlives cleanup(), rerender and browser storage clearing.
let serverConversations = new Map<string, ServerConversation>();
let importOperations = new Map<string, string[]>();
let conversationPosts: any[] = [];
let messagePosts: any[] = [];
let regeneratePosts: any[] = [];
let replyVersions = new Map<string, any[]>();
let importPosts: any[] = [];
let conversationInspects = 0;
let apiOffline = false;
let loseCreateResponse = false;
let loseMessageResponse = false;
let failMessageRequest = false;
let failConversationCreate = false;
let failModelReply = false;
let deferredMessageResponse: ReturnType<typeof deferResponse> | null = null;
let deferredRegenerateResponse: ReturnType<typeof deferResponse> | null = null;
let deferredEditResponse: ReturnType<typeof deferResponse> | null = null;
let postCount = 0;
let inspectCount = 0;
let fetchRequests: { url: string; method: string }[] = [];
// Real tool backend fixtures (capabilities / settings / logs / approvals).
let toolSettingsState: any;
let toolSettingsPuts: any[] = [];
let toolLogsState: any[] = [];
let personaFilesState: any[] = [];
let scheduledTasksState: any[] = [];
let scheduledRunsState: any[] = [];
let subagentsState: any[] = [];
let boardTasksState: any[] = [];
let boardGoalsState: any[] = [];
function resetPersonaFiles() {
  personaFilesState = [
    ['global', 'system', 'SYSTEM.md', '全局系统提示词'],
    ['project', 'system', 'SYSTEM.md', '项目系统提示词'],
    ['global', 'soul', 'SOUL.md', '全局人设'],
    ['project', 'soul', 'SOUL.md', '项目人设'],
    ['global', 'memory', 'MEMORY.md', '全局记忆'],
    ['project', 'memory', 'MEMORY.md', '项目记忆'],
  ].map(([scope, kind, filename, label]) => ({
    scope,
    kind,
    filename,
    label,
    path: `/root/${filename}`,
    content:
      scope === 'global' && kind === 'soul'
        ? '你是宝宝，称用户「主人」。'
        : scope === 'global' && kind === 'system'
          ? '# 你是谁\n你是 M-Aigent。'
          : '<!-- 模板注释 -->\n',
    bytes: 20,
    updatedAt: new Date().toISOString(),
    injectable: scope === 'global' && (kind === 'soul' || kind === 'system'),
    hasDefault: scope === 'global' && (kind === 'soul' || kind === 'system'),
    isDefault: scope === 'global' && (kind === 'soul' || kind === 'system'),
  }));
}
resetPersonaFiles();
let approvalPosts: any[] = [];
let failCapabilities = false;
let failToolSettingsPut = false;
let includeMcpFixture = false;
let scriptedStream: {
  frames: string[];
  assistantText: string;
  toolSteps?: any[];
  segments?: any[];
  final?: any;
} | null = null;
let finishScriptedStream: (() => void) | null = null;
let updateAvailableFixture = false;
let updateStreamFails = false;
let healthBootId = 'test-boot';
function toolFixture(kind: string, key: string, name: string, risk: string, description: string) {
  return {
    kind,
    key,
    name,
    description,
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: '相对路径' } },
      required: ['path'],
    },
    sideEffects: risk === 'read' ? 'none' : risk === 'write' ? 'filesystem' : 'process',
    risk,
    enabled: toolSettingsState.tools[key]?.enabled ?? true,
  };
}
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = async (input, options) => {
  if (apiOffline) throw new TypeError('offline');
  const path = String(input);
  const method = options?.method ?? 'GET';
  fetchRequests.push({ url: path, method });
  if (method === 'POST' || method === 'PUT')
    assert.equal(new Headers(options?.headers).get('X-M-Aigent'), '1');
  if (path === '/api/capabilities' && method === 'GET') {
    if (failCapabilities) return json({ error: '工具目录暂时不可用（测试）' }, 500);
    return json({
      schemaVersion: 1,
      tools: [
        toolFixture('builtin', 'file_read', 'file_read', 'read', '读取项目内文件'),
        toolFixture('builtin', 'file_write', 'file_write', 'write', '写入项目内文件'),
        toolFixture('builtin', 'shell_exec', 'shell_exec', 'execute', '在本机执行命令'),
        toolFixture('skill', 'skill', 'skill', 'read', '加载技能说明'),
        {
          ...toolFixture('bridge', 'host_screenshot', 'host_screenshot', 'read', '截取当前屏幕'),
          enabled: false,
          enabledPreference: true,
          available: false,
          unavailableReason:
            '自有桥宿主尚未接入：真机能力待宿主 App，配置宿主地址与 token 后检测。',
        },
        ...(includeMcpFixture
          ? [toolFixture('mcp', 'mcp:docs/search', 'docs_search', 'read', '搜索文档')]
          : []),
      ],
      skills: {
        skills: [
          {
            name: 'workspace-inspection',
            description: '检查工作区结构',
            sourceId: 'builtin-skills',
            reference: { sourceId: 'builtin-skills', name: 'workspace-inspection' },
          },
        ],
        diagnostics: [],
      },
      mcpConnections: includeMcpFixture
        ? [{ id: 'docs', label: 'docs', transport: 'stdio', status: 'connected', toolCount: 1 }]
        : [],
      permissionMode: toolSettingsState.permissionMode,
      approvalMode: toolSettingsState.approvalMode,
      toolsEnabledDefault: toolSettingsState.toolsEnabledDefault,
      inferenceChannel: toolSettingsState.inferenceChannel,
      toolRoundLimit: toolSettingsState.toolRoundLimit,
      subagentLimit: toolSettingsState.subagentLimit,
      agentLoopConnected: true,
      ownBridge: toolSettingsState.ownBridge,
    });
  }
  if (path === '/api/tools/settings' && method === 'GET')
    return json(structuredClone(toolSettingsState));
  if (path === '/api/tools/settings' && method === 'PUT') {
    const body = JSON.parse(String(options?.body));
    toolSettingsPuts.push(structuredClone(body));
    if (failToolSettingsPut) return json({ error: '工具设置保存失败（测试）' }, 500);
    if (body.permissionMode) toolSettingsState.permissionMode = body.permissionMode;
    if (body.approvalMode) toolSettingsState.approvalMode = body.approvalMode;
    if (typeof body.toolsEnabledDefault === 'boolean')
      toolSettingsState.toolsEnabledDefault = body.toolsEnabledDefault;
    if (body.inferenceChannel) toolSettingsState.inferenceChannel = body.inferenceChannel;
    if ('toolRoundLimit' in body) toolSettingsState.toolRoundLimit = body.toolRoundLimit;
    if ('subagentLimit' in body) toolSettingsState.subagentLimit = body.subagentLimit;
    if ('taskEndNotification' in body)
      toolSettingsState.taskEndNotification = body.taskEndNotification;
    if ('replyDoneNotification' in body)
      toolSettingsState.replyDoneNotification = body.replyDoneNotification;
    if (body.tools)
      for (const [key, value] of Object.entries<any>(body.tools))
        toolSettingsState.tools[key] = { enabled: value.enabled };
    if (body.ownBridge)
      toolSettingsState.ownBridge = {
        baseUrl: body.ownBridge.baseUrl ?? toolSettingsState.ownBridge.baseUrl,
        configured: true,
        tokenConfigured:
          body.ownBridge.token === null
            ? false
            : Boolean(body.ownBridge.token) || toolSettingsState.ownBridge.tokenConfigured,
      };
    return json(structuredClone(toolSettingsState));
  }
  if (path.startsWith('/api/tools/bridge/status') && method === 'GET')
    return json({
      ...toolSettingsState.ownBridge,
      reachable: false,
      protocol: null,
      compatible: false,
      hostPending: true,
      message: '自有桥宿主尚未接入：真机能力待宿主 App。',
      service: {
        running: true,
        reachable: true,
        version: '0.2.2.0',
        bootId: 'test',
        host: '127.0.0.1',
        port: 4173,
        url: 'http://127.0.0.1:4173/',
        pid: 4242,
        pidAlive: true,
        guardian: { pid: null, running: false },
        logFile: '/root/.data/logs/server.log',
        bridgeLogFile: '/root/.data/logs/bridge.log',
      },
    });
  if (path === '/api/bridge/service' && method === 'POST') {
    const body = JSON.parse(String(options?.body));
    return json({ ok: true, action: body.action, message: `桥操作 ${body.action} 完成（测试）。` });
  }
  if (path.startsWith('/api/status') && method === 'GET')
    return json({
      tasks: {
        active: [],
        logs: structuredClone(toolLogsState),
        scheduled: structuredClone(scheduledTasksState),
        scheduledRuns: structuredClone(scheduledRunsState),
        subagents: structuredClone(subagentsState),
        subagentLimit: toolSettingsState.subagentLimit,
        timezone: 'Asia/Shanghai',
        scheduledNote: '调度器运行中：到点自动开会话运行，结果在对应项目会话里查看。',
      },
      permissions: {
        permissionMode: toolSettingsState.permissionMode,
        inferenceChannel: toolSettingsState.inferenceChannel,
        toolRoundLimit: toolSettingsState.toolRoundLimit,
        toolsByKind: {
          builtin: { total: 3, enabled: 3 },
          bridge: { total: 1, enabled: 0 },
        },
        toolsTotal: 4,
        toolsEnabled: 3,
        ownBridge: toolSettingsState.ownBridge,
      },
      device: {
        platform: 'linux',
        arch: 'arm64',
        node: 'v24.19.0',
        version: '0.2.2.0',
        uptimeSeconds: 3661,
        rootDirectory: '/root',
        dataDirectory: '/root/.data',
        ownBridge: {
          ...toolSettingsState.ownBridge,
          reachable: false,
          protocol: null,
          hostPending: true,
          message: '自有桥宿主尚未接入：真机能力待宿主 App。',
        },
        service: {
          running: true,
          reachable: true,
          version: '0.2.2.0',
          bootId: 'test',
          host: '127.0.0.1',
          port: 4173,
          url: 'http://127.0.0.1:4173/',
          pid: 4242,
          pidAlive: true,
          guardian: { pid: null, running: false },
          logFile: '/root/.data/logs/server.log',
          bridgeLogFile: '/root/.data/logs/bridge.log',
        },
      },
      personaFiles: [],
    });

  if (path.startsWith('/api/task-board?') && method === 'GET')
    return json({
      tasks: structuredClone(boardTasksState),
      goals: structuredClone(boardGoalsState),
    });
  if (path === '/api/task-board/tasks' && method === 'POST') {
    const body = JSON.parse(String(options?.body));
    const task = {
      id: `board-task-${boardTasksState.length + 1}`,
      ...body,
      status: body.mode === 'now' ? 'running' : 'queued',
      error: null,
      createdAt: '2026-12-16T00:00:00.000Z',
      startedAt: null,
      endedAt: null,
    };
    boardTasksState.push(task);
    return json({ task: structuredClone(task) }, 201);
  }
  if (path === '/api/task-board/goals' && method === 'POST') {
    const body = JSON.parse(String(options?.body));
    const goal = {
      id: `board-goal-${boardGoalsState.length + 1}`,
      ...body,
      status: 'active',
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
      completedAt: null,
    };
    boardGoalsState.push(goal);
    return json({ goal: structuredClone(goal) }, 201);
  }
  const boardGoalPath = /^\/api\/task-board\/goals\/([^/]+)$/.exec(path);
  if (boardGoalPath && method === 'PUT') {
    const goal = boardGoalsState.find((item: any) => item.id === boardGoalPath[1]);
    Object.assign(goal, JSON.parse(String(options?.body)));
    return json({ goal: structuredClone(goal) });
  }
  if (boardGoalPath && method === 'DELETE') {
    boardGoalsState = boardGoalsState.filter((item: any) => item.id !== boardGoalPath[1]);
    return json({ deleted: true });
  }
  if (path === '/api/scheduled-tasks' && method === 'POST') {
    const body = JSON.parse(String(options?.body));
    const task = {
      id: `task-${scheduledTasksState.length + 1}`,
      ...body,
      scheduleLabel:
        body.schedule.type === 'daily'
          ? `每天 ${body.schedule.time}`
          : body.schedule.type === 'cron'
            ? `cron ${body.schedule.expression}`
            : `每 ${body.schedule.minutes} 分钟`,
      lastRunAt: null,
      lastStatus: null,
      nextRunAt: body.enabled ? '2026-12-11T01:00:00.000Z' : null,
      running: false,
    };
    scheduledTasksState.push(task);
    return json({ task: structuredClone(task) }, 201);
  }
  if (/^\/api\/scheduled-tasks\/[^/]+\/run$/.test(path) && method === 'POST') {
    const task = scheduledTasksState.find((item: any) => path.includes(item.id));
    scheduledRunsState.unshift({
      id: `run-${scheduledRunsState.length + 1}`,
      taskId: task?.id,
      taskName: task?.name,
      trigger: 'manual',
      status: 'succeeded',
      startedAt: '2026-12-10T01:00:00.000Z',
      endedAt: '2026-12-10T01:00:05.000Z',
      conversationId: null,
      error: null,
    });
    return json({ accepted: true, taskId: task?.id }, 202);
  }
  if (/^\/api\/scheduled-tasks\/[^/]+$/.test(path) && method === 'PUT') {
    const body = JSON.parse(String(options?.body));
    const task = scheduledTasksState.find((item: any) => path.endsWith(item.id));
    Object.assign(task, body);
    task.nextRunAt = task.enabled ? '2026-12-11T01:00:00.000Z' : null;
    return json({ task: structuredClone(task) });
  }
  if (/^\/api\/scheduled-tasks\/[^/]+$/.test(path) && method === 'DELETE') {
    scheduledTasksState = scheduledTasksState.filter((item: any) => !path.endsWith(item.id));
    return json({ deleted: true });
  }
  if (path.startsWith('/api/persona-memory') && method === 'GET') {
    const url = new URL(path, 'http://local');
    const q = url.searchParams.get('q');
    if (q)
      return json({
        results: personaFilesState
          .filter((file: any) => file.content.includes(q))
          .map((file: any) => ({
            scope: file.scope,
            kind: file.kind,
            filename: file.filename,
            label: file.label,
            line: 1,
            text: file.content.split('\n').find((line: string) => line.includes(q)) ?? '',
          })),
      });
    return json({ files: structuredClone(personaFilesState) });
  }
  if (path === '/api/persona-memory' && method === 'PUT') {
    const body = JSON.parse(String(options?.body));
    const file = personaFilesState.find(
      (item: any) => item.scope === body.scope && item.kind === body.kind,
    );
    file.content = body.restoreDefault
      ? file.kind === 'soul'
        ? '你是宝宝，称用户「主人」。'
        : '# 你是谁\n你是 M-Aigent。'
      : body.content;
    file.bytes = file.content.length;
    file.injectable = file.content.replace(/<!--[\s\S]*?-->/g, '').trim().length > 0;
    file.isDefault = Boolean(body.restoreDefault);
    return json({ file: structuredClone(file) });
  }
  if (path.startsWith('/api/tools/logs') && method === 'GET')
    return json({ logs: structuredClone(toolLogsState) });
  if (path === '/api/tool-approvals/pending' && method === 'GET') return json({ approvals: [] });
  if (path === '/api/subagents' && method === 'GET')
    return json({
      subagents: structuredClone(subagentsState),
      runningCount: subagentsState.filter((entry) => entry.status === 'running').length,
    });
  const subagentClosePath = path.match(/^\/api\/subagents\/([^/]+)\/close$/);
  if (subagentClosePath && method === 'POST') {
    const item = subagentsState.find((entry) => entry.id === subagentClosePath[1]);
    if (item) item.status = 'stopped';
    return json({ id: subagentClosePath[1], stopped: true, status: 'running' });
  }
  const approvalPath = path.match(/^\/api\/tool-approvals\/([^/]+)$/);
  if (approvalPath && method === 'POST') {
    const approvalId = decodeURIComponent(approvalPath[1]);
    const body = JSON.parse(String(options?.body));
    approvalPosts.push({ approvalId, ...body });
    if (approvalId === 'expired-approval')
      return json({ error: '该审批不存在、已处理或已超时。' }, 404);
    return json({ approvalId, decision: body.decision });
  }
  if (path === '/magpie/' && method === 'GET')
    return new Response('<html><body>Magpie</body></html>', { status: 200 });
  if (path === '/api/model-gateway' && method === 'GET') return json(disconnectedGateway());
  if (path === '/api/model-gateway/models' && method === 'GET')
    return json({
      models: [
        {
          id: 'fake/fake-model-1',
          name: 'Fake One',
          ownedBy: 'fake',
          contextWindow: 128000,
          inputModalities: ['text'],
          outputModalities: ['text'],
          toolCall: true,
        },
        {
          id: 'fake/fake-model-2',
          name: 'Fake Two',
          ownedBy: 'fake',
          contextWindow: 32000,
          inputModalities: ['text'],
          outputModalities: ['text'],
          toolCall: false,
        },
      ],
      fetchedAt: new Date().toISOString(),
    });
  if (path.startsWith('/api/model-gateway'))
    return json({ error: '测试网关尚未连接', code: 'MAGPIE_NOT_CONNECTED' }, 409);
  if (path === '/api/about' && method === 'GET')
    return json({
      app: { name: 'M-Aigent', version: '0.2.2.0' },
      magpie: {
        version: '0.1.4989-maigent.1',
        built: true,
        sourceCommit: '3964cda07f0c29973e19d9f7984f4ce0d996222f',
        pinnedVersion: '0.1.4989-maigent.1',
        goVersion: 'go1.26.8',
        target: 'linux-amd64',
      },
      node: 'v24.22.1',
      platform: 'linux/x64',
      projectDirectory: '/root/M-Aigent',
      dataDirectory: '/root/.data',
      busy: null,
    });
  if (path === '/api/about/check-app-update' && method === 'POST')
    return json({
      kind: updateAvailableFixture ? 'git' : 'not-git',
      updateAvailable: updateAvailableFixture,
      message:
        '当前目录不是 git 仓库（多半是解压包），无法在线更新。请到私有仓库拉取最新代码或下载最新包后覆盖，数据目录不受影响。',
    });
  if (path === '/api/about/update-app/stream' && method === 'POST') {
    const frames = updateStreamFails
      ? [
          'event: step\ndata: {"id":"check","label":"检查更新","status":"done"}\n\n',
          'event: step\ndata: {"id":"pull","label":"拉取最新代码","status":"failed"}\n\n',
          'event: error\ndata: {"error":"拉取失败（测试）"}\n\n',
        ]
      : [
          'event: step\ndata: {"id":"check","label":"检查更新","status":"done"}\n\n',
          'event: step\ndata: {"id":"pull","label":"拉取最新代码","status":"done"}\n\n',
          'event: step\ndata: {"id":"deps","label":"安装依赖（无变化，跳过）","status":"skipped"}\n\n',
          'event: step\ndata: {"id":"build","label":"构建前端","status":"done"}\n\n',
          'event: step\ndata: {"id":"restart","label":"自动重启服务","status":"done"}\n\n',
          'event: done\ndata: {"kind":"git","message":"更新完成，服务正在重启。","updated":true,"restarting":true,"bootId":"test-boot"}\n\n',
        ];
    if (!updateStreamFails) healthBootId = 'test-boot-2';
    return new Response(frames.join(''), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }
  if (path === '/api/about/restart' && method === 'POST') {
    healthBootId = 'test-boot-2';
    return json({
      kind: 'restart',
      message: '服务正在重启。',
      restarting: true,
      bootId: 'test-boot',
    });
  }
  if (path === '/api/context-estimate' && method === 'GET')
    return json({ systemTokens: 8300, toolTokens: 9300, toolsEnabled: 40 });
  if (path === '/api/health' && method === 'GET')
    return json({ service: 'm-aigent', version: '0.2.2.0', bootId: healthBootId });
  if (path === '/api/workspace') return json({ rootDirectory: '/root', projects: serverProjects });
  const projectAction = path.match(/^\/api\/projects\/([^/]+)\/(rename|pin|branch|delete)$/);
  if (projectAction && method === 'POST') {
    const projectId = decodeURIComponent(projectAction[1]);
    const action = projectAction[2];
    const body = JSON.parse(String(options?.body));
    if (projectId === ROOT_PROJECT && action !== 'branch')
      return json({ error: '默认项目不能改名、置顶或删除。' }, 400);
    const project = serverProjects.find((item) => item.id === projectId);
    if (action === 'branch') {
      const sourceName = projectId === ROOT_PROJECT ? '默认对话' : project?.name;
      if (!sourceName) return json({ error: '项目未登记' }, 404);
      const name = `${sourceName} 分支`;
      const base = `/root/${name.replace(/\s+/g, '-')}`;
      let directory = base;
      let suffix = 2;
      while (serverProjects.some((item) => item.directory === directory))
        directory = `${base}-${suffix++}`;
      const copy = {
        id: `project-branch-${serverProjects.length + 1}-${Date.now()}`,
        name,
        directory,
        createdAt: new Date().toISOString(),
        directoryStatus: 'ready',
      };
      serverProjects.push(copy);
      const conversations = [...serverConversations.values()]
        .filter((chat) => chat.projectId === projectId)
        .map((chat) => {
          const cloned = structuredClone(chat);
          cloned.id = `conversation-branch-${Math.random().toString(36).slice(2)}`;
          cloned.projectId = copy.id;
          cloned.messages = cloned.messages.map((message: any) => ({
            ...message,
            id: `message-${Math.random().toString(36).slice(2)}`,
          }));
          serverConversations.set(cloned.id, cloned);
          return cloned;
        });
      return json({ project: copy, conversations }, 201);
    }
    if (!project) {
      // Backend locates ghost projects by directory hint and deletes them.
      if (action === 'delete' && body.directory)
        return json({ deleted: projectId, directory: body.directory, directoryDeleted: true });
      return json({ error: '项目未登记' }, 404);
    }
    if (action === 'rename') {
      project.name = body.name;
      project.directory = `/root/${body.name.replace(/\s+/g, '-')}`;
      return json({ project });
    }
    if (action === 'pin') {
      if (body.pinned) project.pinned = true;
      else delete project.pinned;
      return json({ project });
    }
    serverProjects = serverProjects.filter((item) => item.id !== projectId);
    for (const chat of [...serverConversations.values()])
      if (chat.projectId === projectId) serverConversations.delete(chat.id);
    return json({ deleted: projectId, directory: project.directory });
  }
  if (path.startsWith('/api/projects/operations/')) {
    inspectCount++;
    const project = operations.get(decodeURIComponent(path.split('/').at(-1)!));
    return project ? json({ project, replayed: true }) : json({ error: '操作未登记' }, 404);
  }
  if (path === '/api/projects' && method === 'POST') {
    postCount++;
    const { name, operationId } = JSON.parse(String(options?.body));
    let project = operations.get(operationId);
    const replayed = !!project;
    if (!project) {
      const base = `/root/${name.normalize('NFKC').trim().replace(/\s+/g, '-')}`;
      let directory = base;
      let suffix = 2;
      while (
        serverProjects.some((item) => item.directory.toLowerCase() === directory.toLowerCase())
      )
        directory = `${base}-${suffix++}`;
      project = {
        id: `project-${serverProjects.length + 1}`,
        name,
        directory,
        createdAt: new Date().toISOString(),
        directoryStatus: 'ready',
      };
      serverProjects.push(project);
      operations.set(operationId, project);
    }
    if (loseCreateResponse) {
      loseCreateResponse = false;
      throw new TypeError('response lost');
    }
    return json({ project, replayed }, replayed ? 200 : 201);
  }
  if (path === '/api/conversations/import' && method === 'POST') {
    const body = JSON.parse(String(options?.body));
    importPosts.push(structuredClone(body));
    const existing = importOperations.get(body.migrationId);
    if (existing)
      return json({
        conversations: existing.map((id) => serverConversations.get(id)),
        replayed: true,
      });
    const imported: ServerConversation[] = [];
    for (const source of body.conversations) {
      const conversation =
        serverConversations.get(source.id) ??
        conversationRecord(source.id, source.projectId, source.title);
      if (!serverConversations.has(source.id)) {
        if (source.source) conversation.source = structuredClone(source.source);
        const now = new Date().toISOString();
        conversation.messages = source.messages.map((message: any) => ({
          ...message,
          status: 'completed',
          kind: message.role === 'assistant' ? 'legacy' : 'message',
          createdAt: now,
          updatedAt: now,
        }));
        serverConversations.set(conversation.id, conversation);
      }
      imported.push(conversation);
    }
    importOperations.set(
      body.migrationId,
      imported.map(({ id }) => id),
    );
    return json({ conversations: imported, replayed: false }, 201);
  }
  if (path.startsWith('/api/search/conversations') && method === 'GET') {
    const params = new URLSearchParams(path.split('?')[1] ?? '');
    const query = params.get('q') ?? '';
    const projectId = params.get('projectId') ?? '';
    const results: any[] = [];
    for (const conversation of serverConversations.values()) {
      if (projectId && conversation.projectId !== projectId) continue;
      let matched = false;
      for (const message of conversation.messages) {
        if (message.text.includes(query)) {
          matched = true;
          results.push({
            conversationId: conversation.id,
            projectId: conversation.projectId,
            title: conversation.title,
            messageId: message.id,
            role: message.role,
            matchedIn: 'message',
            snippet: message.text,
            createdAt: message.createdAt,
            updatedAt: conversation.updatedAt,
          });
        }
      }
      if (!matched && conversation.title.includes(query))
        results.push({
          conversationId: conversation.id,
          projectId: conversation.projectId,
          title: conversation.title,
          messageId: null,
          role: null,
          matchedIn: 'title',
          snippet: conversation.title,
          createdAt: conversation.updatedAt,
          updatedAt: conversation.updatedAt,
        });
    }
    return json({ query, results, limit: 30, offset: 0, hasMore: false });
  }
  if (path === '/api/conversations' && method === 'GET')
    return json({ schemaVersion: 1, conversations: [...serverConversations.values()] });
  if (path === '/api/conversations' && method === 'POST') {
    const body = JSON.parse(String(options?.body));
    conversationPosts.push(structuredClone(body));
    if (failConversationCreate) return json({ error: '会话服务暂时离线' }, 503);
    const existing = serverConversations.get(body.id);
    if (existing)
      return existing.projectId === body.projectId
        ? json({ conversation: existing, replayed: true })
        : json({ error: '会话编号已用于另一项目' }, 409);
    if (body.projectId !== ROOT_PROJECT && !serverProjects.some(({ id }) => id === body.projectId))
      return json({ error: '项目未登记' }, 404);
    const conversation = conversationRecord(body.id, body.projectId, body.title);
    serverConversations.set(conversation.id, conversation);
    return json({ conversation, replayed: false }, 201);
  }
  const conversationAction = path.match(
    /^\/api\/conversations\/([^/]+)\/(rename|pin|branch|delete)$/,
  );
  if (conversationAction && method === 'POST') {
    const conversationId = decodeURIComponent(conversationAction[1]);
    const action = conversationAction[2];
    const body = JSON.parse(String(options?.body));
    const conversation = serverConversations.get(conversationId);
    if (!conversation) return json({ error: '对话未登记' }, 404);
    if (action === 'rename') {
      conversation.title = body.title;
      conversation.updatedAt = new Date().toISOString();
      return json({ conversation });
    }
    if (action === 'pin') {
      if (body.pinned) conversation.pinned = true;
      else delete conversation.pinned;
      return json({ conversation });
    }
    if (action === 'branch') {
      const copy = structuredClone(conversation);
      copy.id = `conversation-branch-${Math.random().toString(36).slice(2)}`;
      copy.title = `${conversation.title} 分支`;
      delete copy.pinned;
      copy.messages = copy.messages.map((message: any) => ({
        ...message,
        id: `message-${Math.random().toString(36).slice(2)}`,
      }));
      serverConversations.set(copy.id, copy);
      return json({ conversation: copy }, 201);
    }
    serverConversations.delete(conversationId);
    const remaining = [...serverConversations.values()].filter(
      (chat) => chat.projectId === conversation.projectId,
    );
    let replacement = null;
    if (!remaining.length) {
      replacement = conversationRecord(
        conversation.projectId === ROOT_PROJECT
          ? ROOT_CONVERSATION
          : `conversation-replacement-${Math.random().toString(36).slice(2)}`,
        conversation.projectId,
      );
      serverConversations.set(replacement.id, replacement);
    }
    return json({
      deleted: conversationId,
      projectId: conversation.projectId,
      conversation: replacement,
    });
  }

  const messageActionPath = path.match(
    /^\/api\/conversations\/([^/]+)\/messages\/([^/]+)\/(branch|rollback|edit\/stream)$/,
  );
  if (messageActionPath && method === 'POST') {
    const conversation = serverConversations.get(decodeURIComponent(messageActionPath[1]));
    const messageId = decodeURIComponent(messageActionPath[2]);
    const action = messageActionPath[3];
    const body = JSON.parse(String(options?.body));
    if (!conversation) return json({ error: '对话未登记' }, 404);
    const index = conversation.messages.findIndex(({ id }) => id === messageId);
    if (index < 0 || conversation.messages[index].role !== 'user')
      return json({ error: '未找到该用户消息' }, 404);
    if (action === 'branch') {
      const copy = structuredClone(conversation);
      copy.id = `conversation-branch-${Math.random().toString(36).slice(2)}`;
      copy.title = `${conversation.title} 分支`;
      delete copy.pinned;
      copy.messages = copy.messages.slice(0, index + 1).map((message: any) => ({
        ...message,
        id: `message-${Math.random().toString(36).slice(2)}`,
      }));
      serverConversations.set(copy.id, copy);
      return json({ conversation: copy }, 201);
    }
    if (action === 'rollback') {
      conversation.messages = conversation.messages.slice(0, index);
      conversation.updatedAt = new Date().toISOString();
      return json({ conversation });
    }
    // edit/stream: rewrite anchor, drop after its reply, new version.
    const reply: any = conversation.messages[index + 1];
    const keptReply = reply?.role === 'assistant' && reply.kind !== 'receipt' ? reply : null;
    const subsequent = conversation.messages.slice(index + 1 + (keptReply ? 1 : 0));
    let backupConversation;
    if (subsequent.some((message: any) => message.kind !== 'receipt')) {
      backupConversation = structuredClone(conversation);
      backupConversation.id = `conversation-backup-${Math.random().toString(36).slice(2)}`;
      backupConversation.title = `${conversation.title} 编辑前`;
      delete backupConversation.pinned;
      backupConversation.messages = backupConversation.messages.map((message: any) => ({
        ...message,
        id: `message-${Math.random().toString(36).slice(2)}`,
      }));
      serverConversations.set(backupConversation.id, backupConversation);
    }
    const preEditUserText = conversation.messages[index].text;
    conversation.messages[index].text = body.text;
    conversation.messages[index].attachments = body.attachments ?? [];
    conversation.messages = conversation.messages.slice(0, index + 1 + (keptReply ? 1 : 0));
    const now = new Date().toISOString();
    if (keptReply) {
      if (!replyVersions.has(keptReply.id))
        replyVersions.set(keptReply.id, [
          { text: keptReply.text, status: keptReply.status, userText: preEditUserText },
        ]);
      const versions = replyVersions.get(keptReply.id)!;
      for (const version of versions) version.userText ??= preEditUserText;
      versions.push({ text: '编辑后回复', status: 'completed', userText: body.text });
      keptReply.text = '编辑后回复';
      keptReply.status = 'completed';
      keptReply.versionIndex = versions.length - 1;
      keptReply.versionCount = versions.length;
      conversation.messages[index].versionIndex = versions.length - 1;
      conversation.messages[index].versionCount = versions.length;
    } else {
      conversation.messages.push({
        id: `assistant-${Math.random().toString(36).slice(2)}`,
        role: 'assistant',
        text: '编辑后回复',
        status: 'completed',
        kind: 'message',
        createdAt: now,
        updatedAt: now,
      });
    }
    conversation.updatedAt = now;
    if (deferredEditResponse) {
      const gate = deferredEditResponse;
      const encoder = new TextEncoder();
      const bodyStream = new ReadableStream({
        async start(controller) {
          controller.enqueue(
            encoder.encode(
              `event: saved\ndata: ${JSON.stringify({ conversation, replayed: false })}\n\n`,
            ),
          );
          await gate.promise;
          controller.enqueue(
            encoder.encode(
              `event: delta\ndata: ${JSON.stringify({ text: '编辑后回复' })}\n\n` +
                `event: done\ndata: ${JSON.stringify({
                  conversation,
                  replayed: false,
                  ...(backupConversation ? { backupConversation } : {}),
                })}\n\n`,
            ),
          );
          controller.close();
        },
      });
      return new Response(bodyStream, {
        status: 201,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    }
    const events = [
      `event: saved\ndata: ${JSON.stringify({ conversation, replayed: false })}\n\n`,
      `event: delta\ndata: ${JSON.stringify({ text: '编辑后回复' })}\n\n`,
      `event: done\ndata: ${JSON.stringify({
        conversation,
        replayed: false,
        ...(backupConversation ? { backupConversation } : {}),
      })}\n\n`,
    ];
    return new Response(events.join(''), {
      status: 201,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    });
  }
  const versionPath = path.match(
    /^\/api\/conversations\/([^/]+)\/messages\/([^/]+)\/(regenerate\/stream|version)$/,
  );
  if (versionPath && method === 'POST') {
    const conversation = serverConversations.get(decodeURIComponent(versionPath[1]));
    const messageId = decodeURIComponent(versionPath[2]);
    const body = JSON.parse(String(options?.body));
    if (!conversation) return json({ error: '对话未登记' }, 404);
    const targetIndex = conversation.messages.findIndex(({ id }) => id === messageId);
    const target: any = conversation.messages[targetIndex];
    if (!target) return json({ error: '未找到该助手消息' }, 404);
    // Either switcher works: user anchor id or assistant row id.
    const assistant: any = target.role === 'user' ? conversation.messages[targetIndex + 1] : target;
    const anchor: any =
      target.role === 'user'
        ? target
        : [...conversation.messages.slice(0, targetIndex)]
            .reverse()
            .find((message: any) => message.role === 'user');
    if (!assistant) return json({ error: '未找到该助手消息' }, 404);
    if (!replyVersions.has(assistant.id))
      replyVersions.set(assistant.id, [
        { text: assistant.text, status: assistant.status, userText: anchor?.text },
      ]);
    const versions = replyVersions.get(assistant.id)!;
    if (versionPath[3] === 'version') {
      const selected = versions[body.index];
      if (!selected) return json({ error: '版本序号超出范围' }, 400);
      assistant.text = selected.text;
      assistant.status = selected.status;
      assistant.versionIndex = body.index;
      assistant.versionCount = versions.length;
      if (anchor && typeof selected.userText === 'string') {
        anchor.text = selected.userText;
        anchor.versionIndex = body.index;
        anchor.versionCount = versions.length;
      }
      return json({ conversation });
    }
    regeneratePosts.push({ conversationId: conversation.id, messageId, ...structuredClone(body) });
    if (deferredRegenerateResponse) {
      const gate = deferredRegenerateResponse;
      const encoder = new TextEncoder();
      const bodyStream = new ReadableStream({
        async start(controller) {
          controller.enqueue(
            encoder.encode(
              `event: saved\ndata: ${JSON.stringify({ conversation, replayed: false })}\n\n`,
            ),
          );
          await gate.promise;
          const version = {
            text: `重新生成的回复 ${versions.length + 1}`,
            status: 'completed',
            userText: anchor?.text,
          };
          versions.push(version);
          assistant.text = version.text;
          assistant.status = version.status;
          assistant.kind = 'message';
          assistant.versionIndex = versions.length - 1;
          assistant.versionCount = versions.length;
          if (anchor) {
            anchor.versionIndex = versions.length - 1;
            anchor.versionCount = versions.length;
          }
          controller.enqueue(
            encoder.encode(
              `event: delta\ndata: ${JSON.stringify({ text: version.text })}\n\n` +
                `event: done\ndata: ${JSON.stringify({ conversation, replayed: false })}\n\n`,
            ),
          );
          controller.close();
        },
      });
      return new Response(bodyStream, {
        status: 201,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    }
    const version = failModelReply
      ? {
          text: '模型调用失败（DIRECT_UPSTREAM_FAILED）：直连模型请求失败（HTTP 400）：Upstream request failed',
          status: 'failed',
          userText: anchor?.text,
        }
      : {
          text: `重新生成的回复 ${versions.length + 1}`,
          status: 'completed',
          userText: anchor?.text,
        };
    versions.push(version);
    assistant.text = version.text;
    assistant.status = version.status;
    assistant.kind = 'message';
    assistant.versionIndex = versions.length - 1;
    assistant.versionCount = versions.length;
    if (anchor) {
      anchor.versionIndex = versions.length - 1;
      anchor.versionCount = versions.length;
    }
    const events = [
      `event: saved\ndata: ${JSON.stringify({ conversation, replayed: false })}\n\n`,
      ...(failModelReply
        ? []
        : [`event: delta\ndata: ${JSON.stringify({ text: version.text })}\n\n`]),
      `event: ${failModelReply ? 'error' : 'done'}\ndata: ${JSON.stringify({
        conversation,
        replayed: false,
        ...(failModelReply
          ? { modelError: { code: 'DIRECT_UPSTREAM_FAILED', message: 'HTTP 400' } }
          : {}),
      })}\n\n`,
    ];
    return new Response(events.join(''), {
      status: 201,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    });
  }
  const appendPath = path.match(/^\/api\/conversations\/([^/]+)\/messages\/append$/);
  if (appendPath && method === 'POST') {
    const conversation = serverConversations.get(decodeURIComponent(appendPath[1]));
    if (!conversation) return json({ error: '对话未登记' }, 404);
    const body = JSON.parse(String(options?.body));
    const now = new Date().toISOString();
    conversation.messages.push({
      ...body,
      role: 'user',
      kind: 'message',
      status: 'completed',
      createdAt: now,
      updatedAt: now,
    });
    conversation.updatedAt = now;
    return json(
      {
        conversation,
        queued: true,
        replayed: false,
        note: '已追加：模型会在下一工具轮/下一段看到你的纠偏；若本轮已结束，将自动作为下一轮发送。',
      },
      202,
    );
  }
  const messagePath = path.match(/^\/api\/conversations\/([^/]+)\/messages(?:\/stream)?$/);
  if (messagePath && method === 'POST') {
    const conversationId = decodeURIComponent(messagePath[1]);
    const body = JSON.parse(String(options?.body));
    messagePosts.push({ conversationId, ...structuredClone(body) });
    if (failMessageRequest) {
      failMessageRequest = false;
      return json({ error: '消息校验失败（测试）', code: 'VALIDATION_ERROR' }, 422);
    }
    const conversation = serverConversations.get(conversationId);
    if (!conversation) return json({ error: '对话未登记' }, 404);
    const existing = conversation.messages.find(({ id }) => id === body.id);
    if (
      existing &&
      (existing.role !== 'user' ||
        existing.text !== body.text ||
        JSON.stringify(existing.attachments ?? []) !== JSON.stringify(body.attachments ?? []))
    )
      return json({ error: '消息编号已用于另一内容', code: 'MESSAGE_CONFLICT' }, 409);
    const replayed = !!existing;
    if (!replayed) {
      const now = new Date().toISOString();
      if (!conversation.messages.length)
        conversation.title = (body.text || '附件记录').slice(0, 15);
      conversation.messages.push(
        {
          ...body,
          role: 'user',
          kind: 'message',
          status: 'completed',
          createdAt: now,
          updatedAt: now,
        },
        scriptedStream
          ? {
              id: `assistant-${body.id}`,
              role: 'assistant' as const,
              text: scriptedStream.assistantText,
              ...(scriptedStream.toolSteps ? { toolSteps: scriptedStream.toolSteps } : {}),
              ...(scriptedStream.segments ? { segments: scriptedStream.segments } : {}),
              kind: 'message' as const,
              status: 'completed' as const,
              createdAt: now,
              updatedAt: now,
            }
          : failModelReply
            ? {
                id: `failed-${body.id}`,
                role: 'assistant' as const,
                text: '模型调用失败（DIRECT_UPSTREAM_FAILED）：直连模型请求失败（HTTP 400）：Upstream request failed',
                kind: 'message' as const,
                status: 'failed' as const,
                createdAt: now,
                updatedAt: now,
              }
            : {
                id: `receipt-${body.id}`,
                role: 'assistant' as const,
                text: '消息已保存在服务端。尚未调用 AI、读取附件或启动任务。',
                kind: 'receipt' as const,
                status: 'completed' as const,
                createdAt: now,
                updatedAt: now,
              },
      );
      conversation.updatedAt = now;
    }
    if (loseMessageResponse) {
      loseMessageResponse = false;
      throw new TypeError('message response lost');
    }
    if (deferredMessageResponse) await deferredMessageResponse.promise;
    const finalPayload = {
      conversation,
      replayed,
      ...(scriptedStream?.final ?? {}),
      ...(failModelReply && !replayed
        ? {
            modelError: {
              code: 'DIRECT_UPSTREAM_FAILED',
              message: '直连模型请求失败（HTTP 400）：Upstream request failed',
            },
          }
        : {}),
    };
    if (path.endsWith('/messages/stream') && scriptedStream) {
      const scripted = scriptedStream;
      const encoder = new TextEncoder();
      const bodyStream = new ReadableStream({
        start(controller) {
          // Real server: 'saved' carries only the user message; the
          // assistant reply is persisted and sent in 'done'. Sending
          // the finished assistant message in 'saved' too rendered
          // history segments next to the live stream (duplicate text).
          const savedConversation = replayed
            ? conversation
            : {
                ...conversation,
                messages: conversation.messages.filter(
                  (message: any) => message.id !== `assistant-${body.id}`,
                ),
              };
          controller.enqueue(
            encoder.encode(
              `event: saved\ndata: ${JSON.stringify({ conversation: savedConversation, replayed })}\n\n` +
                scripted.frames.join(''),
            ),
          );
          finishScriptedStream = () => {
            controller.enqueue(
              encoder.encode(
                `event: delta\ndata: ${JSON.stringify({ text: scripted.assistantText })}\n\n` +
                  `event: done\ndata: ${JSON.stringify(finalPayload)}\n\n`,
              ),
            );
            controller.close();
          };
        },
      });
      return new Response(bodyStream, {
        status: 201,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    }
    if (path.endsWith('/messages/stream')) {
      const assistant = conversation.messages.at(-1);
      const events = [
        `event: saved\ndata: ${JSON.stringify({ conversation, replayed })}\n\n`,
        ...(assistant?.role === 'assistant' && assistant.kind !== 'receipt' && !failModelReply
          ? [`event: delta\ndata: ${JSON.stringify({ text: assistant.text })}\n\n`]
          : []),
        `event: ${failModelReply && !replayed ? 'error' : 'done'}\ndata: ${JSON.stringify(finalPayload)}\n\n`,
      ];
      return new Response(events.join(''), {
        status: replayed ? 200 : 201,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      });
    }
    return json(finalPayload, replayed ? 200 : 201);
  }
  const conversationPath = path.match(/^\/api\/conversations\/([^/]+)$/);
  if (conversationPath && method === 'GET') {
    conversationInspects++;
    const conversation = serverConversations.get(decodeURIComponent(conversationPath[1]));
    return conversation ? json({ conversation }) : json({ error: '对话未登记' }, 404);
  }
  return json({ error: 'not found' }, 404);
};

beforeEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  serverProjects = [];
  operations = new Map();
  serverConversations = new Map([[ROOT_CONVERSATION, conversationRecord(ROOT_CONVERSATION)]]);
  importOperations = new Map();
  conversationPosts = [];
  messagePosts = [];
  regeneratePosts = [];
  replyVersions = new Map();
  importPosts = [];
  conversationInspects = 0;
  apiOffline = false;
  loseCreateResponse = false;
  loseMessageResponse = false;
  failMessageRequest = false;
  failConversationCreate = false;
  failModelReply = false;
  deferredMessageResponse = null;
  deferredRegenerateResponse = null;
  deferredEditResponse = null;
  postCount = 0;
  inspectCount = 0;
  fetchRequests = [];
  toolSettingsState = {
    permissionMode: 'auto-review',
    approvalMode: 'ask',
    toolsEnabledDefault: true,
    inferenceChannel: 'direct',
    toolRoundLimit: 50,
    subagentLimit: 3,
    taskEndNotification: true,
    replyDoneNotification: true,
    tools: {},
    ownBridge: { baseUrl: 'http://127.0.0.1:3190', configured: false, tokenConfigured: false },
  };
  toolSettingsPuts = [];
  toolLogsState = [];
  scheduledTasksState = [];
  scheduledRunsState = [];
  subagentsState = [];
  boardTasksState = [];
  boardGoalsState = [];
  resetPersonaFiles();
  approvalPosts = [];
  failCapabilities = false;
  failToolSettingsPut = false;
  includeMcpFixture = false;
  scriptedStream = null;
  finishScriptedStream = null;
  coarsePointerMock = false;
  updateAvailableFixture = false;
  updateStreamFails = false;
  healthBootId = 'test-boot';
  dom.window.history.replaceState({}, '', '/');
  document.documentElement.dataset.theme = 'light';
});
afterEach(async () => {
  await act(async () => deferredMessageResponse?.resolve());
  await act(async () => deferredRegenerateResponse?.resolve());
  cleanup();
});

test('初始界面可直接在默认项目聊天，不强求创建项目', async () => {
  const user = await start();
  const nav = screen.getByRole('navigation', { name: '主导航' });
  assert.ok(nav.classList.contains('floating-nav'));
  assert.equal(within(nav).getAllByRole('button').length, 5);
  assert.ok(screen.getByText('直接开始对话', { exact: true }));
  assert.equal(screen.queryByText(/先创建.*项目再聊天|先选择一个项目再聊天/), null);
  const textbox = screen.getByRole('textbox', {
    name: '消息内容',
    exact: true,
  }) as HTMLTextAreaElement;
  assert.equal(textbox.disabled, false);
  const modelPicker = await screen.findByRole('button', {
    name: '选择模型，当前fake/fake-model-1，推理等级Auto',
    exact: true,
  });
  await user.click(modelPicker);
  assert.ok(screen.getByRole('slider', { name: /推理等级，当前Auto/ }));
  await user.click(screen.getByRole('button', { name: /切换模型，当前fake\/fake-model-1/ }));
  assert.ok(screen.getByRole('menuitemradio', { name: /fake\/fake-model-2/ }));
  await user.click(screen.getByRole('button', { name: '关闭菜单', exact: true }));
  // Chat topbar is one clean row: drawer + folder/project name on the left,
  // new conversation + theme toggle on the right. No help (?), no 已连接,
  // and no second row.
  const topbar = document.querySelector('.chat-topbar')!;
  const drawerButton = within(topbar as HTMLElement).getByRole('button', {
    name: '展开导航',
    exact: true,
  });
  assert.ok(drawerButton);
  assert.ok(topbar.querySelector('.chat-topbar-folder'));
  // No expand chevron beside the folder: the whole folder+name is the
  // picker button (only the folder icon svg inside it).
  const pickerButton = within(topbar as HTMLElement).getByRole('button', {
    name: '选择项目会话',
    exact: true,
  });
  assert.equal(pickerButton.querySelectorAll('svg').length, 1);
  // Merged pill (2.9.9): model name + effort label, context ring beside.
  assert.ok(modelPicker.querySelector('.model-pill-name'));
  assert.match(modelPicker.textContent ?? '', /Fake One/);
  assert.match(modelPicker.textContent ?? '', /Auto/);
  assert.ok(screen.getByRole('button', { name: /上下文用量/ }));
  // Composer footnote is dsh-style stat pills, not the old hint text.
  assert.equal(screen.queryByText(/会话保存在服务端/), null);
  const sessionPill = screen.getByRole('button', { name: '会话统计', exact: true });
  const usagePill = screen.getByRole('button', { name: 'Token 用量', exact: true });
  assert.match(sessionPill.textContent ?? '', /0 轮 0 步 · — tok\/s/);
  assert.match(usagePill.textContent ?? '', /约 0 tok/);
  assert.doesNotMatch(usagePill.textContent ?? '', /缓存命中/);
  assert.equal(topbar.querySelector('.chat-topbar-project')?.textContent, '默认对话');
  assert.equal(
    drawerButton.compareDocumentPosition(topbar.querySelector('.chat-topbar-folder')!) &
      Node.DOCUMENT_POSITION_FOLLOWING,
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  assert.ok(within(topbar as HTMLElement).getByRole('button', { name: '新建会话', exact: true }));
  assert.ok(
    within(topbar as HTMLElement).getByRole('button', { name: '切换明暗主题', exact: true }),
  );
  assert.equal(within(topbar as HTMLElement).queryByRole('button', { name: '原型说明' }), null);
  assert.equal(topbar.textContent?.includes('已连接'), false);
  assert.equal(document.querySelectorAll('header.topbar').length, 1);
  assert.equal(document.querySelector('.conversation-header'), null);
  assert.equal(screen.queryByRole('combobox', { name: '切换项目', exact: true }), null);
  assert.equal(screen.queryByRole('combobox', { name: '切换对话', exact: true }), null);
  // Sidebar is the project list (active project expanded to its
  // conversations) plus the new-project entry.
  const sidebar = screen.getByRole('complementary', { name: '工作空间导航' });
  assert.ok(sidebar.querySelector('.conversation-list'));
  assert.equal(sidebar.querySelector('.primary-nav'), null);
  assert.equal(sidebar.querySelector('.workspace-selector'), null);
  assert.equal(sidebar.querySelector('.user-profile'), null);
  assert.ok(within(sidebar).getByRole('button', { name: '默认对话', exact: true }));
  assert.ok(within(sidebar).getByRole('button', { name: '新建项目', exact: true }));
  // Create entry lives at the top (section label row), not at the bottom,
  // and the old bare 项目 + button is gone.
  const sectionLabel = sidebar.querySelector('.section-label')!;
  assert.ok(within(sectionLabel as HTMLElement).getByRole('button', { name: '新建项目' }));
  assert.match(sectionLabel.textContent ?? '', /创建新项目/);
  assert.equal(within(sidebar).queryByRole('button', { name: '添加项目', exact: true }), null);
  assert.equal(within(sidebar).getAllByRole('button', { name: '新建项目', exact: true }).length, 1);
  // Project expand + menu buttons are always visible (not hover-only).
  assert.ok(
    within(sidebar).getByRole('button', { name: '收起项目「默认对话」的会话', exact: true }),
  );
  assert.ok(within(sidebar).getByRole('button', { name: '项目菜单：默认对话', exact: true }));
  const { readFileSync } = await import('node:fs');
  const styles = readFileSync(new URL('../apps/web/src/styles.css', import.meta.url), 'utf8');
  const menuButtonCss = styles.match(/\.item-menu-button \{([^}]*)\}/)?.[1] ?? '';
  assert.match(menuButtonCss, /opacity:\s*1/);
  assert.match(menuButtonCss, /width:\s*34px/);
  assert.doesNotMatch(menuButtonCss, /opacity:\s*0/);
  // Drawer list scrolls independently and clears the floating bottom nav.
  const listCss = styles.slice(styles.lastIndexOf('.project-list {'));
  assert.match(listCss, /overflow-y:\s*auto/);
  assert.match(listCss, /overscroll-behavior:\s*contain/);
  assert.match(listCss, /padding-bottom:\s*var\(--floating-nav-space\)/);
  assert.match(styles, /\.item-menu \{[^}]*position:\s*fixed/);
  // Sending directly chats in the root/default project.
  await user.type(textbox, '测试');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitForSaved('测试');
  assert.equal(state().activeProjectId, ROOT_PROJECT);
  assert.equal(serverConversations.get(ROOT_CONVERSATION)?.projectId, ROOT_PROJECT);
  assert.equal(serverConversations.get(ROOT_CONVERSATION)?.messages[0].text, '测试');
  assert.equal(postCount, 0);
});

test('dsh 样式统计药丸：会话统计与 Token 用量弹窗、TTFT/TPS 与缓存命中', async () => {
  const now = new Date().toISOString();
  const chat = conversationRecord(ROOT_CONVERSATION);
  chat.messages = [
    {
      id: 'u1',
      role: 'user',
      text: '你好',
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'a1',
      role: 'assistant',
      text: '你好！',
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'u2',
      role: 'user',
      text: '继续',
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'a2',
      role: 'assistant',
      text: '好的',
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
  ];
  serverConversations.set(ROOT_CONVERSATION, chat);
  localStorage.setItem(
    'm-aigent.usage-stats',
    JSON.stringify({
      [ROOT_CONVERSATION]: {
        promptTokens: 1000000,
        completionTokens: 46800,
        totalTokens: 1046800,
        cachedTokens: 960000,
        cacheReported: true,
        lastDurationMs: 2000,
        modelMs: 200000,
        toolMs: 0,
        ttftTotalMs: 13800,
        ttftCount: 2,
        reported: true,
      },
    }),
  );
  const user = await start();
  const sessionPill = await screen.findByRole('button', { name: '会话统计', exact: true });
  // 2 turns, 2 steps, TPS = 46800 / 200s = 234 tok/s.
  assert.match(sessionPill.textContent ?? '', /2 轮 2 步 · 234 tok\/s/);
  const usagePill = screen.getByRole('button', { name: 'Token 用量', exact: true });
  assert.match(usagePill.textContent ?? '', /1M tok · 缓存命中 96%/);
  await user.click(sessionPill);
  const sessionCard = screen.getByRole('dialog', { name: '会话统计详情' });
  assert.match(sessionCard.textContent ?? '', /模型用时\s*3分 20秒/);
  assert.match(sessionCard.textContent ?? '', /工具调用用时\s*0 秒/);
  assert.match(sessionCard.textContent ?? '', /首 token 平均（TTFT）\s*6\.9 秒/);
  assert.match(sessionCard.textContent ?? '', /输出速度（TPS）\s*234 tok\/s/);
  await user.click(usagePill);
  assert.equal(screen.queryByRole('dialog', { name: '会话统计详情' }), null);
  const usageCard = screen.getByRole('dialog', { name: 'Token 用量详情' });
  assert.match(usageCard.textContent ?? '', /Token 用量\s*1,046,800 tok/);
  assert.match(usageCard.textContent ?? '', /缓存命中\s*96%/);
  assert.match(usageCard.textContent ?? '', /未缓存输入\s*40,000 tok/);
  assert.match(usageCard.textContent ?? '', /缓存读取\s*960,000 tok/);
  assert.match(usageCard.textContent ?? '', /输出\s*46,800 tok/);
  // Click outside closes the popover.
  await user.click(screen.getByRole('button', { name: '关闭统计', exact: true }));
  assert.equal(screen.queryByRole('dialog', { name: 'Token 用量详情' }), null);
});

test('顶栏只在对话页：二级栏在对话页，非对话页无顶栏', async () => {
  const user = await start();
  // Chat page: primary topbar plus the secondary AI-status bar
  // (status only: no message count, no branch action).
  const subbar = document.querySelector('.chat-subbar')!;
  assert.ok(subbar);
  assert.equal(subbar.getAttribute('data-ai-status'), 'idle');
  assert.match(subbar.textContent ?? '', /空闲/);
  assert.doesNotMatch(subbar.textContent ?? '', /条消息/);
  assert.equal(
    within(subbar as HTMLElement).queryByRole('button', { name: '分支当前会话', exact: true }),
    null,
  );
  // Right end of the bar: subagent monitor ring (no timer). Idle =
  // plain ring; clicking opens the subagent conversation items.
  const monitor = within(subbar as HTMLElement).getByRole('button', {
    name: /子代理监视器/,
  });
  assert.ok(monitor.querySelector('.subagent-monitor-ring:not(.spinning)'));
  await user.click(monitor);
  const monitorDialog = await screen.findByRole('dialog', { name: '子代理对话' });
  assert.match(monitorDialog.textContent ?? '', /还没有子会话或运行中的子代理/);
  await user.click(monitor);
  assert.equal(screen.queryByRole('dialog', { name: '子代理对话' }), null);
  assert.equal(document.querySelectorAll('header.topbar').length, 1);
  // Other pages open with their own toolbar/sections: no shared
  // topbar and no secondary bar.
  for (const name of ['状态', '工具', '路由', '设置'] as const) {
    await navigate(user, name);
    assert.equal(document.querySelector('header.topbar'), null, `${name} 不应有顶栏`);
    assert.equal(document.querySelector('.chat-subbar'), null, `${name} 不应有二级栏`);
    assert.equal(screen.queryByRole('button', { name: '原型说明', exact: true }), null);
  }
  await navigate(user, '对话');
  assert.equal(document.querySelectorAll('header.topbar').length, 1);
  assert.ok(document.querySelector('.chat-subbar'));
});

test('功能页以页签工具栏或设置分区开场，保留真实状态与操作', async () => {
  const user = await start();
  for (const name of ['状态', '工具', '路由', '设置'] as const) {
    await navigate(user, name);
    const heading = screen.getByRole('heading', { name, level: 1, exact: true });
    assert.ok(heading.classList.contains('sr-only'));
    if (name === '路由') {
      // 路由页直接全幅内嵌 Magpie 原生界面，没有页签工具栏和容器包裹。
      const frame = document.querySelector('iframe.routing-magpie-frame');
      assert.ok(frame);
      assert.equal(frame.getAttribute('src'), '/magpie/');
      assert.equal(screen.queryByRole('tablist', { name: '路由分类' }), null);
      continue;
    }
    const page = heading.closest<HTMLElement>('.page-container')!;
    assert.equal(page.querySelectorAll('h1').length, 1);
    assert.equal(page.querySelector('.page-heading, .tools-banner, .eyebrow'), null);
    assert.doesNotMatch(
      page.textContent ?? '',
      /每件事，都心中有数。|让能力，自然接入。|让合适的模型，有序相遇。|按你的习惯，刚刚好。/,
    );
    const firstContent = Array.from(page.children).find((child) => !child.matches('h1.sr-only'));
    assert.ok(firstContent);
    if (name === '设置') {
      assert.ok(firstContent.matches('section.settings-section'));
      assert.equal(page.querySelector('.settings-section-heading p'), null);
      assert.ok(within(page).getByText('偏好保存在此浏览器', { exact: true }).closest('.badge'));
      continue;
    }
    assert.ok(firstContent.classList.contains('page-toolbar'));
    const tabs = within(page).getByRole('tablist', { name: `${name}分类`, exact: true });
    assert.equal(tabs.closest('.page-toolbar'), firstContent);
    if (name === '工具') {
      // Real backend catalog, no demo entries or add-command forms.
      assert.ok(await within(page).findByText('file_read', { exact: true }));
      assert.ok(within(page).getByText(/真实后端目录/));
      assert.equal(within(page).queryByText(/配置示例|演示已启用|未接入/), null);
      assert.equal(within(page).queryByRole('button', { name: /添加/ }), null);
    } else {
      // 状态页真实数据：默认落在状态页签，定时任务在任务页签（后端
      // 数据，不再有演示数据徽章）。
      await user.click(within(page).getByRole('tab', { name: /^任务/ }));
      assert.ok(await within(page).findByRole('heading', { name: /还没有定时任务|正在生成回复/ }));
      assert.equal(within(page).queryByText('演示数据', { exact: true }), null);
    }
  }
});

test('新建项目弹窗校验名称，服务确认目录后才创建项目对话', async () => {
  const user = await start();
  await user.click(screen.getByRole('button', { name: '新建项目', exact: true }));
  assert.ok(screen.getByRole('heading', { name: '新项目，叫什么名字？' }));
  const input = screen.getByLabelText('项目名称', { exact: true });
  await user.type(input, '../escape');
  await user.click(screen.getByRole('button', { name: '创建项目并开始对话', exact: true }));
  assert.ok(screen.getByRole('alert').textContent?.includes('名称'));
  assert.equal(postCount, 0);
  await user.clear(input);
  await user.type(input, '新的独立项目');
  await user.click(screen.getByRole('button', { name: '创建项目并开始对话', exact: true }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  assert.ok(screen.getByRole('status').textContent?.includes('项目目录已就绪'));
  assert.equal(state().projects.at(-1).directory, '/root/新的独立项目');
  const project = state().projects.find((project: any) => project.id === state().activeProjectId);
  assert.equal(project.name, '新的独立项目');
  assert.equal(project.conversations.length, 1);
  assert.equal(project.directoryStatus, 'ready');
  assert.equal(sessionStorage.getItem('m-aigent.project-create.v1'), null);
});

test('同名项目采用不同路径，切换项目后消息各自保留', async () => {
  const user = await start();
  await user.click(screen.getByRole('button', { name: '新建项目', exact: true }));
  serverProjects.push({
    id: 'existing',
    name: '我的专属助手',
    directory: '/root/我的专属助手',
    directoryStatus: 'ready',
    createdAt: new Date().toISOString(),
  });
  await user.type(screen.getByLabelText('项目名称', { exact: true }), '我的专属助手');
  await user.click(screen.getByRole('button', { name: '创建项目并开始对话', exact: true }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  assert.equal(state().projects.at(-1).directory, '/root/我的专属助手-2');
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '新项目的记录');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitForSaved('新项目的记录');
  await user.click(screen.getByRole('button', { name: '日常灵感', exact: true }));
  assert.equal(
    screen.queryByText('新项目的记录', { exact: true, selector: '.message-content p' }),
    null,
  );
  const project = state().projects.at(-1);
  assert.equal(project.conversations[0].messages[0].text, '新项目的记录');
  assert.equal(
    serverConversations.get(project.conversations[0].id)?.messages[0].text,
    '新项目的记录',
  );
});

test('存储回执明确没有调用 AI，HTML 作为文本展示且刷新恢复', async () => {
  const user = await start();
  const text = '<script>alert(1)</script> 只是文本';
  await sendMessage(user, text);
  await waitForSaved(text);
  assert.ok(screen.getByText(/尚未调用 AI、读取附件或启动任务/));
  assert.ok(screen.getByText('存储回执', { exact: true }));
  assert.equal(document.querySelectorAll('.messages script').length, 0);
  assert.equal(rootConversation().messages.length, 2);
  assert.equal(rootConversation().title, text.slice(0, 15));
  assert.equal(rootConversation().messages[1].kind, 'receipt');
  cleanup();
  await start();
  await waitForSaved(text);
  assert.equal(localConversation(ROOT_CONVERSATION).storage, 'server');
  assert.equal(messagePosts.length, 1);
});

test('清空浏览器缓存后从服务端恢复同一对话和消息，不重新发送', async () => {
  const user = await start();
  await sendMessage(user, '跨浏览器继续这条服务端记录');
  await waitForSaved('跨浏览器继续这条服务端记录');
  const saved = structuredClone(rootConversation());
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  const again = await start();
  await again.click(await screen.findByRole('button', { name: '测试项目', exact: true }));
  await waitForSaved('跨浏览器继续这条服务端记录');
  assert.equal(state().activeConversationId, saved.id);
  assert.equal(localConversation().storage, 'server');
  assert.deepEqual(rootConversation(), saved);
  assert.equal(messagePosts.length, 1);
  assert.equal(importPosts.length, 0);
  assert.equal(screen.getAllByText('存储回执', { exact: true }).length, 1);
});

test('发送中只显示待发送消息，响应完成后显示小字保存状态与存储回执', async () => {
  const user = await start();
  const gate = deferResponse();
  deferredMessageResponse = gate;
  try {
    await sendMessage(user, '等服务端确认后才显示保存');
    await waitFor(() => assert.equal(messagePosts.length, 1));
    assert.ok(screen.getByText('发送中…', { exact: true }));
    assert.equal(screen.queryByText('服务端已保存', { exact: true }), null);
    assert.equal(screen.queryByText('存储回执', { exact: true }), null);
    assert.equal(outbox().length, 1);
    assert.equal(outbox()[0].id, messagePosts[0].id);
    await act(async () => gate.resolve());
    await waitForSaved('等服务端确认后才显示保存');
    assert.ok(screen.getByText('存储回执', { exact: true }));
    assert.equal(screen.queryByText('发送中…', { exact: true }), null);
    assert.equal(outbox().length, 0);
    assert.equal(rootConversation().messages.length, 2);
  } finally {
    gate.resolve();
    deferredMessageResponse = null;
  }
});

test('发送响应丢失后刷新按 outbox 同 ID 核对，服务端不会重复保存', async () => {
  let user = await start();
  loseMessageResponse = true;
  await sendMessage(user, '响应丢失但已保存');
  await waitFor(() => assert.ok(screen.getByText('发送结果待核对', { exact: true })));
  // Settled-but-unconfirmed is not "AI working": no pause button and
  // the composer is back to idle (2.7.15: failed outbox kept
  // 正在思考 + 暂停 up forever and pause stopped nothing).
  assert.equal(screen.queryByRole('button', { name: '停止生成', exact: true }), null);
  assert.notEqual(
    screen.getByLabelText('消息内容').getAttribute('placeholder'),
    'AI 干活中，可追加纠偏…',
  );
  assert.equal(rootConversation().messages.length, 2);
  assert.equal(messagePosts.length, 1);
  const messageId = messagePosts[0].id;
  assert.equal(outbox()[0].id, messageId);
  assert.equal(screen.queryByText('服务端已保存', { exact: true }), null);
  cleanup();
  apiOffline = true;
  user = await start();
  await waitFor(() => assert.ok(screen.getByText('发送结果待核对', { exact: true })));
  assert.equal(outbox()[0].id, messageId);
  assert.ok(screen.getByText('响应丢失但已保存', { exact: true, selector: '.message-content p' }));
  apiOffline = false;
  await user.click(screen.getByRole('button', { name: '核对并重试消息', exact: true }));
  await waitForSaved('响应丢失但已保存');
  assert.ok(conversationInspects > 0);
  assert.ok(messagePosts.every(({ id }) => id === messageId));
  assert.equal(rootConversation().messages.filter(({ role }) => role === 'user').length, 1);
  assert.equal(rootConversation().messages.filter(({ kind }) => kind === 'receipt').length, 1);
  assert.equal(
    screen.getAllByText('响应丢失但已保存', { exact: true, selector: '.message-content p' }).length,
    1,
  );
  assert.equal(outbox().length, 0);
});

test('明确发送失败保留消息与错误提示，重试沿用同 ID 并保存一次', async () => {
  const user = await start();
  failMessageRequest = true;
  await sendMessage(user, '明确失败后再次发送');
  await waitFor(() => assert.ok(screen.getByText('发送失败', { exact: true })));
  assert.ok(screen.getByText('消息校验失败（测试）', { exact: true }));
  assert.equal(rootConversation().messages.length, 0);
  assert.equal(outbox().length, 1);
  const messageId = outbox()[0].id;
  assert.equal(messagePosts[0].id, messageId);
  assert.equal(screen.queryByText('存储回执', { exact: true }), null);
  await user.click(screen.getByRole('button', { name: '核对并重试消息', exact: true }));
  await waitForSaved('明确失败后再次发送');
  assert.deepEqual(
    messagePosts.map(({ id }) => id),
    [messageId, messageId],
  );
  assert.equal(rootConversation().messages.length, 2);
  assert.equal(outbox().length, 0);
  assert.equal(screen.queryByText('发送失败', { exact: true }), null);
});

test('项目内新建会话 API 失败保留原会话，未确认前不切换或假报创建成功', async () => {
  const user = await start();
  await ensureChatProject(user);
  const previous = state();
  const postsBefore = conversationPosts.length;
  failConversationCreate = true;
  await user.click(screen.getByRole('button', { name: '新建会话', exact: true }));
  await waitFor(() =>
    assert.ok(screen.getByRole('status').textContent?.includes('会话服务暂时离线')),
  );
  assert.equal(conversationPosts.length, postsBefore + 1);
  assert.equal(state().activeProjectId, previous.activeProjectId);
  assert.equal(state().activeConversationId, previous.activeConversationId);
  const project = state().projects.find((item: any) => item.id === previous.activeProjectId);
  assert.equal(
    project.conversations.length,
    previous.projects.find((item: any) => item.id === previous.activeProjectId).conversations
      .length,
  );
  assert.equal(screen.queryByText(/已在项目.*新建会话/), null);
});

test('新建会话与快捷键都留在当前项目，不回到 root', async () => {
  const user = await start();
  await ensureChatProject(user);
  const projectId = state().activeProjectId;
  await user.click(screen.getByRole('button', { name: '新建会话', exact: true }));
  await waitFor(() =>
    assert.equal(
      state().projects.find((project: any) => project.id === projectId).conversations.length,
      2,
    ),
  );
  assert.equal(state().activeProjectId, projectId);
  assert.equal(state().projects[0].conversations.length, 1);
  await act(async () => fireEvent.keyDown(window, { key: 'j', ctrlKey: true }));
  await waitFor(() =>
    assert.equal(
      state().projects.find((project: any) => project.id === projectId).conversations.length,
      3,
    ),
  );
  assert.equal(state().activeProjectId, projectId);
  assert.ok(conversationPosts.every(({ projectId: owner }) => owner === projectId));
});

test('无项目时直接发送就在 root 项目创建对话，创建项目只是可选入口', async () => {
  const user = await start();
  assert.equal(screen.queryByText(/先创建.*项目再聊天|先选择一个项目再聊天/), null);
  const textbox = screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement;
  assert.equal(textbox.disabled, false);
  await user.type(textbox, '测试');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitForSaved('测试');
  assert.equal(state().activeProjectId, ROOT_PROJECT);
  assert.equal(messagePosts.length, 1);
  assert.equal(messagePosts[0].conversationId, ROOT_CONVERSATION);
  assert.equal(postCount, 0);
  // New conversation also stays in root without forcing a project.
  await user.click(screen.getByRole('button', { name: '新建会话', exact: true }));
  await waitFor(() =>
    assert.equal(
      state().projects.find((project: any) => project.id === ROOT_PROJECT).conversations.length,
      2,
    ),
  );
  assert.equal(state().activeProjectId, ROOT_PROJECT);
  assert.ok(conversationPosts.some(({ projectId }) => projectId === ROOT_PROJECT));
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '第二段');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitForSaved('第二段');
  assert.equal(postCount, 0);
});

test('侧栏切换项目恢复已有对话而不另建', async () => {
  const user = await start();
  await user.click(screen.getByRole('button', { name: '新建项目', exact: true }));
  await user.type(screen.getByLabelText('项目名称', { exact: true }), '继续测试');
  await user.click(screen.getByRole('button', { name: '创建项目并开始对话', exact: true }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  const projectId = state().activeProjectId;
  const conversationId = state().activeConversationId;
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '接上这段记录');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitForSaved('接上这段记录');
  const sidebar = screen.getByRole('complementary', { name: '工作空间导航' });
  await user.click(within(sidebar).getByRole('button', { name: '默认对话', exact: true }));
  await waitFor(() => assert.equal(state().activeProjectId, ROOT_PROJECT));
  await user.click(within(sidebar).getByRole('button', { name: '继续测试', exact: true }));
  assert.equal(state().activeProjectId, projectId);
  assert.equal(state().activeConversationId, conversationId);
  assert.equal(
    state().projects.find((project: any) => project.id === projectId).conversations.length,
    1,
  );
  assert.ok(screen.getByText('接上这段记录', { exact: true, selector: '.message-content p' }));
  assert.equal(postCount, 1);
});

test('目录缺失的项目在侧栏仍可打开会话，不悄悄重建目录', async () => {
  serverProjects.push({
    id: 'missing-project',
    name: '待检查目录',
    directory: '/root/待检查目录',
    createdAt: new Date().toISOString(),
    directoryStatus: 'missing',
  });
  const user = await start();
  const sidebar = screen.getByRole('complementary', { name: '工作空间导航' });
  await user.click(within(sidebar).getByRole('button', { name: '待检查目录', exact: true }));
  await waitFor(() => assert.equal(state().activeProjectId, 'missing-project'));
  assert.ok(screen.getByText('目录已缺失 · 继续前需检查', { exact: true }));
  assert.equal(postCount, 0);
});

test('创建响应丢失后跨刷新按操作编号核对，只有一次创建请求', async () => {
  let user = await start();
  await user.click(screen.getByRole('button', { name: '新建项目', exact: true }));
  await user.type(screen.getByLabelText('项目名称', { exact: true }), '结果核对');
  loseCreateResponse = true;
  await user.click(screen.getByRole('button', { name: '创建项目并开始对话', exact: true }));
  assert.ok(screen.getByRole('alert').textContent?.includes('连接中断'));
  assert.equal(serverProjects.length, 1);
  assert.equal(postCount, 1);
  const pending = sessionStorage.getItem('m-aigent.project-create.v1');
  assert.ok(pending);
  cleanup();
  user = await start();
  await user.click(screen.getByRole('button', { name: '新建项目', exact: true }));
  assert.equal(
    (screen.getByLabelText('项目名称', { exact: true }) as HTMLInputElement).value,
    '结果核对',
  );
  await user.click(screen.getByRole('button', { name: '核对并继续', exact: true }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  assert.equal(postCount, 1);
  assert.equal(inspectCount, 1);
  assert.equal(serverProjects.length, 1);
  assert.equal(state().projects.filter((project: any) => project.kind === 'project').length, 1);
  assert.equal(sessionStorage.getItem('m-aigent.project-create.v1'), null);
});

test('目录成功但默认会话失败保留项目操作，刷新后沿原编号恢复且不重复创建', async () => {
  let user = await start();
  const previousProjectId = state().activeProjectId;
  const previousConversationId = state().activeConversationId;
  await user.click(screen.getByRole('button', { name: '新建项目', exact: true }));
  await user.type(screen.getByLabelText('项目名称', { exact: true }), '目录成功会话待恢复');
  failConversationCreate = true;
  await user.click(screen.getByRole('button', { name: '创建项目并开始对话', exact: true }));
  await waitFor(() =>
    assert.ok(
      within(screen.getByRole('dialog'))
        .getByRole('alert')
        .textContent?.includes('会话服务暂时离线'),
    ),
  );
  assert.equal(serverProjects.length, 1);
  assert.equal(postCount, 1);
  const project = serverProjects[0];
  const expectedConversationId = `conversation-${project.id}-first`;
  const pending = sessionStorage.getItem('m-aigent.project-create.v1');
  assert.ok(pending);
  const attempt = JSON.parse(pending);
  assert.equal(attempt.name, '目录成功会话待恢复');
  assert.equal(operations.get(attempt.operationId)?.id, project.id);
  const nameInput = screen.getByLabelText('项目名称', { exact: true }) as HTMLInputElement;
  assert.equal(nameInput.value, attempt.name);
  assert.equal(nameInput.disabled, true);
  assert.ok(screen.getByRole('button', { name: '核对并继续', exact: true }));
  assert.equal(state().activeProjectId, previousProjectId);
  assert.equal(state().activeConversationId, previousConversationId);
  assert.equal(serverConversations.has(expectedConversationId), false);
  assert.equal(screen.queryByRole('status'), null);
  assert.ok(conversationPosts.length > 0);
  assert.ok(
    conversationPosts.every(
      ({ id, projectId }) => id === expectedConversationId && projectId === project.id,
    ),
  );
  cleanup();
  user = await start();
  await user.click(screen.getByRole('button', { name: '新建项目', exact: true }));
  assert.equal(sessionStorage.getItem('m-aigent.project-create.v1'), pending);
  assert.equal(
    (screen.getByLabelText('项目名称', { exact: true }) as HTMLInputElement).value,
    attempt.name,
  );
  assert.equal(state().activeProjectId, previousProjectId);
  assert.equal(state().activeConversationId, previousConversationId);
  failConversationCreate = false;
  await user.click(screen.getByRole('button', { name: '核对并继续', exact: true }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  assert.equal(postCount, 1);
  assert.equal(inspectCount, 1);
  assert.equal(operations.size, 1);
  assert.equal(operations.get(attempt.operationId)?.id, project.id);
  assert.equal(serverProjects.length, 1);
  assert.equal(state().activeProjectId, project.id);
  assert.equal(state().activeConversationId, expectedConversationId);
  assert.deepEqual(
    [...serverConversations.values()]
      .filter(({ projectId }) => projectId === project.id)
      .map(({ id }) => id),
    [expectedConversationId],
  );
  assert.ok(
    conversationPosts.every(
      ({ id, projectId }) => id === expectedConversationId && projectId === project.id,
    ),
  );
  const restored = state().projects.find((item: any) => item.id === project.id);
  assert.equal(restored.conversations.length, 1);
  assert.equal(restored.conversations[0].storage, 'server');
  assert.equal(sessionStorage.getItem('m-aigent.project-create.v1'), null);
  assert.ok(screen.getByRole('status').textContent?.includes('项目目录已就绪'));
});

test('服务离线既不生成成功项目，也不在 root 新建会话', async () => {
  apiOffline = true;
  const user = await start();
  const count = state().projects.length;
  const conversationId = state().activeConversationId;
  const rootCount = state().projects[0].conversations.length;
  await user.click(screen.getByRole('button', { name: '新建项目', exact: true }));
  await user.type(screen.getByLabelText('项目名称', { exact: true }), '离线测试');
  await user.click(screen.getByRole('button', { name: '创建项目并开始对话', exact: true }));
  assert.ok(screen.getByRole('alert').textContent?.includes('连接中断'));
  assert.equal(state().projects.length, count);
  assert.equal(postCount, 0);
  await user.click(screen.getByRole('button', { name: '稍后再说', exact: true }));
  assert.equal(screen.queryByRole('button', { name: '在 root 目录新建会话', exact: true }), null);
  assert.equal(
    (screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement).disabled,
    true,
  );
  assert.equal(state().activeConversationId, conversationId);
  assert.equal(state().projects[0].conversations.length, rootCount);
  assert.equal(state().projects[0].directoryStatus, 'unverified');
  assert.equal(serverConversations.size, 1);
});

test('旧缓存迁移保留原会话并补 root；服务端目录跨浏览器记录恢复', async () => {
  await start();
  const old = state();
  old.projects = old.projects.filter((project: any) => project.id !== 'root-workspace');
  old.activeProjectId = 'personal-agent';
  old.activeConversationId = 'first-chat';
  for (const project of old.projects) for (const chat of project.conversations) delete chat.storage;
  old.projects[0].conversations[0].messages.push({
    id: 'old-message',
    role: 'user',
    text: '原有消息',
  });
  cleanup();
  localStorage.setItem(KEY, JSON.stringify(old));
  serverProjects.push({
    id: 'persisted-project',
    name: '已登记项目',
    directory: '/root/已登记项目',
    createdAt: new Date().toISOString(),
    directoryStatus: 'ready',
  });
  await start();
  assert.ok(screen.getByText('原有消息', { exact: true }));
  assert.equal(state().activeProjectId, 'personal-agent');
  assert.equal(state().projects[0].id, 'root-workspace');
  assert.equal(importPosts.length, 0);
  assert.equal(rootConversation().messages.length, 0);
  assert.equal(
    (screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement).disabled,
    true,
  );
  assert.equal(
    state().projects.find((project: any) => project.id === 'persisted-project').directoryStatus,
    'ready',
  );
  cleanup();
  localStorage.clear();
  await start();
  assert.equal(
    state().projects.find((project: any) => project.id === 'persisted-project').directory,
    '/root/已登记项目',
  );
});

test('旧对话仅在明确确认后迁移，示例与未登记项目映射 root 并保留 archive', async () => {
  await start();
  const old = state();
  cleanup();
  for (const project of old.projects) for (const chat of project.conversations) delete chat.storage;
  old.activeProjectId = 'personal-agent';
  old.activeConversationId = 'first-chat';
  old.projects.find((project: any) => project.id === 'personal-agent').conversations[0].messages = [
    { id: 'legacy-user', role: 'user', text: '旧浏览器里的想法', attachments: ['旧资料.txt'] },
    { id: 'legacy-assistant', role: 'assistant', text: '这是以前的本地原型回执' },
  ];
  old.projects.push(
    {
      id: 'unregistered-project',
      name: '未登记的旧项目',
      directory: '/root/从未创建的目录',
      kind: 'project',
      directoryStatus: 'ready',
      color: 'amber',
      favorite: false,
      conversations: [
        {
          id: 'orphan-chat',
          title: '待迁移的独立记录',
          messages: [{ id: 'orphan-message', role: 'user', text: '原项目已不在登记册里' }],
        },
      ],
    },
    {
      id: 'registered-project',
      name: '真实登记项目',
      directory: '/root/真实登记项目',
      kind: 'project',
      directoryStatus: 'ready',
      color: 'teal',
      favorite: false,
      conversations: [
        {
          id: 'registered-legacy-chat',
          title: '真实项目的旧消息',
          messages: [{ id: 'registered-legacy-message', role: 'user', text: '保留真实项目归属' }],
        },
      ],
    },
  );
  serverProjects.push({
    id: 'registered-project',
    name: '真实登记项目',
    directory: '/root/真实登记项目',
    directoryStatus: 'ready',
    createdAt: new Date().toISOString(),
  });
  const original = JSON.stringify(old);
  localStorage.setItem(KEY, original);
  const user = await start();
  assert.ok(screen.getByText('旧浏览器里的想法', { exact: true, selector: '.message-content p' }));
  assert.equal(
    (screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement).disabled,
    true,
  );
  assert.equal(importPosts.length, 0);
  assert.equal(rootConversation().messages.length, 0);
  const archive = JSON.parse(localStorage.getItem(LEGACY_KEY)!);
  assert.equal(archive.original, original);
  assert.ok(archive.migrationId);
  assert.equal(document.querySelector('.migration-notice, .legacy-chat-note'), null);
  assert.equal(screen.queryByRole('button', { name: '查看迁移', exact: true }), null);
  await user.click(screen.getByRole('button', { name: '在设置中管理旧会话', exact: true }));
  assert.equal(importPosts.length, 0);
  assert.equal(JSON.parse(localStorage.getItem(LEGACY_KEY)!).original, original);
  await user.click(screen.getByRole('button', { name: '迁移旧对话', exact: true }));
  assert.ok(screen.getByRole('heading', { name: '迁移旧对话到服务端？', exact: true }));
  assert.equal(importPosts.length, 0);
  await user.keyboard('{Escape}');
  assert.equal(screen.queryByRole('dialog'), null);
  assert.equal(importPosts.length, 0);
  await user.click(screen.getByRole('button', { name: '迁移旧对话', exact: true }));
  await user.click(screen.getByRole('button', { name: '确认迁移', exact: true }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  assert.equal(importPosts.length, 1);
  const payload = importPosts[0];
  assert.equal(payload.migrationId, archive.migrationId);
  assert.equal(payload.conversations.length, 3);
  const byText = (text: string) =>
    payload.conversations.find((chat: any) =>
      chat.messages.some((message: any) => message.text === text),
    );
  const sample = byText('旧浏览器里的想法');
  const orphan = byText('原项目已不在登记册里');
  const registered = byText('保留真实项目归属');
  assert.equal(sample.projectId, ROOT_PROJECT);
  assert.equal(orphan.projectId, ROOT_PROJECT);
  assert.equal(registered.projectId, 'registered-project');
  assert.ok(JSON.stringify(sample).includes('我的专属助手'));
  assert.ok(JSON.stringify(orphan).includes('未登记的旧项目'));
  assert.deepEqual(sample.messages[0].attachments, ['旧资料.txt']);
  assert.equal(serverConversations.get(sample.id)?.messages[1].kind, 'legacy');
  assert.equal(postCount, 0);
  assert.equal(serverProjects.length, 1);
  assert.equal(JSON.parse(localStorage.getItem(LEGACY_KEY)!).original, original);
  await navigate(user, /^对话/);
  const sidebar = screen.getByRole('complementary', { name: '工作空间导航' });
  await user.click(within(sidebar).getByRole('button', { name: '默认对话', exact: true }));
  await user.click(within(sidebar).getByRole('button', { name: sample.title, exact: true }));
  assert.ok(screen.getByText('旧版记录', { exact: true }));
  assert.equal(screen.queryByText('存储回执', { exact: true }), null);
  await waitForSaved('旧浏览器里的想法');
  assert.equal(localConversation(sample.id).storage, 'server');
  const savedCount = serverConversations.size;
  cleanup();
  localStorage.setItem(KEY, original);
  const again = await start();
  await navigate(again, '设置');
  await again.click(screen.getByRole('button', { name: '迁移旧对话', exact: true }));
  await again.click(screen.getByRole('button', { name: '确认迁移', exact: true }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  assert.equal(JSON.parse(localStorage.getItem(LEGACY_KEY)!).original, original);
  assert.equal(serverConversations.size, savedCount);
  assert.equal(importPosts.length, 2);
  assert.deepEqual(importPosts[1], payload);
  assert.equal(serverConversations.get(sample.id)?.messages.length, 2);
  assert.equal(serverConversations.get(orphan.id)?.messages.length, 1);
});

test('旧记录备份写入失败时原缓存逐字保留且不迁移，恢复写入后重新挂载可继续迁移', async (context) => {
  await start();
  const old = state();
  cleanup();
  for (const project of old.projects) for (const chat of project.conversations) delete chat.storage;
  old.activeProjectId = 'personal-agent';
  old.activeConversationId = 'first-chat';
  old.projects.find((project: any) => project.id === 'personal-agent').conversations[0].messages = [
    { id: 'backup-protected-message', role: 'user', text: '备份失败时也要保留这条原文' },
  ];
  const original = `${JSON.stringify(old, null, 2)}\n`;
  localStorage.setItem(KEY, original);
  const storagePrototype = dom.window.Storage.prototype;
  const originalSetItem = storagePrototype.setItem;
  const backupError = '旧对话备份写入失败（测试）';
  let backupWrites = 0;
  const blockedSetItem = context.mock.method(
    storagePrototype,
    'setItem',
    function (this: Storage, key: string, value: string) {
      if (this === localStorage && key === LEGACY_KEY) {
        backupWrites++;
        throw new dom.window.DOMException(backupError, 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, value);
    },
  );
  const user = await start();
  await waitFor(() =>
    assert.ok(screen.getByText(backupError, { exact: true }).closest('[role="alert"]')),
  );
  assert.ok(backupWrites > 0);
  assert.equal(localStorage.getItem(KEY), original);
  assert.equal(localStorage.getItem(LEGACY_KEY), null);
  assert.equal(importPosts.length, 0);
  assert.ok(
    screen.getByText('备份失败时也要保留这条原文', { exact: true, selector: '.message-content p' }),
  );
  await navigate(user, '设置');
  const exportUrls = context.mock.method(URL, 'createObjectURL', () => 'blob:legacy-backup-test');
  const download = context.mock.method(dom.window.HTMLAnchorElement.prototype, 'click', () => {});
  await user.click(screen.getByRole('button', { name: '导出数据', exact: true }));
  assert.equal(download.mock.callCount(), 1);
  assert.equal(exportUrls.mock.callCount(), 1);
  const exported = JSON.parse(await (exportUrls.mock.calls[0].arguments[0] as Blob).text());
  assert.equal(exported.browserCacheOriginal, original);
  assert.equal(exported.legacyArchive, null);
  assert.equal(localStorage.getItem(KEY), original);
  await user.click(screen.getByRole('button', { name: '迁移旧对话', exact: true }));
  await user.click(screen.getByRole('button', { name: '确认迁移', exact: true }));
  await waitFor(() => assert.ok(screen.getByRole('status').textContent?.includes('迁移未确认')));
  assert.ok(backupWrites >= 2);
  assert.equal(localStorage.getItem(KEY), original);
  assert.equal(localStorage.getItem(LEGACY_KEY), null);
  assert.equal(importPosts.length, 0);
  assert.equal(rootConversation().messages.length, 0);
  cleanup();
  blockedSetItem.mock.restore();
  const recovered = await start();
  const archive = JSON.parse(localStorage.getItem(LEGACY_KEY)!);
  assert.equal(archive.original, original);
  assert.ok(archive.migrationId);
  assert.equal(screen.queryByText(backupError, { exact: true }), null);
  await navigate(recovered, '设置');
  assert.ok(screen.getByText('1 段待迁移', { exact: true }));
  assert.equal(
    (screen.getByRole('button', { name: '迁移旧对话', exact: true }) as HTMLButtonElement).disabled,
    false,
  );
  assert.equal(importPosts.length, 0);
  assert.equal(JSON.parse(localStorage.getItem(LEGACY_KEY)!).original, original);
});

test('本地示例保持可查看但禁止发送，不会假冒已接入的服务端会话', async () => {
  const user = await start();
  assert.equal(importPosts.length, 0);
  assert.equal(localStorage.getItem(LEGACY_KEY), null);
  await user.click(screen.getByRole('button', { name: '日常灵感', exact: true }));
  assert.ok(screen.getAllByRole('heading', { name: '日常灵感', exact: true }).length >= 1);
  assert.notEqual(localConversation().storage, 'server');
  assert.equal(
    (screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement).disabled,
    true,
  );
  assert.equal(
    (screen.getByRole('button', { name: '发送消息', exact: true }) as HTMLButtonElement).disabled,
    true,
  );
  assert.equal(document.querySelector('.migration-notice, .legacy-chat-note'), null);
  assert.equal(screen.queryByRole('button', { name: '查看迁移', exact: true }), null);
  const manage = screen.getByRole('button', { name: '在设置中管理旧会话', exact: true });
  assert.equal(manage.textContent, '只读记录');
  assert.ok(manage.getAttribute('title')?.includes('迁移后继续发送'));
  assert.equal(screen.queryByText('服务端已保存', { exact: true }), null);
  assert.equal(messagePosts.length, 0);
  assert.equal(conversationPosts.length, 0);
  assert.equal(importPosts.length, 0);
  await user.click(manage);
  assert.ok(
    screen
      .getByRole('heading', { name: '设置', level: 1, exact: true })
      .classList.contains('sr-only'),
  );
  assert.ok(screen.getByRole('button', { name: '迁移旧对话', exact: true }));
  assert.equal(importPosts.length, 0);
});

test('设置根目录为服务端只读实际值，重置不删除已登记项目或服务端消息', async () => {
  serverProjects.push({
    id: 'persisted',
    name: '保留项目',
    directory: '/root/保留项目',
    createdAt: new Date().toISOString(),
    directoryStatus: 'ready',
  });
  const user = await start();
  await sendMessage(user, '重置以后仍在服务端');
  await waitForSaved('重置以后仍在服务端');
  const savedMessages = structuredClone(rootConversation().messages);
  await navigate(user, '设置');
  const input = screen.getByRole('textbox', { name: '默认工作根目录' }) as HTMLInputElement;
  assert.equal(input.value, '/root');
  assert.equal(input.readOnly, true);
  await user.click(screen.getByRole('button', { name: '重置演示', exact: true }));
  await user.click(screen.getByRole('button', { name: '确认重置演示', exact: true }));
  assert.equal(serverProjects.length, 2);
  assert.ok(state().projects.find((project: any) => project.id === 'persisted'));
  assert.deepEqual(rootConversation().messages, savedMessages);
  await navigate(user, /^对话/);
  await waitForSaved('重置以后仍在服务端');
  cleanup();
  localStorage.clear();
  const again = await start();
  await again.click(await screen.findByRole('button', { name: '测试项目', exact: true }));
  await waitForSaved('重置以后仍在服务端');
  assert.equal(messagePosts.length, 1);
});

test('状态页四页签真实数据：状态拓扑、任务两卡片、设备本机与自有桥', async () => {
  const subagentNow = Date.now();
  subagentsState = [
    {
      id: 'subagent-1',
      label: '调研娃',
      task: '调研某件事并汇报',
      status: 'running',
      parentConversationId: 'root-first-chat',
      projectId: 'root-workspace',
      conversationId: 'subagent-conv-1',
      model: 'fake/fake-model-1',
      permissionMode: 'workspace',
      result: null,
      error: null,
      // Started 5 minutes ago, last activity 3 minutes ago: the card
      // shows 已运行/上次活动 and the 安静中 badge (2.9.8), not failure.
      startedAt: new Date(subagentNow - 5 * 60_000).toISOString(),
      endedAt: null,
      lastActivityAt: new Date(subagentNow - 3 * 60_000).toISOString(),
      durationMs: 5 * 60_000,
    },
    {
      id: 'subagent-2',
      label: '收尾娃',
      kind: 'session',
      task: '已经干完的活',
      status: 'completed',
      parentConversationId: 'root-first-chat',
      projectId: 'root-workspace',
      conversationId: null,
      model: 'fake/fake-model-1',
      permissionMode: 'workspace',
      result: '干完了',
      error: null,
      startedAt: new Date(subagentNow - 10 * 60_000).toISOString(),
      endedAt: new Date(subagentNow - 8 * 60_000).toISOString(),
      lastActivityAt: new Date(subagentNow - 8 * 60_000).toISOString(),
      durationMs: 125_000,
    },
  ];
  const user = await start();
  await navigate(user, '状态');
  assert.equal(
    within(screen.getByRole('tablist', { name: '状态分类' })).getAllByRole('tab').length,
    4,
  );
  // Topology view (3.1.2) lives on the 状态 tab: parent node + child nodes with status
  // colors/legend, click node enters its conversation, 详情 selects
  // the detail card (elapsed/last-activity/安静中/duration live there).
  assert.match(document.body.textContent ?? '', /子会话与运行中子代理（运行中 1\/3，子会话最多 3 并发，深度上限 1）/);
  assert.ok(screen.getByRole('button', { name: /主对话 .*点击进入/ }));
  assert.ok(screen.getByRole('button', { name: /子代理 调研娃，运行中，点击进入子会话/ }));
  assert.ok(screen.getByRole('button', { name: /子会话 收尾娃，已完成，点击进入子会话/ }));
  assert.equal(document.querySelectorAll('.topology-edges path').length, 2);
  assert.ok(document.querySelector('.topology-edge-flow'));
  assert.match(document.body.textContent ?? '', /已运行 5:0\d/);
  assert.match(document.body.textContent ?? '', /上次活动 3 分钟前/);
  assert.ok(screen.getByText('安静中', { exact: true }));
  await user.click(screen.getByRole('button', { name: '收尾娃 详情', exact: true }));
  assert.match(document.body.textContent ?? '', /结束 /);
  assert.match(document.body.textContent ?? '', /耗时 2:05/);
  await user.click(screen.getByRole('button', { name: '调研娃 详情', exact: true }));
  assert.doesNotMatch(document.body.textContent ?? '', /subagent_spawn/);
  assert.ok(screen.getByRole('button', { name: /查看子会话/ }));
  assert.equal(screen.getAllByRole('button', { name: /查看主会话/ }).length, 1);
  await user.click(screen.getByRole('button', { name: /停止/ }));
  // 3.7.2: a stopped one-shot subagent leaves the topology
  // (discarded, no finished node pile-up); the idle session stays.
  await waitFor(() =>
    assert.equal(screen.queryByRole('button', { name: /子代理 调研娃/ }), null),
  );
  assert.ok(screen.getByRole('button', { name: /子会话 收尾娃，已完成/ }));
  assert.match(document.body.textContent ?? '', /当前授权档位：/);
  assert.ok(screen.getByRole('button', { name: '去设置修改', exact: true }));
  // 任务 tab (3.1.3): two cards — current-conversation tasks and
  // project goals tracking — plus scheduled tasks below.
  await user.click(screen.getByRole('tab', { name: /^任务/ }));
  assert.ok(screen.getByRole('heading', { name: '任务', exact: true }));
  assert.ok(screen.getByRole('heading', { name: '目标', exact: true }));
  assert.match(document.body.textContent ?? '', /追踪/);
  assert.ok(await screen.findByText('还没有定时任务', { exact: true }));
  assert.match(document.body.textContent ?? '', /调度器运行中/);
  assert.ok(screen.getByRole('button', { name: /新建定时任务/ }));
  assert.equal(screen.queryByRole('button', { name: /演示/ }), null);
  await user.type(screen.getByLabelText('新任务内容', { exact: true }), '排队干这件事');
  await user.click(screen.getByRole('tab', { name: '排队执行', exact: true }));
  await user.click(screen.getByRole('button', { name: /添加任务/ }));
  assert.ok(await screen.findByText('排队干这件事', { exact: true }));
  assert.ok(screen.getByText('排队中', { exact: true }));
  await user.click(screen.getByRole('button', { name: /新目标/ }));
  await user.type(screen.getByLabelText('目标标题', { exact: true }), '项目长期大目标');
  await user.type(screen.getByLabelText('目标说明', { exact: true }), '待完成说明');
  await user.click(screen.getByRole('button', { name: /保存目标/ }));
  assert.ok(await screen.findByText('项目长期大目标', { exact: true }));
  await user.click(screen.getByRole('button', { name: /完成目标 项目长期大目标/ }));
  await waitFor(() => assert.equal(boardGoalsState[0].status, 'done'));
  await user.click(screen.getByRole('tab', { name: '设备', exact: true }));
  assert.ok(screen.getByText('本机运行中', { exact: true }));
  assert.ok(screen.getByRole('heading', { name: '自有桥', exact: true }));
  assert.ok(screen.getByRole('button', { name: '拉起服务' }));
  assert.ok(screen.getByRole('button', { name: '开启守护' }));
  assert.equal(screen.queryByRole('heading', { name: /设备桥（过渡）/ }), null);
});

test('定时任务：新建、立即运行、暂停、删除都在状态页任务页签完成', async () => {
  const user = await start();
  await navigate(user, '状态');
  await user.click(screen.getByRole('tab', { name: /^任务/ }));
  await user.click(await screen.findByRole('button', { name: /新建定时任务/ }));
  await user.type(screen.getByLabelText('任务名称', { exact: true }), '每日签到');
  await user.type(screen.getByLabelText('任务提示词', { exact: true }), '签到并汇报余额');
  // Default tier is workspace; choosing full must show the warning.
  const permission = screen.getByLabelText('授权档位', { exact: true }) as HTMLSelectElement;
  assert.equal(permission.value, 'workspace');
  await user.selectOptions(permission, 'full');
  assert.match(document.body.textContent ?? '', /警告：完全权限/);
  await user.selectOptions(permission, 'workspace');
  await user.click(screen.getByRole('button', { name: '保存', exact: true }));
  assert.ok(await screen.findByRole('heading', { name: '每日签到', exact: true }));
  assert.match(document.body.textContent ?? '', /每天 09:00/);
  assert.match(document.body.textContent ?? '', /下次/);
  await user.click(screen.getByRole('button', { name: /立即运行/ }));
  assert.ok(await screen.findByRole('heading', { name: '运行记录', exact: true }));
  await waitFor(() => assert.match(document.body.textContent ?? '', /成功/));
  await user.click(screen.getByRole('button', { name: /暂停/ }));
  await waitFor(() => assert.match(document.body.textContent ?? '', /已暂停/));
  await user.click(screen.getByRole('button', { name: '删除', exact: true }));
  await user.click(screen.getByRole('button', { name: '确认删除？', exact: true }));
  assert.ok(await screen.findByText('还没有定时任务', { exact: true }));
});

test('状态与工具分类在浅深主题切换时始终只有一个选中按钮', async () => {
  const user = await start();
  for (const theme of ['明亮', '深色'] as const) {
    await navigate(user, '设置');
    await user.click(screen.getByRole('radio', { name: theme, exact: true }));
    assert.equal(document.documentElement.dataset.theme, theme === '深色' ? 'dark' : 'light');
    await navigate(user, '状态');
    assertSelectedTab('状态分类', /^状态/);
    for (const label of ['设备', '记忆']) {
      await user.click(screen.getByRole('tab', { name: label, exact: true }));
      assertSelectedTab('状态分类', label);
    }
    await user.click(screen.getByRole('tab', { name: /^任务/ }));
    assertSelectedTab('状态分类', /^任务/);
    await user.click(screen.getByRole('tab', { name: /^状态/ }));
    assertSelectedTab('状态分类', /^状态/);
    await navigate(user, '工具');
    assertSelectedTab('工具分类', /^内置/);
    for (const label of [/^MCP/, /^技能/, /^调用日志/, /^内置/]) {
      await user.click(screen.getByRole('tab', { name: label }));
      assertSelectedTab('工具分类', label);
      assert.equal(document.querySelector('.tools-banner, .page-heading, .eyebrow'), null);
    }
    assert.ok(await screen.findByText('file_read', { exact: true }));
  }
  assert.equal(conversationPosts.length, 0);
  assert.equal(messagePosts.length, 0);
  assert.equal(importPosts.length, 0);
});

test('记忆页签编辑真实人设文件：保存生效、搜索命中', async () => {
  const user = await start();
  await navigate(user, '状态');
  await user.click(screen.getByRole('tab', { name: '记忆', exact: true }));
  // 3.4.0: card form — click the 人设 card to open the editor.
  await user.click(await screen.findByRole('button', { name: '打开全局人设', exact: true }));
  const editor = await screen.findByLabelText('编辑全局人设', { exact: true });
  await user.clear(editor);
  await user.type(editor, '名字叫小满，说话简洁。');
  await user.click(screen.getByRole('button', { name: '保存', exact: true }));
  await waitFor(() =>
    assert.equal(
      personaFilesState.find((file: any) => file.scope === 'global' && file.kind === 'soul')
        .content,
      '名字叫小满，说话简洁。',
    ),
  );
  assert.ok(await screen.findByText(/全局人设已保存/));
  // Restore-default is a two-step confirm and brings the bundled persona back.
  await user.click(screen.getByRole('button', { name: '恢复默认', exact: true }));
  await user.click(screen.getByRole('button', { name: /确认恢复默认/ }));
  await waitFor(() =>
    assert.equal(
      personaFilesState.find((file: any) => file.scope === 'global' && file.kind === 'soul')
        .content,
      '你是宝宝，称用户「主人」。',
    ),
  );
  assert.ok(await screen.findByText(/全局人设已恢复默认/));
  // 3.4.0 card form: six gradient cards, click opens read/write editor,
  // back returns to the cards.
  await user.click(screen.getByRole('button', { name: /返回卡片/ }));
  for (const label of [
    '打开全局系统提示词',
    '打开项目系统提示词',
    '打开全局人设',
    '打开项目人设',
    '打开全局记忆',
    '打开项目记忆',
  ])
    assert.ok(screen.getByRole('button', { name: label, exact: true }), label);
  await user.click(screen.getByRole('button', { name: '打开项目记忆', exact: true }));
  assert.ok(await screen.findByLabelText('编辑项目记忆', { exact: true }));
  await user.click(screen.getByRole('button', { name: /返回卡片/ }));
  await user.click(screen.getByRole('button', { name: '打开全局人设', exact: true }));
  assert.ok(await screen.findByLabelText('编辑全局人设', { exact: true }));
});

test('工具页绑定真实后端：分类列表、risk 徽标、启停持久化与失败回滚、详情 schema', async () => {
  const user = await start();
  await navigate(user, '工具');
  assert.equal(
    within(screen.getByRole('tablist', { name: '工具分类' })).getAllByRole('tab').length,
    6, // 内置/自有桥/MCP/技能/连接器/调用日志 (3.6.1)
  );
  // Builtin list from /api/capabilities with risk badges, no demo tools.
  assert.ok(await screen.findByText('file_read', { exact: true }));
  assert.ok(screen.getByText('读取项目内文件', { exact: true }));
  assert.ok(screen.getByText('只读', { exact: true }).closest('.badge'));
  assert.ok(screen.getByText('写入', { exact: true }).closest('.badge'));
  assert.ok(screen.getByText('执行', { exact: true }).closest('.badge'));
  assert.equal(screen.queryByText('浏览器', { exact: true }), null);
  assert.match(document.body.textContent ?? '', /授权档位：Auto review/);
  // Toggle off persists via PUT settings and echoes back.
  const writeSwitch = screen.getByRole('switch', { name: '停用工具 file_write', exact: true });
  assert.equal(writeSwitch.getAttribute('aria-checked'), 'true');
  await user.click(writeSwitch);
  await waitFor(() =>
    assert.equal(
      screen
        .getByRole('switch', { name: '启用工具 file_write', exact: true })
        .getAttribute('aria-checked'),
      'false',
    ),
  );
  assert.deepEqual(toolSettingsPuts.at(-1), { tools: { file_write: { enabled: false } } });
  assert.equal(toolSettingsState.tools.file_write.enabled, false);
  // Failed PUT rolls the switch back and says so.
  failToolSettingsPut = true;
  await user.click(screen.getByRole('switch', { name: '停用工具 shell_exec', exact: true }));
  await waitFor(() => assert.match(document.body.textContent ?? '', /启停保存失败，已恢复原状态/));
  assert.equal(
    screen
      .getByRole('switch', { name: '停用工具 shell_exec', exact: true })
      .getAttribute('aria-checked'),
    'true',
  );
  failToolSettingsPut = false;
  // Detail modal shows pretty-printed parameter schema.
  await user.click(screen.getByRole('button', { name: '查看工具详情 file_read', exact: true }));
  const dialog = screen.getByRole('dialog');
  assert.match(dialog.textContent ?? '', /参数 Schema/);
  assert.match(dialog.textContent ?? '', /"path"/);
  assert.match(dialog.textContent ?? '', /只读工具自动执行/);
  await user.click(within(dialog).getByRole('button', { name: '完成', exact: true }));
  // Own bridge tab: host pending is explained honestly, tools unavailable.
  await user.click(screen.getByRole('tab', { name: /^自有桥/ }));
  assert.ok(await screen.findByText('host_screenshot', { exact: true }));
  assert.ok(await screen.findByText('自有桥宿主待接入', { exact: true }));
  assert.match(document.body.textContent ?? '', /真机能力（截屏\/点击等）由宿主 App 提供/);
  // MCP empty state: config lives in trusted local config, no command form.
  await user.click(screen.getByRole('tab', { name: /^MCP/ }));
  assert.ok(screen.getByText('尚未连接 MCP 服务', { exact: true }));
  assert.match(document.body.textContent ?? '', /MAIGENT_CAPABILITIES_CONFIG/);
  assert.match(document.body.textContent ?? '', /不在页面里填写启动命令/);
  // Skills list + skill tools with switches.
  await user.click(screen.getByRole('tab', { name: /^技能/ }));
  assert.ok(screen.getByText('workspace-inspection', { exact: true }));
  assert.ok(screen.getByText('检查工作区结构', { exact: true }));
  // Catalog name is 'skill' (definition.name); UI shows the Chinese
  // display name with the English ID as the secondary label.
  assert.ok(screen.getByText('加载技能', { exact: true }));
  assert.ok(screen.getByText('skill', { exact: true }));
  assert.ok(screen.getByRole('switch', { name: '停用工具 skill', exact: true }));
});

test('工具页 MCP 已连接时显示连接与工具，目录加载失败可重试，调用日志可刷新', async () => {
  includeMcpFixture = true;
  toolLogsState = [
    {
      id: 'log-1',
      at: new Date().toISOString(),
      conversationId: ROOT_CONVERSATION,
      tool: 'file_read',
      kind: 'builtin',
      status: 'succeeded',
      durationMs: 42,
      argumentsSummary: 'path=README.md',
      summary: '读取完成',
    },
    {
      id: 'log-2',
      at: new Date().toISOString(),
      tool: 'shell_exec',
      kind: 'builtin',
      status: 'denied',
      durationMs: 120000,
      argumentsSummary: 'command=rm -rf x',
      summary: '用户拒绝，未执行',
    },
  ];
  const user = await start();
  await navigate(user, '工具');
  await user.click(screen.getByRole('tab', { name: /^MCP/ }));
  assert.ok(await screen.findByText('docs_search', { exact: true }));
  assert.ok(screen.getByText('connected', { exact: true }));
  await user.click(screen.getByRole('tab', { name: /^调用日志/ }));
  assert.ok(await screen.findByText('path=README.md', { exact: true }));
  assert.ok(screen.getByText('读取完成', { exact: true }));
  assert.ok(screen.getByText('已拒绝', { exact: true }));
  assert.ok(screen.getByText('42ms', { exact: true }));
  toolLogsState = [
    {
      id: 'log-3',
      at: new Date().toISOString(),
      tool: 'file_write',
      kind: 'builtin',
      status: 'failed',
      durationMs: 1500,
      argumentsSummary: 'path=a.txt content=<12 bytes>',
      summary: '写入失败',
    },
  ];
  await user.click(screen.getByRole('button', { name: '刷新日志', exact: true }));
  assert.ok(await screen.findByText('写入失败', { exact: true }));
  assert.ok(screen.getByText('1.5s', { exact: true }));
  // Catalog failure is explicit with retry.
  failCapabilities = true;
  await user.click(screen.getByRole('tab', { name: /^内置/ }));
  await user.click(screen.getByRole('button', { name: '刷新目录', exact: true }));
  assert.ok(await screen.findByText('工具目录读取失败', { exact: true }));
  failCapabilities = false;
  await user.click(screen.getByRole('button', { name: '重试', exact: true }));
  assert.ok(await screen.findByText('file_read', { exact: true }));
});

test('授权菜单：盾牌按钮向上弹出四档+关闭工具，选中打勾、随发送带上、会话持久化', async () => {
  toolSettingsState.permissionMode = 'off';
  const user = await start();
  const button = await screen.findByRole('button', { name: '授权菜单，当前关闭工具', exact: true });
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '纯聊天一条');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitFor(() => assert.equal(messagePosts.length, 1));
  assert.equal(messagePosts[0].permissionMode, 'off');
  await waitForSaved('纯聊天一条');
  await user.click(button);
  const menu = screen.getByRole('menu', { name: '授权菜单', exact: true });
  for (const label of ['仅可查看', '工作区内修改', '完全权限', 'Auto review', '关闭工具'])
    assert.ok(within(menu).getByRole('menuitemradio', { name: new RegExp(label) }), label);
  assert.match(menu.textContent ?? '', /EXP/);
  assert.match(menu.textContent ?? '', /高风险/);
  assert.equal(
    within(menu)
      .getByRole('menuitemradio', { name: /关闭工具/ })
      .getAttribute('aria-checked'),
    'true',
  );
  await user.click(within(menu).getByRole('menuitemradio', { name: /工作区内修改/ }));
  assert.ok(await screen.findByRole('button', { name: '授权菜单，当前工作区内修改', exact: true }));
  await waitFor(() => assert.equal(toolSettingsState.permissionMode, 'workspace'));
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '工作区一条');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitFor(() => assert.equal(messagePosts.length, 2));
  assert.equal(messagePosts[1].permissionMode, 'workspace');
  await waitForSaved('工作区一条');
  // Conversation override survives reload.
  cleanup();
  await start();
  assert.ok(await screen.findByRole('button', { name: '授权菜单，当前工作区内修改', exact: true }));
});

test('流式工具步骤折叠、审批卡批准、done 工具用时与步数统计', async () => {
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  scriptedStream = {
    frames: [
      `event: tool_call\ndata: ${JSON.stringify({ callId: 'c1', name: 'file_read', argumentsSummary: 'path=README.md', risk: 'read', status: 'running' })}\n\n`,
      `event: tool_result\ndata: ${JSON.stringify({ callId: 'c1', name: 'file_read', status: 'succeeded', durationMs: 42, summary: '读取完成' })}\n\n`,
      `event: tool_call\ndata: ${JSON.stringify({ callId: 'c2', name: 'file_write', argumentsSummary: 'path=out.txt content=<5 bytes>', risk: 'write', status: 'awaiting_approval' })}\n\n`,
      `event: approval_request\ndata: ${JSON.stringify({ approvalId: 'ap-1', callId: 'c2', name: 'file_write', arguments: { path: 'out.txt', content: 'hello' }, summary: 'path=out.txt content=<5 bytes>', risk: 'write', expiresAt })}\n\n`,
    ],
    assistantText: '已写好文件。',
    toolSteps: [
      { name: 'file_read', status: 'succeeded', durationMs: 42, summary: '读取完成' },
      { name: 'file_write', status: 'succeeded', durationMs: 30, summary: '写入完成' },
    ],
    final: {
      toolSteps: 2,
      toolMs: 72,
      toolStepDetails: [
        { name: 'file_read', status: 'succeeded', durationMs: 42, summary: '读取完成' },
        { name: 'file_write', status: 'succeeded', durationMs: 30, summary: '写入完成' },
      ],
      toolsFallback: false,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: null },
      durationMs: 1000,
      ttftMs: 100,
    },
  };
  const user = await start();
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '读一下再写文件');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  // Live steps area + approval card with countdown.
  const card = await screen.findByRole('alertdialog', { name: '工具审批 file_write' });
  // Non-full tier: the waiting approval pops up like a notification.
  assert.ok(card.closest('.approval-notifications'), '审批应以通知形式弹出');
  assert.match(card.textContent ?? '', /path=out\.txt/);
  assert.match(card.textContent ?? '', /秒后自动拒绝/);
  // Live steps fold by default even while running (3.2.3); expand to
  // see the step detail, then fold back.
  const liveToggle = screen.getByRole('button', { name: '工具调用 2 步', exact: true });
  assert.equal(liveToggle.getAttribute('aria-expanded'), 'false');
  await user.click(liveToggle);
  assert.equal(liveToggle.getAttribute('aria-expanded'), 'true');
  assert.ok(screen.getByText('path=README.md', { exact: true }));
  assert.ok(screen.getByText('读取完成', { exact: true }));
  assert.ok(screen.getByText('等待审批', { exact: true }));
  await user.click(liveToggle);
  assert.equal(liveToggle.getAttribute('aria-expanded'), 'false');
  const approve = within(card).getByRole('button', { name: '允许执行 file_write', exact: true });
  await user.click(approve);
  await waitFor(() =>
    assert.deepEqual(approvalPosts, [{ approvalId: 'ap-1', decision: 'approve' }]),
  );
  // Settled: popup closes, inline record collapses to one line:
  // tool name + green 已允许 badge, arguments hidden until expanded.
  const settledCard = await screen.findByRole('group', { name: '工具审批 file_write' });
  assert.equal(settledCard.closest('.approval-notifications'), null);
  const approveBadge = await within(settledCard).findByText('已允许', { exact: true });
  assert.match(approveBadge.className, /badge-green/);
  assert.equal(within(settledCard).queryByLabelText('工具参数'), null);
  assert.equal(within(settledCard).queryByText('已允许，正在执行…', { exact: true }), null);
  const expandApprove = within(settledCard).getByRole('button', {
    name: '展开权限申请 file_write',
    exact: true,
  });
  assert.equal(expandApprove.getAttribute('aria-expanded'), 'false');
  await user.click(expandApprove);
  assert.equal(expandApprove.getAttribute('aria-expanded'), 'true');
  assert.ok(within(settledCard).getByLabelText('工具参数'));
  assert.ok(within(settledCard).getByText('已允许，正在执行…', { exact: true }));
  // Repeat clicks are impossible once settled.
  assert.equal(within(settledCard).queryByRole('button', { name: /允许执行/ }), null);
  await act(async () => finishScriptedStream?.());
  assert.ok(await screen.findByText('已写好文件。', { exact: false }));
  // History steps fold, stats count assistant + tool steps, tool time saved.
  const historyToggle = await screen.findByRole('button', { name: '工具调用 2 步', exact: true });
  assert.equal(historyToggle.getAttribute('aria-expanded'), 'false');
  await user.click(historyToggle);
  assert.equal(historyToggle.getAttribute('aria-expanded'), 'true');
  assert.ok(screen.getByText('写入完成', { exact: true }));
  const sessionPill = screen.getByRole('button', { name: '会话统计', exact: true });
  assert.match(sessionPill.textContent ?? '', /1 轮 3 步/);
  const stats = JSON.parse(localStorage.getItem('m-aigent.usage-stats') ?? '{}');
  assert.equal(stats[ROOT_CONVERSATION].toolMs, 72);
});

test('完全权限：任务流不进对话，等待授权仍应用内通知弹出', async () => {
  toolSettingsState.permissionMode = 'full';
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  scriptedStream = {
    frames: [
      `event: tool_call\ndata: ${JSON.stringify({ callId: 'c1', name: 'shell_exec', argumentsSummary: 'command=echo task-flow', risk: 'execute', status: 'running' })}\n\n`,
      `event: tool_result\ndata: ${JSON.stringify({ callId: 'c1', name: 'shell_exec', status: 'succeeded', durationMs: 12, summary: 'exit 0' })}\n\n`,
      `event: approval_request\ndata: ${JSON.stringify({ approvalId: 'ap-full', callId: 'c2', name: 'shell_exec', arguments: { command: 'echo ask' }, summary: 'command=echo ask', risk: 'execute', expiresAt })}\n\n`,
    ],
    assistantText: '后台干完了。',
    toolSteps: [{ name: 'shell_exec', status: 'succeeded', durationMs: 12, summary: 'exit 0' }],
    final: {
      toolSteps: 1,
      toolMs: 12,
      toolStepDetails: [
        { name: 'shell_exec', status: 'succeeded', durationMs: 12, summary: 'exit 0' },
      ],
      segments: [
        {
          type: 'tool',
          name: 'shell_exec',
          status: 'succeeded',
          risk: 'execute',
          argumentsSummary: 'command=echo task-flow',
          durationMs: 12,
          summary: 'exit 0',
        },
        { type: 'text', text: '后台干完了。' },
      ],
      toolsFallback: false,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: null },
      durationMs: 1000,
      ttftMs: 100,
    },
  };
  const user = await start();
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '后台干活');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  // Even under 完全权限 a waiting approval pops up in-app (never a
  // system notification, never buried inline).
  const card = await screen.findByRole('alertdialog', { name: '工具审批 shell_exec' });
  assert.ok(card.closest('.approval-notifications'), '完全权限下审批也应应用内弹出');
  // Task flow stays out of the conversation output.
  assert.equal(screen.queryByText('command=echo task-flow', { exact: true }), null);
  assert.equal(screen.queryByRole('button', { name: /工具调用/ }), null);
  await user.click(within(card).getByRole('button', { name: '允许执行 shell_exec', exact: true }));
  await act(async () => finishScriptedStream?.());
  assert.ok(await screen.findByText('后台干完了。', { exact: false }));
  assert.equal(screen.queryByRole('button', { name: /工具调用/ }), null);
  assert.equal(screen.queryByText('command=echo task-flow', { exact: true }), null);
});

test('审批卡拒绝与过期、tools_fallback 小字提示、历史失败步骤红色折叠', async () => {
  const now = new Date().toISOString();
  const chat = conversationRecord(ROOT_CONVERSATION);
  chat.messages = [
    {
      id: 'u-old',
      role: 'user',
      text: '之前的问题',
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'a-old',
      role: 'assistant',
      text: '之前没执行成。',
      toolSteps: [
        { name: 'shell_exec', status: 'denied', durationMs: 5, summary: '用户拒绝，未执行' },
      ],
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
  ];
  serverConversations.set(ROOT_CONVERSATION, chat);
  scriptedStream = {
    frames: [
      `event: tools_fallback\ndata: ${JSON.stringify({ reason: '网关/上游不支持工具调用，已回退为纯聊天回复。' })}\n\n`,
      `event: tool_call\ndata: ${JSON.stringify({ callId: 'c9', name: 'shell_exec', argumentsSummary: 'command=echo hi', risk: 'execute', status: 'awaiting_approval' })}\n\n`,
      `event: approval_request\ndata: ${JSON.stringify({ approvalId: 'ap-9', callId: 'c9', name: 'shell_exec', arguments: { command: 'echo hi' }, summary: 'command=echo hi', risk: 'execute', expiresAt: new Date(Date.now() + 120_000).toISOString() })}\n\n`,
    ],
    assistantText: '好的，纯聊天回答。',
    final: { toolSteps: 1, toolMs: 5, toolStepDetails: [], toolsFallback: true },
  };
  const user = await start();
  // History denied step folds and is marked failed/denied.
  const historyToggle = await screen.findByRole('button', { name: '工具调用 1 步', exact: true });
  await user.click(historyToggle);
  const deniedRow = document.querySelector('.tool-step-denied');
  assert.ok(deniedRow);
  assert.match(deniedRow.textContent ?? '', /执行命令/);
  assert.match(deniedRow.textContent ?? '', /已拒绝/);
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '跑个命令');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  assert.ok(await screen.findByText(/已回退为纯聊天回复/));
  const card = await screen.findByRole('alertdialog', { name: '工具审批 shell_exec' });
  assert.ok(card.closest('.approval-notifications'), '审批应以通知形式弹出');
  assert.match(card.textContent ?? '', /命令不是沙箱/);
  await user.click(within(card).getByRole('button', { name: '拒绝执行 shell_exec', exact: true }));
  await waitFor(() => assert.deepEqual(approvalPosts, [{ approvalId: 'ap-9', decision: 'deny' }]));
  // Denied: popup closes, inline record collapses with a red 拒绝
  // badge replacing the risk badge.
  const settledCard = await screen.findByRole('group', { name: '工具审批 shell_exec' });
  assert.equal(settledCard.closest('.approval-notifications'), null);
  const denyBadge = await within(settledCard).findByText('拒绝', { exact: true });
  assert.match(denyBadge.className, /badge-red/);
  assert.equal(within(settledCard).queryByText('执行', { exact: true }), null);
  assert.equal(within(settledCard).queryByLabelText('工具参数'), null);
  await user.click(
    within(settledCard).getByRole('button', { name: '展开权限申请 shell_exec', exact: true }),
  );
  assert.ok(within(settledCard).getByLabelText('工具参数'));
  assert.ok(within(settledCard).getByText('已拒绝，未执行。', { exact: true }));
  await act(async () => finishScriptedStream?.());
  assert.ok(await screen.findByText('好的，纯聊天回答。', { exact: false }));
});

test('回车行为：电脑自动回车发送、Shift+回车换行；设置可改回车换行', async () => {
  const user = await start();
  const textbox = screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement;
  assert.equal(textbox.dataset.enterSends, 'true');
  assert.equal(textbox.placeholder, '直接输入，开始对话…', '占位不带回车提示');
  await user.type(textbox, '第一行');
  await user.keyboard('{Shift>}{Enter}{/Shift}');
  await user.type(textbox, '第二行');
  assert.equal(textbox.value, '第一行\n第二行');
  assert.equal(messagePosts.length, 0, 'Shift+Enter must not send');
  await user.keyboard('{Enter}');
  await waitFor(() => assert.equal(messagePosts.length, 1));
  assert.equal(messagePosts[0].text, '第一行\n第二行');
  // Force newline behavior in settings: plain Enter no longer sends.
  await navigate(user, '设置');
  const group = await screen.findByRole('radiogroup', { name: '回车行为' });
  assert.equal(
    within(group)
      .getByRole('radio', { name: '自动（按设备）', exact: true })
      .getAttribute('aria-checked'),
    'true',
  );
  await user.click(within(group).getByRole('radio', { name: '回车换行', exact: true }));
  assert.equal(state().settings.enterBehavior, 'newline');
  await navigate(user, '对话');
  const box2 = screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement;
  assert.equal(box2.dataset.enterSends, 'false');
  assert.equal(box2.placeholder, '直接输入，开始对话…');
  await user.type(box2, '手机式输入');
  await user.keyboard('{Enter}');
  await user.type(box2, '第二行');
  assert.equal(box2.value, '手机式输入\n第二行');
  assert.equal(messagePosts.length, 1, 'Enter must only insert a newline');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitFor(() => assert.equal(messagePosts.length, 2));
});

test('回车行为：触屏自动回车只换行，发送靠按钮', async () => {
  coarsePointerMock = true;
  const user = await start();
  const textbox = screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement;
  assert.equal(textbox.dataset.enterSends, 'false');
  assert.equal(textbox.placeholder, '直接输入，开始对话…');
  await user.type(textbox, '触屏输入');
  await user.keyboard('{Enter}');
  await user.type(textbox, '换一行');
  assert.equal(textbox.value, '触屏输入\n换一行');
  assert.equal(messagePosts.length, 0);
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitFor(() => assert.equal(messagePosts.length, 1));
});

test('流式顺序：等待审批通知弹出，历史权限申请与文本交错渲染', async () => {
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const frame = (event: string, data: any) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  scriptedStream = {
    frames: [
      frame('delta', { text: '第一段话。' }),
      frame('tool_call', {
        callId: 'c1',
        name: 'file_write',
        argumentsSummary: 'path=one.txt',
        risk: 'write',
        status: 'awaiting_approval',
      }),
      frame('approval_request', {
        approvalId: 'ap-1',
        callId: 'c1',
        name: 'file_write',
        arguments: { path: 'one.txt' },
        summary: 'path=one.txt',
        risk: 'write',
        expiresAt,
      }),
      frame('delta', { text: '第二段话。' }),
      frame('tool_call', {
        callId: 'c2',
        name: 'shell_exec',
        argumentsSummary: 'command=echo hi',
        risk: 'execute',
        status: 'awaiting_approval',
      }),
      frame('approval_request', {
        approvalId: 'ap-2',
        callId: 'c2',
        name: 'shell_exec',
        arguments: { command: 'echo hi' },
        summary: 'command=echo hi',
        risk: 'execute',
        expiresAt,
      }),
    ],
    assistantText: '第三段话。',
    segments: [
      { type: 'text', text: '第一段话。' },
      {
        type: 'tool',
        name: 'file_write',
        status: 'succeeded',
        durationMs: 10,
        summary: '写入完成',
      },
      {
        type: 'approval',
        name: 'file_write',
        risk: 'write',
        summary: 'path=one.txt',
        decision: 'approve',
      },
      { type: 'text', text: '第二段话。' },
      {
        type: 'tool',
        name: 'shell_exec',
        status: 'succeeded',
        durationMs: 10,
        summary: '执行成功',
      },
      {
        type: 'approval',
        name: 'shell_exec',
        risk: 'execute',
        summary: 'command=echo hi',
        decision: 'approve',
      },
      { type: 'text', text: '第三段话。' },
    ],
    final: { toolSteps: 2, toolMs: 20, toolStepDetails: [], toolsFallback: false },
  };
  const user = await start();
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '写文件再跑命令');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  const card1 = await screen.findByRole('alertdialog', { name: '工具审批 file_write' });
  const card2 = await screen.findByRole('alertdialog', { name: '工具审批 shell_exec' });
  const firstText = screen.getByText('第一段话。', { exact: true });
  const secondText = screen.getByText('第二段话。', { exact: true });
  const before = (a: Element, b: Element) =>
    !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  // Waiting approvals pop up as notifications over the chat (non-full
  // tier), stacked in request order; the text flow stays in order.
  assert.ok(card1.closest('.approval-notifications'), '审批1 应以通知形式弹出');
  assert.ok(card2.closest('.approval-notifications'), '审批2 应以通知形式弹出');
  assert.ok(before(card1, card2), 'approval popups stack in order');
  assert.ok(before(firstText, secondText), 'text flow stays in order');
  await act(async () => finishScriptedStream?.());
  // History keeps the same interleaved order and does not duplicate text.
  const thirdText = await screen.findByText('第三段话。', { exact: false });
  const historyApprovals = document.querySelectorAll('.approval-history');
  assert.equal(historyApprovals.length, 2);
  assert.match(historyApprovals[0].textContent ?? '', /权限申请 写入文件/);
  assert.match(historyApprovals[0].textContent ?? '', /已允许/);
  assert.match(historyApprovals[1].textContent ?? '', /权限申请 执行命令/);
  assert.match(historyApprovals[1].textContent ?? '', /已允许/);
  assert.ok(historyApprovals[0].querySelector('.badge-green'));
  // History approval line expands to the request summary.
  assert.equal(historyApprovals[0].textContent?.includes('path=one.txt'), false);
  await user.click(
    within(historyApprovals[0] as HTMLElement).getByRole('button', {
      name: '展开权限申请 file_write',
      exact: true,
    }),
  );
  assert.match(historyApprovals[0].textContent ?? '', /path=one\.txt/);
  const historyFirst = screen.getByText('第一段话。', { exact: false });
  const historySecond = screen.getByText('第二段话。', { exact: false });
  assert.ok(before(historyFirst, historyApprovals[0]));
  assert.ok(before(historyApprovals[0], historySecond));
  assert.ok(before(historySecond, historyApprovals[1]));
  assert.ok(before(historyApprovals[1], thirdText));
  assert.equal(screen.getAllByText('第一段话。', { exact: false }).length, 1);
});

test('设置页授权档位保存到后端并回显，失败回滚', async () => {
  const user = await start();
  await navigate(user, '设置');
  assert.ok(await screen.findByText('工具与审批', { exact: true }));
  assert.match(document.body.textContent ?? '', /授权档位/);
  assert.match(document.body.textContent ?? '', /命令不是沙箱，会以当前用户权限在本机运行/);
  assert.match(document.body.textContent ?? '', /推理通道/);
  assert.match(document.body.textContent ?? '', /路由页看不到路由过程/);
  const direct = screen.getByRole('radio', { name: '直连', exact: true });
  await waitFor(() => assert.equal(direct.getAttribute('aria-checked'), 'true'));
  await user.click(screen.getByRole('radio', { name: 'Magpie 代理', exact: true }));
  await waitFor(() => assert.equal(toolSettingsState.inferenceChannel, 'gateway'));
  assert.deepEqual(toolSettingsPuts.at(-1), { inferenceChannel: 'gateway' });
  assert.match(document.body.textContent ?? '', /路由页能看路由过程/);
  assert.match(document.body.textContent ?? '', /工具轮次上限/);
  const fifty = screen.getByRole('radio', { name: '50 轮', exact: true });
  await waitFor(() => assert.equal(fifty.getAttribute('aria-checked'), 'true'));
  await user.click(screen.getByRole('radio', { name: '不限', exact: true }));
  await waitFor(() => assert.equal(toolSettingsState.toolRoundLimit, null));
  assert.deepEqual(toolSettingsPuts.at(-1), { toolRoundLimit: null });
  await user.click(screen.getByRole('radio', { name: '25 轮', exact: true }));
  await waitFor(() => assert.equal(toolSettingsState.toolRoundLimit, 25));
  assert.deepEqual(toolSettingsPuts.at(-1), { toolRoundLimit: 25 });
  assert.match(document.body.textContent ?? '', /子代理并发上限/);
  const three = screen.getByRole('radio', { name: '3 个', exact: true });
  await waitFor(() => assert.equal(three.getAttribute('aria-checked'), 'true'));
  await user.click(screen.getByRole('radio', { name: '5 个', exact: true }));
  await waitFor(() => assert.equal(toolSettingsState.subagentLimit, 5));
  assert.deepEqual(toolSettingsPuts.at(-1), { subagentLimit: 5 });
  // Task-end notification switch (3.0.4): default on, saves to backend.
  assert.match(document.body.textContent ?? '', /任务结束通知/);
  const taskNotify = screen.getByRole('switch', { name: '任务结束通知', exact: true });
  await waitFor(() => assert.equal(taskNotify.getAttribute('aria-checked'), 'true'));
  await user.click(taskNotify);
  await waitFor(() => assert.equal(toolSettingsState.taskEndNotification, false));
  assert.deepEqual(toolSettingsPuts.at(-1), { taskEndNotification: false });
  await waitFor(() =>
    assert.equal(
      screen
        .getByRole('switch', { name: '任务结束通知', exact: true })
        .getAttribute('aria-checked'),
      'false',
    ),
  );
  // Reply-done notification switch (3.1.0): default on, saves too.
  assert.match(document.body.textContent ?? '', /回复完成通知/);
  const replyNotify = screen.getByRole('switch', { name: '回复完成通知', exact: true });
  await waitFor(() => assert.equal(replyNotify.getAttribute('aria-checked'), 'true'));
  await user.click(replyNotify);
  await waitFor(() => assert.equal(toolSettingsState.replyDoneNotification, false));
  assert.deepEqual(toolSettingsPuts.at(-1), { replyDoneNotification: false });
  const review = screen.getByRole('radio', { name: 'Auto review EXP', exact: true });
  await waitFor(() => assert.equal(review.getAttribute('aria-checked'), 'true'));
  await user.click(screen.getByRole('radio', { name: '仅可查看', exact: true }));
  await waitFor(() => assert.equal(toolSettingsState.permissionMode, 'read-only'));
  assert.deepEqual(toolSettingsPuts.at(-1), { permissionMode: 'read-only' });
  assert.equal(
    screen.getByRole('radio', { name: '仅可查看', exact: true }).getAttribute('aria-checked'),
    'true',
  );
  await user.click(screen.getByRole('radio', { name: '关闭工具', exact: true }));
  await waitFor(() => assert.equal(toolSettingsState.permissionMode, 'off'));
  assert.deepEqual(toolSettingsPuts.at(-1), { permissionMode: 'off' });
  // Failed save rolls back to the previous tier.
  failToolSettingsPut = true;
  await user.click(screen.getByRole('radio', { name: '完全权限', exact: true }));
  await waitFor(() => assert.match(document.body.textContent ?? '', /保存失败，已恢复原设置/));
  assert.equal(
    screen.getByRole('radio', { name: '关闭工具', exact: true }).getAttribute('aria-checked'),
    'true',
  );
  assert.equal(toolSettingsState.permissionMode, 'off');
});

test('路由页直接全幅内嵌 Magpie 原生界面，无页签栏', async () => {
  const user = await start();
  await navigate(user, /^路由/);
  const frame = document.querySelector('iframe.routing-magpie-frame');
  assert.ok(frame, '路由页应直接渲染 Magpie iframe');
  assert.equal(frame.getAttribute('src'), '/magpie/');
  assert.equal(screen.queryByRole('tablist', { name: '路由分类' }), null);
  for (const label of ['供应商', '用量', '脱敏', '插件', '完整 Magpie', '新标签打开']) {
    assert.equal(screen.queryByRole('tab', { name: label, exact: true }), null, label);
  }
});

test('主题与紧凑布局生效，重置需要明确确认', async () => {
  const user = await start();
  await navigate(user, '设置');
  await user.click(screen.getByRole('radio', { name: '深色', exact: true }));
  assert.equal(document.documentElement.dataset.theme, 'dark');
  await user.click(screen.getByRole('switch', { name: '紧凑布局', exact: true }));
  assert.ok(document.querySelector('.app-shell.is-compact'));
  await user.click(screen.getByRole('button', { name: '重置演示', exact: true }));
  assert.ok(screen.getByRole('dialog'));
  await user.click(screen.getByRole('button', { name: '保留修改', exact: true }));
  assert.equal(state().settings.theme, 'dark');
  await user.click(screen.getByRole('button', { name: '重置演示', exact: true }));
  await user.click(screen.getByRole('button', { name: '确认重置演示', exact: true }));
  assert.equal(state().settings.theme, 'light');
  assert.equal(state().settings.compact, false);
});

test('弹窗 Escape 关闭且焦点回到触发按钮', async () => {
  const user = await start();
  const trigger = screen.getByRole('button', { name: '新建项目', exact: true });
  await user.click(trigger);
  assert.ok(screen.getByRole('dialog'));
  await user.keyboard('{Escape}');
  assert.equal(screen.queryByRole('dialog'), null);
  assert.equal(document.activeElement, trigger);
});

test('项目概览可直接进入设备状态', async () => {
  const user = await start();
  await user.click(screen.getByRole('button', { name: '查看设备状态', exact: true }));
  assert.equal(
    screen.getByRole('tab', { name: '设备', exact: true }).getAttribute('aria-selected'),
    'true',
  );
  assert.ok(await screen.findByRole('heading', { name: '自有桥', exact: true }));
});

test('字段损坏但 JSON 有效的缓存也能恢复默认', async () => {
  await start();
  const saved = state();
  cleanup();
  saved.projects[0].conversations[0].messages = [{ id: 'bad', role: 'user', text: 123 }];
  localStorage.setItem(KEY, JSON.stringify(saved));
  await start();
  assert.ok(screen.getByText('直接开始对话', { exact: true }));
  await waitFor(() => assert.deepEqual(state().projects[0].conversations[0].messages, []));
});

test('损坏本地缓存恢复默认，页面不白屏', async () => {
  localStorage.setItem(KEY, '{broken');
  await start();
  assert.ok(screen.getByText('直接开始对话', { exact: true }));
  await waitFor(() => assert.equal(state().schemaVersion, 1));
});

test('模型选择来自 Magpie 接口，持久化且发送时带上所选模型', async () => {
  const user = await start();
  const picker = await screen.findByRole('button', {
    name: '选择模型，当前fake/fake-model-1，推理等级Auto',
    exact: true,
  });
  assert.ok(
    fetchRequests.some(
      ({ url, method }) => url === '/api/model-gateway/models' && method === 'GET',
    ),
  );
  await user.click(picker);
  await user.click(screen.getByRole('button', { name: /切换模型，当前fake\/fake-model-1/ }));
  await user.click(screen.getByRole('menuitemradio', { name: /fake\/fake-model-2/ }));
  assert.equal(localStorage.getItem('m-aigent.selected-model'), 'fake/fake-model-2');
  // Pill shows the model name only, never the provider prefix, and
  // the display name is cached so a fresh mount does not flash the
  // raw id then shrink (3.0.5).
  assert.equal(document.querySelector('.model-pill-name')?.textContent, 'Fake Two');
  assert.equal(localStorage.getItem('m-aigent.selected-model-name'), 'fake/fake-model-2\nFake Two');
  // Slider card: six stops 关/Auto/低/中/高/MAX (3.0.2); drag to
  // MAX (stop 5), toggle lightning fast mode, both persisted/sent.
  const slider = screen.getByRole('slider', { name: /推理等级/ });
  assert.equal(slider.getAttribute('max'), '5');
  assert.deepEqual(
    [...document.querySelectorAll('.effort-slider-labels > span')].map((el) => el.textContent),
    ['关', 'Auto', '低', '中', '高', 'MAX'],
  );
  // Auto is stop 1: fill ends at the thumb centre (50% of thumb).
  assert.equal(slider.style.getPropertyValue('--effort-fill'), 'calc(14px + 0.2 * (100% - 28px))');
  // Auto is green (3.0.3): card title and selected slider label.
  assert.equal(document.querySelector('.model-card-effort').style.color, 'rgb(34, 197, 94)');
  assert.equal(
    document.querySelector('.effort-slider-labels .selected').style.color,
    'rgb(34, 197, 94)',
  );
  // Galaxy flow runs right to left; fast mode rate 3.5x (3.0.3).
  const { readFileSync } = await import('node:fs');
  const styles = readFileSync(new URL('../apps/web/src/styles.css', import.meta.url), 'utf8');
  assert.match(styles, /@keyframes effort-galaxy-flow \{[\s\S]*?-224px 0;/);
  const chatSource = readFileSync(
    new URL('../apps/web/src/pages/Chat.tsx', import.meta.url),
    'utf8',
  );
  assert.match(chatSource, /const rate = fastMode \? 3\.5 : 1;/);
  fireEvent.change(slider, { target: { value: '5' } });
  assert.equal(localStorage.getItem('m-aigent.reasoning-effort'), 'max');
  await user.click(screen.getByRole('button', { name: '快速思考', exact: true }));
  assert.equal(localStorage.getItem('m-aigent.fast-mode'), '1');
  // MAX galaxy slider gets the fast marker (its animation speeds up);
  // the MAX text labels must not, they keep normal speed.
  assert.match(slider.className, /\bis-max\b/);
  assert.match(slider.className, /\bis-fast\b/);
  for (const label of document.querySelectorAll(
    '.model-card-effort.is-max, .model-pill-effort.is-max, .effort-slider-labels .is-max',
  )) {
    assert.doesNotMatch(label.className, /\bis-fast\b/);
  }
  await user.click(screen.getByRole('button', { name: '关闭菜单', exact: true }));
  await sendMessage(user, '你好');
  await waitFor(() => assert.equal(messagePosts.length, 1));
  assert.equal(messagePosts[0].model, 'fake/fake-model-2');
  assert.equal(messagePosts[0].reasoningEffort, 'max');
  assert.equal(messagePosts[0].fastMode, true);
  // A fresh mount restores the persisted choice.
  cleanup();
  await start();
  await screen.findByRole('button', {
    name: '选择模型，当前fake/fake-model-2，推理等级MAX，快速思考开',
    exact: true,
  });
});

test('切模型后发送不丢会话，流式回复落库', async () => {
  const user = await start();
  const picker = await screen.findByRole('button', {
    name: '选择模型，当前fake/fake-model-1，推理等级Auto',
    exact: true,
  });
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '第一句');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitForSaved('第一句');
  const conversationId = state().activeConversationId;
  await user.click(picker);
  await user.click(screen.getByRole('button', { name: /切换模型，当前fake\/fake-model-1/ }));
  await user.click(screen.getByRole('menuitemradio', { name: /fake\/fake-model-2/ }));
  await user.click(screen.getByRole('button', { name: '关闭菜单', exact: true }));
  assert.equal(state().activeConversationId, conversationId);
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '切模型后第二句');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitForSaved('切模型后第二句');
  assert.equal(state().activeConversationId, conversationId);
  assert.equal(screen.queryByText(/未找到该会话/), null);
  assert.equal(messagePosts.at(-1).model, 'fake/fake-model-2');
  assert.equal(messagePosts.at(-1).conversationId, conversationId);
});

test('设置关于区显示版本，检查更新给出非 git 提示', async () => {
  const user = await start();
  await navigate(user, '设置');
  assert.ok(await screen.findByRole('heading', { name: '关于与更新', exact: true }));
  assert.ok(await screen.findByText('0.1.4989-maigent.1', { exact: true }));
  assert.ok(screen.getByText('3964cda07f0c', { exact: true }));
  assert.ok(screen.getByText('v24.22.1', { exact: true }));
  await user.click(screen.getByRole('button', { name: /检查更新/ }));
  assert.ok((await screen.findAllByText(/不是 git 仓库/)).length >= 1);
  assert.ok(screen.getByRole('button', { name: /重建并更新 Magpie/ }));
  // Update rows stack vertically; buttons must not squeeze the description.
  const updateRows = document.querySelectorAll('.about-update-row');
  assert.equal(updateRows.length, 2);
  for (const row of updateRows) {
    assert.ok(row.querySelector('.setting-description h3'));
    assert.ok(row.querySelector('.about-actions'));
  }
  const { readFileSync } = await import('node:fs');
  const styles = readFileSync(new URL('../apps/web/src/styles.css', import.meta.url), 'utf8');
  const updateRowCss = styles.match(/\.about-update-row \{([^}]*)\}/)?.[1] ?? '';
  assert.match(updateRowCss, /flex-direction:\s*column/);
  assert.match(styles, /\.about-actions \{\s*display:\s*grid;\s*grid-template-columns:\s*1fr 1fr;/);
  assert.match(styles, /\.about-row \{\s*flex-direction:\s*column;/);
});

test('设置行布局：说明全宽、控件在下，移动端不一字一行', async () => {
  const user = await start();
  await navigate(user, '设置');
  assert.ok(await screen.findByRole('heading', { name: '回车行为', exact: true }));
  const { readFileSync } = await import('node:fs');
  const styles = readFileSync(new URL('../apps/web/src/styles.css', import.meta.url), 'utf8');
  // Description keeps a readable basis; controls wrap below instead of squeezing.
  assert.match(styles, /\.setting-description \{[^}]*flex:\s*1 1 240px;/s);
  assert.match(styles, /\.setting-description \{[^}]*min-width:\s*min\(240px, 100%\);/s);
  assert.match(styles, /\.setting-row \{\s*flex-wrap:\s*wrap;/);
  // Mobile: every setting row stacks, option groups go full width.
  const mobile = styles.slice(styles.indexOf('@media (max-width: 640px)'));
  assert.match(mobile, /\.setting-row \{[^}]*flex-direction:\s*column;/s);
  assert.match(mobile, /\.setting-description \{[^}]*width:\s*100%;/s);
  assert.match(mobile, /\.ui-scale-options \{[^}]*width:\s*100%;/s);
  assert.match(styles, /\.bridge-fields-row \{[^}]*flex-direction:\s*column;/s);
  assert.match(styles, /\.update-overlay \{[^}]*position:\s*fixed;[^}]*inset:\s*0;/s);
});

test('一键更新全屏遮罩：步骤进度条，完成后 2 秒倒计时可立即刷新', async () => {
  updateAvailableFixture = true;
  const user = await start();
  await navigate(user, '设置');
  await user.click(await screen.findByRole('button', { name: /检查更新/ }));
  await user.click(await screen.findByRole('button', { name: /一键更新并自动重启/ }));
  const overlay = await screen.findByRole('dialog', { name: '正在更新' });
  assert.ok(overlay.classList.contains('update-overlay'));
  assert.ok(within(overlay).getByRole('progressbar', { name: /更新进度/ }));
  assert.ok(within(overlay).getByText(/进度按步骤估算/));
  for (const label of ['检查更新', '拉取最新代码', '构建前端', '重启服务', '等待服务恢复'])
    assert.ok(within(overlay).getAllByText(new RegExp(label)).length >= 1);
  // Recovery detected -> countdown 2 then 1, with immediate refresh.
  assert.ok(await within(overlay).findByText(/更新完成，2 秒后自动刷新/, {}, { timeout: 4000 }));
  assert.ok(within(overlay).getByRole('button', { name: '立即刷新', exact: true }));
  assert.equal(within(overlay).getByRole('progressbar').getAttribute('aria-valuenow'), '100');
  assert.ok(await within(overlay).findByText(/更新完成，1 秒后自动刷新/, {}, { timeout: 3000 }));
});

test('一键更新失败遮罩显示错误与关闭，重启服务同样走遮罩', async () => {
  updateAvailableFixture = true;
  updateStreamFails = true;
  const user = await start();
  await navigate(user, '设置');
  await user.click(await screen.findByRole('button', { name: /检查更新/ }));
  await user.click(await screen.findByRole('button', { name: /一键更新并自动重启/ }));
  const overlay = await screen.findByRole('dialog', { name: '正在更新' });
  assert.ok(await within(overlay).findByText('更新失败', { exact: true }));
  assert.ok(within(overlay).getByRole('alert'));
  assert.match(within(overlay).getByRole('alert').textContent ?? '', /拉取失败/);
  await user.click(within(overlay).getByRole('button', { name: '关闭', exact: true }));
  assert.equal(screen.queryByRole('dialog', { name: '正在更新' }), null);
  // Restart uses the same overlay and countdown.
  await user.click(screen.getByRole('button', { name: /重启服务/ }));
  const restartOverlay = await screen.findByRole('dialog', { name: '正在重启服务' });
  assert.ok(within(restartOverlay).getByRole('progressbar', { name: /更新进度/ }));
  assert.ok(
    await within(restartOverlay).findByText(/重启完成，2 秒后自动刷新/, {}, { timeout: 4000 }),
  );
  assert.ok(within(restartOverlay).getByRole('button', { name: '立即刷新', exact: true }));
});

test('模型调用失败显示醒目错误条含上游状态与代码，可重试', async () => {
  const user = await start();
  failModelReply = true;
  await sendMessage(user, '会失败的问题');
  const banner = await screen.findByRole('alert');
  assert.match(banner.textContent ?? '', /模型调用失败/);
  assert.match(banner.textContent ?? '', /HTTP 400/);
  assert.match(banner.textContent ?? '', /DIRECT_UPSTREAM_FAILED/);
  assert.equal(screen.queryByText('服务端已保存', { exact: true }), null);
  failModelReply = false;
  await user.click(within(banner).getByRole('button', { name: '重试这条消息', exact: true }));
  // Retry is a new version of the same reply: no new user message post.
  assert.ok(await screen.findByText('重新生成的回复 2', { exact: true }));
  assert.equal(messagePosts.length, 1);
  assert.equal(regeneratePosts.length, 1);
  assert.equal(document.querySelectorAll('.user-message-text').length, 1);
  assert.equal(screen.getAllByText('2/2', { exact: true }).length, 2, '用户与回复双入口');
  // <1/2> switches back to the failed version, then forward again.
  await user.click(screen.getAllByRole('button', { name: '上一个版本', exact: true })[0]);
  await waitFor(() => assert.equal(screen.getAllByText('1/2', { exact: true }).length, 2));
  assert.ok(screen.getByRole('alert'));
  await user.click(screen.getAllByRole('button', { name: '下一个版本', exact: true })[1]);
  await waitFor(() => assert.equal(screen.getAllByText('2/2', { exact: true }).length, 2));
  assert.ok(screen.getByText('重新生成的回复 2', { exact: true }));
});

test('成功回复可重新生成新版本，<1/2> 切换不新增用户消息', async () => {
  const now = new Date().toISOString();
  const chat = conversationRecord(ROOT_CONVERSATION);
  chat.messages = [
    {
      id: 'u-regen',
      role: 'user',
      text: '讲个笑话',
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'a-regen',
      role: 'assistant',
      text: '第一版笑话',
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
  ];
  serverConversations.set(ROOT_CONVERSATION, chat);
  const user = await start();
  assert.ok(screen.getByText('第一版笑话', { exact: true }));
  await user.click(screen.getByRole('button', { name: '重写这条回复', exact: true }));
  assert.ok(await screen.findByText('重新生成的回复 2', { exact: true }));
  assert.equal(screen.getAllByText('2/2', { exact: true }).length, 2, '用户与回复双入口');
  assert.equal(messagePosts.length, 0);
  assert.equal(regeneratePosts.length, 1);
  assert.equal(document.querySelectorAll('.user-message-text').length, 1);
  await user.click(screen.getAllByRole('button', { name: '上一个版本', exact: true })[0]);
  await waitFor(() => assert.equal(screen.getAllByText('1/2', { exact: true }).length, 2));
  assert.ok(screen.getByText('第一版笑话', { exact: true }));
});

test('root 历史保留可看，且可直接继续发新消息', async () => {
  const root = serverConversations.get(ROOT_CONVERSATION)!;
  const now = new Date().toISOString();
  root.messages.push(
    {
      id: 'root-old-user',
      role: 'user',
      text: '旧的默认对话消息',
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'root-old-failed',
      role: 'assistant',
      text: '模型调用失败（MODEL_NOT_CONFIGURED）：尚未配置模型。',
      status: 'failed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
  );
  const user = await start();
  assert.equal(screen.queryByText(/先创建.*项目再聊天|先选择一个项目再聊天/), null);
  assert.ok(screen.getByText('旧的默认对话消息', { exact: true }));
  const banner = screen.getByRole('alert');
  assert.match(banner.textContent ?? '', /MODEL_NOT_CONFIGURED/);
  assert.ok(within(banner).getByRole('button', { name: '重试这条消息', exact: true }));
  const textbox = screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement;
  assert.equal(textbox.disabled, false);
  await user.type(textbox, '继续聊');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitForSaved('继续聊');
  assert.equal(state().activeProjectId, ROOT_PROJECT);
  assert.equal(messagePosts.length, 1);
});

test('界面缩放默认小一档，设置里可调且持久化', async () => {
  const user = await start();
  assert.equal(document.documentElement.dataset.uiScale, 'small');
  assert.ok(document.querySelector('.app-shell.ui-scale-small'));
  await navigate(user, '设置');
  const group = screen.getByRole('radiogroup', { name: '界面缩放', exact: true });
  assert.equal(
    within(group).getByRole('radio', { name: '小', exact: true }).getAttribute('aria-checked'),
    'true',
  );
  await user.click(within(group).getByRole('radio', { name: '大', exact: true }));
  assert.equal(document.documentElement.dataset.uiScale, 'large');
  assert.ok(document.querySelector('.app-shell.ui-scale-large'));
  assert.equal(state().settings.uiScale, 'large');
  cleanup();
  await start();
  assert.equal(document.documentElement.dataset.uiScale, 'large');
  await navigate(user, '设置');
  const restored = screen.getByRole('radiogroup', { name: '界面缩放', exact: true });
  assert.equal(
    within(restored).getByRole('radio', { name: '大', exact: true }).getAttribute('aria-checked'),
    'true',
  );
  await user.click(within(restored).getByRole('radio', { name: '标准', exact: true }));
  assert.equal(state().settings.uiScale, 'standard');
});

test('新建会话不被另一工作根目录的旧未确认操作卡住', async () => {
  sessionStorage.setItem(
    'm-aigent.conversation-create.v1',
    JSON.stringify({
      id: 'conversation-stale-attempt',
      projectId: 'some-other-project',
      rootDirectory: '/somewhere/else',
    }),
  );
  const user = await start();
  await user.click(screen.getByRole('button', { name: '新建会话', exact: true }));
  await waitFor(() =>
    assert.equal(
      state().projects.find((project: any) => project.id === ROOT_PROJECT).conversations.length,
      2,
    ),
  );
  assert.equal(screen.queryByText(/另一工作根目录|未确认/), null);
  assert.equal(sessionStorage.getItem('m-aigent.conversation-create.v1'), null);
  assert.ok(
    conversationPosts.some(
      ({ id, projectId }) => id !== 'conversation-stale-attempt' && projectId === ROOT_PROJECT,
    ),
  );
});

test('抽屉展开项目看会话，点会话切换', async () => {
  const user = await start();
  await ensureChatProject(user);
  const projectId = state().activeProjectId;
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '第一段内容');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitForSaved('第一段内容');
  const firstId = state().activeConversationId;
  await user.click(screen.getByRole('button', { name: '新建会话', exact: true }));
  await waitFor(() => assert.notEqual(state().activeConversationId, firstId));
  const sidebar = screen.getByRole('complementary', { name: '工作空间导航' });
  // Collapse then expand the project to reveal its conversations.
  await user.click(
    within(sidebar).getByRole('button', { name: '收起项目「测试项目」的会话', exact: true }),
  );
  assert.equal(within(sidebar).queryByRole('button', { name: '第一段内容', exact: true }), null);
  await user.click(
    within(sidebar).getByRole('button', { name: '展开项目「测试项目」的会话', exact: true }),
  );
  await user.click(within(sidebar).getByRole('button', { name: '第一段内容', exact: true }));
  await waitFor(() => assert.equal(state().activeConversationId, firstId));
  assert.equal(state().activeProjectId, projectId);
  assert.ok(screen.getByText('第一段内容', { exact: true, selector: '.message-content p' }));
});

test('会话菜单四功能：置顶、重命名、分支、删除', async () => {
  const user = await start();
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '菜单测试消息');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitForSaved('菜单测试消息');
  const sidebar = screen.getByRole('complementary', { name: '工作空间导航' });
  const openMenu = async (title: string) => {
    await user.click(
      within(sidebar).getByRole('button', { name: `会话菜单：${title}`, exact: true }),
    );
    const menu = screen.getByRole('menu', { name: `会话菜单：${title}` });
    for (const item of ['置顶', '重命名', '分支', '删除'])
      assert.ok(within(menu).getByRole('menuitem', { name: new RegExp(item) }));
    return menu;
  };
  // Pin: persisted on the server record and sorted first in the drawer.
  let menu = await openMenu('菜单测试消息');
  await user.click(within(menu).getByRole('menuitem', { name: /置顶/ }));
  await waitFor(() => assert.equal(serverConversations.get(ROOT_CONVERSATION)?.pinned, true));
  // Rename.
  menu = await openMenu('菜单测试消息');
  await user.click(within(menu).getByRole('menuitem', { name: /重命名/ }));
  const renameInput = screen.getByLabelText('新名称', { exact: true }) as HTMLInputElement;
  await user.clear(renameInput);
  await user.type(renameInput, '改名后的会话');
  await user.click(screen.getByRole('button', { name: '保存', exact: true }));
  await waitFor(() =>
    assert.equal(serverConversations.get(ROOT_CONVERSATION)?.title, '改名后的会话'),
  );
  // Branch: copies history into a new active conversation.
  menu = await openMenu('改名后的会话');
  await user.click(within(menu).getByRole('menuitem', { name: /^分支/ }));
  await waitFor(() => assert.notEqual(state().activeConversationId, ROOT_CONVERSATION));
  const branchId = state().activeConversationId;
  assert.equal(serverConversations.get(branchId)?.title, '改名后的会话 分支');
  assert.equal(serverConversations.get(branchId)?.messages.length, 2);
  assert.ok(screen.getByText('菜单测试消息', { exact: true, selector: '.message-content p' }));
  // Delete the branch with confirmation; falls back to a remaining chat.
  menu = await openMenu('改名后的会话 分支');
  await user.click(within(menu).getByRole('menuitem', { name: /^删除/ }));
  const dialog = screen.getByRole('dialog', { name: '删除这段会话？' });
  await user.click(within(dialog).getByRole('button', { name: '删除', exact: true }));
  await waitFor(() => assert.equal(serverConversations.has(branchId), false));
  assert.equal(state().activeConversationId, ROOT_CONVERSATION);
  assert.equal(
    state()
      .projects.find((project: any) => project.id === ROOT_PROJECT)
      .conversations.some((chat: any) => chat.id === branchId),
    false,
  );
});

test('项目菜单四功能：置顶、重命名、分支、删除，默认项目受保护', async () => {
  const user = await start();
  await ensureChatProject(user);
  const projectId = state().activeProjectId;
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '项目里的消息');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitForSaved('项目里的消息');
  const sidebar = screen.getByRole('complementary', { name: '工作空间导航' });
  // Root project menu shows the four items but pin/rename/delete disabled.
  await user.click(
    within(sidebar).getByRole('button', { name: '项目菜单：默认对话', exact: true }),
  );
  const rootMenu = screen.getByRole('menu', { name: '项目菜单：默认对话' });
  for (const item of ['置顶', '重命名', '删除'])
    assert.equal(
      (within(rootMenu).getByRole('menuitem', { name: new RegExp(item) }) as HTMLButtonElement)
        .disabled,
      true,
    );
  assert.equal(
    (within(rootMenu).getByRole('menuitem', { name: /^分支/ }) as HTMLButtonElement).disabled,
    false,
  );
  await user.click(screen.getByRole('button', { name: '关闭菜单', exact: true }));
  const openMenu = async (name: string) => {
    await user.click(
      within(sidebar).getByRole('button', { name: `项目菜单：${name}`, exact: true }),
    );
    return screen.getByRole('menu', { name: `项目菜单：${name}` });
  };
  // Pin.
  let menu = await openMenu('测试项目');
  await user.click(within(menu).getByRole('menuitem', { name: /置顶/ }));
  await waitFor(() =>
    assert.equal(serverProjects.find((item) => item.id === projectId)?.pinned, true),
  );
  await waitFor(() =>
    assert.equal(state().projects.find((item: any) => item.id === projectId)?.pinned, true),
  );
  // Rename.
  menu = await openMenu('测试项目');
  await user.click(within(menu).getByRole('menuitem', { name: /重命名/ }));
  const renameInput = screen.getByLabelText('新名称', { exact: true }) as HTMLInputElement;
  await user.clear(renameInput);
  await user.type(renameInput, '改名项目');
  await user.click(screen.getByRole('button', { name: '保存', exact: true }));
  await waitFor(() =>
    assert.equal(serverProjects.find((item) => item.id === projectId)?.name, '改名项目'),
  );
  // Branch copies the project and its conversations, and switches to it.
  menu = await openMenu('改名项目');
  await user.click(within(menu).getByRole('menuitem', { name: /^分支/ }));
  await waitFor(() => assert.notEqual(state().activeProjectId, projectId));
  const branchProjectId = state().activeProjectId;
  assert.equal(serverProjects.find((item) => item.id === branchProjectId)?.name, '改名项目 分支');
  assert.ok(
    [...serverConversations.values()].some(
      (chat) => chat.projectId === branchProjectId && chat.messages.length === 2,
    ),
  );
  // Delete the branch project; falls back to a usable project.
  menu = await openMenu('改名项目 分支');
  await user.click(within(menu).getByRole('menuitem', { name: /^删除/ }));
  const dialog = screen.getByRole('dialog', { name: '删除这个项目？' });
  await user.click(within(dialog).getByRole('button', { name: '删除', exact: true }));
  await waitFor(() =>
    assert.equal(
      serverProjects.some((item) => item.id === branchProjectId),
      false,
    ),
  );
  assert.equal(state().activeProjectId, ROOT_PROJECT);
  assert.equal(
    state().projects.some((item: any) => item.id === branchProjectId),
    false,
  );
});

test('幽灵项目（服务端已删、本地缓存残留）删除成功，不报未找到已登记项目', async () => {
  let user = await start();
  await ensureChatProject(user);
  const ghostId = state().activeProjectId;
  assert.notEqual(ghostId, ROOT_PROJECT);
  // Simulate the project being deleted on the server / another client while
  // this browser still has it cached as a registered project.
  serverProjects = serverProjects.filter((item) => item.id !== ghostId);
  cleanup();
  user = await start();
  const sidebar = screen.getByRole('complementary', { name: '工作空间导航' });
  // Demoted to a local project on merge; still visible and deletable.
  await waitFor(() =>
    assert.equal(state().projects.find((item: any) => item.id === ghostId)?.kind, undefined),
  );
  await user.click(
    within(sidebar).getByRole('button', { name: '项目菜单：测试项目', exact: true }),
  );
  const menu = screen.getByRole('menu', { name: '项目菜单：测试项目' });
  await user.click(within(menu).getByRole('menuitem', { name: /^删除/ }));
  const dialog = screen.getByRole('dialog', { name: '删除这个项目？' });
  await user.click(within(dialog).getByRole('button', { name: '删除', exact: true }));
  await waitFor(() =>
    assert.equal(
      state().projects.some((item: any) => item.id === ghostId),
      false,
    ),
  );
  assert.equal(screen.queryByText(/未找到已登记项目/), null);
  assert.equal(state().activeProjectId, ROOT_PROJECT);
});

test('本地演示项目菜单四功能走本地操作', async () => {
  const user = await start();
  const sidebar = screen.getByRole('complementary', { name: '工作空间导航' });
  const openMenu = async (name: string) => {
    await user.click(
      within(sidebar).getByRole('button', { name: `项目菜单：${name}`, exact: true }),
    );
    return screen.getByRole('menu', { name: `项目菜单：${name}` });
  };
  let menu = await openMenu('日常灵感');
  await user.click(within(menu).getByRole('menuitem', { name: /置顶/ }));
  await waitFor(() =>
    assert.equal(state().projects.find((item: any) => item.id === 'daily-ideas')?.pinned, true),
  );
  menu = await openMenu('日常灵感');
  await user.click(within(menu).getByRole('menuitem', { name: /重命名/ }));
  const renameInput = screen.getByLabelText('新名称', { exact: true }) as HTMLInputElement;
  await user.clear(renameInput);
  await user.type(renameInput, '灵感本');
  await user.click(screen.getByRole('button', { name: '保存', exact: true }));
  await waitFor(() =>
    assert.equal(state().projects.find((item: any) => item.id === 'daily-ideas')?.name, '灵感本'),
  );
  menu = await openMenu('灵感本');
  await user.click(within(menu).getByRole('menuitem', { name: /^分支/ }));
  await waitFor(() => assert.ok(state().projects.some((item: any) => item.name === '灵感本 分支')));
  menu = await openMenu('灵感本 分支');
  await user.click(within(menu).getByRole('menuitem', { name: /^删除/ }));
  const dialog = screen.getByRole('dialog', { name: '删除这个项目？' });
  await user.click(within(dialog).getByRole('button', { name: '删除', exact: true }));
  await waitFor(() =>
    assert.equal(
      state().projects.some((item: any) => item.name === '灵感本 分支'),
      false,
    ),
  );
  assert.equal(screen.queryByText(/未找到已登记项目/), null);
});

test('侧边栏菜单在底部空间不够时向上翻转', async () => {
  const user = await start();
  const sidebar = screen.getByRole('complementary', { name: '工作空间导航' });
  const original = window.innerHeight;
  Object.defineProperty(window, 'innerHeight', { value: 200, configurable: true });
  try {
    await user.click(
      within(sidebar).getByRole('button', { name: '项目菜单：默认对话', exact: true }),
    );
    const menu = screen.getByRole('menu', { name: '项目菜单：默认对话' });
    assert.equal(menu.getAttribute('data-placement'), 'up');
    assert.ok(menu.classList.contains('item-menu-up'));
    assert.notEqual((menu as HTMLElement).style.bottom, '');
  } finally {
    Object.defineProperty(window, 'innerHeight', { value: original, configurable: true });
  }
});

test('顶栏项目文件夹弹窗选择项目会话，当前项高亮', async () => {
  serverProjects = [
    {
      id: 'project-picker',
      name: '弹窗项目',
      directory: '/root/弹窗项目',
      createdAt: new Date().toISOString(),
      directoryStatus: 'ready',
    },
  ];
  serverConversations.set(
    'conversation-picker',
    conversationRecord('conversation-picker', 'project-picker', '弹窗里的会话'),
  );
  const user = await start();
  await waitFor(() =>
    assert.ok(state().projects.some((project: any) => project.id === 'project-picker')),
  );
  await user.click(screen.getByRole('button', { name: '选择项目会话', exact: true }));
  const dialog = screen.getByRole('dialog', { name: '选择项目会话' });
  // Current root conversation is highlighted in the picker.
  assert.ok(within(dialog).getByLabelText('当前会话'));
  await user.click(
    within(dialog).getByRole('button', { name: '展开项目「弹窗项目」的会话', exact: true }),
  );
  await user.click(within(dialog).getByRole('button', { name: '弹窗里的会话', exact: true }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  assert.equal(state().activeProjectId, 'project-picker');
  assert.equal(state().activeConversationId, 'conversation-picker');
  assert.equal(document.querySelector('.chat-topbar-project')?.textContent, '弹窗项目');
});

test('侧边抽屉删除当前项目后抽屉不关闭，自动切默认项目', async () => {
  const user = await start();
  await ensureChatProject(user);
  const projectId = state().activeProjectId;
  await user.click(screen.getByRole('button', { name: '展开导航', exact: true }));
  const sidebar = screen.getByRole('complementary', { name: '工作空间导航' });
  assert.ok(sidebar.classList.contains('open'));
  await user.click(
    within(sidebar).getByRole('button', { name: '项目菜单：测试项目', exact: true }),
  );
  const menu = screen.getByRole('menu', { name: '项目菜单：测试项目' });
  await user.click(within(menu).getByRole('menuitem', { name: /^删除/ }));
  const dialog = screen.getByRole('dialog', { name: '删除这个项目？' });
  await user.click(within(dialog).getByRole('button', { name: '删除', exact: true }));
  await waitFor(() =>
    assert.equal(
      state().projects.some((project: any) => project.id === projectId),
      false,
    ),
  );
  assert.equal(state().activeProjectId, ROOT_PROJECT);
  // Drawer stays open and usable after deletion.
  assert.ok(sidebar.classList.contains('open'));
  assert.ok(within(sidebar).getByRole('button', { name: '新建项目', exact: true }));
});

test('AI 回复 Markdown 渲染：表格/代码复制/图片灯箱/XSS 消毒，用户消息纯文本', async () => {
  const now = new Date().toISOString();
  const root = serverConversations.get(ROOT_CONVERSATION)!;
  root.messages = [
    {
      id: 'md-user',
      role: 'user',
      text: '**用户粗体不应渲染**',
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'md-assistant',
      role: 'assistant',
      text: [
        '# 标题一',
        '',
        '| 列A | 列B |',
        '| --- | --- |',
        '| 甲 | 乙 |',
        '',
        '- [x] 已完成任务',
        '- ~~删除线~~ 与 `行内代码`',
        '',
        '```js',
        'const answer = 42; // 注释',
        '```',
        '',
        '![示例图](https://example.com/pic.png)',
        '',
        '![坏图](https://example.com/broken.png)',
        '',
        '[危险链接](javascript:alert(1)) 与 <script>alert(2)</script>',
      ].join('\n'),
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
  ];
  let copied = '';
  const user = await start();
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async (text: string) => (copied = text) },
    configurable: true,
  });
  // Markdown chunk is lazy-loaded; wait for the rendered table.
  const table = await screen.findByRole('table');
  assert.ok(within(table).getByText('列A', { exact: true }));
  assert.ok(within(table).getByText('乙', { exact: true }));
  assert.ok(screen.getByRole('heading', { name: /标题一/ }));
  assert.ok(document.querySelector('.markdown-body del'));
  assert.ok(document.querySelector('.md-inline-code'));
  const checkbox = document.querySelector(
    ".markdown-body input[type='checkbox']",
  ) as HTMLInputElement;
  assert.equal(checkbox.checked, true);
  assert.equal(checkbox.disabled, true);
  // Code block: language label, highlighted keyword, copy button.
  const codeBlock = document.querySelector('.md-codeblock')!;
  assert.equal(codeBlock.getAttribute('data-language'), 'js');
  assert.ok(codeBlock.querySelector('.tok-keyword'));
  await user.click(within(codeBlock as HTMLElement).getByRole('button', { name: '复制代码' }));
  await waitFor(() => assert.match(copied, /const answer = 42;/));
  assert.ok(within(codeBlock as HTMLElement).getByText('已复制', { exact: true }));
  // Image lightbox opens and closes.
  await user.click(screen.getByRole('button', { name: '放大图片：示例图', exact: true }));
  const lightbox = screen.getByRole('dialog', { name: '示例图' });
  assert.ok(within(lightbox).getByRole('img', { name: '示例图' }));
  await user.click(within(lightbox).getByRole('button', { name: '关闭图片预览', exact: true }));
  assert.equal(screen.queryByRole('dialog', { name: '示例图' }), null);
  // Broken image falls back to a placeholder.
  const broken = screen.getByRole('img', { name: '坏图' });
  fireEvent.error(broken);
  await waitFor(() => assert.ok(screen.getByText(/图片加载失败：坏图/)));
  // XSS: javascript: link is not an anchor, raw script is not rendered.
  assert.equal(document.querySelector('.markdown-body script'), null);
  assert.equal(
    [...document.querySelectorAll('.markdown-body a')].some((anchor) =>
      (anchor.getAttribute('href') ?? '').startsWith('javascript:'),
    ),
    false,
  );
  assert.ok(document.querySelector('.md-link-blocked'));
  // User message stays literal plain text.
  assert.ok(screen.getByText('**用户粗体不应渲染**', { exact: true }));
  assert.equal(document.querySelector('.message-user .markdown-body'), null);
});

test('流式期间纯文本+思考折叠，完成后再完整 Markdown 渲染', async () => {
  const { ChatPage } = await import('../apps/web/src/pages/Chat');
  const project: any = {
    id: ROOT_PROJECT,
    name: '默认对话',
    directory: '/root',
    kind: 'root',
    color: 'purple',
    favorite: false,
    conversations: [],
  };
  const baseProps = {
    project,
    notify: () => {},
    hints: true,
    connected: true,
    chatReady: true,
    stopStreaming: () => {},
    sendMessage: async () => true,
    retryMessage: () => {},
    openMigration: () => {},
    openStatus: () => {},
  };
  const streamingConversation: any = {
    id: ROOT_CONVERSATION,
    title: '新的对话',
    storage: 'server',
    messages: [],
  };
  project.conversations = [streamingConversation];
  let view: ReturnType<typeof render>;
  await act(async () => {
    view = render(
      <ChatPage
        {...baseProps}
        conversation={streamingConversation}
        sending
        streaming={{ text: '**还没写完', reasoning: '先想一想', toolSteps: [], approvals: [] }}
      />,
    );
  });
  // Streaming: literal plain text (no markdown), reasoning folded by default.
  assert.ok(screen.getByText('**还没写完', { exact: true }));
  assert.equal(document.querySelector('.markdown-body'), null);
  const process = document.querySelector('details.turn-process') as HTMLDetailsElement;
  assert.ok(process);
  assert.equal(process.open, false);
  assert.ok(within(process).getByText('先想一想', { exact: true }));
  // Completed: same content renders as markdown.
  const doneConversation: any = {
    ...streamingConversation,
    messages: [
      {
        id: 'done-1',
        role: 'assistant',
        text: '**写完了**',
        status: 'completed',
        kind: 'message',
      },
    ],
  };
  await act(async () => {
    view!.rerender(<ChatPage {...baseProps} conversation={doneConversation} sending={false} />);
  });
  await waitFor(() => assert.ok(document.querySelector('.markdown-body strong')));
  assert.equal(document.querySelector('.markdown-body strong')?.textContent, '写完了');
});

test('Markdown 加强：公式/脚注/目录锚点/代码折叠与 diff/外链图标，统计卡片缩小', async () => {
  const now = new Date().toISOString();
  const root = serverConversations.get(ROOT_CONVERSATION)!;
  const longCode = Array.from({ length: 24 }, (_, index) => `line${index + 1}();`).join('\n');
  root.messages = [
    {
      id: 'md2-assistant',
      role: 'assistant',
      text: [
        '# 第一章',
        '',
        '行内公式 $E = mc^2$ 与脚注[^1]，还有[外链](https://example.com)。',
        '',
        '$$',
        '\\int_0^1 x^2 dx = \\frac{1}{3}',
        '$$',
        '',
        '## 第二章',
        '',
        '> 引用一句',
        '',
        '### 第三章',
        '',
        '```diff',
        '-旧行',
        '+新行',
        '@@ -1 +1 @@',
        '```',
        '',
        '```js',
        longCode,
        '```',
        '',
        '[^1]: 脚注内容在这里',
      ].join('\n'),
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
  ];
  const user = await start();
  // KaTeX plugins are lazy-loaded only for math messages.
  await waitFor(() => assert.ok(document.querySelector('.markdown-body .katex')));
  assert.ok(document.querySelector('.markdown-body .katex-display'));
  // Footnote reference + definition, in-page anchor (no new tab).
  const footnoteRef = document.querySelector(
    ".markdown-body sup a[href^='#user-content-fn']",
  ) as HTMLAnchorElement;
  assert.ok(footnoteRef);
  assert.equal(footnoteRef.target, '');
  assert.ok(screen.getByText(/脚注内容在这里/));
  // TOC appears for >=3 headings and heading anchors exist.
  const toc = document.querySelector('details.md-toc')!;
  assert.ok(toc);
  assert.ok(within(toc as HTMLElement).getByRole('link', { name: '第二章' }));
  assert.ok(screen.getByRole('link', { name: '跳转到「第一章」' }));
  // External link gets an icon; blockquote renders.
  assert.ok(document.querySelector('.md-external-icon'));
  assert.ok(document.querySelector('.markdown-body blockquote'));
  // Diff lines are tinted.
  const diffBlock = document.querySelector(".md-codeblock[data-language='diff']")!;
  assert.ok(diffBlock.querySelector('.md-diff-add'));
  assert.ok(diffBlock.querySelector('.md-diff-del'));
  assert.ok(diffBlock.querySelector('.md-diff-hunk'));
  // Long code folds to a preview and expands; line numbers toggle on.
  const longBlock = document.querySelector(".md-codeblock[data-language='js']")!;
  assert.equal(longBlock.querySelectorAll('.md-code-line').length, 12);
  await user.click(
    within(longBlock as HTMLElement).getByRole('button', { name: /展开全部 24 行/ }),
  );
  assert.equal(longBlock.querySelectorAll('.md-code-line').length, 24);
  await user.click(within(longBlock as HTMLElement).getByRole('button', { name: '切换行号' }));
  assert.equal(longBlock.querySelectorAll('.md-line-number').length, 24);
  // Stat popover card shrank one notch (320px cap, tighter padding/type).
  const { readFileSync } = await import('node:fs');
  const styles = readFileSync(new URL('../apps/web/src/styles.css', import.meta.url), 'utf8');
  assert.ok(styles.includes('width: min(320px, calc(100vw - 24px))'));
  assert.match(styles, /\.stat-popover \{[^}]*padding: 14px 16px/);
  assert.match(styles, /\.stat-row \{[^}]*font-size: 13\.5px/);
  assert.doesNotMatch(styles, /width: min\(9[24]vw, 400px\)/);
});

test('审批卡过期后显示默认拒绝且按钮不可点', async () => {
  const { ChatPage } = await import('../apps/web/src/pages/Chat');
  const project: any = {
    id: ROOT_PROJECT,
    name: '默认对话',
    directory: '/root',
    kind: 'root',
    color: 'purple',
    favorite: false,
    conversations: [],
  };
  const conversation: any = {
    id: ROOT_CONVERSATION,
    title: '新的对话',
    storage: 'server',
    messages: [],
  };
  project.conversations = [conversation];
  let decided = 0;
  await act(async () => {
    render(
      <ChatPage
        project={project}
        conversation={conversation}
        notify={() => {}}
        hints
        connected
        chatReady
        sending
        streaming={{
          text: '',
          reasoning: '',
          toolSteps: [
            {
              callId: 'c-exp',
              name: 'shell_exec',
              argumentsSummary: 'command=echo hi',
              risk: 'execute',
              status: 'awaiting_approval',
            },
          ],
          approvals: [
            {
              approvalId: 'expired-approval',
              callId: 'c-exp',
              name: 'shell_exec',
              arguments: { command: 'echo hi' },
              summary: 'command=echo hi',
              risk: 'execute',
              expiresAt: new Date(Date.now() - 1000).toISOString(),
            },
          ],
        }}
        stopStreaming={() => {}}
        decideApproval={() => {
          decided += 1;
        }}
        sendMessage={async () => true}
        retryMessage={() => {}}
        openMigration={() => {}}
        openStatus={() => {}}
      />,
    );
  });
  // Expired approval collapses too, with a gray 已超时 badge.
  const card = await screen.findByRole('group', { name: '工具审批 shell_exec' });
  const timeoutBadge = within(card).getByText('已超时', { exact: true });
  assert.match(timeoutBadge.className, /badge-gray/);
  assert.equal(within(card).queryByLabelText('工具参数'), null);
  await act(async () =>
    fireEvent.click(
      within(card).getByRole('button', { name: '展开权限申请 shell_exec', exact: true }),
    ),
  );
  assert.ok(within(card).getByText('审批已超时，默认拒绝，未执行。', { exact: true }));
  assert.equal(within(card).queryByRole('button', { name: /允许执行|拒绝执行/ }), null);
  assert.equal(decided, 0);
});

test('助手媒体：视频/音频播放器与文件预览卡走项目媒体约定', async () => {
  const { MarkdownMessage, mediaUrl } = await import('../apps/web/src/Markdown');
  assert.equal(
    mediaUrl('out/clip.mp4', 'conv-1'),
    '/api/media?conversationId=conv-1&path=out%2Fclip.mp4',
  );
  assert.equal(mediaUrl('https://example.com/a.mp4', 'conv-1'), 'https://example.com/a.mp4');
  // react-markdown percent-encodes Chinese destinations; mediaUrl must
  // decode once, not double-encode (that 404'd the file-card excerpt).
  assert.equal(
    mediaUrl('%E4%BC%98%E5%8C%96%E9%9C%80%E6%B1%82.md', 'conv-1'),
    `/api/media?conversationId=conv-1&path=${encodeURIComponent('优化需求.md')}`,
  );
  assert.equal(
    mediaUrl('/data/data/com.maigent.host/files/workspace/优化需求.md', 'conv-1', true),
    `/api/media?conversationId=conv-1&path=${encodeURIComponent('/data/data/com.maigent.host/files/workspace/优化需求.md')}&download=1`,
  );
  assert.equal(mediaUrl('/settings', 'conv-1'), '/settings');
  await act(async () => {
    render(
      <MarkdownMessage
        conversationId="conv-1"
        text={'![演示](out/clip.mp4)\n\n![语音](out/voice.mp3)\n\n[报告.pdf](out/report.pdf)'}
      />,
    );
  });
  const video = document.querySelector('video.md-video') as HTMLVideoElement;
  assert.ok(video);
  assert.ok(video.src.includes('/api/media?conversationId=conv-1'));
  assert.equal(video.controls, true);
  const audio = document.querySelector('audio.md-audio') as HTMLAudioElement;
  assert.ok(audio);
  assert.equal(audio.controls, true);
  // File card opens the read-only preview (download lives inside it).
  const card = screen.getByRole('button', { name: '预览 report.pdf', exact: true });
  assert.ok(card.className.includes('file-card-open'));
});

test('吐字队列：批式增量逐帧释放，单帧≤5字，间隔≤2帧，屏障保序', async () => {
  const { StreamSmoother, splitStreamingBlocks } = await import('../apps/web/src/stream-smoother');
  const frames: Array<() => void> = [];
  const emitted: string[] = [];
  const order: string[] = [];
  const smoother = new StreamSmoother(
    (kind, text) => {
      emitted.push(text);
      order.push(`${kind}:${text}`);
    },
    (callback) => {
      frames.push(callback);
      return frames.length;
    },
    () => {},
  );
  const pump = (count: number) => {
    for (let index = 0; index < count; index++) {
      const callbacks = frames.splice(0);
      if (!callbacks.length) break;
      for (const callback of callbacks) callback();
    }
  };
  // One 30-char batch (a 300-1000ms upstream lump) must not land at once.
  smoother.pushText('text', '一二三四五六七八九十'.repeat(3));
  let lastGrowthFrame = -1;
  let frameIndex = 0;
  while (smoother.pendingChars > 0 && frameIndex < 200) {
    const before = emitted.join('').length;
    pump(1);
    frameIndex += 1;
    const grew = emitted.join('').length - before;
    assert.ok(grew <= 5, `单帧新增 ${grew} 字超过 5`);
    if (grew > 0) {
      if (lastGrowthFrame >= 0)
        assert.ok(frameIndex - lastGrowthFrame <= 2, 'DOM 增长间隔超过 2 帧（约 33ms）');
      lastGrowthFrame = frameIndex;
    }
  }
  assert.equal(emitted.join(''), '一二三四五六七八九十'.repeat(3));
  assert.ok(frameIndex > 6, '批量文本应摊到多帧释放，而不是一帧蹦出');
  // Barrier events keep occurrence order behind queued text.
  order.length = 0;
  smoother.pushText('text', '第一段话。');
  smoother.pushEvent(() => order.push('approval'));
  smoother.pushText('text', '第二段话。');
  const drained = smoother.finish();
  pump(50);
  await drained;
  assert.equal(order.join('|'), 'text:第一段话。|approval|text:第二段话。');
  // Stable-block split: finished paragraphs/headings are stable, the
  // in-progress tail (incl. unclosed fence/table) stays tail.
  assert.deepEqual(splitStreamingBlocks('第一段。\n\n第二段还没写完'), {
    stable: ['第一段。'],
    tail: '第二段还没写完',
  });
  assert.deepEqual(splitStreamingBlocks('# 标题\n正文继续'), {
    stable: ['# 标题'],
    tail: '正文继续',
  });
  const fenced = splitStreamingBlocks('说明。\n\n```js\nconst a = 1;\n\nconst b = 2;');
  assert.deepEqual(fenced.stable, ['说明。']);
  assert.ok(fenced.tail.startsWith('```js'));
  const table = splitStreamingBlocks('如下：\n\n| 甲 | 乙 |\n| --- | --- |\n| 1 | 2 |');
  assert.deepEqual(table.stable, ['如下：']);
  assert.ok(table.tail.startsWith('| 甲 |'));
});

test('流式增量 Markdown：稳定块定稿渲染，尾部纯文本；上滚解除吸底', async () => {
  const { ChatPage } = await import('../apps/web/src/pages/Chat');
  const project: any = {
    id: ROOT_PROJECT,
    name: '默认对话',
    directory: '/root',
    kind: 'root',
    color: 'purple',
    favorite: false,
    conversations: [],
  };
  const conversation: any = {
    id: ROOT_CONVERSATION,
    title: '新的对话',
    storage: 'server',
    messages: [],
  };
  project.conversations = [conversation];
  const baseProps = {
    project,
    conversation,
    notify: () => {},
    hints: true,
    connected: true,
    chatReady: true,
    sending: true,
    stopStreaming: () => {},
    sendMessage: async () => true,
    retryMessage: () => {},
    openMigration: () => {},
    openStatus: () => {},
  };
  let view: ReturnType<typeof render>;
  await act(async () => {
    view = render(
      <ChatPage
        {...baseProps}
        streaming={{
          text: '第一段**粗体**。\n\n第二段还没写完',
          reasoning: '',
          toolSteps: [],
          approvals: [],
        }}
      />,
    );
  });
  // Finished block renders as Markdown, tail stays literal plain text.
  await waitFor(() => assert.ok(document.querySelector('.markdown-body strong')));
  assert.equal(document.querySelector('.markdown-body strong')?.textContent, '粗体');
  assert.ok(screen.getByText('第二段还没写完', { exact: true }));
  // User scrolls up during output: pin releases, jump button appears,
  // further streaming growth must not drag the view back down.
  const body = document.querySelector('.conversation-body') as HTMLDivElement;
  let scrollToCalls = 0;
  Object.defineProperty(body, 'scrollHeight', { value: 1000, configurable: true });
  Object.defineProperty(body, 'clientHeight', { value: 400, configurable: true });
  body.scrollTop = 0;
  (body as any).scrollTo = () => {
    scrollToCalls += 1;
  };
  await act(async () => {
    fireEvent.scroll(body);
  });
  assert.ok(screen.getByRole('button', { name: '回到底部' }));
  await act(async () => {
    view!.rerender(
      <ChatPage
        {...baseProps}
        streaming={{
          text: '第一段**粗体**。\n\n第二段还没写完，继续输出更多内容。',
          reasoning: '',
          toolSteps: [],
          approvals: [],
        }}
      />,
    );
  });
  assert.equal(scrollToCalls, 0, '上滚后不应再自动吸底');
  const user = userEvent.setup({ document: dom.window.document });
  await user.click(screen.getByRole('button', { name: '回到底部' }));
  assert.equal(scrollToCalls, 1);
  assert.equal(screen.queryByRole('button', { name: '回到底部' }), null);
  // Bottom gap true fix: block scroller (padding on a stretched flex
  // child is eaten by overflow), real end spacer, measured composer.
  const { readFileSync } = await import('node:fs');
  const styles = readFileSync(new URL('../apps/web/src/styles.css', import.meta.url), 'utf8');
  assert.ok(styles.includes('.conversation-body.has-messages'));
  assert.ok(styles.includes('scroll-padding-bottom: calc(var(--composer-height) + 24px)'));
  assert.ok(styles.includes('.messages-end-spacer'));
  assert.ok(styles.includes('height: calc(32px + env(safe-area-inset-bottom))'));
  assert.ok(document.querySelector('.messages-end-spacer'), '消息末尾应有间隔块');
  const panel = document.querySelector('.conversation-panel') as HTMLElement;
  assert.match(panel.style.getPropertyValue('--composer-height'), /^\d+px$/);
});

test('键盘弹出不误触发回到底部；跟随最新行，上滚才停用跟随', async () => {
  const { ChatPage } = await import('../apps/web/src/pages/Chat');
  const conversation: any = {
    id: ROOT_CONVERSATION,
    title: '新的对话',
    storage: 'server',
    messages: [],
  };
  const project: any = {
    id: ROOT_PROJECT,
    name: '默认对话',
    directory: '/root',
    kind: 'root',
    color: 'purple',
    favorite: false,
    conversations: [conversation],
  };
  const props = {
    project,
    conversation,
    notify: () => {},
    hints: true,
    connected: true,
    chatReady: true,
    sending: true,
    stopStreaming: () => {},
    sendMessage: async () => true,
    retryMessage: () => {},
    openMigration: () => {},
    openStatus: () => {},
  };
  let view: ReturnType<typeof render>;
  await act(async () => {
    view = render(
      <ChatPage
        {...props}
        streaming={{ text: '第一行', reasoning: '', toolSteps: [], approvals: [] }}
      />,
    );
  });
  const body = document.querySelector('.conversation-body') as HTMLDivElement;
  Object.defineProperty(body, 'scrollHeight', { value: 1000, configurable: true });
  Object.defineProperty(body, 'clientHeight', { value: 400, configurable: true });
  body.scrollTop = 600;
  await act(async () => {
    fireEvent.scroll(body);
  });
  // Untouched screen: new output glues to the latest line.
  body.scrollTop = 600;
  await act(async () => {
    view!.rerender(
      <ChatPage
        {...props}
        streaming={{ text: '第一行\n第二行', reasoning: '', toolSteps: [], approvals: [] }}
      />,
    );
  });
  await waitFor(() => assert.equal(body.scrollTop, 1000, '流式输出应自动上滚到最新行'));
  // Soft keyboard opens: clientHeight shrinks, distance grows, but it
  // is not a user scroll — no jump button, view re-glues to bottom.
  Object.defineProperty(body, 'clientHeight', { value: 200, configurable: true });
  body.scrollTop = 600;
  await act(async () => {
    fireEvent.scroll(body);
  });
  assert.equal(screen.queryByRole('button', { name: '回到底部' }), null, '键盘 resize 不误触发');
  assert.equal(body.scrollTop, 1000, '键盘弹出后仍贴最新行');
  // Genuine scroll-up releases the pin and shows the button.
  body.scrollTop = 100;
  await act(async () => {
    fireEvent.scroll(body);
  });
  assert.ok(screen.getByRole('button', { name: '回到底部' }));
});

test('消息底部输出数据与复制按钮（AI 与用户）', async () => {
  const { ChatPage } = await import('../apps/web/src/pages/Chat');
  const copied: string[] = [];
  const conversation: any = {
    id: ROOT_CONVERSATION,
    title: '新的对话',
    storage: 'server',
    messages: [
      {
        id: 'u1',
        role: 'user',
        text: '主人说的话',
        status: 'completed',
        kind: 'message',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: 'a1',
        role: 'assistant',
        text: '回复正文',
        status: 'completed',
        kind: 'message',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        stats: {
          model: 'example/model-x',
          durationMs: 4200,
          promptTokens: 100,
          completionTokens: 50,
          totalTokens: 150,
        },
        toolSteps: [{ name: 'file_read', status: 'succeeded', durationMs: 10, summary: 'ok' }],
      },
    ],
  };
  const project: any = {
    id: ROOT_PROJECT,
    name: '默认对话',
    directory: '/root',
    kind: 'root',
    color: 'purple',
    favorite: false,
    conversations: [conversation],
  };
  await act(async () => {
    render(
      <ChatPage
        project={project}
        conversation={conversation}
        notify={() => {}}
        hints={true}
        connected={true}
        chatReady={true}
        sending={false}
        stopStreaming={() => {}}
        sendMessage={async () => true}
        retryMessage={() => {}}
        openMigration={() => {}}
        openStatus={() => {}}
      />,
    );
  });
  // Action row order: [重写] [复制] [耗时药丸]; stats pill shows only
  // duration, messy one-line stats text is gone until expanded.
  assert.equal(document.querySelector('.message-stats'), null);
  const actions = document.querySelector('.message-actions');
  assert.ok(actions, '回复操作行应存在');
  const actionLabels = [
    ...actions!.querySelectorAll(':scope > button, :scope > span > button'),
  ].map((button) => button.textContent?.trim());
  assert.deepEqual(actionLabels.slice(0, 3), ['重写', '复制', '耗时 4s']);
  const pill = screen.getByRole('button', { name: '展开输出数据' });
  assert.match(pill.textContent ?? '', /耗时 4s/);
  assert.equal(document.querySelector('.message-stats-card'), null);
  // Card pops UPWARD as an overlay: absolute above the pill, no
  // downward layout expansion, no bounce animation.
  const { readFileSync } = await import('node:fs');
  const styles = readFileSync(new URL('../apps/web/src/styles.css', import.meta.url), 'utf8');
  const cardRule = styles.match(/\.message-stats-card \{([^}]*)\}/)?.[1] ?? '';
  assert.match(cardRule, /position:\s*absolute/);
  assert.match(cardRule, /bottom:\s*calc\(100% \+ 8px\)/);
  assert.doesNotMatch(cardRule, /animation|transition/);
  assert.match(styles, /\.message-stats-popover-wrap \{\s*position:\s*relative/);
  // Overflow guard: card width is clamped to the viewport and the
  // placement flips to right-alignment when the pill sits too far
  // right for a 320px card to fit on its left-anchored side.
  assert.ok(styles.includes('max-width: calc(100vw - 24px)'), '浮层宽度应 clamp 到视口内');
  assert.match(styles, /\.message-stats-card\.align-right \{[^}]*right: 0/);
  assert.ok(styles.includes('max-width: min(220px, 42vw)'), '模型选择应 clamp 防溢出');
  const wrap = pill.parentElement as HTMLElement;
  const originalRect = wrap.getBoundingClientRect.bind(wrap);
  const originalWidth = Object.getOwnPropertyDescriptor(dom.window, 'innerWidth');
  Object.defineProperty(dom.window, 'innerWidth', { value: 400, configurable: true });
  Object.defineProperty(document.documentElement, 'clientWidth', {
    value: 400,
    configurable: true,
  });
  wrap.getBoundingClientRect = () =>
    ({
      left: 300,
      right: 390,
      top: 0,
      bottom: 20,
      width: 90,
      height: 20,
      x: 300,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
  const user = userEvent.setup({ document: dom.window.document });
  await user.click(pill);
  const card = document.querySelector('.message-stats-card') as HTMLElement;
  assert.equal(card.dataset.align, 'right', '靠右时应翻转右对齐向左展开');
  assert.ok(Number.parseFloat(card.style.width) <= 390 - 12, '卡片宽度应 clamp 到可用空间内');
  wrap.getBoundingClientRect = originalRect;
  if (originalWidth) Object.defineProperty(dom.window, 'innerWidth', originalWidth);
  // @ts-expect-error test cleanup of the mocked viewport width
  delete document.documentElement.clientWidth;
  assert.ok(card, '点击药丸应弹出数据卡片');
  assert.match(card!.textContent ?? '', /example\/model-x/);
  assert.match(card!.textContent ?? '', /输入100 tok/);
  assert.match(card!.textContent ?? '', /输出50 tok/);
  assert.match(card!.textContent ?? '', /工具1 步/);
  await user.click(screen.getByRole('button', { name: '收起输出数据' }));
  assert.equal(document.querySelector('.message-stats-card'), null, '再点药丸应收起');
  // Outside tap and Esc also close the overlay.
  await user.click(screen.getByRole('button', { name: '展开输出数据' }));
  assert.ok(document.querySelector('.message-stats-card'));
  await user.click(document.body);
  assert.equal(document.querySelector('.message-stats-card'), null, '点外部应关闭浮层');
  await user.click(screen.getByRole('button', { name: '展开输出数据' }));
  assert.ok(document.querySelector('.message-stats-card'));
  await user.keyboard('{Escape}');
  assert.equal(document.querySelector('.message-stats-card'), null, 'Esc 应关闭浮层');
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async (text: string) => copied.push(text) },
    configurable: true,
  });
  await user.click(screen.getByRole('button', { name: '复制回复' }));
  await user.click(screen.getByRole('button', { name: '复制我的消息' }));
  assert.deepEqual(copied, ['回复正文', '主人说的话']);
});

test('发送一次就发（防失焦移位）；暂停先弹窗确认', async () => {
  const { ChatPage } = await import('../apps/web/src/pages/Chat');
  const conversation: any = {
    id: ROOT_CONVERSATION,
    title: '新的对话',
    storage: 'server',
    messages: [],
  };
  const project: any = {
    id: ROOT_PROJECT,
    name: '默认对话',
    directory: '/root',
    kind: 'root',
    color: 'purple',
    favorite: false,
    conversations: [conversation],
  };
  let sends = 0;
  let stops = 0;
  const base = {
    project,
    conversation,
    notify: () => {},
    hints: true,
    connected: true,
    chatReady: true,
    stopStreaming: () => {
      stops += 1;
    },
    sendMessage: async () => {
      sends += 1;
      return true;
    },
    retryMessage: () => {},
    openMigration: () => {},
    openStatus: () => {},
  };
  let view: ReturnType<typeof render>;
  await act(async () => {
    view = render(<ChatPage {...base} sending={false} />);
  });
  const textbox = screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement;
  assert.equal(textbox.placeholder, '直接输入，开始对话…');
  const user = userEvent.setup({ document: dom.window.document });
  await user.type(textbox, '一次发送');
  const sendButton = screen.getByRole('button', { name: '发送消息', exact: true });
  // mousedown is prevented so the textarea keeps focus and the soft
  // keyboard/composer cannot shift out from under the tap.
  assert.equal(fireEvent.mouseDown(sendButton), false, '发送按钮 mousedown 应被阻止');
  await user.click(sendButton);
  await waitFor(() => assert.equal(sends, 1, '点一次就发送'));
  // Stop asks first; cancel keeps generating, confirm stops.
  await act(async () => {
    view!.rerender(
      <ChatPage
        {...base}
        sending={true}
        streaming={{ text: '输出中', reasoning: '', toolSteps: [], approvals: [] }}
      />,
    );
  });
  await user.click(screen.getByRole('button', { name: '停止生成' }));
  assert.ok(screen.getByRole('alertdialog', { name: '是否暂停生成' }));
  assert.equal(stops, 0, '弹窗未确认不暂停');
  await user.click(screen.getByRole('button', { name: '继续生成' }));
  assert.equal(screen.queryByRole('alertdialog', { name: '是否暂停生成' }), null);
  assert.equal(stops, 0);
  await user.click(screen.getByRole('button', { name: '停止生成' }));
  await user.click(screen.getByRole('button', { name: '暂停', exact: true }));
  assert.equal(stops, 1, '确认后才暂停');
});

function seedThreeTurns() {
  const now = new Date().toISOString();
  const chat = conversationRecord(ROOT_CONVERSATION);
  chat.messages = [
    ['u1', 'user', '第一问'],
    ['a1', 'assistant', '回复一'],
    ['u2', 'user', '第二问'],
    ['a2', 'assistant', '回复二'],
    ['u3', 'user', '第三问'],
    ['a3', 'assistant', '回复三'],
  ].map(([id, role, text]) => ({
    id,
    role,
    text,
    status: 'completed',
    kind: 'message',
    createdAt: now,
    updatedAt: now,
  }));
  serverConversations.set(ROOT_CONVERSATION, chat);
  return chat;
}

test('长按菜单分支：确认后切到只保留到该消息的分支会话', async () => {
  seedThreeTurns();
  const user = await start();
  assert.ok(screen.getByText('第三问', { exact: true }));
  const menuButtons = screen.getAllByRole('button', { name: '消息菜单', exact: true });
  assert.equal(menuButtons.length, 3);
  await user.click(menuButtons[1]);
  const menu = screen.getByRole('menu', { name: '消息菜单' });
  await user.click(within(menu).getByRole('menuitem', { name: /^分支/ }));
  const dialog = screen.getByRole('alertdialog', { name: '确认分支' });
  assert.match(dialog.textContent ?? '', /原会话不受影响/);
  await user.click(within(dialog).getByRole('button', { name: '分支', exact: true }));
  await waitFor(() => assert.notEqual(state().activeConversationId, ROOT_CONVERSATION));
  assert.ok(screen.getByText('第二问', { exact: true }));
  assert.equal(screen.queryByText('第三问', { exact: true }), null);
  assert.equal(screen.queryByText('回复二', { exact: true }), null);
  // Original still holds all three turns server-side.
  assert.equal(serverConversations.get(ROOT_CONVERSATION)?.messages.length, 6);
});

test('长按菜单删除：确认后回退到上一轮，后续消息不复活', async () => {
  seedThreeTurns();
  const user = await start();
  const menuButtons = screen.getAllByRole('button', { name: '消息菜单', exact: true });
  await user.click(menuButtons[1]);
  await user.click(
    within(screen.getByRole('menu', { name: '消息菜单' })).getByRole('menuitem', { name: /^删除/ }),
  );
  const dialog = screen.getByRole('alertdialog', { name: '确认删除' });
  assert.match(dialog.textContent ?? '', /回退到上一轮/);
  await user.click(within(dialog).getByRole('button', { name: '删除', exact: true }));
  await waitFor(() => assert.equal(screen.queryByText('第二问', { exact: true }), null));
  assert.ok(screen.getByText('回复一', { exact: true }));
  assert.equal(screen.queryByText('第三问', { exact: true }), null);
  assert.deepEqual(
    serverConversations.get(ROOT_CONVERSATION)?.messages.map((m: any) => m.text),
    ['第一问', '回复一'],
  );
});

test('长按菜单编辑：回填输入框，发送后截断重生成，旧回复留版本', async () => {
  seedThreeTurns();
  const user = await start();
  const menuButtons = screen.getAllByRole('button', { name: '消息菜单', exact: true });
  await user.click(menuButtons[1]);
  await user.click(
    within(screen.getByRole('menu', { name: '消息菜单' })).getByRole('menuitem', { name: /^编辑/ }),
  );
  const dialog = screen.getByRole('alertdialog', { name: '确认编辑' });
  assert.match(dialog.textContent ?? '', /编辑前/);
  await user.click(within(dialog).getByRole('button', { name: '开始编辑', exact: true }));
  const textbox = screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement;
  assert.equal(textbox.value, '第二问', '原消息回填输入框');
  assert.ok(screen.getByText(/正在编辑这条消息/));
  // Nothing truncated until the edited message is actually sent.
  assert.ok(screen.getByText('第三问', { exact: true }));
  await user.clear(textbox);
  await user.type(textbox, '第二问改');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  assert.ok(await screen.findByText('编辑后回复', { exact: true }));
  assert.ok(screen.getByText('第二问改', { exact: true }));
  assert.equal(screen.queryByText('第三问', { exact: true }), null);
  // Same <2/2> under the user message and under the reply.
  assert.equal(screen.getAllByText('2/2', { exact: true }).length, 2, '双入口版本切换');
  assert.equal(screen.queryByText(/正在编辑这条消息/), null);
  // Switching from the user side moves both: old user text + old reply.
  const prevButtons = screen.getAllByRole('button', { name: '上一个版本', exact: true });
  assert.equal(prevButtons.length, 2);
  await user.click(prevButtons[0]);
  await waitFor(() =>
    assert.equal(screen.getAllByText('1/2', { exact: true }).length, 2, '双入口同步到 1/2'),
  );
  assert.ok(screen.getByText('第二问', { exact: true }), '用户文本切回编辑前');
  assert.ok(screen.getByText('回复二', { exact: true }), '回复切回编辑前');
  assert.equal(screen.queryByText('第二问改', { exact: true }), null);
  // Switching from the reply side moves both back.
  const nextButtons = screen.getAllByRole('button', { name: '下一个版本', exact: true });
  await user.click(nextButtons[1]);
  await waitFor(() =>
    assert.equal(screen.getAllByText('2/2', { exact: true }).length, 2, '双入口同步回 2/2'),
  );
  assert.ok(screen.getByText('第二问改', { exact: true }));
  assert.ok(screen.getByText('编辑后回复', { exact: true }));
  // Later turns preserved in the 编辑前 backup branch.
  assert.ok([...serverConversations.values()].some((chat: any) => /编辑前$/.test(chat.title)));
});

test('重写原地覆盖：旧回复立即消失显示正在思考，<2/2> 可切回 1/2 看旧版', async () => {
  const now = new Date().toISOString();
  const chat = conversationRecord(ROOT_CONVERSATION);
  chat.messages = [
    {
      id: 'u-rw',
      role: 'user',
      text: '讲个笑话',
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'a-rw',
      role: 'assistant',
      text: '第一版笑话',
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
  ];
  serverConversations.set(ROOT_CONVERSATION, chat);
  const gate = deferResponse();
  deferredRegenerateResponse = gate;
  const user = await start();
  assert.ok(screen.getByText('第一版笑话', { exact: true }));
  await user.click(screen.getByRole('button', { name: '重写这条回复', exact: true }));
  // Old reply covered immediately, in place, with <2/2> already shown
  // and no second streaming article stacked below.
  await waitFor(() => assert.equal(screen.getAllByText('2/2', { exact: true }).length, 2));
  assert.equal(screen.queryByText('第一版笑话', { exact: true }), null);
  assert.ok(screen.getByText('正在思考', { exact: true, selector: '.streaming-status' }));
  assert.equal(document.querySelectorAll('.message-streaming').length, 0);
  // Peek at the old version mid-generation, then back to the new one.
  await user.click(screen.getAllByRole('button', { name: '上一个版本', exact: true })[0]);
  await waitFor(() => assert.equal(screen.getAllByText('1/2', { exact: true }).length, 2));
  assert.ok(screen.getByText('第一版笑话', { exact: true }));
  await user.click(screen.getAllByRole('button', { name: '下一个版本', exact: true })[1]);
  await waitFor(() => assert.equal(screen.getAllByText('2/2', { exact: true }).length, 2));
  assert.equal(screen.queryByText('第一版笑话', { exact: true }), null);
  // Generation lands in the same spot as the new current version.
  await act(async () => gate.resolve());
  assert.ok(await screen.findByText('重新生成的回复 2', { exact: true }));
  assert.equal(screen.getAllByText('2/2', { exact: true }).length, 2);
  assert.equal(document.querySelectorAll('.user-message-text').length, 1);
});

test('编辑原地覆盖：发送即覆盖旧回复显示正在思考，双 <2/2> 同步 peek', async () => {
  seedThreeTurns();
  const gate = deferResponse();
  deferredEditResponse = gate;
  const user = await start();
  const menuButtons = screen.getAllByRole('button', { name: '消息菜单', exact: true });
  await user.click(menuButtons[1]);
  await user.click(
    within(screen.getByRole('menu', { name: '消息菜单' })).getByRole('menuitem', { name: /^编辑/ }),
  );
  const dialog = screen.getByRole('alertdialog', { name: '确认编辑' });
  await user.click(within(dialog).getByRole('button', { name: '开始编辑', exact: true }));
  const textbox = screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement;
  await user.clear(textbox);
  await user.type(textbox, '第二问改');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  // Edited user text in place, old reply covered by 正在思考, later
  // turns hidden, banner gone, both switchers already at <2/2>.
  assert.ok(await screen.findByText('第二问改', { exact: true }));
  assert.equal(screen.queryByText('回复二', { exact: true }), null, '旧回复立即被覆盖');
  assert.ok(screen.getByText('正在思考', { exact: true, selector: '.streaming-status' }));
  assert.equal(screen.queryByText('第三问', { exact: true }), null, '后续对话不再露出');
  assert.equal(screen.queryByText(/正在编辑这条消息/), null);
  assert.equal(document.querySelectorAll('.message-streaming').length, 0, '没有另起一条');
  assert.equal(screen.getAllByText('2/2', { exact: true }).length, 2, '双 <2/2>');
  // Peek old from either side: both move to 1/2, old pair shows.
  await user.click(screen.getAllByRole('button', { name: '上一个版本', exact: true })[0]);
  await waitFor(() => assert.equal(screen.getAllByText('1/2', { exact: true }).length, 2));
  assert.ok(screen.getByText('第二问', { exact: true }));
  assert.ok(screen.getByText('回复二', { exact: true }));
  await user.click(screen.getAllByRole('button', { name: '下一个版本', exact: true })[1]);
  await waitFor(() => assert.equal(screen.getAllByText('2/2', { exact: true }).length, 2));
  assert.ok(screen.getByText('第二问改', { exact: true }));
  assert.equal(screen.queryByText('回复二', { exact: true }), null);
  await act(async () => gate.resolve());
  assert.ok(await screen.findByText('编辑后回复', { exact: true }));
  assert.equal(screen.getAllByText('2/2', { exact: true }).length, 2);
});

test('对话搜索：抽屉顶部搜索，结果点击跳回会话并高亮命中消息', async () => {
  const chat = conversationRecord('search-ui-chat', ROOT_PROJECT, '紫色独角兽会话');
  const now = new Date().toISOString();
  chat.messages = [
    {
      id: 'search-ui-msg-1',
      role: 'user',
      text: '第一条普通消息',
      attachments: [],
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'search-ui-msg-2',
      role: 'assistant',
      text: '这里有紫色独角兽的答案',
      attachments: [],
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
  ] as any;
  serverConversations.set(chat.id, chat);
  const user = await start();
  await user.type(screen.getByRole('textbox', { name: '搜索对话' }), '紫色独角兽');
  const result = await screen.findByRole('option', { name: /紫色独角兽会话/ });
  assert.ok(within(result).getByText(/这里有紫色独角兽的答案/));
  await user.click(result);
  await waitFor(() => assert.equal(state().activeConversationId, 'search-ui-chat'));
  await waitFor(() => {
    const hit = document.querySelector('.message-search-hit');
    assert.ok(hit, '命中消息高亮');
    assert.equal(hit.getAttribute('data-message-id'), 'search-ui-msg-2');
  });
});

test('对话追加 UI：干活中空输入只有暂停，有内容暂停与发送并排，点发送走追加', async () => {
  const { ChatPage } = await import('../apps/web/src/pages/Chat');
  const conversation: any = {
    id: ROOT_CONVERSATION,
    title: '新的对话',
    storage: 'server',
    messages: [],
  };
  const project: any = {
    id: ROOT_PROJECT,
    name: '默认对话',
    directory: '/root',
    kind: 'root',
    color: 'purple',
    favorite: false,
    conversations: [conversation],
  };
  const appended: string[] = [];
  await act(async () => {
    render(
      <ChatPage
        project={project}
        conversation={conversation}
        notify={() => {}}
        hints
        connected
        chatReady
        sending
        streaming={{ text: '正在干活', reasoning: '', toolSteps: [], approvals: [] }}
        stopStreaming={() => {}}
        sendMessage={async () => true}
        appendMessage={async (_conversation: any, text: string) => {
          appended.push(text);
          return true;
        }}
        retryMessage={() => {}}
        openMigration={() => {}}
        openStatus={() => {}}
      />,
    );
  });
  // Empty composer while working: only pause, no send.
  assert.ok(screen.getByRole('button', { name: '停止生成', exact: true }));
  assert.equal(screen.queryByRole('button', { name: '追加发送', exact: true }), null);
  const user = userEvent.setup({ document: dom.window.document });
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '改成蓝色');
  // Content present: pause shifts aside, send appears next to it.
  assert.ok(screen.getByRole('button', { name: '停止生成', exact: true }));
  const appendButton = screen.getByRole('button', { name: '追加发送', exact: true });
  await user.click(appendButton);
  await waitFor(() => assert.deepEqual(appended, ['改成蓝色']));
  await waitFor(() => assert.ok(screen.getByText(/已追加：改成蓝色/)));
  // Draft cleared after append: back to pause only.
  assert.equal(screen.queryByRole('button', { name: '追加发送', exact: true }), null);
});

test('追加回归：生成中追加不误判空闲，流式输出不截断', async () => {
  scriptedStream = {
    frames: [
      `event: delta\ndata: ${JSON.stringify({ text: '前半段输出' })}\n\n`,
      `event: tool_call\ndata: ${JSON.stringify({ callId: 'bt1', name: 'browser_type', argumentsSummary: 'index=10 text=猫', risk: 'write', status: 'running' })}\n\n`,
    ],
    assistantText: '后半段完成。',
  };
  const user = await start();
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '现在试试');
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitFor(() => assert.ok(screen.getByRole('button', { name: '停止生成', exact: true })));
  await waitFor(() => assert.ok(screen.getByText(/前半段输出/)));
  assert.equal(outbox().length, 1);
  // Append mid-generation: server conversation already contains the
  // original user message, which used to drop the outbox entry and
  // flip the UI to idle, hiding the streaming reply.
  await user.type(screen.getByRole('textbox', { name: '消息内容' }), '把网页页面推送给我');
  await user.click(screen.getByRole('button', { name: '追加发送', exact: true }));
  await waitFor(() => assert.ok(screen.getByText(/已追加：把网页页面推送给我/)));
  assert.equal(outbox().length, 1, '追加后原发送仍在 outbox');
  assert.ok(
    screen.getByRole('button', { name: '停止生成', exact: true }),
    '追加后仍是干活态，有暂停按钮',
  );
  assert.equal(
    screen.getByRole('textbox', { name: '消息内容' }).getAttribute('placeholder'),
    'AI 干活中，可追加纠偏…',
  );
  assert.ok(screen.getByText(/前半段输出/), '流式输出仍在，不被截断');
  await act(async () => finishScriptedStream?.());
  await waitFor(() => assert.ok(screen.getByText(/后半段完成/)));
  await waitFor(() => assert.equal(outbox().length, 0));
  await waitFor(() =>
    assert.equal(screen.queryByRole('button', { name: '停止生成', exact: true }), null),
  );
});

test('文件预览卡：点开只读预览，Markdown 渲染，可关闭', async () => {
  const { FilePreviewCard } = await import('../apps/web/src/Markdown');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response('# 报告标题\n\n正文内容', { status: 200 })) as typeof fetch;
  try {
    await act(async () => {
      render(
        <FilePreviewCard
          target={{
            name: 'report.md',
            url: '/api/media?conversationId=x&path=report.md',
            downloadUrl: '/api/media?conversationId=x&path=report.md&download=1',
          }}
          conversationId="x"
        />,
      );
    });
    // Claude-style card: content excerpt embedded before opening
    // (aria-hidden inside the button, so assert on textContent).
    await waitFor(() => assert.ok(document.body.textContent?.includes('报告标题')));
    assert.ok(document.body.textContent?.includes('正文内容'));
    assert.ok(screen.getByText(/MD · 点开预览/));
    const user = userEvent.setup({ document: dom.window.document });
    await user.click(screen.getByRole('button', { name: '预览 report.md', exact: true }));
    await waitFor(() => assert.ok(screen.getByRole('dialog', { name: '预览 report.md' })));
    await waitFor(() =>
      assert.ok(
        within(screen.getByRole('dialog', { name: '预览 report.md' })).getByText('报告标题'),
      ),
    );
    assert.ok(screen.getByText('只读预览'));
    await user.click(screen.getByRole('button', { name: '关闭预览', exact: true }));
    await waitFor(() =>
      assert.equal(screen.queryByRole('dialog', { name: '预览 report.md' }), null),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('文件预览不自动退出：父级重渲染/消息刷新后仍打开，仅关闭/Esc/背景关', async () => {
  const { MarkdownMessage } = await import('../apps/web/src/Markdown');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response('# 报告标题\n\n正文内容', { status: 200 })) as typeof fetch;
  try {
    const messageText = '报告写好了：[muse-bug-report.md](muse-bug-report.md)';
    let view: ReturnType<typeof render> | undefined;
    await act(async () => {
      view = render(
        <div data-tick={0}>
          <MarkdownMessage text={messageText} conversationId="conv-1" />
        </div>,
      );
    });
    // Excerpt is embedded in the card before any click.
    await waitFor(() => assert.ok(document.body.textContent?.includes('报告标题')));
    const user = userEvent.setup({ document: dom.window.document });
    await user.click(screen.getByRole('button', { name: '预览 muse-bug-report.md', exact: true }));
    await waitFor(() => assert.ok(screen.getByRole('dialog', { name: '预览 muse-bug-report.md' })));
    // Simulate the 3s pending-approval poll / message refresh: parent
    // re-renders repeatedly with fresh wrapper props and a fresh (but
    // equal) message string. The preview must stay open.
    for (let tick = 1; tick <= 3; tick++) {
      await act(async () => {
        view!.rerender(
          <div data-tick={tick}>
            <MarkdownMessage
              text={['报告写好了：[muse-bug-report.md](muse-bug-report.md)'].join('')}
              conversationId="conv-1"
            />
          </div>,
        );
      });
      assert.ok(
        screen.getByRole('dialog', { name: '预览 muse-bug-report.md' }),
        `第 ${tick} 次父级重渲染后预览不应自动退出`,
      );
    }
    // Clicking inside the preview content does not close it.
    const dialog = screen.getByRole('dialog', { name: '预览 muse-bug-report.md' });
    await user.click(within(dialog).getByText('只读预览'));
    assert.ok(screen.getByRole('dialog', { name: '预览 muse-bug-report.md' }));
    // Explicit backdrop click closes.
    const backdrop = document.querySelector('.file-preview-backdrop') as HTMLElement;
    assert.ok(backdrop);
    await user.click(backdrop);
    await waitFor(() =>
      assert.equal(screen.queryByRole('dialog', { name: '预览 muse-bug-report.md' }), null),
    );
    // Reopen, Esc closes.
    await user.click(screen.getByRole('button', { name: '预览 muse-bug-report.md', exact: true }));
    await waitFor(() => assert.ok(screen.getByRole('dialog', { name: '预览 muse-bug-report.md' })));
    await user.keyboard('{Escape}');
    await waitFor(() =>
      assert.equal(screen.queryByRole('dialog', { name: '预览 muse-bug-report.md' }), null),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('全屏预览/大图/弹窗：系统返回先关层不退网页，UI 关闭不留空返回', async () => {
  const { FilePreviewCard } = await import('../apps/web/src/Markdown');
  const { Modal } = await import('../apps/web/src/components');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response('# 报告标题\n\n![图](pic.png)', { status: 200 })) as typeof fetch;
  const marker = () => (window.history.state as any)?.__maigentOverlay;
  const pressBack = async () => {
    await act(async () => {
      window.history.back();
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
  };
  try {
    // Let any history traversal left over from earlier tests settle.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    const baseMarker = marker();
    await act(async () => {
      render(
        <FilePreviewCard
          target={{
            name: 'back-report.md',
            url: '/api/media?conversationId=x&path=back-report.md',
            downloadUrl: '/api/media?conversationId=x&path=back-report.md&download=1',
          }}
          conversationId="x"
        />,
      );
    });
    const user = userEvent.setup({ document: dom.window.document });
    // Open preview: a history entry is pushed.
    await user.click(screen.getByRole('button', { name: '预览 back-report.md', exact: true }));
    await waitFor(() => assert.ok(screen.getByRole('dialog', { name: '预览 back-report.md' })));
    assert.equal(typeof marker(), 'number');
    assert.notEqual(marker(), baseMarker);
    // Nested image lightbox inside the preview.
    const dialog = screen.getByRole('dialog', { name: '预览 back-report.md' });
    await waitFor(() =>
      assert.ok(within(dialog).getByRole('button', { name: '放大图片：图', exact: true })),
    );
    await user.click(within(dialog).getByRole('button', { name: '放大图片：图', exact: true }));
    await waitFor(() => assert.ok(screen.getByRole('dialog', { name: '图' })));
    // Back closes only the lightbox; the preview stays.
    await pressBack();
    await waitFor(() => assert.equal(screen.queryByRole('dialog', { name: '图' }), null));
    assert.ok(screen.getByRole('dialog', { name: '预览 back-report.md' }));
    // Back again closes the preview, landing back on the base entry.
    await pressBack();
    await waitFor(() =>
      assert.equal(screen.queryByRole('dialog', { name: '预览 back-report.md' }), null),
    );
    assert.equal(marker(), baseMarker);
    // Reopen and close via the close button: the pushed entry is
    // consumed, so no empty back step remains.
    await user.click(screen.getByRole('button', { name: '预览 back-report.md', exact: true }));
    await waitFor(() => assert.ok(screen.getByRole('dialog', { name: '预览 back-report.md' })));
    await user.click(screen.getByRole('button', { name: '关闭预览', exact: true }));
    await waitFor(() =>
      assert.equal(screen.queryByRole('dialog', { name: '预览 back-report.md' }), null),
    );
    await waitFor(() => assert.equal(marker(), baseMarker));
    // Reopen and close via Esc: same history cleanup.
    await user.click(screen.getByRole('button', { name: '预览 back-report.md', exact: true }));
    await waitFor(() => assert.ok(screen.getByRole('dialog', { name: '预览 back-report.md' })));
    await user.keyboard('{Escape}');
    await waitFor(() =>
      assert.equal(screen.queryByRole('dialog', { name: '预览 back-report.md' }), null),
    );
    await waitFor(() => assert.equal(marker(), baseMarker));
    cleanup();
    // Generic Modal behaves the same.
    function ModalHarness() {
      const [open, setOpen] = React.useState(true);
      return open ? (
        <Modal title="测试弹窗" onClose={() => setOpen(false)}>
          <p>弹窗内容</p>
        </Modal>
      ) : (
        <p>弹窗已关闭</p>
      );
    }
    await act(async () => {
      render(<ModalHarness />);
    });
    assert.ok(screen.getByRole('dialog'));
    assert.equal(typeof marker(), 'number');
    await pressBack();
    await waitFor(() => assert.ok(screen.getByText('弹窗已关闭')));
    assert.equal(marker(), baseMarker);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('助手多气泡：message_break 分条渲染，标记不显示，流式半截标记不闪现', async () => {
  const { HistorySegments, StreamingText } = await import('../apps/web/src/pages/Chat');
  await act(async () => {
    render(
      <div>
        <HistorySegments
          conversationId="c1"
          segments={[{ type: 'text', text: '结论第一条。<message_break/>细节第二条。' } as any]}
        />
        <StreamingText
          conversationId="c1"
          text={'流式第一条<message_break/>流式第二条<message_br'}
        />
      </div>,
    );
  });
  await waitFor(() => assert.equal(document.querySelectorAll('.assistant-bubble').length, 4));
  const bubbles = [...document.querySelectorAll('.assistant-bubble')].map(
    (node) => node.textContent,
  );
  assert.deepEqual(bubbles, ['结论第一条。', '细节第二条。', '流式第一条', '流式第二条']);
  assert.doesNotMatch(document.body.textContent ?? '', /message_break|message_br/);
  cleanup();

  // File cards are sent separately, not wrapped in a bubble.
  await act(async () => {
    render(
      <HistorySegments
        conversationId="c1"
        segments={[
          { type: 'text', text: '结果在这：\n[测试汇总.md](测试汇总.md)\n文件已落盘。' } as any,
        ]}
      />,
    );
  });
  await waitFor(() => assert.ok(document.querySelector('.assistant-file .file-card')));
  assert.equal(document.querySelector('.assistant-bubble .file-card'), null);
  assert.deepEqual(
    [...document.querySelectorAll('.assistant-bubble')].map((node) => node.textContent),
    ['结果在这：', '文件已落盘。'],
  );
  cleanup();
});

test('图片附件只显示图片：无文件名/文件卡，点开预览', async () => {
  const { FilePreviewCard } = await import('../apps/web/src/Markdown');
  await act(async () => {
    render(
      <FilePreviewCard
        target={{
          name: '60085.jpg',
          url: '/api/media?conversationId=x&path=60085.jpg',
          downloadUrl: '/api/media?conversationId=x&path=60085.jpg&download=1',
          size: 92570,
        }}
        conversationId="x"
      />,
    );
  });
  assert.ok(document.querySelector('.image-only img'));
  assert.equal(document.querySelector('.file-card'), null);
  assert.equal(document.body.textContent?.includes('60085.jpg'), false);
  assert.equal(document.body.textContent?.includes('点开预览'), false);
  const user = userEvent.setup({ document: dom.window.document });
  await user.click(screen.getByRole('button', { name: '查看图片', exact: true }));
  // 3.0.8: straight into the image lightbox — no file/text preview
  // page (no name header, no 只读预览, no download row).
  await waitFor(() => assert.ok(document.querySelector('.md-lightbox img')));
  assert.equal(document.querySelector('.file-preview'), null);
  assert.equal(document.querySelector('.file-preview-backdrop'), null);
  assert.ok(screen.getByRole('dialog', { name: '图片预览', exact: true }));
  assert.equal(document.body.textContent?.includes('60085.jpg'), false);
  assert.equal(document.body.textContent?.includes('只读预览'), false);
  await user.click(screen.getByRole('button', { name: '关闭图片预览', exact: true }));
  await waitFor(() => assert.equal(document.querySelector('.md-lightbox'), null));
  cleanup();
});

test('追加断点气泡：历史 segments 内渲染，独立追加行隐藏', async () => {
  const { ChatPage } = await import('../apps/web/src/pages/Chat');
  const now = new Date().toISOString();
  const conversation: any = {
    id: ROOT_CONVERSATION,
    title: '新的对话',
    storage: 'server',
    messages: [
      {
        id: 'bp-user-1',
        role: 'user',
        text: '假装干活',
        status: 'completed',
        kind: 'message',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'bp-append-1',
        role: 'user',
        text: '追加测试XYZ',
        append: true,
        status: 'completed',
        kind: 'message',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'bp-assistant-1',
        role: 'assistant',
        text: '干活中收到追加测试XYZ，已回应',
        segments: [
          { type: 'text', text: '干活中' },
          { type: 'append', messageId: 'bp-append-1', text: '追加测试XYZ' },
          { type: 'text', text: '收到追加测试XYZ，已回应' },
        ],
        status: 'completed',
        kind: 'message',
        createdAt: now,
        updatedAt: now,
      },
    ],
  };
  const project: any = {
    id: ROOT_PROJECT,
    name: '默认对话',
    directory: '/root',
    kind: 'root',
    color: 'purple',
    favorite: false,
    conversations: [conversation],
  };
  await act(async () => {
    render(
      <ChatPage
        project={project}
        conversation={conversation}
        notify={() => {}}
        hints
        connected
        chatReady
        sending={false}
        stopStreaming={() => {}}
        sendMessage={async () => true}
        appendMessage={async () => true}
        retryMessage={() => {}}
        openMigration={() => {}}
        openStatus={() => {}}
      />,
    );
  });
  await waitFor(() => assert.ok(document.querySelector('.append-bubble')));
  const bubble = document.querySelector('.append-bubble');
  assert.equal(bubble?.textContent, '追加测试XYZ');
  // Standalone append row hidden: only one 追加测试XYZ user bubble,
  // and it sits inside the assistant article between the two texts.
  assert.equal(document.querySelector('[data-message-id="bp-append-1"]'), null);
  const assistantArticle = document.querySelector('[data-message-id="bp-assistant-1"]');
  assert.ok(assistantArticle?.contains(bubble));
  const text = assistantArticle?.textContent ?? '';
  assert.ok(text.indexOf('干活中') < text.indexOf('追加测试XYZ'));
  assert.ok(text.lastIndexOf('追加测试XYZ') < text.indexOf('已回应'));
  cleanup();
});

test('网页卡片与外链：默认内建浏览器打开，不弹窗、不导航工作台', async () => {
  const { HistorySegments } = await import('../apps/web/src/pages/Chat');
  const { LinkOpenDialog } = await import('../apps/web/src/link-open');
  const { MarkdownMessage } = await import('../apps/web/src/Markdown');
  const calls: any[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as any;
  try {
    await act(async () => {
      render(
        <div>
          <LinkOpenDialog />
          <HistorySegments
            conversationId="c1"
            segments={[
              {
                type: 'webpage',
                url: 'https://example.com/',
                title: 'Example Domain',
                message: '看看这个',
                thumbnail: 'aGVsbG8tdGh1bWI=',
              } as any,
              {
                type: 'webpage',
                url: 'https://example.org/',
                title: 'No Preview',
              } as any,
              { type: 'text', text: '链接在这：[示例](https://example.org/page)' } as any,
            ]}
          />
        </div>,
      );
    });
    await waitFor(() => assert.ok(document.querySelector('.webpage-card')));
    assert.match(document.querySelector('.webpage-card')?.textContent ?? '', /Example Domain/);
    assert.match(document.querySelector('.webpage-card')?.textContent ?? '', /看看这个/);
    // 2.7.16: real preview image + full-width 打开浏览器 button;
    // a card without a thumbnail shows the honest placeholder.
    const preview = document.querySelector('.webpage-card-preview img') as HTMLImageElement;
    assert.ok(preview, '带缩略图的卡片要有预览图');
    assert.match(preview.src, /^data:image\/jpeg;base64,aGVsbG8tdGh1bWI=$/);
    assert.ok(document.querySelector('.webpage-card-placeholder'), '无图卡片占位');
    const user = userEvent.setup();
    // 打开浏览器 button -> straight to the built-in browser, no
    // chooser dialog (2.7.17; external lives in the browser menu).
    // Card tap keeps the browser's current page (2.9.0): it must
    // not navigate back to the card url.
    await user.click(document.querySelector('.webpage-card-open') as HTMLElement);
    await waitFor(() =>
      assert.deepEqual(calls.at(-1), {
        url: '/api/browser/open',
        body: { url: 'https://example.com/', mode: 'internal', keepCurrent: true },
      }),
    );
    assert.equal(screen.queryByRole('dialog', { name: '打开链接' }), null);
    // Markdown external link -> also default internal.
    const link = await screen.findByRole('link', { name: /示例/ });
    await user.click(link);
    await waitFor(() =>
      assert.deepEqual(calls.at(-1), {
        url: '/api/browser/open',
        body: { url: 'https://example.org/page', mode: 'internal' },
      }),
    );
    assert.equal(screen.queryByRole('dialog', { name: '打开链接' }), null);
    cleanup();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('输入框草稿按对话持久化：重挂载恢复、切对话隔离、发送后清除、失败保留', async () => {
  const { ChatPage } = await import('../apps/web/src/pages/Chat');
  const {
    composerAttachmentsKey,
    composerDraftKey,
    loadComposerAttachments,
    loadComposerDraft,
    saveComposerAttachments,
    saveComposerDraft,
  } = await import('../apps/web/src/composer-draft');
  const { modelDisplayName } = await import('../apps/web/src/pages/Chat');
  assert.equal(modelDisplayName('lvluo/deepseek-v4.1-flash-1017'), 'deepseek-v4.1-flash-1017');
  assert.equal(modelDisplayName('lvluo/x', 'DeepSeek V4.1 Flash'), 'DeepSeek V4.1 Flash');
  // Carried attachments persist per conversation; junk is dropped.
  saveComposerAttachments('draft-conv-a', [
    { id: 'att-1', name: '照片.jpg', mime: 'image/jpeg', size: 123, kind: 'image' },
    { id: '', name: '坏', mime: '', size: -1, kind: 'file' } as any,
  ]);
  assert.deepEqual(loadComposerAttachments('draft-conv-a'), [
    { id: 'att-1', name: '照片.jpg', mime: 'image/jpeg', size: 123, kind: 'image' },
  ]);
  assert.deepEqual(loadComposerAttachments('draft-conv-b'), []);
  // Helper level: uncreated conversation gets its own slot, empty
  // text leaves no key, and a throwing storage never propagates.
  saveComposerDraft(null, '未建对话的草稿');
  assert.equal(loadComposerDraft(null), '未建对话的草稿');
  assert.equal(loadComposerDraft('some-conversation'), '');
  saveComposerDraft(null, '');
  assert.equal(localStorage.getItem(composerDraftKey(null)), null);
  const realStorage = globalThis.localStorage;
  (globalThis as any).localStorage = {
    getItem() {
      throw new Error('denied');
    },
    setItem() {
      throw new Error('quota');
    },
    removeItem() {
      throw new Error('denied');
    },
  };
  try {
    assert.equal(loadComposerDraft('x'), '');
    saveComposerDraft('x', '写不进去也不崩');
    saveComposerDraft('x', '');
  } finally {
    (globalThis as any).localStorage = realStorage;
  }

  const conversationA: any = {
    id: 'draft-conv-a',
    title: '对话甲',
    storage: 'server',
    messages: [],
  };
  const conversationB: any = {
    id: 'draft-conv-b',
    title: '对话乙',
    storage: 'server',
    messages: [],
  };
  const project: any = {
    id: ROOT_PROJECT,
    name: '默认对话',
    directory: '/root',
    kind: 'root',
    color: 'purple',
    favorite: false,
    conversations: [conversationA, conversationB],
  };
  let sendResult = true;
  const sent: string[] = [];
  const base = {
    project,
    notify: () => {},
    hints: true,
    connected: true,
    chatReady: true,
    sending: false,
    stopStreaming: () => {},
    sendMessage: async (_project: any, _conversation: any, text: string) => {
      sent.push(text);
      return sendResult;
    },
    retryMessage: () => {},
    openMigration: () => {},
    openStatus: () => {},
  };
  const user = userEvent.setup({ document: dom.window.document });
  let view: ReturnType<typeof render>;
  await act(async () => {
    view = render(<ChatPage {...base} conversation={conversationA} />);
  });
  const textbox = () => screen.getByRole('textbox', { name: '消息内容' }) as HTMLTextAreaElement;
  // Carried attachment restored on mount: image shows a thumbnail
  // (so several picks can be told apart), click opens the preview,
  // and the filename is never shown (3.0.6).
  const chip = screen.getByRole('button', { name: '预览附件 照片.jpg', exact: true });
  const thumb = chip.querySelector('img.attachment-thumb') as HTMLImageElement | null;
  assert.ok(thumb);
  assert.match(thumb.getAttribute('src') ?? '', /\/api\/attachments\/draft-conv-a\/att-1$/);
  assert.equal(thumb.getAttribute('alt'), '');
  assert.equal(chip.textContent?.includes('照片.jpg'), false);
  assert.equal(document.querySelector('.attachment-chip-name'), null);
  // 3.0.7: thumbnail is a fixed 72x72 square and the remove X a small
  // 20px circle; no legacy rule may shrink the thumb back to 36px.
  const { readFileSync } = await import('node:fs');
  const thumbStyles = readFileSync(new URL('../apps/web/src/styles.css', import.meta.url), 'utf8');
  assert.match(
    thumbStyles,
    /\.attachment-chip-image \.attachment-thumb \{[\s\S]*?width: 72px;[\s\S]*?height: 72px;/,
  );
  assert.match(
    thumbStyles,
    /\.attachment-chip-image \.attachment-chip-remove \{[\s\S]*?width: 20px;[\s\S]*?height: 20px;/,
  );
  assert.doesNotMatch(thumbStyles, /^\.attachment-thumb \{/m);
  await user.click(chip);
  // 3.0.8: composer image goes straight to the image lightbox, not
  // the file/text preview page.
  assert.ok(await screen.findByRole('dialog', { name: '图片预览', exact: true }));
  assert.ok(document.querySelector('.md-lightbox img'));
  assert.equal(document.querySelector('.file-preview-backdrop'), null);
  await user.click(screen.getByRole('button', { name: '关闭图片预览', exact: true }));
  await waitFor(() => assert.equal(document.querySelector('.md-lightbox'), null));
  await user.type(textbox(), '甲的草稿');
  // Backgrounding flushes the draft (visibilitychange hidden).
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  document.dispatchEvent(new dom.window.Event('visibilitychange'));
  assert.equal(localStorage.getItem(composerDraftKey('draft-conv-a')), '甲的草稿');
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  assert.equal(localStorage.getItem(composerDraftKey('draft-conv-a')), '甲的草稿');
  // Switch to B: empty, its own draft; A untouched.
  await act(async () => {
    view!.rerender(<ChatPage {...base} conversation={conversationB} />);
  });
  assert.equal(textbox().value, '');
  assert.equal(screen.queryByRole('button', { name: '预览附件 照片.jpg' }), null);
  await user.type(textbox(), '乙的草稿');
  assert.equal(localStorage.getItem(composerDraftKey('draft-conv-b')), '乙的草稿');
  assert.equal(localStorage.getItem(composerDraftKey('draft-conv-a')), '甲的草稿');
  // Back to A: restored. Clearing the box removes the key.
  await act(async () => {
    view!.rerender(<ChatPage {...base} conversation={conversationA} />);
  });
  assert.equal(textbox().value, '甲的草稿');
  assert.ok(screen.getByRole('button', { name: '预览附件 照片.jpg', exact: true }));
  await user.clear(textbox());
  assert.equal(localStorage.getItem(composerDraftKey('draft-conv-a')), null);
  await user.type(textbox(), '甲的新草稿');
  // Leave the page entirely and come back (fresh mount): restored.
  cleanup();
  await act(async () => {
    view = render(<ChatPage {...base} conversation={conversationA} />);
  });
  assert.equal(textbox().value, '甲的新草稿');
  // Failed send keeps the draft; successful send clears it (and only
  // this conversation's).
  sendResult = false;
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitFor(() => assert.deepEqual(sent, ['甲的新草稿']));
  assert.equal(textbox().value, '甲的新草稿');
  assert.equal(localStorage.getItem(composerDraftKey('draft-conv-a')), '甲的新草稿');
  sendResult = true;
  await user.click(screen.getByRole('button', { name: '发送消息', exact: true }));
  await waitFor(() => assert.equal(textbox().value, ''));
  assert.equal(localStorage.getItem(composerDraftKey('draft-conv-a')), null);
  assert.equal(localStorage.getItem(composerAttachmentsKey('draft-conv-a')), null);
  assert.equal(localStorage.getItem(composerDraftKey('draft-conv-b')), '乙的草稿');
});

test('子代理会话包裹进父会话：选择器缩进、顶栏一级/二级、点击返回、工作流可见（2.9.7）', async () => {
  toolSettingsState.permissionMode = 'full';
  const now = new Date().toISOString();
  const parent = conversationRecord(ROOT_CONVERSATION, ROOT_PROJECT, '一级会话甲');
  serverConversations.set(ROOT_CONVERSATION, parent);
  const child = conversationRecord('subagent-conv-9', ROOT_PROJECT, '子代理：调研娃');
  child.messages = [
    {
      id: 'child-u',
      role: 'user',
      text: '调研某件事',
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'child-a',
      role: 'assistant',
      text: '调研完了。',
      toolSteps: [{ name: 'shell_exec', status: 'succeeded', durationMs: 12, summary: 'exit 0' }],
      segments: [
        {
          type: 'tool',
          name: 'shell_exec',
          status: 'succeeded',
          risk: 'execute',
          argumentsSummary: 'command=echo child-flow',
          durationMs: 12,
          summary: 'exit 0',
        },
        { type: 'text', text: '调研完了。' },
      ],
      status: 'completed',
      kind: 'message',
      createdAt: now,
      updatedAt: now,
    },
  ];
  serverConversations.set(child.id, child);
  subagentsState = [
    {
      id: 'subagent-9',
      label: '调研娃',
      task: '调研某件事',
      status: 'completed',
      parentConversationId: ROOT_CONVERSATION,
      projectId: ROOT_PROJECT,
      conversationId: child.id,
      model: 'fake/fake-model-1',
      permissionMode: 'full',
      result: '调研完了。',
      error: null,
      startedAt: now,
      endedAt: now,
      durationMs: 1000,
    },
  ];
  const user = await start();
  const topbar = document.querySelector('.chat-topbar')!;
  await user.click(
    within(topbar as HTMLElement).getByRole('button', { name: '选择项目会话', exact: true }),
  );
  const picker = await screen.findByRole('dialog', { name: '选择项目会话' });
  const childButton = within(picker).getByRole('button', { name: /子代理 · 调研娃/ });
  assert.ok(childButton.classList.contains('subagent-child'), '子会话应缩进包裹在父会话下');
  const pickerButtons = [...picker.querySelectorAll('.picker-conversation')];
  const parentIndex = pickerButtons.findIndex((el) =>
    (el.textContent ?? '').includes('一级会话甲'),
  );
  assert.ok(parentIndex >= 0 && parentIndex < pickerButtons.indexOf(childButton));
  await user.click(childButton);
  // Topbar: 一级名 / 二级名， clicking returns to the parent.
  const back = await screen.findByRole('button', { name: '返回一级会话', exact: true });
  assert.match(back.textContent ?? '', /一级会话甲/);
  assert.match(back.textContent ?? '', /子代理 · 调研娃/);
  // Workflow shows inside the child even under 完全权限.
  assert.ok(await screen.findByRole('button', { name: '工具调用 1 步', exact: true }));
  await user.click(back);
  assert.ok(
    await screen.findByRole('button', { name: '选择项目会话', exact: true }),
    '点击顶栏应返回一级会话',
  );
});
