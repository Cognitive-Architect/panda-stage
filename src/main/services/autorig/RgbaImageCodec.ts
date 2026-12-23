import { readFile, writeFile } from 'node:fs/promises';
import { deflateSync, inflateSync } from 'node:zlib';

export interface RgbaImageData {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Precomputed IEEE 802.3 CRC32 table for PNG chunks.
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC_TABLE[(c ^ buffer[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  data.copy(chunk, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  chunk.writeUInt32BE(crc, 8 + data.length);
  return chunk;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Pure Node.js RGBA -> PNG encoder (zero native dependencies).
 * Produces a valid 8-bit RGBA PNG accepted by Chromium, Konva, FFmpeg, and MediaInspectionService.
 */
export function encodeRgbaToPngBuffer(image: RgbaImageData): Buffer {
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error('Invalid RGBA image dimensions for PNG encoding.');
  }
  if (data.length !== width * height * 4) {
    throw new Error('RGBA buffer length does not match width * height * 4.');
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    const srcStart = y * stride;
    for (let i = 0; i < stride; i += 1) {
      raw[rowStart + 1 + i] = data[srcStart + i]!;
    }
  }
  const compressed = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Pure Node.js PNG -> RGBA decoder supporting 8-bit Gray, RGB, Indexed (PLTE+tRNS),
 * GrayAlpha, and RGBA non-interlaced PNGs with all 5 standard scanline filters.
 */
export function decodePngBufferToRgba(buffer: Buffer): RgbaImageData {
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Not a valid PNG buffer.');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatChunks: Buffer[] = [];

  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) break;
    const chunkData = buffer.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8]!;
      colorType = chunkData[9]!;
      interlace = chunkData[12]!;
    } else if (type === 'PLTE') {
      palette = Buffer.from(chunkData);
    } else if (type === 'tRNS') {
      trns = Buffer.from(chunkData);
    } else if (type === 'IDAT') {
      idatChunks.push(chunkData);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0) {
    throw new Error(`Unsupported PNG format (w=${width}, h=${height}, depth=${bitDepth}, interlace=${interlace}).`);
  }

  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (channels === 0) {
    throw new Error(`Unsupported PNG color type ${colorType}.`);
  }

  const bpp = channels;
  const stride = width * bpp;
  const inflated = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: (stride + 1) * height });
  if (inflated.length < (stride + 1) * height) {
    throw new Error('Truncated PNG IDAT payload.');
  }

  const reconstructed = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[y * (stride + 1)]!;
    const srcOffset = y * (stride + 1) + 1;
    const dstOffset = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const raw = inflated[srcOffset + x]!;
      const a = x >= bpp ? reconstructed[dstOffset + x - bpp]! : 0;
      const b = y > 0 ? reconstructed[dstOffset - stride + x]! : 0;
      const c = x >= bpp && y > 0 ? reconstructed[dstOffset - stride + x - bpp]! : 0;
      let val = raw;
      if (filter === 1) val = (raw + a) & 0xff;
      else if (filter === 2) val = (raw + b) & 0xff;
      else if (filter === 3) val = (raw + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) val = (raw + paethPredictor(a, b, c)) & 0xff;
      reconstructed[dstOffset + x] = val;
    }
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const o = i * 4;
    if (colorType === 6) {
      rgba[o] = reconstructed[o]!;
      rgba[o + 1] = reconstructed[o + 1]!;
      rgba[o + 2] = reconstructed[o + 2]!;
      rgba[o + 3] = reconstructed[o + 3]!;
    } else if (colorType === 2) {
      const s = i * 3;
      rgba[o] = reconstructed[s]!;
      rgba[o + 1] = reconstructed[s + 1]!;
      rgba[o + 2] = reconstructed[s + 2]!;
      rgba[o + 3] = 255;
    } else if (colorType === 4) {
      const s = i * 2;
      const g = reconstructed[s]!;
      rgba[o] = g;
      rgba[o + 1] = g;
      rgba[o + 2] = g;
      rgba[o + 3] = reconstructed[s + 1]!;
    } else if (colorType === 0) {
      const g = reconstructed[i]!;
      rgba[o] = g;
      rgba[o + 1] = g;
      rgba[o + 2] = g;
      rgba[o + 3] = 255;
    } else if (colorType === 3 && palette) {
      const idx = reconstructed[i]!;
      rgba[o] = palette[idx * 3] ?? 0;
      rgba[o + 1] = palette[idx * 3 + 1] ?? 0;
      rgba[o + 2] = palette[idx * 3 + 2] ?? 0;
      rgba[o + 3] = trns && idx < trns.length ? trns[idx]! : 255;
    }
  }

  return { width, height, data: rgba };
}

/**
 * Decodes an image file (PNG, JPEG, WebP) to RGBA pixels.
 * Uses pure PNG decoding first, and falls back to Electron `nativeImage`
 * (for JPEG/WebP/interlaced PNG) when running inside Electron Main.
 */
export async function decodeImageFileToRgba(filePath: string): Promise<RgbaImageData> {
  const bytes = await readFile(filePath);
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    try {
      return decodePngBufferToRgba(bytes);
    } catch {
      // Fall through to Electron nativeImage for interlaced/16-bit PNGs
    }
  }
  try {
    const electron = process.versions.electron ? await import('electron') : undefined;
    if (electron?.nativeImage) {
      const img = electron.nativeImage.createFromBuffer(bytes);
      if (!img.isEmpty()) {
        const { width, height } = img.getSize();
        const bitmap = img.toBitmap(); // BGRA on Windows/Chromium
        const rgba = new Uint8ClampedArray(width * height * 4);
        for (let i = 0; i < width * height * 4; i += 4) {
          rgba[i] = bitmap[i + 2]!;
          rgba[i + 1] = bitmap[i + 1]!;
          rgba[i + 2] = bitmap[i]!;
          rgba[i + 3] = bitmap[i + 3]!;
        }
        return { width, height, data: rgba };
      }
    }
  } catch {
    // Outside Electron runtime
  }
  throw new Error(`Unable to decode image file to RGBA: ${filePath}`);
}

export async function writeRgbaToPngFile(filePath: string, image: RgbaImageData): Promise<void> {
  const png = encodeRgbaToPngBuffer(image);
  await writeFile(filePath, png);
}
