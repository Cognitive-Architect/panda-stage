import type { Project } from '../../domain/models/project';
import { ShotService } from '../../domain/services/ShotService';
import {
  analyzeRehearsalSharedImpact, applyRehearsalChanges, invertRehearsalChanges, rehearsalChanges,
  rehearsalSharedSceneDependencyConflicts, type RehearsalScopeOptions,
} from '../../domain/services/RehearsalChanges';
import { DirectorReceiptSchema, MAX_DIRECTOR_RECEIPT_BYTES, type DirectorReceipt, type DirectorReverseGroup, type DirectorSelection } from '../../shared/desktop-automation-director-api';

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

type AttributedChange = Change & { sources?: (DirectorSelection & { path: Change['path']; label?: string })[]; retimeBundle?: string };
const selectionKey = (source: DirectorSelection) => `${source.candidateId}:${source.candidateVersion}`;

export function directorSelections(receipt: DirectorReceipt): (DirectorSelection & { label?: string })[] {
  return [...new Map((receipt.changes as AttributedChange[]).flatMap(change => (change.sources ?? []).map(source =>
    [selectionKey(source), { candidateId: source.candidateId, candidateVersion: source.candidateVersion,
      ...(source.label && { label: source.label }) }] as const))).values()];
}

export function directorReverseGroups(receipt: DirectorReceipt): DirectorReverseGroup[] {
  return [...new Map(receipt.changes.map(change => {
    const group = groupFor(change, receipt);
    return [groupKey(group), group] as const;
  })).values()];
}

export function reverseDirectorReview(current: Project, receipt: DirectorReceipt,
  groups?: readonly DirectorReverseGroup[], selection?: DirectorSelection, preserveConflicts?: true) {
  // Do not let a caller construct arbitrary inverse paths. Every non-title edit
  // in one Shot stays together, including anchors, linked clips, and transforms.
  const selected = groups && new Set(groups.map(groupKey));
  const target = selection && selectionKey(selection);
  const changeFrom = (change: AttributedChange) => Boolean(target && change.sources?.some(source => selectionKey(source) === target));
  const requested = selection ? (receipt.changes as AttributedChange[]).filter(changeFrom) : [];
  const isExclusive = (change: AttributedChange) => change.sources?.every(source => selectionKey(source) === target);
  const coupling = (change: AttributedChange) => groupFor(change, receipt).kind === 'shared'
    ? 'shared' : change.retimeBundle;
  const blocked = requested.filter(change => !isExclusive(change) || (coupling(change) !== undefined &&
    (receipt.changes as AttributedChange[]).some(other => coupling(other) === coupling(change) && (!changeFrom(other) || !isExclusive(other)))));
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
