import type { EvaluatedAnimationValue } from './evaluate-animation-core';
import {
  evaluateTargetMotionValues,
  type AnimationMotionValues,
} from './animation-track-ops';
import { isFlaGraphicDefinition } from './models/animation';
import {
  LayerTargetBasisSchema,
  TargetLocalPivotSchema,
  sameAnimationTarget,
  type ShotMotion,
  type LayerTargetBasis,
  type LayerTargetRef,
  type TargetLocalPivot,
} from './models/animationCore';
import type { Project } from './models/project';
import type { Layer } from './models/layer';
import type { Shot } from './models/shot';

export interface LayerBasePose {
  readonly x: number;
  readonly y: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly rotationDeg: number;
}

export function canAuthorLayerRootMotion(layer: Layer): boolean {
  return Boolean(
    layer.source.kind === 'control' ||
    layer.parentLayerId ||
    layer.parentSpaceOffset ||
    layer.parentKeys?.length ||
    layer.shotMotion?.tracks.some(({ target }) => target.kind === 'layer') ||
    layer.depth !== undefined ||
    layer.depthKeys?.length ||
    layer.cameraSpace === 'screen',
  );
}

/**
 * A plain foreground image can start a native root track. Keep existing
 * Position Move chains on their original editor rather than hiding their keys.
 */
export function canInsertLayerRootMotion(shot: Shot, layer: Layer): boolean {
  return layer.id !== shot.backgroundLayerId && (canAuthorLayerRootMotion(layer) ||
    (layer.source.kind === 'asset' && !shot.timelineEvents.some(event => event.layerId === layer.id && event.type === 'move')));
}

export function findLayerMotionGraphic(project: Project, layer: Layer) {
  const source = layer.source;
  if (source.kind !== 'animation') return undefined;
  const definition = project.animations.find(({ id }) => id === source.animationId);
  return definition && isFlaGraphicDefinition(definition) ? definition : undefined;
}

export function layerRootMotionClip(layer: Layer): ShotMotion | undefined {
  const motion = layer.shotMotion;
  return motion?.graphicBasis || motion?.tracks.some(({ target }) => target.kind === 'layer') ? motion : undefined;
}

export function withoutLiveLayerRootTracks(motion: ShotMotion | undefined): ShotMotion | undefined {
  if (!motion || motion.graphicBasis) return motion;
  const tracks = motion.tracks.filter(({ target }) => target.kind !== 'layer');
  return tracks.length || motion.adaptiveBasis || motion.nodeBases ? { ...motion, tracks } : undefined;
}

export function remapLayerMotionOwner(layer: Layer, layerId: string): Pick<Layer, 'shotMotion'> {
  const motion = layer.shotMotion;
  return motion ? { shotMotion: remapShotMotionOwner(motion, layerId) } : {};
}

export function remapShotMotionOwner(motion: ShotMotion, layerId: string): ShotMotion {
  const remap = <T extends { target: { layerId: string } }>(entry: T): T => ({
    ...entry, target: { ...entry.target, layerId },
  });
  return {
    tracks: motion.tracks.map(remap),
    ...(motion.graphicBasis ? { graphicBasis: remap(motion.graphicBasis) } : {}),
    ...(motion.adaptiveBasis ? {
      adaptiveBasis: { ...motion.adaptiveBasis, parts: motion.adaptiveBasis.parts.map(remap) },
    } : {}),
    ...(motion.nodeBases ? { nodeBases: motion.nodeBases.map(remap) } : {}),
  };
}

/** Freeze the real Graphic basis. Ordinary Layer roots continue to use their live transform. */
export function createLayerAnimationClip(project: Project, shotId: string, layerId: string): ShotMotion {
  const shot = project.shots.find((entry) => entry.id === shotId);
  const layer = shot?.layers.find((entry) => entry.id === layerId);
  const definition = layer && findLayerMotionGraphic(project, layer);
  if (shot && layer && !definition && canInsertLayerRootMotion(shot, layer)) return { ...layer.shotMotion, tracks: layer.shotMotion?.tracks ?? [] };
  if (!layer || layer.source.kind !== 'animation') {
    throw new Error('对象动作关键帧需要普通动画图层。');
  }
  if (!definition) {
    throw new Error('对象动作关键帧仅支持 FLA 图形（Graphic）图层。');
  }
  if (layer.shotMotion?.graphicBasis) return { ...layer.shotMotion };
  return {
    tracks: layer.shotMotion?.tracks ?? [],
    graphicBasis: LayerTargetBasisSchema.parse({
      target: { kind: 'layer', layerId },
      animationId: definition.id,
      baseTransform: {
        x: layer.x,
        y: layer.y,
        scaleX: layer.scaleX,
        scaleY: layer.scaleY,
        rotationDeg: layer.rotationDeg,
      },
      sourceCanvas: {
        width: definition.source.canvas.width,
        height: definition.source.canvas.height,
      },
      pivot: {
        space: 'target-local',
        x: definition.source.canvas.width / 2,
        y: definition.source.canvas.height / 2,
      },
    }),
  };
}

