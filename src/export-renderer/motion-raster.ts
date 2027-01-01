import { convertRgbaToI420, type I420ColorMatrix } from '../shared/rgba-to-i420';
export { convertRgbaToI420, type I420ColorMatrix } from '../shared/rgba-to-i420';
import binary from './motion-raster.wasm?url&inline';

interface RasterExports {
  memory: WebAssembly.Memory;
  __heap_base: WebAssembly.Global;
  prepare(offset: number, size: number): number;
  draw(source: number, sourceWidth: number, sourceHeight: number, destination: number, stride: number,
    width: number, height: number, x: number, y: number, dx: number, dy: number, background: number): void;
}

export const MOTION_RASTER_BYTES = 20 * 1024 * 1024;

// Reserve the lazy planar output before sharing the worker's remaining
// bytes with reusable camera planes or retained frames.
export function motionRasterBudget(width: number, height: number) {
  return MOTION_RASTER_BYTES + ((width | height) & 1 ? 0 : width * height * 3 / 2);
}

let compiled: WebAssembly.Module | undefined;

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
  toI420(matrix: I420ColorMatrix = 'bt601'): Uint8Array<ArrayBuffer> | undefined {
    if ((this.width & 1) !== 0 || (this.height & 1) !== 0 || this.width < 2 || this.height < 2) {
      return undefined;
    }
    const size = (this.width * this.height * 3) >> 1;
    if (!this.i420Buffer || this.i420Buffer.byteLength !== size) {
      this.i420Buffer = new Uint8Array(size);
    }
    return convertRgbaToI420(this.pixels, this.width, this.height, this.i420Buffer, matrix);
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
