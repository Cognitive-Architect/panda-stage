import { createHash } from 'node:crypto';
import type { CompositionCrop } from '../../domain/models/compositionCrop';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { readImageSourceEvidence } from '../../domain/services/PartSourceEvidenceService';
import { resolveSupplementScope, supplementAlternatives, supplementStock, supplementPrompt, supplementPurpose } from '../../domain/services/SupplementScope';
import type { GenesisVisualPlanRequest } from '../../shared/genesis-visual-api';
import type { SupplementBrief, SupplementReview } from '../../shared/part-supplement-api';
import { encodeRgbaToPngBuffer, type RgbaImageData } from './autorig/RgbaImageCodec';
import { readLocalPropPng, type LocalPropPngPin } from './local-prop-raster';

export const inCrop = (pointX: number, pointY: number, crop: CompositionCrop) =>
  pointX >= crop.x && pointX < crop.x + crop.width && pointY >= crop.y && pointY < crop.y + crop.height;

export function supplementFit(crop: CompositionCrop, size = 1024) {
  const scale = size / Math.max(crop.width, crop.height);
  const width = Math.max(1, Math.round(crop.width * scale)), height = Math.max(1, Math.round(crop.height * scale));
  return { crop, size, content: { x: Math.floor((size - width) / 2), y: Math.floor((size - height) / 2), width, height } };
}

export function projectPixel(pixel: number, from: number, to: number) {
  return Math.min(to - 1, Math.floor((pixel + .5) * to / from));
}

/** Sample only inside the explicitly selected rectangle. No source file or ancillary chunks leave this boundary. */
export function prepareSupplementPixels(image: RgbaImageData, crop: CompositionCrop, protect?: CompositionCrop[], size = 1024) {
  const fit = supplementFit(crop, size), { content } = fit;
  const data = new Uint8ClampedArray(size * size * 4);
  const mask = protect && new Uint8ClampedArray(data.length).fill(255);
  let hasEditableArea = false;
  for (let y = 0; y < content.height; ++y) {
    const sy = crop.y + projectPixel(y, content.height, crop.height);
    for (let x = 0; x < content.width; ++x) {
      const sx = crop.x + projectPixel(x, content.width, crop.width);
      const dst = ((content.y + y) * size + content.x + x) * 4, src = (sy * image.width + sx) * 4;
      if (image.data[src + 3]) data.set(image.data.subarray(src, src + 4), dst);
      if (mask && !protect!.some(box => inCrop(sx, sy, box))) {
        mask.fill(0, dst, dst + 4);
        hasEditableArea = true;
      }
    }
  }
  if (mask && !hasEditableArea) throw new Error('可改区已被全部保护，请重新框选。');
  const encode = (pixels: Uint8ClampedArray) => encodeRgbaToPngBuffer({ width: size, height: size, data: pixels }).toString('base64');
  return { fit, png: encode(data), mask: mask && encode(mask) };
}

export async function reviewSupplement(request: GenesisVisualPlanRequest, brief: SupplementBrief) {
  const { project, projectRoot, openInstanceId, baseRevision } = request;
  if (request.edit.shotId !== brief.shotId) throw new Error('镜头与补件要求不一致。');
  const { target, references } = resolveSupplementScope(project, brief);
  const prompt = supplementPrompt(brief);
  const images: SupplementReview['images'] = [];
  const pins: LocalPropPngPin[] = [];
  let fit: SupplementReview['fit'], mask: string | undefined;
  const entries = target && brief.target.kind !== 'new' ? [{ asset: target, crop: brief.target.crop }, ...references] : [];
  for (const [index, { asset, crop }] of entries.entries()) {
    const image = await readLocalPropPng(projectRoot, asset, pin => pins.push(pin));
    const pixels = prepareSupplementPixels(image, crop, index === 0 ? brief.protect : undefined);
    if (index === 0) { fit = pixels.fit; mask = pixels.mask; }
    images.push({ kind: index === 0 ? 'target' : 'reference', png: pixels.png, sha256: asset.sha256!,
      use: readImageSourceEvidence(project, asset.id, 'project-use').status,
      external: readImageSourceEvidence(project, asset.id, 'external-distribution').status });
  }
  if (!(await Promise.all(pins.map(pin => pin.localNow()))).every(Boolean) || !pins.every(pin => pin.stillCurrent()))
    throw new Error('裁片或参考原件已变化，请重新核对。');
  const additions = [
    ...(brief.target.kind !== 'new' ? ['仅限“' + supplementPurpose[brief.purpose] + '”，同一裁片改作其他用途须另核许可'] : []),
    ...(brief.purpose === 'actor' ? ['整套造型需单独授权'] : []),
    ...brief.references.flatMap((ref, i) => ref.shotId === brief.shotId ? [] : ['参考 ' + (i + 1) + ' 跨镜，需另核许可']),
    ...(brief.target.kind === 'new' ? ['新画文字及用途需单独授权'] : []),
  ];
  const reviewId = createHash('sha256').update(stableReceiptJson({ projectId: project.id, openInstanceId, baseRevision,
    brief, prompt, images, fit, mask })).digest('hex');
  const review: SupplementReview = { called: false, reviewId, prompt, images, fit, mask, additions,
    alternatives: supplementAlternatives(project, target),
    ...(brief.target.kind === 'part' && target ? {stock:supplementStock(project,target)} : {}) };
  return { review, pins };
}
