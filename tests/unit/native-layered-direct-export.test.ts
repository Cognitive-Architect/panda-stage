import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EvaluatedFlaGraphicVisual } from '../../src/domain';
import { selectFlaGraphicSubtreeVisual } from '../../src/domain/fla-graphic-subtree';
import { renderFlaGraphicSurface } from '../../src/renderer/features/canvas/flaGraphicCanvasRenderer';
import {
  buildFlaGraphicSignature,
  buildLocalEffectsCacheKey,
  canDirectPaintModel,
} from '../../src/renderer/stage/direct-painter/canDirectPaint';
import { DirectStagePainter } from '../../src/renderer/stage/direct-painter/DirectStagePainter';
import { buildDirectFrameSignature } from '../../src/renderer/stage/direct-painter/frameSignature';
import type { StageRenderLayer, StageRenderModel, StageRenderPart } from '../../src/shared/stage/render-model';
import { DirectBatchCoordinator } from '../../src/export-renderer/direct-batch-coordinator';
import type { DirectBatchWorkerInMessage } from '../../src/export-renderer/direct-batch.worker';
import { DEFAULT_EXPORT_OUTPUT_CONFIGURATION } from '../../src/shared/export-output-profile';
import { buildProject, IDS } from './domain/testProject';

function createVectorFlaGraphic(pathD: string, regionId = 'reg-a'): EvaluatedFlaGraphicVisual {
  const vectorVisual = {
    baseViewBox: { x: 0, y: 0, width: 100, height: 100 },
    regions: [
      {
        regionId,
        bounds: { x: 10, y: 10, width: 80, height: 80 },
        contours: [
          {
            commands: [
              { type: 'M' as const, x: 10, y: 10 },
              { type: 'L' as const, x: 90, y: 10 },
              { type: 'L' as const, x: 90, y: 90 },
              { type: 'Z' as const },
            ],
          },
        ],
        fill: { kind: 'solid' as const, color: '#ffcc88', opacity: 1, fillRule: 'nonzero' as const },
        strokes: [],
      },
    ],
    residueStrokes: [],
  };
  const leafNode = {
    id: 'shape-1',
    type: 'opaque' as const,
    name: 'HatBrim',
    opaqueKind: 'shape' as const,
    fallbackAssetId: undefined,
    fallbackViewBox: { x: 0, y: 0, width: 100, height: 100 },
    fallbackScope: 'subtree' as const,
    coveragePathData: [pathD],
    matrix: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
  };
  return {
    assetId: IDS.assetChar,
    frameAssetId: IDS.assetChar,
    frameOrdinal: 0,
    canvas: { width: 100, height: 100 },
    anchor: { x: 0, y: 0 },
    frameViewport: { x: 0, y: 0, width: 100, height: 100 },
    frameOffset: { x: 0, y: 0 },
    resourceAssetIds: [],
    structureFrame: {
      ordinal: 0,
      layers: [{ name: 'Layer 1', nodes: [leafNode] }],
    },
    layers: [
      {
        name: 'Layer 1',
        nodes: [
          {
            path: ['Layer 1', 'shape-1'],
            renderable: true,
            source: leafNode,
            worldTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
            opacity: 1,
            blendMode: 'normal',
            clipPaths: [],
            children: [],
            vectorVisual,
          },
        ],
      },
    ],
  } as unknown as EvaluatedFlaGraphicVisual;
}

function makeMockCtx() {
  const drawImage = vi.fn();
  const fill = vi.fn();
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    miterLimit: 10,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'low',
    filter: 'none',
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    scale: vi.fn(),
    transform: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    bezierCurveTo: vi.fn(),
    closePath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    fill,
    stroke: vi.fn(),
    drawImage,
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(16) })),
    putImageData: vi.fn(),
  };
  return { ctx, drawImage, fill };
}

