import { applyFlaFrameSequenceCommitResponse } from '../features/assets/applyFlaFrameSequenceCommitResponse';
import { applyFlaStaticSnapshotCommitResponse } from '../features/assets/applyFlaStaticSnapshotCommitResponse';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { applyAssetImportResponse } from '../features/assets/applyAssetImportResponse';
import { applyFlaAssetCommitResponse } from '../features/assets/applyFlaAssetCommitResponse';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';

type FlaCommand<Name extends 'fla.raster.import' | 'fla.sound.import' | 'fla.snapshot.import' | 'fla.sequence.import'> =
  Extract<DesktopAutomationRendererRequest['command'], { name: Name }>;
type Sync = (snapshot: EditorProjectSnapshot) => Promise<void>;

const fail = (code: Extract<DesktopAutomationResult, { ok: false }>['code'], message: string): DesktopAutomationResult =>
  ({ ok: false, code, message });
const uncertainSoundCommit = (): DesktopAutomationResult => ({
  ok: false, code: 'COMMAND_FAILED', message: 'FLA sound import could not be confirmed. Check the Project before retrying.',
  outcomeUnknown: true, recovery: { reason: 'unknown' },
});

async function executeGuardedFlaImport(
  request: DesktopAutomationRendererRequest,
  command: FlaCommand<'fla.raster.import' | 'fla.sound.import' | 'fla.snapshot.import' | 'fla.sequence.import'>,
  sync: Sync,
  canStart: () => boolean,
  commit: (before: EditorProjectSnapshot, lease: ReturnType<typeof editorProjectStore.acquireProjectOperationLease>) => Promise<DesktopAutomationResult>,
): Promise<DesktopAutomationResult> {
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
  if ((command.name === 'fla.sequence.import' || command.name === 'fla.snapshot.import') && command.placement?.recoverOnly && before.dirty) {
    return fail('UNAVAILABLE', 'Save or reopen the intended Project before checking this placement. No import started.');
  }
  let lease: ReturnType<typeof editorProjectStore.acquireProjectOperationLease> | undefined;
  let started = false;
  try {
    await sync(before);
    const changed = check();
    if (changed) return changed;
    lease = editorProjectStore.acquireProjectOperationLease({
      projectRoot: before.projectRoot, projectId: before.project.id, revision: before.revision, openInstanceId: instanceId,
    });
    started = true;
    return await commit(before, lease);
  } catch {
    if (command.name === 'fla.sequence.import') return started ? uncertainSequenceCommit()
      : fail('UNAVAILABLE', 'The editor could not synchronize the Project before frame sequence import.');
    if (command.name === 'fla.snapshot.import') return started ? uncertainSnapshotCommit()
      : fail('UNAVAILABLE', 'The editor could not synchronize the Project before snapshot import.');
    if (command.name === 'fla.sound.import') return started ? uncertainSoundCommit()
      : fail('UNAVAILABLE', 'The editor could not synchronize this Project before FLA sound import.');
    if (request.productionMediaImport && started) return { ok: false, code: 'COMMAND_FAILED', outcomeUnknown: true,
      message: 'FLA import result could not be confirmed. Check the current Project before retrying.' };
    return fail('COMMAND_FAILED', 'FLA import result could not be confirmed. Check the current Project before retrying.');
  } finally {
    if (lease) editorProjectStore.releaseProjectOperationLease(lease);
  }
}

export function executeDesktopFlaRaster(
  request: DesktopAutomationRendererRequest,
  command: FlaCommand<'fla.raster.import'>,
  api: Pick<PandaStageBridge['fla'], 'commitSelected'>,
  sync: Sync,
  canStart: () => boolean,
): Promise<DesktopAutomationResult> {
  return executeGuardedFlaImport(request, command, sync, canStart, async (before, lease) => {
    const response = await api.commitSelected({
      format: 'fla-raster-commit', version: 1, projectRoot: before.projectRoot, project: before.project, baseRevision: before.revision,
      sessionId: command.inspectionSessionId, source: { basename: command.sourceLabel, sha256: command.sourceSha256 },
      selectedMediaIds: command.mediaIds, selectedCount: command.mediaIds.length, confirmed: true,
    });
    if (!response.ok) {
      if (request.productionMediaImport && (response.error.code === 'ROLLBACK_FAILED' || response.error.residualPaths?.length)) {
        return { ok: false, code: 'COMMAND_FAILED', outcomeUnknown: true, message: response.error.message,
          recovery: { reason: 'rollback', residualPaths: response.error.residualPaths } };
      }
      return fail(response.error.code === 'STALE_PROJECT_REVISION' ? 'REVISION_CONFLICT'
        : response.error.code === 'SESSION_NOT_FOUND' ? 'NOT_FOUND' : 'COMMAND_FAILED', response.error.message);
    }
    if (response.status !== 'completed') return fail('COMMAND_FAILED', 'FLA raster import was cancelled.');
    let applied = true;
    if (request.productionMediaImport) {
      if (response.projectChanged) editorProjectStore.acceptSavedProjectCommand(
        lease, response.project, response.savedRevision, '导入 FLA 位图');
    } else {
      applied = applyFlaAssetCommitResponse(response, editorProjectStore).applied;
    }
    const after = editorProjectStore.getSnapshot();
    return { ok: true, data: { changed: response.projectChanged, savedRevision: response.savedRevision,
      revision: after?.revision ?? null, dirty: after?.dirty ?? null, editorSynced: !response.projectChanged || applied,
      allSucceeded: !response.projectChanged || applied, summary: response.summary,
      results: response.results.map(({ mediaId, sourceName, status, asset, message }) => ({
        mediaId, sourceName, status, assetId: asset.id, message,
      })) } };
  });
}

