import { createHash } from 'node:crypto';
import { evaluateShotAtTime } from '../../domain/evaluate-shot-at-time';
import { resolveVisualWorldMatrix } from '../../domain/layout/layerAlignDistribute';
import type { Project, Shot } from '../../domain/models';
import { resolveLayerVisualParts } from '../../domain/selectors/visualParts';
import { compareCameraDrawingLayers, prepareShotCamera, resolveLayerCameraTransform } from '../../domain/shot-camera';
import { konvaTransformToMatrix } from '../../domain/services/StagePickService';
import { multiplyAffineMatrices, projectAffinePoint } from '../../shared/affine-matrix';
import type { RehearsalObservationAudit, RehearsalPerformanceReview } from '../../shared/rehearsal-observation-audit';
import type { ExportPreparationMediaReader } from '../services/ExportPreparationService';
import { decodeRgbaPng, type RgbaImage } from '../services/sprite-sheet-atlas';

type Eye = NonNullable<RehearsalPerformanceReview['eye']>;
type Rule = NonNullable<RehearsalObservationAudit['eyeOcclusion']>;
type Raster = RgbaImage & { x: number; y: number };
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** A narrow proof, not a general compositing implementation. Two native rigid,
 * integer-aligned 1:1 PNGs, explicit front order, opaque subject, no other
 * drawables/effects. The retained actual composed pixel must agree with the
 * identifiable source pixel. Translucency and matching colors stay unknown. */
export async function readRigidOcclusionContour(root: string, media: ExportPreparationMediaReader,
  project: Project, shot: Shot, timeMs: number, frame: number, rule: Rule, bytes: Uint8Array,
  cameraMode: 'static' | 'speaker-focus'): Promise<NonNullable<Eye['contourSamples']>[number] | undefined> {
  const region = rule.eyeRegion;
  if (rule.eyeRegionSpace === 'subject-head' || ![region.x, region.y, region.width, region.height].every(Number.isSafeInteger) ||
      region.x < 0 || region.y < 0 || region.x + region.width > project.width || region.y + region.height > project.height ||
      region.width * region.height > 262_144 || project.width * project.height > 4_194_304 ||
      shot.sharedSceneLink || shot.dialogues.length || shot.timelineEvents.length || shot.layers.length !== 2 ||
      project.editorialSequences?.find(seq => seq.id === project.activeEditorialSequenceId)?.subtitleCues?.length) return;
  try {
    const actual = decodeRgbaPng(bytes, 4_194_304);
    if (actual.width !== project.width || actual.height !== project.height) return;
    const layers = evaluateShotAtTime(shot, timeMs, project).layers;
    const subject = layers.find(layer => layer.id === rule.subjectLayerId);
    const occluder = layers.find(layer => layer.id === rule.occluderLayerId);
    if (!subject || !occluder || compareCameraDrawingLayers(occluder, subject) <= 0) return;
    const camera = prepareShotCamera(project, shot, cameraMode)(timeMs);
    async function read(layer: typeof subject): Promise<Raster | undefined> {
      if (!layer || !layer.visible || layer.opacity !== 1 || layer.parentSpace || layer.parentSpaceUnavailable ||
          layer.parentAttachmentFallback || layer.adjustments?.length) return;
      const authored = shot.layers.find(row => row.id === layer.id);
      if (!authored || authored.source.kind !== 'asset' || authored.pinWarp || authored.particleEmitter ||
          authored.visualEffects || authored.effectStack?.length || authored.maskTargets || authored.adjustment) return;
      const visual = resolveLayerVisualParts(project, shot, layer, timeMs, undefined, { omitTemporalEffects: true });
      const part = visual.parts[0], cameraTransform = resolveLayerCameraTransform(layer, camera, project.width, project.height);
      if (visual.kind !== 'ordinary-image' || visual.parts.length !== 1 || !part?.assetId || !cameraTransform ||
          visual.headGroup || visual.history?.length || visual.adjustedEffects?.length || visual.explicitCompositionCrop ||
          part.imageTransform || part.rotationDeg || part.flipX || part.opacity !== undefined && part.opacity !== 1 ||
          part.visible === false || part.flaGraphic || part.bitmapSkin || part.vectorSkin || part.nestedGroup ||
          part.particleBatch || part.compositionClips?.length) return;
      const asset = project.assets.find(row => row.id === part.assetId);
      if (asset?.kind !== 'image' || asset.mimeType !== 'image/png' || !asset.sha256 ||
          asset.width * asset.height > 4_194_304 || part.localRect.width !== asset.width || part.localRect.height !== asset.height ||
          await media.getByteLength(root, asset) > 8 * 1024 * 1024) return;
      const matrix = multiplyAffineMatrices(konvaTransformToMatrix(cameraTransform), resolveVisualWorldMatrix(layer, visual));
      const origin = projectAffinePoint(matrix, part.localRect);
      if (matrix.a !== 1 || matrix.b !== 0 || matrix.c !== 0 || matrix.d !== 1 ||
          !Number.isSafeInteger(origin.x) || !Number.isSafeInteger(origin.y)) return;
      const read = await media.read(root, project, asset);
      if (read.bytes.length > 8 * 1024 * 1024 || read.mimeType !== asset.mimeType || sha(read.bytes) !== asset.sha256 || ![4, 6].includes(read.bytes[25]!)) return;
      const image = decodeRgbaPng(read.bytes, 4_194_304);
      if (image.width !== asset.width || image.height !== asset.height) return;
      return { ...image, ...origin };
    }
    const back = await read(subject), front = await read(occluder);
    if (!back || !front) return;
    const pixel = (image: Raster, x: number, y: number) => {
      const u = x - image.x, v = y - image.y;
      return u >= 0 && v >= 0 && u < image.width && v < image.height
        ? image.data.subarray((v * image.width + u) * 4, (v * image.width + u) * 4 + 4) : undefined;
    };
    const matches = (a: Uint8Array, b: Uint8Array) => a.every((v, i) => v === b[i]);
    let coveredPixels = 0, exposedPixels = 0, unknownPixels = 0;
    for (let y = region.y; y < region.y + region.height; y++) for (let x = region.x; x < region.x + region.width; x++) {
      const subjectPixel = pixel(back, x, y), cover = pixel(front, x, y);
      const offset = (y * actual.width + x) * 4, drawn = actual.data.subarray(offset, offset + 4);
      if (subjectPixel?.[3] !== 255) unknownPixels++;
      else if (!cover?.[3] && matches(subjectPixel, drawn)) exposedPixels++;
      else if (cover?.[3] === 255 && !matches(cover, subjectPixel) && matches(cover, drawn)) coveredPixels++;
      else unknownPixels++;
    }
    return { frame, timeMs, region, pngSha256: sha(bytes), coveredPixels, exposedPixels, unknownPixels };
  } catch { return; }
}
