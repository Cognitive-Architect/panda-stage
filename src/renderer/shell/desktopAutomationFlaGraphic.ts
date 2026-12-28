import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { commitFlaGraphicInstanceWithLease, FlaGraphicImportError } from '../features/fla-import/fla-graphic-instance-import';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'fla.graphic.import' }>;

export async function executeDesktopFlaGraphic(
  request: DesktopAutomationRendererRequest, command: Command,
  api: Pick<PandaStageBridge['fla'], 'commitGraphicInstance'>,
  sync: (snapshot: EditorProjectSnapshot) => Promise<void>, canStart: () => boolean,
): Promise<DesktopAutomationResult> {
  const snapshot = editorProjectStore.getSnapshot();
  const { session, shotId } = command;
  if (!snapshot || request.sessionId !== session.sessionId || snapshot.project.id !== session.projectId ||
      editorProjectStore.getProjectInstanceId() !== session.instanceId) {
    return { ok: false, code: 'STALE_SESSION', message: 'The target Project session is no longer active.' };
  }
  if (snapshot.revision !== command.expectedRevision) return { ok: false, code: 'REVISION_CONFLICT', message: 'The target Project changed.' };
  if ((command.startTimeMs !== undefined || command.placement) && !shotId) return { ok: false, code: 'INVALID_REQUEST', message: 'Specify a shot for a Graphic position or start time.' };
  if (command.placement?.recoverOnly && snapshot.dirty) return { ok: false, code: 'UNAVAILABLE', outcomeUnknown: true, message: 'Save or reopen the intended Project before checking this placement. No import started.' };
  if (!canStart() || Date.now() >= request.deadlineMs) return { ok: false, code: 'UNAVAILABLE', message: 'The editor is not ready for this Graphic import.' };
  try {
    const response = await commitFlaGraphicInstanceWithLease({
      store: editorProjectStore, snapshot, openInstanceId: session.instanceId, preview: command.plan, unitId: command.plan.unitId,
      ...(shotId ? { shotId, placement: command.placement } : {}), startTimeMs: command.startTimeMs ?? 0, commandLabel: '导入 FLA 对象',
      staleSnapshotMessage: 'The target Project changed.', mismatchedSessionMessage: 'The Graphic import returned a different Project session.',
      beforeCommit: async current => {
        await sync(current);
        if (editorProjectStore.getProjectInstanceId() !== session.instanceId || !canStart() || Date.now() >= request.deadlineMs) {
          throw new Error('The editor changed or the request expired before Graphic import.');
        }
      },
      commitGraphicInstance: value => api.commitGraphicInstance(value),
    });
    return { ok: true, data: { changed: response.projectChanged, animationId: response.animationId, layerId: response.layerId,
      savedRevision: response.savedRevision, ...(!response.projectChanged && command.placement?.requestedLayerId ? { recovered: true } : {}), editorSynced: true } };
  } catch (error) {
    if (error instanceof FlaGraphicImportError) {
      if (error.code === 'OUTCOME_UNKNOWN' || error.code === 'ROLLBACK_FAILED') return {
        ok: false, code: 'COMMAND_FAILED', message: error.message,
        ...(error.code === 'OUTCOME_UNKNOWN' ? { outcomeUnknown: true } : {}),
        recovery: { reason: error.code === 'ROLLBACK_FAILED' ? 'rollback' : 'unknown' },
      };
      if (command.placement?.recoverOnly) return { ok: false, code: 'COMMAND_FAILED', message: error.message, outcomeUnknown: true, recovery: { reason: 'unknown' } };
      return { ok: false, code: error.code === 'STALE_PROJECT_REVISION' ? 'REVISION_CONFLICT'
        : error.code === 'STALE_PLAN' || error.code === 'SHOT_NOT_FOUND' ? 'NOT_FOUND' : 'COMMAND_FAILED', message: error.message };
    }
    return { ok: false, code: 'UNAVAILABLE', message: 'The editor could not prepare this Project for Graphic import.' };
  }
}
