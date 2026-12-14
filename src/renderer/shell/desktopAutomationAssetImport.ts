import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { applyAssetImportResponse } from '../features/assets/applyAssetImportResponse';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';

export async function executeDesktopAssetImport(
  request: DesktopAutomationRendererRequest,
  command: Extract<DesktopAutomationRendererRequest['command'], { name: 'asset.import' }>,
  bridge: Pick<PandaStageBridge['desktopAutomation'], 'importAssets'>,
  synchronize: (snapshot: EditorProjectSnapshot) => Promise<void>,
  canStart: () => boolean,
): Promise<DesktopAutomationResult> {
  const fail = (code: Extract<DesktopAutomationResult, { ok: false }>['code'], message: string): DesktopAutomationResult =>
    ({ ok: false, code, message });
  const before = editorProjectStore.getSnapshot();
  const instanceId = editorProjectStore.getProjectInstanceId();
  if (!before || instanceId !== command.session.instanceId || before.project.id !== command.session.projectId ||
    command.session.sessionId !== request.sessionId) return fail('STALE_SESSION', 'Read the active Project session again.');
  if (before.revision !== command.expectedRevision) return fail('REVISION_CONFLICT', 'Read the current Project revision again.');
  const expired = () => Date.now() >= request.deadlineMs;
  if (expired()) return fail('TIMEOUT', 'Asset import did not start before the request expired.');
  if (!canStart()) return fail('UNAVAILABLE', 'The editor is not ready for asset import.');
  try {
    editorProjectStore.assertProjectOperationIdle();
    await synchronize(before);
    if (expired()) return fail('TIMEOUT', 'Asset import did not start before the request expired.');
    if (!canStart()) return fail('UNAVAILABLE', 'The editor did not authorize starting this import.');
    if (editorProjectStore.getProjectInstanceId() !== instanceId) return fail('STALE_SESSION', 'The active Project session changed.');
    if (editorProjectStore.getSnapshot()?.revision !== before.revision) return fail('REVISION_CONFLICT', 'The Project changed before import started.');
    editorProjectStore.assertProjectOperationIdle();
  } catch {
    return fail('UNAVAILABLE', 'The editor could not synchronize this Project before import.');
  }
  try {
    const response = await bridge.importAssets({ requestId: request.requestId, projectRoot: before.projectRoot });
    if (!response.ok) return fail(response.error.code === 'ASSET_IMPORT_STALE_REVISION' ? 'REVISION_CONFLICT' : 'COMMAND_FAILED', response.error.message);
    if (response.status === 'cancelled') return fail('COMMAND_FAILED', 'The import was cancelled.');
    let editorSynced = editorProjectStore.getProjectInstanceId() === instanceId;
    if (editorSynced) {
      try { applyAssetImportResponse(response, editorProjectStore); } catch { editorSynced = false; }
    }
    const after = editorSynced ? editorProjectStore.getSnapshot() : null;
    const results = response.results.map(result => ({
      sourceName: result.sourceName, status: result.status, assetId: result.asset?.id ?? result.duplicateOfAssetId,
      code: result.code, message: result.message,
    }));
    return { ok: true, data: { changed: response.projectChanged, savedRevision: response.savedRevision,
      revision: after?.revision ?? null, dirty: after?.dirty ?? null, editorSynced,
      allSucceeded: editorSynced && results.every(({ status }) => status === 'imported' || status === 'duplicate'), results } };
  } catch {
    return fail('COMMAND_FAILED', 'Asset import result could not be confirmed. Check the Project before retrying.');
  }
}
