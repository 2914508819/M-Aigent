import type { Project, WorkspaceState } from './domain/types';
import { ROOT_PROJECT_ID, uid } from './domain/project';
import type { ServerConversation } from '../../shared/chat-contract.mjs';

export interface ServerProject {
  id: string;
  name: string;
  directory: string;
  createdAt: string;
  directoryStatus: 'ready' | 'missing' | 'unavailable';
  pinned?: boolean;
}
export interface WorkspaceSnapshot {
  rootDirectory: string;
  projects: ServerProject[];
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status = 0,
    public code = '',
    public operationStatus = '',
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function request<T>(
  path: string,
  init?: RequestInit & { timeoutMs?: number },
): Promise<T> {
  const { timeoutMs = 12_000, ...rest } = init ?? {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(path, { ...rest, signal: controller.signal, cache: 'no-store' });
    let result: any;
    try {
      result = await response.json();
    } catch {
      throw new ApiError('目录服务未返回有效数据，请确认 Node.js 服务已启动。', response.status);
    }
    if (!response.ok)
      throw new ApiError(
        result.error || '目录服务请求失败。',
        response.status,
        result.code,
        result.operationStatus,
      );
    return result as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError('Node.js 服务连接中断，请重新连接并核对结果；本地缓存与待发送消息已保留。');
  } finally {
    clearTimeout(timer);
  }
}

function isServerProject(value: unknown): value is ServerProject {
  if (!value || typeof value !== 'object') return false;
  const project = value as ServerProject;
  return (
    typeof project.id === 'string' &&
    !!project.id &&
    typeof project.name === 'string' &&
    typeof project.directory === 'string' &&
    typeof project.createdAt === 'string' &&
    ['ready', 'missing', 'unavailable'].includes(project.directoryStatus) &&
    (project.pinned === undefined || typeof project.pinned === 'boolean')
  );
}

export async function loadWorkspace(): Promise<WorkspaceSnapshot> {
  const snapshot = await request<WorkspaceSnapshot>('/api/workspace');
  if (
    typeof snapshot.rootDirectory !== 'string' ||
    !snapshot.rootDirectory ||
    !Array.isArray(snapshot.projects) ||
    !snapshot.projects.every(isServerProject)
  )
    throw new ApiError('目录服务数据格式有误，未更新当前项目。');
  return snapshot;
}

export async function createDirectoryProject(
  name: string,
  operationId: string,
): Promise<ServerProject> {
  const result = await request<{ project: ServerProject }>('/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-M-Aigent': '1' },
    body: JSON.stringify({ name, operationId }),
  });
  if (!isServerProject(result.project) || result.project.directoryStatus !== 'ready')
    throw new ApiError('目录创建结果待核对，请刷新目录状态。');
  return result.project;
}

export async function inspectProjectOperation(operationId: string): Promise<ServerProject | null> {
  try {
    const result = await request<{ project: ServerProject }>(
      `/api/projects/operations/${encodeURIComponent(operationId)}`,
    );
    if (!isServerProject(result.project) || result.project.directoryStatus !== 'ready')
      throw new ApiError('该操作的目录状态待核对。');
    return result.project;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export function toLocalProject(project: ServerProject, existing?: Project): Project {
  return {
    id: project.id,
    name: project.name,
    directory: project.directory,
    kind: 'project',
    directoryStatus: project.directoryStatus,
    color: existing?.color ?? 'teal',
    favorite: existing?.favorite ?? false,
    pinned: project.pinned ?? existing?.pinned ?? false,
    conversations: existing?.conversations ?? [
      { id: uid('conversation'), title: '新的对话', messages: [] },
    ],
    ...(existing?.lastConversationId ? { lastConversationId: existing.lastConversationId } : {}),
  };
}

export function mergeWorkspace(state: WorkspaceState, snapshot: WorkspaceSnapshot): WorkspaceState {
  const records = new Map(snapshot.projects.map((project) => [project.id, project]));
  const projects = state.projects.map((project): Project => {
    if (project.id === ROOT_PROJECT_ID)
      return {
        ...project,
        directory: snapshot.rootDirectory,
        directoryStatus: 'ready',
        kind: 'root',
      };
    const record = records.get(project.id);
    if (record) {
      records.delete(project.id);
      return toLocalProject(record, project);
    }
    // Server snapshot is authoritative for registered projects: a local
    // kind:'project' entry missing from it is a ghost (deleted on the
    // server / stale cache). Demote it to a local project so drawer menu
    // actions (pin/rename/branch/delete) run locally instead of hitting
    // the backend and failing with PROJECT_NOT_FOUND.
    return project.kind === 'project'
      ? { ...project, kind: undefined, directoryStatus: 'unavailable' }
      : project;
  });
  for (const project of records.values()) projects.push(toLocalProject(project));
  return {
    ...state,
    projects,
    settings: { ...state.settings, projectRoot: snapshot.rootDirectory },
  };
}

const mutationHeaders = { 'Content-Type': 'application/json', 'X-M-Aigent': '1' };
function projectAction<T>(id: string, action: string, body: unknown) {
  return request<T>(`/api/projects/${encodeURIComponent(id)}/${action}`, {
    method: 'POST',
    headers: mutationHeaders,
    body: JSON.stringify(body),
  });
}
export interface ProjectHint {
  name: string;
  directory: string;
}
export async function renameDirectoryProject(
  id: string,
  name: string,
  hint?: ProjectHint,
): Promise<ServerProject> {
  const result = await projectAction<{ project: ServerProject }>(id, 'rename', {
    name,
    directory: hint?.directory,
    currentName: hint?.name,
  });
  if (!isServerProject(result.project)) throw new ApiError('项目改名结果格式有误。');
  return result.project;
}
export async function pinDirectoryProject(
  id: string,
  pinned: boolean,
  hint?: ProjectHint,
): Promise<ServerProject> {
  const result = await projectAction<{ project: ServerProject }>(id, 'pin', {
    pinned,
    name: hint?.name,
    directory: hint?.directory,
  });
  if (!isServerProject(result.project)) throw new ApiError('项目置顶结果格式有误。');
  return result.project;
}
export async function branchDirectoryProject(
  id: string,
  hint?: ProjectHint,
): Promise<{ project: ServerProject; conversations: ServerConversation[] }> {
  const result = await projectAction<{
    project: ServerProject;
    conversations: ServerConversation[];
  }>(id, 'branch', { name: hint?.name, directory: hint?.directory });
  if (!isServerProject(result.project) || !Array.isArray(result.conversations))
    throw new ApiError('项目分支结果格式有误。');
  return result;
}
export async function deleteDirectoryProject(
  id: string,
  hint?: ProjectHint,
): Promise<{ deleted: string; directoryDeleted?: boolean }> {
  return projectAction<{ deleted: string; directoryDeleted?: boolean }>(id, 'delete', {
    name: hint?.name,
    directory: hint?.directory,
  });
}
