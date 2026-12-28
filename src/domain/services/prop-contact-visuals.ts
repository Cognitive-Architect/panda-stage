import { affineRectViewportRelation, multiplyAffineMatrices, type AffineMatrix2D } from '../../shared/affine-matrix';
import { isSpatialLayerEffect } from '../layer-effect-stack';
import { evaluatedLayerWorldMatrix, layerPoseMatrix } from '../layer-parent-space';
import { prepareShotCamera, resolveLayerCameraTransform } from '../shot-camera';
import { resolveExportFrameAuthoringTime } from '../timeline/frame-grid';
import type { EvaluatedLayer } from '../evaluate-shot-at-time';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { resolveLayerVisualParts } from '../selectors/visualParts';

/** Check actual authored Part visibility, not coverage by other pixels. */
export function hasVisibleMappedPalm(project: Project, shot: Shot, performer: EvaluatedLayer,
  partId: string, timeMs: number) {
  return resolveLayerVisualParts(project, shot, performer, timeMs, undefined,
    { collectCandidates: false, omitTemporalEffects: true }).parts.some(part =>
    'characterPartId' in part.source && part.source.characterPartId === partId &&
    part.visible !== false && (part.opacity ?? 1) > 0);
}

/** Only remove a prop from the proof when its entire drawn rectangle is
 * outside the formal viewport. Unknown/deformed or expanding effect bounds
 * still count. Project camera overrides, parents, rotation and depth matter. */
export function propCopyOutsideFrame(project: Project, shot: Shot, timeMs: number, row: EvaluatedLayer, outputFrame?: boolean) {
  const layer = shot.layers.find(item => item.id === row.id);
  const asset = project.assets.find(item => item.id === row.assetId);
  const legacy = row.visualEffects;
  if (layer?.source.kind !== 'asset' || asset?.kind !== 'image' || layer.particleEmitter ||
    row.parentSpaceUnavailable || row.parentAttachmentFallback || row.pinWarp ||
    (legacy && (legacy.blur > 0 || legacy.glow.radius > 0 || legacy.outline.radius > 0 || legacy.feather > 0)) ||
    row.effectStack?.some(isSpatialLayerEffect) ||
    row.adjustments?.some(pass => pass.effects.some(isSpatialLayerEffect))) return false;
  let rect = { x: -asset.width / 2, y: -asset.height / 2, width: asset.width, height: asset.height };
  let imageTransform: AffineMatrix2D | undefined;
  if (layer.source.artworkRegistration) {
    // Registered artwork is drawn in source-pixel space with the exact
    // affine from the native visual selector, not an ordinary centered box.
    try {
      const { parts } = resolveLayerVisualParts(project, shot, row, timeMs, undefined,
        { collectCandidates: false, omitTemporalEffects: true });
      const part = parts[0];
      if (parts.length !== 1 || !part?.imageTransform || part.assetId !== asset.id ||
          part.rotationDeg !== 0 || part.flipX) return false;
      rect = part.localRect;
      imageTransform = part.imageTransform;
    } catch { return false; } // Unknown bounds must not exclude a prop.
  }
  const cameraTime = outputFrame && (shot.camera?.mode === 'manual' || shot.camera?.mode === 'hybrid')
    ? resolveExportFrameAuthoringTime(timeMs, shot.durationMs) : timeMs;
  // Without an authored mode, the genuine export setting can request either
  // stock static or speaker focus. Do not grant an exemption in only one.
  const modes = shot.camera?.mode ? ['static'] as const : ['static', 'speaker-focus'] as const;
  const world = evaluatedLayerWorldMatrix(row);
  return modes.every(mode => {
    const camera = prepareShotCamera(project, shot, mode)(cameraTime);
    const projection = resolveLayerCameraTransform(row, camera, project.width, project.height);
    if (!projection) return true; // The native renderer clips this depth plane.
    const matrix = layerPoseMatrix({ x: projection.x, y: projection.y, scaleX: projection.scaleX,
      scaleY: projection.scaleY, rotationDeg: projection.rotation, flipX: false });
    const projected = multiplyAffineMatrices({
      ...matrix, tx: matrix.tx - matrix.a * projection.offsetX - matrix.c * projection.offsetY,
      ty: matrix.ty - matrix.b * projection.offsetX - matrix.d * projection.offsetY,
    }, world);
    // Preserve the original one-pixel margin and conservative unknown behavior.
    return affineRectViewportRelation(imageTransform ? multiplyAffineMatrices(projected, imageTransform) : projected, rect,
      project.width,project.height,1)==='outside';
  });
}
