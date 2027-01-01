import { prepareDesktopFaceBinding } from './desktopFaceBinding';
import { verifyCreativeIntentAudio } from '../features/timeline/verifyCreativeIntentAudio';
import { executeRecordingDecision } from './desktopAutomationRecordingReview';
import { executeKneeAuditionApply } from './KneeAuditionAutomation';
import { analyzeDesktopDialogueSplice, executeDesktopDialogueSplice } from './desktopAutomationDialogueSplice';
import { executeDesktopScriptLineVoiceRevision } from './desktopAutomationScriptLineVoiceRevision';
import { inspectAudioOnset } from './desktopAutomationAudioOnset';
import { prepareDesktopVoiceAudition } from './desktopAutomationVoiceAudition';
import { prepareEpisodeAudio } from './desktopAutomationEpisode';
import { readDesktopPartSource } from './desktopAutomationPartSource';
import type { RetainedRehearsalPreview } from '../../shared/desktop-automation-rehearsal-api';
import { runRegionOcclusionSource } from './regionOcclusionSource';
import { readArtworkGrips } from './artworkGripSource';
import { runDesktopGraphicPalette } from './graphicPaletteSource';
import { runDesktopNativeBitmapTrace } from './nativeBitmapTraceSource';
import { runDesktopGraphicShapeSource } from './desktopAutomationGraphicShape';
import { executeDesktopFlaParts, readDesktopFlaPartsImportStatus } from './desktopAutomationFlaParts';
import { executeDesktopFlaVideo } from './desktopAutomationFlaVideo';
import { executeDesktopFlaGraphic } from './desktopAutomationFlaGraphic';
import { readDesktopCharacterAppearance } from './desktopAutomationCharacterAppearance';
import { readDesktopAnimationFrame, readDesktopAssetImage } from './desktopAutomationAssetImage';
import { executeGenesisCompletionCommand } from './desktopAutomationCompletion';
import { executeGenesisVisualCommand } from './desktopAutomationVisual';
import { executeVerifiedCreativeIntentBinding } from './desktopAutomationCreativeIntent';
import { useEffect, useRef } from 'react';
import type { Project } from '../../domain';
import type { DesktopAutomationAvailabilityContext, DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';
import { executeRecordingCommand } from './desktopEventSound';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { shotStore } from '../stores/shotStore';
import { timelineUiStore } from '../features/timeline/timelineUiStore';
import type { EditorialPreviewGeometry, GenesisScriptActions } from '../features/shots/GenesisScriptContext';
import { executeCharacterAppearanceAutomation } from './characterAppearanceAutomation';
import { executeGenesisScriptCommand, reconcileGenesisProduction } from './desktopAutomationGenesis';
import { isAutoRigDesktopCommand, runDesktopAutoRigCommand } from './desktopAutomationAutoRig';
import { executeDesktopFlaRaster, executeDesktopFlaSound, executeDesktopFlaSnapshot, executeDesktopFlaSequence } from './desktopAutomationFlaRaster';
import { executeDesktopResourceCommand } from './desktopAutomationResources';
import { executeDesktopAssetDelete } from './desktopAutomationAssetDelete';
import { readDesktopProductionMediaReceipt, rememberDesktopProductionMediaReceipt } from './desktopAutomationMediaReceipt';
import { executeDesktopAssetImport } from './desktopAutomationAssetImport';
import type { EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { executeDesktopAutomation, executeDesktopNativeGeometry } from './desktopAutomationCommands';
import { executeDesktopAutomationEdit, readDesktopAutomationEditReceipt } from './desktopAutomationEditReceipt';
import { executeDesktopProjectLifecycle, type DesktopProjectLifecycle } from './desktopAutomationLifecycle';
import { getDesktopAutomationPauseGeneration, isDesktopAutomationPaused, subscribeDesktopAutomationPause } from './desktopAutomationPause';

interface EditorTransportState {
  playback: 'idle' | 'preparing' | 'playing';
  previewOpen: boolean;
  save: 'saved' | 'dirty' | 'saving' | 'failed';
}
type EditorState = { closePreview?: () => void; readPreviewGeneration?: () => number | undefined; autoCameraEnabled?: boolean; readTransport?: () => EditorTransportState; syncAssetImport?: (snapshot: EditorProjectSnapshot) => Promise<void>; canNavigate?: () => boolean; lifecycle?: DesktopProjectLifecycle; genesisScript?: GenesisScriptActions | null; isBusy: () => boolean; previewDraft: (project: Project, shotId: string, range?: 'project' | 'shot', geometry?: EditorialPreviewGeometry, retained?: RetainedRehearsalPreview) => boolean };

function canCoalescePresentation(command: DesktopAutomationRendererRequest['command']): boolean {
  const { name } = command;
  if (name === 'layer.edit') return command.edit.kind === 'visibility' || command.edit.kind === 'transform';
  return name === 'dialogue.update' || name === 'dialogue.anchor' || name === 'dialogue.timing' ||
    name === 'layer.keyframe' || name === 'shot.rename' || name === 'audio.edit' || name === 'camera.edit';
}

/** Commands share the live editor and wait for locally started gestures to finish. */
export function useDesktopAutomation(state: EditorState): void {
  const latest = useRef(state);
  useEffect(() => { latest.current = state; }, [state]);

  useEffect(() => {
    const bridge = window.pandaStage?.desktopAutomation;
    if (!bridge) return;
    const queue: DesktopAutomationRendererRequest[] = [];
    const pointers = new Set<number>();
    let htmlDrag = false;
    let dispatching = false;
    let afterCapture = false;
    let disposed = false;
    function rejectPaused(request: DesktopAutomationRendererRequest): void {
      bridge?.respond({ requestId: request.requestId, result: {
        ok: false, code: 'PAUSED', message: 'Desktop automation is paused. Resume it in the desktop tool drawer and read the current revision.',
      } });
    }
    let timer: number | undefined;

    function schedule(delay = 0): void {
      if (timer === undefined && queue.length) timer = window.setTimeout(flush, delay);
    }

    function flush(): void {
      timer = undefined;
      while (!disposed && !dispatching && queue.length) {
        const request = queue[0]!;
        const expired = Date.now() >= request.deadlineMs;
        if (!expired && (pointers.size || htmlDrag || latest.current.isBusy())) {
          schedule(30);
          return;
        }
        queue.shift();
        // A previously busy queue can drain several writes before a save or undo.
        if (!canCoalescePresentation(request.command)) editorProjectStore.flushPresentation();
        const pauseGeneration = getDesktopAutomationPauseGeneration();
        const canCommit = () => !disposed && !pointers.size && !htmlDrag && !latest.current.isBusy() &&
          !isDesktopAutomationPaused() && pauseGeneration === getDesktopAutomationPauseGeneration();
        const { genesisScript, lifecycle, canNavigate, syncAssetImport } = latest.current;
        // Main can dispatch native revise units or Genesis scripts under a
        // production operation. Only scripts depend on the Genesis controller;
        // the synchronous director executor checks the live session and revision.
        const name = request.command.name;
        if (request.productionOperationId && name !== 'director.unit.apply' && (name !== 'script.apply' || !genesisScript)) {
          bridge?.respond({ requestId: request.requestId, result: { ok: false,
            code: 'UNAVAILABLE', message: 'Formal Genesis production is not available.' } });
          continue;
        }
        if (!expired && request.command.name === 'navigate' && canNavigate && !canNavigate()) {
          bridge?.respond({ requestId: request.requestId,
            result: { ok: false, code: 'UNAVAILABLE', message: 'Close the current preview or stop playback before navigating.' } });
          continue;
        }
        // Main freezes the committed revision for observeAfter. Publish the editor
        // snapshot before replying, without turning a sync failure into a failed edit.
        const asynchronous = !expired && (request.command.name === 'episode.compile' && request.command.sheet.version === 1 || request.command.name === 'episode.retake' ||
            request.command.name === 'dialogue.edit' && request.command.edit.kind === 'voice.bind' ||
            (request.command.name === 'dialogue.schedule.plan' || request.command.name === 'dialogue.schedule.apply') &&
              request.command.recordingFit === 'existing-gaps')
          ? prepareEpisodeAudio(request, request.command, canCommit,
              (episodeAudioMs, recordingSteps) => executeDesktopAutomation({ ...request, episodeAudioMs, recordingSteps }, latest.current.previewDraft))
          : request.command.name === 'rehearsal' && request.command.action.kind === 'confirm'
            && request.command.action.observeAfter && syncAssetImport
          ? (async () => {
              const result = executeDesktopAutomationEdit(request, latest.current.previewDraft, latest.current.readPreviewGeneration);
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
                return executeDesktopAutomation(request, latest.current.previewDraft, assetId, undefined, undefined, undefined, 'static', latest.current.readPreviewGeneration);
              } catch (error) {
                return { ok: false as const, code: 'COMMAND_FAILED' as const, message: error instanceof Error ? error.message : '原件核对失败。' };
              }
            })()
          : !expired && request.command.name === 'rehearsal' && request.command.action.kind === 'artwork-return-impact'
          ? readArtworkGrips(request.command.action.input, executeDesktopAutomation(request, latest.current.previewDraft), window.pandaStage.assets)
          : !expired && (request.command.name === 'audio.mix.preview' || request.command.name === 'audio.mix.apply' ||
            request.command.name === 'audio.marker.remove' || request.command.name === 'audio.search' || request.command.name === 'audio.event.preview' || request.command.name === 'audio.event.apply')
          ? executeRecordingCommand(request,request.command,latest.current.previewDraft,canCommit)
          : !expired && request.command.name === 'audio.onset'
          ? inspectAudioOnset(request, request.command, window.pandaStage.assets, canCommit)
          : request.command.name === 'dialogue.recording-review.decide'
          ? executeRecordingDecision(request, request.command, window.pandaStage.assets, canCommit, latest.current.previewDraft)
          : request.command.name === 'dialogue.script-line.voice.preview' || request.command.name === 'dialogue.script-line.voice.apply'
          ? executeDesktopScriptLineVoiceRevision(request, request.command, window.pandaStage.assets, canCommit, latest.current.previewDraft)
          : request.command.name === 'dialogue.voice.splice.preview' || request.command.name === 'dialogue.edit' &&
            (request.command.edit.kind === 'voice.splice' || request.command.edit.kind === 'voice.splice.restore')
          ? executeDesktopDialogueSplice(request, request.command, window.pandaStage.assets, canCommit, latest.current.previewDraft)
          : request.command.name === 'dialogue.voice.splice.analyze'
          ? analyzeDesktopDialogueSplice(request, request.command, window.pandaStage.assets, canCommit)
          : !expired && request.command.name === 'rehearsal' && request.command.action.kind === 'voice-audition'
          ? prepareDesktopVoiceAudition(request, request.command, request.command.action, window.pandaStage.assets, canCommit,
            calibrated => executeDesktopAutomation(calibrated, latest.current.previewDraft, undefined, undefined, true))
          : request.command.name === 'asset.import' && syncAssetImport
          ? executeDesktopAssetImport(request, request.command, bridge!, syncAssetImport, canCommit)
          : request.command.name === 'review.occlusion.check'
          ? runRegionOcclusionSource(request, request.command, window.pandaStage.assets,
            (command, unavailable) => executeDesktopAutomation({ ...request, command }, latest.current.previewDraft, undefined, undefined, undefined, unavailable, latest.current.autoCameraEnabled ? 'speaker-focus' : 'static'))
          : request.command.name === 'graphic.palette.plan' || request.command.name === 'graphic.palette.apply'
          ? runDesktopGraphicPalette(request, request.command, window.pandaStage.assets, canCommit)
          : request.command.name === 'graphic.native.trace.plan' || request.command.name === 'graphic.native.trace.apply'
          ? runDesktopNativeBitmapTrace(request, request.command, window.pandaStage.assets, canCommit)
          : name === 'graphic.native.boolean' || name === 'graphic.native.svg.inspect' || name === 'graphic.native.svg.import'
          ? executeDesktopNativeGeometry(request, canCommit, latest.current.previewDraft)
          : request.command.name === 'graphic.shape.edit'
          ? runDesktopGraphicShapeSource(request, request.command, window.pandaStage.assets,
            svg => executeDesktopAutomation(request, latest.current.previewDraft, undefined, svg), canCommit)
          : request.command.name === 'asset.delete' && syncAssetImport
          ? executeDesktopAssetDelete(request, request.command, window.pandaStage.assets, syncAssetImport, canCommit)
          : syncAssetImport && (request.command.name === 'resource.source' || request.command.name === 'resource.preview' || request.command.name === 'resource.apply')
          ? executeDesktopResourceCommand(request, request.command, bridge!, window.pandaStage.projectResourceImport, syncAssetImport, canCommit)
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
          ? executeDesktopProjectLifecycle(request, request.command, lifecycle, canCommit, () =>
            !disposed && !isDesktopAutomationPaused() && pauseGeneration === getDesktopAutomationPauseGeneration())
          : name === 'character.knee-audition.apply'
          ? executeKneeAuditionApply(request, canCommit)
          : name === 'character.appearance.plan' || name === 'character.appearance.apply' || name === 'character.appearance.source'
          ? executeCharacterAppearanceAutomation(request, canCommit, undefined, genesisScript ?? undefined)
          : genesisScript && (name === 'script.plan' || name === 'script.apply' || name === 'script.compare')
            ? executeGenesisScriptCommand(request, genesisScript, canCommit)
            : genesisScript && (name === 'visual.plan' || name === 'visual.apply' || name === 'visual.supplement')
              ? executeGenesisVisualCommand(request, genesisScript, canCommit)
            : (name === 'arrangement.apply' || name === 'arrangement.plan')
              ? executeVerifiedCreativeIntentBinding(request, canCommit, latest.current.previewDraft)
              : name === 'completion.plan' || name === 'completion.apply'
                ? executeGenesisCompletionCommand(request, canCommit)
              : isAutoRigDesktopCommand(request.command)
                ? runDesktopAutoRigCommand(request.command, request, canCommit)
                : prepareDesktopFaceBinding(request, canCommit, prepared => executeDesktopAutomationEdit(
                    prepared, latest.current.previewDraft, latest.current.readPreviewGeneration, latest.current.closePreview,
                  ));
        if (asynchronous) {
          dispatching = true;
          void asynchronous.then(result => {
            rememberDesktopProductionMediaReceipt(request, result);
            if (!disposed) bridge?.respond({ requestId: request.requestId, result });
          }, () => {
            if (!disposed) bridge?.respond({ requestId: request.requestId,
              result: { ok: false, code: 'COMMAND_FAILED', message: 'Desktop command failed. Read the current Project before retrying.' } });
          }).finally(() => {
            dispatching = false;
            if (!disposed) schedule();
          });
          return;
        }
        const execute = () => executeDesktopAutomationEdit(
          request, latest.current.previewDraft, latest.current.readPreviewGeneration, latest.current.closePreview,
        );
        const result = canCoalescePresentation(request.command)
          ? editorProjectStore.runCoalescedPresentation(execute)
          : execute();
        bridge?.respond({ requestId: request.requestId, result });
        // During alternating edits and captures, start the existing queued
        // autosave delta on the edit turn. A subsequent scope read still
        // checks the editor and awaits the matching revision (or retries).
        if (afterCapture && name === 'layer.keyframe' && result.ok && syncAssetImport) {
          const current = editorProjectStore.getSnapshot();
          if (current) editorProjectStore.trackSnapshotSync(syncAssetImport(current).catch(() => undefined));
        }
        afterCapture = false;
      }
    }

    function onDown(event: PointerEvent): void {
      editorProjectStore.flushPresentation();
      if (event.isPrimary && event.button === 0) pointers.add(event.pointerId);
    }
    function onEnd(event: PointerEvent): void {
      pointers.delete(event.pointerId);
      schedule();
    }
    function onDragStart(): void { htmlDrag = true; }
    function onDragEnd(): void { htmlDrag = false; schedule(); }
    function onBlur(): void { pointers.clear(); onDragEnd(); }

    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', editorProjectStore.flushPresentation, true);
    document.addEventListener('visibilitychange', editorProjectStore.flushPresentation);
    window.addEventListener('pointerup', onEnd, true);
    window.addEventListener('pointercancel', onEnd, true);
    window.addEventListener('lostpointercapture', onEnd, true);
    window.addEventListener('dragstart', onDragStart, true);
    window.addEventListener('dragend', onDragEnd, true);
    window.addEventListener('drop', onDragEnd, true);
    window.addEventListener('blur', onBlur);
    const unsubscribe = bridge.onRequest(request => {
      // The internal capture barrier reads and synchronizes the current store below.
      // Leave pending presentation to its normal frame/deadline instead of forcing
      // React and Konva to redraw before the snapshot can be acknowledged.
      const snapshotRead = request.captureProductionBaseline && request.command.name === 'query' &&
        request.command.target.kind === 'project';
      if (request.command.name !== 'layer.keyframe') afterCapture = Boolean(snapshotRead);
      if (!snapshotRead && !canCoalescePresentation(request.command)) {
        editorProjectStore.flushPresentation();
      }
      if (request.command.name === 'production.reconcile') {
        const actions = latest.current.genesisScript;
        const send = (result: import('../../shared/desktop-automation-api').DesktopAutomationResult) => {
          if (!disposed) bridge.respond({ requestId: request.requestId, result });
        };
        const unavailable = () => send({ ok: false, code: 'UNAVAILABLE', message: 'Unable to verify the original production receipt.' });
        if (Date.now() >= request.deadlineMs) { unavailable(); return; }
        const retained = readDesktopAutomationEditReceipt(request) ?? readDesktopProductionMediaReceipt(request);
        if (retained) send(retained);
        else if (actions) void reconcileGenesisProduction(request, actions).then(send, unavailable);
        else unavailable();
        return;
      }
      if (request.command.name === 'resource.part-source') {
        void readDesktopPartSource(request, request.command, window.pandaStage.assets).then(result => {
          if (!disposed) bridge.respond({ requestId: request.requestId, result });
        });
        return;
      }
      if (request.command.name === 'asset.image.read' || request.command.name === 'animation.frame.read' || request.command.name === 'character.appearance.read') {
        const read = request.command.name === 'asset.image.read' ? readDesktopAssetImage(request, request.command, window.pandaStage.assets)
          : request.command.name === 'character.appearance.read' ? readDesktopCharacterAppearance(request, request.command, window.pandaStage.assets)
          : readDesktopAnimationFrame(request, request.command, window.pandaStage.assets);
        void read.then(result => {
          if (!disposed) bridge.respond({ requestId: request.requestId, result });
        }, () => {
          if (!disposed) bridge.respond({ requestId: request.requestId, result: {
            ok: false, code: 'COMMAND_FAILED', message: 'The asset image could not be read.',
          } });
        });
        return;
      }
      if (request.command.name === 'query' && request.command.target.kind === 'graphic-shape-state' && request.command.target.fromSource) {
        void runDesktopGraphicShapeSource(request, request.command.target, window.pandaStage.assets).then(result => {
          if (!disposed) bridge.respond({ requestId: request.requestId, result });
        });
        return;
      }
      if (request.command.name === 'state' || request.command.name === 'query') {
        const state = latest.current;
        const result = executeDesktopAutomation(request, state.previewDraft);
        if (result.ok && request.command.name === 'query' && request.command.target.kind === 'project') {
          const snapshot = editorProjectStore.getSnapshot();
          let projectOperationBusy = false;
          try { editorProjectStore.assertProjectOperationIdle(); } catch { projectOperationBusy = true; }
          const desktopAvailability: DesktopAutomationAvailabilityContext = {
            hasProject: snapshot !== null && editorProjectStore.getProjectInstanceId() !== null,
            dirty: snapshot?.dirty === true,
            paused: isDesktopAutomationPaused(),
            busy: dispatching || pointers.size > 0 || htmlDrag || state.isBusy() || projectOperationBusy,
            navigationBlocked: state.canNavigate?.() === false,
            lifecycleAvailable: Boolean(state.lifecycle),
            visualAvailable: Boolean(state.genesisScript),
          };
          const transport = state.readTransport?.();
          const shotId = snapshot ? shotStore.getCurrentShotId() : null;
          const projectResult = { ok: true as const, data: { ...result.data, desktopAvailability,
            ...(transport ? { editor: { playback: transport.playback, previewOpen: transport.previewOpen,
              save: snapshot ? transport.save : null, shotId,
              playheadMs: shotId ? timelineUiStore.getSnapshot().currentTimeMs : null } } : {}),
          } };
          const respond = () => {
            if (!disposed) bridge.respond({ requestId: request.requestId, result: projectResult });
          };
          // For frame observation or a durable submit, publish this editor revision
          // to Main before acknowledging the scope query. This does not save it.
          if (request.captureProductionBaseline && snapshot && state.syncAssetImport &&
              !desktopAvailability.busy && !desktopAvailability.paused) {
            const update = state.syncAssetImport(snapshot);
            editorProjectStore.trackSnapshotSync(update);
            void update.then(() => {
              respond();
              if (!disposed) editorProjectStore.flushPresentationAfterCapture(snapshot);
            }, respond);
          } else respond();
        } else {
          bridge.respond({ requestId: request.requestId, result });
        }
        return;
      }
      if (isDesktopAutomationPaused()) {
        rejectPaused(request);
        return;
      }
      queue.push(request);
      // On an idle IPC turn flush can check gestures and busy state immediately.
      if (!dispatching && timer === undefined) flush();
    });

    const unsubscribeChanges = editorProjectStore.subscribeChanges(() => bridge.projectChanged?.());
    const unsubscribePause = subscribeDesktopAutomationPause(() => {
      bridge.projectChanged?.();
      if (isDesktopAutomationPaused()) {
        if (timer !== undefined) window.clearTimeout(timer);
        timer = undefined;
        editorProjectStore.flushPresentation();
        for (const request of queue.splice(0)) rejectPaused(request);
      }
    });
    return () => {
      disposed = true;
      unsubscribeChanges();
      unsubscribePause();
      unsubscribe();
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', editorProjectStore.flushPresentation, true);
      document.removeEventListener('visibilitychange', editorProjectStore.flushPresentation);
      window.removeEventListener('pointerup', onEnd, true);
      window.removeEventListener('pointercancel', onEnd, true);
      window.removeEventListener('lostpointercapture', onEnd, true);
      window.removeEventListener('dragstart', onDragStart, true);
      window.removeEventListener('dragend', onDragEnd, true);
      window.removeEventListener('drop', onDragEnd, true);
      window.removeEventListener('blur', onBlur);
    };
  }, []);
}
