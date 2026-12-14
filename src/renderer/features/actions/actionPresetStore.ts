import {
  ACTION_PRESET_BY_ID,
  applyPresetEvents,
  createPresetEvents,
  transformActionPresetBatchApplication,
  transformScopedActionPresetBatch,
  validatePresetApplication,
  validateScopedTargetPlanFreshness,
  type ActionPresetId,
  type ActionPresetBatchInput,
  type ActionPresetBatchSkip,
  type CreatePresetEventsParams,
  type Project,
  type ScopedActionPresetBatchResult,
  type ScopedLayerTargetPlan,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';

export interface ApplyPresetResult {
  ok: boolean;
  errors?: string[];
}

export type ActionPresetTransformResult =
  | { readonly ok: true; readonly project: Project; readonly label: string; readonly eventIds: readonly string[] }
  | { readonly ok: false; readonly errors: string[] };

/**
 * Shared GUI/CLI domain transform for applying an Action Preset to an explicit
 * `(shotId, layerId)` target. Validates target existence/lock/background and
 * preset applicability without writing to Project or History.
 */
export function transformActionPresetApplication(
  project: Project,
  shotId: string,
  layerId: string,
  presetId: ActionPresetId,
  params: CreatePresetEventsParams = {},
): ActionPresetTransformResult {
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === layerId);
  if (!shot || !layer) {
    return { ok: false, errors: ['当前镜头或图层已不存在。'] };
  }
  if (shot.backgroundLayerId === layerId) {
    return { ok: false, errors: ['背景图层不能应用动作预设。'] };
  }
  if (layer.locked) {
    return { ok: false, errors: ['该图层已锁定，无法应用动作预设。'] };
  }

  let events;
  try {
    events = createPresetEvents(project, shotId, layerId, presetId, params);
  } catch (error) {
    return {
      ok: false,
      errors: [error instanceof Error ? error.message : '无法生成事件。'],
    };
  }

  const validation = validatePresetApplication(project, shotId, layerId, events);
  if (!validation.ok) {
    return { ok: false, errors: validation.errors };
  }

  return {
    ok: true,
    project: applyPresetEvents(project, shotId, events),
    label: `应用动作预设：${ACTION_PRESET_BY_ID[presetId].label}`,
    eventIds: events.map(({ id }) => id),
  };
}

/**
 * Bridge between the UI and the domain layer. Reads the current editor
 * selection and commits through `editorProjectStore.editProjectWithResult`
 * using the shared `transformActionPresetApplication` rule.
 */
export class ActionPresetStore {
  private checkBatchContext(request: ActionPresetBatchRequest): string | undefined {
    if (!editorProjectStore.getSnapshot()) return '尚未打开项目。';
    if (request.shotId !== shotStore.getCurrentShotId() ||
      request.projectInstanceId !== undefined && request.projectInstanceId !== editorProjectStore.getProjectInstanceId()) {
      return '镜头或工程已切换，请重新打开动作。';
    }
    return undefined;
  }

  previewBatch(request: ActionPresetBatchRequest): ActionPresetBatchResult {
    const invalid = this.checkBatchContext(request);
    if (invalid) return actionBatchStoreFailure(invalid);
    return transformActionPresetBatchApplication(editorProjectStore.getSnapshot()!.project, request);
  }

  applyBatch(request: ActionPresetBatchRequest): ActionPresetBatchResult {
    const invalid = this.checkBatchContext(request);
    if (invalid) return actionBatchStoreFailure(invalid);
    try {
      const { value, project } = editorProjectStore.editProjectWithResult<ActionPresetBatchResult>((current) => {
        const batch = transformActionPresetBatchApplication(current, request);
        return batch.ok ? { project: batch.project, value: batch, label: batch.label } : { project: current, value: batch };
      });
      return value.ok ? { ...value, project } : value;
    } catch (error) {
      return actionBatchStoreFailure(error instanceof Error ? error.message : '动作未能应用。');
    }
  }

