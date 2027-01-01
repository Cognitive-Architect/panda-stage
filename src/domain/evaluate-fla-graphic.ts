import {
  isIdentityFlaRgbaTransform,
  type FlaInstanceColor,
  type FlaRgbaTransform,
} from '../shared/fla-instance-color';
import type { FlaStaticTextDescriptor } from '../shared/fla-static-text';
import type { FlaGraphicInstanceTextOverrides } from './models/flaGraphicInstanceText';
import { flaShapeTweenAuthoredRegionMatches } from './models/flaShapeTween';
import {
  flaBlendModeToCanvasCompositeOperation,
  type FlaBlendMode,
  type FlaCanvasCompositeOperation,
} from '../shared/fla-blend-mode';
import type { AffineMatrix2D } from '../shared/affine-matrix';
import {
  invertAffineMatrix,
  multiplyAffineMatrices,
} from '../shared/affine-matrix';
import { evaluateFlaGraphicFrame } from '../shared/fla-graphic-playback';
import {
  applyFlaGraphicSubtreeViewBox,
  isFlaGraphicNodeTransformable,
  resolveFlaGraphicStructureFrame,
  resolveFlaGraphicSymbolChildren,
  type FlaGraphicDefinition,
  type FlaGraphicStructure,
  type FlaGraphicStructureFrame,
  type FlaGraphicStructureNode,
} from './models';
import {
  evaluateFlaGraphicTrackAtTime,
  resolveFlaGraphicStableNodeIdentity,
  type FlaGraphicInternalTimeline,
} from './models/flaGraphicTimeline';
import {
  evaluateFlaShapeTweenTrack,
  withFlaShapeTweenEvaluation,
  type FlaShapeTweenTrack,
} from './models/flaShapeTween';
import {
  flaGraphicInstanceNodePathKey,
  getFlaGraphicInstanceTransformOverride,
  type FlaGraphicInstanceTransformOverrides,
} from './models/flaGraphicInstanceOverrides';
import {
  cloneFlaGraphicShapeNodeOverride,
  resolveInstanceDrawings,
  type FlaEditableShapeRegion,
  type FlaEditableStroke,
  type FlaGraphicShapeNodeOverride,
  type FlaGraphicShapeOverrides,
} from './fla-shape-vector';

const identity: AffineMatrix2D = {
  a: 1,
  b: 0,
  c: 0,
  d: 1,
  tx: 0,
  ty: 0,
};

const EMPTY_TRANSFORM_OVERRIDES: FlaGraphicInstanceTransformOverrides = {};
const EMPTY_SHAPE_OVERRIDES: FlaGraphicShapeOverrides = {};

// Project snapshots and their Definition/Layer data are immutable: identity
// keys let playback reuse the same evaluated tree while scrubbing a held frame.
const FLA_VISUAL_LRU_MAX_ENTRIES = 512;

function getLruVisual(
  cache: Map<string, EvaluatedFlaGraphicVisual>,
  key: string,
): EvaluatedFlaGraphicVisual | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function setLruVisual(
  cache: Map<string, EvaluatedFlaGraphicVisual>,
  key: string,
  visual: EvaluatedFlaGraphicVisual,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= FLA_VISUAL_LRU_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, visual);
}

const framesByOrdinalCache = new WeakMap<
  FlaGraphicDefinition['frames'],
  { readonly length: number; readonly map: Map<number, FlaGraphicDefinition['frames'][number]> }
>();

function findGraphicFrameByOrdinal(
  frames: FlaGraphicDefinition['frames'],
  ordinal: number,
): FlaGraphicDefinition['frames'][number] | undefined {
  let cached = framesByOrdinalCache.get(frames);
  if (!cached || cached.length !== frames.length) {
    const map = new Map<number, FlaGraphicDefinition['frames'][number]>();
    for (const frame of frames) {
      if (!map.has(frame.ordinal)) map.set(frame.ordinal, frame);
    }
    cached = { length: frames.length, map };
    framesByOrdinalCache.set(frames, cached);
  }
  return cached.map.get(ordinal);
}

const tracksByIdCache = new WeakMap<
  FlaGraphicInternalTimeline['tracks'],
  { readonly length: number; readonly map: Map<string, FlaGraphicInternalTimeline['tracks'][number]> }
>();

function findInternalTrackById(
  timeline: FlaGraphicInternalTimeline,
  trackId: string,
): FlaGraphicInternalTimeline['tracks'][number] | undefined {
  const tracks = timeline.tracks;
  let cached = tracksByIdCache.get(tracks);
  if (!cached || cached.length !== tracks.length) {
    const map = new Map<string, FlaGraphicInternalTimeline['tracks'][number]>();
    for (const track of tracks) {
      if (!map.has(track.trackId)) map.set(track.trackId, track);
    }
    cached = { length: tracks.length, map };
    tracksByIdCache.set(tracks, cached);
  }
  return cached.map.get(trackId);
}

const EMPTY_SHAPE_TWEEN_INDEX = indexFlaShapeTweenTracks(undefined);

const shapeTweenIndexCache = new WeakMap<
  NonNullable<NonNullable<FlaGraphicDefinition['structure']>['shapeTweenTracks']>,
  ReturnType<typeof indexFlaShapeTweenTracks>
>();

function getCachedShapeTweenIndex(
  tracks: NonNullable<FlaGraphicDefinition['structure']>['shapeTweenTracks'],
): ReturnType<typeof indexFlaShapeTweenTracks> {
  if (!tracks || tracks.length === 0) return EMPTY_SHAPE_TWEEN_INDEX;
  let cached = shapeTweenIndexCache.get(tracks);
  if (!cached) {
    cached = indexFlaShapeTweenTracks(tracks);
    shapeTweenIndexCache.set(tracks, cached);
  }
  return cached;
}

const definitionVisualCache = new WeakMap<
  FlaGraphicDefinition,
  Map<string, EvaluatedFlaGraphicVisual>
>();
const instanceAuthoredVisualCache = new WeakMap<
  FlaGraphicDefinition,
  Map<string, EvaluatedFlaGraphicVisual>
