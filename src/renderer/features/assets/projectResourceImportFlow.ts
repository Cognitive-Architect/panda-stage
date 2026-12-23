import type {
  ProjectResourceImportApplyRequest,
  ProjectResourceImportApplyResponse,
  ProjectResourceImportContinuation,
  ProjectResourceImportRecovery,
  ProjectResourceImportReuseChoice,
  ProjectResourceImportSelection,
} from '../../../shared/project-resource-import-api';
import {
  editorProjectStore,
  type EditorProjectStore,
} from '../../stores/EditorProjectStore';

export interface ProjectResourceImportApi {
  apply(
    request: ProjectResourceImportApplyRequest,
  ): Promise<ProjectResourceImportApplyResponse>;
}

export type CrossProjectResourceImportCommitResult =
  | {
      ok: true;
      sourceProjectName: string;
      importedCharacterCount: number;
      reusedCharacterCount: number;
      importedAnimationCount: number;
      reusedAnimationCount: number;
      importedAssetCount: number;
      reusedAssetCount: number;
      createdShotCount: number;
      createdShotIds: string[];
      importedAnimationSegmentIds?: string[];
      importedMotionPresetIds?: string[];
      importedActionRecipeIds?: string[];
      borrowedActionCount?: number;
      reusedBorrowedActionCount?: number;
      importedShotTemplateIds?: string[];
      /** Requested definition reuses that the formal transaction copied instead. */
      degradedReuseCount: number;
      /** Actual ordinary asset copies after target-file verification failed. */
      degradedAssetReuseCount?: number;
      continuation?: ProjectResourceImportContinuation;
    }
  | {
      ok: false;
      message: string;
      outcomeUnknown?: boolean;
      recovery?: ProjectResourceImportRecovery;
    };

const quarantinedInstances = new WeakMap<EditorProjectStore, number>();

export function isProjectResourceImportBlocked(store: EditorProjectStore): boolean {
  return quarantinedInstances.get(store) === store.getProjectInstanceId();
}

export function settleProjectResourceImport(store: EditorProjectStore, instance: number,
  result: CrossProjectResourceImportCommitResult): CrossProjectResourceImportCommitResult {
  if (!result.ok && (result.outcomeUnknown || result.recovery) && store.getProjectInstanceId() === instance)
    quarantinedInstances.set(store, instance);
  return result;
}

/**
 * One wording for both consumers (resource library and Shot workspace) built
 * only from the formal apply result. Counts are actual outcomes, not preview
 * estimates.
 */
export function describeCrossProjectImportResult(
  result: Extract<CrossProjectResourceImportCommitResult, { ok: true }>,
): string {
  const added: string[] = [];
  if (result.importedAssetCount > 0) {
    added.push(`${result.importedAssetCount} 个素材`);
  }
  if (result.importedCharacterCount > 0) {
    added.push(`${result.importedCharacterCount} 个角色`);
  }
  if (result.importedAnimationCount > 0) {
    added.push(`${result.importedAnimationCount} 个 Graphic/动画`);
  }

  if (result.importedAnimationSegmentIds?.length) added.push(`${result.importedAnimationSegmentIds.length} 个动画片段`);
  if (result.importedMotionPresetIds?.length) added.push(`${result.importedMotionPresetIds.length} 个运动预设`);
  if (result.borrowedActionCount) added.push(`${result.borrowedActionCount} 个角色动作`);
  if (result.importedActionRecipeIds?.length) added.push(`${result.importedActionRecipeIds.length} 个表演配方`);
  if (result.importedShotTemplateIds?.length) added.push(`${result.importedShotTemplateIds.length} 个镜头模板`);

  const reused: string[] = [];
  if (result.reusedAssetCount > 0) {
    reused.push(`${result.reusedAssetCount} 个素材`);
  }
  if (result.reusedCharacterCount > 0) {
    reused.push(`${result.reusedCharacterCount} 个角色`);
  }
  if (result.reusedAnimationCount > 0) {
    reused.push(`${result.reusedAnimationCount} 个 Graphic/动画`);
  }

  if (result.reusedBorrowedActionCount) reused.push(`${result.reusedBorrowedActionCount} 个已借入的动作`);
  const parts: string[] = [];
  if (added.length > 0) parts.push(`新增 ${added.join('、')}`);
  if (reused.length > 0) parts.push(`复用 ${reused.join('、')}`);
  if (result.createdShotCount > 0) {
    parts.push(`新建 ${result.createdShotCount} 个镜头`);
  }
  const degradedReuseCount = result.degradedReuseCount + (result.degradedAssetReuseCount ?? 0);
  if (degradedReuseCount > 0) {
    parts.push(`有 ${degradedReuseCount} 项复用未成立，已按复制导入`);
  }

  const detail = parts.length > 0 ? `：${parts.join('；')}` : '';
  return `已从“${result.sourceProjectName}”导入${detail}。`;
}