  applyScopedBatch(
    plan: ScopedLayerTargetPlan,
    presetId: ActionPresetId,
    params: CreatePresetEventsParams = {},
    staggerMs?: number,
    options: Pick<ActionPresetBatchInput, 'conflict' | 'extendShot'> = {},
  ): ScopedActionPresetBatchResult {
    const snapshot = editorProjectStore.getSnapshot();
    if (!snapshot) {
      return {
        ok: false,
        errors: ['尚未打开项目。'],
        skipped: [],
      };
    }
    const freshness = validateScopedTargetPlanFreshness(plan, snapshot.project, {
      projectInstanceId: editorProjectStore.getProjectInstanceId(),
      currentRevision: snapshot.revision,
      expectedCommandKind: 'action-preset',
    });
    if (!freshness.ok) {
      return {
        ok: false,
        errors: [freshness.reason],
        skipped: [],
      };
    }
    try {
      const { value, project } = editorProjectStore.editProjectWithResult<ScopedActionPresetBatchResult>((current) => {
        const result = transformScopedActionPresetBatch(current, {
          targets: plan.eligibleTargets,
          presetId,
          params,
          staggerMs,
          ...options,
        });
        return result.ok
          ? { project: result.project, value: result, label: result.label }
          : { project: current, value: result };
      });
      return value.ok ? { ...value, project } : value;
    } catch (error) {
      return {
        ok: false,
        errors: [error instanceof Error ? error.message : '跨镜头批量动作应用失败。'],
        skipped: [],
      };
    }
  }

  apply(
    presetId: ActionPresetId,
    params: CreatePresetEventsParams = {},
  ): ApplyPresetResult {
    if (!editorProjectStore.getSnapshot()) {
      return { ok: false, errors: ['尚未打开项目。'] };
    }
    const shotId = shotStore.getCurrentShotId();
    if (!shotId) {
      return { ok: false, errors: ['请先选择一个镜头。'] };
    }
    const layerId = selectionStore.getSelectedLayerId();
    if (!layerId) {
      return { ok: false, errors: ['请先选择一个非背景图层。'] };
    }

    const { value } = editorProjectStore.editProjectWithResult<ApplyPresetResult>((project) => {
      const transformed = transformActionPresetApplication(project, shotId, layerId, presetId, params);
      if (!transformed.ok) {
        return { project, value: { ok: false, errors: transformed.errors } };
      }
      return {
        project: transformed.project,
        label: transformed.label,
        value: { ok: true },
      };
    });
    return value;
  }

  preview(
    presetId: ActionPresetId,
    params: CreatePresetEventsParams = {},
  ): { ok: true; project: Project } | { ok: false; errors?: string[] } {
    const snapshot = editorProjectStore.getSnapshot();
    if (!snapshot) {
      return { ok: false, errors: ['尚未打开项目。'] };
    }
    const shotId = shotStore.getCurrentShotId();
    if (!shotId) {
      return { ok: false, errors: ['请先选择一个镜头。'] };
    }
    const layerId = selectionStore.getSelectedLayerId();
    if (!layerId) {
      return { ok: false, errors: ['请先选择一个非背景图层。'] };
    }

    const transformed = transformActionPresetApplication(
      snapshot.project,
      shotId,
      layerId,
      presetId,
      params,
    );
    if (!transformed.ok) {
      return { ok: false, errors: transformed.errors };
    }
    return { ok: true, project: transformed.project };
  }
}

export interface ActionPresetBatchRequest extends ActionPresetBatchInput {
  /** Identity of the open project instance when the tool was opened. */
  projectInstanceId?: number;
}

export interface ActionPresetBatchResult extends ApplyPresetResult {
  project?: Project;
  requiredDurationMs?: number;
  eventIds: readonly string[];
  appliedLayerIds: readonly string[];
  skipped: readonly ActionPresetBatchSkip[];
}

function actionBatchStoreFailure(error: string): ActionPresetBatchResult {
  return { ok: false, errors: [error], eventIds: [], appliedLayerIds: [], skipped: [] };
}

export const actionPresetStore = new ActionPresetStore();