>();
const instanceOverrideVisualCache = new WeakMap<
  object,
  WeakMap<object, WeakMap<FlaGraphicDefinition, Map<string, EvaluatedFlaGraphicVisual>>>
>();
const instanceTextVisualCache = new WeakMap<
  FlaGraphicInstanceTextOverrides,
  WeakMap<Map<string, EvaluatedFlaGraphicVisual>, Map<string, EvaluatedFlaGraphicVisual>>
>();

export type FlaGraphicEvaluationMode = 'definition' | 'instance';

export interface EvaluatedFlaGraphicClipShape {
  readonly shapeId: string;
  readonly pathData: readonly string[];
  readonly worldTransform: AffineMatrix2D;
}

export interface EvaluatedFlaGraphicClipPath {
  /** Shapes form a union; separate clipPaths intersect. */
  readonly shapes: readonly EvaluatedFlaGraphicClipShape[];
}

export interface EvaluatedFlaGraphicVectorVisual {
  readonly baseViewBox: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly regions: readonly FlaEditableShapeRegion[];
  readonly residueStrokes?: readonly FlaEditableStroke[];
  readonly defsSvg?: string;
}

export interface EvaluatedFlaGraphicNode {
  readonly source: FlaGraphicStructureNode;
  readonly path: readonly string[];
  readonly authoredLocalTransform: AffineMatrix2D;
  readonly localTransform: AffineMatrix2D;
  readonly worldTransform: AffineMatrix2D;
  readonly clipPaths: readonly EvaluatedFlaGraphicClipPath[];
  /** False means this node or subtree degrades locally. */
  readonly renderable: boolean;
  readonly children: readonly EvaluatedFlaGraphicNode[];
  /** Present when Shape regions were extracted or edited as writable vector data. */
  readonly vectorVisual?: EvaluatedFlaGraphicVectorVisual;
  readonly staticText?: FlaStaticTextDescriptor;
  readonly regionRef?: string;
  readonly extractedFromNodePath?: readonly string[];
  readonly displayName?: string;
}

export interface FlaGraphicNodeCompositePlan {
  readonly needsComposite: boolean;
  readonly hasClips: boolean;
  readonly opacity: number;
  readonly rgbTransform: {
    readonly multiplier: number;
    readonly offset: number;
    readonly channelOffsets?: readonly [number, number, number];
  } | null;
  readonly rgbaTransform?: FlaRgbaTransform;
  readonly blendMode: FlaBlendMode;
  readonly canvasCompositeOperation: FlaCanvasCompositeOperation;
}

/**
 * Pure domain compositing semantics for an evaluated FLA Graphic node so the
 * raster backend never owns mask/opacity/rgb-transform/blend-mode rules.
 */
export function evaluateFlaGraphicNodeCompositePlan(
  node: EvaluatedFlaGraphicNode,
): FlaGraphicNodeCompositePlan {
  const hasClips = node.clipPaths.length > 0;
  const rawRgba = node.source.type === 'symbol' ? node.source.rgbaTransform : undefined;
  const rgbaTransform = rawRgba && !isIdentityFlaRgbaTransform(rawRgba) ? rawRgba : undefined;
  // When rgbaTransform is present, alphaMultiplier is applied inside rgbaTransform
  // and must never be multiplied a second time via canvas globalAlpha.
  const opacity = rgbaTransform
    ? 1
    : node.source.type === 'symbol' || node.source.type === 'group'
      ? (node.source.opacity ?? 1)
      : 1;
  const rawRgb = !rgbaTransform && node.source.type === 'symbol' ? node.source.rgbTransform : undefined;
  const rgbTransform =
    rawRgb && !(
      rawRgb.multiplier === 1 &&
      rawRgb.offset === 0 &&
      (rawRgb.channelOffsets === undefined || rawRgb.channelOffsets.every((value) => value === 0))
    )
      ? rawRgb
      : null;
  const blendMode: FlaBlendMode =
    (node.source.type === 'symbol' || node.source.type === 'opaque') && node.source.blendMode
      ? node.source.blendMode
      : 'normal';
  const canvasCompositeOperation = flaBlendModeToCanvasCompositeOperation(blendMode);
  return {
    needsComposite: hasClips || opacity !== 1 || rgbTransform !== null || rgbaTransform !== undefined || blendMode !== 'normal',
    hasClips,
    opacity,
    rgbTransform,
    ...(rgbaTransform ? { rgbaTransform } : {}),
    blendMode,
    canvasCompositeOperation,
  };
}

/**
 * Normalized [0..1] source-rect ratios for a frame-crop opaque fallback within
 * the evaluated frame viewport.
 */
export function evaluateOpaqueFrameCropNormalizedRect(
  fallbackViewBox: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  frameViewport: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): { readonly normX: number; readonly normY: number; readonly normWidth: number; readonly normHeight: number } | null {
  if (frameViewport.width <= 0 || frameViewport.height <= 0) return null;
  const rawLeft = (fallbackViewBox.x - frameViewport.x) / frameViewport.width;
  const rawTop = (fallbackViewBox.y - frameViewport.y) / frameViewport.height;
  const rawRight = rawLeft + fallbackViewBox.width / frameViewport.width;
  const rawBottom = rawTop + fallbackViewBox.height / frameViewport.height;
  const normX = Math.max(0, rawLeft);
  const normY = Math.max(0, rawTop);
  const right = Math.min(1, rawRight);
  const bottom = Math.min(1, rawBottom);
  if (right <= normX || bottom <= normY) return null;
  return {
    normX,
    normY,
    normWidth: right - normX,
    normHeight: bottom - normY,
  };
}

export interface EvaluatedFlaGraphicLayer {
  readonly name: string;
  readonly nodes: readonly EvaluatedFlaGraphicNode[];
}

/**
 * Pure Definition/Instance result for one exact FLA Graphic frame ordinal.
 * The outer Layer transform is intentionally absent and remains owned by the
 * existing Stage render contract.
 */
