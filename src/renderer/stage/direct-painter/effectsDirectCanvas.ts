import type { EvaluatedLayerEffect } from '../../../domain/models/layerEffectStack';
import { type TemporalEffectUnderlay, applySpatialEffects, layerEffectPadding, needsLayerEffectBackdrop, processOrderedLayerEffects } from '../layerVisualEffects';
import type { LayerVisualEffects } from '../../../domain/models/layerVisualEffects';
import type { VisualLocalRect } from '../../../domain';
import type { PinWarpScratchCanvasFactory } from '../pinWarpCanvas';
import { applyOutlineAlpha } from '../outlineAlpha';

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
    if (ctx) return { canvas, ctx };
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) return { canvas, ctx };
  }
  throw new Error('Cannot create 2D canvas context.');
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
const MAX_LOCAL_CACHE_EDGE = 4_096;
const MAX_LOCAL_CACHE_PIXELS = 4_194_304;
const DEFAULT_EFFECTS_POOL_MAX_BYTES = 48 * 1024 * 1024;

export function fitsOrderedEffects(bounds: VisualLocalRect, effects: LayerVisualEffects | undefined,
  stack: readonly EvaluatedLayerEffect[]) {
  const pad = layerEffectPadding(effects, stack);
  const width = Math.ceil(bounds.x + bounds.width + pad) - Math.floor(bounds.x - pad);
  const height = Math.ceil(bounds.y + bounds.height + pad) - Math.floor(bounds.y - pad);
  return width > 0 && height > 0 && width <= MAX_LOCAL_CACHE_EDGE &&
    height <= MAX_LOCAL_CACHE_EDGE && width * height <= MAX_LOCAL_CACHE_PIXELS;
}

export class DirectEffectsResourcePool {
  private readonly lru = new Map<string, { readonly bitmap: CachedEffectBitmap; readonly bytes: number }>();
  private readonly scratchSlots: Array<{ canvas: DirectCanvasSurface; ctx: DirectCanvas2D }> = [];
  private pinWarpScratch: { canvas: DirectCanvasSurface; ctx: DirectCanvas2D } | null = null;
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = 64,
    private readonly maxBytes = DEFAULT_EFFECTS_POOL_MAX_BYTES,
  ) {}

  getByteSize(): number {
    return this.totalBytes;
  }

  get(key: string): CachedEffectBitmap | undefined {
    const hit = this.lru.get(key);
    if (!hit) return undefined;
    // Promote to most-recently used
    this.lru.delete(key);
    this.lru.set(key, hit);
    return hit.bitmap;
  }

  set(key: string, entry: CachedEffectBitmap): void {
    const existing = this.lru.get(key);
    if (existing) {
      this.lru.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
    }
    const bytes = Math.max(0, entry.canvas.width * entry.canvas.height * 4);
    if (bytes > this.maxBytes) return;
    while (
      this.lru.size > 0 &&
      (this.lru.size >= this.maxEntries || this.totalBytes + bytes > this.maxBytes)
    ) {
      const oldest = this.lru.entries().next().value;
      if (!oldest) break;
      this.lru.delete(oldest[0]);
      this.totalBytes = Math.max(0, this.totalBytes - oldest[1].bytes);
    }
    this.lru.set(key, { bitmap: entry, bytes });
    this.totalBytes += bytes;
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
    scale = 1,
    stack: readonly EvaluatedLayerEffect[] = [],
    destination?: DirectCanvas2D,
    history?: { bounds: VisualLocalRect; rasterize: () => ReadonlyMap<string, TemporalEffectUnderlay> },
  ): CachedEffectBitmap | null {
    const readsBelow = needsLayerEffectBackdrop(stack);
    const existing = readsBelow ? undefined : this.get(key);
    if (existing) return existing;

    const pad = layerEffectPadding(effects, stack);
    const offsetX = Math.floor(bounds.x - pad);
    const offsetY = Math.floor(bounds.y - pad);
    const width = Math.ceil(bounds.x + bounds.width + pad) - offsetX;
    const height = Math.ceil(bounds.y + bounds.height + pad) - offsetY;
    if (width <= 0 || height <= 0) return null;

    const spatial = hasSpatialVisualEffects(effects);
    if (stack.length) {
      if (!fitsOrderedEffects(bounds, effects, stack)) throw new Error('Ordered effects exceed surface budget');
      // Match the legacy local cache (1:1 effect space) and sample the actual
      // lower layers on every blended draw, not a cached previous backdrop.
      const output = createDirectSurface(width, height);
      output.ctx.save();
      output.ctx.translate(-offsetX, -offsetY);
      drawLocal(output.ctx);
      output.ctx.restore();
      const image = output.ctx.getImageData(0, 0, width, height);
      const subject = history?.bounds ?? bounds;
      const local = { ...subject, x: subject.x - offsetX, y: subject.y - offsetY };
      let below: ImageData | undefined;
      if (readsBelow) {
        if (!destination) throw new Error('Missing effect backdrop');
        const inverse = destination.getTransform().translate(offsetX, offsetY).inverse();
        if (!Number.isFinite(inverse.a)) return null;
        const scratch = this.borrowScratch(1, width, height);
        scratch.ctx.setTransform(inverse);
        scratch.ctx.drawImage(destination.canvas, 0, 0);
        below = scratch.ctx.getImageData(0, 0, width, height);
      }
      if (effects && spatial) applySpatialEffects(image, effects, local);
      processOrderedLayerEffects(image, stack, local, { x: offsetX, y: offsetY }, below, history?.rasterize());
      output.ctx.putImageData(image, 0, 0);
      const result = { canvas: output.canvas, offsetX, offsetY, width, height };
      if (!readsBelow) this.set(key, result);
      return result;
    }
    if (!spatial || !effects) {
      const requestedScale = Number.isFinite(scale) && scale > 0 ? Math.min(4, Math.max(0.25, scale)) : 1;
      const safeScale = Math.min(
        requestedScale,
        MAX_LOCAL_CACHE_EDGE / width,
        MAX_LOCAL_CACHE_EDGE / height,
        Math.sqrt(MAX_LOCAL_CACHE_PIXELS / Math.max(1, width * height)),
      );
      if (!Number.isFinite(safeScale) || safeScale <= 0) return null;
      const pixelW = Math.max(1, Math.ceil(width * safeScale));
      const pixelH = Math.max(1, Math.ceil(height * safeScale));
      const out = createDirectSurface(pixelW, pixelH);
      out.ctx.save();
      if (safeScale !== 1) out.ctx.scale(pixelW / width, pixelH / height);
      out.ctx.translate(-offsetX, -offsetY);
      drawLocal(out.ctx);
      out.ctx.restore();
      const entry: CachedEffectBitmap = { canvas: out.canvas, offsetX, offsetY, width, height };
      this.set(key, entry);
      return entry;
    }

    const out = createDirectSurface(width, height);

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
      applyOutlineAlpha(alpha, effects.outline.radius);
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
    this.totalBytes = 0;
    this.scratchSlots.length = 0;
    this.pinWarpScratch = null;
  }
}
