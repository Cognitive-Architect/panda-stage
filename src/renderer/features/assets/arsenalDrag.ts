import type { FlaLibraryCandidate } from '../../../shared/fla-library-api';
import type { Point } from '../../../domain/geometry/viewportTransform';
import { isCurrentAssetBrowserDrop, sameAnimationDropTarget, writeAssetBrowserDropTarget, type AnimationDropTarget } from './AssetDropPayload';

const mime = 'application/x-panda-stage-arsenal';
type Trial = { token: string; target: AnimationDropTarget; open(point: Point): void };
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
export function beginTrialDrag(data: DataTransfer, target: AnimationDropTarget, open: Trial['open']) {
  const trial = { token: crypto.randomUUID(), target: { ...target }, open };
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

// Browser dragover is protected mode: use the live in-process origin for the
// visual marker, and still require the transfer token at actual drop.
export function hasCurrentTrialDrag(data: DataTransfer, target: AnimationDropTarget | null) {
  return !!active && hasTrialDrag(data) && sameAnimationDropTarget(active.target, target);
}

export function dropTrial(data: DataTransfer, target: AnimationDropTarget | null, point: Point) {
  const trial = active;
  if (!trial || data.getData(mime) !== trial.token || !target || !sameAnimationDropTarget(trial.target, target) || !isCurrentAssetBrowserDrop(data, target)) return false;
  clearTrial();
  trial.open(point);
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
