import {
  applyGroupSpatialTransform,
  applyScopedBatchPropertyEdit,
  applySelectivePaste,
  LAYER_LAYOUT_ACTION_LABELS,
  planLayerLayout,
  transformActionPresetBatchApplication,
  type ActionPresetId,
  type CreatePresetEventsParams,
  type GroupSpatialTransformInput,
  type LayerLayoutAction,
  type NegativeGapStrategy,
  type Project,
  type ScopedBatchPropertyPatch,
  type SelectiveLayerSnapshot,
  type SelectivePasteOptions,
} from '../../domain';
import { applyBatchPropertyEdit, type BatchProperty } from '../features/properties/batchPropertyEditing';
import { timelineUiStore } from '../features/timeline/timelineUiStore';
import { EditorProjectStore, editorProjectStore } from './EditorProjectStore';
import { LayerSelectionStore, selectionStore } from './selectionStore';
import { ShotStore, shotStore } from './shotStore';

export type RepeatableCommandDescriptor =
  | {
      readonly kind: 'batch-property';
      readonly label: string;
      readonly patch: ScopedBatchPropertyPatch;
      readonly batchProperty?: BatchProperty;
      readonly batchMode?: 'absolute' | 'relative' | 'factor';
      readonly batchValue?: number;
      readonly preserveTimeAndAutoKey?: boolean;
      readonly recordedAutoKey?: boolean;
    }
  | {
      readonly kind: 'layout-arrange';
      readonly label: string;
      readonly action: LayerLayoutAction;
      readonly negativeGapStrategy?: NegativeGapStrategy;
      readonly groundYRatio?: number;
      readonly leftXRatio?: number;
      readonly rightXRatio?: number;
    }
  | {
      readonly kind: 'group-transform';
      readonly label: string;
      readonly params: Omit<GroupSpatialTransformInput, 'shotId' | 'layerIds' | 'activeLayerId'>;
    }
  | {
      readonly kind: 'selective-paste';
      readonly label: string;
      readonly snapshot: SelectiveLayerSnapshot;
      readonly options: SelectivePasteOptions;
    }
  | {
      readonly kind: 'action-preset';
      readonly label: string;
      readonly presetId: ActionPresetId;
      readonly params?: CreatePresetEventsParams;
      readonly staggerMs?: number;
      readonly conflict?: 'preserve' | 'replace';
      readonly extendShot?: boolean;
    };

export interface RepeatCommandRecord {
  readonly projectInstanceId: number;
  readonly command: RepeatableCommandDescriptor;
}

export type RepeatExecutionResult =
  | { readonly ok: true; readonly label: string; readonly appliedCount: number; readonly skippedCount: number }
  | { readonly ok: false; readonly reason: string };

type Listener = () => void;

/**
 * Q31/U04: Session-only "Repeat Last Command" store (inspired by Blender Repeat Last).
 * - Stores ONLY the semantic command + parameters of the last successful repeatable edit.
 * - NEVER stores old layerIds, old coordinates, History patches, or dangerous delete/import ops.
 * - Independent from Undo/Redo: executing Repeat Last resolves targets freshly from the
 *   live selection and commits ONE new History entry.
 * - Failed or cancelled executions never pollute the stored command.
 */
export class RepeatCommandStore {
  private lastRecord: RepeatCommandRecord | null = null;
  private readonly listeners = new Set<Listener>();
  private readonly unsubscribeEditor: () => void;

  constructor(
    private readonly editor: Pick<
      EditorProjectStore,
      'getSnapshot' | 'getProjectInstanceId' | 'editProjectWithResult' | 'subscribe'
    >,
    private readonly shots: Pick<ShotStore, 'getCurrentShotId'>,
    private readonly selection: Pick<
      LayerSelectionStore,
      'getSelectedLayerIds' | 'getSelectedLayerId'
    >,
  ) {
    this.unsubscribeEditor = editor.subscribe(() => {
      const currentInstanceId = editor.getProjectInstanceId();
      if (this.lastRecord && this.lastRecord.projectInstanceId !== currentInstanceId) {
        this.lastRecord = null;
        this.emit();
      }
    });
  }

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getLastCommand = (): RepeatableCommandDescriptor | null => {
    const currentInstanceId = this.editor.getProjectInstanceId();
    if (!this.lastRecord || this.lastRecord.projectInstanceId !== currentInstanceId) {
      return null;
    }
    return this.lastRecord.command;
  };

  readonly record = (command: RepeatableCommandDescriptor): void => {
    const instanceId = this.editor.getProjectInstanceId();
    if (instanceId === null) return;
    this.lastRecord = { projectInstanceId: instanceId, command };
    this.emit();
  };

  readonly clear = (): void => {
    if (!this.lastRecord) return;
    this.lastRecord = null;
    this.emit();
  };

