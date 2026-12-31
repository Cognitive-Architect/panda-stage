import { ProjectSchema, tryParseProjectEdit, type Project } from './models/project';

// Domain transforms are also called from imports and independent drafts. Only
// the live editor or a scoped validated compilation batch can vouch for its
// current immutable base, never an ID or copy.
const owners = new WeakMap<Project, (project: Project) => boolean>();
const batchSnapshots = new WeakSet<Project>();

export function bindEditorSnapshot(project: Project, isCurrent: (project: Project) => boolean): void {
  owners.set(project, isCurrent);
}

export function isValidatedBatchSnapshot(project: Project): boolean {
  return batchSnapshots.has(project);
}

export function markValidatedBatchSnapshot(project: Project): Project {
  batchSnapshots.add(project);
  return project;
}

/**
 * Validate `base` once and allow domain edit services invoked inside `fn` to use
 * incremental shot-level validation (`tryParseProjectEdit`) across accumulating
 * immutable snapshots without re-parsing all untouched shots on every step.
 */
export function withValidatedProjectBatch<T>(
  base: Project,
  fn: (validatedBase: Project) => T,
): T {
  const root = readEditBase(base);
  batchSnapshots.add(root);
  return fn(root);
}

export function readEditBase(project: Project): Project {
  if (owners.get(project)?.(project) || batchSnapshots.has(project)) return project;
  return ProjectSchema.parse(project);
}

export function validateProjectEdit(previous: Project, candidate: unknown): Project {
  const inBatch = batchSnapshots.has(previous);
  const trusted = owners.get(previous)?.(previous) || inBatch;
  const local = trusted && candidate && typeof candidate === 'object'
    ? tryParseProjectEdit(previous, candidate as Project) : null;
  const validated = local ?? ProjectSchema.parse(candidate);
  if (inBatch) batchSnapshots.add(validated);
  return validated;
}
