import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { referencePhaseStillUsable } from './ReferencePhaseSpliceService';
import type { Project } from '../models/project';
import type { AnimationInterpolationSchema } from '../models/animationKeys';
import type { z } from 'zod';
import { DialogueService } from './DialogueService';
import { BATCH_SHIFTABLE_POINT_EVENT_TYPES } from './TimelineEventBatchService';
import { snapToFrame } from '../timeline/frame-grid';
import { materializeSharedSceneIntoShot } from './SharedSceneService';
import { rehearsalSemanticContext } from './rehearsal-semantic-guards';
import { animationTargetIdentity, AnimationTargetRefSchema, AnimationTrackSchema, hasAdaptiveBasis, ShotMotionSchema } from '../models/animationCore';
import { resolveCharacterPartVisualSource } from '../models/character';
import { resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { captureCharacterPartAnimationBasis } from '../character-part-animation';

type AnimationInterpolation = z.infer<typeof AnimationInterpolationSchema>;

import type { RehearsalSelector, ShotTake } from '../models/shotTake';
import type { Shot } from '../models/shot';
export type { RehearsalSelector } from '../models/shotTake';
export interface RehearsalChangeSource {
  candidateId: string;
  candidateVersion: number;
  label?: string;
  path: RehearsalSelector[];
}
export interface RehearsalChange {
  path: RehearsalSelector[];
  before: unknown;
  after: unknown;
  semantics?: { before: string | null; after: string | null };
  sources?: RehearsalChangeSource[];
  /** Coupling key of a combined move; persists only for actual selected changes. */
  retimeBundle?: string;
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

const SHARED_DEFINITION_FIELDS = new Set(['characters', 'voiceProfiles', 'sharedScenes', 'subtitleStyles']);
const UNORDERED_ID_COLLECTIONS = new Set(['timelineEvents', 'audioClips', 'dialogues', 'dialogueAnchors']);

function isSharedDefinitionPath(path: readonly RehearsalSelector[]): boolean {
  const root = path[0];
  return Boolean(root && 'field' in root && SHARED_DEFINITION_FIELDS.has(root.field));
}

function isPartArtworkSlot(path: readonly RehearsalSelector[]): boolean {
  return path.length === 7 && fieldOf(path[2]) === 'layers' && fieldOf(path[4]) === 'characterAppearance' &&
    fieldOf(path[5]) === 'partImages' && fieldOf(path[6]) !== undefined;
}

export function structuralChanges(left: unknown, right: unknown, path: RehearsalSelector[]) {
  const changes: RehearsalChange[] = [];
  function diff(a: unknown, b: unknown, path: RehearsalSelector[]): void {
    if (Object.is(a, b)) return;
    // A bitmap Part's source and its mapping are one authored value. Do not
    // let a later correction to the same Part silently merge on inverse.
    if (isPartArtworkSlot(path) || (path.length === 5 && fieldOf(path[2]) === 'layers' && fieldOf(path[4]) === 'source' &&
      (fieldValue(a, 'artworkRegistration') !== undefined || fieldValue(b, 'artworkRegistration') !== undefined))) {
      if (!equal(a, b)) changes.push({ path, before: a, after: b });
      return;
    }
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
  diff(left, right, path);
  return changes;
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
    voiceProfiles: baseVoices,
    sharedScenes: baseSharedScenes,
    subtitleStyles: baseSubtitleStyles,
    ...baseLockedDefinitions
  } = base;
  const {
    shots: after,
    updatedAt: draftUpdatedAt,
    characters: draftCharacters,
    voiceProfiles: draftVoices,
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
  const sharedDefsChanged = !equal(baseVoices, draftVoices) || !equal(baseCharacters, draftCharacters) ||
    !equal(baseSharedScenes ?? [], draftSharedScenes ?? []) ||
    !equal(baseSubtitleStyles ?? [], draftSubtitleStyles ?? []);
  if (sharedDefsChanged && !options.allowSharedDefinitions) {
    throw new Error('Rehearsal cannot change shared definitions, assets or the Shot list.');
  }
  const allowed = new Set(shotIds);
  const changes: RehearsalChange[] = [];
  function diff(a: unknown, b: unknown, path: RehearsalSelector[]) {
    for (const change of structuralChanges(a, b, path)) changes.push(change);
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
    if (!equal(baseVoices, draftVoices)) diff(baseVoices, draftVoices, [{ field: 'voiceProfiles' }]);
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
  return withRehearsalSemantics(base, draft, changes);
}

export function withRehearsalSemantics(base: Project, draft: Project, changes: RehearsalChange[]) {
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
  const voices = changedDefinitions(before.voiceProfiles, after.voiceProfiles);
  for (const voice of [...before.voiceProfiles, ...after.voiceProfiles]) {
    if (voices.has(voice.id)) sharedCharacterIds.add(voice.characterId);
  }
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
      subtitleStyleIds.has(shot.defaultSubtitleStyleId) ||
      shot.dialogues.some(dialogue => subtitleStyleIds.has(dialogue.subtitleStyleId) ||
        (dialogue.characterId && sharedCharacterIds.has(dialogue.characterId)))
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

/**
 * Shared Scene members are materialized in each Shot by C02, unlike dynamic
 * definition references. A newly attached Shot (or changed inheritance mask)
 * cannot be brought along merely by committing an old candidate's stored paths.
 */
export function rehearsalSharedSceneDependencyConflicts(base: Project, current: Project, candidate: Project): RehearsalSelector[][] {
  const changedScenes = changedDefinitions(current.sharedScenes, candidate.sharedScenes);
  if (!changedScenes.size) return [];
  const baseShots = new Map(base.shots.map(shot => [shot.id, shot]));
  const currentShots = new Map(current.shots.map(shot => [shot.id, shot]));
  const definitions = new Map(candidate.sharedScenes?.map(scene => [scene.id, scene]));
  const result = new Set<string>();
  for (const id of new Set([...baseShots.keys(), ...currentShots.keys()])) {
    const first = baseShots.get(id)?.sharedSceneLink;
    const live = currentShots.get(id)?.sharedSceneLink;
    if ((first && changedScenes.has(first.sharedSceneId) || live && changedScenes.has(live.sharedSceneId)) &&
      !equal(first, live)) result.add(id);
  }
  for (const shot of candidate.shots) {
    const sharedId = shot.sharedSceneLink?.sharedSceneId;
    if (!sharedId || !changedScenes.has(sharedId)) continue;
    const definition = definitions.get(sharedId);
    // A resumed or composed candidate may have omitted inherited changes:
    // check the formal materializer without writing or mutating the candidate.
    if (!definition || !equal(materializeSharedSceneIntoShot(shot, definition), shot)) result.add(shot.id);
  }
  return [...result].map(id => [{ field: 'shots' }, { id }, { field: 'sharedSceneLink' }]);
}

interface RehearsalFramingBaseline {
  shotId: string;
  camera: string;
  face: string;
}

function framingContext(project: Project, shot: Shot): RehearsalFramingBaseline {
  const layers = shot.layers.flatMap(layer => {
    if (layer.source.kind !== 'character') return [];
    const { characterId, expressionId } = layer.source;
    const actor = project.characters.find(item => item.id === characterId);
    const appearance = layer.characterAppearance;
    const binding = actor?.mode === 'adaptive-parts' ? actor.faceBinding : undefined;
    const faceParts = new Set(binding ? [binding.targetPartId, ...binding.replacePartIds] : []);
    const partFace = [...faceParts].map(id => [id, appearance?.partImages?.[id], layer.characterPartOverrides?.[id],
      actor?.mode === 'adaptive-parts' ? actor.parts.find(part => part.partId === id) : undefined]);
    const motion = layer.shotMotion?.tracks.filter(track => track.target.kind === 'character-node' &&
      (track.target.nodeId === 'face' || track.target.nodeId.startsWith('part:') && faceParts.has(track.target.nodeId.slice(5))));
    return [{ layerId: layer.id, characterId, expressionId, motion: motion?.length ? motion : undefined, binding, partFace,
      placement: actor?.mode === 'composite' ? actor.facePlacement : undefined,
      expressions: actor?.expressions, defaultExpressionId: actor?.defaultExpressionId,
      mouth: [actor?.mouthOpenAssetId, actor && 'mouthOpenVisualSource' in actor ? actor.mouthOpenVisualSource : undefined],
      privateFace: [appearance?.expressionImages, appearance?.mouthOpenAssetId, appearance?.whole, appearance?.skinId, appearance?.rigless] }];
  });
  return { shotId: shot.id, camera: bytesToHex(sha256(JSON.stringify(shot.camera ?? null))),
    face: bytesToHex(sha256(JSON.stringify([layers, shot.timelineEvents.filter(event => event.type === 'expression' || event.type === 'mouth-cue')]))) };
}

export function rehearsalFramingBaseline(project: Project, shotIds: readonly string[]) {
  return project.shots.filter(shot => shotIds.includes(shot.id)).map(shot => framingContext(project, shot));
}

// Distinct native addresses need not be visually independent. Old drafts
// without a reviewed context can still preview, but cannot silently adopt a
// camera/face edit or reinterpret the current context as their old baseline.
export function rehearsalFramingContextConflicts(base: Project, current: Project, rebased: Project, shotIds: readonly string[],
  retainedBaseline?: readonly RehearsalFramingBaseline[]) {
  if (current === rebased) return [];
  return shotIds.flatMap(id => {
    const first = base.shots.find(row => row.id === id);
    const live = current.shots.find(row => row.id === id);
    const next = rebased.shots.find(row => row.id === id);
    if (!live || !next || live === next && live.camera === next.camera && current.characters === rebased.characters) return [];
    const prior = retainedBaseline ? retainedBaseline.find(row => row.shotId === id)
      : first && framingContext(base, first);
    const liveContext = framingContext(current, live);
    const nextContext = framingContext(rebased, next);
    return (liveContext.camera !== nextContext.camera && (!prior || prior.face !== liveContext.face) ||
      liveContext.face !== nextContext.face && (!prior || prior.camera !== liveContext.camera)) ? [id] : [];
  });
}

export interface RehearsalChangeScopeFilter {
  readonly shotIds?: readonly string[];
  readonly layerIds?: readonly string[];
  readonly collections?: readonly string[];
  readonly timeRange?: { readonly startMs: number; readonly endMs: number };
}

function fieldOf(part: RehearsalSelector | undefined) {
  return part && 'field' in part ? part.field : undefined;
}

function idOf(part: RehearsalSelector | undefined) {
  return part && 'id' in part ? part.id : undefined;
}

type RehearsalSides = { base: Project; candidate: Project };

function timedOwnerPath(path: RehearsalSelector[]): RehearsalSelector[] | undefined {
  const collection = fieldOf(path[2]);
  if (collection && ['timelineEvents', 'audioClips', 'dialogues', 'recurringRules'].includes(collection) && idOf(path[3])) {
    return path.slice(0, 4);
  }
  const timeIndex = path.findIndex(part => 'timeMs' in part);
  if (timeIndex !== -1) return path.slice(0, timeIndex + 1);
  const last = path.at(-1);
  if (last && ('track' in last || fieldOf(last) === 'camera' || fieldOf(last) === 'shotMotion')) return path;
  return undefined;
}

function timedRecords(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value.flatMap(timedRecords);
  if (!isRecord(value)) return [];
  if (typeof value.timeMs === 'number' || typeof value.startMs === 'number') return [value];
  return ['keys', 'tracks', 'overrides'].flatMap(field => Array.isArray(value[field]) ? timedRecords(value[field]) : []);
}

export function matchesRehearsalChangeScope(change: RehearsalChange, scope: RehearsalChangeScopeFilter, sides: RehearsalSides): boolean {
  const [root, shot, collection, member] = change.path;
  if (scope.shotIds?.length && (fieldOf(root) !== 'shots' || !idOf(shot) || !scope.shotIds.includes(idOf(shot)!))) return false;
  const collectionName = fieldOf(collection);
  if (scope.collections?.length && (!collectionName || !scope.collections.includes(collectionName))) return false;

  const timelineOwner = timedOwnerPath(change.path);
  const ownerPath = collectionName === 'layers' && idOf(member) ? change.path.slice(0, 4) : timelineOwner;
  const before = ownerPath ? lookup(sides.base, ownerPath).value : change.before;
  const after = ownerPath ? lookup(sides.candidate, ownerPath).value : change.after;
  if (scope.layerIds?.length) {
    const ids = collectionName === 'layers' ? [idOf(member)] : [before, after].flatMap(value =>
      isRecord(value) ? [value.layerId, value.speakerLayerId] : []);
    if (!ids.some(id => typeof id === 'string' && scope.layerIds!.includes(id))) return false;
  }
  if (!scope.timeRange) return true;

  const { startMs, endMs } = scope.timeRange;
  // Stable members carry their actual interval even when the chosen change is
  // a property of the member. Whole containers are indivisible: don't let an
  // in-range key silently select their unrelated out-of-range content.
  const values = timelineOwner ? [lookup(sides.base, timelineOwner).value, lookup(sides.candidate, timelineOwner).value]
    : [change.before, change.after];
  const records = values.flatMap(timedRecords);
  const intersects = (record: Record<string, unknown>) => {
    const start = typeof record.timeMs === 'number' ? record.timeMs : record.startMs;
    if (typeof start !== 'number') return false;
    const end = record.endMs;
    return typeof end === 'number' && end > start
      ? start < endMs && end > startMs
      : start >= startMs && start < endMs;
  };
  if (!records.length) return false;
  const ownerEnd = timelineOwner?.at(-1);
  const isWhole = !ownerEnd || 'track' in ownerEnd || 'field' in ownerEnd;
  return isWhole ? records.every(intersects) : records.some(intersects);
}

function remapTime(value: number, options: RehearsalRetimeOptions, grid: boolean) {
  const anchor = options.anchorMs ?? 0;
  const raw = anchor + (value - anchor) * (options.scale ?? 1) + (options.offsetMs ?? 0);
  if (!Number.isFinite(raw) || raw < 0) return undefined;
  return grid ? snapToFrame(raw) : Math.round(raw);
}

export function rehearsalEventsConflict(project: Project, shotId: string, a: unknown, b: unknown) {
  if (!isRecord(a) || !isRecord(b) || a.id === b.id || a.layerId !== b.layerId || a.type !== b.type) return false;
  if (BATCH_SHIFTABLE_POINT_EVENT_TYPES.some(type => type === a.type)) {
    return a.startMs === b.startMs && (a.type !== 'character-part-attachment' || a.partId === b.partId);
  }
  if ((a.type !== 'graphic-playback' && a.type !== 'character-action') ||
      !(Number(a.startMs) < Number(b.endMs) && Number(b.startMs) < Number(a.endMs))) return false;
  if (a.type === 'graphic-playback') return true;
  if (isRecord(a.referencePhase) && isRecord(b.referencePhase)) {
    const pick = (row: Record<string, unknown>, field: string) => Array.isArray(row[field]) ? row[field] as unknown[] : [];
    for (const field of ['partIds', 'boneIds']) {
      const left = pick(a.referencePhase, field), right = pick(b.referencePhase, field);
      if (left.some(id => right.includes(id))) return true;
    }
  }
  const source = project.shots.find(shot => shot.id === shotId)?.layers.find(layer => layer.id === a.layerId)?.source;
  const actor = source?.kind === 'character' && project.characters.find(character => character.id === source.characterId);
  return !actor || actor.mode !== 'adaptive-parts' || ![a, b].every(event =>
    actor.actions?.some(action => action.id === event.actionId && 'kind' in action));
}

function timingAnchored(project: Project, path: RehearsalSelector[], record: Record<string, unknown>) {
  if (typeof record.dialogueAnchorId === 'string') return true;
  const shot = project.shots.find(row => row.id === idOf(path[1]));
  const collection = fieldOf(path[2]), member = idOf(path[3]);
  if (collection === 'audioClips' && member && shot?.dialogues.some(line => line.audioClipId === member)) return true;
  if (record.type === 'mouth-pose' && record.dialogueId) return true;
  return Boolean(shot?.dialogueAnchors?.some(anchor =>
    collection === 'timelineEvents' && anchor.target.kind === 'event' && anchor.target.eventId === member ||
    collection === 'dialogues' && anchor.dialogueId === member));
}

function remapContainer(value: unknown, options: RehearsalRetimeOptions, durationMs: number): unknown {
  if (Array.isArray(value)) {
    const rows = value.map(item => remapContainer(item, options, durationMs));
    const times = rows.filter(isRecord).flatMap(row => typeof row.timeMs === 'number' ? [row.timeMs] : []);
    if (new Set(times).size !== times.length) throw new Error('The new frame grid collapses more than one sample into the same time.');
    return rows;
  }
  if (!isRecord(value)) return value;
  if (typeof value.dialogueAnchorId === 'string') throw new Error('A coupled anchor requires its own formal retime operation.');
  const next = { ...value };
  if (typeof value.timeMs === 'number') {
    const timeMs = remapTime(value.timeMs, options, true);
    if (timeMs === undefined || timeMs > durationMs) throw new Error('The moved sample would leave its Shot.');
    next.timeMs = timeMs;
  }
  if (typeof value.startMs === 'number') {
    const startMs = remapTime(value.startMs, options, false);
    const endMs = typeof value.endMs === 'number' ? remapTime(value.endMs, options, false) : undefined;
    if (startMs === undefined || startMs >= durationMs || (typeof value.endMs === 'number' &&
        (endMs === undefined || endMs > durationMs || endMs < startMs || (endMs === startMs && value.endMs > value.startMs)))) {
      throw new Error('The relocated interval would become invalid in its Shot.');
    }
    next.startMs = startMs;
    if (endMs !== undefined) next.endMs = endMs;
  }
  if (isRecord(value.subtitleWindow)) next.subtitleWindow = remapContainer(value.subtitleWindow, options, durationMs);
  if (typeof value.playbackStartMs === 'number') {
    const origin = remapTime(value.playbackStartMs, options, false);
    if (origin === undefined) throw new Error('The Graphic playback origin would cross the start of its Shot.');
    next.playbackStartMs = origin;
  }
  for (const key of ['keys', 'tracks', 'overrides']) {
    const items = value[key];
    if (!Array.isArray(items)) continue;
    const seed = key === 'keys' && trackIdentity(value) && isRecord(items[0]) && items[0].timeMs === 0 ? items[0] : undefined;
    if (seed) {
      const moved = remapContainer(items.slice(1), options, durationMs) as unknown[];
      if (moved.some(item => isRecord(item) && item.timeMs === 0)) throw new Error('A moved sample would overwrite the protected 0 ms key.');
      next[key] = [seed, ...moved];
    } else next[key] = remapContainer(items, options, durationMs);
  }
  return next;
}

/**
 * Place whole authored samples/intervals, not naked numbers or paths dangling
 * below a nonexistent destination key. A moved property edit on a base key
 * creates a sample at its destination without silently deleting the base key.
 */
export function retimeRehearsalChanges(
  changes: readonly RehearsalChange[],
  options: RehearsalRetimeOptions,
  sides: RehearsalSides,
): { changes: RehearsalChange[]; conflicts: RehearsalSelector[][] } {
  const timing = (options.offsetMs ?? 0) !== 0 || (options.scale ?? 1) !== 1;
  const passthrough: RehearsalChange[] = [];
  const conflicts: RehearsalSelector[][] = [];
  const byOwner = new Map<string, { path: RehearsalSelector[]; changes: RehearsalChange[] }>();
  for (const change of changes) {
    const path = timedOwnerPath(change.path);
    if (!path) { passthrough.push(change); continue; }
    const key = JSON.stringify(path);
    const group = byOwner.get(key) ?? { path, changes: [] };
    group.changes.push(change);
    byOwner.set(key, group);
  }

  type Move = { from: RehearsalSelector[]; before: Record<string, unknown>; bundle: string };
  const movedTo = new Map<string, Move>();
  const handled = new Set<string>();
  const checkedTracks = new Set<string>();
  function withoutTime(row: Record<string, unknown>) {
    const value = { ...row };
    delete value.timeMs;
    return value;
  }
  for (const { path } of byOwner.values()) {
    const tail = path.at(-1);
    if (!tail || !('timeMs' in tail)) continue;
    const owner = path.slice(0, -1);
    const trackKey = JSON.stringify(owner);
    if (checkedTracks.has(trackKey)) continue;
    checkedTracks.add(trackKey);
    const old = lookup(sides.base, owner).value;
    const next = lookup(sides.candidate, owner).value;
    const oldKeys = Array.isArray(old) ? keyed(old, 'timeMs') : undefined;
    const nextKeys = Array.isArray(next) ? keyed(next, 'timeMs') : undefined;
    if (!oldKeys || !nextKeys) continue;
    const gone = [...oldKeys].filter(([time]) => !nextKeys.has(time));
    const added = [...nextKeys].filter(([time]) => !oldKeys.has(time));
    if (!gone.length || !added.length) continue;
    const pathFor = (time: number | string) => [...owner, { timeMs: Number(time) }];
    for (const [newTime, newKey] of added) {
      const to = pathFor(newTime);
      const toKey = JSON.stringify(to);
      if (!isRecord(newKey)) continue;
      const candidates = gone.filter(([, key]) => isRecord(key) && equal(withoutTime(key), withoutTime(newKey)));
      const origin = candidates[0];
      if (candidates.length === 1 && origin && isRecord(origin[1]) &&
          added.filter(([, key]) => isRecord(key) && equal(withoutTime(key), withoutTime(newKey))).length === 1) {
        const from = pathFor(origin[0]);
        const fromKey = JSON.stringify(from);
        const coupled = byOwner.has(fromKey) && byOwner.has(toKey);
        handled.add(fromKey);
        if (coupled) movedTo.set(toKey, { from, before: origin[1], bundle: JSON.stringify([from, to]) });
        else {
          handled.add(toKey);
          if (byOwner.has(fromKey) || byOwner.has(toKey)) conflicts.push(from, to);
        }
      } else if (byOwner.has(toKey)) {
        handled.add(toKey);
        conflicts.push(to);
      }
    }
    // Remaining removals cannot be matched to a unique authored destination.
    for (const [oldTime] of gone) {
      const from = pathFor(oldTime), key = JSON.stringify(from);
      if (byOwner.has(key) && !handled.has(key)) { handled.add(key); conflicts.push(from); }
    }
  }
  const placements: Array<{ source: RehearsalSelector[]; path: RehearsalSelector[]; value: Record<string, unknown>; baseRecord: unknown; move?: Move; sources?: RehearsalChangeSource[] }> = [];
  for (const { path, changes: group } of byOwner.values()) {
    const key = JSON.stringify(path);
    if (handled.has(key)) continue;
    const move = movedTo.get(key);
    if (!timing && !options.transitionEasing && !move) { passthrough.push(...group); continue; }
    const baseRecord = lookup(sides.base, path).value;
    const authored = lookup(sides.candidate, path).value;
    if (!isRecord(authored)) {
      if (timing) conflicts.push(path);
      else passthrough.push(...group);
      continue;
    }
    const shot = sides.base.shots.find(row => row.id === idOf(path[1]));
    const last = path.at(-1)!;
    if (!shot || (timing && (timingAnchored(sides.candidate, path, authored) ||
      (isRecord(baseRecord) && timingAnchored(sides.base, path, baseRecord))))) {
      conflicts.push(path);
      continue;
    }
    let selected: unknown = baseRecord;
    for (const change of group) selected = writeAt(selected, change.path.slice(path.length), change.after);
    if (!isRecord(selected)) { conflicts.push(path); continue; }
    let value = selected;
    if (timing) {
      try { value = remapContainer(value, options, shot.durationMs) as Record<string, unknown>; }
      catch { conflicts.push(path, ...(move ? [move.from] : [])); continue; }
    }
    const collection = fieldOf(path[2]);
    if (timing && collection === 'dialogues' && (value.audioClipId || (isRecord(baseRecord) && baseRecord.audioClipId) ||
        shot.timelineEvents.some(event => event.type === 'mouth-pose' && event.dialogueId === value.id))) {
      // Move bound media through the editor service. A shared voice clip must
      // be copied for this line. Stretching recorded audio is a separate edit.
      const line = shot.dialogues.find(item => item.id === value.id);
      if (!line || line.audioClipId !== value.audioClipId || typeof value.startMs !== 'number' ||
          typeof value.endMs !== 'number' || value.endMs - value.startMs !== line.endMs - line.startMs) {
        conflicts.push(path);
        continue;
      }
      try {
        const moved = new DialogueService().move(sides.base, { shotId: shot.id, dialogueId: line.id,
          deltaMs: value.startMs - line.startMs });
        const updated = moved.shots.find(item => item.id === shot.id)!.dialogues.find(item => item.id === line.id)!;
        if (updated.startMs !== value.startMs || updated.endMs !== value.endMs) throw new Error('Bound timing was clamped.');
        const projected = writeAt(moved, path, { ...value, audioClipId: updated.audioClipId }) as Project;
        const bundle = rehearsalChanges(sides.base, projected, [shot.id], { allowSharedScenes: true });
        const sources = group.flatMap(change => change.sources ?? []).slice(0, 32);
        passthrough.push(...bundle.map(change => ({ ...change, retimeBundle: key, ...(sources.length ? { sources } : {}) })));
      } catch { conflicts.push(path); }
      continue;
    }
    if (timing && collection === 'audioClips' && typeof value.startMs === 'number' && typeof value.endMs === 'number') {
      const asset = sides.base.assets.find(row => row.id === value.assetId);
      if (asset?.kind !== 'audio' || asset.durationMs === undefined ||
        Number(value.offsetMs ?? 0) + value.endMs - value.startMs > asset.durationMs) {
        conflicts.push(path);
        continue;
      }
    }
    if (timing && collection === 'timelineEvents' &&
        shot.timelineEvents.some(event => rehearsalEventsConflict(sides.base, shot.id, value, event))) {
      conflicts.push(path);
      continue;
    }
    const destination = 'timeMs' in last && typeof value.timeMs === 'number'
      ? [...path.slice(0, -1), { timeMs: value.timeMs }] : path;
    placements.push({ source: path, path: destination, value, baseRecord, ...(move ? { move } : {}),
      sources: group.flatMap(change => change.sources ?? []).slice(0, 32) });
  }

  // An explicit transition alters only the authored boundary key curves.
  // Leave the native zero seed, discrete visibility keys and other curves alone.
  const transition = options.transitionEasing;
  if (transition) {
    function applyEdges(keys: Array<Record<string, unknown>>) {
      keys.sort((a, b) => Number(a.timeMs) - Number(b.timeMs));
      for (const edge of new Set([keys[0], keys.at(-1)])) if (edge) {
        edge.interpolationToNext = transition;
        delete edge.curveToNext;
      }
    }
    function applyContainer(value: Record<string, unknown>): Record<string, unknown> {
      const identity = trackIdentity(value);
      if (identity?.endsWith('/appearance.visible')) return value;
      const next = { ...value };
      if (Array.isArray(value.keys)) {
        next.keys = value.keys.map(key => isRecord(key) ? { ...key } : key);
        applyEdges((next.keys as unknown[]).filter(isRecord).filter(key =>
          'interpolationToNext' in key && (!identity || key.timeMs !== 0)));
      }
      if (Array.isArray(value.tracks)) next.tracks = value.tracks.map(track => isRecord(track) ? applyContainer(track) : track);
      return next;
    }
    const tracks = new Map<string, Array<Record<string, unknown>>>();
    for (const placement of placements) {
      const owner = placement.path.at(-1);
      if (owner && 'timeMs' in owner && 'interpolationToNext' in placement.value) {
        if (placement.path.some(part => 'track' in part && part.track.endsWith('/appearance.visible'))) continue;
        const key = JSON.stringify(placement.path.slice(0, -1));
        const track = tracks.get(key) ?? [];
        track.push(placement.value);
        tracks.set(key, track);
      } else placement.value = applyContainer(placement.value);
    }
    for (const keys of tracks.values()) applyEdges(keys);
  }

  const count = new Map<string, number>();
  for (const placement of placements) {
    const key = JSON.stringify(placement.path);
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  const remapped: RehearsalChange[] = [];
  for (const { path, source, value, baseRecord, move, sources } of placements) {
    if (move && JSON.stringify(move.from) === JSON.stringify(path) && equal(move.before, value)) continue;
    const shifted = JSON.stringify(path) !== JSON.stringify(source);
    const actual = lookup(sides.base, path);
    if (count.get(JSON.stringify(path))! > 1 || !actual.found ||
        (shifted && actual.value !== undefined && !equal(actual.value, value))) {
      conflicts.push(path, ...(move ? [move.from] : []));
      continue;
    }
    const before = shifted ? undefined : baseRecord;
    const guarded = rehearsalSemanticContext(sides.base, path);
    const projected = writeAt(sides.base, path, value) as Project;
    const context = rehearsalSemanticContext(projected, path);
    const provenance = sources?.length ? { sources } : {};
    remapped.push({ path, before, after: value, ...provenance, ...(move ? { retimeBundle: move.bundle } : {}), ...(guarded === undefined && context === undefined
      ? {} : { semantics: { before: guarded ?? null, after: context ?? null } }) });
    if (move) {
      const fromContext = rehearsalSemanticContext(sides.base, move.from);
      const withoutOrigin = writeAt(sides.base, move.from, undefined) as Project;
      const removedContext = rehearsalSemanticContext(withoutOrigin, move.from);
      remapped.push({ path: move.from, before: move.before, after: undefined, ...provenance, retimeBundle: move.bundle,
        ...(fromContext === undefined && removedContext === undefined ? {} :
          { semantics: { before: fromContext ?? null, after: removedContext ?? null } }) });
    }
  }
  return { changes: [...passthrough, ...remapped], conflicts };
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

export function changedRehearsalLocks(before: Project, after: Project, paths: readonly RehearsalSelector[][]) {
  return paths.filter(path => {
    const original = lookup(before, path), candidate = lookup(after, path);
    return original.found !== candidate.found || !equal(original.value, candidate.value);
  });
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

/** A persisted fit may originally have created the appearance map, or
 * changed a whole frozen-reference array. Rebase only its proven bitmap Part
 * slots without touching live siblings. Any other diff uses ordinary conflict
 * handling and the inverse transaction remains atomic.
 */
export function rebaseRecordedArtworkInverse(project: Project, change: RehearsalChange,
  versions: readonly { shotId: string; before: { id: string }; after: { id: string } }[],
  companions: readonly RehearsalChange[] = []): RehearsalChange {
  const { path, before, after } = change;
  const shotId = idOf(path[1]), layerId = idOf(path[3]);
  if (!layerId || fieldOf(path[0]) !== 'shots' || fieldOf(path[2]) !== 'layers') return change;
  const live = lookup(project, path);
  const firstAdaptiveBasis = path.length === 6 && fieldOf(path[4]) === 'shotMotion' &&
    fieldOf(path[5]) === 'adaptiveBasis' && before !== undefined && after === undefined;
  if (!live.found || !firstAdaptiveBasis && equal(live.value, before) || equal(live.value, after)) return change;
  const bitmapId = (value: unknown) => isRecord(value) && value.kind === 'image' && typeof value.assetId === 'string'
    ? value.assetId : undefined;
  const recorded = (fitted: unknown, restored: unknown) => {
    const fittedId = bitmapId(fitted), restoredId = bitmapId(restored);
    return fittedId !== undefined && (restored === undefined || restoredId !== undefined) &&
      versions.some(version => version.shotId === shotId && version.after.id === fittedId &&
        (restored === undefined || version.before.id === restoredId));
  };
  const mergeSlots = (fitted: unknown, restored: unknown, current: unknown) => {
    if ([fitted, restored, current].some(value => value !== undefined && !isRecord(value))) return;
    const old = isRecord(fitted) ? fitted : {}, target = isRecord(restored) ? restored : {};
    const result = { ...(isRecord(current) ? current : {}) };
    const touched = [...new Set([...Object.keys(old), ...Object.keys(target)])].filter(id => !equal(fieldValue(old, id), fieldValue(target, id)));
    if (!touched.length) return;
    for (const id of touched) {
      const fitted = fieldValue(old, id), original = fieldValue(target, id), present = fieldValue(result, id);
      if (!recorded(fitted, original) || !equal(present, fitted) && !equal(present, original)) return;
      if (original === undefined) delete result[id];
      else Object.defineProperty(result, id, { value: original, enumerable: true });
    }
    return { value: Object.keys(result).length ? result : undefined };
  };
  if (fieldOf(path[4]) === 'characterAppearance') {
    if (path.length === 6 && fieldOf(path[5]) === 'partImages') {
      const rebased = mergeSlots(before, after, live.value);
      return rebased ? { ...change, before: live.value, after: rebased.value } : change;
    }
    if (path.length === 5) {
      const split = (value: unknown) => {
        const { partImages, ...other } = isRecord(value) ? value : {};
        return { partImages, other };
      };
      const fitted = split(before), restored = split(after), current = split(live.value);
      if (!equal(fitted.other, restored.other)) return change;
      const rebased = mergeSlots(fitted.partImages, restored.partImages, current.partImages);
      if (rebased) return { ...change, before: live.value,
        after: rebased.value ? { ...current.other, partImages: rebased.value }
          : Object.keys(current.other).length ? current.other : undefined };
    }
  }
  const firstMotion = path.length === 5 && fieldOf(path[4]) === 'shotMotion' && after === undefined;
  if (firstMotion || firstAdaptiveBasis) {
    // The first adaptive key may have initialized either the entire native
    // envelope or just its basis over already-authored layer-level tracks.
    const original = ShotMotionSchema.safeParse(firstAdaptiveBasis ? { tracks: [], adaptiveBasis: before } : before);
    const current = ShotMotionSchema.safeParse(firstAdaptiveBasis ? lookup(project, path.slice(0, 5)).value : live.value);
    if (!original.success || !current.success || !hasAdaptiveBasis(original.data) || !hasAdaptiveBasis(current.data) ||
      !equal(original.data.adaptiveBasis.fixedCharacterCenter, current.data.adaptiveBasis.fixedCharacterCenter)) return change;
    const fitted = original.data, present = current.data;
    let artworkRestored = project;
    const fittedParts = new Map<string, unknown>();
    for (const sibling of companions) {
      if (fieldOf(sibling.path[4]) !== 'characterAppearance' || !equal(sibling.path.slice(0, 4), path.slice(0, 4))) continue;
      const pair = (value: unknown): unknown => sibling.path.length === 5 ? fieldValue(value, 'partImages')
        : fieldOf(sibling.path[5]) !== 'partImages' ? undefined
          : sibling.path.length === 6 ? value : sibling.path.length === 7
            ? { [fieldOf(sibling.path[6]) ?? '']: value } : undefined;
      const fittedSlots = pair(sibling.before), restoredSlots = pair(sibling.after);
      if (!isRecord(fittedSlots)) continue;
      for (const [partId, value] of Object.entries(fittedSlots)) {
        const restored = fieldValue(restoredSlots, partId);
        if (equal(value, restored)) continue;
        if (!recorded(value, restored)) return change;
        fittedParts.set(partId, value);
      }
      const rebased = rebaseRecordedArtworkInverse(artworkRestored, sibling, versions);
      const slot = lookup(artworkRestored, sibling.path);
      if (!slot.found || !equal(slot.value, rebased.before) && !equal(slot.value, rebased.after)) return change;
      artworkRestored = writeAt(artworkRestored, sibling.path, rebased.after) as Project;
    }
    if (!fittedParts.size) return change;
    const layer = artworkRestored.shots.find(shot => shot.id === shotId)?.layers.find(row => row.id === layerId);
    const character = layer && resolveLayerCharacter(artworkRestored, layer);
    if (character?.mode !== 'adaptive-parts') return change;
    const effectiveParts = new Map(character.parts.map(part => [part.partId, resolveCharacterPartVisualSource(part)]));
    const fittedBasis = new Map(fitted.adaptiveBasis.parts.map(part => [part.target.partId, part]));
    const parts: typeof present.adaptiveBasis.parts = [];
    for (const part of present.adaptiveBasis.parts) {
      const partId = part.target.partId, entry = fittedParts.get(partId);
      if (!entry) { parts.push(part); continue; }
      const originalBasis = fittedBasis.get(partId), restored = effectiveParts.get(partId);
      if (!originalBasis || !restored || !recorded(entry, restored) ||
        !equal(originalBasis.visualSource, entry) && !equal(originalBasis.visualSource, restored) ||
        !equal({ ...part, visualSource: originalBasis.visualSource }, originalBasis) ||
        !equal(part.visualSource, entry) && !equal(part.visualSource, restored)) return change;
      parts.push({ ...part, visualSource: restored });
    }
    if ([...fittedParts.keys()].some(id => !parts.some(part => part.target.partId === id))) return change;

    const fittedTracks = new Map(fitted.tracks.map(track => [trackIdentity(track), track]));
    if (firstAdaptiveBasis) for (const sibling of companions) {
      const selector = sibling.path[6];
      if (sibling.path.length !== 7 || !equal(sibling.path.slice(0, 5), path.slice(0, 5)) ||
          fieldOf(sibling.path[5]) !== 'tracks' || !selector || !('track' in selector) || sibling.after !== undefined ||
          trackIdentity(sibling.before) !== selector.track) continue;
      const track = AnimationTrackSchema.safeParse(sibling.before);
      if (!track.success || !['character-bone', 'character-part'].includes(track.data.target.kind)) continue;
      // The native track is its own receipt change in an existing envelope;
      // removing the basis must follow exactly those selected track inverses.
      fittedTracks.set(selector.track, track.data);
    }
    if (firstAdaptiveBasis && !fittedTracks.size) return change;
    const tracks: typeof present.tracks = [];
    for (const track of present.tracks) {
      const prior = fittedTracks.get(trackIdentity(track));
      if (!prior) { tracks.push(track); continue; }
      // When a later edit shares the same track, its protected 0 ms
      // anchor and interpolation belong to both edits. Keep that conflict
      // rather than deleting the origin key or changing the later curve.
      if (!equal(track, prior)) return change;
    }
    const adaptiveBasis = { ...present.adaptiveBasis, parts };
    // If no independent keys or frozen geometry remain, return to the
    // native editable base. Never drop a later independent frozen edit.
    if (firstAdaptiveBasis ? tracks.every(track => track.target.kind === 'layer') : !tracks.length) {
      try {
        if (equal(adaptiveBasis, captureCharacterPartAnimationBasis(artworkRestored, character, layerId).adaptiveBasis))
          return { ...change, before: live.value, after: undefined };
      } catch { return change; }
    }
    return { ...change, before: live.value, after: firstAdaptiveBasis ? adaptiveBasis : { tracks, adaptiveBasis } };
  }
  if (path.length !== 7 || fieldOf(path[4]) !== 'shotMotion' || fieldOf(path[5]) !== 'adaptiveBasis' ||
      fieldOf(path[6]) !== 'parts' || !Array.isArray(before) || !Array.isArray(after) || !Array.isArray(live.value)) return change;
  const identity = (item: unknown) => {
    if (!isRecord(item)) return undefined;
    const target = AnimationTargetRefSchema.safeParse(item.target);
    return target.success && target.data.kind === 'character-part' && target.data.layerId === layerId ? target.data.partId : undefined;
  };
  const fittedIds = before.map(identity), restoredIds = after.map(identity), currentIds = live.value.map(identity);
  if ([fittedIds, restoredIds, currentIds].some(ids => ids.includes(undefined) || new Set(ids).size !== ids.length) ||
      !equal(fittedIds, restoredIds)) return change;
  const next = [...live.value];
  for (const [index, fitted] of before.entries()) {
    const original = after[index];
    if (equal(fitted, original)) continue;
    if (!isRecord(fitted) || !isRecord(original)) return change;
    const { visualSource, ...other } = fitted;
    const { visualSource: originalSource, ...originalOther } = original;
    const at = currentIds.indexOf(fittedIds[index]);
    if (at < 0 || !equal(other, originalOther) || !recorded(visualSource, originalSource) ||
        !equal(next[at], fitted) && !equal(next[at], original)) return change;
    next[at] = original;
  }
  return { ...change, before: live.value, after: next };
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

/** A whole-list recording can safely rebase membership changes by real ID.
 * Do not merge simultaneous authored reorders or two changes on one member. */
export function rebaseSharedCollection(change: { before?: unknown; after?: unknown }, actual: unknown): { value: unknown } | undefined {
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

/** Assemble a read-only historical projection. The Save/Confirm path still
 * compares its actual candidate delta against the live Project. */
export function restoreRehearsalProjection(current: Project, beforeShots: readonly Shot[],
  changes: readonly RehearsalChange[]): Project {
  const byId = new Map(beforeShots.map(shot => [shot.id, shot]));
  let baseline = { ...current, shots: current.shots.map(shot => byId.get(shot.id) ?? shot) };
  for (const change of invertRehearsalChanges(changes)) {
    if (isSharedDefinitionPath(change.path) && lookup(baseline, change.path).found) {
      baseline = writeAt(baseline, change.path, change.after) as Project;
    }
  }
  return baseline;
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
      const collection = fieldOf(layerCollection), member = idOf(layerIdentity);
      const event = shot && collection === 'timelineEvents' && shot.timelineEvents.find(item => item.id === member);
      const layerId = collection === 'layers' ? member : event ? event.layerId :
        collection === 'timelineEvents' && isRecord(change.after) ? change.after.layerId : undefined;
      const layer = shot && shot.layers.find(item => item.id === layerId);
      const unlock = collection === 'layers' && fieldOf(change.path[4]) === 'locked' && change.after === false;
      if (!shot || (shot.sharedSceneLink && !options.allowSharedScenes) || (layer && layer.locked && !unlock)) {
        conflicts.push(change.path);
        continue;
      }
    }
    // A native rehearsal can reserve a controller UUID before allocating it.
    // Recheck ownership against the rebased Project: another Shot can claim
    // that ID after the candidate was built. Leave legacy IDs and unchanged
    // controls alone; regular Layer order changes do not reserve a new ID.
    const ownerId = idOf(change.path[1]);
    if (change.path.length === 3 && fieldOf(change.path[0]) === 'shots' && ownerId &&
        fieldOf(change.path[2]) === 'layers' && Array.isArray(change.before) && Array.isArray(change.after)) {
      const priorIds = keyed(change.before, 'id');
      const addedControls = new Set(change.after.flatMap(layer => isRecord(layer) && typeof layer.id === 'string' &&
        !priorIds?.has(layer.id) && isRecord(layer.source) && layer.source.kind === 'control' ? [layer.id] : []));
      if (addedControls.size && project.shots.some(shot => shot.id !== ownerId &&
          shot.layers.some(layer => addedControls.has(layer.id)))) {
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
      if (fieldOf(change.path[2]) === 'timelineEvents') {
        const shot = project.shots.find(row => row.id === idOf(change.path[1]));
        const event = shot?.timelineEvents.find(row => row.id === idOf(change.path[3]));
        if (event && shot && (shot.timelineEvents.some(other => rehearsalEventsConflict(project, shot.id, event, other)) ||
          event.type === 'character-action' && !referencePhaseStillUsable(project, shot, event))) {
          semanticConflicts.push(change.path);
          continue;
        }
      }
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

export { lookup as readRehearsalValue, trackIdentity as rehearsalTrackIdentity };