export interface EvaluatedFlaGraphicVisual {
  readonly mode: FlaGraphicEvaluationMode;
  /** Played Definition frame ordinal (exposure cell). */
  readonly frameOrdinal: number;
  readonly frameAssetId: string;
  readonly instanceColor?: FlaInstanceColor;
  readonly frameOffset: { readonly x: number; readonly y: number };
  readonly frameViewport: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly canvas: { readonly width: number; readonly height: number };
  readonly anchor: { readonly x: number; readonly y: number };
  /**
   * Authored structure frame that supplies this cell's content. For an ordinary
   * frame this is the frame at `frameOrdinal`; for a held exposure cell it is
   * the earlier authored keyframe that is exposed (its `ordinal` differs).
   */
  readonly structureFrame: FlaGraphicStructureFrame | null;
  readonly layers: readonly EvaluatedFlaGraphicLayer[] | null;
  /** Unique Project asset references needed by this frame, including fallback. */
  readonly resourceAssetIds: readonly string[];
}

function finiteMatrix(matrix: AffineMatrix2D): boolean {
  return [
    matrix.a,
    matrix.b,
    matrix.c,
    matrix.d,
    matrix.tx,
    matrix.ty,
  ].every(Number.isFinite);
}

function compose(
  outer: AffineMatrix2D,
  inner: AffineMatrix2D,
): AffineMatrix2D | null {
  const result = multiplyAffineMatrices(outer, inner);
  return finiteMatrix(result) ? result : null;
}

function safeOpaqueFallback(
  node: Extract<FlaGraphicStructureNode, { type: 'opaque' }>,
): boolean {
  return Boolean(
    node.fallbackAssetId &&
      node.fallbackScope &&
      node.fallbackViewBox &&
      node.fallbackViewBox.width > 0 &&
      node.fallbackViewBox.height > 0,
  );
}

function clipPathLocalTransform(
  shape: NonNullable<FlaGraphicStructureNode['clipPaths']>[number]['shapes'][number],
  parentAuthoredWorld: AffineMatrix2D,
): AffineMatrix2D | null {
  if (shape.parentLocalTransform) return shape.parentLocalTransform;
  const parentInverse = invertAffineMatrix(parentAuthoredWorld);
  if (!parentInverse) return null;
  return compose(parentInverse, shape.worldTransform);
}

function collectNodeAssetIds(
  nodes: readonly FlaGraphicStructureNode[],
  target: Set<string>,
  structure?: Pick<FlaGraphicStructure, 'symbolDefinitions'> | null,
): void {
  for (const node of nodes) {
    if (node.type === 'bitmap' && node.assetId) target.add(node.assetId);
    if (node.type === 'opaque' && safeOpaqueFallback(node)) {
      target.add(node.fallbackAssetId!);
    }
    if (node.type === 'group') {
      collectNodeAssetIds(node.children, target, structure);
    } else if (node.type === 'symbol') {
      collectNodeAssetIds(resolveFlaGraphicSymbolChildren(node, structure), target, structure);
    }
  }
}

function resolveEffectiveShapeNodeOverride(
  definition: FlaGraphicDefinition,
  mode: FlaGraphicEvaluationMode,
  frameOrdinal: number,
  path: readonly string[],
  instanceShapeOverrides?: FlaGraphicShapeOverrides,
): FlaGraphicShapeNodeOverride | undefined {
  const frameKey = String(frameOrdinal);
  const pathKey = flaGraphicInstanceNodePathKey(path);
  if (mode === 'instance') {
    const instanceEntry = instanceShapeOverrides?.[frameKey]?.[pathKey];
    if (instanceEntry) return instanceEntry;
  }
  return definition.flaGraphicSharedShapeOverrides?.[frameKey]?.[pathKey];
}

const EMPTY_SHAPE_TWEEN_TRACKS: readonly FlaShapeTweenTrack[] = [];

function flaShapeTweenOwnerKey(
  ownerKind: 'frame' | 'symbol',
  ownerSymbolDefId: string | null,
): string {
  return `${ownerKind}\u0000${ownerSymbolDefId ?? ''}`;
}

interface FlaShapeTweenTrackIndex {
  readonly byOwner: ReadonlyMap<string, readonly FlaShapeTweenTrack[]>;
  readonly byOwnerAndNode: ReadonlyMap<string, readonly FlaShapeTweenTrack[]>;
}

/**
 * Indexes author Shape Tween tracks by timeline owner and by the same stable
 * node identity the internal timeline uses. Tracks whose target no longer
 * exists simply never match a node and stay inert.
 */
function indexFlaShapeTweenTracks(
  tracks: readonly FlaShapeTweenTrack[] | undefined,
): FlaShapeTweenTrackIndex {
  const byOwner = new Map<string, FlaShapeTweenTrack[]>();
  const byOwnerAndNode = new Map<string, FlaShapeTweenTrack[]>();
  for (const track of tracks ?? []) {
    const ownerKey = flaShapeTweenOwnerKey(
      track.target.ownerKind,
      track.target.ownerSymbolDefId ?? null,
    );
    const ownerTracks = byOwner.get(ownerKey);
    if (ownerTracks) ownerTracks.push(track);
    else byOwner.set(ownerKey, [track]);
    const nodeKey = `${ownerKey}\u0000${track.target.nodeTrackId}`;
    const nodeTracks = byOwnerAndNode.get(nodeKey);
    if (nodeTracks) nodeTracks.push(track);
    else byOwnerAndNode.set(nodeKey, [track]);
  }
  return { byOwner, byOwnerAndNode };
}

/**
 * Recover the authored node override that a tween was created from when the
 * currently evaluated source frame does not carry one. The stable target
 * identity still decides which node the tween applies to; this only supplies
 * the surrounding override content (region order, residue strokes, defs).
 */
function resolveFlaShapeTweenSourceOverride(
  definition: FlaGraphicDefinition,
  mode: FlaGraphicEvaluationMode,
  tracks: readonly FlaShapeTweenTrack[],
  instanceShapeOverrides?: FlaGraphicShapeOverrides,
): FlaGraphicShapeNodeOverride | undefined {
  for (const track of tracks) {
    const frameKey = String(track.target.sourceFrameOrdinal);
    const pathKey = flaGraphicInstanceNodePathKey(track.target.sourceNodePath);
    if (mode === 'instance') {
      const instanceEntry = instanceShapeOverrides?.[frameKey]?.[pathKey];
      if (instanceEntry) return instanceEntry;
    }
    const sharedEntry = definition.flaGraphicSharedShapeOverrides?.[frameKey]?.[pathKey];
    if (sharedEntry) return sharedEntry;
  }
  return undefined;
}

