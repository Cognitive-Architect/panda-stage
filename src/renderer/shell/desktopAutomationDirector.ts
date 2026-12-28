import { AnimationTrackSchema, ShotMotionSchema, type AnimationTrack } from '../../domain/models/animationCore';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { exclusiveOccurrenceTake, occurrenceTakeSource, writeOccurrenceTake } from '../../domain/services/EditorialOccurrenceTake';
import { serializeRehearsalRecord } from '../../shared/rehearsal-record';
import { artworkReturnShotBlock } from '../../domain/services/ShotArtworkReturnService';
import type { Project } from '../../domain/models/project';
import { dialogueAnchorTargetTimes } from '../../domain/models/dialogueAnchor';
import { effectDriverTime } from '../../domain/models/effectCue';
import { effectCueFollowingAudioIds } from '../../domain/services/EffectCueService';
import { ShotService } from '../../domain/services/ShotService';
import {
  analyzeRehearsalSharedImpact, applyRehearsalChanges, invertRehearsalChanges, readRehearsalValue, rehearsalChanges, rehearsalTrackIdentity,
  rebaseRecordedArtworkInverse, rehearsalSharedSceneDependencyConflicts, type RehearsalChange, type RehearsalScopeOptions,
} from '../../domain/services/RehearsalChanges';
import { captureStyleOccurrence, directorStyleOccurrenceScope, directorMotionKeyLocator, directorRootKeyLocator, DirectorReceiptSchema, directorSelectionKey, MAX_DIRECTOR_RECEIPT_BYTES, type DirectorReceipt, type DirectorReviewLocation, type DirectorReverseGroup, type DirectorSelection } from '../../shared/desktop-automation-director-api';

/** Durable JSON omits optional native object fields whose values are undefined.
 * Keep live Project objects untouched and validate the exact stored delta. */
export function nativeReceiptChanges(changes: readonly unknown[]): unknown {
  return JSON.parse(JSON.stringify(changes));
}

export function prepareDirectorReview(
  before: Project,
  after: Project,
  shotIds: string[],
  title: string,
  scopeOptions: RehearsalScopeOptions = {},
  revision?: { id: string; revisionOf: NonNullable<DirectorReceipt['revisionOf']> },
): DirectorReceipt {
  const changes = rehearsalChanges(before, after, shotIds, scopeOptions);
  const sharedScope = changes.some(({ path }) => {
    const [root, shot] = path;
    return root && 'field' in root && (root.field !== 'shots' || (shot && 'id' in shot &&
      [before, after].some(project => project.shots.some(s => s.id === shot.id && s.sharedSceneLink))));
  });
  const impact = sharedScope && analyzeRehearsalSharedImpact(before, after);
  const coupledSceneShotIds = impact && impact.affectedShotIds.filter(id =>
    impact.sharedSceneShotIds.includes(id) || [before, after].some(project => {
      const link = project.shots.find(shot => shot.id === id)?.sharedSceneLink;
      return link && impact.sharedSceneIds.includes(link.sharedSceneId);
    }));
  const receipt = DirectorReceiptSchema.parse({
    id: revision?.id ?? crypto.randomUUID(), title, shotIds, changes: nativeReceiptChanges(changes),
    ...(revision && { revisionOf: revision.revisionOf }),
    ...(impact && { sharedScope, sharedShotIds: impact.affectedShotIds, coupledSceneShotIds }),
  });
  if (new TextEncoder().encode(serializeRehearsalRecord(receipt, MAX_DIRECTOR_RECEIPT_BYTES)).byteLength > MAX_DIRECTOR_RECEIPT_BYTES) {
    throw new Error('The review unit is too large. Split the work into smaller meaningful units before committing.');
  }
  return receipt;
}

const shots = new ShotService();
type Change = DirectorReceipt['changes'][number];

// A shared definition and its materialized Shots must reverse together.
function groupFor(change: Change, receipt: DirectorReceipt): DirectorReverseGroup {
  const root = change.path[0];
  const shared = { shotId: receipt.sharedShotIds?.[0] ?? receipt.shotIds[0]!, kind: 'shared' as const };
  if (root && 'field' in root && root.field !== 'shots') return shared;
  const shot = change.path[1];
  if (!shot || !('id' in shot)) throw new Error('A Director review change has no stable Shot owner.');
  const field = change.path[2];
  const title = change.path.length === 3 && field && 'field' in field && field.field === 'name';
  if (!title && receipt.coupledSceneShotIds?.includes(shot.id)) return shared;
  return { shotId: shot.id, kind: title ? 'title' : 'content' };
}

