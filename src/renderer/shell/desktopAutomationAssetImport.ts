import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { applyAssetImportResponse } from '../features/assets/applyAssetImportResponse';
import { editorProjectStore, type EditorProjectOperationLease, type EditorProjectSnapshot } from '../stores/EditorProjectStore';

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
  let lease: EditorProjectOperationLease | undefined;
  const sequence = command.imageSequence ?? command.videoFrames;
  const still = command.videoFrames?.mode === 'still';
  const withAudio = command.videoFrames?.mode !== 'still' && command.videoFrames?.withAudio;
  if (request.productionMediaImport || sequence || command.videoAudio) {
    try {
      lease = editorProjectStore.acquireProjectOperationLease({
        projectRoot: before.projectRoot, projectId: before.project.id, revision: before.revision, openInstanceId: instanceId,
      });
    } catch { return fail('UNAVAILABLE', 'The editor did not grant the media import lease.'); }
  }
  try {
    const response = await bridge.importAssets({ requestId: request.requestId, projectRoot: before.projectRoot });
    if (!response.ok) return { ok: false,
      code: response.error.code === 'ASSET_IMPORT_STALE_REVISION' ? 'REVISION_CONFLICT' : 'COMMAND_FAILED',
      message: response.error.message, ...(response.error.code === 'ASSET_IMPORT_ROLLBACK_FAILED' ? { outcomeUnknown: true } : {}) };

    if (response.status === 'cancelled') return fail('COMMAND_FAILED', 'The import was cancelled.');
    let editorSynced = editorProjectStore.getProjectInstanceId() === instanceId;
    if (editorSynced) {
      try {
        if (lease && response.projectChanged) {
          editorProjectStore.acceptSavedProjectCommand(lease, response.project, response.savedRevision,
            withAudio ? '导入逐帧画面和原声' : command.videoAudio ? '提取视频原声' : still ? '导入选段画面' : command.videoFrames ? '导入逐帧动画'
              : command.imageSequence ? '导入图片序列' : '导入制作素材');
        } else if (!lease) applyAssetImportResponse(response, editorProjectStore);
      } catch { editorSynced = false; }
    }
    const after = editorSynced ? editorProjectStore.getSnapshot() : null;
    const results = response.results.map(result => ({
      sourceName: result.sourceName, status: result.status, assetId: result.asset?.id ?? result.duplicateOfAssetId,
      assetKind: after?.project.assets.find(asset => asset.id === (result.asset?.id ?? result.duplicateOfAssetId))?.kind,
      code: result.code, message: result.message,
    }));
    const animation = !still && sequence && response.projectChanged ? response.project.animations.at(-1) : undefined;
    const audioTarget = withAudio ? sequence?.placement?.shotId : command.videoAudio?.placement?.shotId;
    const previousAudio = before.project.shots.find(shot => shot.id === audioTarget)?.audioClips;
    const clip = audioTarget && response.project.shots.find(shot => shot.id === audioTarget)?.audioClips
      .find(row => row.assetId === results.at(-1)?.assetId && !previousAudio?.some(old => old.id === row.id));
    const previousLayers = before.project.shots.find(shot => shot.id === sequence?.placement?.shotId)?.layers;
    const layer = sequence?.placement && response.project.shots.find(shot => shot.id === sequence.placement?.shotId)?.layers
      .find(row => !previousLayers?.some(old => old.id === row.id) && (still
        ? row.source.kind === 'asset' && row.source.assetId === results[0]?.assetId
        : row.source.kind === 'animation' && row.source.animationId === animation?.id));
    return { ok: true, data: { changed: response.projectChanged, savedRevision: response.savedRevision,
      ...(animation ? { animationId: animation.id, durationMs: animation.durationMs, frameCount: animation.frames.length } : {}),
      ...(layer ? { layerId: layer.id } : {}),
      ...(clip ? { audioClipId: clip.id, durationMs: clip.endMs - clip.startMs } : {}),
      revision: after?.revision ?? null, dirty: after?.dirty ?? null, editorSynced,
      allSucceeded: editorSynced && results.every(({ status }) => status === 'imported' || status === 'duplicate'), results } };
  } catch {
    return { ok: false, code: 'COMMAND_FAILED', outcomeUnknown: true,
      message: 'Asset import result could not be confirmed. Check the Project before retrying.' };
  } finally {
    if (lease) editorProjectStore.releaseProjectOperationLease(lease);
  }
}
