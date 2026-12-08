import {
  deleteExpressionEvent,
  deleteMouthCueEvent,
  upsertExpressionEventAtTime,
  upsertMouthCueEventAtTime,
  type MouthCueState,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from '../timeline/timelineUiStore';

export interface ExpressionAuthoringResult {
  ok: boolean;
  changed: boolean;
  error?: string;
}

/** A stateless UI bridge into the existing Project and History owner. */
export class ExpressionAuthoringStore {
  private editSelectedLayer(
    transform: (project: NonNullable<ReturnType<typeof editorProjectStore.getSnapshot>>['project'], shotId: string, layerId: string) => NonNullable<ReturnType<typeof editorProjectStore.getSnapshot>>['project'],
    label: string,
    fallbackError: string,
  ): ExpressionAuthoringResult {
    const shotId = shotStore.getCurrentShotId();
    const layerId = selectionStore.getSelectedLayerId();
    if (!editorProjectStore.getSnapshot() || !shotId || !layerId) {
      return { ok: false, changed: false, error: '请先选择镜头中的角色。' };
    }
    try {
      const { changed } = editorProjectStore.editProjectWithResult(
        (project) => ({ project: transform(project, shotId, layerId), value: undefined }),
        label,
      );
      return { ok: true, changed };
    } catch (error) {
      return {
        ok: false,
        changed: false,
        error: error instanceof Error ? error.message : fallbackError,
      };
    }
  }

  setAtCurrentTime(expressionId: string): ExpressionAuthoringResult {
    return this.editSelectedLayer(
      (project, shotId, layerId) =>
        upsertExpressionEventAtTime(project, shotId, layerId, expressionId, timelineUiStore.getSnapshot().currentTimeMs),
      '设置角色表情切换',
      '无法设置表情切换。',
    );
  }

  delete(eventId: string): ExpressionAuthoringResult {
    return this.editSelectedLayer(
      (project, shotId, layerId) => deleteExpressionEvent(project, shotId, layerId, eventId),
      '删除角色表情切换',
      '无法删除表情切换。',
    );
  }

  setMouthCueAtCurrentTime(state: MouthCueState): ExpressionAuthoringResult {
    return this.editSelectedLayer(
      (project, shotId, layerId) =>
        upsertMouthCueEventAtTime(project, shotId, layerId, state, timelineUiStore.getSnapshot().currentTimeMs),
      '设置角色嘴型',
      '无法设置嘴型。',
    );
  }

  deleteMouthCue(eventId: string): ExpressionAuthoringResult {
    return this.editSelectedLayer(
      (project, shotId, layerId) => deleteMouthCueEvent(project, shotId, layerId, eventId),
      '删除角色嘴型',
      '无法删除嘴型。',
    );
  }
}

export const expressionAuthoringStore = new ExpressionAuthoringStore();
