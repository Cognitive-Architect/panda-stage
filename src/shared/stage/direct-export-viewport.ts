import type { Project, Shot } from '../../domain';
import { editorialSequence } from '../../domain/selectors/editorialClock';
import type { ExportDrawMode } from '../export-draw-mode';
import { fitExportRectangle, type ExportRenderSettings } from '../export-output-profile';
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

export function computeDirectViewport(
  authorWidth: number,
  authorHeight: number,
  settings: ExportRenderSettings,
): DirectExportViewport {
  const fit = 'fit' in settings ? settings.fit : 'fit';
  const cropPosition = 'cropPosition' in settings ? settings.cropPosition : undefined;
  const rect = fitExportRectangle(authorWidth, authorHeight, settings.width, settings.height, fit, cropPosition);
  const transparent = 'transparent' in settings && Boolean(settings.transparent);
  const background = 'background' in settings ? settings.background : undefined;
  const needsFill =
    !transparent &&
    (Boolean(background) ||
      rect.x !== 0 ||
      rect.y !== 0 ||
      rect.width !== settings.width ||
      rect.height !== settings.height);
  return {
    width: settings.width,
    height: settings.height,
    x: rect.x,
    y: rect.y,
    scale: rect.scale,
    fill: needsFill ? background ?? '#000000' : null,
  };
}

/** A straight cut draws a single resolved take. Blends and editorial text
 * still need the full composition surface. */
export function hasSimpleEditorialCuts(project: Project) {
  const sequence = editorialSequence(project);
  return !!sequence && !sequence.subtitleCues?.length && sequence.occurrences.every(item =>
    !item.transitionIn && !item.exchange?.gap);
}

// Projected movie frames must not share a drawing key with author-size
// frames, even when the only unsupported layer is currently invisible.
export function supportsBitmapProjection(project: Project, shot: Shot, bitmaps?: ReadonlySet<string>) {
  return (!project.activeEditorialSequenceId || hasSimpleEditorialCuts(project)) &&
    !shot.sharedSceneLink && shot.layers.every(layer => {
    if (layer.visualPlaceholder || layer.particleEmitter || layer.pinWarp || layer.visualEffects || layer.effectStack?.length ||
        layer.maskTargets?.length) return false;
    const { source } = layer;
    if (source.kind === 'control' || source.kind === 'asset') return true;
    if (source.kind !== 'character') return false;
    const actor = project.characters.find(item => item.id === source.characterId);
    // Attachments already have their resolved parent transform. Keep the
    // character's own flattening, but skip resizing the entire stage.
    if (actor?.mode === 'adaptive-parts') return !actor.bitmapSkins?.length && !actor.vectorSkins?.length &&
      actor.parts.every(part => !!part.assetId && (!bitmaps || bitmaps.has(part.assetId))) &&
      !actor.expressions?.some(expression => expression.visualSource) && !actor.mouthOpenVisualSource;
    return actor?.mode === 'single-image' || actor?.mode === 'composite';
  });
}

/** Decide from the frozen shot, never its per-frame visibility. Keep effects,
 * embedded graphics, video and independent composition stages in author space. */
export function resolveDirectExportViewport(
  request: ExportLoadFormalRequest | null,
  shot: Shot,
  drawMode: ExportDrawMode,
  preference: string | null = '1',
): DirectExportViewport | undefined {
  if (!request || request.preserveAuthorRaster || preference === '0' || drawMode !== 'explicit-sync' ||
      request.outputLayerId || request.observationRegion ||
      request.stageSize || request.actorCrop || shot.sharedSceneLink || !shot.layers.length) return undefined;
  const { project, renderSettings: settings } = request;
  if (!settings || !('fit' in settings) || settings.width > project.width || settings.height > project.height) return undefined;
  const movie = 'format' in settings && settings.format === 'mp4';
  if (settings.width === project.width && settings.height === project.height && (!movie || !request.rgbaAttemptId)) return undefined;
  const opaqueImages = preference !== '1' && !('format' in settings) && !settings.transparent;
  if (!movie && !opaqueImages && (request.cameraMode !== 'static' || shot.camera || shot.dialogues.length ||
      shot.layers.some(layer => layer.source.kind !== 'asset'))) return undefined;
  const { width, height, fit, transparent, background } = settings;
  const { x, y, width: fittedWidth, height: fittedHeight, scale } =
    fitExportRectangle(project.width, project.height, width, height, fit, settings.cropPosition);
  // Start with conventional, full-frame downscales. Explicit opt-in keeps
  // the existing image, letterbox and crop experiments available.
  if (preference !== '1' && ((opaqueImages ? scale < 1 / 3 : !movie || !request.rgbaAttemptId || scale < 0.5) ||
      fittedWidth !== width || fittedHeight !== height)) return undefined;
  // Whole-pixel clip and letterbox edges have deterministic placement.
  const aligned = (n: number) => Math.abs(n - Math.round(n)) < 1e-7;
  if (scale > 1 || ![x, y, fittedWidth, fittedHeight].every(aligned)) return undefined;
  const bitmaps = new Set(request.media.filter(({ mimeType }) => mimeType === 'image/png' || mimeType === 'image/jpeg')
    .map(({ assetId }) => assetId));
  if (!supportsBitmapProjection(project, shot, bitmaps) || shot.layers.some(({ source }) =>
    source.kind === 'asset' && !bitmaps.has(source.assetId))) return undefined;
  return { width, height, x: Math.round(x), y: Math.round(y), scale, fill: transparent ? null : background ?? 'black' };
}
