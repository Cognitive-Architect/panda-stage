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
import { isAutoRigDesktopCommand, runDesktopAutoRigCommand } from './desktopAutomationAutoRig';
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

export function executeAsyncQueuedDesktopAutomation(input: {
  readonly request: DesktopAutomationRendererRequest;
  readonly getState: () => DesktopAutomationAsyncEditorState;
  readonly bridge: NonNullable<NonNullable<typeof window.pandaStage>['desktopAutomation']>;
  readonly canCommit: () => boolean;
  readonly canCommitLifecycle: () => boolean;
}): Promise<DesktopAutomationResult> {
  const { request, getState, bridge, canCommit, canCommitLifecycle } = input;
  const expired = Date.now() >= request.deadlineMs;
  const initialState = getState();
  const { genesisScript, lifecycle, syncAssetImport } = initialState;
  const name = request.command.name;

  const asynchronous = !expired && (request.command.name === 'episode.compile' && request.command.sheet.version === 1 || request.command.name === 'episode.retake' ||
      request.command.name === 'dialogue.edit' && request.command.edit.kind === 'voice.bind' ||
      (request.command.name === 'dialogue.schedule.plan' || request.command.name === 'dialogue.schedule.apply') &&
        request.command.recordingFit === 'existing-gaps')
    ? prepareEpisodeAudio(request, request.command, canCommit,
        (episodeAudioMs, recordingSteps) => executeDesktopAutomation({ ...request, episodeAudioMs, recordingSteps }, getState().previewDraft))
    : request.command.name === 'rehearsal' && request.command.action.kind === 'confirm'
      && request.command.action.observeAfter && syncAssetImport
    ? (async () => {
        const current = getState();
        const result = executeDesktopAutomationEdit(request, current.previewDraft, current.readPreviewGeneration);
        const snapshot = editorProjectStore.getSnapshot();
        if (result.ok && result.data.status === 'confirmed' && snapshot && snapshot.revision === result.data.revision) {
          try { await syncAssetImport(snapshot); } catch { /* Main still verifies the revision before capture. */ }
        }
        return result;
      })()
    : !expired && request.command.name === 'rehearsal' && (request.command.action.kind === 'occurrence-sound-start' ||
        request.command.action.kind === 'occurrence-sound-preview' || request.command.action.kind === 'occurrence-sound-accept')
    ? (async () => {
        const command = request.command as Extract<DesktopAutomationRendererRequest['command'], { name: 'rehearsal' }>;
        const action = command.action;
        const snapshot = editorProjectStore.getSnapshot();
        if (!snapshot || command.session.projectId !== snapshot.project.id ||
            command.session.instanceId !== editorProjectStore.getProjectInstanceId() ||
            !('expectedRevision' in action) || action.expectedRevision !== snapshot.revision)
          return { ok: false as const, code: 'REVISION_CONFLICT' as const, message: '工程已变化。' };
        const assetId = action.kind === 'occurrence-sound-start' ? action.input.sourceAssetId :
          action.kind === 'occurrence-sound-preview' || action.kind === 'occurrence-sound-accept' ? action.sourceAssetId : undefined;
        try {
          if (!assetId) throw Error('音效原件不明确。');
          await verifyCreativeIntentAudio(snapshot, assetId);
          if (!canCommit() || editorProjectStore.getSnapshot() !== snapshot) throw Error('工程或编辑授权已变化。');
          const current = getState();
          return executeDesktopAutomation(request, current.previewDraft, assetId, undefined, undefined, undefined, 'static', current.readPreviewGeneration);
        } catch (error) {
          return { ok: false as const, code: 'COMMAND_FAILED' as const, message: error instanceof Error ? error.message : '原件核对失败。' };
        }
      })()
    : !expired && request.command.name === 'rehearsal' && request.command.action.kind === 'artwork-return-impact'
    ? readArtworkGrips(request.command.action.input, executeDesktopAutomation(request, getState().previewDraft), window.pandaStage.assets)
    : !expired && (request.command.name === 'audio.mix.preview' || request.command.name === 'audio.mix.apply' ||
      request.command.name === 'audio.marker.remove' || request.command.name === 'audio.search' || request.command.name === 'audio.event.preview' || request.command.name === 'audio.event.apply')
    ? executeRecordingCommand(request, request.command, getState().previewDraft, canCommit)
    : !expired && request.command.name === 'audio.onset'
    ? inspectAudioOnset(request, request.command, window.pandaStage.assets, canCommit)
    : request.command.name === 'dialogue.recording-review.decide'
    ? executeRecordingDecision(request, request.command, window.pandaStage.assets, canCommit, getState().previewDraft)
    : request.command.name === 'dialogue.script-line.voice.preview' || request.command.name === 'dialogue.script-line.voice.apply'
    ? executeDesktopScriptLineVoiceRevision(request, request.command, window.pandaStage.assets, canCommit, getState().previewDraft)
    : request.command.name === 'dialogue.voice.splice.preview' || request.command.name === 'dialogue.edit' &&
      (request.command.edit.kind === 'voice.splice' || request.command.edit.kind === 'voice.splice.restore')
    ? executeDesktopDialogueSplice(request, request.command, window.pandaStage.assets, canCommit, getState().previewDraft)
    : request.command.name === 'dialogue.voice.splice.analyze'
    ? analyzeDesktopDialogueSplice(request, request.command, window.pandaStage.assets, canCommit)
    : !expired && request.command.name === 'rehearsal' && request.command.action.kind === 'voice-audition'
    ? prepareDesktopVoiceAudition(request, request.command, request.command.action, window.pandaStage.assets, canCommit,
      calibrated => executeDesktopAutomation(calibrated, getState().previewDraft, undefined, undefined, true))
    : request.command.name === 'asset.import' && syncAssetImport
    ? executeDesktopAssetImport(request, request.command, bridge, syncAssetImport, canCommit)
    : request.command.name === 'review.occlusion.check'
    ? runRegionOcclusionSource(request, request.command, window.pandaStage.assets,
      (command, unavailable) => {
        const current = getState();
        return executeDesktopAutomation({ ...request, command }, current.previewDraft, undefined, undefined, undefined, unavailable, current.autoCameraEnabled ? 'speaker-focus' : 'static');
      })
    : request.command.name === 'graphic.palette.plan' || request.command.name === 'graphic.palette.apply'
    ? runDesktopGraphicPalette(request, request.command, window.pandaStage.assets, canCommit)
    : request.command.name === 'graphic.native.trace.plan' || request.command.name === 'graphic.native.trace.apply'
    ? runDesktopNativeBitmapTrace(request, request.command, window.pandaStage.assets, canCommit)
    : name === 'graphic.native.boolean' || name === 'graphic.native.svg.inspect' || name === 'graphic.native.svg.import'
    ? executeDesktopNativeGeometry(request, canCommit, getState().previewDraft)
    : request.command.name === 'graphic.shape.edit'
    ? runDesktopGraphicShapeSource(request, request.command, window.pandaStage.assets,
      svg => executeDesktopAutomation(request, getState().previewDraft, undefined, svg), canCommit)
    : request.command.name === 'asset.delete' && syncAssetImport
    ? executeDesktopAssetDelete(request, request.command, window.pandaStage.assets, syncAssetImport, canCommit)
    : syncAssetImport && (request.command.name === 'resource.source' || request.command.name === 'resource.preview' || request.command.name === 'resource.apply')
    ? executeDesktopResourceCommand(request, request.command, bridge, window.pandaStage.projectResourceImport, syncAssetImport, canCommit)
    : syncAssetImport && request.command.name === 'fla.raster.import'
    ? executeDesktopFlaRaster(request, request.command, window.pandaStage.fla, syncAssetImport, canCommit)
    : syncAssetImport && request.command.name === 'fla.sound.import'
    ? executeDesktopFlaSound(request, request.command, window.pandaStage.fla, syncAssetImport, canCommit)
    : syncAssetImport && request.command.name === 'fla.snapshot.import'
    ? executeDesktopFlaSnapshot(request, request.command, window.pandaStage.fla, syncAssetImport, canCommit)
    : syncAssetImport && request.command.name === 'fla.video.import'
    ? executeDesktopFlaVideo(request, request.command, window.pandaStage.fla, syncAssetImport, canCommit)
    : syncAssetImport && request.command.name === 'fla.sequence.import'
    ? executeDesktopFlaSequence(request, request.command, window.pandaStage.fla, syncAssetImport, canCommit)
    : syncAssetImport && request.command.name === 'fla.graphic.import'
    ? executeDesktopFlaGraphic(request, request.command, window.pandaStage.fla, syncAssetImport, canCommit)
    : syncAssetImport && request.command.name === 'fla.parts.import'
    ? executeDesktopFlaParts(request, request.command, window.pandaStage.fla, syncAssetImport, canCommit)
    : request.command.name === 'fla.parts.import.status'
    ? readDesktopFlaPartsImportStatus(request, request.command, window.pandaStage.fla)
    : lifecycle && (request.command.name === 'project.create' || request.command.name === 'project.open' || request.command.name === 'project.close' || request.command.name === 'project.save')
    ? executeDesktopProjectLifecycle(request, request.command, lifecycle, canCommit, canCommitLifecycle)
    : name === 'character.knee-audition.apply'
    ? executeKneeAuditionApply(request, canCommit)
    : name === 'character.appearance.plan' || name === 'character.appearance.apply' || name === 'character.appearance.source'
    ? executeCharacterAppearanceAutomation(request, canCommit, undefined, genesisScript ?? undefined)
    : genesisScript && (name === 'script.plan' || name === 'script.apply' || name === 'script.compare')
      ? executeGenesisScriptCommand(request, genesisScript, canCommit)
      : genesisScript && (name === 'visual.plan' || name === 'visual.apply' || name === 'visual.supplement')
        ? executeGenesisVisualCommand(request, genesisScript, canCommit)
      : (name === 'arrangement.apply' || name === 'arrangement.plan')
        ? executeVerifiedCreativeIntentBinding(request, canCommit, getState().previewDraft)
        : name === 'completion.plan' || name === 'completion.apply'
          ? executeGenesisCompletionCommand(request, canCommit)
        : isAutoRigDesktopCommand(request.command)
          ? runDesktopAutoRigCommand(request.command, request, canCommit)
          : prepareDesktopFaceBinding(request, canCommit, prepared => {
              const current = getState();
              return executeDesktopAutomationEdit(
                prepared, current.previewDraft, current.readPreviewGeneration, current.closePreview,
              );
            });

  if (asynchronous) return asynchronous;
  const current = getState();
  return Promise.resolve(
    executeDesktopAutomationEdit(
      request,
      current.previewDraft,
      current.readPreviewGeneration,
      current.closePreview,
    ),
  );
}