export function executeDesktopFlaSound(
  request: DesktopAutomationRendererRequest,
  command: FlaCommand<'fla.sound.import'>,
  api: Pick<PandaStageBridge['fla'], 'importSound'>,
  sync: Sync,
  canStart: () => boolean,
): Promise<DesktopAutomationResult> {
  return executeGuardedFlaImport(request, command, sync, canStart, async before => {
    const response = await api.importSound({
      sessionId: command.inspectionSessionId, soundId: command.soundId,
      projectRoot: before.projectRoot, project: before.project, baseRevision: before.revision,
    });
    if (!response.ok) {
      const { code, message, residualPaths } = response.error;
      if (code === 'ASSET_IMPORT_ROLLBACK_FAILED' || residualPaths?.length) {
        return { ok: false, code: 'COMMAND_FAILED', message,
          recovery: { reason: 'rollback', ...(residualPaths?.length ? { residualPaths } : {}) } };
      }
      return fail(code === 'ASSET_IMPORT_STALE_REVISION' ? 'REVISION_CONFLICT' : 'COMMAND_FAILED', message);
    }
    if (response.status !== 'completed') return fail('COMMAND_FAILED', 'FLA sound import was cancelled.');
    if (editorProjectStore.getProjectInstanceId() !== command.session.instanceId) return uncertainSoundCommit();
    applyAssetImportResponse(response, editorProjectStore);
    const after = editorProjectStore.getSnapshot();
    const results = response.results.map(({ sourceName, status, asset, duplicateOfAssetId, code, message }) => ({
      soundId: command.soundId, sourceName, status, assetId: asset?.id ?? duplicateOfAssetId, code, message,
    }));
    return { ok: true, data: { changed: response.projectChanged, savedRevision: response.savedRevision,
      revision: after?.revision ?? null, dirty: after?.dirty ?? null, editorSynced: true,
      allSucceeded: results.every(({ status, assetId }) => Boolean(assetId) && (status === 'imported' || status === 'duplicate')),
      results } };
  });
}

function uncertainSnapshotCommit(): DesktopAutomationResult {
  return { ok: false, code: 'COMMAND_FAILED', message: 'FLA snapshot import could not be confirmed. Check the saved Project before retrying.',
    outcomeUnknown: true, recovery: { reason: 'unknown' } };
}

export function executeDesktopFlaSnapshot(
  request: DesktopAutomationRendererRequest,
  command: FlaCommand<'fla.snapshot.import'>,
  api: Pick<PandaStageBridge['fla'], 'staticSnapshotCommit'>,
  sync: Sync,
  canStart: () => boolean,
): Promise<DesktopAutomationResult> {
  return executeGuardedFlaImport(request, command, sync, canStart, async (before, lease) => {
    if (command.snapshot.target.selectedFrameIndex === undefined) return fail('INVALID_REQUEST', 'An exact previewed source frame is required.');
    const response = await api.staticSnapshotCommit({
      ...command.snapshot, format: 'fla-static-snapshot-commit', version: 1, projectRoot: before.projectRoot,
      project: before.project, baseRevision: before.revision, confirmed: true,
      sessionId: command.inspectionSessionId, confirmedPreviewRequestId: command.previewId,
      ...(command.placement ? { placement: command.placement } : {}),
    });
    if (!response.ok) {
      const { code, residualPaths, message } = response.error;
      if (code === 'ROLLBACK_FAILED' || code === 'JOURNAL_RECOVERY_FAILED' || residualPaths?.length) return {
        ok: false, code: 'COMMAND_FAILED', message,
        recovery: { reason: 'rollback', ...(residualPaths?.length ? { residualPaths } : {}) },
      };
      if (command.placement?.recoverOnly) return { ok: false, code: 'COMMAND_FAILED', message, outcomeUnknown: true, recovery: { reason: 'unknown' } };
      return fail(code === 'STALE_PROJECT_REVISION' ? 'REVISION_CONFLICT'
        : code === 'SESSION_NOT_FOUND' || code === 'STALE_PREVIEW' ? 'NOT_FOUND' : 'COMMAND_FAILED', message);
    }
    const sameInstance = editorProjectStore.getProjectInstanceId() === command.session.instanceId;
    if (response.placement) {
      if (!sameInstance || editorProjectStore.getSnapshot()?.revision !== response.baseRevision) return uncertainSnapshotCommit();
      if (response.projectChanged) editorProjectStore.acceptSavedProjectCommand(lease, response.project, response.savedRevision, '放入 FLA 静帧');
    }
    const editorSynced = sameInstance && (Boolean(response.placement) || !response.projectChanged ||
      applyFlaStaticSnapshotCommitResponse(response, editorProjectStore).applied);
    return { ok: true, data: { changed: response.projectChanged, editorSynced, savedRevision: response.savedRevision,
      revision: sameInstance ? editorProjectStore.getSnapshot()?.revision ?? null : null,
      ...response.placement,
      ...(!response.projectChanged && response.placement ? { recovered: true } : {}),
      assetId: response.result.assetId, status: response.result.status, targetFileName: response.result.targetFileName } };
  });
}

