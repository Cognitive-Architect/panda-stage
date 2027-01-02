import { inflateSync } from 'node:zlib';
import { writeFlaArgb, writeFlaIndexed } from '../../shared/fla-bitmap-pixels';
import type { FlaBitmapMedia, FlaWorkerHydrateRequest } from '../../shared/fla-import-api';
import { FLA_IMPORT_LIMITS as limits } from '../../shared/fla-import-limits';
import { encodeRgbaToPngBuffer } from './autorig/RgbaImageCodec';
import { readSelectedFlaArchiveEntry, type FlaArchiveEntry } from './fla-import-preflight-service';

// Only complete Adobe streams here. The existing sandbox retains dictionary,
// truncated-stream recovery, rescaling and other image formats.
function joinedStream(data: Uint8Array, start: number): Uint8Array | undefined {
  if (start >= data.length) return;
  const stream = new Uint8Array(data.length - start);
  let used = 0;
  for (let pos = start; pos + 2 <= data.length;) {
    const length = data[pos]! | (data[pos + 1]! << 8);
    pos += 2;
    if (!length) return pos === data.length ? stream.subarray(0, used) : undefined;
    if (pos + length > data.length) return;
    stream.set(data.subarray(pos, pos + length), used);
    pos += length;
    used += length;
  }
}

export function decodeActorBitmap(compressed: Uint8Array, entry: FlaArchiveEntry,
  bitmap: FlaWorkerHydrateRequest['bitmap']): FlaBitmapMedia | undefined {
  const data = readSelectedFlaArchiveEntry(compressed, entry, limits.maxSingleEntryBytes);
  if (data.length < 26 || data[0] !== 3 || (data[1] !== 3 && data[1] !== 5)) return;
  const indexed = data[1] === 3;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const stride = view.getUint16(2, true);
  const width = view.getUint16(4, true);
  const height = view.getUint16(6, true);
  if (!width || !height || width > limits.maxImageWidth || height > limits.maxImageHeight ||
      width * height > limits.maxImagePixels || (bitmap.width && bitmap.width !== width) ||
      (bitmap.height && bitmap.height !== height) || (!indexed && data[25]! > 1) ||
      stride !== (indexed ? Math.ceil(width / 4) * 4 : width * 4)) return;
  const stream = indexed ? joinedStream(data, 28 + (data[25] || 256) * 4)
    : data[25] === 1 ? joinedStream(data, 26) : data.subarray(26);
  if (!stream || stream[0] !== 0x78) return;
  let pixels: Uint8Array;
  try {
    pixels = inflateSync(stream, { maxOutputLength: stride * height });
  } catch {
    return;
  }
  if (pixels.length !== stride * height) return;
  const rgba = new Uint8ClampedArray(width * height * 4);
  if (indexed) {
    if (!writeFlaIndexed(data, pixels, stride, width, height, rgba)) return;
  } else writeFlaArgb(pixels, rgba);
  let zeroAlphaPixels = 0;
  let partialAlphaPixels = 0;
  for (let i = 3; i < rgba.length; i += 4) {
    const alpha = rgba[i]!;
    if (alpha === 255) continue;
    if (alpha === 0) zeroAlphaPixels++;
    else partialAlphaPixels++;
    // Mirror the premultiplied Canvas backing store of the sandbox.
    for (let c = i - 3; c < i; c++) {
      rgba[c] = alpha ? Math.round(Math.round(rgba[c]! * alpha / 255) * 255 / alpha) : 0;
    }
  }
  const kind = zeroAlphaPixels === width * height ? 'transparent'
    : zeroAlphaPixels || partialAlphaPixels ? 'mixed' : 'opaque';
  const bytes = Uint8Array.from(encodeRgbaToPngBuffer({ width, height, data: rgba }));
  return { ...bitmap, width, height, payload: { mimeType: 'image/png', width, height, bytes,
    alpha: { kind, zeroAlphaPixels, partialAlphaPixels } } };
}
