import { ProjectSchema, tryParseProjectEdit, type Project } from './models/project';

// Domain transforms are also called from imports and independent drafts. Only
// the live editor can vouch for its current immutable base, never an ID or copy.
const owners = new WeakMap<Project, (project: Project) => boolean>();

export function bindEditorSnapshot(project: Project, isCurrent: (project: Project) => boolean): void {
  owners.set(project, isCurrent);
}

export function readEditBase(project: Project): Project {
  return owners.get(project)?.(project) ? project : ProjectSchema.parse(project);
}

export function validateProjectEdit(previous: Project, candidate: unknown): Project {
  const local = owners.get(previous)?.(previous) && candidate && typeof candidate === 'object'
    ? tryParseProjectEdit(previous, candidate as Project) : null;
  return local ?? ProjectSchema.parse(candidate);
}
