import type { Project } from '../models/project';
import { rehearsalSemanticContext } from './rehearsal-semantic-guards';
import { animationTargetIdentity, AnimationTargetRefSchema } from '../models/animationCore';

import type { RehearsalSelector, ShotTake } from '../models/shotTake';
import type { Shot } from '../models/shot';
export type { RehearsalSelector } from '../models/shotTake';
export interface RehearsalChange {
  path: RehearsalSelector[];
  before: unknown;
  after: unknown;
  semantics?: { before: string | null; after: string | null };
}

type RehearsalReceiptChange = Omit<RehearsalChange, 'before' | 'after'> &
  Partial<Pick<RehearsalChange, 'before' | 'after'>>;

export function invertRehearsalChanges(changes: readonly RehearsalReceiptChange[]): RehearsalChange[] {
  return [...changes].reverse().map(({ path, before, after, semantics }) => ({
    path,
    before: after,
    after: before,
    ...(semantics ? { semantics: { before: semantics.after, after: semantics.before } } : {}),
  }));
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
function equal(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, i) => equal(value, b[i]));
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a).filter(k => a[k] !== undefined);
    return keys.length === Object.keys(b).filter(k => b[k] !== undefined).length && keys.every(k => equal(a[k], b[k]));
  }
  return false;
}

function trackIdentity(item: unknown) {
  if (!isRecord(item) || !Array.isArray(item.keys) || typeof item.property !== 'string') return undefined;
  const target = AnimationTargetRefSchema.safeParse(item.target);
  return target.success ? animationTargetIdentity(target.data) + '/' + item.property : undefined;
}

function keyed(value: unknown[], key: 'id' | 'timeMs' | 'track') {
  const result = new Map<string | number, unknown>();
  for (const item of value) {
    const id = key === 'track' ? trackIdentity(item) : isRecord(item) ? item[key] : undefined;
    if ((key !== 'timeMs' ? typeof id !== 'string' : typeof id !== 'number' || !Number.isFinite(id)) ||
        result.has(id as string | number)) return undefined;
    result.set(id as string | number, item);
  }
  return result;
}

function structuralChanges(left: Shot, right: Shot, path: RehearsalSelector[]) {
  const changes: RehearsalChange[] = [];
  function diff(a: unknown, b: unknown, path: RehearsalSelector[]): void {
    if (Object.is(a, b)) return;
    if (isRecord(a) && isRecord(b)) {
      for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) diff(a[field], b[field], [...path, { field }]);
      return;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      const idsA = keyed(a, 'id'), idsB = keyed(b, 'id');
      if (idsA && idsB && equal([...idsA.keys()], [...idsB.keys()])) {
        for (const [id, value] of idsA) diff(value, idsB.get(id), [...path, { id: id as string }]);
        return;
      }
      const tracksA = keyed(a, 'track'), tracksB = keyed(b, 'track');
      const owner = path.at(-1);
      if (tracksA && tracksB && owner && 'field' in owner && owner.field === 'tracks') {
        for (const key of new Set([...tracksA.keys(), ...tracksB.keys()])) {
          diff(tracksA.get(key), tracksB.get(key), [...path, { track: key as string }]);
        }
        return;
      }
      const timesA = keyed(a, 'timeMs'), timesB = keyed(b, 'timeMs');
      if (timesA && timesB) {
        for (const time of new Set([...timesA.keys(), ...timesB.keys()])) {
          diff(timesA.get(time), timesB.get(time), [...path, { timeMs: time as number }]);
        }
        return;
      }
    }
    if (!equal(a, b)) changes.push({ path, before: a, after: b });
  }
  diff(left, right, path);
  return changes;
}

export function rehearsalChanges(base: Project, draft: Project, shotIds: readonly string[]): RehearsalChange[] {
  // Shared definitions, formal assets and the list of Shot identities are not candidate-owned.
  const { shots: before, updatedAt: baseUpdatedAt, ...baseDefinitions } = base;
  const { shots: after, updatedAt: draftUpdatedAt, ...draftDefinitions } = draft;
  void baseUpdatedAt;
  void draftUpdatedAt;
  if (!equal(baseDefinitions, draftDefinitions) || before.length !== after.length ||
    before.some((shot, index) => shot.id !== after[index]?.id)) throw new Error('Rehearsal cannot change shared definitions, assets or the Shot list.');
  const allowed = new Set(shotIds);
  const changes: RehearsalChange[] = [];
  before.forEach((shot, index) => {
    const changed = after[index]!;
    if (equal(shot, changed)) return;
    if (!allowed.has(shot.id)) throw new Error('Rehearsal would change a Shot outside its declared scope.');
    if (shot.sharedSceneLink || changed.sharedSceneLink) throw new Error('An attached shared-scene Shot cannot be independently rehearsed yet.');
    for (const change of structuralChanges(shot, changed, [{ field: 'shots' }, { id: shot.id }])) changes.push(change);
  });
  return changes.map(change => {
    const before = rehearsalSemanticContext(base, change.path);
    const after = rehearsalSemanticContext(draft, change.path);
    return before === undefined && after === undefined ? change : { ...change, semantics: { before: before ?? null, after: after ?? null } };
  });
}

