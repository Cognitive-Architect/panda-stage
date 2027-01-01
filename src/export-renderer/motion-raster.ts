import binary from './motion-raster.wasm?url&inline';

interface RasterExports {
  memory: WebAssembly.Memory;
  __heap_base: WebAssembly.Global;
  prepare(offset: number, size: number): number;
  draw(source: number, sourceWidth: number, sourceHeight: number, destination: number, stride: number,
    width: number, height: number, x: number, y: number, dx: number, dy: number, background: number): void;
}

export const MOTION_RASTER_BYTES = 20 * 1024 * 1024;
let compiled: WebAssembly.Module | undefined;

/**
 * Deterministic BT.601 studio-range RGBA -> planar I420 converter (#2729) matching
 * Chromium/libyuv ARGBToI420 coefficients (`[16..235]` Y, 2x2 box-averaged `[16..240]` UV).
 */
export function convertRgbaToI420(
  rgba: Uint8Array,
  width: number,
  height: number,
  target?: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  if ((width & 1) !== 0 || (height & 1) !== 0 || width < 2 || height < 2) {
    throw new Error(`I420 requires even dimensions >= 2x2 (got ${width}x${height}).`);
  }
  const ySize = width * height;
  const uvWidth = width >> 1;
  const uvHeight = height >> 1;
  const uvSize = uvWidth * uvHeight;
  const totalSize = ySize + uvSize * 2;
  const out = target && target.byteLength === totalSize ? target : new Uint8Array(totalSize);
  const uOffset = ySize;
  const vOffset = ySize + uvSize;
  const rowStride = width * 4;

  for (let row = 0; row < height; row += 2) {
    const srcRow0 = row * rowStride;
    const srcRow1 = srcRow0 + rowStride;
    const yRow0 = row * width;
    const yRow1 = yRow0 + width;
    const uvRow = (row >> 1) * uvWidth;

    for (let col = 0; col < width; col += 2) {
      const p00 = srcRow0 + col * 4;
      const p01 = p00 + 4;
      const p10 = srcRow1 + col * 4;
      const p11 = p10 + 4;

      const r00 = rgba[p00]!, g00 = rgba[p00 + 1]!, b00 = rgba[p00 + 2]!;
      const r01 = rgba[p01]!, g01 = rgba[p01 + 1]!, b01 = rgba[p01 + 2]!;
      const r10 = rgba[p10]!, g10 = rgba[p10 + 1]!, b10 = rgba[p10 + 2]!;
      const r11 = rgba[p11]!, g11 = rgba[p11 + 1]!, b11 = rgba[p11 + 2]!;

      out[yRow0 + col] = ((66 * r00 + 129 * g00 + 25 * b00 + 128) >> 8) + 16;
      out[yRow0 + col + 1] = ((66 * r01 + 129 * g01 + 25 * b01 + 128) >> 8) + 16;
      out[yRow1 + col] = ((66 * r10 + 129 * g10 + 25 * b10 + 128) >> 8) + 16;
      out[yRow1 + col + 1] = ((66 * r11 + 129 * g11 + 25 * b11 + 128) >> 8) + 16;

      const rAvg = (r00 + r01 + r10 + r11 + 2) >> 2;
      const gAvg = (g00 + g01 + g10 + g11 + 2) >> 2;
      const bAvg = (b00 + b01 + b10 + b11 + 2) >> 2;

      const uvIdx = uvRow + (col >> 1);
      out[uOffset + uvIdx] = ((-38 * rAvg - 74 * gAvg + 112 * bAvg + 128) >> 8) + 128;
      out[vOffset + uvIdx] = ((112 * rAvg - 94 * gAvg - 18 * bAvg + 128) >> 8) + 128;
    }
  }
  return out;
}

// Optional in-worker path. Only the final encoded AVC is sent to Main.
// The pixel buffer and decoded images share the module's fixed 20 MiB.
export function createMotionRaster(width: number, height: number) {
  if (width < 1 || height < 1 || width > 1920 || height > 1080) return;
  try {
    compiled ??= new WebAssembly.Module(Uint8Array.from(atob(binary.slice(binary.indexOf(',') + 1)), c => c.charCodeAt(0)));
    const kernel = new WebAssembly.Instance(compiled).exports as unknown as RasterExports;
    if (kernel.memory.buffer.byteLength === MOTION_RASTER_BYTES) return new MotionRaster(kernel, width, height);
  } catch { return; }
}

