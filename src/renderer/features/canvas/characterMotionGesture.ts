import {
  CHARACTER_PART_MAX_SCALE,
  CHARACTER_PART_MIN_SCALE,
  CharacterMotionService,
  CharacterNodeMotionService,
  characterMotionValues,
  characterNodeMotionResetValues,
  characterNodeMotionScaleBounds,
  characterNodeMotionValues,
  NEUTRAL_CHARACTER_MOTION,
  resolveCharacterActionInstanceEditForInput,
  STALE_CHARACTER_ACTION_EDIT_MESSAGE,
  type CharacterMotionInput,
  type CharacterMotionValues,
  type CharacterNodeMotionInput,
} from '../../../domain';
import type { EditorProjectStore, EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';

export function selectedPartActionTarget(layerId: string): string | null | undefined {
  return selectionStore.getSelectedLayerId() === layerId ? selectionStore.getCharacterPartActionTarget() : undefined;
}

export type CharacterMotionGestureInput = CharacterMotionInput | CharacterNodeMotionInput;

export function isCharacterNodeMotionInput(
  input: CharacterMotionGestureInput,
): input is CharacterNodeMotionInput {
  return 'nodeId' in input;
}

/** #979 gesture boundary: retain before, preview locally, commit one ProjectCommand. */
export class CharacterMotionGesture {
  private readonly before: EditorProjectSnapshot;
  private readonly instanceId;
  private readonly input: CharacterMotionGestureInput;
  private readonly selectionAtStart: string | null | undefined;
  private readonly observesSelection: boolean;
  private finished = false;
  readonly values: CharacterMotionValues;
  readonly minScale: number;
  readonly maxScale: number;
  readonly resetValues: CharacterMotionValues;
  constructor(
    private readonly editor: EditorProjectStore,
    input: CharacterMotionGestureInput,
    private readonly isCurrent: () => boolean,
  ) {
    const before = editor.getSnapshot();
    if (!before) throw new Error('请先打开项目。');
    this.before = before;
    this.instanceId = editor.getProjectInstanceId();
    this.observesSelection = !isCharacterNodeMotionInput(input) && input.autoKey && input.actionEdit === undefined;
    this.selectionAtStart = this.observesSelection ? selectedPartActionTarget(input.layerId) : undefined;
    if (this.selectionAtStart === null && !isCharacterNodeMotionInput(input)) {
      input = { ...input, actionEdit: null };
    } else if (this.selectionAtStart && !isCharacterNodeMotionInput(input)) {
      const actionEdit = resolveCharacterActionInstanceEditForInput(before.project, {
        shotId: input.shotId, layerId: input.layerId, timeMs: input.timeMs, eventId: this.selectionAtStart,
      });
      if (!actionEdit || !actionEdit.mapping || actionEdit.holding) throw new Error(STALE_CHARACTER_ACTION_EDIT_MESSAGE);
      input = { ...input, actionEdit: {
        actionId: actionEdit.actionId,
        eventId: actionEdit.event.id,
        loopIndex: actionEdit.loopIndex,
        localTimeMs: actionEdit.sourceFrameTimeMs,
      } };
    }
    this.input = input;
    if (isCharacterNodeMotionInput(input)) {
      this.values = characterNodeMotionValues(this.before.project, input);
      const bounds = characterNodeMotionScaleBounds(this.before.project, input);
      this.minScale = bounds.min;
      this.maxScale = bounds.max;
      this.resetValues = characterNodeMotionResetValues(this.before.project, input);
    } else {
      this.values = characterMotionValues(this.before.project, input);
      this.minScale = CHARACTER_PART_MIN_SCALE;
      this.maxScale = CHARACTER_PART_MAX_SCALE;
      this.resetValues = { ...NEUTRAL_CHARACTER_MOTION };
    }
  }
  preview(changes: Partial<CharacterMotionValues>) {
    if (this.editor.getSnapshot() !== this.before || this.instanceId !== this.editor.getProjectInstanceId() || !this.isCurrent() ||
      (this.observesSelection && selectedPartActionTarget(this.input.layerId) !== this.selectionAtStart)) {
      throw new Error('工程、镜头、部件或时间已变化，操作已取消。');
    }
    return isCharacterNodeMotionInput(this.input)
      ? new CharacterNodeMotionService().apply(this.before.project, this.input, changes)
      : new CharacterMotionService().apply(this.before.project, this.input, changes);
  }

  commit(changes: Partial<CharacterMotionValues>): void {
    if (this.finished) return;
    this.finished = true;
    const label = isCharacterNodeMotionInput(this.input)
      ? this.input.autoKey ? '编辑脸部动作' : '编辑脸部默认姿势'
      : this.input.autoKey ? '编辑部件动作'
        : this.input.editScope === 'instance' ? '编辑实例部件基础姿势' : '编辑角色默认姿势';
    this.editor.editProject(() => this.preview(changes), {
      label,
      guard: {
        snapshot: this.before,
        projectInstanceId: this.instanceId,
        onStale: () => new Error('工程、镜头、部件或时间已变化，操作已取消。'),
      },
    });
  }
}