const groupKey = (group: DirectorReverseGroup) => `${group.shotId}:${group.kind}`;

type Selector = Change['path'][number];
const fieldOf = (part?: Selector) => part && 'field' in part ? part.field : undefined;
const idOf = (part?: Selector) => part && 'id' in part ? part.id : undefined;
const ownerKey = (shotId: string, field: string, id?: string) => JSON.stringify([shotId, field, id]);
type ChangePath = Change['path'];
const shotPath = (shotId: string, ...path: Selector[]): ChangePath => [{ field: 'shots' }, { id: shotId }, ...path];
const cameraKeyPath = (shotId: string, timeMs: number) => shotPath(shotId, { field: 'camera' }, { field: 'keys' }, { timeMs });
function isPrefix(path: readonly Selector[], target: readonly Selector[]) {
  return path.length <= target.length && path.every((part, index) => JSON.stringify(part) === JSON.stringify(target[index]));
}
const changeOwner = ({ path }: Change) => {
  const shot = idOf(path[1]), field = fieldOf(path[2]);
  const layerField = fieldOf(path[4]);
  if ((field === 'camera' && fieldOf(path[3]) === 'keys') ||
      (field === 'layers' && (layerField === 'shotMotion' || layerField === 'parentKeys')) ||
      field === 'retainedBeyondDuration' && fieldOf(path[3]) === 'cameraKeys') {
    const key = path.findIndex(part => 'timeMs' in part);
    if (key >= 0) return JSON.stringify(path.slice(0, key + 1));
  }
  return shot && field ? ownerKey(shot, field, idOf(path[3])) : JSON.stringify(path.slice(0, 2));
};

/** Assign IDs to actual edits, not to all paths that happened to exist in
 * the source candidate. Connected owners share an ID, so their dependent
 * keys and linked audio cannot be partly reversed. Existing receipts without
 * these IDs keep their historical candidate/version selection. */