function uncertainSequenceCommit(): DesktopAutomationResult {
  return { ok: false, code: 'COMMAND_FAILED', message: 'FLA frame sequence import could not be confirmed. Check the saved Project before retrying.',
    outcomeUnknown: true, recovery: { reason: 'unknown' } };
}

export function executeDesktopFlaSequence(
  request: DesktopAutomationRendererRequest,
  command: FlaCommand<'fla.sequence.import'>,
  api: Pick<PandaStageBridge['fla'], 'frameSequenceCommit'>,
  sync: Sync,
  canStart: () => boolean,
): Promise<DesktopAutomationResult> {
  const manifest = request.flaSequence;
  if (!manifest || manifest.sequence.requestId !== command.sequenceId) {
    return Promise.resolve(fail('NOT_FOUND', 'A verified sequence from the desktop session is required.'));
  }
  return executeGuardedFlaImport(request, command, sync, canStart, async (before, lease) => {
    const response = await api.frameSequenceCommit({
      ...manifest, format: 'fla-frame-sequence-commit', version: 1, projectRoot: before.projectRoot,
      project: before.project, baseRevision: before.revision, confirmed: true,
      confirmedSequenceRequestId: command.sequenceId, importAsAnimation: command.mode === 'animation',
      ...(command.placement ? { placement: command.placement } : {}),
      ...(command.animationName !== undefined ? { animationName: command.animationName } : {}),
    });
    if (!response.ok) {
      const { code, residualPaths, message } = response.error;
      if (code === 'ROLLBACK_FAILED' || code === 'JOURNAL_RECOVERY_FAILED' || residualPaths?.length) return {
        ok: false, code: 'COMMAND_FAILED', message,
        recovery: { reason: 'rollback', ...(residualPaths?.length ? { residualPaths } : {}) },
      };
      if (command.placement?.recoverOnly) return { ok: false, code: 'COMMAND_FAILED', message, outcomeUnknown: true, recovery: { reason: 'unknown' } };
      return fail(code === 'STALE_PROJECT_REVISION' ? 'REVISION_CONFLICT'
        : code === 'SESSION_NOT_FOUND' || code === 'STALE_SEQUENCE' ? 'NOT_FOUND' : 'COMMAND_FAILED', message);
    }
    if (editorProjectStore.getProjectInstanceId() !== command.session.instanceId ||
        editorProjectStore.getSnapshot()?.revision !== response.baseRevision) return uncertainSequenceCommit();
    if (response.placement && response.projectChanged) {
      editorProjectStore.acceptSavedProjectCommand(lease, response.project, response.savedRevision, '放入 FLA 逐帧动画');
    } else if (response.projectChanged) applyFlaFrameSequenceCommitResponse(response, editorProjectStore);
    const priorIds = new Set(before.project.animations.map(animation => animation.id));
    const recoveredLayer = response.placement && !response.projectChanged ? response.project.shots.find(s => s.id === response.placement?.shotId)?.layers.find(l => l.id === response.placement?.layerId) : undefined;
    const animationId = recoveredLayer?.source.kind === 'animation' ? recoveredLayer.source.animationId : command.mode === 'animation'
      ? response.project.animations.find(animation => !priorIds.has(animation.id))?.id : undefined;
    return { ok: true, data: { changed: response.projectChanged, savedRevision: response.savedRevision,
      editorSynced: editorProjectStore.getSnapshot()?.revision === response.savedRevision,
      ...response.placement, ...(!response.projectChanged && response.placement ? { recovered: true } : {}), ...(animationId ? { animationId } : {}), summary: response.result.summary,
      frames: response.result.items.map(({ frameIndex, assetId, status }) => ({ frameIndex, assetId, status })),
    } };
  });
}
