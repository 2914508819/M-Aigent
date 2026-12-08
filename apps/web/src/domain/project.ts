import { projectFolder } from '../../../shared/project-name.mjs';
export { projectFolder } from '../../../shared/project-name.mjs';

export const ROOT_PROJECT_ID = 'root-workspace';

export function projectDirectory(name: string, existing: string[], root = 'projects'): string {
  const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/';
  const base = `${root.replace(/[/\\]+$/, '')}${separator}${projectFolder(name)}`;
  const occupied = new Set(existing.map((value) => value.toLocaleLowerCase('en-US')));
  let candidate = base;
  let suffix = 2;
  while (occupied.has(candidate.toLocaleLowerCase('en-US'))) candidate = `${base}-${suffix++}`;
  return candidate;
}

export function uid(prefix: string): string {
  if (typeof globalThis.crypto?.randomUUID === 'function')
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  // getRandomValues also works for a LAN HTTP preview where randomUUID is absent.
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    return `${prefix}-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
