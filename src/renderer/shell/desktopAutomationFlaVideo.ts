import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { importFlaEmbeddedVideoToEditor } from '../features/fla-import/importFlaEmbeddedVideo';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'fla.video.import' }>;

export async function executeDesktopFlaVideo(
  request: DesktopAutomationRendererRequest, command: Command,
  api: Pick<PandaStageBridge['fla'], 'importVideo'>,
  sync: (snapshot: EditorProjectSnapshot) => Promise<void>, canStart: () => boolean,
): Promise<DesktopAutomationResult> {
  const before = editorProjectStore.getSnapshot();
  const { session, expectedRevision, videoName, shotId, playbackMode, startTimeMs, trimStartMs, trimEndMs, heldFrameIndex, includeAudio, x, y } = command;
  if (!before || session.sessionId !== request.sessionId || session.projectId !== before.project.id ||
      editorProjectStore.getProjectInstanceId() !== session.instanceId) {
    return { ok: false, code: 'STALE_SESSION', message: 'The active Project session changed.' };
  }
  if (before.revision !== expectedRevision) return { ok: false, code: 'REVISION_CONFLICT', message: 'The target Project changed.' };
  if (!before.project.shots.some(shot => shot.id === shotId)) {
    return { ok: false, code: 'NOT_FOUND', message: 'The target Shot does not exist.' };
  }
  const sessionId = request.flaVideoSessionId;
  if (!sessionId) return { ok: false, code: 'NOT_FOUND', message: 'The live FLA video inspection is required.' };
  const canCommit = () => canStart() && Date.now() < request.deadlineMs;
  if (!canCommit()) return { ok: false, code: 'UNAVAILABLE', message: 'The editor is not ready for video import.' };
  let dispatched = false;
  try {
    const result = await importFlaEmbeddedVideoToEditor({
      sessionId, videoName, shotId, canCommit,
      ...(playbackMode !== undefined ? { playbackMode } : {}),
      ...(startTimeMs !== undefined ? { startTimeMs } : {}),
      ...(trimStartMs !== undefined ? { trimStartMs } : {}),
      ...(trimEndMs !== undefined ? { trimEndMs } : {}),
      ...(heldFrameIndex !== undefined ? { heldFrameIndex } : {}),
      ...(includeAudio !== undefined ? { includeAudio } : {}),
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      syncAutosave: async snapshot => { await sync(snapshot); return { ok: true }; },
      importVideo: value => { dispatched = true; return api.importVideo(value); },
      selectLayer: () => undefined,
    });
    if (!result.ok) {
      const { code, message, residualPaths } = result.error;
      if (residualPaths?.length) return { ok: false, code: 'COMMAND_FAILED', message,
        recovery: { reason: 'rollback', residualPaths } };
      return { ok: false, code: code === 'STALE_PROJECT_REVISION' ? 'REVISION_CONFLICT' : code === 'SESSION_NOT_FOUND'
        ? 'NOT_FOUND' : code === 'INVALID_REQUEST' ? 'INVALID_REQUEST' : 'COMMAND_FAILED', message };
    }
    return { ok: true, data: { videoAssetId: result.videoAsset.id, layerId: result.layer.id,
      audioAssetId: result.audioAsset?.id ?? null, audioClipIds: result.audioClipIds ?? (result.audioClipId ? [result.audioClipId] : []),
      reusedVideoAsset: result.reusedVideoAsset, savedRevision: result.savedRevision, editorSynced: true,
      diagnostics: result.diagnostics ?? [] } };
  } catch {
    return dispatched ? { ok: false, code: 'COMMAND_FAILED', outcomeUnknown: true, recovery: { reason: 'unknown' },
      message: 'Video import could not be confirmed. Check the saved Project before retrying.' }
      : { ok: false, code: 'UNAVAILABLE', message: 'The editor could not prepare the current Project for video import.' };
  }
}