class MotionRaster {
  readonly pixels: Uint8Array<ArrayBuffer>;
  private readonly memory: Uint8Array;
  private i420Buffer?: Uint8Array<ArrayBuffer>;
  private sources = new WeakMap<CanvasImageSource, { offset: number; opaque: boolean }>();
  private next = 0;
  private canEvict = false;

  constructor(private kernel: RasterExports, private width: number, private height: number) {
    const buffer = kernel.memory.buffer;
    this.memory = new Uint8Array(buffer);
    this.pixels = new Uint8Array(buffer, Number(kernel.__heap_base.value), width * height * 4);
    this.clear();
  }

  get byteLength() { return this.memory.byteLength + (this.i420Buffer?.byteLength ?? 0); }

  /** Convert the current composited RGBA raster directly into a reusable planar I420 buffer. */
  toI420(): Uint8Array<ArrayBuffer> | undefined {
    if ((this.width & 1) !== 0 || (this.height & 1) !== 0 || this.width < 2 || this.height < 2) {
      return undefined;
    }
    const size = (this.width * this.height * 3) >> 1;
    if (!this.i420Buffer || this.i420Buffer.byteLength !== size) {
      this.i420Buffer = new Uint8Array(size);
    }
    return convertRgbaToI420(this.pixels, this.width, this.height, this.i420Buffer);
  }

  startSegment() { this.canEvict = true; }

  private clear() {
    this.sources = new WeakMap();
    this.next = this.pixels.byteOffset + this.pixels.byteLength;
  }

  // ImageBitmaps and the painter's baked subtitle tiles are immutable.
  // Read them once, never the composite frame. Interpolate premultiplied RGBA.
  private cache(image: ImageBitmap | OffscreenCanvas) {
    const { width, height } = image;
    const size = width * height * 4;
    // Reclaim old tiles at most once per segment, even when a scene is
    // too large for the pool. Earlier layers already live in pixels.
    if (this.next + size > this.memory.byteLength && this.canEvict) {
      this.clear();
      this.canEvict = false;
    }
    if (this.next + size > this.memory.byteLength) return;
    const canvas = image instanceof OffscreenCanvas ? image : new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    if (canvas !== image) ctx.drawImage(image, 0, 0);
    const { data } = ctx.getImageData(0, 0, width, height);
    if (canvas !== image) canvas.width = canvas.height = 1;
    this.memory.set(data, this.next);
    const info = { offset: this.next, opaque: Boolean(this.kernel.prepare(this.next, size)) };
    this.sources.set(image, info);
    this.next += size;
    return info;
  }

  draw(image: CanvasImageSource, x: number, y: number, w: number, h: number, background: boolean) {
    if (!(image instanceof OffscreenCanvas || image instanceof ImageBitmap) ||
        image.width < 2 || image.height < 2 || w <= 0 || h <= 0 || !Number.isFinite(x + y + w + h)) return false;

    const left = Math.max(0, Math.round(x)), top = Math.max(0, Math.round(y));
    const right = Math.min(this.width, Math.round(x + w)), bottom = Math.min(this.height, Math.round(y + h));
    // The camera may stop a fraction of a pixel short of the viewport edge.
    // Only accept a background that overwrites every output pixel centre.
    if (background && (left || top || right !== this.width || bottom !== this.height)) return false;
    if (right <= left || bottom <= top) return !background;
    const source = this.sources.get(image) ?? this.cache(image);
    if (!source || (background && !source.opaque)) return false;
    // Match the 2D canvas' single-precision inverse scale at exact fractions.
    const dx = Math.fround(image.width / w), dy = Math.fround(image.height / h);
    this.kernel.draw(source.offset, image.width, image.height,
      this.pixels.byteOffset + (top * this.width + left) * 4, this.width * 4, right - left, bottom - top,
      (left + 0.5 - x) * dx - 0.5, (top + 0.5 - y) * dy - 0.5, dx, dy, Number(background));
    return true;
  }
}
