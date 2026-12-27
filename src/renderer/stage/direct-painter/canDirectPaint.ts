import type { EvaluatedPinWarpMesh } from '../../../domain';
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

/**
 * Determine whether a StageRenderModel can be painted directly by the headless
 * DirectStagePainter with full pixel fidelity. Any exotic feature (effect stacks,
 * coverage masks, temporal history trails, particle batches, nested groups,
 * editorial transitions) cleanly falls back to the legacy Konva stage.
 */
export function canDirectPaintModel(
  model: StageRenderModel,
  options: DirectPaintModelOptions = {},
): DirectPaintModelCheck {
  if (options.hasTransition) return { supported: false, reason: 'editorial-transition' };
  if (options.hasCoverageMasks) return { supported: false, reason: 'coverage-masks' };
  if (options.hasOcclusionSplits) return { supported: false, reason: 'occlusion-splits' };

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
    if (layer.visual?.flaGraphic) {
      return { supported: false, reason: 'fla-graphic-layer' };
    }
    for (const part of layer.parts) {
      if (!part.render.visible) continue;
      if (part.flaGraphic) return { supported: false, reason: 'fla-graphic-part' };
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
      p.bitmapSkin
        ? [
            p.bitmapSkin.flippedTriangleCount,
            p.bitmapSkin.vertices.map((v) => [Math.round(v.x * 100), Math.round(v.y * 100)]),
          ]
        : null,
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
  const warpKey = pinWarp
    ? [
        pinWarp.flippedTriangleCount,
        pinWarp.rect.x,
        pinWarp.rect.y,
        pinWarp.rect.width,
        pinWarp.rect.height,
        pinWarp.vertices.map((v) => [Math.round(v.x * 100), Math.round(v.y * 100)]),
      ]
    : null;
  const headKey = head
    ? [head.partIds, head.pivot, head.transform]
    : null;
  const cropKey = layer.visual?.compositionCrop
    ? [Boolean(layer.visual.explicitCompositionCrop), layer.visual.compositionCrop]
    : null;
  return JSON.stringify([layer.id, parts, fx, warpKey, headKey, cropKey]);
}