export function resolveLayerAnimationBasis(motion: ShotMotion, target: LayerTargetRef): LayerTargetBasis {
  const basis = motion.graphicBasis;
  if (!basis || !sameAnimationTarget(basis.target, target)) {
    throw new Error('Unknown Layer animation target ' + target.layerId + '.');
  }
  return basis;
}

export function rootMotionLocalPivot(motion: ShotMotion): { x: number; y: number } {
  const basis = motion.graphicBasis;
  return basis ? layerPivotLocalOffset(basis.pivot, basis.sourceCanvas) : { x: 0, y: 0 };
}

/** Recalibrating the frozen pivot is allowed only before non-neutral keys are authored. */
export function layerHasNonNeutralMotion(clip: ShotMotion, target: LayerTargetRef): boolean {
  return clip.tracks.some(
    (track) =>
      sameAnimationTarget(track.target, target) &&
      track.keys.some(
        (key) =>
          key.value !==
          (track.property === 'transform.scaleX' ||
          track.property === 'transform.scaleY'
            ? 1
            : 0),
      ),
  );
}

export function recalibrateLayerAnimationPivot(
  clip: ShotMotion,
  target: LayerTargetRef,
  pivot: TargetLocalPivot,
): ShotMotion {
  const basis = resolveLayerAnimationBasis(clip, target);
  if (layerHasNonNeutralMotion(clip, target)) {
    throw new Error(
      'Animation pivot is fixed after non-neutral animation is authored; clear the target animation before recalibrating.',
    );
  }
  const safePivot = TargetLocalPivotSchema.parse(pivot);
  return {
    ...clip,
    graphicBasis: { ...basis, pivot: safePivot },
  };
}

export function syncLayerAnimationClipBasis(
  clip: ShotMotion,
  layerId: string,
  baseTransform: LayerBasePose,
): ShotMotion {
  const basis = clip.graphicBasis;
  if (!basis || basis.target.layerId !== layerId) return clip;
  const { x, y, scaleX, scaleY, rotationDeg } = baseTransform;
  return {
    ...clip,
    graphicBasis: LayerTargetBasisSchema.parse({ ...basis, baseTransform: { x, y, scaleX, scaleY, rotationDeg } }),
  };
}

/** Copy the Graphic motion under a new Layer owner and synchronize its static transform. */
export function duplicateLayerAnimationClip(clip: ShotMotion, targetLayerId: string, baseTransform: LayerBasePose): ShotMotion {
  return syncLayerAnimationClipBasis(remapShotMotionOwner(structuredClone(clip), targetLayerId), targetLayerId, baseTransform);
}

/** Center-anchor mapping from target-local source-canvas coordinates to Layer-local space. */
export function layerPivotLocalOffset(
  pivot: TargetLocalPivot,
  sourceCanvas: { readonly width: number; readonly height: number },
): { readonly x: number; readonly y: number } {
  return {
    x: pivot.x - sourceCanvas.width / 2,
    y: pivot.y - sourceCanvas.height / 2,
  };
}

