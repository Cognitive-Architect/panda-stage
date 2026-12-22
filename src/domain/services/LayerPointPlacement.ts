import { invertAffineMatrix, projectAffinePoint } from '../../shared/affine-matrix';
import { insertAnimationTrackSample } from '../evaluate-animation-core';
import { evaluateLayerPreTrackState, evaluatePreparedShotAtTime } from '../evaluate-shot-at-time';
import type { Point } from '../geometry/viewportTransform';
import { createLayerAnimationClip, evaluateLayerRelativeMotionValues, layerPivotStageVector, layerRootMotionClip,
  rootMotionLocalPivot, solveLayerRelativeOffsetForStagePoint } from '../layer-animation';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { AnimationProperty, AnimationTrack, Project } from '../models';
import { prepareShot } from '../prepared-shot';
import { prepareShotCamera, resolveLayerCameraTransform } from '../shot-camera';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';
import { konvaTransformToMatrix } from './StagePickService';

type Placement = {
  timeMs: number; localPoint: Point; stagePoint: Point;
  rotationDeg?: number; scaleX?: number; scaleY?: number;
};

/** Move a layer or its direct controller so an authored local point lands on
 * a stage mark. Resolve every pose against the original animation, so adding
 * an earlier key cannot silently change the scale of a later contact. */
export function planLayerPointKeys(
  project: Project,
  shotId: string,
  layerId: string,
  anchorLayerId: string,
  keys: readonly Placement[],
  options?: { readonly stagePointSpace?: 'world' | 'stage'; readonly throughCamera?: boolean },
) {
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === layerId);
  const anchor = shot?.layers.find(row => row.id === anchorLayerId);
  if (!shot || !layer || !anchor) throw new Error('找不到动作图层或接触点图层。');
  const clip = layerRootMotionClip(layer);
  const pivot = clip ? rootMotionLocalPivot(clip) : { x: 0, y: 0 };
  const prepared = prepareShot(project, shot);
  const sampleCamera = options?.stagePointSpace === 'stage' && options.throughCamera !== false
    ? prepareShotCamera(project, shot, 'static')
    : undefined;
  // If any key in this batch edits rotation or scale, pin that channel on every
  // key in the batch so an earlier contact cannot silently alter a later one.
  const touchesRotation = keys.some(key => key.rotationDeg !== undefined);
  const touchesScaleX = keys.some(key => key.scaleX !== undefined);
  const touchesScaleY = keys.some(key => key.scaleY !== undefined);
  return keys.map(key => {
    const { timeMs } = key;
    if (anchor !== layer && resolveLayerParentBindingAtTime(anchor, timeMs).parentLayerId !== layerId) {
      throw new Error(`${timeMs} ms 时，接触点图层没有绑定到所选动作图层。`);
    }
    const poses = evaluatePreparedShotAtTime(prepared, timeMs).layers;
    const root = poses.find(pose => pose.id === layerId);
    const source = poses.find(pose => pose.id === anchorLayerId);
    if (!root || !source || [root, source].some(pose => pose.parentSpaceUnavailable ||
      pose.parentAttachmentFallback || pose.effectiveCameraSpace === 'screen')) {
      throw new Error(`${timeMs} ms 时无法读取接触点的舞台位置。`);
    }
    const inverse = invertAffineMatrix(evaluatedLayerWorldMatrix(root));
    const parent = root.parentSpace && invertAffineMatrix(root.parentSpace);
    if (!inverse || parent === null) throw new Error('当前图层或父级变换不可逆。');
    let worldPoint = key.stagePoint;
    if (sampleCamera) {
      const projection = resolveLayerCameraTransform(source, sampleCamera(timeMs), project.width, project.height);
      const cameraInverse = projection ? invertAffineMatrix(konvaTransformToMatrix(projection)) : null;
      if (!cameraInverse) throw new Error(`${timeMs} ms 时无法把画面坐标换算回世界坐标。`);
      worldPoint = projectAffinePoint(cameraInverse, key.stagePoint);
    }
    const local = anchor === layer ? key.localPoint
      : projectAffinePoint(inverse, projectAffinePoint(evaluatedLayerWorldMatrix(source), key.localPoint));
    const target = parent ? projectAffinePoint(parent, worldPoint) : worldPoint;
    const pre = evaluateLayerPreTrackState(shot, layer, timeMs, project);
    const base = { ...pre.motion.displayPosition, scaleX: pre.scaleX, scaleY: pre.scaleY, rotationDeg: pre.rotationDeg };
    const current = evaluateLayerRelativeMotionValues(clip, layerId, timeMs);
    const rotation = key.rotationDeg ?? current['transform.rotationDeg'];
    const sx = key.scaleX ?? current['transform.scaleX'];
    const sy = key.scaleY ?? current['transform.scaleY'];
    const arm = layerPivotStageVector(local, base.rotationDeg + rotation, base.scaleX * sx, base.scaleY * sy, pre.flipX);
    const offset = solveLayerRelativeOffsetForStagePoint(pivot, base, pre.flipX, rotation, sx, sy,
      { x: target.x - arm.x, y: target.y - arm.y });
    return {
      timeMs,
      values: {
        'transform.offsetX': offset.offsetX!,
        'transform.offsetY': offset.offsetY!,
        ...(touchesRotation ? { 'transform.rotationDeg': rotation } : {}),
        ...(touchesScaleX ? { 'transform.scaleX': sx } : {}),
        ...(touchesScaleY ? { 'transform.scaleY': sy } : {}),
      },
    };
  });
}

