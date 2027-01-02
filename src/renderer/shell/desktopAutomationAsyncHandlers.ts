import type { Project } from '../../domain';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { RetainedRehearsalPreview } from '../../shared/desktop-automation-rehearsal-api';
import type { EditorialPreviewGeometry, GenesisScriptActions } from '../features/shots/GenesisScriptContext';
import { verifyCreativeIntentAudio } from '../features/timeline/verifyCreativeIntentAudio';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { readArtworkGrips } from './artworkGripSource';
import { executeCharacterAppearanceAutomation } from './characterAppearanceAutomation';
import { executeDesktopAssetDelete } from './desktopAutomationAssetDelete';
import { readDesktopAnimationFrame, readDesktopAssetImage } from './desktopAutomationAssetImage';
import { executeDesktopAssetImport } from './desktopAutomationAssetImport';
import { inspectAudioOnset } from './desktopAutomationAudioOnset';
import { runDesktopAutoRigCommand } from './desktopAutomationAutoRig';
import { resolveAsyncDesktopCommand } from './desktopAutomationCommandSets';
import { readDesktopCharacterAppearance } from './desktopAutomationCharacterAppearance';
import { executeDesktopAutomation, executeDesktopNativeGeometry } from './desktopAutomationCommands';
import { executeGenesisCompletionCommand } from './desktopAutomationCompletion';
import { executeVerifiedCreativeIntentBinding } from './desktopAutomationCreativeIntent';
import { analyzeDesktopDialogueSplice, executeDesktopDialogueSplice } from './desktopAutomationDialogueSplice';
import { executeDesktopAutomationEdit } from './desktopAutomationEditReceipt';
import { prepareEpisodeAudio } from './desktopAutomationEpisode';
import { executeDesktopFlaGraphic } from './desktopAutomationFlaGraphic';
import { executeDesktopFlaParts, readDesktopFlaPartsImportStatus } from './desktopAutomationFlaParts';
import { executeDesktopFlaRaster, executeDesktopFlaSequence, executeDesktopFlaSnapshot, executeDesktopFlaSound } from './desktopAutomationFlaRaster';
import { executeDesktopFlaVideo } from './desktopAutomationFlaVideo';
import { executeGenesisScriptCommand, reconcileGenesisProduction } from './desktopAutomationGenesis';
import { runDesktopGraphicShapeSource } from './desktopAutomationGraphicShape';
import { executeDesktopProjectLifecycle, type DesktopProjectLifecycle } from './desktopAutomationLifecycle';
import { readDesktopPartSource } from './desktopAutomationPartSource';
import { executeRecordingDecision } from './desktopAutomationRecordingReview';
import { executeDesktopResourceCommand } from './desktopAutomationResources';
import { executeDesktopScriptLineVoiceRevision } from './desktopAutomationScriptLineVoiceRevision';
import { executeGenesisVisualCommand } from './desktopAutomationVisual';
import { prepareDesktopVoiceAudition } from './desktopAutomationVoiceAudition';
import { executeRecordingCommand } from './desktopEventSound';
import { prepareDesktopFaceBinding } from './desktopFaceBinding';
import { runDesktopGraphicPalette } from './graphicPaletteSource';
import { executeKneeAuditionApply } from './KneeAuditionAutomation';
import { runDesktopNativeBitmapTrace } from './nativeBitmapTraceSource';
import { runRegionOcclusionSource } from './regionOcclusionSource';

export interface DesktopAutomationAsyncEditorState {
  closePreview?: () => void;
  readPreviewGeneration?: () => number | undefined;
  autoCameraEnabled?: boolean;
  syncAssetImport?: (snapshot: EditorProjectSnapshot) => Promise<void>;
  lifecycle?: DesktopProjectLifecycle;
  genesisScript?: GenesisScriptActions | null;
  previewDraft: (
    project: Project,
    shotId: string,
    range?: 'project' | 'shot',
    geometry?: EditorialPreviewGeometry,
    retained?: RetainedRehearsalPreview,
  ) => boolean;
}

export {
  reconcileGenesisProduction,
  readDesktopPartSource,
  readDesktopAssetImage,
  readDesktopCharacterAppearance,
  readDesktopAnimationFrame,
  runDesktopGraphicShapeSource,
};

