import { scanAssetReferences } from '../../domain';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { applyAssetDeleteResponse } from '../features/assets/applyAssetDeleteResponse';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';

type AssetDeleteCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'asset.delete' }>;
type Failure = Extract<DesktopAutomationResult, { ok: false }>;
const fail = (code: Failure['code'], message: string): Failure => ({ ok: false, code, message });

export async function executeDesktopAssetDelete(
  request: DesktopAutomationRendererRequest, command: AssetDeleteCommand,
  api: Pick<PandaStageBridge['assets'], 'delete'>, sync: (snapshot: EditorProjectSnapshot) => Promise<void>,
  canStart: () => boolean,
): Promise<DesktopAutomationResult> {
  const store = editorProjectStore;
  const before = store.getSnapshot();
  const { assetId, session, expectedRevision } = command;
  if (!before || session.sessionId !== request.sessionId || session.projectId !== before.project.id ||
      session.instanceId !== store.getProjectInstanceId()) {
    return fail('STALE_SESSION', 'Read the active Project session again.');
  }
  const preflight = (): Failure | undefined => {
    if (session.instanceId !== store.getProjectInstanceId()) return fail('STALE_SESSION', 'The active Project changed.');
    if (before.revision !== expectedRevision || store.getSnapshot() !== before) {
      return fail('REVISION_CONFLICT', 'The Project changed. Check the exact asset references again.');
    }
    if (Date.now() >= request.deadlineMs) return fail('TIMEOUT', 'The asset deletion request expired before dispatch.');
    if (!canStart()) return fail('UNAVAILABLE', 'The editor is not ready to delete an asset.');
    return undefined;
  };
  const invalid = preflight();
  if (invalid) return invalid;
  if (!before.project.assets.some(asset => asset.id === assetId)) return fail('NOT_FOUND', 'This asset does not exist.');
  const referenceCount = scanAssetReferences(before.project, assetId).length;
  if (referenceCount) return fail('COMMAND_FAILED', `This asset is still referenced (${referenceCount}). Query asset-references before retrying.`);
  let release: (() => void) | undefined;
  let dispatched = false;
  try {
    store.assertProjectOperationIdle();
    await sync(before);
    const afterSync = preflight();
    if (afterSync) return afterSync;
    release = store.beginAssetDelete(assetId);
    dispatched = true;
    const response = await api.delete({ projectRoot: before.projectRoot, project: before.project, baseRevision: expectedRevision, assetId });
    if (!response.ok) {
      const { code, message, residualPaths } = response.error;
      return {
        ...fail(code === 'ASSET_DELETE_STALE_REVISION' ? 'REVISION_CONFLICT' : 'COMMAND_FAILED', message),
        ...(code === 'ASSET_DELETE_ROLLBACK_FAILED' ? { recovery: { reason: 'rollback', residualPaths: residualPaths ?? [] } } : {}),
      };
    }
    if (response.deletedAssetId !== assetId || response.baseRevision !== expectedRevision) {
      throw new Error('The deletion receipt does not match the requested asset.');
    }
    // Main already committed. Always settle its receipt for the original live editor,
    // even if automation was paused or a new gesture began while the IPC was pending.
    let after = null;
    if (session.instanceId === store.getProjectInstanceId()) {
      try {
        applyAssetDeleteResponse(response, store);
        after = store.getSnapshot();
      } catch {
        // The disk receipt is authoritative even if this editor needs reopening.
      }
    }
    return { ok: true, data: {
      changed: true, command: command.name, deletedAssetId: response.deletedAssetId, savedRevision: response.savedRevision,
      editorSynced: after !== null, cleanupResidualPaths: response.cleanupResidualPaths,
      ...(after ? { revision: after.revision, dirty: after.dirty } : {}),
    } };
  } catch {
    return dispatched ? { ...fail('COMMAND_FAILED', 'Deletion could not be confirmed in the editor. Check the saved Project before retrying.'),
      outcomeUnknown: true } : fail('UNAVAILABLE', 'The asset deletion could not start; check the active Project.');
  } finally {
    release?.();
  }
}
