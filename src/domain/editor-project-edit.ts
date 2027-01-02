import { ProjectSchema, tryParseProjectEdit, type Project } from './models/project';

// Domain transforms are also called from imports and independent drafts. Only
// the live editor or an actively executing synchronous compilation batch can
// vouch for its current immutable base, never an ID, copy, or stale snapshot.
const owners = new WeakMap<Project, (project: Project) => boolean>();
const activeBatchStack: Set<Project>[] = [];

function currentBatch(): Set<Project> | undefined {
  return activeBatchStack.length > 0 ? activeBatchStack[activeBatchStack.length - 1] : undefined;
}

export function bindEditorSnapshot(project: Project, isCurrent: (project: Project) => boolean): void {
  owners.set(project, isCurrent);
}

export function isValidatedBatchSnapshot(project: Project): boolean {
  for (let i = activeBatchStack.length - 1; i >= 0; i -= 1) {
    if (activeBatchStack[i]!.has(project)) return true;
  }
  return false;
}

export function markValidatedBatchSnapshot(project: Project): Project {
  currentBatch()?.add(project);
  return project;
}

/**
 * Validate `base` once and allow synchronous domain edit services invoked
 * inside `fn` to use incremental shot-level validation (`tryParseProjectEdit`)
 * across accumulating immutable snapshots without re-parsing all untouched
 * shots on every step. Trust is strictly scoped to the lifetime of `fn`.
 */
export function withValidatedProjectBatch<T>(
  base: Project,
  fn: (validatedBase: Project) => T,
): T {
  const root = readEditBase(base);
  const scope = new Set<Project>([root]);
  activeBatchStack.push(scope);
  try {
    return fn(root);
  } finally {
    activeBatchStack.pop();
    scope.clear();
  }
}

export function isCurrentEditorProject(project: Project): boolean {
  return owners.get(project)?.(project) === true;
}

export function readEditBase(project: Project): Project {
  if (isCurrentEditorProject(project) || isValidatedBatchSnapshot(project)) return project;
  return ProjectSchema.parse(project);
}

export function validateProjectEdit(previous: Project, candidate: unknown): Project {
  const inBatch = isValidatedBatchSnapshot(previous);
  const trusted = owners.get(previous)?.(previous) || inBatch;
  const local = trusted && candidate && typeof candidate === 'object'
    ? tryParseProjectEdit(previous, candidate as Project) : null;
  const validated = local ?? ProjectSchema.parse(candidate);
  if (inBatch) currentBatch()?.add(validated);
  return validated;
}
