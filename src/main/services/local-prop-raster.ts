import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { matchesSelectedSourceSync, selectedSourceVersion } from './selected-source-version';
import type { ImageAsset } from '../../domain';
import type { CompositionCrop } from '../../domain/models/compositionCrop';
import type { GapPatchEdit } from '../../domain/services/LocalGapPatchService';
import { LOCAL_PROP_PIXEL_LIMIT } from '../../domain/services/LocalPropService';
import { decodePngBufferToRgba, encodeRgbaToPngBuffer } from './autorig/RgbaImageCodec';
import { isInsideDirectory, resolveProjectAssetPath } from './project-asset-path';
import { queryWindowsFileAvailability } from './windows-volume';

const MAX_PNG_BYTES = 64 * 1024 * 1024;

export type LocalPropPngPin = { localNow(): Promise<boolean>; stillCurrent(): boolean };

/** Explicit gap source pin, never resolve/open an unavailable cloud leaf. */
async function localPinnedPath(root: string, source: ImageAsset) {
  const lexical = path.resolve(root, source.relativePath), assetsRoot = path.resolve(root, 'assets');
  if (!isInsideDirectory(assetsRoot, lexical)) throw new Error('原图不在工程素材目录中。');
  if (await queryWindowsFileAvailability(lexical) !== 'local')
    throw new Error('所选原图尚未确认在本机，请先找回原件。');
  const [owner, parent] = await Promise.all([realpath(assetsRoot), realpath(path.dirname(lexical))]);
  const file = path.join(parent, path.basename(lexical));
  if (!isInsideDirectory(owner, file)) throw new Error('原图不在工程素材目录中。');
  const localNow = async () => await queryWindowsFileAvailability(lexical) === 'local' &&
    (file === lexical || await queryWindowsFileAvailability(file) === 'local');
  if (!await localNow()) throw new Error('所选原图尚未确认在本机，请先找回原件。');
  const info = await lstat(lexical, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('原图登记已变化，请重新预演。');
  const version = selectedSourceVersion(info);
  const stillCurrent = () => matchesSelectedSourceSync(lexical, version, file);
  if (!stillCurrent()) throw new Error('原图登记已变化，请重新预演。');
  return { file, version, localNow, stillCurrent };
}

export async function readLocalPropPng(root: string, source: ImageAsset, pin?: (recheck: LocalPropPngPin) => void) {
  if (source.mimeType !== 'image/png' || !source.sha256 || source.width * source.height > LOCAL_PROP_PIXEL_LIMIT)
    throw new Error('本地像素拆件只支持适合处理的 PNG；其余图片可选已有透明道具和清洁底图。');
  const pinned = pin ? await localPinnedPath(root, source) : undefined;
  const file = pinned?.file ?? await resolveProjectAssetPath(root, source.relativePath);
  if (!file) throw new Error('背景原件不在工程中。');
  const handle = await open(file, pinned ? constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) : 'r');
  try {
    const stat = await handle.stat({ bigint: true });
    const size = Number(stat.size);
    if (pinned && (selectedSourceVersion(stat) !== pinned.version || !pinned.stillCurrent()))
      throw new Error('原图登记已变化，请重新预演。');
    if (!stat.isFile() || size < 24 || size > MAX_PNG_BYTES) throw new Error('原图大小超出本地像素拆件范围。');
    const bytes = Buffer.alloc(size + 1);
    // A referenced file may change while open. Bound the read and hash the
    // very bytes we decode, not a later/earlier lookup of the same pathname.
    let total = 0;
    while (total < bytes.length) {
      const { bytesRead } = await handle.read(bytes, total, bytes.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const content = bytes.subarray(0, total);
    if (total !== size || content.readUInt32BE(16) !== source.width || content.readUInt32BE(20) !== source.height ||
      createHash('sha256').update(content).digest('hex') !== source.sha256) throw new Error('原图字节已变，未执行拆件。');
    if (pin && pinned) {
      if (selectedSourceVersion(await handle.stat({ bigint: true })) !== pinned.version || !pinned.stillCurrent())
        throw new Error('原图登记已变化，请重新预演。');
      pin(pinned);
    }
    return decodePngBufferToRgba(content);
  } finally { await handle.close(); }
}

function colorValues(color: string) {
  return [1, 3, 5].map(index => Number.parseInt(color.slice(index, index + 2), 16)) as [number, number, number];
}

function finishCrop(data: Uint8ClampedArray, width: number, height: number, finish?: GapPatchEdit['finish']) {
  if (!finish) return encodeRgbaToPngBuffer({ width, height, data });
  const result = new Uint8ClampedArray(data.length);
  const mirrorX = finish.direction === 'mirror-x' || finish.direction === 'turn';
  const mirrorY = finish.direction === 'mirror-y' || finish.direction === 'turn';
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const source = ((mirrorY ? height - 1 - y : y) * width + (mirrorX ? width - 1 - x : x)) * 4;
    const i = (y * width + x) * 4;
    const distance = Math.min(x + 1, y + 1, width - x, height - y);
    result[i] = data[source]! + finish.red;
    result[i + 1] = data[source + 1]! + finish.green;
    result[i + 2] = data[source + 2]! + finish.blue;
    result[i + 3] = data[source + 3]! * Math.min(1, distance / (finish.feather + 1));
  }
  return encodeRgbaToPngBuffer({ width, height, data: result });
}

export function paintLocalPropPlaceholder(crop: Pick<CompositionCrop, 'width' | 'height'>, color: string, finish?: GapPatchEdit['finish']) {
  const { width, height } = crop;
  if (width * height > LOCAL_PROP_PIXEL_LIMIT) throw new Error('占位尺寸超出像素上限。');
  const pixels = new Uint8ClampedArray(width * height * 4);
  const fill = [...colorValues(color), 255];
  for (let i = 0; i < pixels.length; i += 4) pixels.set(fill, i);
  return finishCrop(pixels, width, height, finish);
}

export function cropLocalPropPng(original: Awaited<ReturnType<typeof readLocalPropPng>>, crop: CompositionCrop, finish?: GapPatchEdit['finish']) {
  const data = new Uint8ClampedArray(crop.width * crop.height * 4);
  for (let y = 0; y < crop.height; y++) {
    const first = ((crop.y + y) * original.width + crop.x) * 4;
    data.set(original.data.subarray(first, first + crop.width * 4), y * crop.width * 4);
  }
  return finishCrop(data, crop.width, crop.height, finish);
}

export function coverLocalPropHole(original: Awaited<ReturnType<typeof readLocalPropPng>>, crop: CompositionCrop, color: string) {
  const data = original.data.slice(), rgba = [...colorValues(color), 255];
  for (let y = crop.y; y < crop.y + crop.height; y++) {
    for (let x = crop.x; x < crop.x + crop.width; x++) data.set(rgba, (y * original.width + x) * 4);
  }
  return encodeRgbaToPngBuffer({ width: original.width, height: original.height, data });
}
