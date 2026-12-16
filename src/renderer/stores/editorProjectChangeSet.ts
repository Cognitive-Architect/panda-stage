import type { Project } from '../../domain';
import type { EditorProjectSnapshot } from './EditorProjectStore';

/** Notification from the one formal Project owner, never an editable/IPC patch. */
export interface EditorProjectChangeSet {
  readonly previousRevision: number | null;
  readonly revision: number | null;
  readonly instanceId: number | null;
  readonly instanceChanged: boolean;
  readonly dirtyChanged: boolean;
  readonly changedFields: readonly (keyof Project)[];
  /** Added, removed and actually changed content, not a pure reorder. */
  readonly changedShotIds: readonly string[];
  readonly shotListChanged: boolean;
}

function sameCanonicalValue(left: unknown, right: unknown): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

export function describeProjectChangeSet(
  previous: EditorProjectSnapshot | null,
  previousInstanceId: number | null,
  current: EditorProjectSnapshot | null,
  instanceId: number | null,
): EditorProjectChangeSet {
  const before = previous?.project;
  const after = current?.project;
  const instanceChanged = previousInstanceId !== instanceId;
  const fields: (keyof Project)[] = [];
  const changedShotIds = new Set<string>();
  let shotListChanged = instanceChanged;
  if (instanceChanged || before !== after) {
    const keys = new Set([
      ...Object.keys(before ?? {}), ...Object.keys(after ?? {}),
    ] as (keyof Project)[]);
    for (const key of keys) {
      if (key === 'shots') continue;
      if (instanceChanged || !sameCanonicalValue(before?.[key], after?.[key])) fields.push(key);
    }

    const oldShots = before?.shots ?? [];
    const newShots = after?.shots ?? [];
    if (instanceChanged || oldShots !== newShots) {
      shotListChanged ||= oldShots.length !== newShots.length ||
        oldShots.some((shot, index) => shot.id !== newShots[index]?.id);
      const remaining = new Map(oldShots.map(shot => [shot.id, shot]));
      for (const shot of newShots) {
        if (instanceChanged || !sameCanonicalValue(remaining.get(shot.id), shot)) changedShotIds.add(shot.id);
        remaining.delete(shot.id);
      }
      for (const id of remaining.keys()) changedShotIds.add(id);
      if (shotListChanged || changedShotIds.size) fields.push('shots');
    }
  }
  return Object.freeze({
    previousRevision: previous?.revision ?? null,
    revision: current?.revision ?? null,
    instanceId,
    instanceChanged,
    dirtyChanged: previous?.dirty !== current?.dirty,
    changedFields: Object.freeze(fields),
    changedShotIds: Object.freeze([...changedShotIds]),
    shotListChanged,
  });
}
