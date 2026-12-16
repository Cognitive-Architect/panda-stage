import type { Shot } from '../../domain';
import type { ExportDrawMode } from '../export-draw-mode';
import { fitExportRectangle } from '../export-output-profile';
import type { ExportLoadFormalRequest } from '../export-types';

/** The smaller delivery surface keeps the original author-space frame and clipping. */
export interface DirectExportViewport {
  width: number;
  height: number;
  x: number;
  y: number;
  scale: number;
  fill: string | null;
}

/** Text, masks, effects, independently rasterized Graphics and video keep
 * the compatibility surface. Decide from the frozen shot, not its visibility. */
export function resolveDirectExportViewport(
  request: ExportLoadFormalRequest | null,
  shot: Shot,
  drawMode: ExportDrawMode,
): DirectExportViewport | undefined {
  if (!request || drawMode !== 'explicit-sync' || request.outputLayerId || request.observationRegion ||
      request.cameraMode !== 'static' || shot.camera || shot.sharedSceneLink || !shot.layers.length ||
      shot.dialogues.length) return undefined;
  const { project, renderSettings: settings } = request;
  if (!settings || !('fit' in settings) || settings.width > project.width || settings.height > project.height ||
      (settings.width === project.width && settings.height === project.height)) return undefined;
  const { width, height, fit, transparent, background } = settings;
  const { x, y, width: fittedWidth, height: fittedHeight, scale } =
    fitExportRectangle(project.width, project.height, width, height, fit, settings.cropPosition);
  // Whole-pixel clip and letterbox edges have deterministic placement.
  const aligned = (n: number) => Math.abs(n - Math.round(n)) < 1e-7;
  if (scale > 1 || ![x, y, fittedWidth, fittedHeight].every(aligned)) return undefined;
  const bitmaps = new Set(request.media.filter(({ mimeType }) => mimeType === 'image/png' || mimeType === 'image/jpeg')
    .map(({ assetId }) => assetId));
  if (shot.layers.some(layer => layer.source.kind !== 'asset' || !bitmaps.has(layer.source.assetId) ||
      layer.visualPlaceholder || layer.particleEmitter || layer.pinWarp || layer.visualEffects || layer.effectStack?.length || layer.maskTargets || layer.parentAttachment ||
      layer.parentKeys?.some(key => key.parentAttachment))) return undefined;
  return { width, height, x: Math.round(x), y: Math.round(y), scale, fill: transparent ? null : background ?? 'black' };
}
