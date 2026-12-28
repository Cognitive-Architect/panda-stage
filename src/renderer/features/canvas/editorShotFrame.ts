import {
  evaluatePreparedShotAtTime, prepareShotCached,
  type EvaluatedLayer, type EvaluatedShot, type PreparedShot, type Project, type Shot,
} from '../../../domain';

// One raw authoring frame per immutable input. Canvas-only dialogue projection,
// the reference pose at zero and preview drafts are applied *after* this lookup.
const frames = new WeakMap<PreparedShot, {
  timeMs: number;
  shot: EvaluatedShot;
  byId?: ReadonlyMap<string, EvaluatedLayer>;
}>();

function frame(shot: Shot, timeMs: number, project: Project) {
  const prepared = prepareShotCached(project, shot);
  let cached = frames.get(prepared);
  if (!cached || cached.timeMs !== timeMs) {
    cached = { timeMs, shot: evaluatePreparedShotAtTime(prepared, timeMs) };
    frames.set(prepared, cached);
  }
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