export function recordDirectorSourceSelections(receipt: DirectorReceipt, before: Project, after: Project, followingPaths: readonly Change['path'][] = []): DirectorReceipt {
  if (!receipt.changes.some(change => change.sources?.length)) return receipt;
  const parents = new Map<string, string>();
  const find = (key: string): string => {
    const parent = parents.get(key);
    if (!parent) return key;
    const root = find(parent);
    parents.set(key, root);
    return root;
  };
  const connect = (keys: string[]) => {
    const [first, ...rest] = keys;
    if (!first) return;
    for (const key of rest) {
      const root = find(first), other = find(key);
      if (root !== other) parents.set(other, root);
    }
  };
  for (const change of receipt.changes) {
    const key = changeOwner(change);
    if (change.retimeBundle) connect([key, `retime:${change.retimeBundle}`]);
    if (groupFor(change, receipt).kind === 'shared') connect([key, 'shared']);
    const shot = idOf(change.path[1]), field = fieldOf(change.path[2]);
    if (!shot || !field || idOf(change.path[3])) continue;
    // Optional collections can appear/disappear as one diff. Connect their
    // members even when there are no finer-grained changes in the receipt.
    for (const value of [change.before, change.after]) {
      if (!Array.isArray(value)) continue;
      for (const member of value) {
        if (member && typeof member === 'object' && 'id' in member && typeof member.id === 'string') {
          connect([key, ownerKey(shot, field, member.id)]);
        }
      }
    }
  }
  // Bind only actual receipt edits, never all keys under a camera or layer.
  // A whole-object diff may cover an unchanged sibling (for example an
  // optional key collection). Check its concrete value on both sides first.
  const changedOwners = (target: ChangePath) => receipt.changes.flatMap(change => {
    if (isPrefix(target, change.path)) return [changeOwner(change)];
    if (!isPrefix(change.path, target)) return [];
    const tail = target.slice(change.path.length);
    return JSON.stringify(readRehearsalValue(change.before, tail).value) ===
      JSON.stringify(readRehearsalValue(change.after, tail).value) ? [] : [changeOwner(change)];
  });
  const drivers = { event: 'timelineEvents', marker: 'timelineMarkers', dialogue: 'dialogues',
    'dialogue-anchor': 'dialogueAnchors', audio: 'audioClips' } as const;
  for (const shotId of receipt.shotIds) {
    const prior = before.shots.find(item => item.id === shotId), next = after.shots.find(item => item.id === shotId);
    const oldClips = new Map(prior?.audioClips.map(clip => [clip.id, clip]));
    const newClips = new Map(next?.audioClips.map(clip => [clip.id, clip]));
    const audioClockChanged = (id: string) => oldClips.get(id)?.startMs !== newClips.get(id)?.startMs ||
      oldClips.get(id)?.endMs !== newClips.get(id)?.endMs;
    for (const shot of [prior, next]) {
      if (!shot) continue;
      const owner = (field: string, id?: string) => ownerKey(shot.id, field, id);
      const memberPath = (field: string, id: string) => shotPath(shot.id, { field }, { id });
      const member = (field: string, id: string) => changedOwners(memberPath(field, id));
      for (const line of shot.dialogues) {
        if (!line.audioClipId) continue;
        // An edited voice and its authored words/recording stay together. A
        // cue can move this line while its recording is deliberately locked.
        const linePath = memberPath('dialogues', line.id);
        if (audioClockChanged(line.audioClipId) ||
          ['text', 'audioClipId'].some(field => changedOwners([...linePath, { field }]).length)) {
          connect([owner('dialogues', line.id), ...member('audioClips', line.audioClipId)]);
        }
      }
      for (const event of shot.timelineEvents) {
        if (event.type === 'mouth-pose' && event.dialogueId) {
          connect([owner('dialogues', event.dialogueId), ...member('timelineEvents', event.id)]);
        }
      }
      for (const anchor of shot.dialogueAnchors ?? []) {
        const linked = [owner('dialogueAnchors', anchor.id), owner('dialogues', anchor.dialogueId)];
        const target = anchor.target;
        const times = dialogueAnchorTargetTimes(shot, anchor, true);
        if (target.kind === 'event') linked.push(...member('timelineEvents', target.eventId));
        if (target.kind === 'camera') {
          for (const time of times) {
            linked.push(...changedOwners(cameraKeyPath(shot.id, time)));
            if (shot.retainedBeyondDuration?.cameraKeys.some(key => key.timeMs === time && key.dialogueAnchorId === anchor.id)) {
              linked.push(...changedOwners(shotPath(shot.id, { field: 'retainedBeyondDuration' }, { field: 'cameraKeys' }, { timeMs: time })));
            }
          }
        }
        if (target.kind === 'motion' && times.length) {
          const layer = shot.layers.find(item => item.id === target.layerId);
          const path = memberPath('layers', target.layerId);
          for (const track of layer?.shotMotion?.tracks ?? []) {
            const identity = rehearsalTrackIdentity(track);
            if (track.target.kind !== 'layer' || !identity) continue;
            for (const key of track.keys) if (key.dialogueAnchorId === anchor.id) {
              linked.push(...changedOwners([...path, { field: 'shotMotion' }, { field: 'tracks' }, { track: identity },
                { field: 'keys' }, { timeMs: key.timeMs }]));
            }
          }
          // Native retained motion is written as an atomic array. Only couple
          // these anchors when their actual retained keys changed.
          const hiddenKeys = (candidate: typeof prior) => candidate?.retainedBeyondDuration?.motionKeys
            .filter(entry => entry.layerId === target.layerId && entry.key.dialogueAnchorId === anchor.id) ?? [];
          if (JSON.stringify(hiddenKeys(prior)) !== JSON.stringify(hiddenKeys(next))) {
            linked.push(...changedOwners(shotPath(shot.id, { field: 'retainedBeyondDuration' }, { field: 'motionKeys' })));
          }
        }
        connect(linked);
      }
      for (const cue of shot.effectCues ?? []) {
        const changedCue = member('effectCues', cue.id);
        const shifted = prior && next && effectDriverTime(prior, cue.driver) !== effectDriverTime(next, cue.driver);
        if (!shifted && !changedCue.length) continue;
        connect([owner('effectCues', cue.id), ...changedCue, ...member(drivers[cue.driver.kind], cue.driver.id),
          // Match formal follow (including dialogue-owned and locked clips).
          // A cue does not own independent mixing edits merely because a clip
          // is listed in the relationship.
          ...[...effectCueFollowingAudioIds(shot, cue)].filter(audioClockChanged).flatMap(id => member('audioClips', id)),
          ...(cue.dialogueIds?.flatMap(id => member('dialogues', id)) ?? []),
          ...cue.eventIds.flatMap(id => member('timelineEvents', id)),
          ...cue.layerIds.flatMap(id => shifted ? member('layers', id) : [owner('layers', id)]),
          ...[cue.sourceLayerId, cue.anchorLayerId].flatMap(id => id ? [owner('layers', id)] : []),
          ...(cue.parentKeys?.flatMap(key => changedOwners([...memberPath('layers', key.layerId),
            { field: 'parentKeys' }, { timeMs: key.timeMs }])) ?? []),
          ...(cue.cameraKeyTimes?.flatMap(time => changedOwners(cameraKeyPath(shot.id, time))) ?? [])]);
      }
    }
  }
  const ids = new Map<string, string>();
  const sourceSelectionIds = receipt.changes.map(change => {
    const owner = find(changeOwner(change));
    const id = ids.get(owner) ?? crypto.randomUUID();
    ids.set(owner, id);
    return id;
  });
  const groupSources = new Map<string, Map<string, NonNullable<Change['sources']>[number]>>();
  for (const [index, change] of receipt.changes.entries()) {
    if (!change.sources?.length) continue;
    const id = sourceSelectionIds[index]!;
    const sources = groupSources.get(id) ?? new Map();
    for (const source of change.sources) sources.set(directorSelectionKey(source), source);
    groupSources.set(id, sources);
  }
  const followers = new Set(followingPaths.map(path => JSON.stringify(path)));
  const changes = receipt.changes.map((change, index) => {
    if (change.sources?.length || !followers.has(JSON.stringify(change.path))) return change;
    const sources = groupSources.get(sourceSelectionIds[index]!);
    // An actual generated follower of one unambiguous candidate is part of
    // the same selection. Never infer attribution for other unpicked paths.
    if (sources?.size !== 1) return change;
    return { ...change, sources: [...sources.values()] };
  });
  return DirectorReceiptSchema.parse({ ...receipt, changes, sourceSelectionIds });
}

