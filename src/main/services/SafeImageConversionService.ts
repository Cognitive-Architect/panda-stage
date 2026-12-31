import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import path from 'node:path';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { resolveMediaToolPaths } from './production-resources';
import { validatePngEncodedImage } from './PngThumbnailValidator';
import { SelectedSourceChangedError } from './selected-source-version';
import { CANVAS_IMAGE_MAX_BYTES } from '../../shared/asset-canvas-image-api';
import { SPRITE_SHEET_MAX_PIXELS } from '../../shared/export-types';

const execFileAsync = promisify(execFile);
const incompletePng = /\[png [^\]]+\]\s*\d+ bytes left/iu;

export const MAX_SAFE_CONVERTED_IMAGE_DIM = 4096 as const;
const MAX_SVG_BYTES = 10 * 1024 * 1024;

export interface SafeSvgValidationResult {
  readonly safe: true;
  readonly sanitizedSvg: string;
  readonly width: number;
  readonly height: number;
}

export class UnsafeImageConversionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'UnsafeImageConversionError';
  }
}

/**
 * Inspects RIFF/WEBP header bytes (VP8, VP8L, VP8X) without decoding the full bitmap.
 */
export function inspectWebpDimensions(buffer: Buffer): { width: number; height: number } {
  if (
    buffer.length < 30 ||
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    throw new Error('Invalid RIFF/WEBP signature.');
  }
  const chunkId = buffer.toString('ascii', 12, 16);
  if (chunkId === 'VP8X' && buffer.length >= 30) {
    const width = 1 + (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16));
    const height = 1 + (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16));
    if (width > 0 && height > 0) return { width, height };
  }
  if (chunkId === 'VP8L' && buffer.length >= 25 && buffer[20] === 0x2f) {
    const bits = buffer.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    if (width > 0 && height > 0) return { width, height };
  }
  if (chunkId === 'VP8 ' && buffer.length >= 30) {
    if (buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
      const width = buffer.readUInt16LE(26) & 0x3fff;
      const height = buffer.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    }
  }
  throw new Error('Unrecognized or truncated WebP bitstream header.');
}

/** VP8X advertises animation independently of the file extension. */
export function webpAnimationFlag(buffer: Buffer): boolean {
  return buffer.length >= 30 && buffer.toString('ascii', 12, 16) === 'VP8X' &&
    Boolean(buffer[20]! & 2);
}

// Validate the complete RIFF before sending it to a still-image decoder.
// A malformed or animated container must never become a single imported frame.
function assertStaticWebpContainer(bytes: Buffer): void {
  if (webpAnimationFlag(bytes)) throw new UnsafeImageConversionError('Use the animated-image import path for WebP motion.');
  if (bytes.readUInt32LE(4) !== bytes.length - 8) throw new UnsafeImageConversionError('Truncated or invalid WebP container.');
  let imageChunks = 0;
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) throw new UnsafeImageConversionError('Truncated WebP chunk.');
    const kind = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + size + size % 2;
    if (end > bytes.length) throw new UnsafeImageConversionError('Truncated WebP chunk.');
    if (kind === 'ANIM' || kind === 'ANMF') throw new UnsafeImageConversionError('Use the animated-image import path for WebP motion.');
    if (kind === 'VP8 ' || kind === 'VP8L') imageChunks++;
    offset = end;
  }
  if (imageChunks !== 1) throw new UnsafeImageConversionError('WebP still image must contain exactly one image.');
}

/**
 * Strictly validates an untrusted SVG before local rasterization (V2.01 / Q19–Q20).
 * Rejects scripts, event handlers, foreignObject, XXE entities, and external resource URLs.
 */
