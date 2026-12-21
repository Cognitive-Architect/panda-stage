import { multiplyAffineMatrices, type AffineMatrix2D } from '../../shared/affine-matrix';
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

/** Separating axes of an affine rectangular image and the viewport.
 * Keep the previous one-pixel safety margin and do not infer a result from
 * a degenerate or nonfinite projection. */
function disjointFromViewport(matrix: AffineMatrix2D, width: number, height: number,
  viewportWidth: number, viewportHeight: number) {
  const { a, b, c, d, tx, ty } = matrix;
  if (![a, b, c, d, tx, ty].every(Number.isFinite) || Math.abs(a * d - b * c) < 1e-12) return false;
  const deltaX = tx - viewportWidth / 2, deltaY = ty - viewportHeight / 2;
  return ([[1, 0], [0, 1], [-b, a], [-d, c]] as const).some(([nx, ny]) => {
    const imageRadius = (width * Math.abs(a * nx + b * ny) + height * Math.abs(c * nx + d * ny)) / 2;
    const frameRadius = (viewportWidth / 2 + 1) * Math.abs(nx) + (viewportHeight / 2 + 1) * Math.abs(ny);
    return Math.abs(deltaX * nx + deltaY * ny) > imageRadius + frameRadius;
  });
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
    return disjointFromViewport(projected, asset.width, asset.height, project.width, project.height);
  });
}
