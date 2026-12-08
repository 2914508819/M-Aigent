export interface SkillSource {
  id: string;
  directory: string;
  projectId?: string;
}

export interface SkillContext {
  projectId?: string;
  signal?: AbortSignal;
}

export interface SkillReference {
  name: string;
  sourceId?: string;
}

export interface SkillSummary {
  name: string;
  description: string;
  sourceId: string;
  reference: { sourceId: string; name: string };
}

export interface SkillDiagnostic {
  sourceId: string;
  code: string;
  message: string;
  name?: string;
}

export interface LoadedSkill {
  name: string;
  description: string;
  sourceId: string;
  /** Complete, unchanged SKILL.md, including its YAML frontmatter. */
  content: string;
  resourceBase: { kind: 'directory'; path: string };
  /** SHA-256 of the exact file bytes, prefixed with `sha256:`. */
  fingerprint: string;
}

export interface SkillResource {
  /** Validated, slash-separated path relative to the selected skill directory. */
  path: string;
  text: string;
  fingerprint: string;
}

export class SkillRegistry {
  constructor(options?: { roots?: SkillSource[]; maxBytes?: number; maxEntries?: number });
  list(context?: SkillContext): Promise<{ skills: SkillSummary[]; diagnostics: SkillDiagnostic[] }>;
  load(reference: SkillReference, context?: SkillContext): Promise<LoadedSkill>;
  readResource(
    reference: SkillReference & { path: string },
    context?: SkillContext,
  ): Promise<SkillResource>;
  close(): Promise<void>;
}
