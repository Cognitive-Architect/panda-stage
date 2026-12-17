import type { Project } from '../../domain/models/project';
import { ShotService } from '../../domain/services/ShotService';
import { analyzeRehearsalSharedImpact, rehearsalSharedSceneDependencyConflicts, applyRehearsalChanges, rehearsalChanges, type RehearsalScopeOptions } from '../../domain/services/RehearsalChanges';
import { DirectorReceiptSchema, MAX_DIRECTOR_RECEIPT_BYTES, type DirectorReceipt, type DirectorReverseGroup } from '../../shared/desktop-automation-director-api';

export function prepareDirectorReview(
  before: Project,
  after: Project,
  shotIds: string[],
  title: string,
  scopeOptions: RehearsalScopeOptions = {},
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
    id: crypto.randomUUID(), title, shotIds, changes, ...(impact && { sharedScope, sharedShotIds: impact.affectedShotIds, coupledSceneShotIds }),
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

export function directorReverseGroups(receipt: DirectorReceipt): DirectorReverseGroup[] {
  return [...new Map(receipt.changes.map(change => {
    const group = groupFor(change, receipt);
    return [groupKey(group), group] as const;
  })).values()];
}

export function reverseDirectorReview(current: Project, receipt: DirectorReceipt,
  groups?: readonly DirectorReverseGroup[]) {
  // Do not let a caller construct arbitrary inverse paths. Every non-title edit
  // in one Shot stays together, including anchors, linked clips, and transforms.
  const selected = groups && new Set(groups.map(groupKey));
  const changes = selected ? receipt.changes.filter(change => selected.has(groupKey(groupFor(change, receipt)))) : receipt.changes;
  const result = applyRehearsalChanges(current, [...changes].reverse().map(change => ({
    path: change.path, before: change.after, after: change.before,
    ...(change.semantics ? { semantics: { before: change.semantics.after, after: change.semantics.before } } : {}),
  })), { requireSemanticBaseline: true, allowSharedDefinitions: receipt.sharedScope, allowSharedScenes: receipt.sharedScope });
  if (result.conflicts.length || result.project === current) return result;
  if (receipt.sharedShotIds && changes.some(change => groupFor(change, receipt).kind === 'shared')) {
    const expanded = analyzeRehearsalSharedImpact(current, result.project).affectedShotIds.filter(id => !receipt.sharedShotIds!.includes(id));
    const dependencies = rehearsalSharedSceneDependencyConflicts(current, current, result.project);
    if (expanded.length || dependencies.length) return { project: current,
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
  return conflicts.length ? { project: current, conflicts } : result;
}
