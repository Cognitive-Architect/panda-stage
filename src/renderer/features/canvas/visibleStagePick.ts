import { evaluatedLayerWorldMatrix } from '../../../domain/layer-parent-space';
import type { EditorStageRenderLayer } from '../../../domain/selectors/stageRenderModel';
import type { LayerVisualPart } from '../../../domain/selectors/visualParts';
import type { CameraView } from '../../../domain/camera-projection';
import { resolveLayerCameraTransform } from '../../../domain/shot-camera';
import { multiplyAffineMatrices } from '../../../shared/affine-matrix';
import { hitTestEvaluatedLayer, konvaTransformToMatrix } from '../../../domain/services/StagePickService';

type Point = { x: number; y: number };
type PickHit = { layerId: string; partId?: string };

// Reject only a fully transparent neighbourhood on the exact displayed
// source. Keep antialiased edges, unavailable/tainted sources and small parts.
export function visiblePixel(image: HTMLImageElement | undefined, uv: Point): boolean {
  if (!image || image.naturalWidth < 4 || image.naturalHeight < 4) return true;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 3;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return true;
    const x = Math.max(0, Math.min(image.naturalWidth - 3, Math.floor(uv.x * image.naturalWidth) - 1));
    const y = Math.max(0, Math.min(image.naturalHeight - 3, Math.floor(uv.y * image.naturalHeight) - 1));
    ctx.drawImage(image, x, y, 3, 3, 0, 0, 3, 3);
    const bytes = ctx.getImageData(0, 0, 3, 3).data;
    for (let i = 3; i < bytes.length; i += 4) if (bytes[i]) return true;
    return false;
  } catch { return true; }
}

type StageView = { camera?: CameraView; width: number; height: number };

export function stagePickMatrix({ evaluated }: EditorStageRenderLayer, { camera, width, height }: StageView) {
  const projection = resolveLayerCameraTransform(evaluated, camera, width, height);
  return projection && multiplyAffineMatrices(konvaTransformToMatrix(projection), evaluatedLayerWorldMatrix(evaluated));
}

// Reuse the already evaluated paint order and actual transforms. A null
// result keeps compatibility hits for scenes that require special projection.
export function visibleStageHits(
  ordered: readonly EditorStageRenderLayer[], point: Point, view: StageView,
  accepts: (part: LayerVisualPart, uv: Point) => boolean,
): PickHit[] | null {
  const hits: PickHit[] = [];
  for (let i = ordered.length - 1; i >= 0; i--) {
    const { layer, render, visual, evaluated } = ordered[i]!;
    if (render.isBackground || !render.visible || render.opacity <= 0) continue;
    if (evaluated.coverageMask || evaluated.pinWarp || evaluated.visualEffects || layer.visualEffects ||
        evaluated.effectStack?.length || evaluated.adjustments?.length || layer.effectStack ||
        layer.source.kind === 'composition' || layer.compositionCrop || visual.compositionSize || visual.compositionCrop ||
        visual.explicitCompositionCrop || visual.adjustedEffects?.length || visual.history?.length || visual.flaGraphic ||
        evaluated.mouthHeight !== undefined || evaluated.parentSpaceUnavailable ||
        evaluated.characterAction?.placement || layer.source.kind === 'control' ||
        !visual.parts.length || visual.parts.some(part => !part.assetId || part.bitmapSkin || part.vectorSkin ||
          part.flaGraphic || part.particleBatch || part.nestedGroup || part.compositionClips?.length)) return null;
    const matrix = stagePickMatrix(ordered[i]!, view);
    if (!matrix) continue;
    let top: LayerVisualPart | undefined;
    hitTestEvaluatedLayer(point, matrix, visual, (part, uv) => {
      if ((!top || part.drawOrder >= top.drawOrder) && accepts(part, uv)) top = part;
      return false; // visit all overlapping parts, not merely the first rect
    });
    if (top) hits.push({ layerId: layer.id,
      ...(top.source.kind === 'adaptive-part' && { partId: top.source.characterPartId }) });
  }
  return hits;
}