export function sanitizeAndValidateSvg(rawSvg: string): SafeSvgValidationResult {
  if (Buffer.byteLength(rawSvg, 'utf8') > MAX_SVG_BYTES) {
    throw new UnsafeImageConversionError('SVG file exceeds the 10 MiB safety limit.');
  }
  if (!/<svg[\s>]/iu.test(rawSvg)) {
    throw new UnsafeImageConversionError('File does not contain a root <svg> element.');
  }
  const forbiddenPatterns: readonly [RegExp, string][] = [
    [/<!\s*entity\b/iu, 'SVG DOCTYPE ENTITY declarations are not permitted.'],
    [/<\s*script\b/iu, 'SVG <script> elements are not permitted.'],
    [/<\s*foreignObject\b/iu, 'SVG <foreignObject> elements are not permitted.'],
    [/<\s*(?:iframe|embed|object|applet|audio|video)\b/iu, 'SVG embedded active content elements are not permitted.'],
    [/\bon[a-z]{2,32}\s*=/iu, 'SVG inline event handlers (on*=) are not permitted.'],
    [/javascript\s*:/iu, 'SVG javascript: URIs are not permitted.'],
    [/data\s*:\s*(?:text\/html|application\/javascript|text\/javascript)/iu, 'Unsafe SVG data: URI is not permitted.'],
    [/(?:href|src)\s*=\s*["']\s*(?:https?:|file:|ftp:|\/\/)/iu, 'External network or file references inside SVG are not permitted.'],
    [/url\s*\(\s*["']?\s*(?:https?:|file:|ftp:|\/\/)/iu, 'External CSS url() references inside SVG are not permitted.'],
    [/@import\b/iu, 'CSS @import inside SVG is not permitted.'],
  ];
  for (const [pattern, message] of forbiddenPatterns) {
    if (pattern.test(rawSvg)) {
      throw new UnsafeImageConversionError(message);
    }
  }

  const svgOpenTagMatch = rawSvg.match(/<svg\b[^>]*>/iu);
  if (!svgOpenTagMatch) {
    throw new UnsafeImageConversionError('Malformed <svg> root tag.');
  }
  const openTag = svgOpenTagMatch[0];
  const parseLen = (attr: string): number | null => {
    const m = openTag.match(new RegExp(`\\b${attr}\\s*=\\s*["']\\s*([0-9.]+)(?:px)?\\s*["']`, 'iu'));
    if (!m) return null;
    const v = Number.parseFloat(m[1]!);
    return Number.isFinite(v) && v > 0 ? v : null;
  };
  let width = parseLen('width');
  let height = parseLen('height');
  const vbMatch = openTag.match(/\bviewBox\s*=\s*["']\s*[-0-9.]+\s+[-0-9.]+\s+([0-9.]+)\s+([0-9.]+)\s*["']/iu);
  if (vbMatch) {
    const vbW = Number.parseFloat(vbMatch[1]!);
    const vbH = Number.parseFloat(vbMatch[2]!);
    if (!width && Number.isFinite(vbW) && vbW > 0) width = vbW;
    if (!height && Number.isFinite(vbH) && vbH > 0) height = vbH;
  }
  const finalWidth = Math.min(MAX_SAFE_CONVERTED_IMAGE_DIM, Math.max(1, Math.round(width ?? 512)));
  const finalHeight = Math.min(MAX_SAFE_CONVERTED_IMAGE_DIM, Math.max(1, Math.round(height ?? 512)));

  return {
    safe: true,
    sanitizedSvg: rawSvg,
    width: finalWidth,
    height: finalHeight,
  };
}

let ready: Promise<void> | undefined;

// No network or filesystem resolver is provided to the SVG engine. Only the
// host's fallback font is supplied, and only when the drawing contains text.
async function localSvgFont(svg: string) {
  if (!/<text\b/iu.test(svg)) return { loadSystemFonts: false };
  const windows = process.platform === 'win32';
  const file = windows ? path.join(process.env.SystemRoot ?? 'C:/Windows', 'Fonts', 'msyh.ttc')
    : '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
  const font = await readFile(file).catch(() => undefined);
  const family = windows ? 'Microsoft YaHei' : 'DejaVu Sans';
  return font ? { fontBuffers: [font], defaultFontFamily: family, sansSerifFamily: family } : { loadSystemFonts: false };
}

export async function renderSvgPng(sourcePath: string, outputPath: string, maxEdge: number, signal?: AbortSignal) {
  const { sanitizedSvg, width, height } = sanitizeAndValidateSvg(await readFile(sourcePath, { encoding: 'utf8', signal }));
  // Some older exports omit the default namespace. Keep the original bytes untouched.
  const svg = sanitizedSvg.replace(/<svg\b[^>]*>/iu, root => /\sxmlns\s*=/iu.test(root)
    ? root : root.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"'));
  ready ??= readFile(require.resolve('@resvg/resvg-wasm/index_bg.wasm')).then(bytes => initWasm(new Uint8Array(bytes)));
  await ready;
  const font = await localSvgFont(svg);
  signal?.throwIfAborted();
  const edge = Math.min(maxEdge, Math.max(width, height), MAX_SAFE_CONVERTED_IMAGE_DIM);
  const drawing = new Resvg(svg, {
    font, fitTo: { mode: width >= height ? 'width' : 'height', value: edge },
  });
  try {
    const ratio = width >= height ? drawing.height / drawing.width : drawing.width / drawing.height;
    if (!Number.isFinite(ratio) || ratio * edge > MAX_SAFE_CONVERTED_IMAGE_DIM + 1) {
      throw new UnsafeImageConversionError('SVG viewport dimensions exceed the supported range.');
    }
    const image = drawing.render();
    try {
      await writeFile(outputPath, image.asPng(), { signal });
      return { width: image.width, height: image.height };
    } finally { image.free(); }
  } finally { drawing.free(); }
}

/**
 * Verify an inspected still raster can produce pixels without changing its bytes.
 * The caller owns the staging file and validates its version across the decode.
 */
export async function verifyStillRasterImage(sourcePath: string, width: number, height: number): Promise<void> {
  const electron = process.versions.electron ? await import('electron') : undefined;
  // Avoid a second process on the normal Electron path. Very large images
  // use the existing independent media process rather than allocating them
  // synchronously in Main. This is a routing choice, not a format limit.
  const png = path.extname(sourcePath).toLowerCase() === '.png';
  if ((electron?.nativeImage || png) && width * height <= SPRITE_SHEET_MAX_PIXELS && (await stat(sourcePath)).size <= CANVAS_IMAGE_MAX_BYTES) {
    const bytes = await readFile(sourcePath);
    const image = electron?.nativeImage?.createFromBuffer(bytes);
    const size = image ? image.getSize() : validatePngEncodedImage(bytes, { maxWidth: width, maxHeight: height });
    if (!image?.isEmpty() && size?.width === width && size.height === height) return;
    // FFmpeg can emit pixels for a truncated PNG which the export renderer rejects.
    if (png) throw new UnsafeImageConversionError('The PNG cannot be decoded for export.');
  }
  const { ffmpegPath } = resolveMediaToolPaths({
    isPackaged: Boolean(electron?.app?.isPackaged), resourcesPath: process.resourcesPath ?? '',
  });
  try {
    // Decode one actual frame, including its compressed pixels. A successful
    // probe of the file header or an empty output is not evidence of a frame.
    const { stderr } = await execFileAsync(ffmpegPath, ['-v', 'error', '-xerror', '-nostdin', '-f', 'image2', '-pattern_type', 'none',
      '-i', sourcePath, '-frames:v', '1', '-abort_on', 'empty_output', '-f', 'null', '-'], { timeout: 15_000, windowsHide: true });
    if (png && incompletePng.test(stderr)) throw new UnsafeImageConversionError('Incomplete PNG stream.');
  } catch (error) {
    const failure = error as { code?: unknown; killed?: boolean; signal?: string; stderr?: string };
    if (typeof failure.code === 'number' && !failure.killed && !failure.signal &&
        (incompletePng.test(failure.stderr ?? '') ||
          /invalid data|error while decoding|decoding error|chunk too big|(?:missing|invalid) .*?(?:jpeg|png)|(?:output file is empty)|no packets|could not find codec parameters/iu.test(failure.stderr ?? '')) &&
        !/permission denied|access is denied|no such file|i\/o error|cannot allocate memory/iu.test(failure.stderr ?? '')) {
      throw new UnsafeImageConversionError('The inspected raster does not contain a decodable image.', { cause: error });
    }
    throw error;
  }
}

/**
 * Converts a validated WebP or safe SVG source file into a trusted derived PNG file.
 * Does not modify the original file.
 */
export async function convertImageToDerivedPng(
  sourcePath: string,
  format: 'webp' | 'svg',
  outputPath: string,
  expectedWebpSha256?: string,
): Promise<{ width: number; height: number }> {
  if (format === 'svg') return renderSvgPng(sourcePath, outputPath, MAX_SAFE_CONVERTED_IMAGE_DIM);

  // WebP -> PNG
  const rawBytes = await readFile(sourcePath);
  if (expectedWebpSha256 && createHash('sha256').update(rawBytes).digest('hex') !== expectedWebpSha256) {
    throw new SelectedSourceChangedError();
  }
  const dims = inspectWebpDimensions(rawBytes);
  assertStaticWebpContainer(rawBytes);
  if (dims.width > MAX_SAFE_CONVERTED_IMAGE_DIM || dims.height > MAX_SAFE_CONVERTED_IMAGE_DIM) {
    throw new UnsafeImageConversionError(`WebP dimensions exceed ${MAX_SAFE_CONVERTED_IMAGE_DIM}px safety limit.`);
  }
  try {
    const electron = process.versions.electron ? await import('electron') : undefined;
    if (electron?.nativeImage) {
      const img = electron.nativeImage.createFromBuffer(rawBytes);
      if (!img.isEmpty()) {
        const pngBuf = img.toPNG();
        const size = img.getSize();
        if (pngBuf.length > 24 && size.width === dims.width && size.height === dims.height) {
          await writeFile(outputPath, pngBuf);
          return dims;
        }
      }
    }
  } catch {
    // Fallback to bundled FFmpeg
  }
  let isPackaged: boolean;
  try {
    const electron = process.versions.electron ? await import('electron') : undefined;
    isPackaged = Boolean(electron?.app?.isPackaged);
  } catch {
    isPackaged = false;
  }
  const { ffmpegPath } = resolveMediaToolPaths({
    isPackaged,
    resourcesPath: process.resourcesPath ?? '',
  });
  // The independent process must decode the very bytes checked above. Do not
  // reopen a mutable original (including a mislabeled image) by its path.
  const scratch = await mkdtemp(path.join(path.dirname(outputPath), '.panda-webp-'));
  try {
    const input = path.join(scratch, 'source.webp');
    await writeFile(input, rawBytes, { flag: 'wx' });
    await execFileAsync(ffmpegPath, ['-v', 'error', '-xerror', '-nostdin', '-y', '-i', input,
      '-frames:v', '1', outputPath], { timeout: 15_000 });
    return dims;
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}
