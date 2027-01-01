import { useEffect, useRef } from 'react';
import type { Project } from '../../domain';
import type { DesktopAutomationAvailabilityContext, DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { RetainedRehearsalPreview } from '../../shared/desktop-automation-rehearsal-api';
import type { EditorialPreviewGeometry, GenesisScriptActions } from '../features/shots/GenesisScriptContext';
import { timelineUiStore } from '../features/timeline/timelineUiStore';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { shotStore } from '../stores/shotStore';
import { executeDesktopAutomation } from './desktopAutomationCommands';
import { AUTORIG_COMMAND_NAMES } from './desktopAutomationCommandSets';
import { executeDesktopAutomationEdit, readDesktopAutomationEditReceipt } from './desktopAutomationEditReceipt';
import type { DesktopProjectLifecycle } from './desktopAutomationLifecycle';
import { readDesktopProductionMediaReceipt, rememberDesktopProductionMediaReceipt } from './desktopAutomationMediaReceipt';
import { getDesktopAutomationPauseGeneration, isDesktopAutomationPaused, subscribeDesktopAutomationPause } from './desktopAutomationPause';

interface EditorTransportState {
  playback: 'idle' | 'preparing' | 'playing';
  previewOpen: boolean;
  save: 'saved' | 'dirty' | 'saving' | 'failed';
}

type EditorState = {
  closePreview?: () => void;
  readPreviewGeneration?: () => number | undefined;
  autoCameraEnabled?: boolean;
  readTransport?: () => EditorTransportState;
  syncAssetImport?: (snapshot: EditorProjectSnapshot) => Promise<void>;
  canNavigate?: () => boolean;
  lifecycle?: DesktopProjectLifecycle;
  genesisScript?: GenesisScriptActions | null;
  isBusy: () => boolean;
  previewDraft: (
    project: Project,
    shotId: string,
    range?: 'project' | 'shot',
    geometry?: EditorialPreviewGeometry,
    retained?: RetainedRehearsalPreview,
  ) => boolean;
};

type AsyncHandlersModule = typeof import('./desktopAutomationAsyncHandlers');
let asyncHandlersPromise: Promise<AsyncHandlersModule> | undefined;

function loadDesktopAutomationAsyncHandlers(): Promise<AsyncHandlersModule> {
  if (!asyncHandlersPromise) {
    asyncHandlersPromise = import('./desktopAutomationAsyncHandlers').catch((error) => {
      // Never poison subsequent calls on a transient chunk load failure.
      asyncHandlersPromise = undefined;
      throw error;
    });
  }
  return asyncHandlersPromise;
}

function canCoalescePresentation(command: DesktopAutomationRendererRequest['command']): boolean {
  const { name } = command;
  if (name === 'layer.edit') return command.edit.kind === 'visibility' || command.edit.kind === 'transform';
  return name === 'dialogue.update' || name === 'dialogue.anchor' || name === 'dialogue.timing' ||
    name === 'layer.keyframe' || name === 'shot.rename' || name === 'audio.edit' || name === 'camera.edit';
}

function hasFaceBindingOperation(command: DesktopAutomationRendererRequest['command']): boolean {
  if (command.name === 'character.definition.edit') {
    return command.edit.kind === 'face.binding' && Boolean(command.edit.binding);
  }
  if (command.name === 'batch' || command.name === 'sequence') {
    return command.operations.some(
      (step) => step.name === 'character.definition.edit' && step.edit.kind === 'face.binding' && Boolean(step.edit.binding),
    );
  }
  if (command.name === 'rehearsal') {
    if (command.action.kind === 'derive') {
      return command.action.variant.operations.some(
        (step) => step.name === 'character.definition.edit' && step.edit.kind === 'face.binding' && Boolean(step.edit.binding),
      );
    }
    if (command.action.kind === 'start') {
      return command.action.variants.some((variant) =>
        variant.operations.some(
          (step) => step.name === 'character.definition.edit' && step.edit.kind === 'face.binding' && Boolean(step.edit.binding),
        ),
      );
    }
  }
  return false;
}

function requiresAsyncDesktopAutomationHandler(
  request: DesktopAutomationRendererRequest,
  state: EditorState,
  expired: boolean,
): boolean {
  const { command } = request;
  const { name } = command;
  const { genesisScript, lifecycle, syncAssetImport } = state;

  if (!expired && (
    (command.name === 'episode.compile' && command.sheet.version === 1) ||
    command.name === 'episode.retake' ||
    (command.name === 'dialogue.edit' && command.edit.kind === 'voice.bind') ||
    ((command.name === 'dialogue.schedule.plan' || command.name === 'dialogue.schedule.apply') &&
      command.recordingFit === 'existing-gaps')
  )) return true;

  if (command.name === 'rehearsal') {
    if (command.action.kind === 'confirm' && command.action.observeAfter && syncAssetImport) return true;
    if (!expired && (
      command.action.kind === 'occurrence-sound-start' ||
      command.action.kind === 'occurrence-sound-preview' ||
      command.action.kind === 'occurrence-sound-accept' ||
      command.action.kind === 'artwork-return-impact' ||
      command.action.kind === 'voice-audition'
    )) return true;
  }

  if (!expired && (
    name === 'audio.mix.preview' || name === 'audio.mix.apply' ||
    name === 'audio.marker.remove' || name === 'audio.search' ||
    name === 'audio.event.preview' || name === 'audio.event.apply' ||
    name === 'audio.onset'
  )) return true;

  if (
    name === 'dialogue.recording-review.decide' ||
    name === 'dialogue.script-line.voice.preview' ||
    name === 'dialogue.script-line.voice.apply' ||
    name === 'dialogue.voice.splice.preview' ||
    name === 'dialogue.voice.splice.analyze' ||
    (command.name === 'dialogue.edit' && (command.edit.kind === 'voice.splice' || command.edit.kind === 'voice.splice.restore'))
  ) return true;

  if (
    name === 'review.occlusion.check' ||
    name === 'graphic.palette.plan' || name === 'graphic.palette.apply' ||
    name === 'graphic.native.trace.plan' || name === 'graphic.native.trace.apply' ||
    name === 'graphic.native.boolean' || name === 'graphic.native.svg.inspect' || name === 'graphic.native.svg.import' ||
    name === 'graphic.shape.edit' ||
    name === 'fla.parts.import.status' ||
    name === 'character.knee-audition.apply' ||
    name === 'character.appearance.plan' || name === 'character.appearance.apply' || name === 'character.appearance.source' ||
    name === 'arrangement.apply' || name === 'arrangement.plan' ||
    name === 'completion.plan' || name === 'completion.apply' ||
    AUTORIG_COMMAND_NAMES.has(name)
  ) return true;

  if (syncAssetImport && (
    name === 'asset.import' || name === 'asset.delete' ||
    name === 'resource.source' || name === 'resource.preview' || name === 'resource.apply' ||
    name === 'fla.raster.import' || name === 'fla.sound.import' || name === 'fla.snapshot.import' ||
    name === 'fla.video.import' || name === 'fla.sequence.import' || name === 'fla.graphic.import' ||
    name === 'fla.parts.import'
  )) return true;

  if (lifecycle && (
    name === 'project.create' || name === 'project.open' || name === 'project.close' || name === 'project.save'
  )) return true;

  if (genesisScript && (
    name === 'script.plan' || name === 'script.apply' || name === 'script.compare' ||
    name === 'visual.plan' || name === 'visual.apply' || name === 'visual.supplement'
  )) return true;

  return hasFaceBindingOperation(command);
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
        const canCommitLifecycle = () =>
          !disposed && !isDesktopAutomationPaused() && pauseGeneration === getDesktopAutomationPauseGeneration();
        const currentState = latest.current;
        const { genesisScript, canNavigate, syncAssetImport } = currentState;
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

        if (requiresAsyncDesktopAutomationHandler(request, currentState, expired)) {
          dispatching = true;
          void loadDesktopAutomationAsyncHandlers()
            .then((handlers) => handlers.executeAsyncQueuedDesktopAutomation({
              request,
              getState: () => latest.current,
              bridge: bridge!,
              canCommit,
              canCommitLifecycle,
            }))
            .then(result => {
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
          request, currentState.previewDraft, currentState.readPreviewGeneration, currentState.closePreview,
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
        const send = (result: DesktopAutomationResult) => {
          if (!disposed) bridge.respond({ requestId: request.requestId, result });
        };
        const unavailable = () => send({ ok: false, code: 'UNAVAILABLE', message: 'Unable to verify the original production receipt.' });
        if (Date.now() >= request.deadlineMs) { unavailable(); return; }
        const retained = readDesktopAutomationEditReceipt(request) ?? readDesktopProductionMediaReceipt(request);
        if (retained) send(retained);
        else if (actions) {
          void loadDesktopAutomationAsyncHandlers()
            .then((handlers) => handlers.reconcileGenesisProduction(request, actions))
            .then(send, unavailable);
        } else unavailable();
        return;
      }
      if (request.command.name === 'resource.part-source') {
        const command = request.command;
        void loadDesktopAutomationAsyncHandlers()
          .then((handlers) => handlers.readDesktopPartSource(request, command, window.pandaStage.assets))
          .then(result => {
            if (!disposed) bridge.respond({ requestId: request.requestId, result });
          }, () => {
            if (!disposed) bridge.respond({ requestId: request.requestId, result: {
              ok: false, code: 'COMMAND_FAILED', message: 'The part source could not be read.',
            } });
          });
        return;
      }
      if (request.command.name === 'asset.image.read' || request.command.name === 'animation.frame.read' || request.command.name === 'character.appearance.read') {
        const command = request.command;
        void loadDesktopAutomationAsyncHandlers()
          .then((handlers) =>
            command.name === 'asset.image.read'
              ? handlers.readDesktopAssetImage(request, command, window.pandaStage.assets)
              : command.name === 'character.appearance.read'
                ? handlers.readDesktopCharacterAppearance(request, command, window.pandaStage.assets)
                : handlers.readDesktopAnimationFrame(request, command, window.pandaStage.assets),
          )
          .then(result => {
            if (!disposed) bridge.respond({ requestId: request.requestId, result });
          }, () => {
            if (!disposed) bridge.respond({ requestId: request.requestId, result: {
              ok: false, code: 'COMMAND_FAILED', message: 'The asset image could not be read.',
            } });
          });
        return;
      }
      if (request.command.name === 'query' && request.command.target.kind === 'graphic-shape-state' && request.command.target.fromSource) {
        const target = request.command.target;
        void loadDesktopAutomationAsyncHandlers()
          .then((handlers) => handlers.runDesktopGraphicShapeSource(request, target, window.pandaStage.assets))
          .then(result => {
            if (!disposed) bridge.respond({ requestId: request.requestId, result });
          }, () => {
            if (!disposed) bridge.respond({ requestId: request.requestId, result: {
              ok: false, code: 'COMMAND_FAILED', message: 'The graphic shape source could not be read.',
            } });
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
