import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { encodeRgbaToPngBuffer, type RgbaImageData } from './autorig/RgbaImageCodec';
import { resolveMediaToolPaths } from './production-resources';

const execFileAsync = promisify(execFile);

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

function parseHexColor(color: string): [number, number, number, number] {
  const trimmed = color.trim().toLowerCase();
  if (trimmed === 'none' || trimmed === 'transparent') return [0, 0, 0, 0];
  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0]! + hex[0]!, 16),
        parseInt(hex[1]! + hex[1]!, 16),
        parseInt(hex[2]! + hex[2]!, 16),
        255,
      ];
    }
    if (hex.length === 6) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
        255,
      ];
    }
  }
  const named: Record<string, [number, number, number, number]> = {
    black: [0, 0, 0, 255],
    white: [255, 255, 255, 255],
    red: [220, 48, 48, 255],
    green: [48, 180, 90, 255],
    blue: [60, 120, 230, 255],
    gray: [128, 128, 128, 255],
    grey: [128, 128, 128, 255],
    orange: [240, 150, 40, 255],
    yellow: [245, 220, 60, 255],
  };
  return named[trimmed] ?? [100, 120, 150, 255];
}

/**
 * Pure Node.js fallback rasterizer for basic SVG geometry (<rect>, <circle>, <ellipse>)
 * used only when running outside Electron (e.g. headless Vitest tests).
 */
function rasterizeBasicSvgFallback(svg: string, width: number, height: number): RgbaImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  const blendPixel = (x: number, y: number, r: number, g: number, b: number, a: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height || a <= 0) return;
    const i = (y * width + x) * 4;
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  };
  const attr = (tag: string, name: string): string | null => {
    const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'iu'));
    return m ? m[1]! : null;
  };
  for (const m of svg.matchAll(/<(rect|circle|ellipse)\b[^>]*>/giu)) {
    const tag = m[0];
    const kind = m[1]!.toLowerCase();
    const [r, g, b, a] = parseHexColor(attr(tag, 'fill') ?? '#6688aa');
    if (a === 0) continue;
    if (kind === 'rect') {
      const rx = Math.floor(Number(attr(tag, 'x') ?? 0));
      const ry = Math.floor(Number(attr(tag, 'y') ?? 0));
      const rw = Math.ceil(Number(attr(tag, 'width') ?? 0));
      const rh = Math.ceil(Number(attr(tag, 'height') ?? 0));
      for (let y = Math.max(0, ry); y < Math.min(height, ry + rh); y += 1) {
        for (let x = Math.max(0, rx); x < Math.min(width, rx + rw); x += 1) {
          blendPixel(x, y, r, g, b, a);
        }
      }
    } else {
      const cx = Number(attr(tag, 'cx') ?? 0);
      const cy = Number(attr(tag, 'cy') ?? 0);
      const radX = Number(attr(tag, kind === 'circle' ? 'r' : 'rx') ?? 0);
      const radY = Number(attr(tag, kind === 'circle' ? 'r' : 'ry') ?? 0);
      if (radX <= 0 || radY <= 0) continue;
      for (let y = Math.max(0, Math.floor(cy - radY)); y <= Math.min(height - 1, Math.ceil(cy + radY)); y += 1) {
        for (let x = Math.max(0, Math.floor(cx - radX)); x <= Math.min(width - 1, Math.ceil(cx + radX)); x += 1) {
          const nx = (x - cx) / radX;
          const ny = (y - cy) / radY;
          if (nx * nx + ny * ny <= 1) blendPixel(x, y, r, g, b, a);
        }
      }
    }
  }
  return { width, height, data };
}

/**
 * Converts a validated WebP or safe SVG source file into a trusted derived PNG file.
 * Does not modify the original file.
 */
export async function convertImageToDerivedPng(
  sourcePath: string,
  format: 'webp' | 'svg',
  outputPath: string,
): Promise<{ width: number; height: number }> {
  if (format === 'svg') {
    const rawSvg = await readFile(sourcePath, 'utf8');
    const validated = sanitizeAndValidateSvg(rawSvg);
    // In Node, the npm electron package resolves/downloads an executable;
    // nativeImage only exists in a running Electron runtime. Keep the existing
    // headless fallback without importing the installer.
    try {
      const electron = process.versions.electron ? await import('electron') : undefined;
      if (electron?.nativeImage) {
        const dataUrl = `data:image/svg+xml;base64,${Buffer.from(validated.sanitizedSvg, 'utf8').toString('base64')}`;
        const img = electron.nativeImage.createFromDataURL(dataUrl);
        if (!img.isEmpty()) {
          const resized = img.getSize().width !== validated.width || img.getSize().height !== validated.height
            ? img.resize({ width: validated.width, height: validated.height })
            : img;
          const pngBuf = resized.toPNG();
          if (pngBuf.length > 24) {
            await writeFile(outputPath, pngBuf);
            const size = resized.getSize();
            return { width: size.width, height: size.height };
          }
        }
      }
    } catch {
      // Fallback outside Electron
    }
    const raster = rasterizeBasicSvgFallback(validated.sanitizedSvg, validated.width, validated.height);
    await writeFile(outputPath, encodeRgbaToPngBuffer(raster));
    return { width: raster.width, height: raster.height };
  }

  // WebP -> PNG
  const rawBytes = await readFile(sourcePath);
  const dims = inspectWebpDimensions(rawBytes);
  if (dims.width > MAX_SAFE_CONVERTED_IMAGE_DIM || dims.height > MAX_SAFE_CONVERTED_IMAGE_DIM) {
    throw new UnsafeImageConversionError(`WebP dimensions exceed ${MAX_SAFE_CONVERTED_IMAGE_DIM}px safety limit.`);
  }
  try {
    const electron = process.versions.electron ? await import('electron') : undefined;
    if (electron?.nativeImage) {
      const img = electron.nativeImage.createFromBuffer(rawBytes);
      if (!img.isEmpty()) {
        const pngBuf = img.toPNG();
        if (pngBuf.length > 24) {
          await writeFile(outputPath, pngBuf);
          const size = img.getSize();
          return { width: size.width, height: size.height };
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
  await execFileAsync(ffmpegPath, ['-y', '-i', sourcePath, '-frames:v', '1', outputPath], { timeout: 15_000 });
  return dims;
}
