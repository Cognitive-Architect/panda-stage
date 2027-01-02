import {
  detectForegroundPersons,
  extractForegroundMask,
  recognizeImageSkeleton,
  type ImageSkeletonRecognitionOptions,
  type RgbaImageLike,
} from '../../../domain/autorig-image-analysis';
import {
  splitCharacterImageIntoParts,
  regenerateSingleSplitPart,
  type AutoSplitOptions,
} from '../../../domain/autorig-part-split';
import { recomputePlannedBonesHierarchy } from '../../../domain/services/AutoRigPartPlanService';
import { generateBitmapSkinMesh } from '../../../domain/character-bitmap-skin';
import { createHash } from 'node:crypto';
import { decodeImageFileToRgba, decodePngBufferToRgba, encodeRgbaToPngBuffer } from './RgbaImageCodec';

function encodeSplitPartPreviewDataUrl(
  rgba: { readonly width: number; readonly height: number; readonly data: Uint8ClampedArray },
): string | undefined {
  const maxDim = 256;
  const { width, height, data } = rgba;
  if (width <= 0 || height <= 0) return undefined;
  let outW = width;
  let outH = height;
  let outData = data;
  if (width > maxDim || height > maxDim) {
    const scale = maxDim / Math.max(width, height);
    outW = Math.max(1, Math.round(width * scale));
    outH = Math.max(1, Math.round(height * scale));
    outData = new Uint8ClampedArray(outW * outH * 4);
    for (let y = 0; y < outH; y += 1) {
      const sy = Math.min(height - 1, Math.floor((y + 0.5) / scale));
      for (let x = 0; x < outW; x += 1) {
        const sx = Math.min(width - 1, Math.floor((x + 0.5) / scale));
        const si = (sy * width + sx) * 4;
        const di = (y * outW + x) * 4;
        outData[di] = data[si]!;
        outData[di + 1] = data[si + 1]!;
        outData[di + 2] = data[si + 2]!;
        outData[di + 3] = data[si + 3]!;
      }
    }
  }
  const png = encodeRgbaToPngBuffer({ width: outW, height: outH, data: outData });
  const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
  return dataUrl.length <= 524_288 ? dataUrl : undefined;
}

function withPreview(part: ReturnType<typeof regenerateSingleSplitPart>) {
  return { ...part, previewDataUrl: encodeSplitPartPreviewDataUrl(part.rgba) };
}

function split(...args: Parameters<typeof splitCharacterImageIntoParts>) {
  const result = splitCharacterImageIntoParts(...args);
  return { ...result, parts: result.parts.map(withPreview) };
}

// Node structured clone delivers Buffer views as Uint8Array.
const asBuffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export const compute = {
  async 'fla-bitmap'(...args: Parameters<typeof import('../fla-actor-bitmap').decodeActorBitmap>) {
    return (await import('../fla-actor-bitmap')).decodeActorBitmap(...args);
  },
  async 'fla-structure'(...args: Parameters<typeof import('../fla-single-pass-structure').parseActorArchive>) {
    return (await import('../fla-single-pass-structure')).parseActorArchive(...args);
  },
  async 'psd-import'(bytes: Uint8Array, layerPaths?: number[][]) {
    return (await import('./PsdRaster')).readLayeredPsd(asBuffer(bytes), layerPaths);
  },
  async 'psd-preview'(bytes: Uint8Array, layerImages: boolean) {
    return (await import('./PsdRaster')).renderPsdPreview(asBuffer(bytes), layerImages);
  },
  skin: generateBitmapSkinMesh,
  async 'image-skin'(source: string | Uint8Array, bones: Parameters<typeof generateBitmapSkinMesh>[3],
    options: Parameters<typeof generateBitmapSkinMesh>[4]) {
    const rgba = typeof source === 'string' ? await decodeImageFileToRgba(source) : decodePngBufferToRgba(asBuffer(source));
    return generateBitmapSkinMesh(extractForegroundMask(rgba).mask, rgba.width, rgba.height, bones, options);
  },
  async 'decode-and-roi'(absPath: string, options?: ImageSkeletonRecognitionOptions) {
    const rgba = await decodeImageFileToRgba(absPath);
    const extracted = extractForegroundMask(rgba, options);
    const roiPersons = detectForegroundPersons(extracted.mask, rgba.width, rgba.height).persons;
    const target = Math.max(0, Math.min(Math.max(0, roiPersons.length - 1), options?.personIndex ?? 0));
    return { rgba, selectedRoiBounds: roiPersons[target]?.bounds };
  },
  'recognize-and-split'(rgba: RgbaImageLike, options: ImageSkeletonRecognitionOptions & {
    includeSplitPreview?: boolean; splitOptions?: AutoSplitOptions;
  }) {
    const recognition = recognizeImageSkeleton(rgba, options);
    const plannedBones = recomputePlannedBonesHierarchy(recognition.bones);
    const splitResult = options.includeSplitPreview
      ? split(rgba, recognition.personMask, plannedBones, options.splitOptions) : undefined;
    return { recognition, plannedBones, splitResult };
  },
  split,
  regenerate(...args: Parameters<typeof regenerateSingleSplitPart>) {
    return withPreview(regenerateSingleSplitPart(...args));
  },
  encode(images: readonly RgbaImageLike[]) {
    return images.map(image => {
      const bytes = encodeRgbaToPngBuffer(image);
      return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
    });
  },
};
