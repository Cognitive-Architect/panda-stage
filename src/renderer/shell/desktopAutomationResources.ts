import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import type { ProjectResourceImportErrorCode } from '../../shared/project-resource-import-api';
import { commitCrossProjectResourceImport } from '../features/assets/projectResourceImportFlow';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';

type ResourceCommand = Extract<DesktopAutomationRendererRequest['command'], {
  name: 'resource.source' | 'resource.preview' | 'resource.apply';
}>;

export async function executeDesktopResourceCommand(
  request: DesktopAutomationRendererRequest, command: ResourceCommand,
  bridge: Pick<PandaStageBridge['desktopAutomation'], 'selectResourceSource'>,
  api: Pick<PandaStageBridge['projectResourceImport'], 'preview' | 'apply'>,
  sync: (snapshot: EditorProjectSnapshot) => Promise<void>,
  canStart: () => boolean,
): Promise<DesktopAutomationResult> {
  type Failure = Extract<DesktopAutomationResult, { ok: false }>;
  const fail = (code: Failure['code'], message: string): Failure =>
    ({ ok: false, code, message });
  const fromResourceError = (code: ProjectResourceImportErrorCode | undefined, message: string) =>
    fail(code === 'PROJECT_RESOURCE_TARGET_STALE' ? 'REVISION_CONFLICT' : 'COMMAND_FAILED', message);
  const before = editorProjectStore.getSnapshot();
  const instanceId = editorProjectStore.getProjectInstanceId();
  if (!before || instanceId === null || command.session.sessionId !== request.sessionId ||
      before.project.id !== command.session.projectId || instanceId !== command.session.instanceId) {
    return fail('STALE_SESSION', 'Read the active Project session again.');
  }
  const check = (): DesktopAutomationResult | null => {
    const current = editorProjectStore.getSnapshot();
    if (!current || editorProjectStore.getProjectInstanceId() !== instanceId) return fail('STALE_SESSION', 'The target Project session changed.');
    if (current.revision !== command.expectedRevision) return fail('REVISION_CONFLICT', 'The target Project changed. Read its current revision.');
    if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', 'The cross-project request expired.');
    if (!canStart()) return fail('UNAVAILABLE', 'The editor is not ready for cross-project import.');
    return null;
  };
  const invalid = check();
  if (invalid) return invalid;
  try {
    editorProjectStore.assertProjectOperationIdle();
    await sync(before);
    const changed = check();
    if (changed) return changed;
    editorProjectStore.assertProjectOperationIdle();

    if (command.name === 'resource.source') {
      const response = await bridge.selectResourceSource({ requestId: request.requestId, projectRoot: before.projectRoot });
      const invalidAfter = check();
      if (invalidAfter) return invalidAfter;
      if (!response.ok) return fromResourceError(response.error.code, response.error.message);
      if (response.status !== 'selected') return fail('COMMAND_FAILED', 'No source Project was selected.');
      return { ok: true, data: { changed: false, revision: before.revision, sourceToken: response.sourceToken,
        sourceProjectName: response.sourceProjectName, items: response.items } };
    }

    const { sourceToken, resources, reuseDefinitions } = command;
    const reuseIdenticalAssets = command.reuseIdenticalAssets ?? false;
    if (command.name === 'resource.preview') {
      const response = await api.preview({ projectRoot: before.projectRoot, project: before.project, baseRevision: before.revision,
        openInstanceId: instanceId, sourceToken, resources, reuseIdenticalAssets, ...(reuseDefinitions ? { reuseDefinitions } : {}) });
      const invalidAfter = check();
      if (invalidAfter) return invalidAfter;
      if (!response.ok) return fromResourceError(response.error.code, response.error.message);
      const { ok: _ok, ...receipt } = response;
      void _ok;
      return { ok: true, data: { ...receipt, changed: false, revision: before.revision } };
    }

    const ids: Record<string, unknown> = {};
    let errorCode: ProjectResourceImportErrorCode | undefined;
    const result = await commitCrossProjectResourceImport({ sourceToken, resources, reuseIdenticalAssets, reuseDefinitions,
      continueSource: true, api: {
        apply: async input => {
          const response = await api.apply(input);
          if (response.ok) Object.assign(ids, {
            importedAssetIds: response.importedAssets.map(({ id }) => id), reusedAssetIds: response.reusedAssetIds,
            importedCharacterIds: response.importedCharacters.map(({ id }) => id), reusedCharacterIds: response.reusedCharacterIds ?? [],
            importedAnimationIds: response.importedAnimations.map(({ id }) => id), reusedAnimationIds: response.reusedAnimationIds ?? [],
            ...(response.importedAnimationSegmentIds?.length ? { importedAnimationSegmentIds: response.importedAnimationSegmentIds } : {}),
            ...(response.importedActions?.length ? { importedActions: response.importedActions } : {}),
            ...(response.importedMotionPresetIds?.length ? { importedMotionPresetIds: response.importedMotionPresetIds } : {}),
            ...(response.importedActionRecipeIds?.length ? { importedActionRecipeIds: response.importedActionRecipeIds } : {}),
            ...(response.wholeShotResults?.length ? { wholeShotResults: response.wholeShotResults } : {}),
            ...(response.shotTemplateResults?.length ? { shotTemplateResults: response.shotTemplateResults } : {}),
            ...(response.importedShotTemplateIds?.length ? { importedShotTemplateIds: response.importedShotTemplateIds } : {}),
          });
          else errorCode = response.error.code;
          return response;
        },
      } });
    if (!result.ok) return {
      ...fromResourceError(errorCode, result.message),
      ...(result.recovery ? { recovery: result.recovery } : {}),
      ...(result.outcomeUnknown !== undefined ? { outcomeUnknown: result.outcomeUnknown } : {}),
    };
    const after = editorProjectStore.getSnapshot()!;
    const { ok: _ok, ...receipt } = result;
    void _ok;
    return { ok: true, data: { ...receipt, ...ids, changed: after.revision !== before.revision,
      revision: after.revision, dirty: after.dirty } };
  } catch {
    return fail('COMMAND_FAILED', 'Cross-project operation did not return a result. Check the active Project before retrying.');
  }
}
