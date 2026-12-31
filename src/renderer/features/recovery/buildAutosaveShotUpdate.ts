import type { Project } from '../../../domain';
import { isSingleShotAppend } from '../../../domain/models/project';
import { sameShotExceptOffsets } from '../../../shared/export-types';
import {
  AUTOSAVE_MAX_SHOT_REPLACEMENTS,
  type AutosaveShotUpdateRequest,
} from '../../../shared/recovery-api';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';

export interface AutosaveAcknowledgedBaseline {
  readonly snapshot: EditorProjectSnapshot;
  readonly instanceId: number;
  readonly token: string;
}

/** The exact end index with one full Shot means append, never an insertion or a gap. */
export function buildAutosaveShotUpdate(
  baseline: AutosaveAcknowledgedBaseline,
  next: EditorProjectSnapshot,
  openInstanceId: number,
): AutosaveShotUpdateRequest | null {
  const before = baseline.snapshot;
  if (baseline.instanceId !== openInstanceId || before.projectRoot !== next.projectRoot ||
      before.project.id !== next.project.id || before.revision >= next.revision) return null;
  const fields = new Set([...Object.keys(before.project), ...Object.keys(next.project)] as (keyof Project)[]);
  if ([...fields].some(key => key !== 'shots' && key !== 'updatedAt' &&
      (before.project[key] !== next.project[key] ||
       Object.hasOwn(before.project, key) !== Object.hasOwn(next.project, key)))) return null;

  const beforeShots = before.project.shots;
  const afterShots = next.project.shots;
  if (beforeShots.length !== afterShots.length && !isSingleShotAppend(beforeShots, afterShots)) return null;
  const replacements: AutosaveShotUpdateRequest['replacements'] = [];
  for (let index = 0; index < afterShots.length; index++) {
    const shot = afterShots[index]!;
    const old = beforeShots[index];
    if (!old) { replacements.push({ index, shot }); continue; }
    if (shot.id !== old.id) return null;
    if (shot !== old) {
      if (replacements.length >= AUTOSAVE_MAX_SHOT_REPLACEMENTS) return null;
      const offsets: number[] = [];
      if (sameShotExceptOffsets(old, shot, offsets) && offsets.length && offsets.length <= 4096) {
        replacements.push({ index, shotId: shot.id, offsets });
      } else replacements.push({ index, shot });
    }
  }
  return {
    projectRoot: next.projectRoot,
    projectId: next.project.id,
    openInstanceId,
    baseToken: baseline.token,
    baseRevision: before.revision,
    revision: next.revision,
    dirty: next.dirty,
    updatedAt: next.project.updatedAt,
    replacements,
  };
}
