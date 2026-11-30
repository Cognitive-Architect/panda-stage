import {
  applyCharacterActionEventSourceMapping,
  calibrateCharacterActionInstancePivot,
  deleteCharacterActionEvent,
  duplicateCharacterActionForInstance,
  resetCharacterActionEventSourceMapping,
  revertCharacterActionForInstance,
  setCharacterActionEventBlend,
  upsertCharacterActionEvent,
  type CharacterActionEventBlendInput,
  type CharacterActionEventSourceMappingInput,
} from '../../domain';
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
  private context() {
    const snapshot = editorProjectStore.getSnapshot();
    const shotId = shotStore.getCurrentShotId();
    const layerId = selectionStore.getSelectedLayerId();
    return snapshot && shotId && layerId
      ? { project: snapshot.project, shotId, layerId }
      : null;
  }

  upsert(actionId: string, startMs: number, endMs: number, eventId?: string): CharacterActionAuthoringResult {
    const context = this.context();
    if (!context) return { ok: false, changed: false, error: '请选择镜头中的角色图层。' };
    try {
      const next = upsertCharacterActionEvent(context.project, context.shotId, context.layerId,
        { actionId, startMs, endMs, ...(eventId ? { eventId } : {}) });
      if (next === context.project) return { ok: true, changed: false };
      editorProjectStore.updateProject(next, '设置角色动作段');
      return { ok: true, changed: true };
    } catch (error) {
      return { ok: false, changed: false, error: error instanceof Error ? error.message : '无法设置角色动作段。' };
    }
  }

  delete(eventId: string): CharacterActionAuthoringResult {
    const context = this.context();
    if (!context) return { ok: false, changed: false, error: '请选择镜头中的角色图层。' };
    try {
      const next = deleteCharacterActionEvent(context.project, context.shotId, context.layerId, eventId);
      editorProjectStore.updateProject(next, '删除角色动作段');
      return { ok: true, changed: true };
    } catch (error) {
      return { ok: false, changed: false, error: error instanceof Error ? error.message : '无法删除角色动作段。' };
    }
  }

  /** Replace one segment's shared action with an independent, instance-scoped copy. */
  copyForInstance(eventId: string): CharacterActionAuthoringResult {
    const context = this.context();
    if (!context) return { ok: false, changed: false, error: '请选择镜头中的角色图层。' };
    try {
      const next = duplicateCharacterActionForInstance(context.project, {
        shotId: context.shotId,
        layerId: context.layerId,
        eventId,
      });
      if (next.project === context.project) return { ok: true, changed: false };
      editorProjectStore.updateProject(next.project, '复制角色动作副本');
      return { ok: true, changed: true };
    } catch (error) {
      return { ok: false, changed: false, error: error instanceof Error ? error.message : '无法复制角色动作副本。' };
    }
  }

  /** Point one segment back at its original shared action. */
  revertFromInstance(eventId: string): CharacterActionAuthoringResult {
    const context = this.context();
    if (!context) return { ok: false, changed: false, error: '请选择镜头中的角色图层。' };
    try {
      const next = revertCharacterActionForInstance(context.project, {
        shotId: context.shotId,
        layerId: context.layerId,
        eventId,
      });
      if (next === context.project) return { ok: true, changed: false };
      editorProjectStore.updateProject(next, '恢复共享角色动作');
      return { ok: true, changed: true };
    } catch (error) {
      return { ok: false, changed: false, error: error instanceof Error ? error.message : '无法恢复共享角色动作。' };
    }
  }

  /**
   * #1492: apply trim window / playback rate / loop to one action event. A
   * single confirmed draft becomes exactly one History entry.
   */
  applySourceMapping(
    eventId: string,
    input: CharacterActionEventSourceMappingInput,
  ): CharacterActionAuthoringResult {
    const context = this.context();
    if (!context) return { ok: false, changed: false, error: '请选择镜头中的角色图层。' };
    try {
      const next = applyCharacterActionEventSourceMapping(context.project, {
        shotId: context.shotId,
        layerId: context.layerId,
        eventId,
      }, input);
      if (next === context.project) return { ok: true, changed: false };
      editorProjectStore.updateProject(next, '调整角色动作源时间段');
      return { ok: true, changed: true };
    } catch (error) {
      return { ok: false, changed: false, error: error instanceof Error ? error.message : '无法调整角色动作源时间段。' };
    }
  }

  /**
   * #1492/1506: calibrate the private copy's own Part pivot. One confirmed
   * application is exactly one History entry; the shared action and the
   * Character's global Part pivots are never touched.
   */
  calibratePivot(
    eventId: string,
    partId: string,
    offset: { x: number; y: number },
  ): CharacterActionAuthoringResult {
    const context = this.context();
    if (!context) return { ok: false, changed: false, error: '请选择镜头中的角色图层。' };
    try {
      const next = calibrateCharacterActionInstancePivot(context.project, {
        shotId: context.shotId,
        layerId: context.layerId,
        eventId,
      }, partId, offset);
      if (next === context.project) return { ok: true, changed: false };
      editorProjectStore.updateProject(next, '校准动作副本枢轴');
      return { ok: true, changed: true };
    } catch (error) {
      return { ok: false, changed: false, error: error instanceof Error ? error.message : '无法校准动作副本枢轴。' };
    }
  }

  /**
   * #1522/#1523: rewrite one segment's NLA stacking (mode, weight, priority,
   * channel mask, fades, direction). One confirmed draft is one History entry
   * and never touches the referenced action definition.
   */
  applyBlend(eventId: string, input: CharacterActionEventBlendInput): CharacterActionAuthoringResult {
    const context = this.context();
    if (!context) return { ok: false, changed: false, error: '请选择镜头中的角色图层。' };
    try {
      const next = setCharacterActionEventBlend(context.project, context.shotId, context.layerId, eventId, input);
      if (next === context.project) return { ok: true, changed: false };
      editorProjectStore.updateProject(next, '调整动作混合');
      return { ok: true, changed: true };
    } catch (error) {
      return { ok: false, changed: false, error: error instanceof Error ? error.message : '无法调整动作混合。' };
    }
  }

  /** Restore the historical Shot-local mapping for one action event. */
  resetSourceMapping(eventId: string): CharacterActionAuthoringResult {    const context = this.context();
    if (!context) return { ok: false, changed: false, error: '请选择镜头中的角色图层。' };
    try {
      const next = resetCharacterActionEventSourceMapping(context.project, {
        shotId: context.shotId,
        layerId: context.layerId,
        eventId,
      });
      if (next === context.project) return { ok: true, changed: false };
      editorProjectStore.updateProject(next, '恢复角色动作源时间');
      return { ok: true, changed: true };
    } catch (error) {
      return { ok: false, changed: false, error: error instanceof Error ? error.message : '无法恢复角色动作源时间。' };
    }
  }
}

export const characterActionAuthoringStore = new CharacterActionAuthoringStore();
