import { fitsOrderedEffects } from './effectsDirectCanvas';
import { transformRectToWorldBounds } from '../../../domain/layout/excalidrawBoundsMath';
import { layerEffectPadding, needsLayerEffectBackdrop } from '../layerVisualEffects';
import { buildCoverageMaskClips } from '../../../domain/selectors/coverageMaskGeometry';
import type { CameraView, EvaluatedPinWarpMesh } from '../../../domain';
import { buildFlaGraphicSignature } from '../../../shared/stage/fla-graphic-signature';
import type { StageRenderLayer, StageRenderModel } from '../../../shared/stage/render-model';

export { buildFlaGraphicSignature };

/** Use the very same evaluated coverage and image dimensions as StageRenderer. */
export function resolveDirectMasks(model: StageRenderModel, camera: CameraView | undefined,
  assets: readonly { id: string; kind: string; width?: number; height?: number }[]) {
  const sizes = new Map<string, { width: number; height: number }>();
  for (const asset of assets) if (asset.kind === 'image' && asset.width && asset.height) {
    sizes.set(asset.id, { width: asset.width, height: asset.height });
  }
  const result = buildCoverageMaskClips({
    width: model.width, height: model.height,
    layers: model.layers.map(layer => ({ evaluated: layer, visual: layer.visual, render: layer.render })),
  }, camera, sizes);
  if (!result.unresolvedMaskLayerIds.size && result.clips.size) model.coverageClips = result.clips;
}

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
 * DirectStagePainter with full pixel fidelity. Native layered FLA Graphic parts,
 * FLA Graphic layers (without pinWarp), and character-prop occlusion splits are
 * supported directly; exotic features (unresolved coverage, temporal
 * history trails, particle batches, nested groups, editorial transitions) cleanly
 * fall back to Konva on a per-segment basis.
 */
export function canDirectPaintModel(
  model: StageRenderModel,
  options: DirectPaintModelOptions = {},
): DirectPaintModelCheck {
  if (options.hasTransition) return { supported: false, reason: 'editorial-transition' };
  if ((options.hasCoverageMasks || model.coverageClips?.size ||
       model.layers.some(layer => layer.coverageMask?.role === 'masked-target')) &&
      (typeof Path2D === 'undefined' || !model.coverageClips?.size ||
        model.layers.some(layer => layer.coverageMask?.role === 'masked-target' &&
          model.coverageClips?.get(layer.id)?.maskLayerId !== layer.coverageMask.maskLayerId))) return { supported: false, reason: 'coverage-masks' };

  for (const layer of model.layers) {
    if (!layer.render.visible) continue;
    if (layer.coverageMask?.role === 'mask-layer') continue;
    if (options.hasExplicitBackground && layer.visualEffects?.blend && layer.visualEffects.blend !== 'normal') {
      return { supported: false, reason: 'explicit-background-blend' };
    }
    const ordered = layer.visual?.adjustedEffects ?? layer.effectStack;
    if (ordered?.length) {
      if (!layer.visual || layer.visual.flaGraphic || layer.visual.explicitCompositionCrop ||
          layer.render.isBackground || layer.pinWarp ||
          !fitsOrderedEffects(layer.visual.combinedLocalBounds, layer.visualEffects, ordered) || ordered.some(e =>
            e.coverage && typeof Path2D === 'undefined' ||
            e.settings.kind === 'shadow' && !Number.isFinite(e.settings.strength))) {
        return { supported: false, reason: 'effect-stack' };
      }
      if (needsLayerEffectBackdrop(ordered) &&
          (options.hasExplicitBackground || layer.visualEffects && !['normal', 'add'].includes(layer.visualEffects.blend))) {
        return { supported: false, reason: 'backdrop-combination' };
      }
    } else if (layer.adjustments?.length) {
      return { supported: false, reason: 'adjustments' };
    }
    if (layer.historyGroups?.length && (options.hasOcclusionSplits || !directHistoryPlan(layer))) {
      return { supported: false, reason: 'history-groups' };
    }
    if (layer.visual?.flaGraphic && layer.pinWarp) {
      return { supported: false, reason: 'fla-graphic-pin-warp' };
    }
    for (const part of layer.parts) {
      if (!part.render.visible) continue;
      if (part.flaGraphic && (layer.pinWarp || part.bitmapSkin)) {
        return { supported: false, reason: 'fla-graphic-part-warp' };
      }
      if (part.nestedGroup) return { supported: false, reason: 'nested-group' };
      if (part.particleBatch && (layer.pinWarp || part.flaGraphic || part.bitmapSkin || layer.render.isBackground ||
          layer.visualEffects || ordered?.length || layer.parts.length > 1 || layer.visual?.flaGraphic))
        return { supported: false, reason: 'particle-batch' };
      if (part.compositionClips?.length && (layer.visual?.headGroup || layer.visual?.flaGraphic ||
          layer.render.isBackground || typeof Path2D === 'undefined' || typeof Path2D.prototype.addPath !== 'function')) {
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
      p.bitmapSkin ?? null, p.compositionClips,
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
  return JSON.stringify([layer.id, parts, fx, pinWarp, headKey, cropKey, layer.visual?.combinedLocalBounds,
    layerFlaKey, layer.historyGroups, layer.visual?.adjustedEffects ?? layer.effectStack]);
}


// Keep a single authored temporal pass in owner space. Only reuse already
// resident current assets: a different historical costume needs the full
// resource/compatibility path. Prefix effects run before each sample transform.
export function directHistoryPlan(layer: StageRenderLayer) {
  const groups = layer.historyGroups;
  const id = groups?.[0]?.sample.effectId;
  const stack = layer.visual?.adjustedEffects ?? layer.effectStack;
  if (!id || !groups || !layer.visual || layer.visual.compositionCrop ||
      !stack?.some(entry => entry.id === id) || !layer.parts.some(part => part.render.visible && part.render.opacity > 0)) return;
  const owner = layer.visual.combinedLocalBounds;
  let left = owner.x, top = owner.y, right = left + owner.width, bottom = top + owner.height;
  for (const { sample, parts, histories } of groups) {
    if (sample.effectId !== id || histories?.length || sample.visual.flaGraphic || sample.visual.compositionCrop ||
        needsLayerEffectBackdrop(sample.prefix) || sample.legacy && sample.legacy.blend !== 'normal' ||
        sample.prefix.some(entry => entry.coverage && typeof Path2D === 'undefined') ||
        parts.some(p => p.nestedGroup || p.bitmapSkin || p.particleBatch || p.flaGraphic || p.compositionClips?.length ||
          !layer.parts.some(row => row.asset.id === p.asset.id && row.render.visible && row.render.opacity > 0))) return;
    const bounds = sample.visual.combinedLocalBounds;
    if (!fitsOrderedEffects(bounds, sample.legacy, sample.prefix)) return;
    const pad = layerEffectPadding(sample.legacy, sample.prefix);
    const x = Math.floor(bounds.x - pad), y = Math.floor(bounds.y - pad);
    const rect = transformRectToWorldBounds({ x, y, width: Math.ceil(bounds.x + bounds.width + pad) - x,
      height: Math.ceil(bounds.y + bounds.height + pad) - y }, sample.matrix);
    if (!rect) return;
    left = Math.min(left, Math.floor(rect.minX)); top = Math.min(top, Math.floor(rect.minY));
    right = Math.max(right, Math.ceil(rect.maxX)); bottom = Math.max(bottom, Math.ceil(rect.maxY));
  }
  const rect = { x: left, y: top, width: right - left, height: bottom - top };
  if (fitsOrderedEffects(rect, layer.visualEffects, stack)) return { id, rect, groups };
}
