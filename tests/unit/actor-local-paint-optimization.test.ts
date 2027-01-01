import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateFlaGraphicVisual,
  FlaGraphicDefinitionSchema,
  type EvaluatedFlaGraphicVisual,
} from '../../src/domain';
import {
  clearFlaGraphicCanvasCache,
  getFlaGraphicCanvasCacheStats,
  renderFlaGraphicSurface,
} from '../../src/renderer/features/canvas/flaGraphicCanvasRenderer';
import { DirectEffectsResourcePool } from '../../src/renderer/stage/direct-painter/effectsDirectCanvas';
import { DirectStagePainter } from '../../src/renderer/stage/direct-painter/DirectStagePainter';
import type { StageRenderLayer, StageRenderModel, StageRenderPart } from '../../src/shared/stage/render-model';
import { buildProjectWithAnimation } from './domain/testProject';

interface PixelSurface {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
  getContext(kind: string): PixelContext2D | null;
}

class SoftwarePixelContext {
  globalAlpha = 1;
  globalCompositeOperation: GlobalCompositeOperation = 'source-over';
  fillStyle = '#000000';
  strokeStyle = '#000000';
  lineWidth = 1;
  filter = 'none';
  private matrix: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
  private stack: Array<{
    alpha: number;
    op: GlobalCompositeOperation;
    matrix: [number, number, number, number, number, number];
  }> = [];
  readonly drawCalls: Array<{
    image: SoftwarePixelCanvas | SoftwareSprite;
    dx: number;
    dy: number;
    dw?: number;
    dh?: number;
  }> = [];

  constructor(private readonly surface: SoftwarePixelCanvas) {}

  save(): void {
    this.stack.push({
      alpha: this.globalAlpha,
      op: this.globalCompositeOperation,
      matrix: [...this.matrix] as [number, number, number, number, number, number],
    });
  }

  restore(): void {
    const prev = this.stack.pop();
    if (!prev) return;
    this.globalAlpha = prev.alpha;
    this.globalCompositeOperation = prev.op;
    this.matrix = prev.matrix;
  }

  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.matrix = [a, b, c, d, e, f];
  }

  getTransform(): DOMMatrix2DInit {
    const [a, b, c, d, e, f] = this.matrix;
    return { a, b, c, d, e, f };
  }

  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    const [m0, m1, m2, m3, m4, m5] = this.matrix;
    this.matrix = [
      m0 * a + m2 * b,
      m1 * a + m3 * b,
      m0 * c + m2 * d,
      m1 * c + m3 * d,
      m0 * e + m2 * f + m4,
      m1 * e + m3 * f + m5,
    ];
  }

  translate(x: number, y: number): void {
    this.transform(1, 0, 0, 1, x, y);
  }

  scale(sx: number, sy: number): void {
    this.transform(sx, 0, 0, sy, 0, 0);
  }

  rotate(rad: number): void {
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    this.transform(cos, sin, -sin, cos, 0, 0);
  }

  clearRect(): void {
    this.surface.pixels.fill(0);
  }

  fillRect(): void {}
  beginPath(): void {}
  rect(): void {}
  moveTo(): void {}
  lineTo(): void {}
  closePath(): void {}
  clip(): void {}
  fill(): void {}
  stroke(): void {}

  drawImage(
    image: SoftwarePixelCanvas | SoftwareSprite,
    dx: number,
    dy: number,
    dw?: number,
    dh?: number,
  ): void {
    this.drawCalls.push({ image, dx, dy, dw, dh });
    const srcW = image.width;
    const srcH = image.height;
    const dstW = dw ?? srcW;
    const dstH = dh ?? srcH;
    if (srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0) return;

    const [a, b, c, d, tx, ty] = this.matrix;
    const srcPixels = image.pixels;
    const dstPixels = this.surface.pixels;
    const outW = this.surface.width;
    const outH = this.surface.height;
    const alphaMul = this.globalAlpha;

    // Sample each source pixel mapped through current affine matrix onto destination grid.
    const corners: Array<[number, number]> = [
      [dx, dy],
      [dx + dstW, dy],
      [dx, dy + dstH],
      [dx + dstW, dy + dstH],
    ];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [cx, cy] of corners) {
      const wx = a * cx + c * cy + tx;
      const wy = b * cx + d * cy + ty;
      if (wx < minX) minX = wx;
      if (wy < minY) minY = wy;
      if (wx > maxX) maxX = wx;
      if (wy > maxY) maxY = wy;
    }
    const det = a * d - b * c;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-9) return;
    const x0 = Math.max(0, Math.floor(minX));
    const y0 = Math.max(0, Math.floor(minY));
    const x1 = Math.min(outW, Math.ceil(maxX));
    const y1 = Math.min(outH, Math.ceil(maxY));

    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const lx = (d * (px + 0.5 - tx) - c * (py + 0.5 - ty)) / det;
        const ly = (-b * (px + 0.5 - tx) + a * (py + 0.5 - ty)) / det;
        if (lx < dx || lx >= dx + dstW || ly < dy || ly >= dy + dstH) continue;
        const sx = Math.min(srcW - 1, Math.max(0, Math.floor(((lx - dx) / dstW) * srcW)));
        const sy = Math.min(srcH - 1, Math.max(0, Math.floor(((ly - dy) / dstH) * srcH)));
        const sIdx = (sy * srcW + sx) * 4;
        const sa = (srcPixels[sIdx + 3]! / 255) * alphaMul;
        if (sa <= 0) continue;
        const dIdx = (py * outW + px) * 4;
        const da = dstPixels[dIdx + 3]! / 255;
        const outA = sa + da * (1 - sa);
        if (outA <= 0) continue;
        dstPixels[dIdx] = Math.round((srcPixels[sIdx]! * sa + dstPixels[dIdx]! * da * (1 - sa)) / outA);
        dstPixels[dIdx + 1] = Math.round((srcPixels[sIdx + 1]! * sa + dstPixels[dIdx + 1]! * da * (1 - sa)) / outA);
        dstPixels[dIdx + 2] = Math.round((srcPixels[sIdx + 2]! * sa + dstPixels[dIdx + 2]! * da * (1 - sa)) / outA);
        dstPixels[dIdx + 3] = Math.round(outA * 255);
      }
    }
  }
}