/**
 * Replaces the targeted region's contours (and compatible interpolated paint)
 * with the evaluated shape-tween result. Pure: works on a clone, never mutates
 * the structure's stored geometry. Unsupported / stale targets degrade to the
 * authored override. `preservePaint` keeps an explicit instance region paint:
 * when the whole region carries an instance override we cannot tell which paint
 * channels the author intentionally overrode, so the instance paint wins and
 * only the tween geometry is applied.
 */
function applyFlaShapeTweensToShapeNodeOverride(input: {
  readonly nodeOverride: FlaGraphicShapeNodeOverride | undefined;
  readonly fallbackSourceOverride: FlaGraphicShapeNodeOverride | undefined;
  readonly tracks: readonly FlaShapeTweenTrack[];
  readonly internalTimeMs: number;
  readonly preservePaint: boolean;
}): FlaGraphicShapeNodeOverride | undefined {
  if (input.tracks.length === 0) return input.nodeOverride;
  const base = input.nodeOverride ?? input.fallbackSourceOverride;
  if (!base) return input.nodeOverride;
  let augmented: FlaGraphicShapeNodeOverride | undefined;
  for (const track of input.tracks) {
    const evaluation = evaluateFlaShapeTweenTrack(track, input.internalTimeMs);
    if (!evaluation.ok) continue;
    const current = augmented ?? base;
    const regionIndex = current.regions.findIndex(
      (region) => region.regionRef === track.target.regionRef,
    );
    const extractedIndex =
      regionIndex < 0
        ? current.extractedRegions.findIndex(
            (entry) => entry.regionRef === track.target.regionRef,
          )
        : -1;
    if (regionIndex < 0 && extractedIndex < 0) continue;
    // Content compatibility (#1506 F3): the authored region that still owns
    // this reference is the tween's source content. A replacement can keep the
    // same `regionRef` while its geometry/paint changed, so a reference match
    // alone must not let the stale tween paint over the new content. The track
    // itself stays authored (no global deletion); only its application to this
    // now-incompatible region is locally disabled.
    const authoredRegion =
      regionIndex >= 0
        ? current.regions[regionIndex]!
        : current.extractedRegions[extractedIndex]!.region;
    if (
      !flaShapeTweenAuthoredRegionMatches(authoredRegion, track)
    ) {
      continue;
    }
    if (!augmented) augmented = cloneFlaGraphicShapeNodeOverride(current);
    const applyToRegion = (region: FlaEditableShapeRegion): FlaEditableShapeRegion =>
      withFlaShapeTweenEvaluation(region, {
        contours: evaluation.contours,
        style: input.preservePaint ? null : evaluation.style,
      });
    if (regionIndex >= 0) {
      augmented.regions[regionIndex] = applyToRegion(augmented.regions[regionIndex]!);
    } else {
      const entry = augmented.extractedRegions[extractedIndex]!;
      entry.region = applyToRegion(entry.region);
    }
  }
  return augmented ?? input.nodeOverride;
}

/**
 * True when an authored Shape Tween on some other source frame can read this
 * instance's Shape overrides, so the cached visual depends on instance data that
 * the currently displayed authored frame does not carry. Without this partition,
 * two instances sharing a Definition but overriding different tween source
 * frames would reuse each other's cached tween geometry.
 */
function shapeTweenReadsOtherFrameInstanceOverrides(
  definition: FlaGraphicDefinition,
  currentFrameKey: string,
  instanceShapeOverrides: FlaGraphicShapeOverrides | undefined,
): boolean {
  const tracks = definition.structure?.shapeTweenTracks;
  if (!tracks || tracks.length === 0 || !instanceShapeOverrides) return false;
  for (const track of tracks) {
    const sourceFrameKey = String(track.target.sourceFrameOrdinal);
    if (sourceFrameKey === currentFrameKey) continue;
    const frameOverrides = instanceShapeOverrides[sourceFrameKey];
    if (frameOverrides && Object.keys(frameOverrides).length > 0) return true;
  }
  return false;
}

function visualCacheFor(input: {
  readonly definition: FlaGraphicDefinition;
  readonly frameOrdinal: number;
  readonly mode: FlaGraphicEvaluationMode;
  readonly instanceTransformOverrides?: FlaGraphicInstanceTransformOverrides;
  readonly instanceShapeOverrides?: FlaGraphicShapeOverrides;
}): Map<string, EvaluatedFlaGraphicVisual> {
  const {
    definition,
    frameOrdinal,
    mode,
    instanceTransformOverrides,
    instanceShapeOverrides,
  } = input;
  if (mode === 'definition') {
    let cache = definitionVisualCache.get(definition);
    if (!cache) {
      cache = new Map();
      definitionVisualCache.set(definition, cache);
    }
    return cache;
  }

  // Instance overrides are authored against the exposed authored keyframe, so a
  // held exposure cell must select its cache bucket with the same ordinal the
  // evaluator reads. Without this, two instances showing different overrides on
  // the same held cell could reuse each other's cached visual.
  const authoredFrameOrdinal = definition.structure
    ? resolveFlaGraphicStructureFrame(definition.structure, frameOrdinal)?.authoredOrdinal ?? frameOrdinal
    : frameOrdinal;
  const frameKey = String(authoredFrameOrdinal);
  const frameTransformOverrides = instanceTransformOverrides?.[frameKey];
  const frameShapeOverrides = instanceShapeOverrides?.[frameKey];
  const hasTransformOverrides = Boolean(
    frameTransformOverrides && Object.keys(frameTransformOverrides).length > 0,
  );
  const hasShapeOverrides = Boolean(
    frameShapeOverrides && Object.keys(frameShapeOverrides).length > 0,
  );
  // A Shape Tween authored on another frame reads that source frame's instance
  // Shape override, so the whole instance shape-override map is the partition.
  const tweenReadsOtherFrameOverride = shapeTweenReadsOtherFrameInstanceOverrides(
    definition,
    frameKey,
    instanceShapeOverrides,
  );
  if (!hasTransformOverrides && !hasShapeOverrides && !tweenReadsOtherFrameOverride) {
    let cache = instanceAuthoredVisualCache.get(definition);
    if (!cache) {
      cache = new Map();
      instanceAuthoredVisualCache.set(definition, cache);
    }
    return cache;
  }

  const tKey =
    hasTransformOverrides && instanceTransformOverrides
      ? instanceTransformOverrides
      : EMPTY_TRANSFORM_OVERRIDES;
  const sKey =
    (hasShapeOverrides || tweenReadsOtherFrameOverride) && instanceShapeOverrides
      ? instanceShapeOverrides
      : EMPTY_SHAPE_OVERRIDES;

  let cacheByShape = instanceOverrideVisualCache.get(tKey);
  if (!cacheByShape) {
    cacheByShape = new WeakMap();
    instanceOverrideVisualCache.set(tKey, cacheByShape);
  }
  let cacheByDefinition = cacheByShape.get(sKey);
  if (!cacheByDefinition) {
    cacheByDefinition = new WeakMap();
    cacheByShape.set(sKey, cacheByDefinition);
  }
  let cache = cacheByDefinition.get(definition);
  if (!cache) {
    cache = new Map();
    cacheByDefinition.set(definition, cache);
  }
  return cache;
}

