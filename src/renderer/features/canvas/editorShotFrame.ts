import {
  evaluatePreparedShotAtTime, prepareShotCached,
  type EvaluatedLayer, type EvaluatedShot, type PreparedShot, type Project, type Shot,
} from '../../../domain';

// Reuse a short loop in the current shot, never a separate window for each
// undo snapshot. Keep projections, reference poses and drafts out of this cache.
interface Frame {
  shot: EvaluatedShot;
  byId?: ReadonlyMap<string, EvaluatedLayer>;
}
let recent = new WeakMap<PreparedShot, Map<number, Frame>>();

function frame(shot: Shot, timeMs: number, project: Project) {
  const prepared = prepareShotCached(project, shot);
  let frames = recent.get(prepared);
  if (!frames) {
    frames = new Map();
    recent = new WeakMap([[prepared, frames]]);
  }
  let cached = frames.get(timeMs);
  if (cached) frames.delete(timeMs);
  else {
    cached = { shot: evaluatePreparedShotAtTime(prepared, timeMs) };
    // Two seconds at 24 fps for a normal shot, fewer for very dense scenes.
    const limit = Math.min(48, Math.max(2, Math.floor(960 / Math.max(1, shot.layers.length))));
    if (frames.size >= limit) frames.delete(frames.keys().next().value!);
  }
  frames.set(timeMs, cached);
  return cached;
}

export function editorShotAtTime(shot: Shot, timeMs: number, project: Project): EvaluatedShot {
  return frame(shot, timeMs, project).shot;
}

export function editorLayerAtTime(shot: Shot, timeMs: number, project: Project, layerId: string) {
  const current = frame(shot, timeMs, project);
  current.byId ??= new Map(current.shot.layers.map(layer => [layer.id, layer]));
  return current.byId.get(layerId);
}
