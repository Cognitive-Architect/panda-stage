import {
  applyClipGroupMove,
  planClipGroupMove,
  type ClipGroupMovePlan,
  type SharedAudioClipPolicy,
  type TimelineClipRef,
} from '../../../domain';
import {
  editorProjectStore,
  type EditorProjectSnapshot,
} from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';

/**
 * Commit a unified multi-clip group move from a captured snapshot in a single
 * EditorProjectStore update (one History entry). Rejects stale sessions cleanly.
 */
export function commitClipGroupMove(
  capturedSnapshot: EditorProjectSnapshot,
  capturedInstanceId: number | null,
  shotId: string,
  clips: readonly TimelineClipRef[],
  requestedDeltaMs: number,
  sharedAudioClipPolicy: SharedAudioClipPolicy = 'split',
): { readonly committed: boolean; readonly plan: ClipGroupMovePlan | null } {
  const live = editorProjectStore.getSnapshot();
  if (
    !live ||
    live !== capturedSnapshot ||
    live.revision !== capturedSnapshot.revision ||
    editorProjectStore.getProjectInstanceId() !== capturedInstanceId ||
    shotStore.getCurrentShotId() !== shotId
  ) {
    return { committed: false, plan: null };
  }
  const plan = planClipGroupMove(capturedSnapshot.project, {
    shotId,
    clips,
    requestedDeltaMs,
    sharedAudioClipPolicy,
  });
  if (!plan.changed) {
    return { committed: false, plan };
  }
  const nextProject = applyClipGroupMove(capturedSnapshot.project, plan);
  if (nextProject === capturedSnapshot.project) {
    return { committed: false, plan };
  }
  editorProjectStore.updateProject(
    nextProject,
    clips.length > 1 ? '批量移动时间轴片段' : '移动时间轴片段',
  );
  return { committed: true, plan };
}