function evaluateClipPaths(
  node: FlaGraphicStructureNode,
  parentAuthoredWorld: AffineMatrix2D,
  parentEffectiveWorld: AffineMatrix2D,
): { readonly clips: readonly EvaluatedFlaGraphicClipPath[]; readonly valid: boolean } {
  const sourceClips = node.clipPaths ?? [];
  const clips: EvaluatedFlaGraphicClipPath[] = [];
  for (const clipPath of sourceClips) {
    if (clipPath.shapes.length === 0) return { clips: [], valid: false };
    const shapes: EvaluatedFlaGraphicClipShape[] = [];
    for (const shape of clipPath.shapes) {
      if (!shape.pathData?.length || shape.pathData.some((path) => path.length === 0)) {
        return { clips: [], valid: false };
      }
      const local = clipPathLocalTransform(shape, parentAuthoredWorld);
      const world = local ? compose(parentEffectiveWorld, local) : null;
      if (!world) return { clips: [], valid: false };
      shapes.push({
        shapeId: shape.shapeId,
        pathData: shape.pathData,
        worldTransform: world,
      });
    }
    clips.push({ shapes });
  }
  return { clips, valid: true };
}

function resolveNestedSymbolInternalTimeMs(
  node: Extract<FlaGraphicStructureNode, { type: 'symbol' }>,
  sourceFrameCount: number | undefined,
  parentInternalTimeMs: number,
  fps: number,
): number {
  const rawFirstFrame =
    node.synchronizedFirstFrame ??
    (node.firstFrame !== undefined ? Number.parseInt(node.firstFrame, 10) : 0);
  const firstFrameIndex =
    Number.isFinite(rawFirstFrame) && rawFirstFrame > 0 ? rawFirstFrame : 0;
  const frameMs = 1_000 / Math.max(1, fps);
  const firstFrameMs = firstFrameIndex * frameMs;
  const mode = node.playbackMode?.trim().toLowerCase().replaceAll('-', ' ') ?? 'loop';
  if (sourceFrameCount !== undefined) {
    const elapsedMs = Math.max(0, parentInternalTimeMs - (node.sourceParentFrameSpanStart ?? 0) * frameMs);
    const elapsedFrames = elapsedMs / frameMs;
    const frameOffset = Math.floor(elapsedFrames + 1e-9);
    const lastFrame = node.lastFrame !== undefined ? Number(node.lastFrame) : undefined;
    // Source visual selection and E6 properties use the very same Graphic clock.
    // Only the sub-frame fraction is retained for continuous property tweens.
    const selected = evaluateFlaGraphicFrame(mode, firstFrameIndex, lastFrame, sourceFrameCount, frameOffset);
    const next = evaluateFlaGraphicFrame(mode, firstFrameIndex, lastFrame, sourceFrameCount, frameOffset + 1);
    if (selected.ok && next.ok) {
      const direction = mode.endsWith('reverse') ? -1 : 1;
      const naturalNextFrame = (selected.frameIndex + direction + sourceFrameCount) % sourceFrameCount;
      const boundedWrap = lastFrame !== undefined && lastFrame >= 0 &&
        (mode === 'loop' || mode === 'loop reverse') && next.frameIndex !== naturalNextFrame;
      // A bounded repeat jumps over excluded source frames. Hold the selected
      // pose until the real frame boundary instead of tweening into that gap.
      const phaseMs = selected.frameIndex === next.frameIndex || boundedWrap
        ? 0
        : Math.max(0, elapsedMs - frameOffset * frameMs);
      const localMs = selected.frameIndex * frameMs + direction * phaseMs;
      return localMs < 0 ? localMs + sourceFrameCount * frameMs : localMs;
    }
  }
  if (mode === 'single frame') {
    return firstFrameMs;
  }
  // Older structures have no source span. Hold the property's terminal pose
  // through its evaluator instead of inventing a Symbol duration from its keys.
  return firstFrameMs + parentInternalTimeMs;
}

/**
 * The one formal FLA Graphic evaluator. Definition mode ignores Layer state;
 * Instance mode carries the owning Layer’s sparse edits and occurrence color.
 * Stale paths are never visited and therefore cannot affect the output.
 */
