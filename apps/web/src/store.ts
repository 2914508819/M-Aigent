import { useCallback, useEffect, useState } from 'react';
import type { WorkspaceState } from './domain/types';
import { freshState } from './data/demo';
import { ROOT_PROJECT_ID, uid } from './domain/project';
import { isMessageAttachment, legacyEntries, type LegacyArchive } from './conversation-runtime';

export const STORAGE_KEY = 'm-aigent.ui-preview.v1';
export const LEGACY_KEY = 'm-aigent.legacy-conversations.v1';

function isWorkspace(value: unknown): value is WorkspaceState {
  if (!value || typeof value !== 'object') return false;
  const state = value as Partial<WorkspaceState>;
  return (
    state.schemaVersion === 1 &&
    Array.isArray(state.projects) &&
    state.projects.length > 0 &&
    state.projects.every(
      (project) =>
        project &&
        typeof project.id === 'string' &&
        typeof project.name === 'string' &&
        typeof project.directory === 'string' &&
        typeof project.color === 'string' &&
        typeof project.favorite === 'boolean' &&
        (project.kind === undefined || ['root', 'project'].includes(project.kind)) &&
        (project.directoryStatus === undefined ||
          ['ready', 'missing', 'unavailable', 'unverified'].includes(project.directoryStatus)) &&
        (project.lastConversationId === undefined ||
          typeof project.lastConversationId === 'string') &&
        Array.isArray(project.conversations) &&
        project.conversations.length > 0 &&
        project.conversations.every(
          (chat) =>
            chat &&
            typeof chat.id === 'string' &&
            typeof chat.title === 'string' &&
            Array.isArray(chat.messages) &&
            chat.messages.every(
              (message) =>
                message &&
                typeof message.id === 'string' &&
                ['user', 'assistant'].includes(message.role) &&
                typeof message.text === 'string' &&
                (message.attachments === undefined ||
                  (Array.isArray(message.attachments) &&
                    message.attachments.every(isMessageAttachment))),
            ),
        ),
    ) &&
    state.projects.some(
      (project) =>
        project.id === state.activeProjectId &&
        project.conversations.some((chat) => chat.id === state.activeConversationId),
    ) &&
    Array.isArray(state.tasks) &&
    state.tasks.every(
      (task) =>
        task &&
        typeof task.id === 'string' &&
        typeof task.title === 'string' &&
        typeof task.project === 'string' &&
        typeof task.description === 'string' &&
        ['running', 'waiting', 'completed'].includes(task.status) &&
        Number.isFinite(task.progress) &&
        task.progress >= 0 &&
        task.progress <= 100,
    ) &&
    Array.isArray(state.tools) &&
    state.tools.every(
      (tool) =>
        tool &&
        typeof tool.id === 'string' &&
        typeof tool.name === 'string' &&
        ['mcp', 'http', 'script', 'builtin'].includes(tool.category) &&
        typeof tool.description === 'string' &&
        typeof tool.detail === 'string' &&
        typeof tool.icon === 'string' &&
        typeof tool.marked === 'boolean' &&
        Number.isFinite(tool.count),
    ) &&
    Array.isArray(state.memories) &&
    state.memories.every(
      (memory) =>
        memory &&
        typeof memory.id === 'string' &&
        typeof memory.title === 'string' &&
        typeof memory.content === 'string' &&
        ['偏好', '项目', '习惯'].includes(memory.category),
    ) &&
    !!state.permissions &&
    ['files', 'network', 'shell', 'devices'].every(
      (key) => typeof state.permissions?.[key] === 'boolean',
    ) &&
    !!state.settings &&
    ['light', 'dark', 'system'].includes(state.settings.theme) &&
    typeof state.settings.projectRoot === 'string' &&
    typeof state.settings.compact === 'boolean' &&
    typeof state.settings.hints === 'boolean' &&
    (state.settings.uiScale === undefined ||
      ['small', 'standard', 'large'].includes(state.settings.uiScale)) &&
    (state.settings.enterBehavior === undefined ||
      ['auto', 'send', 'newline'].includes(state.settings.enterBehavior))
  );
}

function withRootProject(state: WorkspaceState): WorkspaceState {
  const root = state.projects.find((project) => project.id === ROOT_PROJECT_ID);
  return {
    ...state,
    // Older caches predate the UI scale setting; default one notch smaller.
    settings: {
      ...state.settings,
      uiScale: ['small', 'standard', 'large'].includes(state.settings.uiScale)
        ? state.settings.uiScale
        : 'small',
      enterBehavior: ['auto', 'send', 'newline'].includes(state.settings.enterBehavior)
        ? state.settings.enterBehavior
        : 'auto',
    },
    projects: root
      ? state.projects.map((project) => ({
          ...project,
          // Reconnect before treating a previously saved filesystem status as current.
          ...(project.directoryStatus ? { directoryStatus: 'unverified' as const } : {}),
        }))
      : [freshState().projects[0], ...state.projects],
  };
}

function initialWorkspace() {
  let workspace = freshState();
  let archive: LegacyArchive | null = null;
  let legacyError = '';
  let blocked = false;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    let parsed: unknown;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (isWorkspace(parsed)) workspace = withRootProject(parsed);
    const backup = localStorage.getItem(LEGACY_KEY);
    if (backup) {
      const value = JSON.parse(backup) as LegacyArchive;
      if (
        value.version !== 1 ||
        typeof value.migrationId !== 'string' ||
        typeof value.original !== 'string' ||
        !isWorkspace(JSON.parse(value.original))
      )
        throw new Error('旧版备份格式有误，原备份已保留；请先导出当前记录。');
      archive = value;
    } else if (raw && isWorkspace(parsed) && legacyEntries(parsed).length > 0) {
      archive = { version: 1, migrationId: uid('migration'), original: raw };
      // Save the exact old JSON before any server hydration can replace the UI cache.
      localStorage.setItem(LEGACY_KEY, JSON.stringify(archive));
    }
  } catch (error) {
    legacyError = error instanceof Error ? error.message : '旧版记录备份未完成，请先导出当前记录。';
    blocked = true;
  }
  return { workspace, archive, legacyError, blocked };
}

export function useWorkspace() {
  const [initial] = useState(initialWorkspace);
  const [storageError, setStorageError] = useState(initial.blocked);
  const [state, setState] = useState<WorkspaceState>(initial.workspace);
  const [legacyArchive, setLegacyArchive] = useState<LegacyArchive | null>(initial.archive);
  useEffect(() => {
    if (initial.blocked) return; // Never overwrite old records when their backup failed.
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      setStorageError(false);
    } catch {
      setStorageError(true);
    }
  }, [state, initial.blocked]);
  const update = useCallback(
    (updater: (current: WorkspaceState) => WorkspaceState) => setState(updater),
    [],
  );
  const saveLegacyArchive = useCallback((archive: LegacyArchive) => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(archive));
    setLegacyArchive(archive);
  }, []);
  return {
    state,
    update,
    storageError,
    legacyArchive,
    saveLegacyArchive,
    legacyError: initial.legacyError,
  };
}
