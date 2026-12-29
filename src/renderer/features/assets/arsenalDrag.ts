import { shotStore } from '../../stores/shotStore';
import { selectionStore } from '../../stores/selectionStore';
import type { EventSound } from '../../../domain/models/eventSound';
import type { StageSize } from './arsenalStaging';
import type { FlaLibraryCandidate } from '../../../shared/fla-library-api';
import { lastValidFrameTime, resolveTimelineFrameTime } from '../../../domain/timeline/frame-grid';
import { pxToTime } from '../timeline/timeGeometry';
import type { Point } from '../../../domain/geometry/viewportTransform';
import { isCurrentAssetBrowserDrop, sameAnimationDropTarget, writeAssetBrowserDropTarget, type AnimationDropTarget } from './AssetDropPayload';

const mime = 'application/x-panda-stage-arsenal';
export type TrialDestination =
  | { kind: 'canvas'; point: Point; prop?: { layerId: string; label: string; fit: StageSize } }
  | { kind: 'part'; point: Point; fit?: StageSize; layerId: string; partId: string; label: string; timeMs: number; playheadMs?: number; autoKey: boolean; selection: ReturnType<typeof captureTrialPartSelection> }
  | { kind: 'timeline'; timeMs: number; layerId?: string; label?: string; sound?: EventSound['target'][] };
export function captureTrialPartSelection() {
  return { scope: selectionStore.getCharacterInstanceEditScope(), layerIds: selectionStore.getSelectedLayerIds(),
    selectedLayerId: selectionStore.getSelectedLayerId(), partId: selectionStore.getSelectedCharacterPartId(),
    instanceSelection: selectionStore.getCharacterInstanceSelection(), tool: selectionStore.getCharacterInstanceTool() };
}

export function isTrialPartSelectionCurrent(captured: ReturnType<typeof captureTrialPartSelection>) {
  const current = captureTrialPartSelection();
  return captured.scope === current.scope && captured.layerIds === current.layerIds &&
    captured.selectedLayerId === current.selectedLayerId && captured.partId === current.partId &&
    captured.instanceSelection === current.instanceSelection && captured.tool === current.tool;
}

type Trial = { type: 'visual' | 'sound'; token: string; navigationGeneration: number; target: AnimationDropTarget; open(destination: TrialDestination): void };
let active: Trial | undefined;
const invalidated = new Set<() => void>();
export function subscribeTrialInvalidation(listener: () => void) {
  invalidated.add(listener);
  return () => { invalidated.delete(listener); };
}
function clearTrial() {
  if (!active) return;
  active = undefined;
  for (const listener of invalidated) listener();
}

// Source paths, preview bytes and import identities stay inside the open library.
export function beginTrialDrag(data: DataTransfer, target: AnimationDropTarget, open: Trial['open'], type: Trial['type'] = 'visual') {
  const trial = { type, token: crypto.randomUUID(), navigationGeneration: shotStore.getNavigationGeneration(), target: { ...target }, open };
  data.effectAllowed = 'copy';
  data.setData(mime, trial.token);
  writeAssetBrowserDropTarget(data, target);
  clearTrial();
  active = trial;
  return () => { if (active === trial) clearTrial(); };
}

export function hasTrialDrag(data: DataTransfer) {
  return !!active && data.types.includes(mime);
}

export function isSoundTrial() { return active?.type === 'sound'; }

// Browser dragover is protected mode: use the live in-process origin for the
// visual marker, and still require the transfer token at actual drop.
export function hasCurrentTrialDrag(data: DataTransfer, target: AnimationDropTarget | null) {
  return !!active && active.navigationGeneration === shotStore.getNavigationGeneration() && hasTrialDrag(data) && sameAnimationDropTarget(active.target, target);
}

export function timelineTrialTime(input: { clientX: number; trackLeft: number; labelWidth: number; pixelsPerMs: number;
  durationMs: number; fps: number; visibleTrackLeft?: number }): number | null {
  const x = input.clientX - input.trackLeft - input.labelWidth;
  if (input.visibleTrackLeft !== undefined && input.clientX < input.visibleTrackLeft + input.labelWidth) return null;
  if (!Number.isFinite(x) || x < 0 || input.pixelsPerMs <= 0 || x >= input.durationMs * input.pixelsPerMs || input.durationMs <= 0) return null;
  return Math.min(lastValidFrameTime(input.durationMs - 1, input.fps),
    resolveTimelineFrameTime(pxToTime(x, input.pixelsPerMs), input.durationMs, input.fps));
}

export function dropTrial(data: DataTransfer, target: AnimationDropTarget | null, destination: TrialDestination) {
  const trial = active;
  if (!trial || (trial.type === 'sound') !== (destination.kind === 'timeline' && !!destination.sound) || trial.navigationGeneration !== shotStore.getNavigationGeneration() || data.getData(mime) !== trial.token || !target || !sameAnimationDropTarget(trial.target, target) || !isCurrentAssetBrowserDrop(data, target)) return false;
  clearTrial();
  trial.open(destination);
  return true;
}

// This key is a renderer-only comparison hint, not an import receipt. Native
// preparation still validates the chosen preview and source bytes.
export function trialCandidateIdentity(item: FlaLibraryCandidate) {
  return JSON.stringify([item.relativePath, item.sourceVersion, item.archiveEntry, item.sourceTimelineIndex, item.libraryItemName, item.code]);
}
export function canOpenTrialSource(button: HTMLButtonElement, identity: string, frame?: string) {
  return button.isConnected && button.draggable && !button.disabled && button.dataset.trialCandidate === identity &&
    button.dataset.trialFrame === frame;
}