type PixelContext2D = SoftwarePixelContext;

class SoftwarePixelCanvas implements PixelSurface {
  readonly pixels: Uint8ClampedArray;
  readonly context: SoftwarePixelContext;
  constructor(
    public width: number,
    public height: number,
  ) {
    this.pixels = new Uint8ClampedArray(Math.max(1, width * height * 4));
    this.context = new SoftwarePixelContext(this);
  }
  getContext(kind: string): SoftwarePixelContext | null {
    return kind === '2d' ? this.context : null;
  }
}

class SoftwareSprite {
  readonly pixels: Uint8ClampedArray;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  constructor(
    public readonly width: number,
    public readonly height: number,
    rgba: [number, number, number, number],
  ) {
    this.naturalWidth = width;
    this.naturalHeight = height;
    this.pixels = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      this.pixels[i * 4] = rgba[0];
      this.pixels[i * 4 + 1] = rgba[1];
      this.pixels[i * 4 + 2] = rgba[2];
      this.pixels[i * 4 + 3] = rgba[3];
    }
  }
  close(): void {}
}

function makeSubtreeVisual(
  tx: number,
  ty: number,
  assetId: string,
  canvasWidth = 1200,
  canvasHeight = 1600,
): EvaluatedFlaGraphicVisual {
  const base = buildProjectWithAnimation().animations[0]!;
  const definition = FlaGraphicDefinitionSchema.parse({
    ...base,
    kind: 'fla-graphic',
    durationMs: 1000 / base.source.sourceFps,
    source: {
      ...base.source,
      endFrameIndex: 0,
      canvas: { width: canvasWidth, height: canvasHeight },
      anchor: { x: 0, y: 0 },
    },
    frames: [{
      ...base.frames[0]!,
      ordinal: 0,
      sourceFrameIndex: 0,
      createdBySequenceImport: false,
      sourceViewport: { x: 0, y: 0, width: canvasWidth, height: canvasHeight },
    }],
    structure: {
      version: 1,
      frames: [{
        ordinal: 0,
        layers: [{
          name: 'Part',
          nodes: [{
            type: 'bitmap',
            id: 'bitmap',
            drawOrder: 0,
            localTransform: { a: 1, b: 0, c: 0, d: 1, tx, ty },
            bitmapRef: 'part.png',
            assetId,
          }],
        }],
      }],
    },
  });
  return evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'definition' })!;
}