export function evaluateFlaGraphicVisual(input: {
  readonly definition: FlaGraphicDefinition;
  readonly frameOrdinal: number;
  readonly mode: FlaGraphicEvaluationMode;
  readonly instanceTransformOverrides?: FlaGraphicInstanceTransformOverrides;
  readonly instanceShapeOverrides?: FlaGraphicShapeOverrides;
  readonly instanceTextOverrides?: FlaGraphicInstanceTextOverrides;
  readonly hiddenLayers?: readonly string[];
  readonly instanceColor?: FlaInstanceColor;
  readonly internalTimeMs?: number;
}): EvaluatedFlaGraphicVisual | null {
  const { definition, frameOrdinal, mode } = input;
  if (!Number.isSafeInteger(frameOrdinal) || frameOrdinal < 0) return null;
  const fps = Math.max(1, definition.source.sourceFps || 24);
  const effectiveInternalTimeMs =
    input.internalTimeMs !== undefined && Number.isFinite(input.internalTimeMs)
      ? Math.max(0, input.internalTimeMs)
      : Math.round(frameOrdinal * (1_000 / fps));
  const instanceColor = mode === 'instance' ? input.instanceColor : undefined;
  // A baked frame or a structured frame without any authored temporal
  // systems has the same local pixels throughout its exposure cell. Keep
  // the exact ordinal and override/resource partitions; continuous tracks,
  // nested timelines and Shape Tweens retain the exact fractional clock.
  // A symbol definition by itself only supplies static artwork. Its local
  // clock affects rendering only when a track actually samples that clock.
  const cacheStructure = definition.structure;
  const timeDependent = Boolean(cacheStructure && (
    cacheStructure.timeline?.tracks.length || cacheStructure.shapeTweenTracks?.length ||
    Object.values(cacheStructure.symbolDefinitions ?? {}).some(symbol => symbol.timeline?.tracks.length)
  ));
  const cacheTimeMs = timeDependent ? effectiveInternalTimeMs : 0;
  const hidden = mode === 'instance' ? input.hiddenLayers : undefined;
  const cacheKey = `${frameOrdinal}:${cacheTimeMs}:${instanceColor ? JSON.stringify(instanceColor) : ''}:${hidden?.length ? JSON.stringify(hidden) : ''}`;
  const textOverrides = mode === 'instance' ? input.instanceTextOverrides : undefined;
  let cache = visualCacheFor({ ...input, instanceShapeOverrides: resolveInstanceDrawings(input.instanceShapeOverrides) });
  if (textOverrides) {
    let byGeometry = instanceTextVisualCache.get(textOverrides);
    if (!byGeometry) {
      byGeometry = new WeakMap();
      instanceTextVisualCache.set(textOverrides, byGeometry);
    }
    let withText = byGeometry.get(cache);
    if (!withText) {
      withText = new Map();
      byGeometry.set(cache, withText);
    }
    cache = withText;
  }
  const cachedVisual = getLruVisual(cache, cacheKey);
  if (cachedVisual) return cachedVisual;
  const frame = findGraphicFrameByOrdinal(definition.frames, frameOrdinal);
  if (!frame) return null;
  // Exposure editing is expressed as structure frames: a held cell resolves to
  // the earlier authored keyframe that is exposed, so playback, seek, Stage,
  // Preview and Export all read the same authored content. Structures without
  // hold markers (every source-backed structure) resolve to their own ordinal.
  const resolvedStructureFrame = definition.structure
    ? resolveFlaGraphicStructureFrame(definition.structure, frameOrdinal)
    : null;
  const structureFrame = resolvedStructureFrame?.frame ?? null;
  const authoredFrameOrdinal = resolvedStructureFrame?.authoredOrdinal ?? frameOrdinal;
  // A native Definition frame has no baked media asset; it renders from its structure.
  const frameAssetId = frame.assetId ?? '';
  const resourceAssetIds = new Set<string>(
    structureFrame || !frame.assetId ? [] : [frame.assetId],
  );
  if (!structureFrame) {
    const visual: EvaluatedFlaGraphicVisual = {
      mode,
      frameOrdinal,
      frameAssetId,
      ...(instanceColor ? { instanceColor } : {}),
      frameOffset: frame.offset,
      frameViewport: frame.sourceViewport,
      canvas: definition.source.canvas,
      anchor: definition.source.anchor,
      structureFrame: null,
      layers: null,
      resourceAssetIds: [...resourceAssetIds],
    };
    setLruVisual(cache, cacheKey, visual);
    return visual;
  }

  // Keep the complete authored root for track identity. Only visible layers
  // contribute assets and draw calls for this particular instance.
  const visibleLayers = hidden?.length
    ? structureFrame.layers.filter(layer => !hidden.includes(layer.name))
    : structureFrame.layers;
  collectNodeAssetIds(
    visibleLayers.flatMap((layer) => layer.nodes),
    resourceAssetIds,
    definition.structure,
  );
  const overrides = mode === 'instance'
    ? input.instanceTransformOverrides
    : undefined;
  const instanceShapeOverrides = mode === 'instance'
    ? resolveInstanceDrawings(input.instanceShapeOverrides)
    : undefined;
  const structure = definition.structure!;
  const shapeTweenIndex = getCachedShapeTweenIndex(structure.shapeTweenTracks);
  interface TimelineEvaluationContext {
    readonly ownerKind: 'frame' | 'symbol';
    readonly ownerSymbolDefId: string | null;
    readonly containerRootNodes: readonly FlaGraphicStructureNode[];
    readonly timeline: FlaGraphicInternalTimeline | undefined;
    readonly internalTimeMs: number;
  }
  const evaluateNodes = (
    nodes: readonly FlaGraphicStructureNode[],
    parentAuthoredWorld: AffineMatrix2D,
    parentEffectiveWorld: AffineMatrix2D,
    parentPath: readonly string[],
    timelineContext: TimelineEvaluationContext,
  ): readonly EvaluatedFlaGraphicNode[] =>
    nodes
      .slice()
      .sort((left, right) => left.drawOrder - right.drawOrder)
      .flatMap((node): readonly EvaluatedFlaGraphicNode[] => {
        const path = [...parentPath, node.id];
        const nodeTrackId = isFlaGraphicNodeTransformable(node)
          ? resolveFlaGraphicStableNodeIdentity(
              node,
              structure,
              timelineContext.ownerKind,
              timelineContext.ownerSymbolDefId,
              timelineContext.containerRootNodes,
              authoredFrameOrdinal,
            )
          : null;
        const shapeTweenTracksForNode = nodeTrackId
          ? shapeTweenIndex.byOwnerAndNode.get(
              `${flaShapeTweenOwnerKey(
                timelineContext.ownerKind,
                timelineContext.ownerSymbolDefId,
              )}\u0000${nodeTrackId}`,
            ) ?? EMPTY_SHAPE_TWEEN_TRACKS
          : EMPTY_SHAPE_TWEEN_TRACKS;
        const replacement = textOverrides?.[String(authoredFrameOrdinal)]?.[flaGraphicInstanceNodePathKey(path)];
        const editableText = node.type === 'opaque' && node.opaqueKind === 'text' ? node.editableText : undefined;
        const staticText = editableText && replacement !== undefined
          ? { ...editableText, runs: [{ ...editableText.runs[0], characters: replacement }] }
          : undefined;
        let authoredLocalTransform = node.localTransform;
        if (nodeTrackId && timelineContext.timeline) {
          const track = findInternalTrackById(timelineContext.timeline, nodeTrackId);
          const evaluatedMatrix = track
            ? evaluateFlaGraphicTrackAtTime(track, timelineContext.internalTimeMs)
            : null;
          if (evaluatedMatrix) {
            authoredLocalTransform = evaluatedMatrix;
          }
        }
        if (
          node.type === 'opaque' &&
          node.fallbackScope === 'frame-crop' &&
          node.fallbackViewBox
        ) {
          const parentInverse = invertAffineMatrix(parentAuthoredWorld);
          const localized = parentInverse
            ? compose(parentInverse, {
                ...identity,
                tx: node.fallbackViewBox.x,
                ty: node.fallbackViewBox.y,
              })
            : null;
          if (localized) authoredLocalTransform = localized;
        }
        const authoredOrOverrideTransform = isFlaGraphicNodeTransformable(node)
          ? getFlaGraphicInstanceTransformOverride(
              overrides,
              authoredFrameOrdinal,
              path,
            ) ?? authoredLocalTransform
          : authoredLocalTransform;
        // The isolated SVG's viewBox can begin away from (0,0). Compose it ONCE
        // after resolving authored/timeline/override transform so edits stay in
        // node-local space without double-applying fallbackViewBox.
        const localTransform = staticText ? authoredOrOverrideTransform : applyFlaGraphicSubtreeViewBox(
          node,
          authoredOrOverrideTransform,
        );
        const authoredShapeNodeOverride =
          node.type === 'opaque'
            ? resolveEffectiveShapeNodeOverride(
                definition,
                mode,
                authoredFrameOrdinal,
                path,
                instanceShapeOverrides,
              )
            : undefined;
        const authoredExcludedRegionRefs = authoredShapeNodeOverride
          ? new Set(authoredShapeNodeOverride.excludedRegionRefs)
          : null;
        const authoredRemainingRegions = authoredShapeNodeOverride
          ? authoredShapeNodeOverride.regions.filter(
              (region) => !authoredExcludedRegionRefs?.has(region.regionRef),
            )
          : null;
        /**
         * Authored-native Shapes draw from their editable vector regions, so a
         * frame image fallback is not required for them. Imported opaque nodes
         * keep the exact previous fallback requirement.
         */
        const authoredNativeVectorContent = Boolean(
          node.type === 'opaque' &&
            node.authored === 'native' &&
            authoredRemainingRegions &&
            (authoredRemainingRegions.length > 0 || (authoredShapeNodeOverride?.residueStrokes?.length ?? 0) > 0),
        );
        const worldTransform = compose(parentEffectiveWorld, localTransform);
        const fallbackReady = node.type !== 'opaque' ||
          safeOpaqueFallback(node) ||
          authoredNativeVectorContent;
        const clipResult = node.type === 'opaque' && safeOpaqueFallback(node) && node.fallbackScope === 'frame-crop'
          // Safe opaque fallback images already contain their authored mask.
          ? { clips: [], valid: true }
          : evaluateClipPaths(node, parentAuthoredWorld, parentEffectiveWorld);
        const renderable = Boolean(worldTransform && fallbackReady && clipResult.valid);
        const nextAuthoredWorld = compose(parentAuthoredWorld, authoredLocalTransform);
        const nextEffectiveWorld = worldTransform;
        let children: readonly EvaluatedFlaGraphicNode[] = [];
        if (node.type === 'group') {
          children = evaluateNodes(
            node.children,
            nextAuthoredWorld ?? parentAuthoredWorld,
            nextEffectiveWorld ?? parentEffectiveWorld,
            path,
            timelineContext,
          );
        } else if (node.type === 'symbol') {
          const nestedDef = node.nestedDefinitionId
            ? structure.symbolDefinitions?.[node.nestedDefinitionId]
            : undefined;
          const parentSourceTimeMs = timelineContext.internalTimeMs +
            (timelineContext.ownerKind === 'frame' && node.sourceParentFrameSpanStart !== undefined
              ? definition.source.startFrameIndex * (1_000 / fps)
              : 0);
          const childTimelineContext: TimelineEvaluationContext = nestedDef
            ? {
                ownerKind: 'symbol',
                ownerSymbolDefId: node.nestedDefinitionId!,
                containerRootNodes: nestedDef.children,
                timeline: nestedDef.timeline,
                internalTimeMs: resolveNestedSymbolInternalTimeMs(
                  node,
                  nestedDef.sourceFrameCount,
                  parentSourceTimeMs,
                  fps,
                ),
              }
            : {
                ...timelineContext,
                internalTimeMs: resolveNestedSymbolInternalTimeMs(
                  node,
                  undefined,
                  parentSourceTimeMs,
                  fps,
                ),
              };
          children = evaluateNodes(
            resolveFlaGraphicSymbolChildren(node, structure),
            nextAuthoredWorld ?? parentAuthoredWorld,
            nextEffectiveWorld ?? parentEffectiveWorld,
            path,
            childTimelineContext,
          );
        }
        const instanceOwnsShapePaint =
          mode === 'instance' &&
          Boolean(
            instanceShapeOverrides?.[String(authoredFrameOrdinal)]?.[
              flaGraphicInstanceNodePathKey(path)
            ] ||
              shapeTweenTracksForNode.some((track) =>
                Boolean(
                  instanceShapeOverrides?.[String(track.target.sourceFrameOrdinal)]?.[
                    flaGraphicInstanceNodePathKey(track.target.sourceNodePath)
                  ],
                ),
              ),
          );
        const shapeNodeOverride =
          node.type === 'opaque' && shapeTweenTracksForNode.length > 0
            ? applyFlaShapeTweensToShapeNodeOverride({
                nodeOverride: authoredShapeNodeOverride,
                fallbackSourceOverride: resolveFlaShapeTweenSourceOverride(
                  definition,
                  mode,
                  shapeTweenTracksForNode,
                  instanceShapeOverrides,
                ),
                tracks: shapeTweenTracksForNode,
                internalTimeMs: timelineContext.internalTimeMs,
                preservePaint: instanceOwnsShapePaint,
              })
            : authoredShapeNodeOverride;
        const excludedRegionRefs = shapeNodeOverride
          ? new Set(shapeNodeOverride.excludedRegionRefs)
          : null;
        const remainingRegions = shapeNodeOverride
          ? shapeNodeOverride.regions.filter(
              (region) => !excludedRegionRefs?.has(region.regionRef),
            )
          : null;
        const vectorVisual: EvaluatedFlaGraphicVectorVisual | undefined =
          shapeNodeOverride && remainingRegions
            ? {
                baseViewBox: shapeNodeOverride.baseViewBox,
                regions: remainingRegions,
                ...(shapeNodeOverride.residueStrokes?.length
                  ? { residueStrokes: shapeNodeOverride.residueStrokes }
                  : {}),
                defsSvg: shapeNodeOverride.sourceDefsSvg,
              }
            : undefined;
        const sourceEvaluated: EvaluatedFlaGraphicNode = {
          source: node,
          path,
          authoredLocalTransform,
          localTransform,
          worldTransform: worldTransform ?? parentEffectiveWorld,
          clipPaths: clipResult.clips,
          renderable,
          children,
          ...(vectorVisual ? { vectorVisual } : {}),
          ...(staticText ? { staticText } : {}),
        };
        if (!shapeNodeOverride || shapeNodeOverride.extractedRegions.length === 0) {
          return [sourceEvaluated];
        }
        const extractedSiblings: EvaluatedFlaGraphicNode[] =
          shapeNodeOverride.extractedRegions.map((entry) => {
            const entryPath = [...parentPath, entry.id];
            const entryTransform =
              getFlaGraphicInstanceTransformOverride(
                overrides,
                authoredFrameOrdinal,
                entryPath,
              ) ?? entry.localTransform;
            const entryLocalTransform =
              compose(entryTransform, {
                a: 1,
                b: 0,
                c: 0,
                d: 1,
                tx: entry.baseViewBox.x,
                ty: entry.baseViewBox.y,
              }) ?? entryTransform;
            const entryWorldTransform = compose(
              parentEffectiveWorld,
              entryLocalTransform,
            );
            const entrySource: FlaGraphicStructureNode = {
              id: entry.id,
              type: 'opaque',
              drawOrder: node.drawOrder,
              localTransform: entry.localTransform,
              opaqueKind: 'shape',
              fallbackScope: 'subtree',
              ...(node.type === 'opaque' && node.sourceRef
                ? { sourceRef: node.sourceRef }
                : {}),
              ...(node.type === 'opaque' && node.fallbackAssetId
                ? { fallbackAssetId: node.fallbackAssetId }
                : {}),
              fallbackViewBox: {
                x: entry.baseViewBox.x,
                y: entry.baseViewBox.y,
                width: Math.max(1e-6, entry.baseViewBox.width),
                height: Math.max(1e-6, entry.baseViewBox.height),
              },
              ...(node.type === 'opaque' && node.clipPaths
                ? { clipPaths: node.clipPaths }
                : {}),
            };
            return {
              source: entrySource,
              path: entryPath,
              authoredLocalTransform: entryTransform,
              localTransform: entryLocalTransform,
              worldTransform: entryWorldTransform ?? parentEffectiveWorld,
              clipPaths: clipResult.clips,
              renderable: Boolean(entryWorldTransform && clipResult.valid),
              children: [],
              vectorVisual: {
                baseViewBox: entry.baseViewBox,
                regions: [entry.region],
                defsSvg: shapeNodeOverride.sourceDefsSvg,
              },
              regionRef: entry.regionRef,
              extractedFromNodePath: path,
              displayName: entry.displayName,
            };
          });
        return [sourceEvaluated, ...extractedSiblings];
      });
  const frameRootNodes = structureFrame.layers.flatMap((layer) => layer.nodes);
  const rootTimelineContext: TimelineEvaluationContext = {
    ownerKind: 'frame',
    ownerSymbolDefId: null,
    containerRootNodes: frameRootNodes,
    timeline: structure.timeline,
    internalTimeMs: effectiveInternalTimeMs,
  };
  const layers = visibleLayers.map((layer) => ({
    name: layer.name,
    nodes: evaluateNodes(layer.nodes, identity, identity, [], rootTimelineContext),
  }));
  const visual: EvaluatedFlaGraphicVisual = {
    mode,
    frameOrdinal,
    frameAssetId,
    ...(instanceColor ? { instanceColor } : {}),
    frameOffset: frame.offset,
    frameViewport: frame.sourceViewport,
    canvas: definition.source.canvas,
    anchor: definition.source.anchor,
    structureFrame,
    layers,
    resourceAssetIds: [...resourceAssetIds],
  };
  setLruVisual(cache, cacheKey, visual);
  return visual;
}

// Neutral wrappers draw into the parent's canvas. Only a composited ancestor
// starts a fresh backdrop and isolates a descendant blend from earlier siblings.
export function blendsWithBackdrop(node: EvaluatedFlaGraphicNode): boolean {
  const plan = evaluateFlaGraphicNodeCompositePlan(node);
  if (plan.needsComposite) return plan.blendMode !== 'normal';
  return node.children.some(blendsWithBackdrop);
}
