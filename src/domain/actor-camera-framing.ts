import { evaluateShotAtTime } from './evaluate-shot-at-time';
import { clampCamera } from './resolve-speaker-focus-camera';
import { solveCameraCenterForWorldPoint } from './camera-projection';
import { measureShotLayerWorldBounds } from './layout/layerAlignDistribute';
import type { DirectorCameraRequest } from './models/editorialCameraCut';
import type { Project } from './models/project';
import type { Shot } from './models/shot';
import type { ShotCameraKey, ShotCameraOverride } from './models/shotCamera';
import { compareCameraDrawingLayers, prepareShotCamera, resolveLayerCameraTransform } from './shot-camera';
import { frameIndexForTimeMs, frameTimeMs } from './timeline/frame-grid';

/** Shared by the director take and script planners. Measurements use the actual animated actor and drawing order. */
export function planActorCameraKeys(project: Project, shot: Shot,
  input: Pick<DirectorCameraRequest, 'actorLayerId' | 'startMs' | 'endMs' | 'framing' | 'horizontal' | 'followDelayFrames'> & { keepOnStage?: boolean },
  automatic: boolean) {
  const { startMs: start, endMs: end } = input;
  const actor = shot.layers.find(row => row.id === input.actorLayerId && row.source.kind === 'character');
  if (!actor || actor.locked) throw new Error('请选择未锁定的明确演员。');
  const first = frameIndexForTimeMs(start, project.fps);
  const last = frameIndexForTimeMs(end, project.fps);
  if (last - first > 720) throw new Error('请将一次摄影候选限定在720帧以内。');
  // A camera-less Shot inherits the caller's live camera choice; no fixed
  // sample can represent that automatic base throughout the original clock.
  // Only simple explicit static/manual originals need a held fallback pose.
  const pose = automatic ? undefined : prepareShotCamera(project, shot, 'static')(start);
  const original = { centerX: pose?.centerX ?? project.width / 2, centerY: pose?.centerY ?? project.height / 2,
    zoom: pose?.zoom ?? 1, rotationDeg: 0 };
  const measure = (time: number) => {
    const all = measureShotLayerWorldBounds(project, shot, time);
    const target = all.measurements.get(actor.id);
    if (!target || target.cameraSpace !== 'world' || target.evaluated.parentSpaceUnavailable || target.evaluated.parentAttachmentFallback ||
      target.evaluated.opacity <= 0 || (target.evaluated.effectiveDepth ?? 0) !== 0) return undefined;
    // Draw order is the evaluated renderer order, not the authored Z index.
    // An unavailable visible foreground, screen-space or differently projected
    // plane is not evidence that the actor is unobstructed.
    const evaluated = evaluateShotAtTime(shot, time, project).layers;
    for (const layer of evaluated) {
      if (layer.id === actor.id || layer.control || !layer.visible || layer.opacity <= 0) continue;
      if (layer.parentSpaceUnavailable || layer.parentAttachmentFallback) return undefined;
      if (compareCameraDrawingLayers(layer, target.evaluated) < 0) continue;
      const other = all.measurements.get(layer.id);
      if (!other) return undefined;
      const a = target.worldBounds, b = other.worldBounds;
      if (other.cameraSpace !== 'world' || (other.evaluated.effectiveDepth ?? 0) !== 0 ||
        a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY) return undefined;
    }
    return target;
  };
  const fit = input.framing === 'wide' ? .4 : input.framing === 'medium' ? .72 : .9;
  const horizontal = input.horizontal === 'left' ? .35 : input.horizontal === 'right' ? .65 : .5;
  const firstTarget = measure(start);
  const keys: ShotCameraKey[] = [];
  const fallbackFrames: number[] = [];
  const overrides: ShotCameraOverride[] = [];
  let overrideStart: number | undefined;
  const closeOverride = (endMs: number) => {
    if (overrideStart === undefined) return;
    overrides.push({ id: crypto.randomUUID(), startMs: overrideStart, endMs, blendInMs: 0, blendOutMs: 0 });
    overrideStart = undefined;
  };
  if (!automatic && start > 0) keys.push({ ...original, timeMs: 0, interpolationToNext: 'step' });
  for (let frame = first; frame < last; frame++) {
    const timeMs = frameTimeMs(frame, project.fps);
    const target = frame === first ? firstTarget : measure(timeMs);
    const aim = input.followDelayFrames === undefined ? firstTarget
      : input.followDelayFrames === 0 ? target
      : measure(frameTimeMs(Math.max(first, frame - input.followDelayFrames), project.fps));
    const bounds = aim?.worldBounds;
    const zoom = bounds ? Math.min(4, fit * project.height / Math.max(1, bounds.height),
      2 * Math.min(horizontal, 1 - horizontal) * project.width / Math.max(1, bounds.width)) : original.zoom;
    const center = bounds && solveCameraCenterForWorldPoint(bounds.centerX, bounds.centerY, project.width, project.height,
      zoom, 0, 'world', horizontal);
    const framing = center && { ...center, zoom };
    // A hard clamp alone freezes the camera as soon as the actor nears a side.
    // Map the actor's horizontal travel to the available camera travel instead.
    if (input.keepOnStage && framing && bounds && zoom > 1 && bounds.width < project.width) {
      const viewWidth = project.width / zoom;
      const position = bounds.minX / (project.width - bounds.width);
      framing.centerX = viewWidth / 2 + position * (project.width - viewWidth);
    }
    const cameraPose = target && framing ? {
      ...(input.keepOnStage ? clampCamera(framing, project.width, project.height) : framing),
      rotationDeg: 0,
    } : original;
    // If delayed aim loses the full actor from the actual camera view, retain the original.
    const transform = target && resolveLayerCameraTransform(target.evaluated, cameraPose, project.width, project.height);
    const fits = target && transform && target.worldBounds.minX * transform.scaleX + transform.x - transform.offsetX * transform.scaleX >= -1e-5 &&
      target.worldBounds.maxX * transform.scaleX + transform.x - transform.offsetX * transform.scaleX <= project.width + 1e-5 &&
      target.worldBounds.minY * transform.scaleY + transform.y - transform.offsetY * transform.scaleY >= -1e-5 &&
      target.worldBounds.maxY * transform.scaleY + transform.y - transform.offsetY * transform.scaleY <= project.height + 1e-5;
    const accepted = !!(target && center && fits);
    if (!accepted) fallbackFrames.push(timeMs);
    if (automatic) {
      if (!accepted) { closeOverride(timeMs); continue; }
      overrideStart ??= timeMs;
    }
    const key: ShotCameraKey = { ...(accepted ? cameraPose : original), timeMs, interpolationToNext: 'step' };
    const prior = keys.at(-1);
    if (!prior || prior.centerX !== key.centerX || prior.centerY !== key.centerY || prior.zoom !== key.zoom) keys.push(key);
  }
  if (fallbackFrames.length === last - first) throw new Error('所选范围没有可核对的演员构图，请保留原机位。');
  closeOverride(end);
  if (!automatic) keys.push({ ...original, timeMs: end, interpolationToNext: 'step' });
  return { actor, keys, overrides, fallbackFrames };
}
