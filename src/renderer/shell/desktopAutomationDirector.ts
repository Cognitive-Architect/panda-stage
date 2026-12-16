import type { Project } from '../../domain/models/project';
import { ShotService } from '../../domain/services/ShotService';
import { applyRehearsalChanges, rehearsalChanges } from '../../domain/services/RehearsalChanges';
import { DirectorReceiptSchema, MAX_DIRECTOR_RECEIPT_BYTES, type DirectorReceipt, type DirectorReverseGroup } from '../../shared/desktop-automation-director-api';

export function prepareDirectorReview(before: Project, after: Project, shotIds: string[], title: string): DirectorReceipt {
  const receipt = DirectorReceiptSchema.parse({
    id: crypto.randomUUID(), title, shotIds, changes: rehearsalChanges(before, after, shotIds),
  });
  if (new TextEncoder().encode(JSON.stringify(receipt)).byteLength > MAX_DIRECTOR_RECEIPT_BYTES) {
    throw new Error('The review unit is too large. Split the work into smaller meaningful units before committing.');
  }
  return receipt;
}

const shots = new ShotService();
type Change = DirectorReceipt['changes'][number];

function groupFor(change: Change): DirectorReverseGroup {
  const shot = change.path[1];
  if (!shot || !('id' in shot)) throw new Error('A Director review change has no stable Shot owner.');
  const field = change.path[2];
  const title = change.path.length === 3 && field && 'field' in field && field.field === 'name';
  return { shotId: shot.id, kind: title ? 'title' : 'content' };
}

const groupKey = (group: DirectorReverseGroup) => `${group.shotId}:${group.kind}`;

export function directorReverseGroups(receipt: DirectorReceipt): DirectorReverseGroup[] {
  return [...new Map(receipt.changes.map(change => {
    const group = groupFor(change);
    return [groupKey(group), group] as const;
  })).values()];
}

export function reverseDirectorReview(current: Project, receipt: DirectorReceipt,
  groups?: readonly DirectorReverseGroup[]) {
  // Do not let a caller construct arbitrary inverse paths. Every non-title edit
  // in one Shot stays together, including anchors, linked clips, and transforms.
  const selected = groups && new Set(groups.map(groupKey));
  const changes = selected ? receipt.changes.filter(change => selected.has(groupKey(groupFor(change)))) : receipt.changes;
  const result = applyRehearsalChanges(current, [...changes].reverse().map(change => ({
    path: change.path, before: change.after, after: change.before,
    ...(change.semantics ? { semantics: { before: change.semantics.after, after: change.semantics.before } } : {}),
  })), { requireSemanticBaseline: true });
  if (result.conflicts.length || result.project === current) return result;
  // The old name may have been legally reused since the receipt was made.
  // Check native naming rules against the complete planned inverse, not by
  // renaming one Shot at a time (which would reject legal simultaneous swaps).
  const conflicts = changes.flatMap(change => {
    const group = groupFor(change);
    if (group.kind !== 'title') return [];
    const restored = result.project.shots.find(shot => shot.id === group.shotId);
    if (!restored) return [change.path];
    try { shots.rename(result.project, restored.id, restored.name); return []; }
    catch { return [change.path]; }
  });
  return conflicts.length ? { project: current, conflicts } : result;
}