type RootKeyLocation = NonNullable<ReturnType<typeof directorRootKeyLocator>>;
export type DirectorSelectionOption = DirectorSelection & { label?: string; rootKeys?: RootKeyLocation[]; motionKeys?: RootKeyLocation[]; reviewLocations?: DirectorReviewLocation[] };
export function directorSelections(receipt: DirectorReceipt, project?: Project): DirectorSelectionOption[] {
  const options = new Map<string, {
    selection: DirectorSelection; label?: string;
    voices: Map<string, string | undefined>; dialogues: Set<string>; rootKeys: Map<string, RootKeyLocation>; motionKeys: Map<string, RootKeyLocation>;
  }>();
  for (const [index, change] of receipt.changes.entries()) for (const source of change.sources ?? []) {
    const selectionId = receipt.sourceSelectionIds?.[index];
    const selection = { candidateId: source.candidateId, candidateVersion: source.candidateVersion,
      ...(selectionId && { selectionId }) };
    const key = directorSelectionKey(selection);
    const option = options.get(key) ?? { selection, label: source.label,
      voices: new Map<string, string | undefined>(), dialogues: new Set<string>(), rootKeys: new Map<string, RootKeyLocation>(), motionKeys: new Map<string, RootKeyLocation>() };
    const locator = directorRootKeyLocator(change.path);
    if (selectionId && locator) option.rootKeys.set(JSON.stringify(locator), locator);
    const motion = directorMotionKeyLocator(change.path);
    if (selectionId && motion) option.motionKeys.set(JSON.stringify(motion), motion);
    options.set(key, option);

    const [, shotPart, collection, member] = change.path;
    const shotId = idOf(shotPart), id = idOf(member);
    const field = fieldOf(collection);
    if (!selectionId || !id || !shotId || (field !== 'audioClips' && field !== 'dialogues')) continue;
    const shot = project?.shots.find(item => item.id === shotId);
    const isClip = field === 'audioClips';
    if (!isClip) option.dialogues.add(ownerKey(shotId, 'dialogues', id));
    const line = isClip ? undefined : shot?.dialogues.find(item => item.id === id);
    const voiceId = ownerKey(shotId, (line?.audioClipId || isClip) ? 'audioClips' : 'dialogues', line?.audioClipId ?? id);
    const name = isClip ? shot?.audioClips.find(item => item.id === id)?.name : line?.text;
    if (!option.voices.has(voiceId) || isClip && name) option.voices.set(voiceId, name);
  }
  return [...options.values()].map(({ selection, label, voices, dialogues, rootKeys, motionKeys }) => {
    const count = Math.max(voices.size, dialogues.size);
    const display = count > 1 ? `合并范围（${count} 项声音/对白）` : voices.values().next().value?.slice(0, 36);
    // Preserve archived IDs and their exact undo scope. Older receipts can
    // contain multiple picks under one ID; never advertise the last as solo.
    const rootLocations = [...rootKeys.values()];
    const motionLocations = [...motionKeys.values()];
    const first = motionLocations[0];
    const shot = first && project?.shots.find(row => row.id === first.shotId);
    const ownLayer = shot?.layers.find(row => row.id === first?.layerId);
    const location = first && motionLocations.every(row => row.shotId === first.shotId && row.layerId === first.layerId && row.timeMs === first.timeMs)
      ? [shot?.name, ownLayer?.name, first.timeMs + ' ms'].filter(Boolean).join(' / ') : undefined;
    const target = first && ownLayer?.shotMotion?.tracks.find(track => rehearsalTrackIdentity(track) === first.track)?.target;
    const articulation = motionLocations.length === 1 && target?.kind === 'character-bone' ? '骨骼 ' + target.boneId :
      motionLocations.length === 1 && target?.kind === 'character-part' ? '分件 ' + target.partId :
        motionLocations.length > 1 ? `${motionLocations.length} 个原生键` : undefined;
    const name = [label, display, location, articulation].filter(Boolean).join(' · ');
    const reviewLocations = receipt.reviewLocations?.filter(location => motionLocations.some(key =>
      key.shotId === location.shotId && key.layerId === location.layerId && key.timeMs === location.timeMs && key.track === location.track));
    return { ...selection, ...(name && { label: name }), ...(rootLocations.length && { rootKeys: rootLocations }),
      ...(motionLocations.length > rootLocations.length && { motionKeys: motionLocations }), ...(reviewLocations?.length && { reviewLocations }) };
  });
}