/**
 * Split existing curves at prev/next neighbor frames using `insertAnimationTrackSample`
 * so isolating a single-frame placement preserves step holds, easing curves, and
 * untouched transform properties on both sides of the target frame.
 */
export function insertIsolatedPlacementGuards(
  project: Project,
  shotId: string,
  layerId: string,
  keys: readonly { readonly timeMs: number; readonly values: Partial<Record<AnimationProperty, number>> }[],
): Project {
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === layerId);
  if (!shot || !layer) throw new Error('找不到动作图层。');
  if (shot.backgroundLayerId === layerId || layer.locked) {
    throw new Error('已锁定或背景图层不能逐帧落点。');
  }
  const authoredTimes = new Set(keys.map(row => row.timeMs));
  const maxFrameMs = lastValidFrameTime(shot.durationMs, project.fps);
  const guardTimes = new Set<number>();
  for (const row of keys) {
    const frame = frameIndexForTimeMs(row.timeMs, project.fps);
    if (frame > 0) {
      const prevMs = frameTimeMs(frame - 1, project.fps);
      if (!authoredTimes.has(prevMs)) guardTimes.add(prevMs);
    }
    const nextMs = frameTimeMs(frame + 1, project.fps);
    if (nextMs <= maxFrameMs && !authoredTimes.has(nextMs)) guardTimes.add(nextMs);
  }
  const sortedGuards = [...guardTimes].sort((a, b) => a - b);
  if (sortedGuards.length === 0) return project;

  const properties = new Set<AnimationProperty>();
  for (const key of keys) {
    for (const property of Object.keys(key.values) as AnimationProperty[]) {
      if (key.values[property] !== undefined) properties.add(property);
    }
  }
  const baseClip = layerRootMotionClip(layer) ?? createLayerAnimationClip(project, shotId, layerId);
  const tracks = baseClip.tracks.map(track => ({ ...track, keys: [...track.keys] }));
  const target = { kind: 'layer' as const, layerId };

  for (const property of properties) {
    let track: AnimationTrack | undefined = tracks.find(
      row => row.target.kind === 'layer' && row.target.layerId === layerId && row.property === property,
    );
    if (!track) {
      track = {
        target,
        property,
        keys: [{
          timeMs: 0,
          value: property === 'transform.scaleX' || property === 'transform.scaleY' ? 1 : 0,
          interpolationToNext: 'linear',
        }],
      };
      tracks.push(track);
    }
    let nextKeys = track.keys;
    for (const guardMs of sortedGuards) {
      if (nextKeys.some(entry => entry.timeMs === guardMs && entry.dialogueAnchorId)) continue;
      nextKeys = insertAnimationTrackSample(nextKeys, guardMs);
    }
    track.keys = nextKeys;
  }

  return {
    ...project,
    shots: project.shots.map(row => row.id !== shotId ? row : {
      ...row,
      layers: row.layers.map(entry => entry.id !== layerId ? entry : {
        ...entry,
        shotMotion: { ...baseClip, tracks },
      }),
    }),
  };
}