/** Stage offset from the Layer anchor to `localPivot` under `(rotationDeg, scaleX, scaleY, flipX)`. */
export function layerPivotStageVector(
  localPivot: { readonly x: number; readonly y: number },
  rotationDeg: number,
  scaleX: number,
  scaleY: number,
  flipX: boolean,
): { readonly x: number; readonly y: number } {
  if (localPivot.x === 0 && localPivot.y === 0) {
    return { x: 0, y: 0 };
  }
  const signedScaleX = flipX ? -scaleX : scaleX;
  const radians = (rotationDeg * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const px = signedScaleX * localPivot.x;
  const py = scaleY * localPivot.y;
  return {
    x: px * cos - py * sin,
    y: px * sin + py * cos,
  };
}

function motionValuesFromEvaluated(
  target: LayerTargetRef,
  values: readonly EvaluatedAnimationValue[],
): AnimationMotionValues {
  let offsetX = 0;
  let offsetY = 0;
  let rotationDeg = 0;
  let scaleX = 1;
  let scaleY = 1;
  for (const entry of values) {
    if (!sameAnimationTarget(entry.target, target)) continue;
    switch (entry.property) {
      case 'transform.offsetX':
        offsetX = entry.value;
        break;
      case 'transform.offsetY':
        offsetY = entry.value;
        break;
      case 'transform.rotationDeg':
        rotationDeg = entry.value;
        break;
      case 'transform.scaleX':
        scaleX = entry.value;
        break;
      case 'transform.scaleY':
        scaleY = entry.value;
        break;
    }
  }
  return {
    'transform.offsetX': offsetX,
    'transform.offsetY': offsetY,
    'transform.rotationDeg': rotationDeg,
    'transform.scaleX': scaleX,
    'transform.scaleY': scaleY,
  };
}

/**
 * Compose relative Layer Track values onto a pre-track Layer pose
 * (`Static/Basis -> legacy Move/Scale -> legacy Shake`) around the frozen pivot.
 */
export function composeAnimatedLayerTransform(
  basis: LayerTargetBasis | LayerTargetRef,
  preTrackPose: LayerBasePose,
  flipX: boolean,
  values: readonly EvaluatedAnimationValue[],
): LayerBasePose {
  const motion = motionValuesFromEvaluated('target' in basis ? basis.target : basis, values);
  const rotationDeg =
    preTrackPose.rotationDeg + motion['transform.rotationDeg'];
  const scaleX = preTrackPose.scaleX * motion['transform.scaleX'];
  const scaleY = preTrackPose.scaleY * motion['transform.scaleY'];
  const localPivot = 'pivot' in basis ? layerPivotLocalOffset(basis.pivot, basis.sourceCanvas) : { x: 0, y: 0 };
  const vBase = layerPivotStageVector(
    localPivot,
    preTrackPose.rotationDeg,
    preTrackPose.scaleX,
    preTrackPose.scaleY,
    flipX,
  );
  const vFinal = layerPivotStageVector(
    localPivot,
    rotationDeg,
    scaleX,
    scaleY,
    flipX,
  );
  const x = preTrackPose.x + vBase.x + motion['transform.offsetX'] - vFinal.x;
  const y = preTrackPose.y + vBase.y + motion['transform.offsetY'] - vFinal.y;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(rotationDeg) ||
    !Number.isFinite(scaleX) ||
    !Number.isFinite(scaleY) ||
    scaleX <= 0 ||
    scaleY <= 0
  ) {
    throw new Error('Animation produced a non-finite or degenerate Layer transform.');
  }
  return { x, y, scaleX, scaleY, rotationDeg };
}

/** Back-solve relative Layer Track offsetX/Y for a desired stage anchor point under pivot/rotation/scale/flipX. */
export function solveLayerRelativeOffsetForStagePoint(
  localPivot: { readonly x: number; readonly y: number },
  prePose: LayerBasePose,
  flipX: boolean,
  relRotationDeg: number,
  relScaleX: number,
  relScaleY: number,
  stagePoint: { readonly x?: number; readonly y?: number },
): { readonly offsetX?: number; readonly offsetY?: number } {
  const vBase = layerPivotStageVector(
    localPivot,
    prePose.rotationDeg,
    prePose.scaleX,
    prePose.scaleY,
    flipX,
  );
  const vFinal = layerPivotStageVector(
    localPivot,
    prePose.rotationDeg + relRotationDeg,
    prePose.scaleX * relScaleX,
    prePose.scaleY * relScaleY,
    flipX,
  );
  return {
    ...(stagePoint.x !== undefined
      ? { offsetX: stagePoint.x - prePose.x + vFinal.x - vBase.x }
      : {}),
    ...(stagePoint.y !== undefined
      ? { offsetY: stagePoint.y - prePose.y + vFinal.y - vBase.y }
      : {}),
  };
}

/** Read current relative Layer motion values at `timeMs` without allocating a Clip. */
export function evaluateLayerRelativeMotionValues(
  clip: ShotMotion | undefined,
  layerId: string,
  timeMs: number,
): AnimationMotionValues {
  return evaluateTargetMotionValues(
    clip?.tracks ?? [],
    { kind: 'layer', layerId },
    timeMs,
  );
}
