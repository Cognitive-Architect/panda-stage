import type { Project } from '../../../domain/models/project';
import type { EditorialCutJumpTarget } from '../../../domain/services/EditorialCutContinuityService';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { clampTime } from '../timeline/timeGeometry';
import { timelineUiStore } from '../timeline/timelineUiStore';

/** Read-only navigation to a cut-continuity source frame and optional layer.
 * Never mutates the project, active takes, or undo history. */
export function jumpToEditorialCutTarget(project: Project, target: EditorialCutJumpTarget): boolean {
  const shot = project.shots.find(row => row.id === target.shotId);
  if (!shot) return false;
  shotStore.select(shot.id);
  if (target.layerId && shot.layers.some(row => row.id === target.layerId)) selectionStore.select(target.layerId);
  else selectionStore.clear();
  timelineUiStore.seek(clampTime(target.sourceTimeMs, shot.durationMs), shot.durationMs);
  return true;
}