  readonly repeatOnCurrentSelection = (): RepeatExecutionResult => {
    const command = this.getLastCommand();
    if (!command) {
      return { ok: false, reason: '当前会话尚无可重复的上一次操作。' };
    }
    const snapshot = this.editor.getSnapshot();
    const shotId = this.shots.getCurrentShotId();
    const selectedIds = this.selection.getSelectedLayerIds();
    const activeLayerId = this.selection.getSelectedLayerId();
    if (!snapshot || !shotId) {
      return { ok: false, reason: '请先打开工程并选择镜头。' };
    }
    if (selectedIds.length === 0) {
      return { ok: false, reason: '请先选择要重复应用的目标图层。' };
    }

    const targets = selectedIds.map((layerId) => ({ shotId, layerId }));
    try {
      const { value } = this.editor.editProjectWithResult<RepeatExecutionResult>(
        (current: Project) => {
          if (command.kind === 'batch-property') {
            if (
              command.preserveTimeAndAutoKey &&
              command.batchProperty !== undefined &&
              command.batchMode !== undefined &&
              command.batchValue !== undefined
            ) {
              const liveUi = timelineUiStore.getSnapshot();
              const effectiveAutoKey = command.recordedAutoKey ?? liveUi.layerMotionAutoKey;
              const nextProject = applyBatchPropertyEdit(
                current,
                shotId,
                selectedIds,
                activeLayerId,
                liveUi.currentTimeMs,
                effectiveAutoKey,
                command.batchProperty,
                command.batchMode,
                command.batchValue,
              );
              if (nextProject === current) {
                return {
                  project: current,
                  value: { ok: false, reason: '当前选区在当前帧未产生可应用的属性变化。' },
                };
              }
              return {
                project: nextProject,
                label: `重复：${command.label}`,
                value: {
                  ok: true,
                  label: command.label,
                  appliedCount: selectedIds.length,
                  skippedCount: 0,
                },
              };
            }
            const res = applyScopedBatchPropertyEdit(current, targets, command.patch);
            if (res.applied.length === 0) {
              return {
                project: current,
                value: {
                  ok: false,
                  reason: res.skipped[0]?.reason ?? '当前选区没有可修改的目标。',
                },
              };
            }
            return {
              project: res.project,
              label: `重复：${command.label}`,
              value: {
                ok: true,
                label: command.label,
                appliedCount: res.applied.length,
                skippedCount: res.skipped.length,
              },
            };
          }

          if (command.kind === 'layout-arrange') {
            const liveUi = timelineUiStore.getSnapshot();
            const plan = planLayerLayout(current, {
              shotId,
              layerIds: selectedIds,
              action: command.action,
              timeMs: liveUi.currentTimeMs,
              autoKey: liveUi.layerMotionAutoKey,
              negativeGapStrategy: command.negativeGapStrategy,
              standingOptions:
                command.groundYRatio !== undefined ||
                command.leftXRatio !== undefined ||
                command.rightXRatio !== undefined
                  ? {
                      groundYRatio: command.groundYRatio,
                      leftXRatio: command.leftXRatio,
                      rightXRatio: command.rightXRatio,
                    }
                  : undefined,
            });
            if (!plan.ok || !plan.candidateProject || plan.candidateProject === current) {
              return {
                project: current,
                value: {
                  ok: false,
                  reason: plan.ok
                    ? '当前选区无需调整排列。'
                    : (plan.error ?? '当前选区无法执行该排列操作。'),
                },
              };
            }
            const label = LAYER_LAYOUT_ACTION_LABELS[command.action] ?? command.label;
            return {
              project: plan.candidateProject,
              label: `重复：${label}`,
              value: {
                ok: true,
                label,
                appliedCount: plan.changedCount,
                skippedCount: plan.skipped.length,
              },
            };
          }

          if (command.kind === 'group-transform') {
            const res = applyGroupSpatialTransform(current, {
              ...command.params,
              timeMs: timelineUiStore.getSnapshot().currentTimeMs,
              shotId,
              layerIds: selectedIds,
              activeLayerId,
            });
            if (res.transformedLayerIds.length === 0) {
              return {
                project: current,
                value: { ok: false, reason: '整体变换未产生变化。' },
              };
            }
            return {
              project: res.project,
              label: `重复：${command.label}`,
              value: {
                ok: true,
                label: command.label,
                appliedCount: res.transformedLayerIds.length,
                skippedCount: res.skippedAncestorChildren.length,
              },
            };
          }

          if (command.kind === 'selective-paste') {
            const res = applySelectivePaste(
              current,
              command.snapshot,
              targets,
              command.options.groups.includes('motionKeys')
                ? { ...command.options, targetTimeMs: timelineUiStore.getSnapshot().currentTimeMs }
                : command.options,
            );
            if (res.applied.length === 0) {
              return {
                project: current,
                value: {
                  ok: false,
                  reason: res.skipped[0]?.reason ?? '当前选区无法应用选择性粘贴。',
                },
              };
            }
            return {
              project: res.project,
              label: `重复：${command.label}`,
              value: {
                ok: true,
                label: command.label,
                appliedCount: res.applied.length,
                skippedCount: res.skipped.length,
              },
            };
          }

          const batch = transformActionPresetBatchApplication(current, {
            shotId,
            layerIds: selectedIds,
            presetId: command.presetId,
            params: { ...command.params, startMs: timelineUiStore.getSnapshot().currentTimeMs },
            staggerMs: command.staggerMs,
            conflict: command.conflict,
            extendShot: command.extendShot,
          });
          if (!batch.ok) {
            return {
              project: current,
              value: { ok: false, reason: batch.errors.join('；') },
            };
          }
          return {
            project: batch.project,
            label: `重复：${command.label}`,
            value: {
              ok: true,
              label: command.label,
              appliedCount: batch.appliedLayerIds.length,
              skippedCount: batch.skipped.length,
            },
          };
        },
      );
      return value;
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : '重复执行失败。',
      };
    }
  };

  dispose(): void {
    this.unsubscribeEditor();
    this.listeners.clear();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

export const repeatCommandStore = new RepeatCommandStore(
  editorProjectStore,
  shotStore,
  selectionStore,
);
