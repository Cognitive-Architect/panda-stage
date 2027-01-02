import { isTemporalLayerEffect } from '../layer-effect-stack';
import { findAssetById, findLayerById } from './projectCollectionIndex';
import { sampleTemporalLayerEffects } from '../temporal-layer-effects';
import { layerPoseMatrix } from '../layer-parent-space';
import { invertAffineMatrix, multiplyAffineMatrices, type AffineMatrix2D } from '../../shared/affine-matrix';
import type { EvaluatedLayerEffect } from '../models/layerEffectStack';
import type { LayerVisualEffects } from '../models/layerVisualEffects';
import { applyParticleTextures, particleTextures, sampleAttachedParticles } from '../particle-attachment';
import type { Shot } from '../models/shot';
import { sampleParticleBlend, sampleParticleEmitter, type ParticleBatch } from '../particle-emitter';
import { effectDriverTime } from '../models/effectCue';
import { GEOMETRIC_PARTICLE_SIZE } from '../models/particleEmitter';
import { buildStageLayerRenderInstruction } from '../../shared/stage/layer-render-contract';
import { buildCoverageMaskClips, resolveCoverageMaskGeometry, type CoverageMaskClip, type CoverageMaskGeometryIssue } from './coverageMaskGeometry';
import { sampleCompositionSource } from '../composition-source-time';
import { effectiveCompositionContent } from '../services/CompositionParameterService';
import { projectShotDialogueVisual } from './temporalRender';
import { resolveLayerCharacter, singleImageArtTransform } from './layerCharacterAppearance';
import { projectNativeActionFace } from './nativeActionLayers';
import { hasAdaptiveBasis } from '../models/animationCore';
import {
  hasFlaGraphicTemporalPlayback,
  evaluateShotAtTime,
  resolveAnimationPlaybackFrameState,
  type EvaluatedHeadGroupTransform,
  type EvaluatedLayer,
  type EvaluatedShot,
} from '../evaluate-shot-at-time';
import {
  isFlaGraphicDefinition,
  resolveCharacterPartVisualSource,
  resolveExpressionVisualSource,
  resolveMouthVisualSource,
  type CharacterFaceSource,
  type CharacterPartTransform,
  type CharacterPart,
  type FacePlacement,
  type FlaGraphicDefinition,
  type ImageAsset,
  type Layer,
  type Project,
} from '../models';
import {
  evaluateFlaGraphicVisual,
  type EvaluatedFlaGraphicVisual,
} from '../evaluate-fla-graphic';
import {
  measureFlaGraphicSubtreeBounds,
  selectFlaGraphicSubtreeVisual,
  type FlaGraphicAssetDimensionLike,
} from '../fla-graphic-subtree';
import {
  evaluateFlaVideoClock,
  flaVideoFrameAssetKey,
} from '../../shared/fla-video-clock';
import { resolveImageAsset } from './canvasLayers';
import {
  characterPartRegionAnchorBounds,
  characterPartSourceBounds,
  composeAdaptiveFaceReplacementMatrix,
  stripCropTransformFromAdaptivePartMatrix,
} from '../geometry/characterPartLayout';
import {
  captureCharacterPartAnimationBasis, composeAnimatedCharacterPartTransform, resolveLayeredCharacterPartTransforms,
} from '../character-part-animation';
import { characterBonePartDeltas, characterBonePoseMap, characterBoneProtectedPartIds, evaluateCharacterBonePose, isIndependentMouthPart, type EvaluatedCharacterBonePose } from '../character-bone-pose';
import type { AdaptiveShotMotion } from '../models/animationCore';
import { evaluateAnimationTrackAtTime, type EvaluatedAnimationValue } from '../evaluate-animation-core';
import {
  evaluateBitmapSkinMesh,
} from '../character-bitmap-skin';
import type { EvaluatedPinWarpMesh } from '../pin-warp';
import {
  evaluateVectorSkinDeformation,
  vectorSkinAnchorWeightsMap,
  vectorSkinBoneRestSegments,
  vectorSkinClipDeltas,
  type CharacterVectorSkinFallbackCode,
} from '../character-vector-skin';
import {
  characterPartInstanceAlignment, characterPartInstanceBase, characterPartInstanceSourceBounds,
  resolveCharacterPartInstanceBaseSource, withCharacterPartInstanceAdjustment,
  withCharacterPartInstanceBasisAdjustments,
} from '../character-part-instance';
import { resolveCharacterPartInstanceVisualSelection } from '../character-part-instance-deformation';
import type { CharacterPartInstanceVisual } from '../models/layer';
import {
  evaluateCompositeFacePoseAtTime,
  type EvaluatedCharacterNodePose,
} from '../character-node-animation';
import { layerPivotStageVector } from '../layer-animation';
import type { LayerDisplayTransformPatch } from '../services/LayerMotionService';
import { animationTargetIdentity } from '../models/animationCore';
import {
  resolveCharacterFaceSource,
  resolveCharacterFaceSourceOrNull,
  isWholeFaceMouthSource,
  compatibleMouthOpenings,
  findTalkingAnimation,
  listCharacterTalkingSources,
  listTalkingAnimationImageIds,
  resolveCharacterTalkingFace,
} from './characterFaceSource';

// Live definition geometry is stable for an immutable Project snapshot. Static
// instance poses need it for FK, but must neither recapture it every frame nor
// persist it as the character's frozen animation basis.
const liveCharacterPoseBasis = new WeakMap<Project, Map<string, AdaptiveShotMotion | null>>();

const validImageAssetIdsByAssets = new WeakMap<Project['assets'], ReadonlySet<string>>();

function getValidImageAssetIds(assets: Project['assets']): ReadonlySet<string> {
  const cached = validImageAssetIdsByAssets.get(assets);
  if (cached) return cached;
  const set = new Set<string>();
  for (const candidate of assets) {
    if (candidate.kind === 'image') set.add(candidate.id);
  }
  validImageAssetIdsByAssets.set(assets, set);
  return set;
}

type AdaptivePartsVisualCacheEntry = {
  readonly evaluated: EvaluatedLayer;
  readonly assets: Project['assets'];
  readonly animations: Project['animations'];
  readonly character: Project['characters'][number];
  readonly timeMs: number;
  readonly collectCandidates: boolean;
  readonly hasAnimatedPartGraphic: boolean;
  readonly shotEvents: readonly unknown[];
  readonly partOrderSignature: string;
  readonly unavailableChecks: ReadonlyMap<string, boolean>;
  readonly visual: LayerVisualParts;
};

const adaptivePartsVisualCache = new WeakMap<Layer, AdaptivePartsVisualCacheEntry>();

function sameOptionalObject<T extends object>(a: T | undefined, b: T | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a) as (keyof T)[];
  const keysB = Object.keys(b) as (keyof T)[];
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const va = a[key];
    const vb = b[key];
    if (va !== vb) {
      if (va && vb && typeof va === 'object' && typeof vb === 'object') {
        if (!sameOptionalObject(va as object, vb as object)) return false;
      } else {
        return false;
      }
    }
  }
  return true;
}

function sameOptionalStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameOptionalAttachments(
  a: EvaluatedLayer['characterPartAttachments'],
  b: EvaluatedLayer['characterPartAttachments'],
): boolean {
  if (a === b) return true;
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA === 0 && lenB === 0) return true;
  if (!a || !b || lenA !== lenB) return false;
  for (let i = 0; i < lenA; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameUnavailableChecks(
  checks: ReadonlyMap<string, boolean>,
  isImageUnavailable?: (assetId: string) => boolean,
): boolean {
  for (const [assetId, expected] of checks) {
    if (Boolean(isImageUnavailable?.(assetId)) !== expected) return false;
  }
  return true;
}

function isAdaptivePoseUnchanged(a: EvaluatedLayer, b: EvaluatedLayer): boolean {
  return (
    a.zIndex === b.zIndex &&
    a.activeSkinId === b.activeSkinId &&
    a.currentExpressionId === b.currentExpressionId &&
    a.mouthOpen === b.mouthOpen &&
    a.mouthHeight === b.mouthHeight &&
    a.mouthOverrideAssetId === b.mouthOverrideAssetId &&
    a.mouthFallbackPartId === b.mouthFallbackPartId &&
    a.talkingAnimationElapsedMs === b.talkingAnimationElapsedMs &&
    !a.characterAction &&
    !b.characterAction &&
    a.layeredCharacterAction === b.layeredCharacterAction &&
    a.characterBonePose === b.characterBonePose &&
    a.animationValues === b.animationValues &&
    sameOptionalObject(a.mouthPose, b.mouthPose) &&
    sameOptionalObject(a.headGroupTransform, b.headGroupTransform) &&
    sameOptionalStringArray(a.speechHeadPartIds, b.speechHeadPartIds) &&
    sameOptionalAttachments(a.characterPartAttachments, b.characterPartAttachments)
  );
}

const shotVisualCandidateCache = new WeakMap<Project, WeakMap<Shot, readonly string[]>>();

/**
 * Collects candidate image asset IDs (alternate expressions, talking sources,
 * mouth overrides, and multi-frame FLA graphic parts) for all characters in a
 * shot, cached per `(Project, Shot)` so hot per-frame evaluation can run with
 * `collectCandidates: false` while prefetch still prepares upcoming visuals.
 */
export function collectShotVisualCandidateAssetIds(
  project: Project,
  shot: Shot,
): readonly string[] {
  let byShot = shotVisualCandidateCache.get(project);
  const existing = byShot?.get(shot);
  if (existing) return existing;

  const validImageAssetIds = getValidImageAssetIds(project.assets);
  const candidateAssetIds = new Set<string>();
  const collectFaceSource = (faceSource: CharacterFaceSource): void => {
    const resolved = resolveCharacterFaceSourceOrNull(project, faceSource);
    if (!resolved) return;
    for (const id of resolved.flaGraphic?.resourceAssetIds ?? (resolved.assetId ? [resolved.assetId] : [])) {
      if (validImageAssetIds.has(id)) candidateAssetIds.add(id);
    }
  };

  for (const layer of shot.layers) {
    if (layer.source.kind !== 'character') continue;
    const character = resolveLayerCharacter(project, layer);
    if (!character) continue;
    if (character.mode === 'adaptive-parts') {
      for (const { animationId } of character.faceBinding ? listCharacterTalkingSources(character) : []) {
        const talking = findTalkingAnimation(project, animationId);
        if (!talking) continue;
        for (const assetId of listTalkingAnimationImageIds(talking)) {
          if (validImageAssetIds.has(assetId)) candidateAssetIds.add(assetId);
        }
      }
      for (const expression of character.expressions ?? []) {
        collectFaceSource(resolveExpressionVisualSource(expression));
      }
      const configuredMouth = resolveMouthVisualSource(character);
      if (configuredMouth) collectFaceSource(configuredMouth);
      for (const part of character.parts) {
        const visualSource = resolveCharacterPartVisualSource(part);
        if (
          visualSource.kind !== 'fla-graphic' ||
          visualSource.nodePath ||
          visualSource.regionRef ||
          visualSource.regionVector
        ) continue;
        const definition = project.animations.find(
          (candidate): candidate is FlaGraphicDefinition =>
            isFlaGraphicDefinition(candidate) &&
            candidate.id === visualSource.animationId,
        );
        if (!definition || definition.frames.length <= 1) continue;
        for (const frame of definition.frames) {
          const evaluatedFrame = evaluateFlaGraphicVisual({
            definition,
            frameOrdinal: frame.ordinal,
            mode: 'instance',
            instanceTransformOverrides: visualSource.instanceTransformOverrides,
          });
          if (!evaluatedFrame) continue;
          for (const assetId of evaluatedFrame.resourceAssetIds) {
            if (validImageAssetIds.has(assetId)) candidateAssetIds.add(assetId);
          }
        }
      }
    } else {
      for (const expression of character.expressions) {
        collectFaceSource(resolveExpressionVisualSource(expression));
      }
      const configuredMouth = resolveMouthVisualSource(character);
      if (configuredMouth) collectFaceSource(configuredMouth);
      for (const { animationId } of listCharacterTalkingSources(character)) {
        const talking = findTalkingAnimation(project, animationId);
        if (!talking) continue;
        for (const assetId of listTalkingAnimationImageIds(talking)) {
          if (validImageAssetIds.has(assetId)) candidateAssetIds.add(assetId);
        }
      }
    }
  }

  const frozen = Object.freeze([...candidateAssetIds]);
  if (!byShot) {
    byShot = new WeakMap();
    shotVisualCandidateCache.set(project, byShot);
  }
  byShot.set(shot, frozen);
  return frozen;
}

function resolveLiveCharacterPoseBasis(
  project: Project, character: Extract<Project['characters'][number], { mode: 'adaptive-parts' }>,
  layerId: string, requireBasis: boolean,
): AdaptiveShotMotion | undefined {
  let byLayer = liveCharacterPoseBasis.get(project);
  if (!byLayer) liveCharacterPoseBasis.set(project, byLayer = new Map());
  const cached = byLayer.get(layerId);
  if (cached || (cached === null && !requireBasis)) return cached ?? undefined;
  try {
    const basis = captureCharacterPartAnimationBasis(project, character, layerId);
    byLayer.set(layerId, basis);
    return basis;
  } catch (cause) {
    if (requireBasis) throw cause;
    byLayer.set(layerId, null);
    return undefined;
  }
}

export type LayerVisualKind =
  | 'ordinary-image'
  | 'single-image-character'
  | 'composite-character'
  | 'adaptive-parts-character'
  | 'fla-graphic'
  | 'particle-emitter'
  | 'composition'
  | 'unsupported-character';

export type VisualPartSlot =
  | 'single'
  | 'body'
  | 'head'
  | 'face'
  | 'adaptive-part';

export interface VisualLocalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface VisualOwnerTransform {
  anchor: EvaluatedLayer['anchor'];
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  flipX: boolean;
  rotationDeg: number;
  opacity: number;
  visible: boolean;
  zIndex: number;
}

export type VisualHeadGroupTransform = EvaluatedHeadGroupTransform;

export interface LayerVisualHeadGroup {
  /** Stable runtime identity; never persisted as a Project Layer. */
  id: string;
  /** Character-local pivot shared by Head and Face/Mouth. */
  pivot: { x: number; y: number };
  /** Runtime children in draw order. Body is deliberately excluded. */
  partIds: string[];
  transform: VisualHeadGroupTransform;
}

export interface VisualPoint {
  x: number;
  y: number;
}

export interface VisualHeadGroupRenderTransform {
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
}

export interface VisualPartRenderTransform {
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  scaleX: number;
  scaleY: number;
  rotation: number;
  skewX?: number;
  skewY?: number;
}

export type VisualPartSource =
  | { kind: 'particle' }
  | { kind: 'character-face-fla-graphic'; animationId: string; firstFrame: number }
  | { kind: 'asset'; assetId: string }
  | { kind: 'animation-frame'; animationId: string; assetId?: string }
  | { kind: 'character-body'; assetId: string }
  | { kind: 'character-head'; assetId: string }
  | { kind: 'character-expression'; expressionId: string; assetId: string }
  | { kind: 'character-mouth'; assetId: string }
  | { kind: 'adaptive-part'; characterPartId: string; assetId: string }
  | {
      kind: 'adaptive-part-fla-graphic';
      characterPartId: string;
      missingTransform?: string;
      animationId: string;
    };

/** Runtime status of one evaluated two-Bone vector skin (#1459); never persisted. */
export interface LayerVisualPartVectorSkinStatus {
  readonly skinId: string;
  readonly boneIds: readonly string[];
  /** Anchors that received a non-empty binding. */
  readonly anchorCount: number;
  /** Every path point (anchors plus curve controls) inspected by the skin. */
  readonly pointCount: number;
  /** True when this frame actually deformed the authored geometry. */
  readonly deformed: boolean;
  /** Typed local fallback; the Part keeps its undeformed visual when present. */
  readonly fallback?: CharacterVectorSkinFallbackCode;
}

/** Runtime status of one evaluated multi-bone bitmap skin (V3); never persisted. */
export interface LayerVisualPartBitmapSkinStatus {
  readonly skinId: string;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly deformed: boolean;
  readonly fallback?: string;
}

export interface VisualCompositionClip {
  clip: CoverageMaskClip;
  matrix: CharacterPartTransform;
}

export interface LayerVisualPart {
  nestedGroup?: LayerHistoryVisual;
  particleBatch?: ParticleBatch;
  compositionClips?: readonly VisualCompositionClip[];
  /** Stable runtime identity; never persisted as a Project Layer. */
  partId: string;
  ownerLayerId: string;
  slot: VisualPartSlot;
  source: VisualPartSource;
  assetId?: string;
  /** Per-part structured FLA Graphic visual when sourced from an FLA Graphic Definition. */
  flaGraphic?: EvaluatedFlaGraphicVisual;
  /** Evaluated vector skin status; present only on a Part that carries a skin binding. */
  vectorSkin?: LayerVisualPartVectorSkinStatus;
  /** Evaluated deformed bitmap skin mesh (V3); rendered via shared PinWarpImage triangle painter. */
  bitmapSkin?: EvaluatedPinWarpMesh;
  /** Evaluated bitmap skin status (V3). */
  bitmapSkinStatus?: LayerVisualPartBitmapSkinStatus;
  localRect: VisualLocalRect;
  /** Static rotation about this part's center, before the shared Head Group. */
  rotationDeg: number;
  /** Static horizontal mirror about this part's center. */
  flipX: boolean;
  /** Optional exact source-pixel-to-Character affine, used by Adaptive Parts. */
  imageTransform?: CharacterPartTransform;
  /** Evaluated appearance for an Adaptive Part; other visual kinds default visible and opaque. */
  visible?: boolean;
  opacity?: number;
  drawOrder: number;
  ownerZIndex: number;
}

export interface ActiveCharacterFace {
  visualSource?: CharacterFaceSource;
  fallbackVisualSource?: CharacterFaceSource;
  mouthResourceAssetIds?: readonly string[];
  compatibleMouthAssetIds?: readonly string[];
  currentExpressionId: string;
  currentExpressionAssetId: string;
  source: 'expression' | 'mouth';
  assetId: string;
  configuredMouthAssetId: string | null;
  /** The current Expression resource to use if the active Mouth cannot load. */
  fallbackAssetId: string | null;
  /** An Adaptive Parts image replacement can be dropped to reveal its original parts. */
  originalPartsFallback?: {
    partId: string;
    assetIds: readonly string[];
  };
}

export type VisualResourceReason =
  | 'current-layer'
  | 'body'
  | 'head'
  | 'active-expression'
  | 'active-mouth'
  | 'alternate-expression'
  | 'mouth-override'
  | 'current-expression-fallback'
  | 'animation-frame'
  | 'fla-graphic-resource';

export interface VisualResourceReference {
  assetId: string;
  reason: VisualResourceReason;
}

export interface LayerVisualResources {
  /** Resources needed for the exact current complete visual. */
  required: VisualResourceReference[];
  /** Other resources that may be needed at another time or state. */
  candidates: VisualResourceReference[];
  /** Resources that can replace an unavailable active override. */
  fallback: VisualResourceReference[];
}

export interface LayerHistoryVisual {
  id: string;
  /** The owner's evaluated stack entry at which these samples become visible. */
  effectId?: string;
  sourceMs: number;
  matrix: AffineMatrix2D;
  opacity: number;
  visual: LayerVisualParts;
  prefix: readonly EvaluatedLayerEffect[];
  legacy?: LayerVisualEffects;
}
export interface LayerVisualParts {
  history?: readonly LayerHistoryVisual[];
  adjustedEffects?: readonly EvaluatedLayerEffect[];
  explicitCompositionCrop?: boolean;
  ownerLayerId: string;
  kind: LayerVisualKind;
  ownerTransform: VisualOwnerTransform;
  /** Null for ordinary and single-image layers; one shared placement for composite. */
  facePlacement: FacePlacement | null;
  /** Exactly one part for ordinary/single-image; Body + optional Head + Face for composite. */
  parts: LayerVisualPart[];
  /** Internal visual group; null for single-image and headless layers. */
  headGroup: LayerVisualHeadGroup | null;
  combinedLocalBounds: VisualLocalRect;
  activeFace: ActiveCharacterFace | null;
  resources: LayerVisualResources;
  compositionSize?: { width: number; height: number };
  compositionCrop?: VisualLocalRect;
  compositionMaskIssues?: readonly CoverageMaskGeometryIssue[];
  /** Exact exposed native face target, only when the composite was safely resolved. */
  nativeFaceCalibrationTarget?: NonNullable<ReturnType<typeof projectNativeActionFace>>['calibrationTarget'];
  /** Exact per-frame Definition/Instance result for structured FLA Graphics. */
  flaGraphic?: EvaluatedFlaGraphicVisual;
}

function imageAsset(
  project: Project,
  assetId: string,
  ownerLayerId: string,
): ImageAsset {
  const asset = resolveImageAsset(project, assetId);
  if (!asset) {
    throw new Error(
      `Cannot resolve image asset ${assetId} for visual layer ${ownerLayerId}.`,
    );
  }
  return asset;
}

function centeredRect(
  asset: Pick<ImageAsset, 'width' | 'height'>,
  centerX = 0,
  centerY = 0,
  scale = 1,
): VisualLocalRect {
  const width = asset.width * scale;
  const height = asset.height * scale;
  return {
    x: centerX - width / 2,
    y: centerY - height / 2,
    width,
    height,
  };
}

function unionRects(rects: readonly VisualLocalRect[]): VisualLocalRect {
  const first = rects[0];
  if (!first) {
    throw new Error('Cannot calculate visual bounds without a visual part.');
  }
  const minX = Math.min(...rects.map((rect) => rect.x));
  const minY = Math.min(...rects.map((rect) => rect.y));
  const maxX = Math.max(...rects.map((rect) => rect.x + rect.width));
  const maxY = Math.max(...rects.map((rect) => rect.y + rect.height));
  return {
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

const IDENTITY_HEAD_GROUP_TRANSFORM: VisualHeadGroupTransform = {
  translateX: 0,
  translateY: 0,
  scaleX: 1,
  scaleY: 1,
  rotationDeg: 0,
};

/**
 * Maps the Character-local Head Group transform to Konva's position/offset
 * convention. Both Canvas and the shared Stage consume this same mapping.
 */
export function visualHeadGroupRenderTransform(
  group: LayerVisualHeadGroup,
): VisualHeadGroupRenderTransform {
  return {
    x: group.pivot.x + group.transform.translateX,
    y: group.pivot.y + group.transform.translateY,
    offsetX: group.pivot.x,
    offsetY: group.pivot.y,
    scaleX: group.transform.scaleX,
    scaleY: group.transform.scaleY,
    rotation: group.transform.rotationDeg,
  };
}

/** Maps one static visual part to a center-based Konva transform. */
export function visualPartRenderTransform(
  part: LayerVisualPart,
): VisualPartRenderTransform {
  if (part.imageTransform) {
    const { a, b, c, d, tx, ty } = part.imageTransform;
    const determinant = a * d - b * c;
    const scaleX = Math.hypot(a, b);
    if (
      !Number.isFinite(determinant) ||
      !Number.isFinite(scaleX) ||
      Math.abs(determinant) < 1e-12 ||
      scaleX < 1e-12
    ) {
      throw new Error(`Adaptive Part ${part.partId} has an invalid affine transform.`);
    }
    const rotation = (Math.atan2(b, a) * 180) / Math.PI;
    const scaleY = determinant / scaleX;
    // Konva's Transform.skew expects unitless shear coefficients. With its
    // translate → rotate → skew → scale order, this coefficient reconstructs
    // the original second column for both positive and negative determinants.
    const skewX = (a * c + b * d) / determinant;
    return {
      x: tx,
      y: ty,
      offsetX: 0,
      offsetY: 0,
      scaleX,
      scaleY,
      rotation,
      ...(Math.abs(skewX) > 1e-10 ? { skewX } : {}),
    };
  }
  if (part.rotationDeg === 0 && !part.flipX) {
    return {
      x: part.localRect.x,
      y: part.localRect.y,
      offsetX: 0,
      offsetY: 0,
      scaleX: 1,
      scaleY: 1,
      rotation: 0,
    };
  }
  return {
    x: part.localRect.x + part.localRect.width / 2,
    y: part.localRect.y + part.localRect.height / 2,
    offsetX: part.localRect.width / 2,
    offsetY: part.localRect.height / 2,
    scaleX: part.flipX ? -1 : 1,
    scaleY: 1,
    rotation: part.rotationDeg,
  };
}

/** Applies the runtime Head Group transform to a Character-local point. */
export function transformPointByVisualHeadGroup(
  point: VisualPoint,
  group: LayerVisualHeadGroup,
): VisualPoint {
  const radians = (group.transform.rotationDeg * Math.PI) / 180;
  const relativeX = (point.x - group.pivot.x) * group.transform.scaleX;
  const relativeY = (point.y - group.pivot.y) * group.transform.scaleY;
  return {
    x:
      group.pivot.x +
      group.transform.translateX +
      relativeX * Math.cos(radians) -
      relativeY * Math.sin(radians),
    y:
      group.pivot.y +
      group.transform.translateY +
      relativeX * Math.sin(radians) +
      relativeY * Math.cos(radians),
  };
}

function transformedRect(
  rect: VisualLocalRect,
  group: LayerVisualHeadGroup,
): VisualLocalRect {
  const points = [
    { x: rect.x, y: rect.y },
    { x: rect.x + rect.width, y: rect.y },
    { x: rect.x, y: rect.y + rect.height },
    { x: rect.x + rect.width, y: rect.y + rect.height },
  ].map((point) => transformPointByVisualHeadGroup(point, group));
  const minX = Math.min(...points.map((point) => point.x));
  const minY = Math.min(...points.map((point) => point.y));
  const maxX = Math.max(...points.map((point) => point.x));
  const maxY = Math.max(...points.map((point) => point.y));
  return {
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

export function transformPointByVisualPart(
  point: VisualPoint,
  part: Pick<
    LayerVisualPart,
    'localRect' | 'rotationDeg' | 'flipX' | 'imageTransform'
  >,
): VisualPoint {
  if (part.imageTransform) {
    const matrix = part.imageTransform;
    return {
      x: matrix.a * point.x + matrix.c * point.y + matrix.tx,
      y: matrix.b * point.x + matrix.d * point.y + matrix.ty,
    };
  }
  const centerX = part.localRect.x + part.localRect.width / 2;
  const centerY = part.localRect.y + part.localRect.height / 2;
  let relativeX = point.x - centerX;
  const relativeY = point.y - centerY;
  if (part.flipX) relativeX = -relativeX;
  const radians = (part.rotationDeg * Math.PI) / 180;
  return {
    x: centerX + relativeX * Math.cos(radians) - relativeY * Math.sin(radians),
    y: centerY + relativeX * Math.sin(radians) + relativeY * Math.cos(radians),
  };
}

export function transformVisualRectByPart(
  rect: VisualLocalRect,
  part: Pick<
    LayerVisualPart,
    'localRect' | 'rotationDeg' | 'flipX' | 'imageTransform'
  >,
): VisualLocalRect {
  const points = [
    { x: rect.x, y: rect.y },
    { x: rect.x + rect.width, y: rect.y },
    { x: rect.x, y: rect.y + rect.height },
    { x: rect.x + rect.width, y: rect.y + rect.height },
  ].map((point) => transformPointByVisualPart(point, part));
  const minX = Math.min(...points.map((point) => point.x));
  const minY = Math.min(...points.map((point) => point.y));
  const maxX = Math.max(...points.map((point) => point.x));
  const maxY = Math.max(...points.map((point) => point.y));
  return {
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

function transformedPartRect(part: LayerVisualPart): VisualLocalRect {
  if (part.bitmapSkin) return part.bitmapSkin.rect;
  return transformVisualRectByPart(part.localRect, part);
}

export function visualPartBounds(
  parts: readonly LayerVisualPart[],
  headGroup: LayerVisualHeadGroup | null,
  includeHidden = false,
): VisualLocalRect {
  const boundedParts = includeHidden
    ? parts
    : parts.filter((part) => part.visible !== false);
  if (boundedParts.length === 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const headPartIds = new Set(headGroup?.partIds ?? []);
  return unionRects(
    boundedParts.map((part) => {
      const transformedPart = transformedPartRect(part);
      return headPartIds.has(part.partId) && headGroup
        ? transformedRect(transformedPart, headGroup)
        : transformedPart;
    }),
  );
}

/**
 * Returns a visual with an ephemeral local Head Group transform. Persisted
 * Head placement and Face placement remain Character-local and unchanged.
 */
export function withVisualHeadGroupTransform(
  visual: LayerVisualParts,
  transform: VisualHeadGroupTransform,
): LayerVisualParts {
  if (!visual.headGroup) return visual;
  const headGroup = {
    ...visual.headGroup,
    transform: { ...transform },
  };
  return {
    ...visual,
    headGroup,
    combinedLocalBounds: visualPartBounds(visual.parts, headGroup),
  };
}

function ownerTransform(evaluated: EvaluatedLayer): VisualOwnerTransform {
  return {
    anchor: evaluated.anchor,
    x: evaluated.x,
    y: evaluated.y,
    scaleX: evaluated.scaleX,
    scaleY: evaluated.scaleY,
    flipX: evaluated.flipX,
    rotationDeg: evaluated.rotationDeg,
    opacity: evaluated.opacity,
    visible: evaluated.visible,
    zIndex: evaluated.zIndex,
  };
}

function addResource(
  resources: Map<string, VisualResourceReference>,
  assetId: string,
  reason: VisualResourceReason,
): void {
  if (!resources.has(assetId)) resources.set(assetId, { assetId, reason });
}

function characterResources(
  project: Project,
  character: Extract<Project['characters'][number], { mode: 'single-image' | 'composite' }>,
  activeFace: ActiveCharacterFace,
  headAssetId: string | null,
  requiredAssetIds: ReadonlySet<string>,
  fallbackAssetIds: ReadonlySet<string>,
): LayerVisualResources {
  const required = new Map<string, VisualResourceReference>();
  const candidates = new Map<string, VisualResourceReference>();
  const fallback = new Map<string, VisualResourceReference>();

  for (const assetId of requiredAssetIds) {
    addResource(
      required,
      assetId,
      assetId === headAssetId
        ? 'head'
        : assetId === activeFace.assetId && activeFace.source === 'mouth'
          ? 'active-mouth'
          : assetId === activeFace.assetId
            ? 'active-expression'
            : 'body',
    );
  }
  for (const assetId of fallbackAssetIds) {
    addResource(fallback, assetId, 'current-expression-fallback');
  }

  for (const expression of character.expressions) {
    const resolved = resolveCharacterFaceSource(project, resolveExpressionVisualSource(expression));
    for (const assetId of resolved.flaGraphic?.resourceAssetIds ?? (resolved.assetId ? [resolved.assetId] : [])) {
      if (!requiredAssetIds.has(assetId) && !fallbackAssetIds.has(assetId) && resolveImageAsset(project, assetId)) addResource(candidates, assetId, 'alternate-expression');
    }
  }
  const mouth = resolveMouthVisualSource(character);
  if (mouth?.kind === 'fla-graphic') {
    const resolved = resolveCharacterFaceSource(project, mouth);
    for (const assetId of resolved.flaGraphic?.resourceAssetIds ?? []) {
      if (!requiredAssetIds.has(assetId) && !fallbackAssetIds.has(assetId) && resolveImageAsset(project, assetId)) addResource(candidates, assetId, 'mouth-override');
    }
  }
  if (character.mouthOpenAssetId) {
    const mouthAsset = resolveImageAsset(project, character.mouthOpenAssetId);
    if (
      mouthAsset &&
      !requiredAssetIds.has(character.mouthOpenAssetId) &&
      !fallbackAssetIds.has(character.mouthOpenAssetId)
    ) {
      addResource(candidates, character.mouthOpenAssetId, 'mouth-override');
    }
  }

  for (const { animationId } of listCharacterTalkingSources(character)) {
    const talking = findTalkingAnimation(project, animationId);
    if (!talking) continue;
    for (const assetId of listTalkingAnimationImageIds(talking)) {
      if (!required.has(assetId) && !fallback.has(assetId) && resolveImageAsset(project, assetId)) {
        addResource(candidates, assetId, 'mouth-override');
      }
    }
  }
  return {
    required: [...required.values()],
    candidates: [...candidates.values()],
    fallback: [...fallback.values()],
  };
}

function withExpressionDirection<T extends { flipX: boolean }>(placement: T, flipped?: boolean): T {
  return flipped ? { ...placement, flipX: !placement.flipX } : placement;
}

function resolveCharacterFace(
  project: Project,
  character: Extract<Project['characters'][number], { mode: 'single-image' | 'composite' }>,
  evaluated: EvaluatedLayer,
  fallbackExpressionId: string,
  isImageUnavailable?: (assetId: string) => boolean,
): { flipExpression: boolean; face: ActiveCharacterFace; visualSource: CharacterFaceSource; asset: ReturnType<typeof resolveCharacterFaceSource>; fallback: ReturnType<typeof resolveCharacterFaceSource> | null } {
  const currentExpressionId =
    evaluated.currentExpressionId ?? fallbackExpressionId;
  const expression =
    character.expressions.find(
      (candidate) => candidate.id === currentExpressionId,
    ) ??
    character.expressions.find(
      (candidate) => candidate.id === character.defaultExpressionId,
    );
  if (!expression) {
    throw new Error(
      `Cannot resolve current Expression for Character ${character.id}.`,
    );
  }
  const expressionSource = resolveExpressionVisualSource(expression);
  const expressionAsset = resolveCharacterFaceSource(project, expressionSource);
  const poseSource = evaluated.mouthPose?.source;
  const poseAsset = poseSource ? resolveCharacterFaceSourceOrNull(project, poseSource) : null;
  const talking = resolveCharacterTalkingFace(project, character, expression.id, evaluated.talkingAnimationElapsedMs, isImageUnavailable);
  const requestedMouth = (poseAsset ? poseSource : undefined) ?? talking?.source ?? (evaluated.mouthOverrideAssetId
    ? { kind: 'image' as const, assetId: evaluated.mouthOverrideAssetId }
    : evaluated.mouthOpen ? resolveMouthVisualSource(character) : null);
  const mouthSource = requestedMouth?.kind === 'image' && !resolveImageAsset(project, requestedMouth.assetId) ? null : requestedMouth;
  const mouthAsset = mouthSource ? poseAsset ?? talking?.asset ?? resolveCharacterFaceSourceOrNull(project, mouthSource) : null;
  const activeAsset = mouthAsset ?? expressionAsset;
  const source = mouthAsset ? 'mouth' : 'expression';
  return {
    flipExpression: source === 'expression' && Boolean(expression.flipX),
    face: {
      currentExpressionId: expression.id,
      ...((mouthSource ?? expressionSource).kind === 'fla-graphic' ? { visualSource: mouthSource ?? expressionSource } : {}),
      ...(mouthAsset?.flaGraphic ? { mouthResourceAssetIds: mouthAsset.flaGraphic.resourceAssetIds } : {}),
      ...(mouthSource && expressionSource.kind === 'fla-graphic' ? { fallbackVisualSource: expressionSource } : {}),
      currentExpressionAssetId: expressionAsset.assetId ?? '',
      source,
      assetId: activeAsset.assetId ?? '',
      configuredMouthAssetId: character.mouthOpenAssetId ?? null,
      fallbackAssetId: mouthAsset ? expressionAsset.assetId ?? null : null,
    },
    asset: activeAsset,
    visualSource: mouthSource ?? expressionSource,
    fallback: mouthAsset ? expressionAsset : null,
  };
}

function facePixelGeometry(
  project: Project,
  asset: ReturnType<typeof resolveCharacterFaceSource>,
  ownerLayerId: string,
): {
  pixelToCanvas: CharacterPartTransform;
  localRect: VisualLocalRect;
  assetId?: string;
  flaGraphic?: EvaluatedFlaGraphicVisual;
} {
  const graphic = asset.flaGraphic;
  if (asset.rasterFrame) {
    const { offset, sourceViewport } = asset.rasterFrame;
    const image = imageAsset(project, asset.rasterFrame.assetId, ownerLayerId);
    return {
      assetId: image.id,
      localRect: { x: 0, y: 0, width: image.width, height: image.height },
      pixelToCanvas: {
        a: sourceViewport.width / image.width,
        b: 0,
        c: 0,
        d: sourceViewport.height / image.height,
        tx: offset.x - asset.width / 2,
        ty: offset.y - asset.height / 2,
      },
    };
  }
  if (!graphic) {
    return {
      pixelToCanvas: {
        a: 1,
        b: 0,
        c: 0,
        d: 1,
        tx: -asset.width / 2,
        ty: -asset.height / 2,
      },
      localRect: { x: 0, y: 0, width: asset.width, height: asset.height },
      ...(asset.assetId ? { assetId: asset.assetId } : {}),
    };
  }
  const fallback = graphic.structureFrame
    ? null
    : imageAsset(project, graphic.frameAssetId, ownerLayerId);
  const pixelToCanvas = fallback
    ? {
        a: graphic.frameViewport.width / fallback.width,
        b: 0,
        c: 0,
        d: graphic.frameViewport.height / fallback.height,
        tx: graphic.frameOffset.x - asset.width / 2,
        ty: graphic.frameOffset.y - asset.height / 2,
      }
    : {
        a: 1,
        b: 0,
        c: 0,
        d: 1,
        tx: -asset.width / 2,
        ty: -asset.height / 2,
      };
  return {
    pixelToCanvas,
    localRect: {
      x: 0,
      y: 0,
      width: fallback?.width ?? asset.width,
      height: fallback?.height ?? asset.height,
    },
    ...(fallback ? { assetId: fallback.id } : {}),
    ...(graphic.structureFrame ? { flaGraphic: graphic } : {}),
  };
}

function faceVisualPart(project: Project, resolved: ReturnType<typeof resolveCharacterFace>, evaluated: EvaluatedLayer, slot: 'single' | 'face', placement: EvaluatedCharacterNodePose, drawOrder: number): LayerVisualPart {
  const { asset, face } = resolved;
  const graphic = asset.flaGraphic;
  const width = asset.width * placement.scaleX;
  const height = asset.height * placement.scaleY;
  const rect = {
    x: placement.offsetX - width / 2,
    y: placement.offsetY - height / 2,
    width,
    height,
  };
  const part: LayerVisualPart = {
    partId: `${evaluated.id}:${slot}`, ownerLayerId: evaluated.id, slot,
    source: resolved.visualSource.kind === 'fla-graphic'
      ? { kind: 'character-face-fla-graphic', animationId: resolved.visualSource.animationId, firstFrame: resolved.visualSource.firstFrame }
      : face.source === 'mouth' ? { kind: 'character-mouth', assetId: resolved.visualSource.assetId }
      : { kind: 'character-expression', expressionId: face.currentExpressionId, assetId: resolved.visualSource.assetId },
    ...(asset.assetId ? { assetId: asset.assetId } : {}),
    ...(graphic?.structureFrame ? { flaGraphic: graphic } : {}),
    localRect: rect, rotationDeg: placement.rotationDeg, flipX: placement.flipX,
    drawOrder, ownerZIndex: evaluated.zIndex,
  };
  if (graphic || asset.rasterFrame) {
    // Center/rotate/mirror the full source canvas; cropped fallback pixels do
    // not redefine the face pivot. Structure uses exactly the same affine.
    const angle = placement.rotationDeg * Math.PI / 180;
    const sx = placement.scaleX * (placement.flipX ? -1 : 1), sy = placement.scaleY;
    const matrix = { a: Math.cos(angle) * sx, b: Math.sin(angle) * sx, c: -Math.sin(angle) * sy, d: Math.cos(angle) * sy, tx: placement.offsetX, ty: placement.offsetY };
    const geom = facePixelGeometry(project, asset, evaluated.id);
    part.imageTransform = composeAffine(matrix, geom.pixelToCanvas);
    part.localRect = geom.localRect;
    part.rotationDeg = 0; part.flipX = false;
  }
  return part;
}

function isResolvedFaceRenderable(
  asset: ReturnType<typeof resolveCharacterFaceSource> | null,
  validImageAssetIds: ReadonlySet<string>,
): asset is ReturnType<typeof resolveCharacterFaceSource> {
  if (!asset) return false;
  if (!asset.flaGraphic) {
    return Boolean(asset.assetId && validImageAssetIds.has(asset.assetId));
  }
  if (!asset.flaGraphic.structureFrame) {
    return validImageAssetIds.has(asset.flaGraphic.frameAssetId);
  }
  return true;
}

function adaptivePartIdOfSource(source: VisualPartSource): string | undefined {
  return source.kind === 'adaptive-part' || source.kind === 'adaptive-part-fla-graphic'
    ? source.characterPartId
    : undefined;
}

function projectAdaptivePartsFaceVisual(input: {
  readonly project: Project;
  readonly character: AdaptivePartsCharacter;
  readonly visualDefinition: AdaptivePartVisualDefinition;
  readonly parts: LayerVisualPart[];
  readonly evaluated: EvaluatedLayer;
  readonly sourceExpressionId?: string;
  readonly validImageAssetIds: ReadonlySet<string>;
  readonly isImageUnavailable?: (assetId: string) => boolean;
  readonly expressionOnly?: boolean;
  readonly preservePartId?: string;
}): {
  readonly parts: LayerVisualPart[];
  readonly activeFace: ActiveCharacterFace | null;
  readonly fallbackAssetIds: ReadonlySet<string>;
} {
  const {
    project,
    character,
    visualDefinition,
    parts: assembledParts,
    evaluated,
    sourceExpressionId,
    validImageAssetIds,
    isImageUnavailable,
  } = input;
  const faceBinding = character.faceBinding;
  // Mouth slots are mutually exclusive even on an unpainted face or when
  // its expression cannot be loaded. Leave all other source parts intact.
  const inputParts = input.preservePartId && character.mouthPoseSet
    ? assembledParts.map(part => {
        const id = adaptivePartIdOfSource(part.source);
        return id && id !== input.preservePartId && isIndependentMouthPart(character, id)
          ? { ...part, visible: false } : part;
      }) : assembledParts;
  const pose = input.expressionOnly ? undefined : evaluated.mouthPose;
  const independentTarget = pose?.target.kind === 'mouth' ? pose.target.partId : undefined;
  const compatibleMouthAssetIds = new Set<string>();
  let poseSource = pose?.source;
  let poseAsset: ReturnType<typeof resolveCharacterFaceSourceOrNull> = null;
  for (const option of pose ? [pose, ...compatibleMouthOpenings(character, pose)] : []) {
    const resolved = resolveCharacterFaceSourceOrNull(project, option.source);
    if (!isResolvedFaceRenderable(resolved, validImageAssetIds)) continue;
    const ids = resolved.flaGraphic?.resourceAssetIds ?? (resolved.assetId ? [resolved.assetId] : []);
    if (option !== pose) ids.forEach(id => compatibleMouthAssetIds.add(id));
    if (poseAsset || (option === pose && evaluated.mouthFallbackPartId) ||
      ids.some(id => !validImageAssetIds.has(id) || isImageUnavailable?.(id))) continue;
    poseSource = option.source;
    poseAsset = resolved;
  }
  const expressionProjection = independentTarget && independentTarget !== faceBinding?.targetPartId
    ? projectAdaptivePartsFaceVisual({ ...input, expressionOnly: true, preservePartId: independentTarget }) : undefined;
  // Never fit an expression to a missing mouth slot, or a mouth to the entire face.
  if (expressionProjection && (!isResolvedFaceRenderable(poseAsset, validImageAssetIds) ||
      !expressionProjection.parts.some(part => adaptivePartIdOfSource(part.source) === independentTarget && part.visible !== false))) {
    return expressionProjection;
  }
  const parts = expressionProjection?.parts ?? inputParts;
  const fallbackAssetIds = new Set(expressionProjection?.fallbackAssetIds);
  const targetPartId = independentTarget ?? faceBinding?.targetPartId;
  if (!targetPartId) {
    return { parts, activeFace: null, fallbackAssetIds };
  }
  const targetPartIndex = parts.findIndex(
    (part) => adaptivePartIdOfSource(part.source) === targetPartId,
  );
  const targetDefinitionPart = visualDefinition.parts.find(
    (part) => part.partId === targetPartId,
  );
  if (targetPartIndex === -1 || !targetDefinitionPart) {
    return { parts, activeFace: null, fallbackAssetIds };
  }

  const expressions = character.expressions ?? [];
  const requestedExpressionId =
    evaluated.currentExpressionId ?? sourceExpressionId ?? character.defaultExpressionId;
  const expression =
    (requestedExpressionId
      ? expressions.find((candidate) => candidate.id === requestedExpressionId)
      : undefined) ??
    (character.defaultExpressionId
      ? expressions.find((candidate) => candidate.id === character.defaultExpressionId)
      : undefined);

  const expressionSource = expression ? resolveExpressionVisualSource(expression) : null;
  const rawExpressionAsset = expressionSource
    ? resolveCharacterFaceSourceOrNull(project, expressionSource)
    : null;
  const expressionAsset = isResolvedFaceRenderable(rawExpressionAsset, validImageAssetIds)
    ? rawExpressionAsset
    : null;

  const talking = input.expressionOnly ? null : resolveCharacterTalkingFace(project, character, expression?.id, evaluated.talkingAnimationElapsedMs, isImageUnavailable);
  const requestedMouth = input.expressionOnly ? null : (poseAsset ? poseSource : undefined) ?? talking?.source ?? (evaluated.mouthOverrideAssetId
    ? ({ kind: 'image', assetId: evaluated.mouthOverrideAssetId } as const)
    : evaluated.mouthOpen
      ? resolveMouthVisualSource(character)
      : null);
  const rawMouthAsset = poseAsset ?? talking?.asset ?? (requestedMouth
    ? resolveCharacterFaceSourceOrNull(project, requestedMouth)
    : null);
  const mouthAsset = isResolvedFaceRenderable(rawMouthAsset, validImageAssetIds)
    ? rawMouthAsset
    : null;

  const chosenSource = mouthAsset ? requestedMouth! : expressionAsset ? expressionSource! : null;
  const chosenAsset = mouthAsset ?? expressionAsset;
  const chosenKind: 'mouth' | 'expression' | null = mouthAsset
    ? 'mouth'
    : expressionAsset
      ? 'expression'
      : null;

  const collectAssetIds = (resolved: ReturnType<typeof resolveCharacterFaceSource> | null): void => {
    if (!resolved) return;
    if (resolved.flaGraphic) {
      for (const id of resolved.flaGraphic.resourceAssetIds) {
        if (validImageAssetIds.has(id)) fallbackAssetIds.add(id);
      }
      if (!resolved.flaGraphic.structureFrame && validImageAssetIds.has(resolved.flaGraphic.frameAssetId)) {
        fallbackAssetIds.add(resolved.flaGraphic.frameAssetId);
      }
    } else if (resolved.assetId && validImageAssetIds.has(resolved.assetId)) {
      fallbackAssetIds.add(resolved.assetId);
    }
  };
  if (chosenKind === 'mouth') {
    collectAssetIds(expressionAsset);
  }
  const replaceSet = new Set(independentTarget ? [] : faceBinding?.replacePartIds ?? []);
  if (input.preservePartId) replaceSet.delete(input.preservePartId);
  if (!independentTarget && faceBinding?.keepBase && character.mouthPoseSet) {
    const wholeFace = chosenKind === 'mouth' || (chosenSource && isWholeFaceMouthSource(character, chosenSource));
    for (const { target } of character.mouthPoseSet.poses) {
      if (target.kind !== 'mouth') continue;
      if (wholeFace || (input.preservePartId && target.partId !== input.preservePartId)) replaceSet.add(target.partId);
    }
  }
  for (const part of parts) {
    const partCharId = adaptivePartIdOfSource(part.source);
    if (partCharId === targetPartId || (partCharId !== undefined && replaceSet.has(partCharId))) {
      if (part.assetId && validImageAssetIds.has(part.assetId)) {
        fallbackAssetIds.add(part.assetId);
      }
      if (part.flaGraphic) {
        for (const id of part.flaGraphic.resourceAssetIds) {
          if (validImageAssetIds.has(id)) fallbackAssetIds.add(id);
        }
      }
    }
  }

  if (!chosenAsset || !chosenSource || !chosenKind) {
    return { parts, activeFace: null, fallbackAssetIds };
  }

  const targetVisual = parts[targetPartIndex]!;
  if (!targetVisual.imageTransform) {
    return { parts, activeFace: null, fallbackAssetIds };
  }
  const canRestoreOriginalParts =
    expressionAsset &&
    expressionSource?.kind === 'image' &&
    !parts.some((part) =>
      part.assetId === expressionSource.assetId ||
      part.flaGraphic?.resourceAssetIds.includes(expressionSource.assetId),
    );
  if (chosenKind === 'expression' && canRestoreOriginalParts && isImageUnavailable?.(expressionSource.assetId)) {
    return { parts, activeFace: null, fallbackAssetIds };
  }
  const targetBaseTransform = independentTarget ? targetVisual.imageTransform : stripCropTransformFromAdaptivePartMatrix(
    targetDefinitionPart,
    targetVisual.imageTransform,
  );
  const placementMatrix = composeAdaptiveFaceReplacementMatrix({
    targetBaseTransform,
    anchorRect: independentTarget ? targetVisual.localRect : faceBinding!.anchorRect,
    expressionPlacement: !independentTarget && expression
      ? faceBinding?.expressionPlacements?.[expression.id] : undefined,
    placement: withExpressionDirection(
      independentTarget ? { scale: 1, offsetX: 0, offsetY: 0, rotationDeg: 0, flipX: false } : faceBinding!.placement,
      chosenKind === 'expression' && expression?.flipX,
    ),
    resolvedWidth: chosenAsset.width,
    resolvedHeight: chosenAsset.height,
  });
  const geom = facePixelGeometry(project, chosenAsset, evaluated.id);
  const height = independentTarget ? evaluated.mouthHeight : undefined;
  const adjusted = height ? composeAffine(placementMatrix, { a: 1, b: 0, c: 0, d: height,
    tx: 0, ty: chosenAsset.height * (1 - height) / 2 }) : placementMatrix;
  const replacedImageTransform = composeAffine(adjusted, geom.pixelToCanvas);

  const replacedTarget: LayerVisualPart = {
    partId: targetVisual.partId,
    ownerLayerId: targetVisual.ownerLayerId,
    slot: 'adaptive-part',
    source: chosenSource.kind === 'fla-graphic'
      ? {
          kind: 'adaptive-part-fla-graphic',
          characterPartId: targetPartId,
          animationId: chosenSource.animationId,
        }
      : {
          kind: 'adaptive-part',
          characterPartId: targetPartId,
          assetId: geom.assetId!,
        },
    ...(geom.assetId ? { assetId: geom.assetId } : {}),
    ...(geom.flaGraphic ? { flaGraphic: geom.flaGraphic } : {}),
    localRect: geom.localRect,
    rotationDeg: 0,
    flipX: false,
    imageTransform: replacedImageTransform,
    visible: targetVisual.visible,
    ...(independentTarget && targetVisual.opacity !== undefined ? { opacity: targetVisual.opacity } : {}),
    drawOrder: targetVisual.drawOrder,
    ownerZIndex: targetVisual.ownerZIndex,
  };

  const nextParts = parts.map((part, index) => {
    if (index === targetPartIndex) return replacedTarget;
    const partCharId = adaptivePartIdOfSource(part.source);
    if (partCharId !== undefined && replaceSet.has(partCharId)) {
      return { ...part, visible: false };
    }
    return part;
  });

  if (!independentTarget && faceBinding?.keepBase) {
    // Keep both drawings at the original stack position. The source Part still
    // drives head motion and selection, but each visual needs its own raster.
    nextParts.splice(targetPartIndex, 0, { ...targetVisual, partId: `${targetVisual.partId}:base` });
  }

  const activeFace: ActiveCharacterFace = {
    currentExpressionId: expression?.id ?? '',
    ...(chosenSource.kind === 'fla-graphic' ? { visualSource: chosenSource } : {}),
    ...(mouthAsset?.flaGraphic ? { mouthResourceAssetIds: mouthAsset.flaGraphic.resourceAssetIds } : {}),
    ...(compatibleMouthAssetIds.size ? { compatibleMouthAssetIds: [...compatibleMouthAssetIds] } : {}),
    ...(chosenKind === 'mouth' && expressionSource?.kind === 'fla-graphic'
      ? { fallbackVisualSource: expressionSource }
      : {}),
    currentExpressionAssetId: expressionAsset?.assetId ?? '',
    source: chosenKind,
    assetId: chosenAsset.assetId ?? '',
    configuredMouthAssetId: character.mouthOpenAssetId ?? null,
    ...(canRestoreOriginalParts
      ? { originalPartsFallback: {
          partId: targetVisual.partId,
          assetIds: [...fallbackAssetIds].filter((id) => id !== expressionSource.assetId),
        } }
      : {}),
    fallbackAssetId:
      chosenKind === 'mouth'
        ? (independentTarget ? targetVisual.assetId : undefined) ?? expressionAsset?.assetId ?? null
        : (targetVisual.assetId ?? null),
  };

  return { parts: nextParts, activeFace, fallbackAssetIds };
}

type AdaptivePartsCharacter = Extract<
  Project['characters'][number],
  { mode: 'adaptive-parts' }
>;

type AdaptivePartVisualDefinition = {
  sourceRootTransform: CharacterPartTransform;
  parts: readonly Pick<CharacterPart, 'partId' | 'visualSource' | 'assetId' | 'imageMapping' | 'restTransform' | 'visible' | 'drawOrder'>[];
};

function adaptivePartVisuals(
  project: Project,
  character: AdaptivePartVisualDefinition,
  ownerLayerId: string,
  ownerZIndex: number,
  layerStartTimeMs = 0,
  timeMs?: number,
  replacements?: ReadonlyMap<string, CharacterPartInstanceVisual>,
): LayerVisualPart[] {
  return character.parts.map((part): LayerVisualPart => {
    const visualSource = resolveCharacterPartVisualSource(part);
    if (visualSource.kind === 'fla-graphic') {
      const definition = project.animations.find(
        (candidate) =>
          isFlaGraphicDefinition(candidate) &&
          candidate.id === visualSource.animationId,
      );
      if (
        !definition ||
        !isFlaGraphicDefinition(definition) ||
        (!definition.structure && !definition.missingStructureFile && !visualSource.nodePath)
      ) {
        throw new Error(
          `Adaptive Part ${part.partId} references unknown or unstructured FLA Graphic Definition: ${visualSource.animationId}.`,
        );
      }
      const missingTransform = visualSource.missingOverrideFiles?.[0]?.sha256;
      if (missingTransform || definition.missingStructureFile || visualSource.nodePath || visualSource.regionRef || visualSource.regionVector) {
        const pinnedFrameOrdinal =
          visualSource.poseFrameOrdinal ?? (definition.frames[0]?.ordinal ?? 0);
        const evaluated = !missingTransform && definition.structure && visualSource.nodePath
          ? evaluateFlaGraphicVisual({
              definition,
              frameOrdinal: pinnedFrameOrdinal,
              mode: 'instance',
              instanceTransformOverrides:
                visualSource.instanceTransformOverrides,
            })
          : null;
        const baseFrame = definition.frames.find(
          (candidate) => candidate.ordinal === pinnedFrameOrdinal,
        ) ?? definition.frames[0];
        const emptySubtreeVisual: EvaluatedFlaGraphicVisual = {
          mode: 'instance',
          frameOrdinal: pinnedFrameOrdinal,
          frameAssetId: evaluated?.frameAssetId ?? baseFrame?.assetId ?? '',
          frameOffset: evaluated?.frameOffset ?? baseFrame?.offset ?? { x: 0, y: 0 },
          frameViewport: evaluated?.frameViewport ?? baseFrame?.sourceViewport ?? {
            x: 0,
            y: 0,
            width: definition.source.canvas.width,
            height: definition.source.canvas.height,
          },
          canvas: definition.source.canvas,
          anchor: definition.source.anchor,
          structureFrame: {
            ordinal: pinnedFrameOrdinal,
            layers: [],
          },
          layers: [],
          resourceAssetIds: [],
        };
        const subtreeVisual =
          evaluated && evaluated.structureFrame && evaluated.layers && visualSource.nodePath
            ? selectFlaGraphicSubtreeVisual(
                evaluated,
                visualSource.nodePath,
                visualSource.regionVector || visualSource.regionRef
                  ? {
                      ...(visualSource.regionRef
                        ? { regionRef: visualSource.regionRef }
                        : {}),
                      ...(visualSource.regionVector
                        ? { regionVector: visualSource.regionVector }
                        : {}),
                    }
                  : undefined,
              )
            : emptySubtreeVisual;
        const tightBounds = characterPartSourceBounds(
          part,
          project.animations,
          project.assets,
        );
        const imageTransform = composeAffine(
          character.sourceRootTransform,
          part.restTransform,
        );
        return {
          partId: `${ownerLayerId}:${part.partId}`,
          ownerLayerId,
          slot: 'adaptive-part',
          source: {
            kind: 'adaptive-part-fla-graphic',
            characterPartId: part.partId,
            animationId: definition.id,
            ...(missingTransform ? { missingTransform } : {}),
          },
          flaGraphic: subtreeVisual,
          localRect: tightBounds ?? {
            x: 0,
            y: 0,
            width: 0,
            height: 0,
          },
          rotationDeg: 0,
          flipX: false,
          imageTransform,
          visible: part.visible,
          drawOrder: part.drawOrder,
          ownerZIndex,
        };
      }
      const temporalPlayback =
        timeMs !== undefined && hasFlaGraphicTemporalPlayback(definition);
      const playbackState = temporalPlayback
        ? resolveAnimationPlaybackFrameState(
            definition,
            layerStartTimeMs,
            0,
            { mode: 'loop', endBehavior: 'hold' },
            timeMs,
          )
        : null;
      const frameOrdinal = playbackState
        ? playbackState.frame.ordinal
        : (definition.frames[0]?.ordinal ?? 0);
      const flaGraphic = evaluateFlaGraphicVisual({
        definition,
        frameOrdinal,
        mode: 'instance',
        ...(playbackState ? { internalTimeMs: playbackState.internalTimeMs } : {}),
        instanceTransformOverrides: visualSource.instanceTransformOverrides,
      });
      if (!flaGraphic) {
        throw new Error(
          `Adaptive Part ${part.partId} cannot resolve frame ${frameOrdinal} of FLA Graphic ${definition.id}.`,
        );
      }
      if (!flaGraphic.structureFrame) {
        const fallbackAsset = imageAsset(project, flaGraphic.frameAssetId, ownerLayerId);
        const frameToCanvas = {
          a: fallbackAsset.width > 0 ? flaGraphic.frameViewport.width / fallbackAsset.width : 1,
          b: 0,
          c: 0,
          d: fallbackAsset.height > 0 ? flaGraphic.frameViewport.height / fallbackAsset.height : 1,
          tx: flaGraphic.frameOffset.x,
          ty: flaGraphic.frameOffset.y,
        };
        const imageTransform = composeAffine(
          character.sourceRootTransform,
          composeAffine(part.restTransform, frameToCanvas),
        );
        return {
          partId: `${ownerLayerId}:${part.partId}`,
          ownerLayerId,
          slot: 'adaptive-part',
          source: {
            kind: 'adaptive-part-fla-graphic',
            characterPartId: part.partId,
            animationId: definition.id,
          },
          assetId: fallbackAsset.id,
          localRect: {
            x: 0,
            y: 0,
            width: fallbackAsset.width,
            height: fallbackAsset.height,
          },
          rotationDeg: 0,
          flipX: false,
          imageTransform,
          visible: part.visible,
          drawOrder: part.drawOrder,
          ownerZIndex,
        };
      }
      const imageTransform = composeAffine(
        character.sourceRootTransform,
        part.restTransform,
      );
      const replacementBounds = replacements?.has(part.partId)
        ? (measureFlaGraphicSubtreeBounds(flaGraphic, project.assets) ?? {
            x: -flaGraphic.anchor.x,
            y: -flaGraphic.anchor.y,
            width: flaGraphic.canvas.width,
            height: flaGraphic.canvas.height,
          })
        : undefined;
      return {
        partId: `${ownerLayerId}:${part.partId}`,
        ownerLayerId,
        slot: 'adaptive-part',
        source: {
          kind: 'adaptive-part-fla-graphic',
          characterPartId: part.partId,
          animationId: definition.id,
        },
        flaGraphic,
        localRect: replacementBounds ?? {
          x: 0,
          y: 0,
          width: flaGraphic.canvas.width,
          height: flaGraphic.canvas.height,
        },
        rotationDeg: 0,
        flipX: false,
        imageTransform,
        visible: part.visible,
        drawOrder: part.drawOrder,
        ownerZIndex,
      };
    }

    const asset = imageAsset(project, visualSource.assetId, ownerLayerId);
    const mapping = visualSource.imageMapping;
    const expectedWidth = Math.round(mapping.crop.width * mapping.exportScale);
    const expectedHeight = Math.round(mapping.crop.height * mapping.exportScale);
    if (asset.width !== expectedWidth || asset.height !== expectedHeight) {
      throw new Error(
        `Adaptive Part ${part.partId} crop resolves to ${expectedWidth}x${expectedHeight}, but asset ${asset.id} is ${asset.width}x${asset.height}.`,
      );
    }
    const cropToSource: CharacterPartTransform = {
      a: 1 / mapping.exportScale,
      b: 0,
      c: 0,
      d: 1 / mapping.exportScale,
      tx: mapping.crop.x,
      ty: mapping.crop.y,
    };
    const imageTransform = composeAffine(
      character.sourceRootTransform,
      composeAffine(part.restTransform, cropToSource),
    );
    return {
      partId: `${ownerLayerId}:${part.partId}`,
      ownerLayerId,
      slot: 'adaptive-part',
      source: {
        kind: 'adaptive-part',
        characterPartId: part.partId,
        assetId: asset.id,
      },
      assetId: asset.id,
      localRect: {
        x: 0,
        y: 0,
        width: asset.width,
        height: asset.height,
      },
      rotationDeg: 0,
      flipX: false,
      imageTransform,
      visible: part.visible,
      drawOrder: part.drawOrder,
      ownerZIndex,
    };
  });
}

function adaptiveCharacterSourceBounds(
  project: Project,
  character: AdaptivePartsCharacter,
  parts: readonly LayerVisualPart[],
): VisualLocalRect {
  // Source geometry is independent of frame-local fallback viewport/offset.
  // Preserve PNG bounds while measuring Graphics against their full Definition canvas.
  // If a scoped subtree/region Part fails closed on render, reuse any persisted
  // historical regionVector bounds strictly for pivot stability without rendering it.
  const measuredParts = parts.flatMap((visual, index) => {
    const part = character.parts[index]!;
    const visualSource = resolveCharacterPartVisualSource(part);
    if (visualSource.kind !== 'fla-graphic') return [visual];
    let bounds = characterPartSourceBounds(
      part,
      project.animations,
      project.assets,
    );
    if (!bounds) {
      if (visualSource.regionRef || visualSource.nodePath || visualSource.regionVector) {
        bounds = characterPartRegionAnchorBounds(part, project.animations);
        if (!bounds) {
          return [];
        }
      } else {
        throw new Error(`Cannot resolve source bounds for Adaptive Part ${part.partId}.`);
      }
    }
    return [{
      ...visual,
      localRect: bounds,
      imageTransform: composeAffine(character.sourceRootTransform, part.restTransform),
    }];
  });
  if (measuredParts.length === 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  return visualPartBounds(measuredParts, null, true);
}

/** Source geometry used by composition fitting; independent of the Stage zoom. */
export function adaptiveCharacterViewport(project: Project, character: AdaptivePartsCharacter): VisualLocalRect {
  return adaptiveCharacterSourceBounds(project, character, adaptivePartVisuals(project, character, character.id, 0));
}

/** Returns the source-stage visual center used by a center-anchored Shot Layer. */
export function adaptiveCharacterSourceAnchor(
  project: Project,
  character: AdaptivePartsCharacter,
): VisualPoint {
  const bounds = adaptiveCharacterSourceBounds(
    project,
    character,
    adaptivePartVisuals(project, character, character.id, 0),
  );
  return {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height / 2,
  };
}

/**
 * Applies every resolved two-Bone vector skin (#1459) to its Part's evaluated
 * FLA Graphic vector regions. Rest geometry comes from the Definition and the
 * Bone rest world transforms; an invalid binding falls back locally with a
 * typed reason while every other Part keeps its normal evaluation.
 */
function applyCharacterVectorSkinVisuals(input: {
  character: AdaptivePartsCharacter;
  clip: AdaptiveShotMotion;
  values: readonly EvaluatedAnimationValue[];
  layerId: string;
  assets: readonly FlaGraphicAssetDimensionLike[];
  parts: readonly LayerVisualPart[];
  poses?: ReadonlyMap<string, EvaluatedCharacterBonePose>;
  /** Effective compatible replacements, not rigid fallback Parts. */
  replacements?: ReadonlyMap<string, CharacterPartInstanceVisual>;
  rigidPartIds?: ReadonlySet<string>;
}): LayerVisualPart[] {
  const skins = input.character.vectorSkins ?? [];
  if (skins.length === 0) return [...input.parts];
  const skinByPartId = new Map(skins.map((skin) => [skin.partId, skin]));
  // #1510 U6: protection is re-read from the current Character every frame. A
  // skin authored before a Part became face/mouth/head-follow stays stored but
  // must not deform it; removing the usage restores the same binding.
  const protectedPartIds = characterBoneProtectedPartIds(input.character);
  const poses = input.poses ?? evaluateCharacterBonePose({
    character: input.character,
    values: input.values,
    layerId: input.layerId,
  });
  const boneSegments = vectorSkinBoneRestSegments(input.character, poses);
  const clipDeltas = vectorSkinClipDeltas(poses, input.clip.adaptiveBasis.fixedCharacterCenter);
  const basisByPartId = new Map(input.clip.adaptiveBasis.parts.map((basis) => [basis.target.partId, basis]));
  return input.parts.map((part): LayerVisualPart => {
    if (part.source.kind !== 'adaptive-part-fla-graphic') return part;
    if (input.rigidPartIds?.has(part.source.characterPartId)) return part;
    const skin = skinByPartId.get(part.source.characterPartId);
    if (!skin) return part;
    const statusBase = {
      skinId: skin.id,
      boneIds: skin.boneIds,
      anchorCount: 0,
      pointCount: 0,
      deformed: false,
    };
    const fallback = (code: CharacterVectorSkinFallbackCode): LayerVisualPart => ({
      ...part,
      vectorSkin: { ...statusBase, fallback: code },
    });
    if (protectedPartIds.has(part.source.characterPartId)) {
      return fallback('protected-part');
    }
    if (!part.flaGraphic) return fallback('not-vector-content');
    if (!part.imageTransform) return fallback('missing-part');
    const basis = basisByPartId.get(skin.partId);
    if (!basis) return fallback('missing-part');
    const alignment = input.replacements?.get(skin.partId)?.alignment;
    const result = evaluateVectorSkinDeformation({
      visual: part.flaGraphic,
      posedClipTransform: part.imageTransform,
      restCharacterTransform: alignment ? multiplyAffineMatrices(basis.baseTransform, alignment) : basis.baseTransform,
      clipDeltas,
      skin,
      boneSegments,
      overrides: vectorSkinAnchorWeightsMap(skin),
    });
    if (!result.ok) return fallback(result.code);
    // #1471 R2: the authored `localRect` is the rest bounds, but LBS rewrites
    // the region geometry. Reuse the same vector range utilities the raster
    // consumes so this frame's runtime visual bounds cover the deformed shape
    // instead of clipping it in the Character composite/effect cache. Rest and
    // fallback frames keep their authored bounds bit for bit.
    const deformedBounds = result.deformed
      ? measureFlaGraphicSubtreeBounds(result.visual, input.assets)
      : null;
    return {
      ...part,
      flaGraphic: result.visual,
      ...(deformedBounds ? { localRect: deformedBounds } : {}),
      vectorSkin: {
        ...statusBase,
        anchorCount: result.anchorCount,
        pointCount: result.pointCount,
        deformed: result.deformed,
      },
    };
  });
}

function baseResult(
  evaluated: EvaluatedLayer,
  kind: LayerVisualKind,
  facePlacement: FacePlacement | null,
  parts: LayerVisualPart[],
  activeFace: ActiveCharacterFace | null,
  resources: LayerVisualResources,
  headGroup: LayerVisualHeadGroup | null = null,
): LayerVisualParts {
  return {
    ownerLayerId: evaluated.id,
    kind,
    ownerTransform: ownerTransform(evaluated),
    facePlacement,
    parts,
    headGroup,
    combinedLocalBounds: visualPartBounds(parts, headGroup),
    activeFace,
    resources,
  };
}

function composeAffine(
  outer: CharacterPartTransform,
  inner: CharacterPartTransform,
): CharacterPartTransform {
  const result = {
    a: outer.a * inner.a + outer.c * inner.b,
    b: outer.b * inner.a + outer.d * inner.b,
    c: outer.a * inner.c + outer.c * inner.d,
    d: outer.b * inner.c + outer.d * inner.d,
    tx: outer.a * inner.tx + outer.c * inner.ty + outer.tx,
    ty: outer.b * inner.tx + outer.d * inner.ty + outer.ty,
  };
  if (Object.values(result).some((value) => !Number.isFinite(value))) {
    throw new Error('Adaptive Part transform composition is not finite.');
  }
  return result;
}

/** Apply transient action placement to the latest evaluated owner transform. */
export function resolveCharacterActionRenderTransform(evaluated: EvaluatedLayer): VisualOwnerTransform {
  const transform = ownerTransform(evaluated);
  const placement = evaluated.characterAction?.placement;
  if (!placement) return transform;
  const offset = layerPivotStageVector(
    { x: placement.offsetX, y: placement.offsetY },
    transform.rotationDeg, transform.scaleX, transform.scaleY, transform.flipX,
  );
  return {
    ...transform,
    x: transform.x + offset.x,
    y: transform.y + offset.y,
    scaleX: transform.scaleX * placement.scale,
    scaleY: transform.scaleY * placement.scale,
  };
}

/** Convert the gesture target in the parent plane to the authored root pose. */
export function resolveCharacterActionRootPatch(
  evaluated: EvaluatedLayer,
  target: LayerDisplayTransformPatch,
): LayerDisplayTransformPatch {
  const placement = evaluated.characterAction?.placement;
  if (!placement || (placement.scale === 1 && placement.offsetX === 0 && placement.offsetY === 0)) {
    return target;
  }
  if (!Number.isFinite(placement.scale) || placement.scale <= 0) {
    throw new Error('角色动作缩放无效，无法编辑图层变换。');
  }

  const displayed = resolveCharacterActionRenderTransform(evaluated);
  const scaleX = target.scaleX !== undefined ? target.scaleX / placement.scale : evaluated.scaleX;
  const scaleY = target.scaleY !== undefined ? target.scaleY / placement.scale : evaluated.scaleY;
  const offset = layerPivotStageVector(
    { x: placement.offsetX, y: placement.offsetY },
    target.rotationDeg ?? evaluated.rotationDeg, scaleX, scaleY, evaluated.flipX,
  );
  const x = (target.x ?? displayed.x) - offset.x;
  const y = (target.y ?? displayed.y) - offset.y;
  return {
    ...target,
    ...(target.scaleX !== undefined ? { scaleX } : {}),
    ...(target.scaleY !== undefined ? { scaleY } : {}),
    ...(Math.abs(x - evaluated.x) > 1e-6 ? { x } : { x: undefined }),
    ...(Math.abs(y - evaluated.y) > 1e-6 ? { y } : { y: undefined }),
  };
}

/**
 * Resolves one logical Layer into its complete runtime visual parts.
 *
 * The returned part identities are ephemeral and stay under the one logical
 * owner Layer. Local geometry deliberately excludes the owner transform: Body
 * uses its Character-local placement, while Head and Face use their existing
 * Character-local placements. Head and Face share one internal Head Group.
 */
// Bitmap-local geometry depends on the immutable author Layer and ImageAsset,
// not the owner's animated transform. Keep only the last material per Layer.
const ordinaryBitmapLocal = new WeakMap<Layer, {
  readonly asset: ImageAsset;
  readonly zIndex: number;
  readonly visual: LayerVisualParts;
}>();

// One local pose per immutable layer. Resolve expression, mouth, skin, and
// any animated face placement before considering reuse. Keep the owner's
// world transform and head group live, even when all three bitmaps are held.
const lastCharacterParts = new WeakMap<Layer, {
  character: Project['characters'][number];
  assets: Project['assets'];
  pose?: EvaluatedCharacterNodePose;
  visual: LayerVisualParts;
}>();

function sameFacePose(a?: EvaluatedCharacterNodePose, b?: EvaluatedCharacterNodePose) {
  return a === b || Boolean(a && b && a.offsetX === b.offsetX && a.offsetY === b.offsetY &&
    a.scaleX === b.scaleX && a.scaleY === b.scaleY && a.flipX === b.flipX && a.rotationDeg === b.rotationDeg);
}

function heldCharacterVisual(visual: LayerVisualParts, evaluated: EvaluatedLayer): LayerVisualParts {
  const updated = { ...visual, ownerTransform: ownerTransform(evaluated) };
  if (visual.headGroup) {
    const transform = evaluated.headGroupTransform ?? IDENTITY_HEAD_GROUP_TRANSFORM;
    const old = visual.headGroup.transform;
    if (old.translateX !== transform.translateX || old.translateY !== transform.translateY ||
        old.scaleX !== transform.scaleX || old.scaleY !== transform.scaleY || old.rotationDeg !== transform.rotationDeg) {
      updated.headGroup = { ...visual.headGroup, transform: { ...transform } };
      updated.combinedLocalBounds = visualPartBounds(visual.parts, updated.headGroup);
    }
  }
  return updated;
}

function groupAffine(x: number, y: number, scaleX: number, scaleY: number, rotation: number,
  offsetX = 0, offsetY = 0): CharacterPartTransform {
  const radians = rotation * Math.PI / 180;
  const cos = Math.cos(radians), sin = Math.sin(radians);
  const a = cos * scaleX, b = sin * scaleX, c = -sin * scaleY, d = cos * scaleY;
  return { a, b, c, d, tx: x - a * offsetX - c * offsetY, ty: y - b * offsetX - d * offsetY };
}

function compositionPartSourceMatrix(part: LayerVisualPart) {
  if (part.imageTransform) return part.imageTransform;
  const t = visualPartRenderTransform(part);
  return groupAffine(t.x, t.y, t.scaleX, t.scaleY, t.rotation, t.offsetX, t.offsetY);
}

function resolveCompositionLayer(project: Project, layer: Layer, evaluated: EvaluatedLayer, compositionId: string, timeMs: number,
  unavailable: ((id: string) => boolean) | undefined, options?: LayerVisualOptions): LayerVisualParts {
  const definition = project.compositions?.find(item => item.id === compositionId);
  if (!definition) throw new Error('找不到合成定义。');
  const { content } = effectiveCompositionContent(project, definition, layer);
  const quantize = !!layer.compositionTiming || !!options?.quantizeComposition;
  const continuous = !!options?.nestedCompositionClock || !!evaluated.continuousCompositionClock;
  const parentTime = continuous ? evaluated.animationTimeMs ?? timeMs : timeMs;
  const sample = sampleCompositionSource(content.durationMs, project.fps, parentTime, layer.compositionTiming,
    continuous || !quantize ? 'continuous' : 'frame-sample', evaluated.compositionClockDirection);
  // An untimed wrapper forwards the parent sample unchanged. Only a timing
  // transform (or an already continuous clock) consumes the outer frame grid.
  const childContinuity = continuous || !!layer.compositionTiming;
  const childOptions = { ...options, nestedCompositionClock: childContinuity, ...(quantize ? { quantizeComposition: true } : {}) };
  const localTime = sample?.clockTimeMs ?? 0;
  const frameTime = quantize ? sample?.frameStartMs ?? 0 : sample?.sourceTimeMs ?? 0;
  const at = (time: number) => {
    const frame = evaluateShotAtTime(content, time, project, childContinuity ? { continuousCompositionClock: true, compositionClockDirection: sample?.direction } : undefined);
    return content.dialogues.length ? projectShotDialogueVisual(project, content, frame) : frame;
  };
  const frame = sample ? at(frameTime) : undefined;
  const nestedTime = frameTime !== localTime && content.layers.some(layer => layer.source.kind === 'composition') ? at(localTime) : frame;
  const clocked = new Map(nestedTime?.layers.map(item => [item.id, item]));
  const nestedIds = new Set(content.layers.flatMap(item => item.source.kind === 'composition' ? [item.id] : []));
  const parts: LayerVisualPart[] = [];
  const resources: LayerVisualResources = { required: [], candidates: [], fallback: [] };
  const origin = groupAffine(-definition.width / 2, -definition.height / 2, 1, 1, 0);
  const evaluatedChildren = frame?.layers.map(child => nestedIds.has(child.id) ? clocked.get(child.id) ?? child : child) ?? [];
  const masks = evaluatedChildren.filter(item => item.coverageMask?.role === 'mask-layer');
  const maskIssues: CoverageMaskGeometryIssue[] = [];
  const stage = { width: definition.width, height: definition.height };
  const maskResult = masks.length ? buildCoverageMaskClips({ ...stage, layers: masks.map(mask => {
    const visual = resolveLayerVisualParts(project, content, mask, frameTime, unavailable, childOptions);
    for (const key of ['required', 'candidates', 'fallback'] as const) resources[key].push(...visual.resources[key]);
    return { evaluated: mask, visual, render: buildStageLayerRenderInstruction({ ...visual.ownerTransform, id: mask.id,
      assetId: visual.parts[0]?.assetId ?? mask.id, assetWidth: Math.max(1, visual.combinedLocalBounds.width),
      assetHeight: Math.max(1, visual.combinedLocalBounds.height),
    }, stage, false) };
  }) }, undefined, new Map(project.assets.flatMap(asset => asset.kind === 'image' ? [[asset.id, asset] as const] : []))) : null;
  maskIssues.push(...(maskResult?.issues ?? []));
  for (const child of evaluatedChildren.sort((a, b) => a.zIndex - b.zIndex)) {
    if (child.control || !child.visible || child.opacity === 0 || child.coverageMask?.role === 'mask-layer') continue;
    const mask = maskResult?.clips.get(child.id);
    if (mask?.empty) continue;
    const inner = resolveLayerVisualParts(project, content, child, nestedIds.has(child.id) ? localTime : frameTime, unavailable, childOptions);
    const { x, y, scaleX, scaleY, flipX, rotationDeg } = inner.ownerTransform;
    maskIssues.push(...(inner.compositionMaskIssues ?? []));
    const direct = groupAffine(x, y, flipX ? -scaleX : scaleX, scaleY, rotationDeg);
    const position = composeAffine(origin, child.parentSpace ? composeAffine(child.parentSpace, direct) : direct);
    for (const key of ['required', 'candidates', 'fallback'] as const) resources[key].push(...inner.resources[key]);
    const ordered = inner.adjustedEffects ?? child.effectStack ?? [];
    const primary = inner.parts[0];
    if (primary && (ordered.some(entry => !isTemporalLayerEffect(entry.settings)) || inner.history?.length || child.visualEffects ||
        inner.compositionCrop && (inner.explicitCompositionCrop || child.opacity !== 1))) {
      const clips: VisualCompositionClip[] = mask ? [{ clip: mask, matrix: origin }] : [];
      parts.push({ ...primary, partId: `${evaluated.id}:${child.id}:scoped-effects`, ownerLayerId: evaluated.id,
        ownerZIndex: evaluated.zIndex, drawOrder: parts.length, compositionClips: clips, visible: true, opacity: 1,
        nestedGroup: { id: child.id, matrix: position, sourceMs: frameTime, opacity: child.opacity,
          visual: inner, prefix: ordered, legacy: child.visualEffects },
      });
      continue;
    }
    for (const part of inner.parts) {
      if (part.visible === false || part.opacity === 0) continue;
      if (part.bitmapSkin) throw new Error('此合成含暂不支持嵌套的网格蒙皮。');
      let transform = position;
      if (inner.headGroup?.partIds.includes(part.partId)) {
        const group = visualHeadGroupRenderTransform(inner.headGroup);
        transform = composeAffine(transform, groupAffine(group.x, group.y, group.scaleX, group.scaleY,
          group.rotation, group.offsetX, group.offsetY));
      }
      transform = composeAffine(transform, compositionPartSourceMatrix(part));
      const graphic = part.flaGraphic ?? inner.flaGraphic;
      const compositionClips: VisualCompositionClip[] = [
        ...(mask ? [{ clip: mask, matrix: origin }] : []),
        ...(part.compositionClips ?? []).map(nested => ({ clip: nested.clip, matrix: composeAffine(position, nested.matrix) })),
      ];
      parts.push({ ...part, partId: `${evaluated.id}:${part.partId}`, ownerLayerId: evaluated.id, ownerZIndex: evaluated.zIndex,
        drawOrder: parts.length, rotationDeg: 0, flipX: false, imageTransform: transform, opacity: (part.opacity ?? 1) * child.opacity,
        ...(graphic ? { flaGraphic: graphic, assetId: undefined } : {}),
        localRect: { ...part.localRect, x: 0, y: 0 },
        ...(compositionClips.length ? { compositionClips } : {}),
        ...(part.nestedGroup ? { nestedGroup: { ...part.nestedGroup,
          matrix: multiplyAffineMatrices(position, part.nestedGroup.matrix), opacity: child.opacity * part.nestedGroup.opacity,
        } } : {}),
      });
    }
  }
  const authoredCrop = layer.compositionCrop ?? definition.crop;
  const crop = authoredCrop ?? { x: 0, y: 0, width: definition.width, height: definition.height };
  const bounds = { ...crop, x: crop.x - definition.width / 2, y: crop.y - definition.height / 2 };
  return { ...baseResult(evaluated, 'composition', null, parts, null, resources),
    combinedLocalBounds: bounds, compositionCrop: bounds, explicitCompositionCrop: Boolean(authoredCrop), ...(maskIssues.length ? { compositionMaskIssues: maskIssues } : {}), compositionSize: { width: definition.width, height: definition.height },
  };
}

type LayerVisualOptions = { collectCandidates?: boolean; quantizeComposition?: boolean; nestedCompositionClock?: boolean; omitTemporalEffects?: boolean };

function withLayerAdjustmentVisuals(project: Project, shot: Shot, evaluated: EvaluatedLayer, timeMs: number,
  visual: LayerVisualParts, options: LayerVisualOptions | undefined): LayerVisualParts {
  if (!evaluated.adjustments?.length) return visual;
  const own = layerPoseMatrix({ ...evaluated, ...visual.ownerTransform });
  const inverse = invertAffineMatrix(evaluated.parentSpace ? multiplyAffineMatrices(evaluated.parentSpace, own) : own);
  const needsMask = evaluated.adjustments.some(pass => pass.maskLayerId);
  const poses = needsMask ? evaluateShotAtTime(shot, timeMs, project).layers : [];
  const images = needsMask ? new Map(project.assets.flatMap(asset => asset.kind === 'image' ? [[asset.id, asset] as const] : [])) : undefined;
  const byMask = new Map<string, CoverageMaskClip | undefined>();
  const adjust = evaluated.adjustments.flatMap(pass => {
    const bare = pass.effects.map(entry => ({ ...entry, id: pass.id + ':' + entry.id }));
    if (!pass.maskLayerId) return bare;
    if (!inverse) return [];
    if (!byMask.has(pass.maskLayerId)) {
      const mate = poses.find(row => row.id === pass.maskLayerId);
      if (mate) {
        const maskVisual = resolveLayerVisualPartsBase(project, shot, mate, timeMs, undefined, { ...options, omitTemporalEffects: true });
        const geometry = resolveCoverageMaskGeometry({ layer: { evaluated: mate, visual: maskVisual,
          render: buildStageLayerRenderInstruction({ ...maskVisual.ownerTransform, id: mate.id, assetId: mate.assetId,
            assetWidth: Math.max(1, maskVisual.combinedLocalBounds.width), assetHeight: Math.max(1, maskVisual.combinedLocalBounds.height) },
          { width: project.width, height: project.height }, false) },
          width: project.width, height: project.height, imageSizes: images });
        byMask.set(pass.maskLayerId, geometry.status === 'unsupported' ? undefined : { maskLayerId: pass.maskLayerId,
          paths: geometry.paths, empty: geometry.status === 'empty', issues: geometry.issues, fillRule: geometry.fillRule });
      } else byMask.set(pass.maskLayerId, undefined);
    }
    const clip = byMask.get(pass.maskLayerId);
    return clip && !clip.empty ? bare.map(entry => ({ ...entry, coverage: { clip, local: inverse } })) : [];
  });
  return adjust.length ? { ...visual, adjustedEffects: [...evaluated.effectStack ?? [], ...adjust] } : visual;
}

export function resolveLayerVisualParts(
  project: Project, shot: { layers: readonly Layer[] }, evaluated: EvaluatedLayer, timeMs = 0,
  unavailable?: (assetId: string) => boolean, options?: LayerVisualOptions,
): LayerVisualParts {
  const base = resolveLayerVisualPartsBase(project, shot, evaluated, timeMs, unavailable, options);
  const visual = 'durationMs' in shot && 'timelineEvents' in shot
    ? withLayerAdjustmentVisuals(project, shot as Shot, evaluated, timeMs, base, options) : base;
  if (options?.omitTemporalEffects || !evaluated.effectStack?.some(effect => isTemporalLayerEffect(effect.settings)) ||
      !('durationMs' in shot) || !('timelineEvents' in shot)) return visual;
  const layer = findLayerById(shot.layers, evaluated.id);
  if (!layer) return visual;
  const world = (pose: EvaluatedLayer, rendered: LayerVisualParts) => {
    const local = layerPoseMatrix({ ...pose, ...rendered.ownerTransform });
    return pose.parentSpace ? multiplyAffineMatrices(pose.parentSpace, local) : local;
  };
  const inverse = invertAffineMatrix(world(evaluated, visual));
  if (!inverse) return visual;
  const resources: LayerVisualResources = { required: [...visual.resources.required],
    candidates: [...visual.resources.candidates], fallback: [...visual.resources.fallback] };
  const history = sampleTemporalLayerEffects(project, shot as Shot, layer, evaluated, timeMs).flatMap(sample => {
    const historic = resolveLayerVisualPartsBase(project, shot, sample.layer, sample.sourceMs, unavailable,
      { ...options, omitTemporalEffects: true });
    if (!historic.parts.length) return [];
    for (const key of ['required', 'candidates', 'fallback'] as const) resources[key].push(...historic.resources[key]);
    return [{ id: sample.id, effectId: sample.effectId, matrix: multiplyAffineMatrices(inverse, world(sample.layer, historic)),
      sourceMs: sample.sourceMs, opacity: Math.min(1, sample.opacity / Math.max(1e-6, evaluated.opacity)), visual: historic,
      prefix: sample.prefix, legacy: sample.layer.visualEffects }];
  });
  return history.length ? { ...visual, history: [...history, ...(visual.history ?? [])], resources } : visual;
}

function resolveLayerVisualPartsBase(
  project: Project,
  shot: { layers: readonly Layer[] },
  evaluated: EvaluatedLayer,
  timeMs = 0,
  isImageUnavailable?: (assetId: string) => boolean,
  options?: LayerVisualOptions,
): LayerVisualParts {
  const layer = findLayerById(shot.layers, evaluated.id);
  if (!layer) {
    throw new Error(`Cannot resolve visual owner Layer ${evaluated.id}.`);
  }

  let nativeAction: LayerVisualParts | undefined;
  if (evaluated.characterAction) {
    const actionLayer: Layer = {
      ...layer,
      source: { kind: 'animation', animationId: evaluated.characterAction.animationId },
    };
    const actionEvaluated: EvaluatedLayer = {
      ...evaluated,
      ...resolveCharacterActionRenderTransform(evaluated),
      characterAction: undefined,
    };
    nativeAction = resolveLayerVisualPartsBase(
      project,
      { layers: shot.layers.map((candidate) => candidate.id === layer.id ? actionLayer : candidate) },
      actionEvaluated,
      timeMs,
      isImageUnavailable,
    );
    const actor = layer.source.kind === 'character' && resolveLayerCharacter(project, layer, evaluated.activeSkinId);
    if (!nativeAction.flaGraphic?.structureFrame || !actor || actor.mode !== 'adaptive-parts' ||
        (!actor.faceBinding && !actor.mouthPoseSet)) return nativeAction;
  }

  const source = layer.source;
  if (source.kind === 'composition') return resolveCompositionLayer(project, layer, evaluated, source.compositionId, timeMs, isImageUnavailable, options);
  if (source.kind === 'control') {
    return {
      ...baseResult(evaluated, 'ordinary-image', null, [], null, { required: [], candidates: [], fallback: [] }),
      combinedLocalBounds: { x: -36, y: -36, width: 72, height: 72 },
    };
  }
  if (layer.particleEmitter && (source.kind === 'asset' || source.kind === 'particle')) {
    const asset = source.kind === 'asset' ? imageAsset(project, evaluated.assetId || source.assetId, layer.id) : undefined;
    const localTime = timeMs;
    const fullShot = 'durationMs' in shot && 'timelineEvents' in shot ? shot as Shot : undefined;
    const driver = layer.particleEmitter.driver;
    const sampled = fullShot
      ? sampleAttachedParticles(project, fullShot, layer, evaluated, localTime)
      : sampleParticleEmitter(layer.particleEmitter, localTime);
    const appearance = layer.particleEmitter.appearance;
    const textures = particleTextures(project, layer.particleEmitter);
    const textureIds = [...new Set(textures.map(row => row.assetId))];
    const sprites = applyParticleTextures(sampled, textures, Boolean(appearance && 'playback' in appearance && appearance.playback === 'loop'));
    const width = asset?.width ?? GEOMETRIC_PARTICLE_SIZE, height = asset?.height ?? GEOMETRIC_PARTICLE_SIZE;
    let left = -width / 2, right = width / 2, top = -height / 2, bottom = height / 2;
    for (const sprite of sprites) {
      const scale = sprite.affine ? Math.max(Math.hypot(sprite.affine.a, sprite.affine.b), Math.hypot(sprite.affine.c, sprite.affine.d)) : 1;
      const radius = Math.hypot(width, height) * sprite.scale * scale / 2;
      left = Math.min(left, sprite.x - radius);
      right = Math.max(right, sprite.x + radius);
      top = Math.min(top, sprite.y - radius);
      bottom = Math.max(bottom, sprite.y + radius);
    }
    const part: LayerVisualPart = { partId: `${layer.id}:particle-batch`, ownerLayerId: layer.id, slot: 'single',
      source: asset ? { kind: 'asset', assetId: asset.id } : { kind: 'particle' },
      ...(asset ? { assetId: asset.id } : {}), localRect: centeredRect({ width, height }),
      rotationDeg: 0, flipX: false, drawOrder: 0, ownerZIndex: evaluated.zIndex,
      particleBatch: { frameKey: `${localTime}:${JSON.stringify(layer.particleEmitter)}${JSON.stringify(textures)}${layer.particleEmitter.anchor || layer.particleEmitter.driver ||
        layer.particleEmitter.space === 'world' ? ':' + JSON.stringify(sprites) : ''}`, sprites,
        appearance, blend: sampleParticleBlend(layer.particleEmitter, localTime,
          driver && fullShot ? effectDriverTime(fullShot, driver) : undefined), textureIds },
    };
    return { ...baseResult(evaluated, 'particle-emitter', null, [part], null, {
      required: [...new Set([...(asset ? [asset.id] : []), ...textureIds])].map(assetId => ({ assetId, reason: 'current-layer' })),
      candidates: [], fallback: [],
    }), combinedLocalBounds: { x: left, y: top, width: right - left, height: bottom - top } };
  }
  if (source.kind === 'particle') throw new Error('几何发射器缺少外观设置。');
  if (source.kind === 'asset') {
    const asset = imageAsset(project, evaluated.assetId || source.assetId, layer.id);
    const previous = ordinaryBitmapLocal.get(layer);
    if (previous?.asset === asset && previous.zIndex === evaluated.zIndex) {
      return { ...previous.visual, ownerTransform: ownerTransform(evaluated) };
    }
    const registration = source.artworkRegistration;
    const angle = (registration?.rotationDeg ?? 0) * Math.PI / 180;
    const part: LayerVisualPart = {
      partId: `${layer.id}:single`,
      ownerLayerId: layer.id,
      slot: 'single',
      source: { kind: 'asset', assetId: asset.id },
      assetId: asset.id,
      localRect: registration ? { x: 0, y: 0, width: asset.width, height: asset.height } : centeredRect(asset),
      ...(registration && { imageTransform: { a: Math.cos(angle) * registration.scale, b: Math.sin(angle) * registration.scale,
        c: -Math.sin(angle) * registration.scale, d: Math.cos(angle) * registration.scale, tx: registration.x, ty: registration.y } }),
      rotationDeg: 0,
      flipX: false,
      drawOrder: 0,
      ownerZIndex: evaluated.zIndex,
    };
    const visual = baseResult(
      evaluated,
      'ordinary-image',
      null,
      [part],
      null,
      {
        required: [{ assetId: asset.id, reason: 'current-layer' }],
        candidates: [],
        fallback: [],
      },
    );
    ordinaryBitmapLocal.set(layer, { asset, zIndex: evaluated.zIndex, visual });
    return visual;
  }

  if (source.kind === 'video') {
    const videoAsset = findAssetById(project.assets, source.assetId);
    if (!videoAsset || videoAsset.kind !== 'video') {
      throw new Error('Cannot resolve video asset ' + source.assetId + ' for layer ' + layer.id + '.');
    }
    const sample = evaluateFlaVideoClock({
      shotTimeMs: timeMs,
      layerStartTimeMs: layer.startTimeMs ?? 0,
      timing: videoAsset.videoTiming,
      playbackMode: source.playbackMode,
      trimStartMs: source.trimStartMs,
      trimEndMs: source.trimEndMs,
      heldFrameIndex: source.heldFrameIndex,
      sourceFps: source.sourceFps,
    });
    const frameKey = sample ? flaVideoFrameAssetKey(videoAsset.id, sample.sampleIndex) : null;
    const parts: LayerVisualPart[] = frameKey
      ? [{
          partId: `${layer.id}:video-frame`,
          ownerLayerId: layer.id,
          slot: 'single',
          source: { kind: 'asset', assetId: frameKey },
          assetId: frameKey,
          localRect: centeredRect(videoAsset),
          rotationDeg: 0,
          flipX: false,
          drawOrder: 0,
          ownerZIndex: evaluated.zIndex,
        }]
      : [];
    return baseResult(
      evaluated,
      'ordinary-image',
      null,
      parts,
      null,
      {
        required: frameKey ? [{ assetId: frameKey, reason: 'current-layer' }] : [],
        candidates: [],
        fallback: [],
      },
    );
  }

  if (source.kind === 'animation') {
    const animation = project.animations.find(
      (candidate) => candidate.id === source.animationId,
    );
    if (animation && 'kind' in animation && animation.kind === 'fla-graphic') {
      if (layer.missingOverrideFiles || animation.missingOverrideFiles)
        return baseResult(evaluated, 'fla-graphic', null, [], null, { required: [], candidates: [], fallback: [] });
      const frameOrdinal =
        evaluated.animationFrame?.animationId === animation.id
          ? evaluated.animationFrame.frameOrdinal
          : animation.frames.find(
              (candidate) => candidate.assetId === evaluated.assetId,
            )?.ordinal ?? animation.frames[0]?.ordinal ?? 0;
      const flaGraphic = evaluateFlaGraphicVisual({
        definition: animation as FlaGraphicDefinition,
        frameOrdinal,
        mode: 'instance',
        instanceTransformOverrides: layer.flaGraphicInstanceTransformOverrides,
        instanceShapeOverrides: layer.flaGraphicInstanceShapeOverrides,
        hiddenLayers: layer.flaGraphicHiddenLayers,
        instanceTextOverrides: layer.flaGraphicInstanceTextOverrides,
        internalTimeMs: evaluated.animationFrame?.internalTimeMs,
        instanceColor: source.flaOccurrence?.instanceColor,
      });
      if (!flaGraphic) {
        throw new Error('Cannot resolve FLA Graphic frame ' + frameOrdinal + ' for layer ' + layer.id + '.');
      }
      const bakedAsset = flaGraphic.structureFrame || animation.missingStructureFile
        ? resolveImageAsset(project, flaGraphic.frameAssetId)
        : imageAsset(project, flaGraphic.frameAssetId, layer.id);
      const parts: LayerVisualPart[] = bakedAsset
        ? [{
            partId: layer.id + ':animation-frame',
            ownerLayerId: layer.id,
            slot: 'single',
            source: {
              kind: 'animation-frame',
              animationId: animation.id,
              assetId: bakedAsset.id,
            },
            assetId: bakedAsset.id,
            localRect: {
              x: flaGraphic.frameOffset.x - flaGraphic.canvas.width / 2,
              y: flaGraphic.frameOffset.y - flaGraphic.canvas.height / 2,
              width: flaGraphic.frameViewport.width,
              height: flaGraphic.frameViewport.height,
            },
            rotationDeg: 0,
            flipX: false,
            drawOrder: 0,
            ownerZIndex: evaluated.zIndex,
          }]
        : flaGraphic.structureFrame
          ? [{
              // A native Definition has no baked frame asset; the structured
              // visual above is the only display source (same render path as a
              // source-backed Definition).
              partId: layer.id + ':animation-frame',
              ownerLayerId: layer.id,
              slot: 'single',
              source: {
                kind: 'animation-frame',
                animationId: animation.id,
              },
              localRect: {
                x: -flaGraphic.canvas.width / 2,
                y: -flaGraphic.canvas.height / 2,
                width: flaGraphic.canvas.width,
                height: flaGraphic.canvas.height,
              },
              rotationDeg: 0,
              flipX: false,
              drawOrder: 0,
              ownerZIndex: evaluated.zIndex,
            }]
          : [];
      const required = flaGraphic.resourceAssetIds.flatMap((assetId) => {
        const resource = findAssetById(project.assets, assetId);
        return resource && resource.kind === 'image'
          ? [{
              assetId,
              reason: assetId === flaGraphic.frameAssetId
                ? 'current-layer' as const
                : 'fla-graphic-resource' as const,
            }]
          : [];
      });
      return {
        ...baseResult(
          evaluated,
          'fla-graphic',
          null,
          parts,
          null,
          { required, candidates: [], fallback: [] },
        ),
        flaGraphic,
        combinedLocalBounds: {
          x: -flaGraphic.canvas.width / 2,
          y: -flaGraphic.canvas.height / 2,
          width: flaGraphic.canvas.width,
          height: flaGraphic.canvas.height,
        },
      };
    }
    const frameAssetId = evaluated.assetId || animation?.frames[0]?.assetId;
    if (!animation || !frameAssetId) {
      throw new Error(`Cannot resolve animation ${source.animationId}.`);
    }
    const asset = imageAsset(project, frameAssetId, layer.id);
    const frame = animation.frames.find(
      (candidate) => candidate.assetId === frameAssetId,
    ) ?? animation.frames[0]!;
    const canvas =
      evaluated.animationFrame?.animationId === animation.id
        ? evaluated.animationFrame.canvas
        : animation.source.canvas;
    const offset =
      evaluated.animationFrame?.animationId === animation.id
        ? evaluated.animationFrame.offset
        : frame.offset;
    const viewport =
      evaluated.animationFrame?.animationId === animation.id
        ? evaluated.animationFrame.viewport
        : frame.sourceViewport;
    const part: LayerVisualPart = {
      partId: `${layer.id}:animation-frame`,
      ownerLayerId: layer.id,
      slot: 'single',
      source: {
        kind: 'animation-frame',
        animationId: animation.id,
        assetId: asset.id,
      },
      assetId: asset.id,
      localRect: {
        x: offset.x - canvas.width / 2,
        y: offset.y - canvas.height / 2,
        width: viewport.width,
        height: viewport.height,
      },
      rotationDeg: 0,
      flipX: false,
      drawOrder: 0,
      ownerZIndex: evaluated.zIndex,
    };
    const otherFrames = animation.frames.flatMap((candidate) =>
      candidate.assetId && candidate.assetId !== asset.id
        ? [{
            assetId: candidate.assetId,
            reason: 'animation-frame' as const,
          }]
        : [],
    );
    return {
      ...baseResult(
        evaluated,
        'ordinary-image',
        null,
        [part],
        null,
        {
          required: [{ assetId: asset.id, reason: 'current-layer' }],
          candidates: otherFrames,
          fallback: [],
        },
      ),
      combinedLocalBounds: {
        x: -canvas.width / 2,
        y: -canvas.height / 2,
        width: canvas.width,
        height: canvas.height,
      },
    };
  }

  const character = resolveLayerCharacter(project, layer, evaluated.activeSkinId);
  if (!character) {
    throw new Error(`Cannot resolve Character ${source.characterId}.`);
  }
  if (character.mode === 'adaptive-parts') {
    const collectCandidates = options?.collectCandidates !== false;
    const shotTimelineEvents = 'timelineEvents' in shot && Array.isArray(shot.timelineEvents) ? shot.timelineEvents : [];
    const switchTimeMs = evaluated.visualSwitchTimeMs ?? timeMs;
    const orderEvents = shotTimelineEvents
      .filter((event) =>
        event.type === 'character-part-order' &&
        event.layerId === layer.id &&
        event.startMs <= switchTimeMs,
      )
      .sort((a, b) => a.startMs - b.startMs);
    const partOrderSignature = orderEvents.length > 0
      ? orderEvents.map((event) => event.type === 'character-part-order' ? `${event.partId}:${event.drawOrder}` : '').join('|')
      : '';
    const cachedAdaptive = !nativeAction ? adaptivePartsVisualCache.get(layer) : undefined;
    if (
      cachedAdaptive &&
      cachedAdaptive.assets === project.assets &&
      cachedAdaptive.animations === project.animations &&
      cachedAdaptive.character === character &&
      cachedAdaptive.collectCandidates === collectCandidates &&
      cachedAdaptive.partOrderSignature === partOrderSignature &&
      sameUnavailableChecks(cachedAdaptive.unavailableChecks, isImageUnavailable)
    ) {
      if (cachedAdaptive.evaluated === evaluated && cachedAdaptive.timeMs === timeMs) {
        return cachedAdaptive.visual;
      }
      if (
        (!cachedAdaptive.hasAnimatedPartGraphic || cachedAdaptive.timeMs === timeMs) &&
        isAdaptivePoseUnchanged(cachedAdaptive.evaluated, evaluated)
      ) {
        return { ...cachedAdaptive.visual, ownerTransform: ownerTransform(evaluated) };
      }
    }

    const unavailableChecks = new Map<string, boolean>();
    const trackedIsImageUnavailable = isImageUnavailable
      ? (assetId: string): boolean => {
          const unavailable = isImageUnavailable(assetId);
          unavailableChecks.set(assetId, unavailable);
          return unavailable;
        }
      : undefined;

    const authoredClip = hasAdaptiveBasis(layer.shotMotion) ? layer.shotMotion : undefined;
    const layeredAction = evaluated.layeredCharacterAction;
    const clip = authoredClip ?? (layeredAction || layer.characterBoneBasePose || (evaluated.characterBonePose?.length && !(evaluated.animationValues?.length))
      ? resolveLiveCharacterPoseBasis(project, character, layer.id, Boolean(layeredAction)) : undefined);
    const protectedParts = characterBoneProtectedPartIds(character);
    const partOverrides = layer.characterPartOverrides;
    const lockedAdjustments = partOverrides && character.mouthPoseSet
      ? new Set([...protectedParts].filter(id => !isIndependentMouthPart(character, id))) : protectedParts;
    const replacements = new Map<string, CharacterPartInstanceVisual>();
    const rigidPartIds = new Set<string>();
    const originalBitmapFallbackIds = new Set<string>();
    if (partOverrides || evaluated.characterPartAttachments?.length) {
      const active = new Map(evaluated.characterPartAttachments?.map(event => [event.partId, event]));
      const partIds = new Set([...Object.keys(partOverrides ?? {}), ...active.keys()]);
      for (const partId of partIds) {
        if (protectedParts.has(partId)) continue;
        const authoredBase = partOverrides?.[partId]?.visual;
        const { visual } = resolveCharacterPartInstanceVisualSelection(
          project, layer, character, partId, active.get(partId), trackedIsImageUnavailable,
        );
        if (!visual) continue;
        replacements.set(partId, visual);
        if (visual.deformation === 'rigid') rigidPartIds.add(partId);
        if (authoredBase && authoredBase !== visual && authoredBase.source.kind === 'image') {
          originalBitmapFallbackIds.add(authoredBase.source.assetId);
        }
        const original = resolveCharacterPartInstanceBaseSource(layer, character, partId);
        if (original?.kind === 'image') originalBitmapFallbackIds.add(original.assetId);
      }
    }
    // A clip freezes geometry, not the actor's explicitly selected wardrobe.
    // Keep the original pose/registration while allowing named and instance
    // skins to present the current bitmap. Explicit visual attachments win.
    if (authoredClip) {
      const skin = character.skins?.find(item => item.id === evaluated.activeSkinId);
      const resolvedParts = new Map(character.parts.map(part => [part.partId, part]));
      for (const basis of authoredClip.adaptiveBasis.parts) {
        const partId = basis.target.partId;
        if ((!character.importProvenance?.library && !skin?.partImages?.[partId] && !layer.characterAppearance?.partImages?.[partId]) ||
            replacements.has(partId) || basis.visualSource.kind !== 'image') continue;
        const part = resolvedParts.get(partId);
        const source = part && resolveCharacterPartVisualSource(part);
        if (source?.kind !== 'image' || trackedIsImageUnavailable?.(source.assetId) ||
            JSON.stringify(source) === JSON.stringify(basis.visualSource)) continue;
        const originalBounds = characterPartInstanceSourceBounds(project, partId, basis.visualSource);
        const replacementBounds = characterPartInstanceSourceBounds(project, partId, source);
        if (!originalBounds || !replacementBounds) continue;
        replacements.set(partId, { source, alignment: characterPartInstanceAlignment({
          originalBounds, replacementBounds, sizeMode: 'original',
        }) });
      }
    }
    let parts: LayerVisualPart[];
    let visualDefinition: AdaptivePartVisualDefinition = character;
    if (clip) {
      const values = evaluated.animationValues ?? [];
      // The lock post-pass can synthesize Bone values without authoring Bone
      // tracks. Require every authored slot exactly once, while admitting only
      // the formal instance's evaluated Bone pose slots beyond the Clip.
      const poseSlot = ({ target, property }: Pick<EvaluatedAnimationValue, 'target' | 'property'>) =>
        `${animationTargetIdentity(target)}:${property}`;
      const remaining = new Set(clip.tracks.filter(({ target }) => target.kind !== 'layer').map(poseSlot));
      const seen = new Set<string>();
      const boneSlots = new Map<string, number>();
      const syntheticBones = new Set<string>();
      const posedBones = new Set(evaluated.characterBonePose?.map(pose => pose.boneId));
      const invalid = values.some(value => {
        const slot = poseSlot(value);
        if (seen.has(slot)) return true;
        seen.add(slot);
        const { target, property } = value;
        if (target.kind === 'character-bone') boneSlots.set(target.boneId, 1 + (boneSlots.get(target.boneId) ?? 0));
        if (remaining.delete(slot)) return false;
        if (target.kind !== 'character-bone' || target.layerId !== layer.id ||
            !(layer.endEffectorLocks?.length || layer.characterBoneBasePose?.[target.boneId]) ||
            !posedBones.has(target.boneId) || !property.startsWith('transform.')) return true;
        syntheticBones.add(target.boneId);
        return false;
      });
      if (invalid || remaining.size > 0 || [...syntheticBones].some(boneId => boneSlots.get(boneId) !== 5))
        throw new Error('Animation Clip requires complete Shot-time evaluation.');
      const poseClip = withCharacterPartInstanceBasisAdjustments(clip, layer, lockedAdjustments);
      const layeredTransforms = layeredAction ? resolveLayeredCharacterPartTransforms(poseClip, character, values, layeredAction) : undefined;
      // One authored Bone delta on top of one authored Part pose. Parts without
      // a Bone keep today's matrices exactly; protected face/mouth/head Parts
      // never take a Bone delta.
      // A skinned Part is deformed by both of its Bones instead of one rigid
      // Bone delta, so its own Bone binding (if any) must not be applied twice.
      const rigidDeltaExcludedPartIds = new Set([
        ...protectedParts,
        ...(character.vectorSkins ?? []).filter(skin => !rigidPartIds.has(skin.partId)).map(skin => skin.partId),
        ...(character.bitmapSkins ?? []).filter(skin => !rigidPartIds.has(skin.partId)).map(skin => skin.partId),
      ]);
      const poses = evaluated.characterBonePose
        ? characterBonePoseMap(evaluated.characterBonePose)
        : undefined;
      const boneDeltas = (character.bones?.length ?? 0) > 0
        ? characterBonePartDeltas({
            character,
            values,
            layerId: layer.id,
            fixedCharacterCenter: clip.adaptiveBasis.fixedCharacterCenter,
            protectedPartIds: rigidDeltaExcludedPartIds,
            // Reuse the FK pose already evaluated for this Layer instance.
            ...(poses ? { poses } : {}),
          })
        : undefined;
      visualDefinition = {
        sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        parts: poseClip.adaptiveBasis.parts.map(basis => {
          const partId = basis.target.partId;
          const posed = layeredTransforms?.get(partId) ?? composeAnimatedCharacterPartTransform(basis, clip.adaptiveBasis.fixedCharacterCenter, values);
          const delta = boneDeltas?.get(partId);
          const replacement = replacements.get(partId);
          const restTransform = delta ? multiplyAffineMatrices(delta, posed) : posed;
          return {
            partId, visualSource: replacement?.source ?? basis.visualSource,
            restTransform: replacement ? multiplyAffineMatrices(restTransform, replacement.alignment) : restTransform,
            visible: basis.visible, drawOrder: basis.drawOrder,
          };
        }),
      };
      parts = adaptivePartVisuals(project, visualDefinition, layer.id, evaluated.zIndex, layer.startTimeMs ?? 0, evaluated.animationTimeMs ?? timeMs, replacements);
      parts = applyCharacterVectorSkinVisuals({
        character,
        clip,
        values,
        layerId: layer.id,
        assets: project.assets,
        parts,
        replacements,
        rigidPartIds,
        ...(poses ? { poses } : {}),
      });
      if ((character.bitmapSkins?.length ?? 0) > 0) {
        const resolvedPoses = poses ?? evaluateCharacterBonePose({
          character,
          values,
          layerId: layer.id,
        });
        const bitmapSkinByPartId = new Map(
          (character.bitmapSkins ?? []).map((skin) => [skin.partId, skin] as const),
        );
        parts = parts.map((part) => {
          if (part.source.kind !== 'adaptive-part') return part;
          const charPartId = part.source.characterPartId;
          const skin = bitmapSkinByPartId.get(charPartId);
          if (!skin || rigidPartIds.has(charPartId) || protectedParts.has(charPartId)) return part;
          const asset = part.assetId ? resolveImageAsset(project, part.assetId) : undefined;
          const outcome = evaluateBitmapSkinMesh({
            skin,
            poses: resolvedPoses,
            fixedCharacterCenter: clip.adaptiveBasis.fixedCharacterCenter,
            imageWidth: asset?.width ?? part.localRect.width,
            imageHeight: asset?.height ?? part.localRect.height,
          });
          if (!outcome.ok) {
            return {
              ...part,
              bitmapSkinStatus: {
                skinId: skin.id,
                vertexCount: skin.vertices.length,
                triangleCount: skin.triangles.length,
                deformed: false,
                fallback: outcome.reason,
              },
            };
          }
          return {
            ...part,
            ...(outcome.deformed ? { bitmapSkin: outcome.mesh } : {}),
            bitmapSkinStatus: {
              skinId: skin.id,
              vertexCount: outcome.vertexCount,
              triangleCount: outcome.triangleCount,
              deformed: outcome.deformed,
            },
          };
        });
      }
    } else {
      if (partOverrides || replacements.size) {
        // Keep the source pose and fixed Character anchor untouched; only the
        // displayed Part transforms and source point mapping are replaced.
        visualDefinition = {
          sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
          parts: character.parts.map(part => {
            const partId = part.partId;
            const adjustment = lockedAdjustments.has(partId) ? undefined : partOverrides?.[partId]?.adjustment;
            const replacement = replacements.get(partId);
            const base = multiplyAffineMatrices(character.sourceRootTransform, part.restTransform);
            const reference = adjustment ? characterPartInstanceBase(project, layer, character, partId) : undefined;
            const posed = reference ? withCharacterPartInstanceAdjustment(base, reference.pivot, adjustment) : base;
            return {
              ...part,
              ...(replacement ? { visualSource: replacement.source } : {}),
              restTransform: replacement ? multiplyAffineMatrices(posed, replacement.alignment) : posed,
            };
          }),
        };
      }
      const sourceParts = adaptivePartVisuals(
        project,
        visualDefinition,
        layer.id,
        evaluated.zIndex,
        layer.startTimeMs ?? 0,
        timeMs,
        replacements,
      );
      // Keep the visual pivot tied to the trusted source pose. If it followed
      // the edited bounds, moving an edge Part would recenter every other Part
      // and make the selected Part lag behind the pointer. C3 persists this
      // baseline; legacy Parts without one retain their current behavior until
      // the assembly draft captures and applies it.
      const sourcePoseCharacter: AdaptivePartsCharacter = {
        ...character,
        parts: character.parts.map((part) => ({
          ...part,
          restTransform: part.sourceRestTransform ?? part.restTransform,
        })),
      };
      const sourcePoseParts = adaptivePartVisuals(
        project,
        sourcePoseCharacter,
        layer.id,
        evaluated.zIndex,
      );
      // Adaptive source coordinates may be absolute to the imported stage. The
      // persisted Layer is center anchored, so express the current Parts around
      // the stable source-pose bounds center. Placement stores that same center
      // on the Layer, preserving the imported pose and owner transforms.
      // Visibility controls pixels and output bounds, but it must not move the
      // Character's source pivot or the remaining Parts in existing Shots.
      const sourceBounds = adaptiveCharacterSourceBounds(project, sourcePoseCharacter, sourcePoseParts);
      const sourceCenterX = sourceBounds.x + sourceBounds.width / 2;
      const sourceCenterY = sourceBounds.y + sourceBounds.height / 2;
      parts = sourceParts.map((part) => ({
        ...part,
        imageTransform: {
          ...part.imageTransform!,
          tx: part.imageTransform!.tx - sourceCenterX,
          ty: part.imageTransform!.ty - sourceCenterY,
        },
      }));
    }
    const appearanceByPart = new Map<string, { opacity?: number; visible?: boolean }>();
    for (const [partId, { opacity, visible }] of Object.entries(partOverrides ?? {})) {
      if (!lockedAdjustments.has(partId) && (opacity !== undefined || visible !== undefined)) {
        appearanceByPart.set(partId, { opacity, visible });
      }
    }
    function setEvaluatedAppearance(partId: string, property: EvaluatedAnimationValue['property'], value: number): void {
      if (protectedParts.has(partId)) return;
      if (property === 'appearance.opacity' || property === 'appearance.visible') {
        const appearance = appearanceByPart.get(partId) ?? {};
        if (property === 'appearance.opacity') appearance.opacity = value;
        else appearance.visible = value === 1;
        appearanceByPart.set(partId, appearance);
      }
    }
    for (const { target, property, value } of evaluated.animationValues ?? []) {
      if (target.kind === 'character-part' && target.layerId === layer.id) setEvaluatedAppearance(target.partId, property, value);
    }
    if (layeredAction) {
      if (layeredAction.mixedPartValues) {
        for (const evaluatedValue of layeredAction.mixedPartValues) {
          if (evaluatedValue.target.kind === 'character-part' && evaluatedValue.target.layerId === layer.id) {
            setEvaluatedAppearance(evaluatedValue.target.partId, evaluatedValue.property, evaluatedValue.value);
          }
        }
      } else {
        for (const track of layeredAction.action.tracks) {
          if (track.property !== 'appearance.opacity' && track.property !== 'appearance.visible') continue;
          const sampleTimeMs = track.property === 'appearance.visible'
            ? layeredAction.visibilityTimeMs ?? layeredAction.localTimeMs : layeredAction.localTimeMs;
          setEvaluatedAppearance(track.partId, track.property, evaluateAnimationTrackAtTime(track, sampleTimeMs));
        }
      }
    }
    if (appearanceByPart.size) {
      parts = parts.map(part => {
        const partId = adaptivePartIdOfSource(part.source);
        const appearance = partId ? appearanceByPart.get(partId) : undefined;
        if (!appearance) return part;
        return {
          ...part,
          ...(appearance.opacity === undefined ? {} : { opacity: appearance.opacity }),
          ...(appearance.visible === undefined ? {} : { visible: appearance.visible }),
        };
      });
    }
    // V4.05 (Q62-Q63): Apply discrete character-part-order timeline events up to current timeMs.
    if (orderEvents.length > 0) {
      const orderByPartId = new Map<string, number | null>();
      for (const event of orderEvents) {
        if (event.type === 'character-part-order') {
          orderByPartId.set(event.partId, event.drawOrder);
        }
      }
      if (orderByPartId.size > 0) {
        parts = parts
          .map((part) => {
            const partId = adaptivePartIdOfSource(part.source);
            const override = partId ? orderByPartId.get(partId) : undefined;
            if (override === undefined || override === null) return part;
            return { ...part, drawOrder: override };
          })
          .sort((a, b) => a.drawOrder - b.drawOrder);
      }
    }
    const validImageAssetIds = getValidImageAssetIds(project.assets);
    const assembly = parts;
    const faceProjection = projectAdaptivePartsFaceVisual({
      project,
      character,
      visualDefinition,
      parts,
      evaluated,
      sourceExpressionId: source.expressionId,
      preservePartId: evaluated.mouthFallbackPartId,
      validImageAssetIds,
      isImageUnavailable: trackedIsImageUnavailable,
    });
    parts = [...faceProjection.parts];
    const headDelta = evaluated.headGroupTransform;
    const boundHeadPartIds = evaluated.speechHeadPartIds ?? character.headMotionBinding?.partIds;
    if (
      headDelta &&
      !(nativeAction && evaluated.speechHeadPartIds) &&
      boundHeadPartIds &&
      boundHeadPartIds.length > 0 &&
      (headDelta.translateX !== 0 || headDelta.translateY !== 0)
    ) {
      const headPartIdSet = new Set(boundHeadPartIds);
      const deltaMatrix: CharacterPartTransform = {
        a: 1,
        b: 0,
        c: 0,
        d: 1,
        tx: headDelta.translateX,
        ty: headDelta.translateY,
      };
      parts = parts.map((part) => {
        const charPartId = adaptivePartIdOfSource(part.source);
        if (!charPartId || !headPartIdSet.has(charPartId) || !part.imageTransform) {
          return part;
        }
        return {
          ...part,
          imageTransform: composeAffine(deltaMatrix, part.imageTransform),
        };
      });
    }
    let nativeFaceCalibrationTarget: LayerVisualParts['nativeFaceCalibrationTarget'];
    if (nativeAction) {
      const composite = projectNativeActionFace(project, character, nativeAction, assembly, parts,
        evaluated.speechHeadPartIds && headDelta ? { ids: evaluated.speechHeadPartIds, ...headDelta } : undefined,
        evaluated.characterAction);
      if (!composite) return nativeAction;
      parts = composite.parts;
      nativeFaceCalibrationTarget = composite.calibrationTarget;
    }
    const requiredAssetIds = new Set<string>();
    const candidateAssetIds = new Set<string>();
    originalBitmapFallbackIds.forEach(assetId => {
      if (!requiredAssetIds.has(assetId) && validImageAssetIds.has(assetId)) candidateAssetIds.add(assetId);
    });
    for (const part of parts) {
      if (part.assetId) {
        requiredAssetIds.add(part.assetId);
      }
      if (part.flaGraphic) {
        for (const assetId of part.flaGraphic.resourceAssetIds) {
          if (validImageAssetIds.has(assetId)) {
            requiredAssetIds.add(assetId);
          }
        }
      }
    }
    if (options?.collectCandidates !== false) {
      const collectCandidateFaceSourceAssets = (faceSource: CharacterFaceSource): void => {
        const resolved = resolveCharacterFaceSourceOrNull(project, faceSource);
        if (!resolved) return;
        for (const id of resolved.flaGraphic?.resourceAssetIds ?? (resolved.assetId ? [resolved.assetId] : [])) {
          if (validImageAssetIds.has(id) && !requiredAssetIds.has(id) && !faceProjection.fallbackAssetIds.has(id)) {
            candidateAssetIds.add(id);
          }
        }
      };
      for (const { animationId } of character.faceBinding ? listCharacterTalkingSources(character) : []) {
        const talking = findTalkingAnimation(project, animationId);
        if (!talking) continue;
        for (const assetId of listTalkingAnimationImageIds(talking)) {
          if (validImageAssetIds.has(assetId) && !requiredAssetIds.has(assetId)) candidateAssetIds.add(assetId);
        }
      }
      for (const expression of character.expressions ?? []) {
        collectCandidateFaceSourceAssets(resolveExpressionVisualSource(expression));
      }
      const configuredMouth = resolveMouthVisualSource(character);
      if (configuredMouth) {
        collectCandidateFaceSourceAssets(configuredMouth);
      }
      for (const part of visualDefinition.parts) {
        const visualSource = resolveCharacterPartVisualSource(part);
        if (
          visualSource.kind !== 'fla-graphic' ||
          visualSource.nodePath ||
          visualSource.regionRef ||
          visualSource.regionVector
        ) continue;
        const definition = project.animations.find(
          (candidate): candidate is FlaGraphicDefinition =>
            isFlaGraphicDefinition(candidate) &&
            candidate.id === visualSource.animationId,
        );
        if (!definition || definition.frames.length <= 1) continue;
        for (const frame of definition.frames) {
          const evaluatedFrame = evaluateFlaGraphicVisual({
            definition,
            frameOrdinal: frame.ordinal,
            mode: 'instance',
            instanceTransformOverrides: visualSource.instanceTransformOverrides,
          });
          if (!evaluatedFrame) continue;
          for (const assetId of evaluatedFrame.resourceAssetIds) {
            if (
              validImageAssetIds.has(assetId) &&
              !requiredAssetIds.has(assetId)
            ) {
              candidateAssetIds.add(assetId);
            }
          }
        }
      }
    }
    const adaptiveResult: LayerVisualParts = { ...baseResult(
      nativeAction ? { ...evaluated, ...nativeAction.ownerTransform } : evaluated,
      'adaptive-parts-character',
      null,
      parts,
      faceProjection.activeFace,
      {
        required: [...requiredAssetIds].map((assetId) => ({
          assetId,
          reason: 'current-layer' as const,
        })),
        candidates: [...candidateAssetIds].map((assetId) => ({
          assetId,
          reason: 'fla-graphic-resource' as const,
        })),
        fallback: [...faceProjection.fallbackAssetIds].map((assetId) => ({
          assetId,
          reason: 'current-expression-fallback' as const,
        })),
      },
    ), ...(nativeFaceCalibrationTarget && { nativeFaceCalibrationTarget }) };
    if (!nativeAction) {
      for (const assetId of requiredAssetIds) {
        if (!unavailableChecks.has(assetId)) unavailableChecks.set(assetId, Boolean(isImageUnavailable?.(assetId)));
      }
      for (const assetId of faceProjection.fallbackAssetIds) {
        if (!unavailableChecks.has(assetId)) unavailableChecks.set(assetId, Boolean(isImageUnavailable?.(assetId)));
      }
      if (faceProjection.activeFace?.assetId && !unavailableChecks.has(faceProjection.activeFace.assetId)) {
        unavailableChecks.set(faceProjection.activeFace.assetId, Boolean(isImageUnavailable?.(faceProjection.activeFace.assetId)));
      }
      if (faceProjection.activeFace?.fallbackAssetId && !unavailableChecks.has(faceProjection.activeFace.fallbackAssetId)) {
        unavailableChecks.set(faceProjection.activeFace.fallbackAssetId, Boolean(isImageUnavailable?.(faceProjection.activeFace.fallbackAssetId)));
      }
      // A bitmap fallback can become a structured graphic again on the next frame.
      const hasAnimatedPartGraphic = parts.some(part => part.flaGraphic || part.source.kind === 'adaptive-part-fla-graphic');
      adaptivePartsVisualCache.set(layer, {
        evaluated,
        assets: project.assets,
        animations: project.animations,
        character,
        timeMs,
        collectCandidates,
        hasAnimatedPartGraphic,
        shotEvents: shotTimelineEvents,
        partOrderSignature,
        unavailableChecks,
        visual: adaptiveResult,
      });
    }
    return adaptiveResult;
  }
  const resolved = resolveCharacterFace(
    project,
    character,
    evaluated,
    source.expressionId ?? character.defaultExpressionId,
    isImageUnavailable,
  );
  const pose = character.mode === 'composite' ? evaluated.faceTransform ??
    evaluateCompositeFacePoseAtTime(project, layer, evaluated.animationTimeMs ?? 0, evaluated.animationValues) ?? {
      offsetX: character.facePlacement.offsetX,
      offsetY: character.facePlacement.offsetY,
      scaleX: character.facePlacement.scale,
      scaleY: character.facePlacement.scale,
      rotationDeg: character.facePlacement.rotationDeg,
      flipX: character.facePlacement.flipX,
    } : undefined;

  const bitmap = resolved.visualSource.kind === 'image' && !resolved.face.fallbackVisualSource &&
    !resolved.asset.flaGraphic && !resolved.asset.rasterFrame;
  const previous = bitmap ? lastCharacterParts.get(layer) : undefined;
  const face = previous?.visual.activeFace;
  if (previous && previous.character === character && previous.assets === project.assets && face &&
      previous.visual.ownerTransform.zIndex === evaluated.zIndex && sameFacePose(previous.pose, pose) &&
      face.currentExpressionId === resolved.face.currentExpressionId && face.source === resolved.face.source &&
      face.assetId === resolved.face.assetId && face.currentExpressionAssetId === resolved.face.currentExpressionAssetId &&
      face.fallbackAssetId === resolved.face.fallbackAssetId) {
    return heldCharacterVisual(previous.visual, evaluated);
  }
  const remember = (visual: LayerVisualParts) => {
    if (bitmap) lastCharacterParts.set(layer, { character, assets: project.assets, pose, visual });
    return visual;
  };

  const requiredAssetIds = new Set<string>();
  const fallbackAssetIds = new Set<string>();

  if (character.mode === 'composite') {
    requiredAssetIds.add(character.bodyAssetId);
    if (character.head) requiredAssetIds.add(character.head.assetId);
  }

  for (const assetId of resolved.asset.flaGraphic?.resourceAssetIds ?? (resolved.asset.assetId ? [resolved.asset.assetId] : [])) {
    if (resolveImageAsset(project, assetId)) requiredAssetIds.add(assetId);
  }
  if (resolved.fallback) {
    for (const assetId of resolved.fallback.flaGraphic?.resourceAssetIds ?? (resolved.fallback.assetId ? [resolved.fallback.assetId] : [])) {
      if (resolveImageAsset(project, assetId)) fallbackAssetIds.add(assetId);
    }
  }

  if (character.mode === 'single-image') {
    if (resolved.face.fallbackAssetId) {
      fallbackAssetIds.add(resolved.face.fallbackAssetId);
    }
    const part = faceVisualPart(project, resolved, evaluated, 'single',
      withExpressionDirection(singleImageArtTransform(character, resolved.visualSource, resolved.asset), resolved.flipExpression), 0);
    return remember(baseResult(
      evaluated,
      'single-image-character',
      null,
      [part],
      resolved.face,
      characterResources(
        project,
        character,
        resolved.face,
        null,
        requiredAssetIds,
        fallbackAssetIds,
      ),
    ));
  }

  const body = imageAsset(project, character.bodyAssetId, layer.id);
  requiredAssetIds.add(body.id);
  const headAsset = character.head
    ? imageAsset(project, character.head.assetId, layer.id)
    : null;
  if (headAsset) requiredAssetIds.add(headAsset.id);
  if (resolved.face.fallbackAssetId) {
    fallbackAssetIds.add(resolved.face.fallbackAssetId);
  }
  const bodyPart: LayerVisualPart = {
    partId: `${layer.id}:body`,
    ownerLayerId: layer.id,
    slot: 'body',
    source: { kind: 'character-body', assetId: body.id },
    assetId: body.id,
    localRect: centeredRect(
      body,
      character.bodyPlacement.offsetX,
      character.bodyPlacement.offsetY,
      character.bodyPlacement.scale,
    ),
    rotationDeg: 0,
    flipX: false,
    drawOrder: 0,
    ownerZIndex: evaluated.zIndex,
  };
  const facePose = withExpressionDirection(pose!, resolved.flipExpression);
  const facePart = faceVisualPart(project, resolved, evaluated, 'face', facePose, headAsset ? 2 : 1);
  const headPart: LayerVisualPart | null =
    headAsset && character.head
      ? {
          partId: `${layer.id}:head`,
          ownerLayerId: layer.id,
          slot: 'head',
          source: { kind: 'character-head', assetId: headAsset.id },
          assetId: headAsset.id,
          localRect: centeredRect(
            headAsset,
            character.head.placement.offsetX,
            character.head.placement.offsetY,
            character.head.placement.scale,
          ),
          rotationDeg: character.head.placement.rotationDeg,
          flipX: character.head.placement.flipX,
          drawOrder: 1,
          ownerZIndex: evaluated.zIndex,
        }
      : null;
  const parts = [bodyPart, ...(headPart ? [headPart] : []), facePart];
  const headGroup: LayerVisualHeadGroup | null =
    headPart && character.head
      ? {
          id: `${layer.id}:head-group`,
          pivot: { ...character.head.pivot },
          partIds: [headPart.partId, facePart.partId],
          transform: {
            ...(evaluated.headGroupTransform ?? IDENTITY_HEAD_GROUP_TRANSFORM),
          },
        }
      : null;
  return remember(baseResult(
    evaluated,
    'composite-character',
    {
      offsetX: facePose.offsetX,
      offsetY: facePose.offsetY,
      scale: facePose.scaleX,
      rotationDeg: facePose.rotationDeg,
      flipX: facePose.flipX,
    },
    parts,
    resolved.face,
    characterResources(
      project,
      character,
      resolved.face,
      headAsset?.id ?? null,
      requiredAssetIds,
      fallbackAssetIds,
    ),
    headGroup,
  ));
}

/** Resolves all evaluated layers through the same production boundary. */
export function resolveShotVisualParts(
  project: Project,
  shot: { layers: readonly Layer[] },
  evaluated: EvaluatedShot,
): LayerVisualParts[] {
  return evaluated.layers.map((layer) =>
    resolveLayerVisualParts(project, shot, layer, evaluated.timeMs),
  );
}
