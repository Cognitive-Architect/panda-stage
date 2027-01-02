import type { CameraView } from '../../../domain';
import type { CharacterPropOcclusionSplit } from '../../../domain/selectors/propOcclusionSplit';
import { resolveLayerCameraTransform } from '../../../domain/shot-camera';
import type { ActiveSubtitleCaption } from '../../../shared/preview/dialogue-subtitle';
import type { StageRenderModel } from '../../../shared/stage/render-model';
import { resolvePinWarpDrawPlan } from '../pinWarpCanvas';
import { buildFlaGraphicSignature } from './canDirectPaint';

/**
 * Exact drawing identity inside one frozen worker request with fixed media,
 * viewport, output dimensions and font environment. Do not round transforms:
 * even subpixel camera/part movement can change the raster. Unknown numeric
 * inputs cannot establish equality and must be painted normally.
 */
export function buildDirectFrameSignature(
  model: StageRenderModel,
  camera: CameraView | null,
  captions: readonly ActiveSubtitleCaption[],
  occlusionSplit?: CharacterPropOcclusionSplit | null,
): string | undefined {
  let finite = true;
  const layers = [];
  for (const layer of model.layers) {
    if (!layer.render.visible || layer.render.opacity <= 0 || layer.coverageMask?.role === 'mask-layer') continue;
    const pinWarpPlan = resolvePinWarpDrawPlan(layer, layer.visual, { isBackground: layer.render.isBackground });
    const pinWarp = pinWarpPlan.kind === 'pin-warp' ? pinWarpPlan.mesh : null;
    const layerFlaSig = buildFlaGraphicSignature(layer.visual?.flaGraphic);
    if (layer.visual?.flaGraphic && layerFlaSig === undefined) finite = false;
    layers.push([
      layer.render,
      resolveLayerCameraTransform(layer, camera ?? undefined, model.width, model.height),
      layer.parentSpace,
      layer.visualEffects, layer.historyGroups,
      layer.visual?.adjustedEffects ?? layer.effectStack,
      pinWarp,
      // Background and structural compatibility paint the first part even
      // when its own visibility is false. Include all parts in source order.
      layer.parts.map(part => {
        const partFlaSig = buildFlaGraphicSignature(part.flaGraphic);
        if (part.flaGraphic && partFlaSig === undefined) finite = false;
        return [part.id, part.asset.id, part.asset.sha256, part.sourceUrl,
          part.drawOrder, part.render, part.bitmapSkin, part.compositionClips, part.particleBatch, partFlaSig];
      }),
      layer.visual && {
        head: layer.visual.headGroup,
        bounds: layer.visual.combinedLocalBounds,
        explicitCrop: layer.visual.explicitCompositionCrop,
        crop: layer.visual.compositionCrop,
        flaGraphic: layerFlaSig,
      },
    ]);
  }
  if (!finite) return undefined;
  const occlusionKey = occlusionSplit && (
    occlusionSplit.hiddenPartIdsByCharacterId.size > 0 ||
    occlusionSplit.frontOverlaysAfterPropId.size > 0
  )
    ? [
        [...occlusionSplit.hiddenPartIdsByCharacterId.entries()].map(([id, set]) => [id, [...set]]),
        [...occlusionSplit.frontOverlaysAfterPropId.entries()].map(([id, overlays]) => [
          id,
          overlays.map((o) => [o.characterLayerId, [...o.characterPartIds]]),
        ]),
      ]
    : null;
  const signature = JSON.stringify([model.width, model.height, camera, layers, model.coverageClips && [...model.coverageClips],
    captions.map(caption => [caption.text, caption.anchorY, caption.style]), occlusionKey], (_key, value: unknown) => {
    if (typeof value === 'number' && !Number.isFinite(value)) finite = false;
    return value;
  });
  return finite ? signature : undefined;
}