export function directorKeyConflictValues(project: Project, receipt: DirectorReceipt, conflicts: readonly ChangePath[]) {
  const blocked = new Set(conflicts.map(conflict => JSON.stringify(conflict)));
  return receipt.changes.flatMap(change => {
    if (!blocked.has(JSON.stringify(change.path))) return [];
    const location = directorMotionKeyLocator(change.path);
    if (!location) return [];
    const live = readRehearsalValue(project, change.path);
    return [{ path: change.path, location, current: live.value ?? null, previouslyAdopted: change.after ?? null,
      proposed: change.before ?? null }];
  });
}

// Keep legacy content scopes intact. Only expose a narrow sound scope when
// every recorded audio change is independently reversible (style sound bundle,
// or volume-only edits). Never split a shared or composite retime transaction.
function independentSoundChanges(receipt: DirectorReceipt, shotId: string): Change[] {
  if (receipt.sharedScope || receipt.artworkVersions?.length || receipt.coupledSceneShotIds?.includes(shotId)) return [];
  const sound = receipt.changes.filter(change => idOf(change.path[1]) === shotId && fieldOf(change.path[2]) === 'audioClips');
  if (!sound.length || sound.some(change => change.retimeBundle)) return [];
  if (!receipt.styleChoice || !['style-scene', 'style-sound'].includes(receipt.styleChoice.mode)) {
    if (sound.some(change => fieldOf(change.path.at(-1)) !== 'volume')) return [];
  }
  const selectionIds = new Set(sound.map(change => receipt.sourceSelectionIds?.[receipt.changes.indexOf(change)]).filter(Boolean));
  if (receipt.changes.some((change, index) => !sound.includes(change) &&
      (selectionIds.has(receipt.sourceSelectionIds?.[index]) || sound.some(row => row.sources?.some(source =>
        change.sources?.some(other => directorSelectionKey(source) === directorSelectionKey(other))))))) return [];
  return sound;
}

