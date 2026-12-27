import type { LayerVisualEffects } from '../../../domain/models/layerVisualEffects';
import type { VisualLocalRect } from '../../../domain';
import type { PinWarpScratchCanvasFactory } from '../pinWarpCanvas';

export type DirectCanvasSurface = HTMLCanvasElement | OffscreenCanvas;
export type DirectCanvas2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export interface CachedEffectBitmap {
  readonly canvas: DirectCanvasSurface;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly width: number;
  readonly height: number;
}

export const DIRECT_BLEND_MODES: Record<LayerVisualEffects['blend'], GlobalCompositeOperation> = {
  normal: 'source-over',
  multiply: 'multiply',
  screen: 'screen',
  add: 'lighter',
};

export function createDirectSurface(width: number, height: number): {
  canvas: DirectCanvasSurface;
  ctx: DirectCanvas2D;
} {
  const w = Math.max(1, Math.ceil(width));
  const h = Math.max(1, Math.ceil(height));
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Cannot create OffscreenCanvas 2D context.');
    return { canvas, ctx };
  }
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Cannot create HTMLCanvasElement 2D context.');
  return { canvas, ctx };
}

export function directEffectPadding(effects?: LayerVisualEffects): number {
  if (!effects) return 0;
  return Math.ceil(Math.max(effects.blur * 3, effects.glow.radius * 3, effects.outline.radius));
}

export function hasSpatialVisualEffects(effects?: LayerVisualEffects): boolean {
  if (!effects) return false;
  return (
    effects.blur > 0 ||
    effects.glow.radius > 0 ||
    effects.outline.radius > 0 ||
    Boolean(effects.silhouette) ||
    effects.feather > 0
  );
}

/** O(W*H) separable monotonic-deque max filter matching layerVisualEffects.ts exactly. */
function alphaDilation(data: ImageData, radius: number): Uint8ClampedArray {
  const { width, height } = data;
  const horizontal = new Uint8ClampedArray(width * height);
  const vertical = new Uint8ClampedArray(width * height);
  const deque = new Int32Array(Math.max(width, height));
  const pixels = data.data;

  for (let y = 0; y < height; y++) {
    let front = 0;
    let back = 0;
    let next = 0;
    const rowBase = y * width;
    for (let x = 0; x < width; x++) {
      while (front < back && deque[front]! < x - radius) front++;
      const limit = Math.min(width - 1, x + radius);
      while (next <= limit) {
        const nextVal = pixels[(rowBase + next) * 4 + 3]!;
        while (front < back && pixels[(rowBase + deque[back - 1]!) * 4 + 3]! <= nextVal) back--;
        deque[back++] = next++;
      }
      horizontal[rowBase + x] = pixels[(rowBase + deque[front]!) * 4 + 3]!;
    }
  }

  for (let x = 0; x < width; x++) {
    let front = 0;
    let back = 0;
    let next = 0;
    for (let y = 0; y < height; y++) {
      while (front < back && deque[front]! < y - radius) front++;
      const limit = Math.min(height - 1, y + radius);
      while (next <= limit) {
        const nextVal = horizontal[next * width + x]!;
        while (front < back && horizontal[deque[back - 1]! * width + x]! <= nextVal) back--;
        deque[back++] = next++;
      }
      vertical[y * width + x] = horizontal[deque[front]! * width + x]!;
    }
  }
  return vertical;
}

function tintSurface(ctx: DirectCanvas2D, color: string, width: number, height: number): void {
  ctx.globalCompositeOperation = 'source-in';
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, width, height);
  ctx.globalCompositeOperation = 'source-over';
}

/**
 * Reusable pooled scratch surfaces + LRU cache for decoupled local layer visual effects
 * and PinWarp triangle flattening. Eliminates per-frame canvas allocations and avoids
 * recomputing expensive blur/glow/outline when only outer position, opacity, or camera changes.
 */
export class DirectEffectsResourcePool {
  private readonly lru = new Map<string, CachedEffectBitmap>();
  private readonly scratchSlots: Array<{ canvas: DirectCanvasSurface; ctx: DirectCanvas2D }> = [];
  private pinWarpScratch: { canvas: DirectCanvasSurface; ctx: DirectCanvas2D } | null = null;

  constructor(private readonly maxEntries = 64) {}

  get(key: string): CachedEffectBitmap | undefined {
    const hit = this.lru.get(key);
    if (!hit) return undefined;
    // Promote to most-recently used
    this.lru.delete(key);
    this.lru.set(key, hit);
    return hit;
  }

  set(key: string, entry: CachedEffectBitmap): void {
    if (this.lru.has(key)) this.lru.delete(key);
    else if (this.lru.size >= this.maxEntries) {
      const oldest = this.lru.keys().next().value;
      if (oldest !== undefined) this.lru.delete(oldest);
    }
    this.lru.set(key, entry);
  }

  private borrowScratch(slotIndex: number, width: number, height: number): {
    canvas: DirectCanvasSurface;
    ctx: DirectCanvas2D;
  } {
    let slot = this.scratchSlots[slotIndex];
    if (!slot || slot.canvas.width !== width || slot.canvas.height !== height) {
      slot = createDirectSurface(width, height);
      this.scratchSlots[slotIndex] = slot;
    } else {
      slot.ctx.setTransform(1, 0, 0, 1, 0, 0);
      slot.ctx.globalAlpha = 1;
      slot.ctx.globalCompositeOperation = 'source-over';
      slot.ctx.filter = 'none';
      slot.ctx.clearRect(0, 0, width, height);
    }
    return slot;
  }