function makeStagePart(
  id: string,
  drawOrder: number,
  overrides: Partial<StageRenderPart> = {},
): StageRenderPart {
  return {
    id,
    slot: 'adaptive-part',
    characterPartId: id,
    drawOrder,
    asset: {
      id: `asset-${id}`,
      kind: 'image',
      name: id,
      relativePath: `assets/${id}.png`,
      mimeType: 'image/png',
      sha256: `sha-${id}`,
      width: 100,
      height: 100,
    },
    sourceUrl: `blob:${id}`,
    render: {
      id,
      assetId: `asset-${id}`,
      visible: true,
      listening: false,
      isBackground: false,
      zIndex: drawOrder,
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      offsetX: 50,
      offsetY: 50,
      scaleX: 1,
      scaleY: 1,
      coverScale: 1,
      rotationDeg: 0,
      opacity: 1,
    },
    ...overrides,
  };
}

function makeLayeredModel(parts: StageRenderPart[], layerOverrides: Partial<StageRenderLayer> = {}): StageRenderModel {
  const layer: StageRenderLayer = {
    id: IDS.layerAsset,
    name: 'Actor',
    kind: 'character',
    effectiveDepth: 1,
    asset: parts[0]!.asset,
    sourceUrl: parts[0]!.sourceUrl,
    render: {
      id: IDS.layerAsset,
      assetId: parts[0]!.asset.id,
      visible: true,
      listening: false,
      isBackground: false,
      zIndex: 1,
      x: 640,
      y: 360,
      width: 100,
      height: 100,
      offsetX: 0,
      offsetY: 0,
      scaleX: 1,
      scaleY: 1,
      coverScale: 1,
      rotationDeg: 0,
      opacity: 1,
    },
    parts,
    visual: {
      kind: 'adaptive-parts',
      combinedLocalBounds: { x: -100, y: -100, width: 200, height: 200 },
      parts: [],
    },
    ...layerOverrides,
  } as unknown as StageRenderLayer;
  return {
    width: 1280,
    height: 720,
    shotId: IDS.shot,
    timeMs: 0,
    layers: [layer],
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('#2704 native layered FLA direct export seams', () => {
  it('caches region-split FLA subtrees in selectFlaGraphicSubtreeVisual and distinguishes different regions', () => {
    const visual = createVectorFlaGraphic('M10 10 L90 10 L90 90 Z', 'reg-hat');
    const path = ['Layer 1', 'shape-1'];
    const regionA = { regionRef: 'reg-hat' };
    const regionB = { regionRef: 'reg-other' };

    const first = selectFlaGraphicSubtreeVisual(visual, path, regionA);
    const second = selectFlaGraphicSubtreeVisual(visual, path, regionA);
    const other = selectFlaGraphicSubtreeVisual(visual, path, regionB);

    expect(second).toBe(first);
    expect(other).not.toBe(first);
  });

  it('renders FLA Graphic visuals onto OffscreenCanvas when document is undefined (Web Worker)', () => {
    const { ctx, fill } = makeMockCtx();
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('OffscreenCanvas', class {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext(kind: string) {
        return kind === '2d' ? ctx : null;
      }
    });

    const visual = createVectorFlaGraphic('M10 10 L90 10 L90 90 Z', 'reg-worker');
    const raster1 = renderFlaGraphicSurface(visual, new Map());
    const raster2 = renderFlaGraphicSurface(visual, new Map());

    expect(raster1).not.toBeNull();
    expect(raster2).toBe(raster1);
    expect(fill).toHaveBeenCalled();
  });

  it('keeps frozen source paths out of local keys without losing pose or portable drawing identity', () => {
    const path = 'M10 10 ' + 'L90 10 '.repeat(2000);
    const visual = createVectorFlaGraphic(path);
    const layer = visual.layers![0]!;
    const node = layer.nodes[0]!;
    const pose = (tx: number) => ({ ...visual, layers: [{ ...layer, nodes: [
      { ...node, worldTransform: { ...node.worldTransform, tx } },
    ] }] });
    const initial = buildFlaGraphicSignature(visual);
    expect(initial).toBeDefined();
    expect(initial?.length).toBeLessThan(path.length);
    expect(buildFlaGraphicSignature(pose(0))).toBe(initial);
    expect(buildFlaGraphicSignature(pose(0.00001))).not.toBe(initial);
    expect(buildFlaGraphicSignature(createVectorFlaGraphic(path + 'Z'))).not.toBe(initial);
    expect(buildFlaGraphicSignature(visual, {})).toEqual(buildFlaGraphicSignature(structuredClone(visual), {}));
    const invalid = { ...node, source: { ...node.source, drawOrder: Infinity } };
    expect(buildFlaGraphicSignature({ ...visual, layers: [{ ...layer, nodes: [invalid] }] })).toBeUndefined();
  });

  it('accepts flaGraphic parts, flaGraphic layers, and occlusionSplits in canDirectPaintModel while differentiating signatures', () => {
    const visualA = createVectorFlaGraphic('M10 10 L90 10 L90 90 Z', 'reg-a');
    const visualB = createVectorFlaGraphic('M10 10 L50 10 L50 50 Z', 'reg-b');
    const modelA = makeLayeredModel([
      makeStagePart('body', 0, { flaGraphic: visualA }),
      makeStagePart('hat', 1, { flaGraphic: visualA }),
    ]);
    const modelB = makeLayeredModel([
      makeStagePart('body', 0, { flaGraphic: visualA }),
      makeStagePart('hat', 1, { flaGraphic: visualB }),
    ]);

    expect(canDirectPaintModel(modelA).supported).toBe(true);
    expect(canDirectPaintModel(modelA, { hasOcclusionSplits: true }).supported).toBe(true);
    expect(canDirectPaintModel(modelA, { hasCoverageMasks: true }).supported).toBe(false);
    expect(canDirectPaintModel(modelA, { hasTransition: true }).supported).toBe(false);

    const sigA = buildDirectFrameSignature(modelA, null, []);
    const sigB = buildDirectFrameSignature(modelB, null, []);
    expect(sigA).toBeDefined();
    expect(sigB).toBeDefined();
    expect(sigA).not.toBe(sigB);

    const keyA = buildLocalEffectsCacheKey(modelA.layers[0]!, null);
    const keyB = buildLocalEffectsCacheKey(modelB.layers[0]!, null);
    expect(keyA).not.toBe(keyB);
  });

  it('paints flaGraphic parts and caches static part runs across mouth swaps in DirectStagePainter', () => {
    const { ctx: offCtx } = makeMockCtx();
    vi.stubGlobal('document', undefined);
    vi.stubGlobal('OffscreenCanvas', class {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext(kind: string) {
        return kind === '2d' ? offCtx : null;
      }
    });

    const bodyVisual = createVectorFlaGraphic('M10 10 L90 10 L90 90 Z', 'body');
    const hairVisual = createVectorFlaGraphic('M20 20 L80 20 L80 80 Z', 'hair');
    const hatVisual = createVectorFlaGraphic('M5 5 L95 5 L95 30 Z', 'hat');
    const mouthClosed = { width: 40, height: 20 } as unknown as CanvasImageSource;
    const mouthOpen = { width: 40, height: 20 } as unknown as CanvasImageSource;

    const painter = new DirectStagePainter();
    painter.syncBorrowedAssets(new Map([
      ['asset-mouth-closed', mouthClosed],
      ['asset-mouth-open', mouthOpen],
    ]));

    const frame1Model = makeLayeredModel([
      makeStagePart('body', 0, { flaGraphic: bodyVisual }),
      makeStagePart('hair', 1, { flaGraphic: hairVisual }),
      makeStagePart('mouth', 2, {
        slot: 'face',
        asset: { id: 'asset-mouth-closed', kind: 'image', name: 'm0', relativePath: 'm0.png', mimeType: 'image/png', sha256: 'm0', width: 40, height: 20 },
      }),
      makeStagePart('hat', 3, { flaGraphic: hatVisual }),
    ]);
    const frame2Model = makeLayeredModel([
      makeStagePart('body', 0, { flaGraphic: bodyVisual }),
      makeStagePart('hair', 1, { flaGraphic: hairVisual }),
      makeStagePart('mouth', 2, {
        slot: 'face',
        asset: { id: 'asset-mouth-open', kind: 'image', name: 'm1', relativePath: 'm1.png', mimeType: 'image/png', sha256: 'm1', width: 40, height: 20 },
      }),
      makeStagePart('hat', 3, { flaGraphic: hatVisual }),
    ]);

    const target1 = makeMockCtx();
    const target2 = makeMockCtx();
    const target3 = makeMockCtx();
    const canvas1 = { width: 1280, height: 720, getContext: () => target1.ctx } as unknown as OffscreenCanvas;
    const canvas2 = { width: 1280, height: 720, getContext: () => target2.ctx } as unknown as OffscreenCanvas;
    const canvas3 = { width: 1280, height: 720, getContext: () => target3.ctx } as unknown as OffscreenCanvas;

    painter.paintFrame(canvas1, frame1Model);
    // On frame 2 & 3, body+hair are unchanged across frames -> pre-composited into 1 cached blit!
    painter.paintFrame(canvas2, frame2Model);
    painter.paintFrame(canvas3, frame1Model);

    // Frame 1 drew all 4 parts directly (4 drawImage calls).
    expect(target1.drawImage).toHaveBeenCalledTimes(4);
    // Frame 2 & 3 grouped the static [body, hair] run into 1 cached composite blit + mouth + hat = 3 draws!
    expect(target2.drawImage).toHaveBeenCalledTimes(3);
    expect(target3.drawImage).toHaveBeenCalledTimes(3);
  });

  it('keeps supported direct segments when one segment is unsupported instead of aborting the whole pool', async () => {
    vi.stubGlobal('VideoEncoder', { isConfigSupported: async () => ({ supported: true }) });
    vi.stubGlobal('VideoFrame', class {});
    vi.stubGlobal('OffscreenCanvas', class {});

    let terminated = 0;
    vi.stubGlobal('Worker', class {
      onmessage?: (event: { data: unknown }) => void;
      terminate() { terminated++; }
      postMessage(message: DirectBatchWorkerInMessage) {
        const { jobId } = message;
        if (message.type === 'init') {
          this.onmessage?.({ data: { type: 'ready', jobId } });
        } else if (message.type === 'encode-segment') {
          if (message.segment.segmentIndex === 1) {
            this.onmessage?.({
              data: {
                type: 'segment-unsupported',
                jobId,
                segmentIndex: 1,
                fallbackReason: 'effect-stack',
                error: 'Unsupported direct-paint feature: effect-stack',
              },
            });
          } else {
            this.onmessage?.({
              data: {
                type: 'segment-done',
                jobId,
                segmentIndex: message.segment.segmentIndex,
                avcC: new Uint8Array(16),
                hardwareAccelerated: false,
                codec: 'avc1.42001F',
                totalFrames: 1,
                uniqueFrames: 1,
                paintedFrames: 1,
                paintMs: 3,
                encodeMs: 5,
                chunks: new Uint8Array([1, 2, 3, 4]),
                chunkSizes: [4],
                chunkFlags: [1],
                chunkRepeatCounts: [1],
              },
            });
          }
        }
      }
    });

    const coordinator = new DirectBatchCoordinator();
    const frame = { frameIndex: 0, timeMs: 0, shotId: IDS.shot, shotLocalTimeMs: 0 };
    const result = await coordinator.encodeBatch({
      requestId: crypto.randomUUID(),
      jobId: crypto.randomUUID(),
      project: buildProject(),
      cameraMode: 'static',
      media: [],
      renderSettings: DEFAULT_EXPORT_OUTPUT_CONFIGURATION,
      bitrateKbps: 4800,
      segments: [
        { segmentIndex: 0, frames: [frame] },
        { segmentIndex: 1, frames: [{ ...frame, frameIndex: 1 }] },
        { segmentIndex: 2, frames: [{ ...frame, frameIndex: 2 }] },
      ],
    });

    expect(terminated).toBe(0);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.segments.map((s) => s.segmentIndex).sort()).toEqual([0, 2]);
    expect(result.unsupportedSegments).toEqual([
      { segmentIndex: 1, reason: 'effect-stack' },
    ]);
  });

  it('reuses project and media on continuation batches when omitted and prefers CAVLC Baseline on software OpenH264', async () => {
    const probedCodecs: Array<{ codec: string; hw: string }> = [];
    vi.stubGlobal('VideoEncoder', {
      isConfigSupported: async (cfg: { codec: string; hardwareAcceleration?: string }) => {
        probedCodecs.push({ codec: cfg.codec, hw: cfg.hardwareAcceleration ?? 'no-preference' });
        // Simulate CPU-only cloud PC: prefer-hardware unsupported, software supported
        return { supported: cfg.hardwareAcceleration !== 'prefer-hardware' };
      },
    });
    vi.stubGlobal('VideoFrame', class {});
    vi.stubGlobal('OffscreenCanvas', class {});

    let initCount = 0;
    let retired = 0;
    vi.stubGlobal('Worker', class {
      onmessage?: (event: { data: unknown }) => void;
      terminate() { retired++; }
      postMessage(message: DirectBatchWorkerInMessage) {
        const { jobId } = message;
        if (message.type === 'init') {
          initCount++;
          this.onmessage?.({ data: { type: 'ready', jobId } });
        } else if (message.type === 'encode-segment') {
          this.onmessage?.({
            data: {
              type: 'segment-done',
              jobId,
              segmentIndex: message.segment.segmentIndex,
              avcC: new Uint8Array(16),
              hardwareAccelerated: false,
              codec: 'avc1.42001F',
              totalFrames: 1,
              uniqueFrames: 1,
              paintedFrames: 1,
              paintMs: 2,
              encodeMs: 4,
              chunks: new Uint8Array([1, 2, 3, 4]),
              chunkSizes: [4],
              chunkFlags: [1],
              chunkRepeatCounts: [1],
            },
          });
        }
      }
    });

    const coordinator = new DirectBatchCoordinator();
    const jobId = crypto.randomUUID();
    const req1Id = crypto.randomUUID();
    const frame = { frameIndex: 0, timeMs: 0, shotId: IDS.shot, shotLocalTimeMs: 0 };
    const first = await coordinator.encodeBatch({
      requestId: req1Id,
      jobId,
      project: buildProject(),
      cameraMode: 'static',
      media: [],
      renderSettings: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1280, height: 720, fps: 24 },
      bitrateKbps: 4800,
      segments: [{ segmentIndex: 0, frames: [frame] }],
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // Software OpenH264 must pick CAVLC Baseline (avc1.42001F) ahead of High (avc1.64001F)
    expect(first.codec).toBe('avc1.42001F');
    const swProbes = probedCodecs.filter((p) => p.hw === 'prefer-software');
    expect(swProbes[0]?.codec).toBe('avc1.42001F');

    // Continuation batch omits project & media completely -> zero extra worker init!
    const second = await coordinator.encodeBatch({
      requestId: crypto.randomUUID(),
      previousRequestId: first.requestId,
      jobId,
      cameraMode: 'static',
      renderSettings: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1280, height: 720, fps: 24 },
      bitrateKbps: 4800,
      segments: [{ segmentIndex: 1, frames: [{ ...frame, frameIndex: 1 }] }],
    });
    expect(second.ok).toBe(true);
    expect(initCount).toBe(1);

    const run = (previousRequestId: string, maxWorkers: number) => coordinator.encodeBatch({
      requestId: crypto.randomUUID(), previousRequestId, jobId, maxWorkers,
      cameraMode: 'static',
      renderSettings: { ...DEFAULT_EXPORT_OUTPUT_CONFIGURATION, width: 1280, height: 720, fps: 24 },
      bitrateKbps: 4800,
      segments: [2, 3].map(segmentIndex => ({ segmentIndex, frames: [{ ...frame, frameIndex: segmentIndex }] })),
    });
    const wide = await run(second.requestId, 2);
    expect(wide.ok).toBe(true);
    expect(initCount).toBe(2);
    const narrow = await run(wide.requestId, 1);
    expect(narrow.ok).toBe(true);
    expect(retired).toBe(1);
    expect(initCount).toBe(2);
  });
});