export function directorReverseGroups(receipt: DirectorReceipt): DirectorReverseGroup[] {
  const base = [...new Map(receipt.changes.map(change => {
    const group = groupFor(change, receipt);
    return [groupKey(group), group] as const;
  })).values()];
  return [...base, ...receipt.shotIds.filter(shotId => independentSoundChanges(receipt, shotId).length > 0)
    .map(shotId => ({ shotId, kind: 'sound' as const }))];
}

// The first gaze on a layer creates a whole motion or track. A later beat
// can add keys to it. Remove only the original keys and keep the shared seed.
function rebaseGazeInverse(current: Project, change: RehearsalChange, scope: NonNullable<DirectorReceipt['styleChoice']>) {
  const { path, before, after } = change;
  if (after !== undefined || fieldOf(path[4]) !== 'shotMotion' ||
    !(path.length === 5 || path.length === 7 && path[6] && 'track' in path[6])) return change;
  const live = readRehearsalValue(current, path);
  if (!live.found || !live.value || stableReceiptJson(live.value) === stableReceiptJson(before)) return change;
  const motion = (value: unknown) => path.length === 5 ? ShotMotionSchema.safeParse(value) :
    AnimationTrackSchema.transform(track => ({ tracks: [track] })).safeParse(value);
  const recorded = motion(before), existing = motion(live.value);
  if (!recorded.success || !existing.success) return change;
  const { tracks: generated, ...basis } = recorded.data, { tracks: tracksNow, ...liveBasis } = existing.data;
  if (stableReceiptJson(basis) !== stableReceiptJson(liveBasis)) return change;
  const tracks: AnimationTrack[] = [];
  const owned = new Map(generated.map(track => [rehearsalTrackIdentity(track), track]));
  for (const track of tracksNow) {
    const id = rehearsalTrackIdentity(track), old = owned.get(id);
    if (!old) { tracks.push(track); continue; }
    owned.delete(id);
    const keys = new Map(old.keys.map(key => [key.timeMs, key]));
    if (stableReceiptJson({ ...old, keys: [] }) !== stableReceiptJson({ ...track, keys: [] }) ||
      stableReceiptJson(track.keys.filter(key => keys.has(key.timeMs))) !== stableReceiptJson(old.keys)) return change;
    const extra = track.keys.filter(key => !keys.has(key.timeMs));
    if (extra.some(key => key.timeMs >= scope.startMs && key.timeMs < scope.endMs)) return change;
    if (extra.length) tracks.push({ ...track, keys: track.keys.filter(key => key.timeMs === 0 || !keys.has(key.timeMs)) });
  }
  if (owned.size || !tracks.length) return change;
  return { ...change, before: live.value, after: path.length === 5 ? { ...liveBasis, tracks } : tracks[0] };
}

function privateReviewView(project: Project, receipt: DirectorReceipt) {
  const scope = directorStyleOccurrenceScope(receipt);
  const at = scope?.occurrence;
  if (!scope || !at?.takeId || at.takeId === at.nativeTakeId) return;
  const view = occurrenceTakeSource(project, scope.shotId, at, scope);
  if (exclusiveOccurrenceTake(project, view) !== at.takeId || at.nativeTakeId !== view.existing?.activeId ||
      at.sourceInMs !== view.picked.sourceInMs || at.sourceOutMs !== view.picked.sourceOutMs)
    throw Error('本次演法已变动或被其他出场引用，保留原版。');
  return view;
}

export function directorReviewSource(project: Project, receipt: DirectorReceipt) {
  return privateReviewView(project, receipt)?.source ?? project;
}