export async function executeAsyncQueuedDesktopAutomation(input: {
  readonly request: DesktopAutomationRendererRequest;
  readonly getState: () => DesktopAutomationAsyncEditorState;
  readonly bridge: NonNullable<NonNullable<typeof window.pandaStage>['desktopAutomation']>;
  readonly canCommit: () => boolean;
  readonly canCommitLifecycle: () => boolean;
}): Promise<DesktopAutomationResult> {
  const { request, getState, bridge, canCommit, canCommitLifecycle } = input;
  if (Date.now() >= request.deadlineMs) {
    return { ok: false, code: 'TIMEOUT', message: 'The desktop command expired.' };
  }
  // A pointer gesture or a pause (even one already resumed) can intervene
  // while the handler chunk loads. Nothing has entered the editor yet.
  if (!canCommit()) return { ok: false, code: 'PAUSED', message: 'Desktop edit interrupted. Read state again.' };
  const state = getState();
  const route = resolveAsyncDesktopCommand(request.command, state);
  if (!route) return { ok: false, code: 'UNAVAILABLE', message: 'The editor service is no longer available.' };

  switch (route.kind) {
    case 'episodeAudio':
      return prepareEpisodeAudio(request, route.command, canCommit, (episodeAudioMs, recordingSteps, revision) =>
        executeDesktopAutomation({ ...request, episodeAudioMs, recordingSteps,
          command: route.command.name === 'episode.retake' && revision !== undefined
            ? { ...route.command, expectedRevision: revision } : route.command,
        }, getState().previewDraft));
    case 'confirmAndObserve': {
      const before = editorProjectStore.getSnapshot();
      const { session } = route.command;
      if (!before || session.sessionId !== request.sessionId || session.projectId !== before.project.id ||
          session.instanceId !== editorProjectStore.getProjectInstanceId()) {
        return { ok: false, code: 'STALE_SESSION', message: '工程会话已切换，请重新读取。' };
      }
      if (route.action.expectedRevision !== before.revision) {
        return { ok: false, code: 'REVISION_CONFLICT', message: '工程已变化，请重新读取。' };
      }
      const result = executeDesktopAutomationEdit(request, state.previewDraft, state.readPreviewGeneration);
      const snapshot = editorProjectStore.getSnapshot();
      if (result.ok && result.data.status === 'confirmed' && snapshot && snapshot.revision === result.data.revision) {
        try { await route.syncAssetImport(snapshot); } catch { /* Main verifies the revision before capture. */ }
      }
      return result;
    }
    case 'occurrenceSound': {
      const { command, action } = route;
      const snapshot = editorProjectStore.getSnapshot();
      if (!snapshot || command.session.sessionId !== request.sessionId || command.session.projectId !== snapshot.project.id ||
          command.session.instanceId !== editorProjectStore.getProjectInstanceId() || action.expectedRevision !== snapshot.revision) {
        return { ok: false, code: 'REVISION_CONFLICT', message: '工程已变化。' };
      }
      const assetId = action.kind === 'occurrence-sound-start' ? action.input.sourceAssetId : action.sourceAssetId;
      try {
        if (!assetId) throw Error('音效原件不明确。');
        await verifyCreativeIntentAudio(snapshot, assetId);
        if (!canCommit() || editorProjectStore.getSnapshot() !== snapshot) throw Error('工程或编辑授权已变化。');
        const current = getState();
        return executeDesktopAutomation(request, current.previewDraft, assetId, undefined, undefined, undefined, 'static', current.readPreviewGeneration);
      } catch (error) {
        return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : '原件核对失败。' };
      }
    }
    case 'artwork':
      return readArtworkGrips(route.action.input, executeDesktopAutomation(request, state.previewDraft), window.pandaStage.assets);
    case 'recording':
      return executeRecordingCommand(request, route.command, state.previewDraft, canCommit);
    case 'onset':
      return inspectAudioOnset(request, route.command, window.pandaStage.assets, canCommit);
    case 'recordingDecision':
      return executeRecordingDecision(request, route.command, window.pandaStage.assets, canCommit, state.previewDraft);
    case 'scriptLineVoice':
      return executeDesktopScriptLineVoiceRevision(request, route.command, window.pandaStage.assets, canCommit, state.previewDraft);
    case 'splice':
      return executeDesktopDialogueSplice(request, route.command, window.pandaStage.assets, canCommit, state.previewDraft);
    case 'analyzeSplice':
      return analyzeDesktopDialogueSplice(request, route.command, window.pandaStage.assets, canCommit);
    case 'voiceAudition':
      return prepareDesktopVoiceAudition(request, route.command, route.action, window.pandaStage.assets, canCommit,
        calibrated => executeDesktopAutomation(calibrated, getState().previewDraft, undefined, undefined, true));
    case 'importAsset':
      return executeDesktopAssetImport(request, route.command, bridge, route.syncAssetImport, canCommit);
    case 'occlusion':
      return runRegionOcclusionSource(request, route.command, window.pandaStage.assets, (command, unavailable) => {
        const current = getState();
        return executeDesktopAutomation({ ...request, command }, current.previewDraft, undefined, undefined, undefined, unavailable, current.autoCameraEnabled ? 'speaker-focus' : 'static');
      });
    case 'palette':
      return runDesktopGraphicPalette(request, route.command, window.pandaStage.assets, canCommit);
    case 'trace':
      return runDesktopNativeBitmapTrace(request, route.command, window.pandaStage.assets, canCommit);
    case 'geometry':
      return executeDesktopNativeGeometry(request, canCommit, state.previewDraft);
    case 'shape':
      return runDesktopGraphicShapeSource(request, route.command, window.pandaStage.assets,
        svg => executeDesktopAutomation(request, getState().previewDraft, undefined, svg), canCommit);
    case 'deleteAsset':
      return executeDesktopAssetDelete(request, route.command, window.pandaStage.assets, route.syncAssetImport, canCommit);
    case 'resource':
      return executeDesktopResourceCommand(request, route.command, bridge, window.pandaStage.projectResourceImport, route.syncAssetImport, canCommit);
    case 'raster':
      return executeDesktopFlaRaster(request, route.command, window.pandaStage.fla, route.syncAssetImport, canCommit);
    case 'sound':
      return executeDesktopFlaSound(request, route.command, window.pandaStage.fla, route.syncAssetImport, canCommit);
    case 'snapshot':
      return executeDesktopFlaSnapshot(request, route.command, window.pandaStage.fla, route.syncAssetImport, canCommit);
    case 'video':
      return executeDesktopFlaVideo(request, route.command, window.pandaStage.fla, route.syncAssetImport, canCommit);
    case 'sequence':
      return executeDesktopFlaSequence(request, route.command, window.pandaStage.fla, route.syncAssetImport, canCommit);
    case 'graphic':
      return executeDesktopFlaGraphic(request, route.command, window.pandaStage.fla, route.syncAssetImport, canCommit);
    case 'parts':
      return executeDesktopFlaParts(request, route.command, window.pandaStage.fla, route.syncAssetImport, canCommit);
    case 'partsStatus':
      return readDesktopFlaPartsImportStatus(request, route.command, window.pandaStage.fla);
    case 'project':
      return executeDesktopProjectLifecycle(request, route.command, route.lifecycle, canCommit, canCommitLifecycle);
    case 'knee':
      return executeKneeAuditionApply(request, canCommit);
    case 'appearance':
      return executeCharacterAppearanceAutomation(request, canCommit, undefined, state.genesisScript ?? undefined);
    case 'script':
      return executeGenesisScriptCommand(request, route.genesisScript, canCommit);
    case 'visual':
      return executeGenesisVisualCommand(request, route.genesisScript, canCommit);
    case 'arrangement':
      return executeVerifiedCreativeIntentBinding(request, canCommit, state.previewDraft);
    case 'completion':
      return executeGenesisCompletionCommand(request, canCommit);
    case 'autoRig':
      return runDesktopAutoRigCommand(route.command, request, canCommit);
    case 'faceBinding': {
      const execute = (prepared: Parameters<typeof executeDesktopAutomationEdit>[0]) => {
        const current = getState();
        return executeDesktopAutomationEdit(prepared, current.previewDraft, current.readPreviewGeneration, current.closePreview);
      };
      return prepareDesktopFaceBinding(request, canCommit, execute) ?? execute(request);
    }
  }
}
