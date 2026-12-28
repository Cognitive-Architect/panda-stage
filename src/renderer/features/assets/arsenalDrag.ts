import type { Point } from '../../../domain/geometry/viewportTransform';
import { isCurrentAssetBrowserDrop, writeAssetBrowserDropTarget, type AnimationDropTarget } from './AssetDropPayload';

const mime = 'application/x-panda-stage-arsenal';
type Trial = { token: string; open(point: Point): void };
let active: Trial | undefined;

// Source paths, preview bytes and import identities stay inside the open library.
export function beginTrialDrag(data: DataTransfer, target: AnimationDropTarget, open: Trial['open']) {
  const trial = { token: crypto.randomUUID(), open };
  data.effectAllowed = 'copy';
  data.setData(mime, trial.token);
  writeAssetBrowserDropTarget(data, target);
  active = trial;
  return () => { if (active === trial) active = undefined; };
}

export function hasTrialDrag(data: DataTransfer) {
  return !!active && data.types.includes(mime);
}

export function dropTrial(data: DataTransfer, target: AnimationDropTarget | null, point: Point) {
  const trial = active;
  if (!trial || data.getData(mime) !== trial.token || !target || !isCurrentAssetBrowserDrop(data, target)) return false;
  active = undefined;
  trial.open(point);
  return true;
}