export function reverseDirectorReview(current: Project, receipt: DirectorReceipt,
  groups?: readonly DirectorReverseGroup[], selection?: DirectorSelection, preserveConflicts?: true) {
  const styleScope = directorStyleOccurrenceScope(receipt);
  const conflict = () => ({ project: current, conflicts: receipt.changes.map(change => change.path), keptConflicts: [] });
  if (styleScope?.occurrence.takeId && styleScope.occurrence.takeId !== styleScope.occurrence.nativeTakeId) {
    let view;
    try { view = privateReviewView(current, receipt); } catch { return conflict(); }
    if (!view) return conflict();
    const result = reverseNativeReview(view.source, receipt, groups, selection, preserveConflicts);
    if (result.conflicts.length || result.project === view.source) return { ...result, project: current };
    const edited = result.project.shots.find(row => row.id === styleScope.shotId)!;
    return { ...result, project: writeOccurrenceTake(current, view, edited,
      { activeTakeId: view.existing!.activeId, takeId: styleScope.occurrence.takeId }) };
  }
  if (styleScope) {
    const actual = captureStyleOccurrence(current, styleScope, { shotId: styleScope.shotId,
      sequenceId: styleScope.occurrence.sequenceId, occurrenceId: styleScope.occurrence.occurrenceId });
    if (!actual || Object.entries(styleScope.occurrence).some(([key, value]) => actual[key as keyof typeof actual] !== value))
      return conflict();
  }
  return reverseNativeReview(current, receipt, groups, selection, preserveConflicts);
}

