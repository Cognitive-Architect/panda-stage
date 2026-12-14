import { sameAnimationTarget } from './models/animationCore';
import type { AnimationKey, Shot } from './models';

function nextKey<T extends { timeMs: number }>(keys: readonly T[], boundary: number): T | undefined {
  return keys.reduce<T | undefined>((next, key) =>
    key.timeMs > boundary && (!next || key.timeMs < next.timeMs) ? key : next, undefined);
}

const evaluationViews = new WeakMap<Shot, Shot>();

/**
 * Retained future keys are interpolation endpoints, not editable keys or extra
 * timeline output. Only a still-active track can use its immediate successor.
 */
export function shotWithRetainedInterpolation(shot: Shot): Shot {
  const retained = shot.retainedBeyondDuration;
  if (!retained) return shot;
  const cached = evaluationViews.get(shot);
  if (cached) return cached;
  const duration = shot.durationMs;
  const cameraKey = shot.camera?.keys.length ? nextKey(retained.cameraKeys, duration) : undefined;
  const eventEnds = new Map(retained.timelineEvents.map(event => [event.id, event.endMs]));
  const evaluationShot: Shot = {
    ...shot,
    timelineEvents: shot.timelineEvents.map(event => {
      const endMs = eventEnds.get(event.id);
      return event.endMs === duration && endMs !== undefined && endMs > duration ? { ...event, endMs } : event;
    }),
    ...(cameraKey && shot.camera ? { camera: { ...shot.camera, keys: [...shot.camera.keys, cameraKey] } } : {}),
    layers: shot.layers.map(layer => {
      const motion = retained.motionKeys.filter(entry => entry.layerId === layer.id);
      const control = retained.controllerKeys?.filter(entry => entry.layerId === layer.id) ?? [];
      const depthKey = layer.depthKeys?.length
        ? nextKey((retained.depthKeys ?? []).filter(entry => entry.layerId === layer.id).map(entry => entry.key), duration)
        : undefined;
      function appendNext<T extends AnimationKey>(keys: T[], retainedKeys: T[]): T[] {
        const successor = keys.length ? nextKey(retainedKeys, duration) : undefined;
        return successor ? [...keys, successor] : keys;
      }
      if (!motion.length && !control.length && !depthKey) return layer;
      return {
        ...layer,
        ...(depthKey ? { depthKeys: [...(layer.depthKeys ?? []), depthKey] } : {}),
        ...(layer.shotMotion && motion.length ? { shotMotion: {
          ...layer.shotMotion,
          tracks: layer.shotMotion.tracks.map(track => ({
            ...track,
            keys: appendNext(track.keys, motion.filter(entry => entry.property === track.property &&
              sameAnimationTarget(entry.target, track.target)).map(entry => entry.key)),
          })),
        } } : {}),
        ...(layer.controllerTracks && control.length ? { controllerTracks: layer.controllerTracks.map(track => ({
          ...track,
          keys: appendNext(track.keys, control.filter(entry => entry.controllerId === track.controllerId &&
            (entry.axis ?? 'x') === track.axis).map(entry => entry.key)),
        })) } : {}),
      };
    }),
  };
  evaluationViews.set(shot, evaluationShot);
  return evaluationShot;
}