  /** Pooled scratch factory for drawPinWarpMesh (zero per-frame canvas GC). */
  readonly createPinWarpScratch: PinWarpScratchCanvasFactory = (width, height) => {
    const w = Math.max(1, Math.ceil(width));
    const h = Math.max(1, Math.ceil(height));
    if (!this.pinWarpScratch || this.pinWarpScratch.canvas.width !== w || this.pinWarpScratch.canvas.height !== h) {
      this.pinWarpScratch = createDirectSurface(w, h);
    } else {
      const ctx = this.pinWarpScratch.ctx;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      ctx.clearRect(0, 0, w, h);
    }
    return {
      canvas: this.pinWarpScratch.canvas,
      context: this.pinWarpScratch.ctx as unknown as Parameters<typeof import('../pinWarpCanvas').drawPinWarpImage>[0],
    };
  };

  /**
   * Render a layer's local artwork via `drawLocal(ctx)` into an isolated surface,
   * apply spatial visualEffects (if present) using exact parity with layerVisualEffects.ts,
   * and store the resulting bitmap in the decoupled LRU cache.
   */
  renderAndCacheLocal(
    key: string,
    bounds: VisualLocalRect,
    effects: LayerVisualEffects | undefined,
    drawLocal: (ctx: DirectCanvas2D) => void,
  ): CachedEffectBitmap | null {
    const existing = this.get(key);
    if (existing) return existing;

    const pad = directEffectPadding(effects);
    const offsetX = Math.floor(bounds.x - pad);
    const offsetY = Math.floor(bounds.y - pad);
    const width = Math.ceil(bounds.x + bounds.width + pad) - offsetX;
    const height = Math.ceil(bounds.y + bounds.height + pad) - offsetY;
    if (width <= 0 || height <= 0) return null;

    const spatial = hasSpatialVisualEffects(effects);
    const out = createDirectSurface(width, height);
    if (!spatial || !effects) {
      out.ctx.save();
      out.ctx.translate(-offsetX, -offsetY);
      drawLocal(out.ctx);
      out.ctx.restore();
      const entry: CachedEffectBitmap = { canvas: out.canvas, offsetX, offsetY, width, height };
      this.set(key, entry);
      return entry;
    }

    const subject = this.borrowScratch(0, width, height);
    subject.ctx.save();
    subject.ctx.translate(-offsetX, -offsetY);
    drawLocal(subject.ctx);
    subject.ctx.restore();

    const localBounds = {
      x: bounds.x - offsetX,
      y: bounds.y - offsetY,
      width: bounds.width,
      height: bounds.height,
    };

    if (effects.silhouette) {
      tintSurface(subject.ctx, effects.silhouette, width, height);
    }
    if (effects.feather > 0) {
      const mask = this.borrowScratch(1, width, height);
      mask.ctx.filter = `blur(${effects.feather / 2}px)`;
      mask.ctx.fillStyle = '#ffffff';
      mask.ctx.fillRect(localBounds.x, localBounds.y, localBounds.width, localBounds.height);
      mask.ctx.filter = 'none';
      subject.ctx.globalCompositeOperation = 'destination-in';
      subject.ctx.drawImage(mask.canvas, 0, 0);
      subject.ctx.globalCompositeOperation = 'source-over';
    }

    if (effects.glow.radius > 0) {
      const glow = this.borrowScratch(1, width, height);
      glow.ctx.filter = `blur(${effects.glow.radius}px)`;
      glow.ctx.drawImage(subject.canvas, 0, 0);
      glow.ctx.filter = 'none';
      tintSurface(glow.ctx, effects.glow.color, width, height);
      out.ctx.drawImage(glow.canvas, 0, 0);
    }

    if (effects.outline.radius > 0) {
      const outline = this.borrowScratch(2, width, height);
      const alpha = subject.ctx.getImageData(0, 0, width, height);
      const dilated = alphaDilation(alpha, effects.outline.radius);
      for (let i = 0; i < dilated.length; i++) {
        const off = i * 4 + 3;
        const orig = alpha.data[off]!;
        alpha.data[off] = orig < 255 ? (255 * Math.max(0, dilated[i]! - orig)) / (255 - orig) : 0;
      }
      outline.ctx.putImageData(alpha, 0, 0);
      tintSurface(outline.ctx, effects.outline.color, width, height);
      out.ctx.drawImage(outline.canvas, 0, 0);
    }

    out.ctx.filter = effects.blur > 0 ? `blur(${effects.blur}px)` : 'none';
    out.ctx.drawImage(subject.canvas, 0, 0);
    out.ctx.filter = 'none';

    const entry: CachedEffectBitmap = { canvas: out.canvas, offsetX, offsetY, width, height };
    this.set(key, entry);
    return entry;
  }

  clear(): void {
    this.lru.clear();
    this.scratchSlots.length = 0;
    this.pinWarpScratch = null;
  }
}