function maxAbsPixelDiff(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  expect(a.length).toBe(b.length);
  let max = 0;
  for (let i = 0; i < a.length; i++) {
    const diff = Math.abs(a[i]! - b[i]!);
    if (diff > max) max = diff;
  }
  return max;
}

afterEach(() => {
  clearFlaGraphicCanvasCache();
  vi.unstubAllGlobals();
});

describe('#2723 actor local paint, occlusion & memory optimization', () => {
  it('tight-crops small FLA subtree rasters with maxAbsDiff === 0 and >95% surface memory reduction', () => {
    vi.stubGlobal('OffscreenCanvas', SoftwarePixelCanvas);
    const assetId = '11111111-1111-4111-8111-111111111111';
    const sprite = new SoftwareSprite(24, 16, [220, 60, 40, 255]);
    const images = new Map<string, CanvasImageSource>([[assetId, sprite as unknown as CanvasImageSource]]);
    const visual = makeSubtreeVisual(580, 410, assetId, 1200, 1600);

    const full = renderFlaGraphicSurface(visual, images, 1)!;
    const cropped = renderFlaGraphicSurface(visual, images, 1, { cropToVisible: true })!;

    // Tight crop drastically shrinks allocated offscreen surface vs 1200x1600 authored canvas
    const fullPixels = full.canvas.width * full.canvas.height;
    const croppedPixels = cropped.canvas.width * cropped.canvas.height;
    expect(fullPixels).toBe(1200 * 1600);
    expect(croppedPixels).toBeLessThan(fullPixels * 0.01);

    // Composite both onto identical 200x200 targets with both normal and mirrored (flipX) transforms
    for (const scaleX of [1, -1]) {
      const targetFull = new SoftwarePixelCanvas(200, 200);
      const targetCropped = new SoftwarePixelCanvas(200, 200);
      for (const [target, raster] of [[targetFull, full], [targetCropped, cropped]] as const) {
        const ctx = target.context;
        ctx.save();
        ctx.translate(100, 100);
        ctx.scale(scaleX, 1);
        ctx.translate(-600, -420);
        ctx.drawImage(
          raster.canvas as unknown as SoftwarePixelCanvas,
          raster.rect.x + visual.canvas.width / 2,
          raster.rect.y + visual.canvas.height / 2,
          raster.rect.width,
          raster.rect.height,
        );
        ctx.restore();
      }
      expect(maxAbsPixelDiff(targetFull.pixels, targetCropped.pixels)).toBe(0);
      // Verify the sprite actually rendered non-empty pixels
      expect(targetCropped.pixels.some((v) => v > 0)).toBe(true);
    }
  });

  it('bounds renderedCanvasCache memory via LRU eviction across many evaluated visuals', () => {
    vi.stubGlobal('OffscreenCanvas', SoftwarePixelCanvas);
    const assetId = '22222222-2222-4222-8222-222222222222';
    const sprite = new SoftwareSprite(256, 256, [40, 180, 90, 255]);
    const images = new Map<string, CanvasImageSource>([[assetId, sprite as unknown as CanvasImageSource]]);

    // Render 25 distinct 1024x1024 visuals (~100 MiB uncropped if unbounded)
    const visuals: EvaluatedFlaGraphicVisual[] = [];
    for (let i = 0; i < 25; i++) {
      const v = makeSubtreeVisual(100 + i, 100, assetId, 1024, 1024);
      visuals.push(v);
      renderFlaGraphicSurface(v, images, 1);
    }
    const stats = getFlaGraphicCanvasCacheStats();
    expect(stats.totalBytes).toBeLessThanOrEqual(stats.maxBytes);
    expect(stats.entries).toBeLessThan(25);
  });

  it('reuses static back & front occlusion runs at target resolution even when zoomed in (>1.05x)', () => {
    const createdCanvases: SoftwarePixelCanvas[] = [];
    class TrackedCanvas extends SoftwarePixelCanvas {
      constructor(w: number, h: number) {
        super(w, h);
        createdCanvases.push(this);
      }
    }
    vi.stubGlobal('OffscreenCanvas', TrackedCanvas);

    const painter = new DirectStagePainter();
    const bodyAsset = '30000000-0000-4000-8000-000000000001';
    const faceAsset = '30000000-0000-4000-8000-000000000002';
    const mouthOpen = '30000000-0000-4000-8000-000000000003';
    const mouthClosed = '30000000-0000-4000-8000-000000000004';
    const bangsAsset = '30000000-0000-4000-8000-000000000005';
    const hatAsset = '30000000-0000-4000-8000-000000000006';

    const sprites = new Map<string, SoftwareSprite>([
      [bodyAsset, new SoftwareSprite(60, 80, [80, 100, 140, 255])],
      [faceAsset, new SoftwareSprite(40, 40, [245, 225, 205, 255])],
      [mouthOpen, new SoftwareSprite(12, 10, [180, 30, 30, 255])],
      [mouthClosed, new SoftwareSprite(12, 4, [60, 20, 20, 255])],
      [bangsAsset, new SoftwareSprite(44, 16, [20, 20, 30, 255])],
      [hatAsset, new SoftwareSprite(52, 20, [190, 150, 40, 255])],
    ]);
    for (const [id, sp] of sprites) {
      painter.setAssetBitmap(id, sp as unknown as ImageBitmap);
    }

    const makePart = (
      id: string,
      assetId: string,
      drawOrder: number,
      x: number,
      y: number,
      w: number,
      h: number,
    ): StageRenderPart => ({
      id,
      slot: 'adaptive-part',
      drawOrder,
      sourceUrl: `blob:${assetId}`,
      asset: { id: assetId, kind: 'image', name: id, sha256: assetId } as StageRenderPart['asset'],
      render: {
        id, assetId, x, y, width: w, height: h, offsetX: 0, offsetY: 0,
        scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1, visible: true, zIndex: drawOrder,
        isBackground: false, listening: false, coverScale: 1,
      },
    });

    const buildModel = (mouthId: string): StageRenderModel => {
      const layer = {
        id: 'char-layer-1',
        name: 'Hero',
        effectiveDepth: 0,
        render: {
          id: 'char-layer-1', assetId: 'char-layer-1', x: 60, y: 40, width: 100, height: 120, offsetX: 0, offsetY: 0,
          scaleX: 2, scaleY: 2, rotationDeg: 0, opacity: 1, visible: true, zIndex: 1,
          isBackground: false, listening: false, coverScale: 1,
        },
        visual: {
          kind: 'adaptive-parts-character',
          combinedLocalBounds: { x: 0, y: 0, width: 100, height: 120 },
        } as StageRenderLayer['visual'],
        parts: [
          makePart('body', bodyAsset, 0, 10, 30, 60, 80),
          makePart('face', faceAsset, 1, 20, 10, 40, 40),
          makePart('mouth', mouthId, 2, 34, 34, 12, mouthId === mouthOpen ? 10 : 4),
          makePart('bangs', bangsAsset, 3, 18, 6, 44, 16),
          makePart('hat', hatAsset, 4, 14, 0, 52, 20),
        ],
      } as unknown as StageRenderLayer;
      return {
        shotId: 'shot-1',
        timeMs: 0,
        width: 320,
        height: 240,
        layers: [layer],
      } as unknown as StageRenderModel;
    };

    const stage = new SoftwarePixelCanvas(320, 240);
    // Frame 0 primes prevPartKeys; Frame 1 caches back (body+face) & front (bangs+hat) at 2x scale;
    // Frame 2 swaps mouth back -> MUST reuse both cached static runs without drawing all 5 raw parts!
    painter.paintFrame(stage as unknown as OffscreenCanvas, buildModel(mouthOpen));
    stage.context.drawCalls.length = 0;
    painter.paintFrame(stage as unknown as OffscreenCanvas, buildModel(mouthClosed));
    const frame1Draws = stage.context.drawCalls.length;
    stage.context.drawCalls.length = 0;
    painter.paintFrame(stage as unknown as OffscreenCanvas, buildModel(mouthOpen));
    const frame2Draws = stage.context.drawCalls.length;

    // 5 raw parts collapse into 3 blits: [cached backRun] + [mouth] + [cached frontRun]
    expect(frame1Draws).toBe(3);
    expect(frame2Draws).toBe(3);

    // The cached static run surfaces must be supersampled at 2x target resolution (not blurry 1x!)
    const supersampledBack = createdCanvases.find((c) => c.width === 120 && c.height === 200);
    expect(supersampledBack).toBeDefined();
    painter.dispose();
  });

  it('restores logical FLA dimensions after downscaling and feathers on the authored canvas', () => {
    vi.stubGlobal('OffscreenCanvas', SoftwarePixelCanvas);
    const painter = new DirectStagePainter();
    const id = '11111111-1111-4111-8111-111111111111';
    const paint = (width: number, feather: number) => {
      painter.setAssetBitmap(id, new SoftwareSprite(width, 8, [200, 20, 40, 255]) as unknown as ImageBitmap);
      const stage = new SoftwarePixelCanvas(120, 60);
      const visual = makeSubtreeVisual(8, 8, id, width + 16, 24);
      const model = {
        shotId: 's', timeMs: 0, width: 120, height: 60,
        layers: [{
          id: 'standalone-' + width, parts: [], effectiveDepth: 0,
          render: { x: 60, y: 30, width: width + 16, height: 24, scaleX: 1, scaleY: 1, rotationDeg: 0,
            offsetX: 0, offsetY: 0, opacity: 1, visible: true, zIndex: 0 },
          visual: { flaGraphic: visual },
          visualEffects: { feather, blend: 'multiply', blur: 0, glow: { radius: 0 }, outline: { radius: 0 } },
        }],
      } as unknown as StageRenderModel;
      painter.paintFrame(stage as unknown as OffscreenCanvas, model);
      const draw = stage.context.drawCalls.at(-1)!;
      return [draw.dx, draw.dy, draw.dw ?? draw.image.width, draw.dh ?? draw.image.height];
    };
    expect(paint(5000, 0)).toEqual([-2500, -4, 5000, 8]);
    expect(paint(24, 4)).toEqual([-20, -12, 40, 24]);
    painter.dispose();
  });

  it('bounds DirectEffectsResourcePool by byte budget and preserves effect padding at scale', () => {
    vi.stubGlobal('OffscreenCanvas', SoftwarePixelCanvas);
    const pool = new DirectEffectsResourcePool(64, 512 * 1024); // 512 KiB budget
    for (let i = 0; i < 8; i++) {
      // Each 200x200 surface at 1x is 160 KiB -> 8 entries = 1.28 MiB, must evict to stay <= 512 KiB
      pool.renderAndCacheLocal(
        `entry-${i}`,
        { x: 0, y: 0, width: 200, height: 200 },
        undefined,
        () => {},
        1,
      );
    }
    expect(pool.getByteSize()).toBeLessThanOrEqual(512 * 1024);
    expect(pool.get('entry-0')).toBeUndefined();
    expect(pool.get('entry-7')).toBeDefined();

    // Scale=2 allocates 2x backing pixels while keeping logical offset/width/height intact
    const scaled = pool.renderAndCacheLocal(
      'scaled-box',
      { x: 10, y: 20, width: 50, height: 40 },
      undefined,
      () => {},
      2,
    )!;
    expect(scaled.offsetX).toBe(10);
    expect(scaled.offsetY).toBe(20);
    expect(scaled.width).toBe(50);
    expect(scaled.height).toBe(40);
    expect(scaled.canvas.width).toBe(100);
    expect(scaled.canvas.height).toBe(80);
  });
});
