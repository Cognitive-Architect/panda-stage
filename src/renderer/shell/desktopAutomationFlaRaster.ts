import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { applyFlaAssetCommitResponse } from '../features/assets/applyFlaAssetCommitResponse';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';

export async function executeDesktopFlaRaster(
  request: DesktopAutomationRendererRequest,
  command: Extract<DesktopAutomationRendererRequest['command'], { name: 'fla.raster.import' }>,
  api: Pick<PandaStageBridge['fla'], 'commitSelected'>,
  sync: (snapshot: EditorProjectSnapshot) => Promise<void>,
  canStart: () => boolean,
): Promise<DesktopAutomationResult> {
  const fail = (code: Extract<DesktopAutomationResult, { ok: false }>['code'], message: string): DesktopAutomationResult =>
    ({ ok: false, code, message });
  const before = editorProjectStore.getSnapshot();
  const instanceId = editorProjectStore.getProjectInstanceId();
  if (!before || instanceId === null || command.session.sessionId !== request.sessionId ||
      command.session.projectId !== before.project.id || command.session.instanceId !== instanceId) {
    return fail('STALE_SESSION', 'Read the active Project session again.');
  }
  const check = (): DesktopAutomationResult | null => {
    if (editorProjectStore.getProjectInstanceId() !== instanceId) return fail('STALE_SESSION', 'The target Project session changed.');
    if (editorProjectStore.getSnapshot()?.revision !== command.expectedRevision) return fail('REVISION_CONFLICT', 'The target Project changed.');
    if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', 'The FLA import request expired before starting.');
    return canStart() ? null : fail('UNAVAILABLE', 'The editor is not ready for FLA import.');
  };
  const invalid = check();
  if (invalid) return invalid;
  let lease: ReturnType<typeof editorProjectStore.acquireProjectOperationLease> | undefined;
  try {
    await sync(before);
    const changed = check();
    if (changed) return changed;
    lease = editorProjectStore.acquireProjectOperationLease({
      projectRoot: before.projectRoot, projectId: before.project.id, revision: before.revision, openInstanceId: instanceId,
    });
    const response = await api.commitSelected({
      format: 'fla-raster-commit', version: 1, projectRoot: before.projectRoot, project: before.project, baseRevision: before.revision,
      sessionId: command.inspectionSessionId, source: { basename: command.sourceLabel, sha256: command.sourceSha256 },
      selectedMediaIds: command.mediaIds, selectedCount: command.mediaIds.length, confirmed: true,
    });
    if (!response.ok) return fail(response.error.code === 'STALE_PROJECT_REVISION' ? 'REVISION_CONFLICT'
      : response.error.code === 'SESSION_NOT_FOUND' ? 'NOT_FOUND' : 'COMMAND_FAILED', response.error.message);
    if (response.status !== 'completed') return fail('COMMAND_FAILED', 'FLA raster import was cancelled.');
    const receipt = applyFlaAssetCommitResponse(response, editorProjectStore);
    const after = editorProjectStore.getSnapshot();
    return { ok: true, data: { changed: response.projectChanged, savedRevision: response.savedRevision,
      revision: after?.revision ?? null, dirty: after?.dirty ?? null, editorSynced: !response.projectChanged || receipt.applied,
      allSucceeded: !response.projectChanged || receipt.applied, summary: response.summary,
      results: response.results.map(({ mediaId, sourceName, status, asset, message }) => ({
        mediaId, sourceName, status, assetId: asset.id, message,
      })) } };
  } catch {
    return fail('COMMAND_FAILED', 'FLA import result could not be confirmed. Check the current Project before retrying.');
  } finally {
    if (lease) editorProjectStore.releaseProjectOperationLease(lease);
  }
}
