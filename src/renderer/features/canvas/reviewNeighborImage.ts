import type { Project, Shot } from '../../../domain';
import { resolveVisualWorldMatrix } from '../../../domain/layout/layerAlignDistribute';
import { resolveLayerVisualParts, visualPartRenderTransform, visualHeadGroupRenderTransform } from '../../../domain/selectors/visualParts';
import { prepareShotCamera, resolveLayerCameraTransform } from '../../../domain/shot-camera';
import { konvaTransformToMatrix } from '../../../domain/services/StagePickService';
import { multiplyAffineMatrices } from '../../../shared/affine-matrix';
import type { DialogueSilence } from '../../../shared/dialogue-silence';
import { evaluateEditorCanvasShot } from './editorTemporalCanvasModel';

/** Editor-only image overlay using the same formal frame and affine basis as the stage. */
export function reviewNeighborImage(project: Project, shot: Shot, layerId: string, partId: string | undefined,
  timeMs: number, camera: boolean, dialogueSilence?: DialogueSilence) {
  const authored = shot.layers.find(layer => layer.id === layerId);
  if (!authored || (!partId && authored.source.kind !== 'asset') || authored.pinWarp || authored.effectStack?.length || authored.visualEffects ||
    authored.maskTargets?.length || shot.layers.some(layer => layer.maskTargets?.includes(layerId))) return undefined;
  const evaluated = evaluateEditorCanvasShot(project, shot, timeMs, undefined, dialogueSilence, camera).layers.find(layer => layer.id === layerId);
  if (!evaluated?.visible || evaluated.opacity <= 0 || evaluated.parentSpaceUnavailable || evaluated.parentAttachmentFallback) return undefined;
  const visual = resolveLayerVisualParts(project, shot, evaluated, timeMs);
  const part = partId ? visual.parts.find(row => row.source.kind === 'adaptive-part' && row.source.characterPartId === partId)
    : visual.parts.length === 1 ? visual.parts[0] : undefined;
  if (!part?.assetId || part.visible === false || (part.opacity ?? 1) <= 0 || part.flaGraphic || part.bitmapSkin || part.vectorSkin || part.nestedGroup ||
    part.localRect.width <= 0 || part.localRect.height <= 0) return undefined;
  let local = konvaTransformToMatrix(visualPartRenderTransform(part));
  if (visual.headGroup?.partIds.includes(part.partId)) local = multiplyAffineMatrices(konvaTransformToMatrix(visualHeadGroupRenderTransform(visual.headGroup)), local);
  let matrix = multiplyAffineMatrices(resolveVisualWorldMatrix(evaluated, visual), local);
  if (camera) {
    const view = prepareShotCamera(project, shot, 'speaker-focus')(timeMs);
    const projection = resolveLayerCameraTransform(evaluated, view, project.width, project.height);
    if (!view || !projection) return undefined;
    matrix = multiplyAffineMatrices(konvaTransformToMatrix(projection), matrix);
  }
  if (!Object.values(matrix).every(Number.isFinite)) return undefined;
  return { assetId: part.assetId, width: part.localRect.width, height: part.localRect.height, matrix,
    opacity: evaluated.opacity * (part.opacity ?? 1), timeMs };
}
