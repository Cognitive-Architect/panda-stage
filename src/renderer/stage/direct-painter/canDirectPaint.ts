import type { EvaluatedFlaGraphicVisual, EvaluatedPinWarpMesh } from '../../../domain';
import type { StageRenderLayer, StageRenderModel } from '../../../shared/stage/render-model';

export interface DirectPaintModelOptions {
  readonly hasTransition?: boolean;
  readonly hasCoverageMasks?: boolean;
  readonly hasOcclusionSplits?: boolean;
  readonly hasExplicitBackground?: boolean;
  readonly outputLayerId?: string;
}

export interface DirectPaintModelCheck {
  readonly supported: boolean;
  readonly reason?: string;
}

const flaGraphicSignatureCache = new WeakMap<EvaluatedFlaGraphicVisual, string>();

/**
 * Deterministic structural drawing signature for an evaluated FLA Graphic visual.
 * Memoized by object identity so cached subtrees compute in O(1) per frame.
 */
export function buildFlaGraphicSignature(visual: EvaluatedFlaGraphicVisual | undefined): string | null {
  if (!visual) return null;
  const cached = flaGraphicSignatureCache.get(visual);
  if (cached !== undefined) return cached;
  const sig = JSON.stringify([
    visual.frameAssetId,
    visual.frameOrdinal,
    visual.canvas,
    visual.anchor,
    visual.frameViewport,
    visual.frameOffset,
    visual.instanceColor ?? null,
    visual.resourceAssetIds,
    visual.layers ?? null,
  ]);
  flaGraphicSignatureCache.set(visual, sig);
  return sig;
}

/**
 * Determine whether a StageRenderModel can be painted directly by the headless
 * DirectStagePainter with full pixel fidelity. Native layered FLA Graphic parts,
 * FLA Graphic layers (without pinWarp), and character-prop occlusion splits are
 * supported directly; exotic features (effect stacks, coverage masks, temporal
 * history trails, particle batches, nested groups, editorial transitions) cleanly
 * fall back to Konva on a per-segment basis.
 */
export function canDirectPaintModel(
  model: StageRenderModel,
  options: DirectPaintModelOptions = {},
): DirectPaintModelCheck {
  if (options.hasTransition) return { supported: false, reason: 'editorial-transition' };
  if (options.hasCoverageMasks) return { supported: false, reason: 'coverage-masks' };

  for (const layer of model.layers) {
    if (!layer.render.visible) continue;
    if (layer.coverageMask?.role === 'mask-layer') continue;
    if (options.hasExplicitBackground && layer.visualEffects?.blend && layer.visualEffects.blend !== 'normal') {
      return { supported: false, reason: 'explicit-background-blend' };
    }
    if (layer.effectStack && layer.effectStack.length > 0) {
      return { supported: false, reason: 'effect-stack' };
    }
    if (layer.visual?.adjustedEffects && layer.visual.adjustedEffects.length > 0) {
      return { supported: false, reason: 'adjusted-effects' };
    }
    if (layer.adjustments && layer.adjustments.length > 0) {
      return { supported: false, reason: 'adjustments' };
    }
    if (layer.historyGroups && layer.historyGroups.length > 0) {
      return { supported: false, reason: 'history-groups' };
    }
    if (layer.visual?.flaGraphic && layer.pinWarp) {
      return { supported: false, reason: 'fla-graphic-pin-warp' };
    }
    for (const part of layer.parts) {
      if (!part.render.visible) continue;
      if (part.nestedGroup) return { supported: false, reason: 'nested-group' };
      if (part.particleBatch) return { supported: false, reason: 'particle-batch' };
      if (part.compositionClips && part.compositionClips.length > 0) {
        return { supported: false, reason: 'composition-clips' };
      }
    }
  }

  return { supported: true };
}

/**
 * Build a deterministic local cache key for a layer's pre-composited / visual-effect
 * raster that is COMPLETELY DECOUPLED from outer translation, rotation, scale, opacity,
 * parentSpace, and camera transforms.
 *
 * When a character with heavy blur+glow+outline moves, fades, or pans under a moving
 * camera, the local raster stays a 100% cache hit (~0.15 ms blit vs ~65 ms recompute).
 */
export function buildLocalEffectsCacheKey(
  layer: StageRenderLayer,
  pinWarp: EvaluatedPinWarpMesh | null,
): string {
  const head = layer.visual?.headGroup;
  const parts = layer.parts
    .filter((p) => p.render.visible)
    .map((p) => [
      p.id,
      p.asset.id,
      p.asset.sha256 ?? p.sourceUrl,
      p.drawOrder,
      p.render.zIndex,
      p.render.x,
      p.render.y,
      p.render.width,
      p.render.height,
      p.render.offsetX,
      p.render.offsetY,
      p.render.scaleX,
      p.render.scaleY,
      p.render.rotationDeg,
      p.render.skewX ?? 0,
      p.render.skewY ?? 0,
      p.render.opacity,
      p.bitmapSkin ?? null,
      buildFlaGraphicSignature(p.flaGraphic),
    ]);
  const fx = layer.visualEffects
    ? [
        layer.visualEffects.blur,
        layer.visualEffects.feather,
        layer.visualEffects.silhouette ?? '',
        layer.visualEffects.glow.radius,
        layer.visualEffects.glow.color,
        layer.visualEffects.outline.radius,
        layer.visualEffects.outline.color,
      ]
    : null;
  const headKey = head
    ? [head.partIds, head.pivot, head.transform]
    : null;
  const cropKey = layer.visual?.compositionCrop
    ? [Boolean(layer.visual.explicitCompositionCrop), layer.visual.compositionCrop]
    : null;
  const layerFlaKey = buildFlaGraphicSignature(layer.visual?.flaGraphic);
  return JSON.stringify([layer.id, parts, fx, pinWarp, headKey, cropKey, layer.visual?.combinedLocalBounds, layerFlaKey]);
}