function matches(item: unknown, selector: Exclude<RehearsalSelector, { field: string }>): boolean {
  return isRecord(item) && ('id' in selector ? item.id === selector.id : 'track' in selector ? trackIdentity(item) === selector.track : item.timeMs === selector.timeMs);
}

function fieldValue(parent: unknown, field: string) {
  return isRecord(parent) && Object.hasOwn(parent, field) ? parent[field] : undefined;
}

function lookup(value: unknown, path: readonly RehearsalSelector[]): { found: boolean; value: unknown } {
  for (const [index, part] of path.entries()) {
    if ('field' in part) {
      if (!isRecord(value)) return { found: false, value: undefined };
      value = fieldValue(value, part.field);
    } else {
      if (!Array.isArray(value)) return { found: false, value: undefined };
      value = value.find(item => matches(item, part));
    }
    if (value === undefined && index < path.length - 1) return { found: false, value: undefined };
  }
  return { found: true, value };
}

function writeAt(value: unknown, [part, ...rest]: RehearsalSelector[], replacement: unknown): unknown {
  if (!part) return replacement;
  if ('field' in part && isRecord(value)) {
    const next = { ...value };
    const item = writeAt(fieldValue(value, part.field), rest, replacement);
    if (item === undefined) delete next[part.field];
    else Object.defineProperty(next, part.field, { value: item, enumerable: true, configurable: true, writable: true });
    return next;
  }
  if (!('field' in part) && Array.isArray(value)) {
    const next: unknown[] = value.slice();
    const index = next.findIndex(item => matches(item, part));
    const item = writeAt(index >= 0 ? next[index] : undefined, rest, replacement);
    if (index >= 0 && item === undefined) next.splice(index, 1);
    else if (index >= 0) next[index] = item;
    else if (item !== undefined && 'timeMs' in part) {
      const at = next.findIndex(key => isRecord(key) && typeof key.timeMs === 'number' && key.timeMs > part.timeMs);
      next.splice(at < 0 ? next.length : at, 0, item);
    } else if (item !== undefined && 'track' in part) next.push(item);
    else if (item !== undefined) throw new Error('A stable object cannot be added here without its ordered owner.');
    return next;
  }
  throw new Error('The stable owner is no longer present.');
}

/** A saved take keeps just its distinct values, never a second Project or a copy of the baseline. */
export function shotTakeOverrides(current: Shot, alternate: Shot): ShotTake['overrides'] {
  const differences = structuralChanges(current, alternate, []).filter(change => {
    const root = change.path[0];
    return root && 'field' in root && !['id', 'name', 'sharedSceneLink'].includes(root.field);
  });
  return differences.map(({ path, after }) => after === undefined ? { path } : { path, value: JSON.parse(JSON.stringify(after)) });
}

export function readShotTake(shot: Shot, overrides: ShotTake['overrides']): Shot {
  let result: unknown = shot;
  for (const { path, value } of overrides) result = writeAt(result, path, value);
  return result as Shot;
}

export function applyRehearsalChanges(current: Project, changes: readonly RehearsalChange[],
  options: { requireSemanticBaseline?: boolean } = {}) {
  let project = current;
  const conflicts: RehearsalSelector[][] = [];
  for (const change of changes) {
    const owner = change.path[1], layerCollection = change.path[2], layerIdentity = change.path[3];
    const shot = owner && 'id' in owner && project.shots.find(shot => shot.id === owner.id);
    const layer = shot && layerCollection && 'field' in layerCollection && layerCollection.field === 'layers' &&
      layerIdentity && 'id' in layerIdentity && shot.layers.find(layer => layer.id === layerIdentity.id);
    if (!shot || shot.sharedSceneLink || (layer && layer.locked)) {
      conflicts.push(change.path);
      continue;
    }
    const context = change.semantics || options.requireSemanticBaseline ? rehearsalSemanticContext(current, change.path) : undefined;
    // Old review receipts remain readable, but cannot safely reverse a context-dependent edit without the original evidence.
    if (options.requireSemanticBaseline && !change.semantics && context !== undefined) {
      conflicts.push(change.path);
      continue;
    }
    const actual = lookup(project, change.path);
    if (actual.found && equal(actual.value, change.after) &&
      (!change.semantics || (context ?? null) === change.semantics.after)) continue;
    if (!actual.found || !equal(actual.value, change.before) ||
      change.semantics && (context ?? null) !== change.semantics.before) {
      conflicts.push(change.path);
      continue;
    }
    project = writeAt(project, change.path, change.after) as Project;
  }
  // Check the resulting interpretation too: individually valid picks can still
  // combine a spatial edit with an incompatible reparent from another candidate.
  if (!conflicts.length) for (const change of changes) {
    if (change.semantics && (rehearsalSemanticContext(project, change.path) ?? null) !== change.semantics.after) conflicts.push(change.path);
  }
  return { project: conflicts.length ? current : project, conflicts };
}
