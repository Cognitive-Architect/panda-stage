import {
  applyCharacterActionEventSourceMapping,
  calibrateCharacterActionInstancePivot,
  deleteCharacterActionEvent,
  duplicateCharacterActionForInstance,
  resetCharacterActionEventSourceMapping,
  revertCharacterActionForInstance,
  upsertCharacterActionEvent,
  type CharacterActionEventSourceMappingInput,
} from '../../domain';
import type { CharacterActionBlendEdit } from '../../domain/models/character-performance-event';
import { editorProjectStore } from './EditorProjectStore';
import { selectionStore } from './selectionStore';
import { shotStore } from './shotStore';

export interface CharacterActionAuthoringResult {
  ok: boolean;
  changed: boolean;
  error?: string;
}

/** Stateless bridge into the existing Project and History owner. */
export class CharacterActionAuthoringStore {
  private editSelectedLayer(
    transform: (project: NonNullable<ReturnType<typeof editorProjectStore.getSnapshot>>['project'], shotId: string, layerId: string) => NonNullable<ReturnType<typeof editorProjectStore.getSnapshot>>['project'],
    label: string,
    fallbackError: string,
  ): CharacterActionAuthoringResult {
    const shotId = shotStore.getCurrentShotId();
    const layerId = selectionStore.getSelectedLayerId();
    if (!editorProjectStore.getSnapshot() || !shotId || !layerId) {
      return { ok: false, changed: false, error: '请选择镜头中的角色图层。' };
    }
    try {
      const { changed } = editorProjectStore.editProjectWithResult(
        (project) => ({ project: transform(project, shotId, layerId), value: undefined }),
        label,
      );
      return { ok: true, changed };
    } catch (error) {
      return { ok: false, changed: false, error: error instanceof Error ? error.message : fallbackError };
    }
  }

  upsert(actionId: string, startMs: number, endMs: number, eventId?: string, weight?: number, blend?: CharacterActionBlendEdit): CharacterActionAuthoringResult {
    return this.editSelectedLayer(
      (project, shotId, layerId) =>
        upsertCharacterActionEvent(project, shotId, layerId, { actionId, startMs, endMs, ...(eventId ? { eventId } : {}), ...(weight === undefined ? {} : { weight }), ...(blend ? { blend } : {}) }),
      '设置角色动作段',
      '无法设置角色动作段。',
    );
  }

  delete(eventId: string): CharacterActionAuthoringResult {
    return this.editSelectedLayer(
      (project, shotId, layerId) => deleteCharacterActionEvent(project, shotId, layerId, eventId),
      '删除角色动作段',
      '无法删除角色动作段。',
    );
  }

  /** Replace one segment's shared action with an independent, instance-scoped copy. */
  copyForInstance(eventId: string): CharacterActionAuthoringResult {
    return this.editSelectedLayer(
      (project, shotId, layerId) => duplicateCharacterActionForInstance(project, { shotId, layerId, eventId }).project,
      '复制角色动作副本',
      '无法复制角色动作副本。',
    );
  }

  /** Point one segment back at its original shared action. */
  revertFromInstance(eventId: string): CharacterActionAuthoringResult {
    return this.editSelectedLayer(
      (project, shotId, layerId) => revertCharacterActionForInstance(project, { shotId, layerId, eventId }),
      '恢复共享角色动作',
      '无法恢复共享角色动作。',
    );
  }

  /**
   * #1492: apply trim window / playback rate / loop to one action event. A
   * single confirmed draft becomes exactly one History entry.
   */
  applySourceMapping(eventId: string, input: CharacterActionEventSourceMappingInput): CharacterActionAuthoringResult {
    return this.editSelectedLayer(
      (project, shotId, layerId) => applyCharacterActionEventSourceMapping(project, { shotId, layerId, eventId }, input),
      '调整角色动作源时间段',
      '无法调整角色动作源时间段。',
    );
  }

  /**
   * #1492/1506: calibrate the private copy's own Part pivot. One confirmed
   * application is exactly one History entry; the shared action and the
   * Character's global Part pivots are never touched.
   */
  calibratePivot(eventId: string, partId: string, offset: { x: number; y: number }): CharacterActionAuthoringResult {
    return this.editSelectedLayer(
      (project, shotId, layerId) => calibrateCharacterActionInstancePivot(project, { shotId, layerId, eventId }, partId, offset),
      '校准动作副本枢轴',
      '无法校准动作副本枢轴。',
    );
  }

  /** Restore the historical Shot-local mapping for one action event. */
  resetSourceMapping(eventId: string): CharacterActionAuthoringResult {
    return this.editSelectedLayer(
      (project, shotId, layerId) => resetCharacterActionEventSourceMapping(project, { shotId, layerId, eventId }),
      '恢复角色动作源时间',
      '无法恢复角色动作源时间。',
    );
  }
}

export const characterActionAuthoringStore = new CharacterActionAuthoringStore();
