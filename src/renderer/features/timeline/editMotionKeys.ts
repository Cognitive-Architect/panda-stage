import { isValidFrameTime, lastValidFrameTime, type Project } from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';

export function editMotionKeys(
  snapshot: EditorProjectSnapshot,
  projectInstanceId: number | null,
  label: string,
  transform: (project: Project) => Project,
): Project {
  return editorProjectStore.editProject(transform, {
    label,
    guard: {
      snapshot,
      projectInstanceId,
      onStale: () => new Error('动作关键帧或工程状态已变化，请重新选择后再操作。'),
    },
  });
}

export function isCurrentMotionLane(
  snapshot: EditorProjectSnapshot | null, projectInstanceId: number | null, shotId: string, layerId: string,
): snapshot is EditorProjectSnapshot {
  return snapshot !== null &&
    editorProjectStore.getSnapshot() === snapshot &&
    editorProjectStore.getProjectInstanceId() === projectInstanceId &&
    shotStore.getCurrentShotId() === shotId &&
    selectionStore.getSelectedLayerId() === layerId;
}

export function toggleMotionKeyTime(timesMs: readonly number[], timeMs: number): number[] {
  return timesMs.includes(timeMs)
    ? timesMs.filter((candidate) => candidate !== timeMs)
    : [...timesMs, timeMs].sort((left, right) => left - right);
}

export function canPasteMotionKeyAt(timeMs: number, durationMs: number): boolean {
  return durationMs > 0 && isValidFrameTime(timeMs) && timeMs <= lastValidFrameTime(durationMs);
}