export async function commitCrossProjectResourceImport(options: {
  sourceToken: string;
  resources: readonly ProjectResourceImportSelection[];
  reuseIdenticalAssets: boolean;
  reuseDefinitions?: readonly ProjectResourceImportReuseChoice[];
  continueSource?: boolean;
  expectedSourceProjectId?: string;
  expectedSourceRoot?: string;
  expectedSourceUpdatedAt?: string;
  historyLabel?: string;
  api?: ProjectResourceImportApi;
  store?: EditorProjectStore;
}): Promise<CrossProjectResourceImportCommitResult> {
  const store = options.store ?? editorProjectStore;
  const api = options.api ?? window.pandaStage.projectResourceImport;
  const snapshot = store.getSnapshot();
  const openInstanceId = store.getProjectInstanceId();
  if (!snapshot || openInstanceId === null) {
    return { ok: false, message: '请先打开目标项目。' };
  }

  if (isProjectResourceImportBlocked(store)) {
    return { ok: false, message: '上一次资源导入结果待核对，请先重开项目并检查，不要重复提交。' };
  }
  const settle = (result: CrossProjectResourceImportCommitResult) => settleProjectResourceImport(store, openInstanceId, result);

  let lease: ReturnType<EditorProjectStore['acquireProjectOperationLease']>;
  try {
    lease = store.acquireProjectOperationLease({
      projectRoot: snapshot.projectRoot,
      projectId: snapshot.project.id,
      revision: snapshot.revision,
      openInstanceId,
    });
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : '目标工程暂不能导入。' };
  }

  try {
    const response = await api.apply({
      projectRoot: snapshot.projectRoot,
      project: snapshot.project,
      baseRevision: snapshot.revision,
      openInstanceId,
      sourceToken: options.sourceToken,
      ...(options.continueSource ? { continueSource: true } : {}),
      ...(options.expectedSourceProjectId ? { expectedSourceProjectId: options.expectedSourceProjectId } : {}),
      ...(options.expectedSourceRoot ? { expectedSourceRoot: options.expectedSourceRoot } : {}),
      ...(options.expectedSourceUpdatedAt ? { expectedSourceUpdatedAt: options.expectedSourceUpdatedAt } : {}),
      resources: [...options.resources],
      reuseIdenticalAssets: options.reuseIdenticalAssets,
      ...(options.reuseDefinitions && options.reuseDefinitions.length > 0
        ? { reuseDefinitions: [...options.reuseDefinitions] }
        : {}),
    });
    if (!response.ok) {
      const { code, message, residualPaths } = response.error;
      return settle({
        ok: false,
        message,
        ...(code === 'PROJECT_RESOURCE_ROLLBACK_FAILED' || residualPaths?.length
          ? { recovery: { reason: 'rollback', residualPaths } }
          : {}),
      });
    }
    if (
      response.projectRoot !== lease.projectRoot ||
      response.projectId !== lease.projectId ||
      response.baseRevision !== lease.revision ||
      (response.openInstanceId !== undefined && response.openInstanceId !== lease.openInstanceId)
    ) {
      return settle({
        ok: false,
        message: '导入结果与当前打开的项目会话不匹配。请先检查目标项目，不要重复提交。',
        outcomeUnknown: true,
        recovery: { reason: 'unknown' },
      });
    }
    if (response.savedRevision !== lease.revision) {
      store.acceptSavedProjectCommand(
        lease,
        response.project,
        response.savedRevision,
        options.historyLabel ?? ((response.createdShotIds?.length ?? 0) > 0
          ? '从其他工程导入镜头模板'
          : '从其他工程导入素材'),
      );
    }
    const reusedCharacterIds = new Set(response.reusedCharacterIds ?? []);
    const reusedAnimationIds = new Set(response.reusedAnimationIds ?? []);
    const degradedReuseCount = (options.reuseDefinitions ?? []).filter(
      (choice) =>
        choice.kind === 'character'
          ? !reusedCharacterIds.has(choice.targetId)
          : !reusedAnimationIds.has(choice.targetId),
    ).length;
    return {
      ok: true,
      sourceProjectName: response.sourceProjectName,
      importedCharacterCount: response.importedCharacters.length,
      reusedCharacterCount: response.reusedCharacterIds?.length ?? 0,
      importedAnimationCount: response.importedAnimations.length,
      reusedAnimationCount: response.reusedAnimationIds?.length ?? 0,
      importedAssetCount: response.importedAssets.length,
      reusedAssetCount: response.reusedAssetIds.length,
      createdShotCount: response.createdShotIds?.length ?? 0,
      createdShotIds: response.createdShotIds ?? [],
      ...(response.importedAnimationSegmentIds?.length ? { importedAnimationSegmentIds: response.importedAnimationSegmentIds } : {}),
      ...(response.importedMotionPresetIds?.length ? { importedMotionPresetIds: response.importedMotionPresetIds } : {}),
      ...(response.importedActions?.length ? {
        borrowedActionCount: response.importedActions.filter(action => !action.reused).length,
        reusedBorrowedActionCount: response.importedActions.filter(action => action.reused).length,
      } : {}),
      ...(response.importedActionRecipeIds?.length ? { importedActionRecipeIds: response.importedActionRecipeIds } : {}),
      ...(response.importedShotTemplateIds?.length ? { importedShotTemplateIds: response.importedShotTemplateIds } : {}),
      degradedReuseCount,
      degradedAssetReuseCount: response.degradedAssetReuseCount ?? 0,
      ...(response.continuation ? { continuation: response.continuation } : {}),
    };
  } catch (error) {
    return settle({
      ok: false,
      message: error instanceof Error ? `导入结果无法确认：${error.message}` : '导入结果无法确认，请先检查目标项目。',
      outcomeUnknown: true,
      recovery: { reason: 'unknown' },
    });
  } finally {
    store.releaseProjectOperationLease(lease);
  }
}
