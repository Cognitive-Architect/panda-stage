import type { Project } from '../models/project';
import type { AnimationInterpolationSchema } from '../models/animationKeys';
import type { z } from 'zod';
import { snapToFrame } from '../timeline/frame-grid';
import { rehearsalSemanticContext } from './rehearsal-semantic-guards';
import { animationTargetIdentity, AnimationTargetRefSchema } from '../models/animationCore';

type AnimationInterpolation = z.infer<typeof AnimationInterpolationSchema>;

export type RehearsalSelector = { field: string } | { id: string } | { timeMs: number } | { track: string };
export interface RehearsalChange {
  path: RehearsalSelector[];
  before: unknown;
  after: unknown;
  semantics?: { before: string | null; after: string | null };
}

export interface RehearsalScopeOptions {
  allowSharedDefinitions?: boolean;
  allowSharedScenes?: boolean;
}

export interface RehearsalSharedImpact {
  readonly hasSharedChanges: boolean;
  readonly sharedCharacterIds: readonly string[];
  readonly sharedSceneIds: readonly string[];
  readonly subtitleStyleIds: readonly string[];
  readonly sharedSceneShotIds: readonly string[];
  readonly affectedShotIds: readonly string[];
}

export interface RehearsalRetimeOptions {
  offsetMs?: number;
  scale?: number;
  anchorMs?: number;
  transitionEasing?: AnimationInterpolation;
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

const SHARED_DEFINITION_FIELDS = new Set(['characters', 'sharedScenes', 'subtitleStyles']);
const UNORDERED_ID_COLLECTIONS = new Set(['timelineEvents', 'audioClips', 'dialogues', 'dialogueAnchors']);

function isSharedDefinitionPath(path: readonly RehearsalSelector[]): boolean {
  const root = path[0];
  return Boolean(root && 'field' in root && SHARED_DEFINITION_FIELDS.has(root.field));
}

export function rehearsalChanges(
  base: Project,
  draft: Project,
  shotIds: readonly string[],
  options: RehearsalScopeOptions = {},
): RehearsalChange[] {
  const {
    shots: before,
    updatedAt: baseUpdatedAt,
    characters: baseCharacters,
    sharedScenes: baseSharedScenes,
    subtitleStyles: baseSubtitleStyles,
    ...baseLockedDefinitions
  } = base;
  const {
    shots: after,
    updatedAt: draftUpdatedAt,
    characters: draftCharacters,
    sharedScenes: draftSharedScenes,
    subtitleStyles: draftSubtitleStyles,
    ...draftLockedDefinitions
  } = draft;
  void baseUpdatedAt;
  void draftUpdatedAt;
  if (!equal(baseLockedDefinitions, draftLockedDefinitions) || before.length !== after.length ||
    before.some((shot, index) => shot.id !== after[index]?.id)) {
    throw new Error('Rehearsal cannot change assets or the Shot list.');
  }
  const sharedDefsChanged = !equal(baseCharacters, draftCharacters) ||
    !equal(baseSharedScenes ?? [], draftSharedScenes ?? []) ||
    !equal(baseSubtitleStyles ?? [], draftSubtitleStyles ?? []);
  if (sharedDefsChanged && !options.allowSharedDefinitions) {
    throw new Error('Rehearsal cannot change shared definitions, assets or the Shot list.');
  }
  const allowed = new Set(shotIds);
  const changes: RehearsalChange[] = [];
  function diff(a: unknown, b: unknown, path: RehearsalSelector[]): void {
    if (Object.is(a, b)) return;
    if (isRecord(a) && isRecord(b)) {
      for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) diff(a[field], b[field], [...path, { field }]);
      return;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      const owner = path.at(-1);
      const ownerField = owner && 'field' in owner ? owner.field : undefined;
      const idsA = keyed(a, 'id'), idsB = keyed(b, 'id');
      if (idsA && idsB && (equal([...idsA.keys()], [...idsB.keys()]) || (ownerField && UNORDERED_ID_COLLECTIONS.has(ownerField)))) {
        for (const id of new Set([...idsA.keys(), ...idsB.keys()])) diff(idsA.get(id), idsB.get(id), [...path, { id: id as string }]);
        return;
      }
      const tracksA = keyed(a, 'track'), tracksB = keyed(b, 'track');
      if (tracksA && tracksB && ownerField === 'tracks') {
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
  before.forEach((shot, index) => {
    const changed = after[index]!;
    if (equal(shot, changed)) return;
    if (!allowed.has(shot.id)) throw new Error('Rehearsal would change a Shot outside its declared scope.');
    if ((shot.sharedSceneLink || changed.sharedSceneLink) && !options.allowSharedScenes) {
      throw new Error('An attached shared-scene Shot cannot be independently rehearsed yet.');
    }
    diff(shot, changed, [{ field: 'shots' }, { id: shot.id }]);
  });
  if (sharedDefsChanged) {
    if (!equal(baseCharacters, draftCharacters)) {
      diff(baseCharacters, draftCharacters, [{ field: 'characters' }]);
    }
    if (!equal(baseSharedScenes ?? [], draftSharedScenes ?? [])) {
      diff(baseSharedScenes, draftSharedScenes, [{ field: 'sharedScenes' }]);
    }
    if (!equal(baseSubtitleStyles ?? [], draftSubtitleStyles ?? [])) {
      diff(baseSubtitleStyles, draftSubtitleStyles, [{ field: 'subtitleStyles' }]);
    }
  }
  return changes.map(change => {
    const beforeCtx = rehearsalSemanticContext(base, change.path);
    const afterCtx = rehearsalSemanticContext(draft, change.path);
    return beforeCtx === undefined && afterCtx === undefined ? change : { ...change, semantics: { before: beforeCtx ?? null, after: afterCtx ?? null } };
  });
}

function changedDefinitions<T extends { id: string }>(before: readonly T[] = [], after: readonly T[] = []): Set<string> {
  const prior = new Map(before.map(item => [item.id, item]));
  const next = new Map(after.map(item => [item.id, item]));
  const shared = new Set([...prior.keys(), ...next.keys()].filter(id => !equal(prior.get(id), next.get(id))));
  // Creation/deletion shifts positions without changing siblings; compare only
  // relative order of retained definitions when looking for a list reorder.
  const retainedBefore = [...prior.keys()].filter(id => next.has(id));
  const retainedAfter = [...next.keys()].filter(id => prior.has(id));
  retainedBefore.forEach((id, index) => { if (id !== retainedAfter[index]) shared.add(id); });
  return shared;
}

export function analyzeRehearsalSharedImpact(before: Project, after: Project): RehearsalSharedImpact {
  const sharedCharacterIds = changedDefinitions(before.characters, after.characters);
  const changedSceneIds = changedDefinitions(before.sharedScenes, after.sharedScenes);
  const sharedSceneIds = new Set(changedSceneIds);
  const subtitleStyleIds = changedDefinitions(before.subtitleStyles, after.subtitleStyles);
  const sharedSceneShotIds = new Set<string>();
  const affectedShotIds = new Set<string>();

  const beforeShots = new Map(before.shots.map(shot => [shot.id, shot]));
  const afterShots = new Map(after.shots.map(shot => [shot.id, shot]));
  for (const shotId of new Set([...beforeShots.keys(), ...afterShots.keys()])) {
    const previous = beforeShots.get(shotId);
    const current = afterShots.get(shotId);
    const oldLink = previous?.sharedSceneLink;
    const newLink = current?.sharedSceneLink;
    // C02 member overrides and local camera variants stay local. Connecting,
    // detaching or remapping a linked member changes the shared relationship.
    if (oldLink?.sharedSceneId !== newLink?.sharedSceneId ||
      !equal(oldLink?.memberLayerIds, newLink?.memberLayerIds)) {
      sharedSceneShotIds.add(shotId);
      if (oldLink) sharedSceneIds.add(oldLink.sharedSceneId);
      if (newLink) sharedSceneIds.add(newLink.sharedSceneId);
    }
    if (sharedSceneShotIds.has(shotId) || [previous, current].some(shot => shot && (
      (shot.sharedSceneLink && changedSceneIds.has(shot.sharedSceneLink.sharedSceneId)) ||
      shot.layers.some(layer => layer.source.kind === 'character' && sharedCharacterIds.has(layer.source.characterId)) ||
      (shot.dialogues.length > 0 && subtitleStyleIds.has(shot.defaultSubtitleStyleId)) ||
      shot.dialogues.some(dialogue => subtitleStyleIds.has(dialogue.subtitleStyleId))
    ))) affectedShotIds.add(shotId);
  }

  return {
    hasSharedChanges: sharedCharacterIds.size + sharedSceneIds.size + subtitleStyleIds.size + sharedSceneShotIds.size > 0,
    sharedCharacterIds: [...sharedCharacterIds],
    sharedSceneIds: [...sharedSceneIds],
    subtitleStyleIds: [...subtitleStyleIds],
    sharedSceneShotIds: [...sharedSceneShotIds],
    affectedShotIds: [...affectedShotIds],
  };
}

export interface RehearsalChangeScopeFilter {
  readonly shotIds?: readonly string[];
  readonly layerIds?: readonly string[];
  readonly collections?: readonly string[];
  readonly timeRange?: { readonly startMs: number; readonly endMs: number };
}

function extractChangeTimesMs(change: RehearsalChange): number[] {
  const times: number[] = [];
  for (const part of change.path) {
    if ('timeMs' in part) times.push(part.timeMs);
  }
  const inspect = (val: unknown) => {
    if (!isRecord(val)) return;
    if (typeof val.timeMs === 'number') times.push(val.timeMs);
    if (typeof val.startMs === 'number') times.push(val.startMs);
    if (typeof val.endMs === 'number') times.push(val.endMs);
  };
  inspect(change.after);
  inspect(change.before);
  return times;
}

export function matchesRehearsalChangeScope(change: RehearsalChange, scope: RehearsalChangeScopeFilter): boolean {
  const [root, shot, collection, member] = change.path;
  if (scope.shotIds?.length) {
    if (!root || !('field' in root) || root.field !== 'shots' || !shot || !('id' in shot) || !scope.shotIds.includes(shot.id)) {
      return false;
    }
  }
  if (scope.collections?.length) {
    if (!collection || !('field' in collection) || !scope.collections.includes(collection.field)) {
      return false;
    }
  }
  if (scope.layerIds?.length) {
    const colName = collection && 'field' in collection ? collection.field : undefined;
    if (colName === 'layers') {
      if (!member || !('id' in member) || !scope.layerIds.includes(member.id)) return false;
    } else if (colName === 'timelineEvents') {
      const candidate = isRecord(change.after) ? change.after : isRecord(change.before) ? change.before : undefined;
      const layerId = typeof candidate?.layerId === 'string' ? candidate.layerId : undefined;
      if (!layerId || !scope.layerIds.includes(layerId)) return false;
    } else {
      return false;
    }
  }
  if (scope.timeRange) {
    const times = extractChangeTimesMs(change);
    if (times.length > 0 && !times.some(t => t >= scope.timeRange!.startMs && t <= scope.timeRange!.endMs)) {
      return false;
    }
  }
  return true;
}

function remapTime(value: number, options: RehearsalRetimeOptions): number {
  const anchor = options.anchorMs ?? 0;
  const scale = options.scale ?? 1;
  const offset = options.offsetMs ?? 0;
  return Math.max(0, snapToFrame(anchor + (value - anchor) * scale + offset));
}

function remapTimingValue(value: unknown, options: RehearsalRetimeOptions): unknown {
  if (Array.isArray(value)) return value.map(item => remapTimingValue(item, options));
  if (!isRecord(value)) return value;
  const next: Record<string, unknown> = { ...value };
  if (typeof next.timeMs === 'number') next.timeMs = remapTime(next.timeMs, options);
  if (typeof next.startMs === 'number') next.startMs = remapTime(next.startMs, options);
  if (typeof next.endMs === 'number') {
    const mappedEnd = remapTime(next.endMs, options);
    next.endMs = typeof next.startMs === 'number' ? Math.max(next.startMs, mappedEnd) : mappedEnd;
  }
  if (Array.isArray(next.keys)) {
    next.keys = next.keys.map(k => remapTimingValue(k, options));
  }
  return next;
}

/**
 * Retime and optionally smooth transition interpolation on a subset of rehearsal
 * changes (e.g. aligning Candidate D's reaction beats with Candidate B's follow-through).
 */
export function retimeRehearsalChanges(
  changes: readonly RehearsalChange[],
  options: RehearsalRetimeOptions,
): RehearsalChange[] {
  const hasTiming = options.offsetMs !== undefined || options.scale !== undefined;
  if (!hasTiming && !options.transitionEasing) return [...changes];
  return changes.map((change, index) => {
    const path = hasTiming
      ? change.path.map(part => ('timeMs' in part ? { timeMs: remapTime(part.timeMs, options) } : part))
      : change.path;
    let after = hasTiming ? remapTimingValue(change.after, options) : change.after;
    if (options.transitionEasing && isRecord(after) && (index === 0 || index === changes.length - 1)) {
      if ('interpolationToNext' in after || ('timeMs' in after && 'value' in after)) {
        after = { ...after, interpolationToNext: options.transitionEasing };
      } else if ('easing' in after && typeof after.easing === 'string') {
        after = { ...after, easing: options.transitionEasing === 'step' ? 'linear' : options.transitionEasing };
      }
    }
    const pathShifted = JSON.stringify(path) !== JSON.stringify(change.path);
    return {
      ...change,
      path,
      before: pathShifted ? undefined : change.before,
      after,
    };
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

function writeAt(value: unknown, [part, ...rest]: RehearsalSelector[], replacement: unknown, parentField?: string): unknown {
  if (!part) return replacement;
  if ('field' in part && isRecord(value)) {
    const next = { ...value };
    const item = writeAt(fieldValue(value, part.field), rest, replacement, part.field);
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
    else if (item !== undefined && 'id' in part && parentField && UNORDERED_ID_COLLECTIONS.has(parentField)) next.push(item);
    else if (item !== undefined) throw new Error('A stable object cannot be added here without its ordered owner.');
    return next;
  }
  throw new Error('The stable owner is no longer present.');
}

/** A whole-list recording can safely rebase membership changes by real ID.
 * Do not merge simultaneous authored reorders or two changes on one member. */
function rebaseSharedCollection(change: RehearsalChange, actual: unknown): { value: unknown } | undefined {
  const input = (value: unknown) => value === undefined ? [] : Array.isArray(value) ? value : undefined;
  const before = input(change.before), after = input(change.after), current = input(actual);
  if (!before || !after || !current) return undefined;
  const old = keyed(before, 'id'), next = keyed(after, 'id'), live = keyed(current, 'id');
  if (!old || !next || !live ||
    !equal([...old.keys()].filter(id => next.has(id)), [...next.keys()].filter(id => old.has(id)))) return undefined;
  const touched = new Set([...old.keys(), ...next.keys()].filter(id => !equal(old.get(id), next.get(id))));
  for (const id of touched) {
    if (!equal(live.get(id), old.get(id)) && !equal(live.get(id), next.get(id))) return undefined;
  }
  const merged = [...live.keys()].filter(id => !touched.has(id) || next.has(id));
  const desired = [...next.keys()];
  for (const [index, id] of desired.entries()) {
    if (!touched.has(id) || merged.includes(id)) continue;
    const nextSibling = desired.slice(index + 1).find(candidate => merged.includes(candidate));
    merged.splice(nextSibling === undefined ? merged.length : merged.indexOf(nextSibling), 0, id);
  }
  return { value: !merged.length && change.after === undefined ? undefined :
    merged.map(id => touched.has(id) ? next.get(id) : live.get(id)) };
}

export function applyRehearsalChanges(current: Project, changes: readonly RehearsalChange[],
  options: { requireSemanticBaseline?: boolean; allowSharedDefinitions?: boolean; allowSharedScenes?: boolean; skipConflicts?: boolean } = {}) {
  let project = current;
  const conflicts: RehearsalSelector[][] = [];
  const applied: RehearsalChange[] = [];
  for (const change of changes) {
    if (isSharedDefinitionPath(change.path)) {
      if (!options.allowSharedDefinitions) {
        conflicts.push(change.path);
        continue;
      }
    } else {
      const owner = change.path[1], layerCollection = change.path[2], layerIdentity = change.path[3];
      const shot = owner && 'id' in owner && project.shots.find(shot => shot.id === owner.id);
      const layer = shot && layerCollection && 'field' in layerCollection && layerCollection.field === 'layers' &&
        layerIdentity && 'id' in layerIdentity && shot.layers.find(layer => layer.id === layerIdentity.id);
      if (!shot || (shot.sharedSceneLink && !options.allowSharedScenes) || (layer && layer.locked)) {
        conflicts.push(change.path);
        continue;
      }
    }
    const context = change.semantics || options.requireSemanticBaseline ? rehearsalSemanticContext(current, change.path) : undefined;
    // Old review receipts remain readable, but cannot safely reverse a context-dependent edit without the original evidence.
    if (options.requireSemanticBaseline && !change.semantics && context !== undefined) {
      conflicts.push(change.path);
      continue;
    }
    const actual = lookup(project, change.path);
    if (actual.found && equal(actual.value, change.after) &&
      (!change.semantics || (context ?? null) === change.semantics.after)) {
      applied.push(change);
      continue;
    }
    if (actual.found && !equal(actual.value, change.before) && !change.semantics &&
      change.path.length === 1 && isSharedDefinitionPath(change.path)) {
      const rebased = rebaseSharedCollection(change, actual.value);
      if (rebased) {
        if (!equal(actual.value, rebased.value)) project = writeAt(project, change.path, rebased.value) as Project;
        applied.push(change);
        continue;
      }
    }
    if (!actual.found || !equal(actual.value, change.before) ||
      change.semantics && (context ?? null) !== change.semantics.before) {
      conflicts.push(change.path);
      continue;
    }
    project = writeAt(project, change.path, change.after) as Project;
    applied.push(change);
  }
  // Check the resulting interpretation too: individually valid picks can still
  // combine a spatial edit with an incompatible reparent from another candidate.
  const semanticConflicts: RehearsalSelector[][] = [];
  if (!conflicts.length || options.skipConflicts) {
    for (const change of applied) {
      if (change.semantics && (rehearsalSemanticContext(project, change.path) ?? null) !== change.semantics.after) {
        semanticConflicts.push(change.path);
      }
    }
  }
  const allConflicts = [...conflicts, ...semanticConflicts];
  const hasFatalConflict = semanticConflicts.length > 0 || (conflicts.length > 0 && !options.skipConflicts);
  return {
    project: hasFatalConflict ? current : project,
    conflicts: allConflicts,
    ...(options.skipConflicts ? { appliedPaths: hasFatalConflict ? [] : applied.map(item => item.path) } : {}),
  };
}
