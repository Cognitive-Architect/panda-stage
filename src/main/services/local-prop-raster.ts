import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { ImageAsset } from '../../domain';
import type { CompositionCrop } from '../../domain/models/compositionCrop';
import { LOCAL_PROP_PIXEL_LIMIT } from '../../domain/services/LocalPropService';
import { decodePngBufferToRgba, encodeRgbaToPngBuffer } from './autorig/RgbaImageCodec';
import { resolveProjectAssetPath } from './project-asset-path';

const MAX_PNG_BYTES = 64 * 1024 * 1024;

export async function readLocalPropPng(root: string, source: ImageAsset) {
  if (source.mimeType !== 'image/png' || !source.sha256 || source.width * source.height > LOCAL_PROP_PIXEL_LIMIT)
    throw new Error('本地像素拆件只支持适合处理的 PNG；其余图片可选已有透明道具和清洁底图。');
  const file = await resolveProjectAssetPath(root, source.relativePath);
  if (!file) throw new Error('背景原件不在工程中。');
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 24 || stat.size > MAX_PNG_BYTES) throw new Error('原图大小超出本地像素拆件范围。');
    const bytes = Buffer.alloc(stat.size + 1);
    // A referenced file may change while open. Bound the read and hash the
    // very bytes we decode, not a later/earlier lookup of the same pathname.
    let total = 0;
    while (total < bytes.length) {
      const { bytesRead } = await handle.read(bytes, total, bytes.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const content = bytes.subarray(0, total);
    if (total !== stat.size || content.readUInt32BE(16) !== source.width || content.readUInt32BE(20) !== source.height ||
      createHash('sha256').update(content).digest('hex') !== source.sha256) throw new Error('原图字节已变，未执行拆件。');
    return decodePngBufferToRgba(content);
  } finally { await handle.close(); }
}

function colorValues(color: string) {
  return [1, 3, 5].map(index => Number.parseInt(color.slice(index, index + 2), 16)) as [number, number, number];
}

export function paintLocalPropPlaceholder(crop: Pick<CompositionCrop, 'width' | 'height'>, color: string) {
  const { width, height } = crop;
  if (width * height > LOCAL_PROP_PIXEL_LIMIT) throw new Error('占位尺寸超出像素上限。');
  const pixels = new Uint8ClampedArray(width * height * 4);
  const fill = [...colorValues(color), 255];
  for (let i = 0; i < pixels.length; i += 4) pixels.set(fill, i);
  return encodeRgbaToPngBuffer({ width, height, data: pixels });
}

export function cropLocalPropPng(original: Awaited<ReturnType<typeof readLocalPropPng>>, crop: CompositionCrop) {
  const data = new Uint8ClampedArray(crop.width * crop.height * 4);
  for (let y = 0; y < crop.height; y++) {
    const first = ((crop.y + y) * original.width + crop.x) * 4;
    data.set(original.data.subarray(first, first + crop.width * 4), y * crop.width * 4);
  }
  return encodeRgbaToPngBuffer({ width: crop.width, height: crop.height, data });
}

export function coverLocalPropHole(original: Awaited<ReturnType<typeof readLocalPropPng>>, crop: CompositionCrop, color: string) {
  const data = original.data.slice(), rgba = [...colorValues(color), 255];
  for (let y = crop.y; y < crop.y + crop.height; y++) {
    for (let x = crop.x; x < crop.x + crop.width; x++) data.set(rgba, (y * original.width + x) * 4);
  }
  return encodeRgbaToPngBuffer({ width: original.width, height: original.height, data });
}
