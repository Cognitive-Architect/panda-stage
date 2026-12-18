import type { Project } from '../../domain/models/project';
import { ShotService } from '../../domain/services/ShotService';
import {
  analyzeRehearsalSharedImpact, applyRehearsalChanges, invertRehearsalChanges, rehearsalChanges,
  rehearsalSharedSceneDependencyConflicts, type RehearsalScopeOptions,
} from '../../domain/services/RehearsalChanges';
import { DirectorReceiptSchema, directorSelectionKey, MAX_DIRECTOR_RECEIPT_BYTES, type DirectorReceipt, type DirectorReverseGroup, type DirectorSelection } from '../../shared/desktop-automation-director-api';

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
    id: revision?.id ?? crypto.randomUUID(), title, shotIds, changes,
    ...(revision && { revisionOf: revision.revisionOf }),
    ...(impact && { sharedScope, sharedShotIds: impact.affectedShotIds, coupledSceneShotIds }),
  });
  if (new TextEncoder().encode(JSON.stringify(receipt)).byteLength > MAX_DIRECTOR_RECEIPT_BYTES) {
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
const changeOwner = ({ path }: Change) => {
  const shot = idOf(path[1]), field = fieldOf(path[2]);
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
  const drivers = { event: 'timelineEvents', marker: 'timelineMarkers', dialogue: 'dialogues',
    'dialogue-anchor': 'dialogueAnchors', audio: 'audioClips' } as const;
  for (const project of [before, after]) for (const shot of project.shots) {
    if (!receipt.shotIds.includes(shot.id)) continue;
    const owner = (field: string, id?: string) => ownerKey(shot.id, field, id);
    for (const line of shot.dialogues) {
      if (line.audioClipId) connect([owner('dialogues', line.id), owner('audioClips', line.audioClipId)]);
    }
    for (const event of shot.timelineEvents) {
      if (event.type === 'mouth-pose' && event.dialogueId) {
        connect([owner('dialogues', event.dialogueId), owner('timelineEvents', event.id)]);
      }
    }
    for (const anchor of shot.dialogueAnchors ?? []) {
      const linked = [owner('dialogueAnchors', anchor.id), owner('dialogues', anchor.dialogueId)];
      // Anchor targets may be changed along with the binding. Keep all owner
      // identities (both before and after) in the same component.
      const target = anchor.target;
      linked.push(target.kind === 'event' ? owner('timelineEvents', target.eventId)
        : target.kind === 'motion' ? owner('layers', target.layerId) : owner('camera'));
      connect(linked);
    }
    for (const cue of shot.effectCues ?? []) {
      connect([owner('effectCues', cue.id), owner(drivers[cue.driver.kind], cue.driver.id),
        ...cue.audioClipIds.map(id => owner('audioClips', id)),
        ...(cue.dialogueIds?.map(id => owner('dialogues', id)) ?? []),
        ...cue.eventIds.map(id => owner('timelineEvents', id)),
        ...cue.layerIds.map(id => owner('layers', id)),
        ...[cue.sourceLayerId, cue.anchorLayerId].flatMap(id => id ? [owner('layers', id)] : []),
        ...(cue.parentKeys?.map(key => owner('layers', key.layerId)) ?? []),
        ...(cue.cameraKeyTimes?.length ? [owner('camera')] : [])]);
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

export type DirectorSelectionOption = DirectorSelection & { label?: string };
export function directorSelections(receipt: DirectorReceipt, project?: Project): DirectorSelectionOption[] {
  const options = receipt.changes.flatMap((change, index) => (change.sources ?? []).map(source => {
    const selectionId = receipt.sourceSelectionIds?.[index];
    const selection = { candidateId: source.candidateId, candidateVersion: source.candidateVersion,
      ...(selectionId && { selectionId }) };
    const [,, collection, member] = change.path;
    const shot = project?.shots.find(item => item.id === idOf(change.path[1]));
    const id = idOf(member);
    const name = id && (fieldOf(collection) === 'audioClips' ? shot?.audioClips.find(item => item.id === id)?.name
      : fieldOf(collection) === 'dialogues' ? shot?.dialogues.find(item => item.id === id)?.text : undefined);
    const label = selectionId && name ? [source.label, name.slice(0, 36)].filter(Boolean).join(' · ') : source.label;
    return [directorSelectionKey(selection), { ...selection, ...(label && { label }) }] as const;
  }));
  return [...new Map(options).values()];
}

export function directorReverseGroups(receipt: DirectorReceipt): DirectorReverseGroup[] {
  return [...new Map(receipt.changes.map(change => {
    const group = groupFor(change, receipt);
    return [groupKey(group), group] as const;
  })).values()];
}

export function reverseDirectorReview(current: Project, receipt: DirectorReceipt,
  groups?: readonly DirectorReverseGroup[], selection?: DirectorSelection, preserveConflicts?: true) {
  // Callers choose a recorded scope, never arbitrary inverse paths. The
  // legacy Shot-level content group stays whole; newer source selections use
  // the stored dependency groups (including linked clips and retimed keys).
  const selected = groups && new Set(groups.map(groupKey));
  const target = selection && directorSelectionKey(selection);
  const scopedIds = new Map(receipt.changes.map((change, index) => [change, receipt.sourceSelectionIds?.[index] ?? undefined]));
  const keyFor = (source: DirectorSelection, change: Change) =>
    directorSelectionKey({ ...source, selectionId: scopedIds.get(change) });
  const changeFrom = (change: Change) => Boolean(target && change.sources?.some(source => keyFor(source, change) === target));
  const requested = selection ? receipt.changes.filter(changeFrom) : [];
  const isExclusive = (change: Change) => Boolean(change.sources?.length && change.sources.every(source => keyFor(source, change) === target));
  const coupling = (change: Change) => scopedIds.get(change) ?? (groupFor(change, receipt).kind === 'shared'
    ? 'shared' : change.retimeBundle);
  const blocked = requested.filter(change => !isExclusive(change) || (coupling(change) !== undefined &&
    receipt.changes.some(other => coupling(other) === coupling(change) && (!changeFrom(other) || !isExclusive(other)))));
  if (blocked.length && !preserveConflicts) return { project: current, conflicts: blocked.map(change => change.path), keptConflicts: [] };
  let changes = selection ? requested.filter(change => !blocked.includes(change)) : selected
    ? receipt.changes.filter(change => selected.has(groupKey(groupFor(change, receipt)))) : receipt.changes;
  const apply = (items: readonly Change[]) => applyRehearsalChanges(current, invertRehearsalChanges(items), {
    requireSemanticBaseline: true, allowSharedDefinitions: receipt.sharedScope, allowSharedScenes: receipt.sharedScope,
  });
  let result = apply(changes);
  const keptConflicts = blocked.map(change => change.path);
  if (preserveConflicts && result.conflicts.length) {
    keptConflicts.push(...result.conflicts);
    const paths = new Set(result.conflicts.map(path => JSON.stringify(path)));
    const bundles = new Set(changes.filter(change => paths.has(JSON.stringify(change.path))).map(coupling).filter(Boolean));
    changes = changes.filter(change => !paths.has(JSON.stringify(change.path)) && !bundles.has(coupling(change)));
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