function reverseNativeReview(current: Project, receipt: DirectorReceipt,
  groups?: readonly DirectorReverseGroup[], selection?: DirectorSelection, preserveConflicts?: true) {
  // Callers choose a recorded scope, never arbitrary inverse paths. The
  // legacy Shot-level content group stays whole; newer source selections use
  // the stored dependency groups (including linked clips and retimed keys).
  // The native Shot/Take is a shared source. A generic receipt does not
  // authorize duplicating or rewriting other appearances of that source.
  for (const group of groups ?? receipt.revisionOf?.groups ?? []) {
    if (group.kind !== 'sound') continue;
    const activeTake = current.shotTakes?.find(set => set.shotId === group.shotId)?.activeId;
    const appearances = (current.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(occurrence =>
      occurrence.shotId === group.shotId && !occurrence.exchange?.gap &&
      (occurrence.takeId === undefined || occurrence.takeId === activeTake)));
    if (appearances.length > 1) return { project: current, conflicts: independentSoundChanges(receipt, group.shotId).map(change => change.path), keptConflicts: [] };
  }
  const selected = groups && new Set(groups.map(groupKey));
  const sound = groups?.filter(group => group.kind === 'sound').flatMap(group => independentSoundChanges(receipt, group.shotId)) ?? [];
  const target = selection && directorSelectionKey(selection);
  const scopedIds = new Map(receipt.changes.map((change, index) => [change, receipt.sourceSelectionIds?.[index] ?? undefined]));
  const keyFor = (source: DirectorSelection, change: Change) =>
    directorSelectionKey({ ...source, selectionId: scopedIds.get(change) });
  const changeFrom = (change: Change) => Boolean(target && change.sources?.some(source => keyFor(source, change) === target));
  const requested = selection ? receipt.changes.filter(changeFrom) : [];
  const isExclusive = (change: Change) => Boolean(change.sources?.length && change.sources.every(source => keyFor(source, change) === target));
  const basisAdditions = new Set(receipt.artworkVersions?.length ? receipt.changes.flatMap(({ path, before, after }) => {
    const shotId = idOf(path[1]), layerId = idOf(path[3]);
    return shotId && layerId && fieldOf(path[2]) === 'layers' && path.length === 6 &&
      fieldOf(path[4]) === 'shotMotion' && fieldOf(path[5]) === 'adaptiveBasis' && before === undefined && after !== undefined
      ? [ownerKey(shotId, 'artwork', layerId)] : [];
  }) : []);
  const artworkCoupling = ({ path, before, after }: Change) => {
    const shotId = idOf(path[1]), layerId = idOf(path[3]);
    if (!shotId || !layerId || fieldOf(path[2]) !== 'layers' || !receipt.artworkVersions?.some(row => row.shotId === shotId)) return undefined;
    const owner = ownerKey(shotId, 'artwork', layerId);
    if (fieldOf(path[4]) === 'characterAppearance') return owner;
    if (fieldOf(path[4]) !== 'shotMotion') return undefined;
    if (path.length === 5 || fieldOf(path[5]) === 'adaptiveBasis' &&
      (fieldOf(path[6]) === 'parts' || path.length === 6 && basisAdditions.has(owner))) return owner;
    if (basisAdditions.has(owner) && path.length === 7 && fieldOf(path[5]) === 'tracks' && before === undefined) {
      const track = AnimationTrackSchema.safeParse(after);
      if (track.success && ['character-part', 'character-bone'].includes(track.data.target.kind)) return owner;
    }
    return undefined;
  };
  const coupling = (change: Change) => scopedIds.get(change) ?? (groupFor(change, receipt).kind === 'shared'
    ? 'shared' : change.retimeBundle);
  // Style sound endpoints and gaze keys form independent channel bundles.
  // Never partially reverse a channel whose baseline no longer matches.
  const styleChannel = (change: Change) => receipt.styleChoice && fieldOf(change.path[2]);
  const linked = (left: Change, right: Change) =>
    (styleChannel(left) !== undefined && styleChannel(left) === styleChannel(right)) ||
    (coupling(left) !== undefined && coupling(left) === coupling(right)) ||
    (artworkCoupling(left) !== undefined && artworkCoupling(left) === artworkCoupling(right));
  const blocked = requested.filter(change => !isExclusive(change) ||
    receipt.changes.some(other => linked(change, other) && (!changeFrom(other) || !isExclusive(other))));
  if (blocked.length && !preserveConflicts) return { project: current, conflicts: blocked.map(change => change.path), keptConflicts: [] };
  let changes = selection ? requested.filter(change => !blocked.includes(change)) : selected
    ? receipt.changes.filter(change => selected.has(groupKey(groupFor(change, receipt))) || sound.includes(change)) : receipt.changes;
  const apply = (items: readonly Change[]) => {
    const protectedPaths = receipt.artworkVersions?.length ? items.flatMap(change => {
      const owner = current.shots.find(shot => shot.id === idOf(change.path[1]));
      return owner && artworkReturnShotBlock(current, owner) ? [change.path] : [];
    }) : [];
    if (protectedPaths.length) return { project: current, conflicts: protectedPaths, applied: [] };
    const style = receipt.styleChoice;
    const inverse = invertRehearsalChanges(items).map(change => style && (style.mode === 'style-gaze' || style.mode === 'style-scene')
      ? rebaseGazeInverse(current, change, style) : change);
    return applyRehearsalChanges(current, receipt.artworkVersions?.length
      ? inverse.map(change => rebaseRecordedArtworkInverse(current, change, receipt.artworkVersions!, inverse)) : inverse, {
      requireSemanticBaseline: true, allowSharedDefinitions: receipt.sharedScope, allowSharedScenes: receipt.sharedScope,
    });
  };
  let result = apply(changes);
  const keptConflicts = blocked.map(change => change.path);
  if (preserveConflicts && result.conflicts.length) {
    keptConflicts.push(...result.conflicts);
    const paths = new Set(result.conflicts.map(path => JSON.stringify(path)));
    const excluded = new Set(changes.filter(change => paths.has(JSON.stringify(change.path))));
    for (;;) {
      const more = changes.filter(change => !excluded.has(change) && [...excluded].some(other => linked(change, other)));
      if (!more.length) break;
      more.forEach(change => excluded.add(change));
    }
    changes = changes.filter(change => !excluded.has(change));
    result = apply(changes);
  }
  if (result.conflicts.length || result.project === current) return { ...result, keptConflicts };
  if (receipt.sharedShotIds && changes.some(change => groupFor(change, receipt).kind === 'shared')) {
    const expanded = analyzeRehearsalSharedImpact(current, result.project).affectedShotIds.filter(id => !receipt.sharedShotIds!.includes(id));
    const dependencies = rehearsalSharedSceneDependencyConflicts(current, current, result.project);
    if (expanded.length || dependencies.length) return { project: current, keptConflicts,
      conflicts: [...dependencies, ...expanded.map(id => [{ field: 'shots' }, { id }])] };
  }
  // The old name may have been legally reused since the receipt was made.
  // Check native naming rules against the complete planned inverse, not by
  // renaming one Shot at a time (which would reject legal simultaneous swaps).
  const conflicts = changes.flatMap(change => {
    const group = groupFor(change, receipt);
    if (group.kind !== 'title') return [];
    const restored = result.project.shots.find(shot => shot.id === group.shotId);
    if (!restored) return [change.path];
    try { shots.rename(result.project, restored.id, restored.name); return []; }
    catch { return [change.path]; }
  });
  return conflicts.length ? { project: current, conflicts, keptConflicts } : { ...result, keptConflicts };
}
