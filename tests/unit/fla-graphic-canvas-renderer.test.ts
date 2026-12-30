import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateFlaGraphicNodeCompositePlan,
  evaluateFlaGraphicVisual,
  FlaGraphicDefinitionSchema,
  resolveFlaGraphicSymbolChildren,
} from '../../src/domain';
import { renderFlaGraphicCanvas } from '../../src/renderer/features/canvas/flaGraphicCanvasRenderer';
import { adaptFlaXflDisplaySource } from '../../src/main/services/fla-static-snapshot-display-list-adapter';
import { resolveFlaDisplayList } from '../../src/main/services/fla-display-list-resolver';
import {
  extractFlaGraphicMaskPathData,
  extractFlaGraphicShapeCoverage,
} from '../../src/main/services/fla-static-snapshot-svg-builder';
import { captureFlaGraphicStructure } from '../../src/main/services/flaGraphicStructureCapture';
import { buildProjectWithAnimation } from './domain/testProject';
import { decomposeAffineMatrix } from '../../src/domain';

type DrawRecord = {
  image: unknown;
  alpha: number;
  compositeOperation: string;
  args: number[];
};

class FakeCanvasContext {
  globalAlpha = 1;
  globalCompositeOperation = 'source-over';
  fillStyle: string | CanvasGradient | CanvasPattern = '';
  draws: DrawRecord[] = [];
  setTransforms: number[][] = [];
  fills: string[] = [];
  readCount = 0;
  writtenPixels: number[] = [];
  private readonly stack: Array<{ alpha: number; operation: string }> = [];

  save(): void {
    this.stack.push({
      alpha: this.globalAlpha,
      operation: this.globalCompositeOperation,
    });
  }

  restore(): void {
    const saved = this.stack.pop();
    this.globalAlpha = saved?.alpha ?? 1;
    this.globalCompositeOperation = saved?.operation ?? 'source-over';
  }

  setTransform(...values: number[]): void {
    this.setTransforms.push(values);
  }

  clearRect(): void {}

  drawImage(image: unknown, ...args: number[]): void {
    this.draws.push({
      image,
      alpha: this.globalAlpha,
      compositeOperation: this.globalCompositeOperation,
      args,
    });
  }

  fill(path: Path2D): void {
    this.fills.push((path as unknown as { pathData: string }).pathData);
  }

  getImageData(): ImageData {
    this.readCount += 1;
    return { data: new Uint8ClampedArray([100, 80, 60, 255]) } as ImageData;
  }

  putImageData(imageData: ImageData): void {
    this.writtenPixels = [...imageData.data];
  }
}

class FakeCanvas {
  width = 0;
  height = 0;
  context = new FakeCanvasContext();

  getContext(): CanvasRenderingContext2D {
    return this.context as unknown as CanvasRenderingContext2D;
  }
}

class FakeImage {
  width = 8;
  height = 8;
}

class FakePath2D {
  constructor(readonly pathData: string) {}
}

function matrix(tx = 0, ty = 0) {
  return { a: 1, b: 0, c: 0, d: 1, tx, ty };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('shared FLA Graphic Canvas renderer', () => {
  it.each(['group', 'siblings'])('composites frame opacity once across overlapping %s after reopening', (kind) => {
    const members = '<DOMBitmapInstance libraryItemName="ink.png"/>'.repeat(2);
    const elements = kind === 'group' ? `<DOMGroup><members>${members}</members></DOMGroup>` : members;
    const adapted = adaptFlaXflDisplaySource(`<DOMDocument><timelines><DOMTimeline name="Scene"><layers>
      <DOMLayer name="Robe"><frames><DOMFrame index="0" duration="1">
        <frameColor><Color alphaMultiplier="0.6484375"/></frameColor><elements>${elements}</elements>
      </DOMFrame></frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>`, []);
    if (!adapted.ok) throw Error(adapted.message);
    const resolved = resolveFlaDisplayList({
      root: { kind: 'scene', name: 'Scene', frameContext: adapted.source.sceneTimelines[0]!.frameContext },
      symbols: adapted.source.symbols,
    });
    if (!resolved.ok) throw Error(resolved.message);
    const base = buildProjectWithAnimation().animations[0]!;
    const assetId = base.frames[0]!.assetId!;
    const structure = captureFlaGraphicStructure(resolved.displayList, {
      bitmapAssetMap: new Map([['ink.png', assetId]]),
    });
    const definition = FlaGraphicDefinitionSchema.parse(JSON.parse(JSON.stringify({
      ...base, kind: 'fla-graphic', durationMs: 1000 / base.source.sourceFps, structure,
      source: { ...base.source, endFrameIndex: 0 },
      frames: [{ ...base.frames[0]!, ordinal: 0, sourceFrameIndex: 0, createdBySequenceImport: false }],
    })));
    vi.stubGlobal('document', { createElement: () => new FakeCanvas() });
    const visual = evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'instance' })!;
    const image = new FakeImage() as unknown as CanvasImageSource;
    const { canvas } = renderFlaGraphicCanvas(visual, new Map([[assetId, image]]))!;
    const { draws } = (canvas as unknown as FakeCanvas).context;
    expect(draws).toHaveLength(1);
    expect(draws[0]!.alpha).toBe(0.6484375);
    expect((draws[0]!.image as FakeCanvas).context.draws.map(draw => draw.alpha)).toEqual([1, 1]);
  });

  it.each([
    { name: 'up', matrix: matrix(2, -40), rect: { x: -10, y: -50, width: 20, height: 60 } },
    { name: 'left', matrix: matrix(-40, 2), rect: { x: -42, y: -10, width: 52, height: 20 } },
    { name: 'fractional overflow', matrix: matrix(-40.25, 40.25), rect: { x: -43, y: -10, width: 53, height: 49 } },
    { name: 'right/down', matrix: matrix(40, 40), rect: { x: -10, y: -10, width: 56, height: 48 } },
    { name: 'scale/rotate', matrix: { a: 0, b: 3, c: -2, d: 0, tx: 2, ty: 2 }, rect: { x: -16, y: -10, width: 26, height: 26 } },
  ])('keeps a nested Child visible outside authored bounds: $name (#1092 B)', ({ matrix: childMatrix, rect }) => {
    const base = buildProjectWithAnimation().animations[0]!;
    const assetId = base.frames[0]!.assetId!;
    const definition = FlaGraphicDefinitionSchema.parse({
      ...base, kind: 'fla-graphic', durationMs: 1000 / base.source.sourceFps,
      source: { ...base.source, endFrameIndex: 0, canvas: { width: 20, height: 20 }, anchor: { x: 0, y: 0 } },
      frames: [{ ...base.frames[0]!, ordinal: 0, sourceFrameIndex: 0, createdBySequenceImport: false, sourceViewport: { x: 0, y: 0, width: 20, height: 20 } }],
      structure: { version: 1, symbolDefinitions: { child: {
        symbolRef: 'Child', children: [{ type: 'bitmap', id: 'bitmap', sourceAddress: 'child-bitmap', drawOrder: 0,
          localTransform: childMatrix, bitmapRef: 'child.png', assetId }],
      } }, frames: [{ ordinal: 0, layers: [{ name: 'Layer', nodes: [{
        type: 'group', id: 'group', groupId: 'group', drawOrder: 0, localTransform: matrix(3), children: [{
          type: 'symbol', id: 'symbol', symbolRef: 'Child', nestedDefinitionId: 'child', drawOrder: 0, localTransform: matrix(5),
        }],
      }] }] }] },
    });
    vi.stubGlobal('document', { createElement: () => new FakeCanvas() });
    const images = new Map([[assetId, new FakeImage() as unknown as CanvasImageSource]]);
    for (const mode of ['definition', 'instance', 'timeline']) {
      // Both a persisted Shared Definition and a sparse Instance override use
      // the same evaluated world bounds; selection keeps the authored origin.
      const restored = FlaGraphicDefinitionSchema.parse(JSON.parse(JSON.stringify(definition)));
      if (mode !== 'definition') restored.structure!.symbolDefinitions!.child!.children[0]!.localTransform = matrix();
      if (mode === 'timeline') restored.structure!.symbolDefinitions!.child!.timeline = { tracks: [{
        trackId: 'addr:child-bitmap', keyframes: [
          { timeMs: 0, easing: 'linear', transform: decomposeAffineMatrix(matrix()) },
          { timeMs: 1000, easing: 'linear', transform: decomposeAffineMatrix(childMatrix) },
        ],
      }] };
      const visual = evaluateFlaGraphicVisual({ definition: restored, frameOrdinal: 0, mode: mode === 'instance' ? 'instance' : 'definition', internalTimeMs: 1000,
        ...(mode === 'instance' ? { instanceTransformOverrides: { '0': { '["group","symbol","bitmap"]': childMatrix } } } : {}),
      })!;
      const raster = renderFlaGraphicCanvas(visual, images)!;
      for (const [key, value] of Object.entries(rect)) {
        expect(raster.rect[key as keyof typeof rect]).toBeCloseTo(value, 6);
      }
      const canvas = raster.canvas as unknown as FakeCanvas;
      expect(canvas.width).toBeGreaterThanOrEqual(rect.width);
      expect(canvas.height).toBeGreaterThanOrEqual(rect.height);
      expect(canvas.context.draws[0]?.image).toBe(images.get(assetId));
      const placement = canvas.context.setTransforms[0]!;
      expect(raster.rect.x + placement[4]!).toBeCloseTo(childMatrix.tx + 8 - 10, 6);
      expect(raster.rect.y + placement[5]!).toBeCloseTo(childMatrix.ty - 10, 6);
    }
  });

  it.each([true, false])('applies occurrence color once with structured frame = %s', (structured) => {
    const base = buildProjectWithAnimation().animations[0]!;
    const assetId = base.frames[0]!.assetId!;
    const definition = FlaGraphicDefinitionSchema.parse({
      ...base, kind: 'fla-graphic', durationMs: 1000 / base.source.sourceFps,
      source: { ...base.source, endFrameIndex: 0, canvas: { width: 20, height: 20 }, anchor: { x: 0, y: 0 } },
      frames: [{ ...base.frames[0]!, ordinal: 0, sourceFrameIndex: 0, createdBySequenceImport: false,
        offset: { x: 3, y: 4 }, sourceViewport: { x: 3, y: 4, width: 8, height: 8 } }],
      ...(structured ? { structure: { version: 1, frames: [{ ordinal: 0, layers: [{ name: 'Part', nodes: [{
        type: 'bitmap', id: 'bitmap', drawOrder: 0, localTransform: matrix(3, 4), bitmapRef: 'part.png', assetId,
      }] }] }] } } : {}),
    });
    vi.stubGlobal('document', { createElement: () => new FakeCanvas() });
    const images = new Map([[assetId, new FakeImage() as unknown as CanvasImageSource]]);
    const baseInput = { definition, frameOrdinal: 0, mode: 'instance' as const };
    const red = evaluateFlaGraphicVisual({ ...baseInput, instanceColor: {
      opacity: 0.5, rgbTransform: { multiplier: 0.5, offset: 0, channelOffsets: [64, 0, 0] },
    } })!;
    const bright = evaluateFlaGraphicVisual({ ...baseInput, instanceColor: {
      rgbTransform: { multiplier: 0.5, offset: 127.5 },
    } })!;
    const redRaster = renderFlaGraphicCanvas(red, images)!;
    const brightRaster = renderFlaGraphicCanvas(bright, images)!;
    expect(redRaster.rect).toEqual(structured
      ? { x: -10, y: -10, width: 20, height: 20 }
      : { x: -7, y: -6, width: 8, height: 8 });
    expect((redRaster.canvas as unknown as FakeCanvas).context.writtenPixels).toEqual([114, 40, 30, 128]);
    expect((brightRaster.canvas as unknown as FakeCanvas).context.writtenPixels).toEqual([178, 168, 158, 255]);
    expect((redRaster.canvas as unknown as FakeCanvas).context.readCount).toBe(1);
    expect(evaluateFlaGraphicVisual({ ...baseInput, mode: 'definition', instanceColor: red.instanceColor })?.instanceColor)
      .toBeUndefined();
  });

  it('reports small drawable bounds separately from the authored Graphic canvas', () => {
    const base = buildProjectWithAnimation().animations[0]!;
    const assetId = base.frames[0]!.assetId!;
    const definition = FlaGraphicDefinitionSchema.parse({
      ...base, kind: 'fla-graphic', durationMs: 1000 / base.source.sourceFps,
      source: { ...base.source, endFrameIndex: 0, canvas: { width: 1920, height: 1080 }, anchor: { x: 0, y: 0 } },
      frames: [{ ...base.frames[0]!, ordinal: 0, sourceFrameIndex: 0, createdBySequenceImport: false,
        sourceViewport: { x: 0, y: 0, width: 1920, height: 1080 } }],
      structure: { version: 1, frames: [{ ordinal: 0, layers: [{ name: 'Part', nodes: [{
        type: 'bitmap', id: 'bitmap', drawOrder: 0, localTransform: matrix(972, 568), bitmapRef: 'part.png', assetId,
      }] }] }] },
    });
    vi.stubGlobal('document', { createElement: () => new FakeCanvas() });
    const visual = evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'definition' })!;
    const raster = renderFlaGraphicCanvas(visual, new Map([[assetId, new FakeImage() as unknown as CanvasImageSource]]))!;
    expect(raster.rect).toEqual({ x: -960, y: -540, width: 1920, height: 1080 });
    expect(raster.visibleRect).toEqual({ x: 12, y: 28, width: 8, height: 8 });
    expect((raster.canvas as unknown as FakeCanvas).context.readCount).toBe(0);
  });

  it('composites a transformed nested mask, applies Symbol RGB transform and opacity, and keeps sibling fallback local', () => {
    const frameAssetId = 'a1000000-0000-4000-8000-000000000001';
    const bitmapAssetId = '10000000-0000-4000-8000-000000000001';
    const siblingAssetId = '10000000-0000-4000-8000-000000000002';
    const definition = FlaGraphicDefinitionSchema.parse({
      id: 'a0000000-0000-4000-8000-000000000001',
      kind: 'fla-graphic',
      name: 'Nested mask fixture',
      source: {
        basename: 'nested-mask.fla',
        sha256: 'a'.repeat(64),
        renderTargetId: 'nested-mask-target',
        targetKind: 'graphic-symbol',
        targetName: 'NestedMask',
        startFrameIndex: 0,
        endFrameIndex: 0,
        sourceFps: 24,
        canvas: { width: 20, height: 20 },
        anchor: { x: 0, y: 0 },
        documentCanvas: { width: 20, height: 20 },
      },
      durationMs: 1_000 / 24,
      frames: [{
        ordinal: 0,
        sourceFrameIndex: 0,
        assetId: frameAssetId,
        sha256: 'b'.repeat(64),
        sourceViewport: { x: 0, y: 0, width: 20, height: 20 },
        offset: { x: 0, y: 0 },
        startMs: 0,
        durationMs: 1_000 / 24,
        createdBySequenceImport: false,
      }],
      structure: {
        version: 1,
        frames: [{
          ordinal: 0,
          layers: [{
            name: 'artwork',
            nodes: [{
              type: 'group',
              id: 'group',
              drawOrder: 0,
              localTransform: matrix(3),
              groupId: 'group-ref',
              children: [
                {
                  type: 'symbol',
                  id: 'symbol',
                  drawOrder: 0,
                  localTransform: matrix(5),
                  symbolRef: 'Symbol',
                  opacity: 0.4,
                  rgbTransform: { multiplier: 0.5, offset: 10 },
                  clipPaths: [{
                    shapes: [{
                      shapeId: 'mask-shape',
                      worldTransform: matrix(7),
                      parentLocalTransform: matrix(4),
                      pathData: ['M0 0L8 0L8 8Z'],
                    }],
                  }],
                  children: [{
                    type: 'bitmap',
                    id: 'masked-bitmap',
                    drawOrder: 0,
                    localTransform: matrix(2),
                    bitmapRef: 'Library/masked.png',
                    assetId: bitmapAssetId,
                  }],
                },
                {
                  type: 'bitmap',
                  id: 'visible-sibling',
                  drawOrder: 1,
                  localTransform: matrix(12),
                  bitmapRef: 'Library/sibling.png',
                  assetId: siblingAssetId,
                },
                {
                  type: 'opaque',
                  id: 'unsafe-opaque',
                  drawOrder: 2,
                  localTransform: matrix(15),
                  opaqueKind: 'filter',
                },
              ],
            }],
          }],
        }],
      },
    });
    const visual = evaluateFlaGraphicVisual({
      definition,
      frameOrdinal: 0,
      mode: 'instance',
    });
    if (!visual) throw new Error('Expected evaluated FLA Graphic visual.');

    const canvases: FakeCanvas[] = [];
    vi.stubGlobal('document', {
      createElement: () => {
        const canvas = new FakeCanvas();
        canvases.push(canvas);
        return canvas;
      },
    });
    vi.stubGlobal('Path2D', FakePath2D);
    const bitmap = new FakeImage() as unknown as CanvasImageSource;
    const sibling = new FakeImage() as unknown as CanvasImageSource;
    const rendered = renderFlaGraphicCanvas(visual, new Map([
      [bitmapAssetId, bitmap],
      [siblingAssetId, sibling],
    ]));

    const output = rendered!.canvas as unknown as FakeCanvas;
    const symbolCanvas = canvases[1]!;
    const maskCanvas = canvases[2]!;
    expect(output.context.draws).toHaveLength(2);
    expect(output.context.draws[0]).toMatchObject({ image: symbolCanvas, alpha: 0.4 });
    expect(output.context.draws[1]).toMatchObject({ image: sibling, alpha: 1 });
    expect(symbolCanvas.context.draws[0]?.image).toBe(bitmap);
    expect(symbolCanvas.context.draws.some((draw) =>
      draw.image === maskCanvas && draw.compositeOperation === 'destination-in',
    )).toBe(true);
    expect(maskCanvas.context.fills).toEqual(['M0 0L8 0L8 8Z']);
    expect(maskCanvas.context.setTransforms).toContainEqual([1, 0, 0, 1, 7, 0]);
    expect(symbolCanvas.context.readCount).toBe(1);
    expect(symbolCanvas.context.writtenPixels).toEqual([60, 50, 40, 255]);
  });

  it.each([
    { blendMode: 'multiply' as const, expectedOp: 'multiply' },
    { blendMode: 'screen' as const, expectedOp: 'screen' },
    { blendMode: 'add' as const, expectedOp: 'lighter' },
  ])(
    'composites $blendMode (-> $expectedOp) against out-of-group and in-group backdrops with opaque/semi-transparent overlays and R01 outer color isolation (#1296)',
    ({ blendMode, expectedOp }) => {
      const frameAssetId = 'b1000000-0000-4000-8000-000000000001';
      const bgAssetId = '20000000-0000-4000-8000-000000000001';
      const overlayAssetId = '20000000-0000-4000-8000-000000000002';
      const makeDef = (options: {
        withBackdrop: boolean;
        opacity: number;
        isolateParent: boolean;
      }) =>
        FlaGraphicDefinitionSchema.parse({
          id: 'b0000000-0000-4000-8000-000000000001',
          kind: 'fla-graphic',
          name: `Blend-${blendMode}`,
          source: {
            basename: 'blend.fla',
            sha256: 'c'.repeat(64),
            renderTargetId: 'blend-target',
            targetKind: 'graphic-symbol',
            targetName: 'BlendHost',
            startFrameIndex: 0,
            endFrameIndex: 0,
            sourceFps: 24,
            canvas: { width: 20, height: 20 },
            anchor: { x: 0, y: 0 },
            documentCanvas: { width: 20, height: 20 },
          },
          durationMs: 1_000 / 24,
          frames: [{
            ordinal: 0,
            sourceFrameIndex: 0,
            assetId: frameAssetId,
            sha256: 'd'.repeat(64),
            sourceViewport: { x: 0, y: 0, width: 20, height: 20 },
            offset: { x: 0, y: 0 },
            startMs: 0,
            durationMs: 1_000 / 24,
            createdBySequenceImport: false,
          }],
          structure: {
            version: 1,
            frames: [{
              ordinal: 0,
              layers: [{
                name: 'blend-layer',
                nodes: [
                  ...(options.withBackdrop
                    ? [{
                        type: 'bitmap' as const,
                        id: 'backdrop',
                        drawOrder: 0,
                        localTransform: matrix(0, 0),
                        bitmapRef: 'bg.png',
                        assetId: bgAssetId,
                      }]
                    : []),
                  {
                    type: 'symbol' as const,
                    id: 'parent-wrapper',
                    drawOrder: options.withBackdrop ? 1 : 0,
                    localTransform: matrix(0, 0),
                    symbolRef: 'Wrapper',
                    ...(options.isolateParent ? { opacity: 0.8 } : {}),
                    children: [
                      ...(options.isolateParent
                        ? [{
                            type: 'bitmap' as const,
                            id: 'in-group-bg',
                            drawOrder: 0,
                            localTransform: matrix(0, 0),
                            bitmapRef: 'bg.png',
                            assetId: bgAssetId,
                          }]
                        : []),
                      {
                        type: 'symbol' as const,
                        id: 'blended-overlay',
                        drawOrder: options.isolateParent ? 1 : 0,
                        localTransform: matrix(2, 2),
                        symbolRef: 'Overlay',
                        blendMode,
                        opacity: options.opacity,
                        children: [{
                          type: 'bitmap' as const,
                          id: 'overlay-bmp',
                          drawOrder: 0,
                          localTransform: matrix(0, 0),
                          bitmapRef: 'overlay.png',
                          assetId: overlayAssetId,
                        }],
                      },
                    ],
                  },
                ],
              }],
            }],
          },
        });

      const bgImage = new FakeImage() as unknown as CanvasImageSource;
      const overlayImage = new FakeImage() as unknown as CanvasImageSource;
      const imageMap = new Map([
        [bgAssetId, bgImage],
        [overlayAssetId, overlayImage],
      ]);

      // 1) Out-of-group backdrop + semi-transparent overlay + R01 outer instanceColor:
      //    Plain parent wrapper is NOT isolated (needsComposite === false), so blended child
      //    composites directly onto root output canvas with globalCompositeOperation = expectedOp!
      const outCanvases: FakeCanvas[] = [];
      vi.stubGlobal('document', {
        createElement: () => {
          const canvas = new FakeCanvas();
          outCanvases.push(canvas);
          return canvas;
        },
      });
      const outVisual = evaluateFlaGraphicVisual({
        definition: makeDef({ withBackdrop: true, opacity: 0.5, isolateParent: false }),
        frameOrdinal: 0,
        mode: 'instance',
        instanceColor: { opacity: 0.75, rgbTransform: { multiplier: 0.5, offset: 20 } },
      })!;
      const parentNode = outVisual.layers![0]!.nodes[1]!;
      const blendedNode = parentNode.children[0]!;
      expect(evaluateFlaGraphicNodeCompositePlan(parentNode)).toMatchObject({
        needsComposite: false,
        blendMode: 'normal',
        canvasCompositeOperation: 'source-over',
      });
      expect(evaluateFlaGraphicNodeCompositePlan(blendedNode)).toMatchObject({
        needsComposite: true,
        blendMode,
        canvasCompositeOperation: expectedOp,
        opacity: 0.5,
      });

      const outRendered = renderFlaGraphicCanvas(outVisual, imageMap)!;
      const rootCanvas = outRendered.canvas as unknown as FakeCanvas;
      // Only 2 canvases created: root output + blended overlay scratch (plain parent NOT isolated!).
      expect(outCanvases).toHaveLength(2);
      const overlayScratch = outCanvases[1]!;
      expect(rootCanvas.context.draws).toHaveLength(2);
      expect(rootCanvas.context.draws[0]).toMatchObject({
        image: bgImage,
        alpha: 1,
        compositeOperation: 'source-over',
      });
      expect(rootCanvas.context.draws[1]).toMatchObject({
        image: overlayScratch,
        alpha: 0.5,
        compositeOperation: expectedOp,
      });
      // R01 outer instanceColor applied ONCE to root output canvas, never to scratch.
      expect(rootCanvas.context.readCount).toBe(1);
      expect(overlayScratch.context.readCount).toBe(0);

      // 2) In-group backdrop (isolated parent with opacity 0.8) + opaque overlay:
      const inCanvases: FakeCanvas[] = [];
      vi.stubGlobal('document', {
        createElement: () => {
          const canvas = new FakeCanvas();
          inCanvases.push(canvas);
          return canvas;
        },
      });
      const inVisual = evaluateFlaGraphicVisual({
        definition: makeDef({ withBackdrop: false, opacity: 1, isolateParent: true }),
        frameOrdinal: 0,
        mode: 'instance',
      })!;
      const inRendered = renderFlaGraphicCanvas(inVisual, imageMap)!;
      const inRoot = inRendered.canvas as unknown as FakeCanvas;
      // 3 canvases: root + isolated parent scratch + blended child scratch.
      expect(inCanvases).toHaveLength(3);
      const parentScratch = inCanvases[1]!;
      const childScratch = inCanvases[2]!;
      expect(parentScratch.context.draws[0]).toMatchObject({
        image: bgImage,
        compositeOperation: 'source-over',
      });
      expect(parentScratch.context.draws[1]).toMatchObject({
        image: childScratch,
        alpha: 1,
        compositeOperation: expectedOp,
      });
      expect(inRoot.context.draws[0]).toMatchObject({
        image: parentScratch,
        alpha: 0.8,
        compositeOperation: 'source-over',
      });

      // 3) Transparent background (no backdrop): overlay still composites onto empty canvas with expectedOp.
      const transparentCanvases: FakeCanvas[] = [];
      vi.stubGlobal('document', {
        createElement: () => {
          const canvas = new FakeCanvas();
          transparentCanvases.push(canvas);
          return canvas;
        },
      });
      const transparentVisual = evaluateFlaGraphicVisual({
        definition: makeDef({ withBackdrop: false, opacity: 1, isolateParent: false }),
        frameOrdinal: 0,
        mode: 'instance',
      })!;
      const transparentRendered = renderFlaGraphicCanvas(transparentVisual, imageMap)!;
      const transparentRoot = transparentRendered.canvas as unknown as FakeCanvas;
      expect(transparentRoot.context.draws).toHaveLength(1);
      expect(transparentRoot.context.draws[0]).toMatchObject({
        alpha: 1,
        compositeOperation: expectedOp,
      });
    },
  );

  it('applies full 4-channel RGBA with positive alphaOffset only inside valid coverage without tinting canvas padding (E-F03)', () => {
    const base = buildProjectWithAnimation().animations[0]!;
    const assetId = base.frames[0]!.assetId!;
    const definition = FlaGraphicDefinitionSchema.parse({
      ...base,
      kind: 'fla-graphic',
      durationMs: 1000 / base.source.sourceFps,
      source: { ...base.source, endFrameIndex: 0, canvas: { width: 20, height: 20 }, anchor: { x: 0, y: 0 } },
      frames: [{
        ...base.frames[0]!, ordinal: 0, sourceFrameIndex: 0, createdBySequenceImport: false,
        offset: { x: 0, y: 0 }, sourceViewport: { x: 0, y: 0, width: 20, height: 20 },
      }],
      structure: {
        version: 1,
        frames: [{
          ordinal: 0,
          layers: [{
            name: 'BitmapLayer',
            nodes: [{
              type: 'symbol',
              id: 'sym-rgba',
              drawOrder: 0,
              localTransform: matrix(2, 2),
              symbolRef: 'Tile',
              rgbaTransform: { multipliers: [2, 0.5, 1, 0.5], offsets: [-20, 30, 0, 100] },
              children: [{
                type: 'bitmap',
                id: 'bmp',
                drawOrder: 0,
                localTransform: matrix(0, 0),
                bitmapRef: 'tile.png',
                assetId,
              }],
            }],
          }],
        }],
      },
    });
    // Pixel 0: opaque [150, 80, 40, 255] inside bitmap
    // Pixel 1: interior transparent bitmap texel [0, 0, 0, 0] with coverage alpha=255
    // Pixel 2: semi-transparent edge [100, 60, 20, 128] inside bitmap
    // Pixel 3: outside canvas padding [0, 0, 0, 0] with coverage alpha=0
    const createdCanvases: Array<{ fillRects: number[][]; written: number[] }> = [];
    let canvasOrdinal = 0;
    vi.stubGlobal('document', {
      createElement: () => {
        const ordinal = canvasOrdinal++;
        const state = { fillRects: [] as number[][], written: [] as number[] };
        createdCanvases.push(state);
        const ctx = {
          globalAlpha: 1,
          globalCompositeOperation: 'source-over',
          fillStyle: '',
          save() {},
          restore() {},
          setTransform() {},
          clearRect() {},
          drawImage() {},
          fillRect(...args: number[]) { state.fillRects.push(args); },
          getImageData() {
            if (ordinal === 2) {
              // Coverage canvas: pixels 0, 1, 2 are covered; pixel 3 is outer canvas padding
              expect(ctx.fillStyle).toBe('#000000');
              return { data: new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 0]) };
            }
            return { data: new Uint8ClampedArray([150, 80, 40, 255, 0, 0, 0, 0, 100, 60, 20, 128, 0, 0, 0, 0]) };
          },
          putImageData(img: { data: Uint8ClampedArray }) { state.written = Array.from(img.data); },
        };
        return { width: 0, height: 0, getContext: () => ctx };
      },
    });
    const visual = evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'instance' })!;
    renderFlaGraphicCanvas(visual, new Map([[assetId, new FakeImage() as unknown as CanvasImageSource]]));
    // Canvas 0 = root, Canvas 1 = symbol scratch, Canvas 2 = symbol coverage scratch
    expect(createdCanvases[2]!.fillRects).toEqual([[0, 0, 8, 8]]);
    expect(createdCanvases[1]!.written).toEqual([
      255, 70, 40, 228, // pixel 0: clamp(150*2-20)=255, 80*0.5+30=70, 40, round(255*0.5+100)=228
      0, 30, 0, 100,    // pixel 1: interior transparent bitmap texel receives +100 alpha & +30 green
      180, 60, 20, 164, // pixel 2: semi-transparent edge clamped cleanly
      0, 0, 0, 0,       // pixel 3: outer canvas padding stays completely transparent (no tinted rect!)
    ]);
  });

  it('restores positive alphaOffset strictly inside real XFL ordinary opaque shape geometry, excluding holes, mask exterior, and scratch padding (E-F09)', () => {
    // Real XFL shape: 20x20 outer square [0..20, 0..20] with 8x8 interior hole [6..14, 6..14],
    // filled with alpha="0" (0-alpha geometry), masked by [0..16, 0..20], NO vector edit overrides!
    const ringSymbol = {
      name: 'ZeroAlphaRing.xml',
      xml: `<DOMSymbolItem name="ZeroAlphaRing" symbolType="graphic"><timeline><DOMTimeline name="ZeroAlphaRing"><layers>
        <DOMLayer name="MaskLayer" layerType="mask"><frames><DOMFrame index="0"><elements>
          <DOMShape>
            <fills><FillStyle index="1"><SolidColor color="#000000"/></FillStyle></fills>
            <edges><Edge fillStyle1="1" edges="!0 0|320 0|320 400|0 400|0 0"/></edges>
          </DOMShape>
        </elements></DOMFrame></frames></DOMLayer>
        <DOMLayer name="RingLayer" parentLayerIndex="0"><frames><DOMFrame index="0"><elements>
          <DOMShape>
            <fills><FillStyle index="1"><SolidColor color="#112233" alpha="0"/></FillStyle></fills>
            <edges>
              <Edge fillStyle1="1" edges="!0 0|400 0|400 400|0 400|0 0"/>
              <Edge fillStyle1="1" edges="!120 120|120 280|280 280|280 120|120 120"/>
            </edges>
          </DOMShape>
        </elements></DOMFrame></frames></DOMLayer>
      </layers></DOMTimeline></timeline></DOMSymbolItem>`,
    };
    const hostDoc = `<DOMDocument width="30" height="30" frameRate="24"><timelines><DOMTimeline name="Scene 1"><layers>
      <DOMLayer name="Host"><frames><DOMFrame index="0"><elements>
        <DOMSymbolInstance libraryItemName="ZeroAlphaRing" symbolType="graphic">
          <matrix><Matrix tx="0" ty="0"/></matrix>
          <color><Color redOffset="120" alphaOffset="180"/></color>
        </DOMSymbolInstance>
      </elements></DOMFrame></frames></DOMLayer>
    </layers></DOMTimeline></timelines></DOMDocument>`;
    const adapted = adaptFlaXflDisplaySource(hostDoc, [ringSymbol]);
    if (!adapted.ok) throw new Error(adapted.message);
    const scene = adapted.source.sceneTimelines[0]!;
    const resolved = resolveFlaDisplayList({
      root: { kind: 'scene', name: scene.name, frameContext: scene.frameContext },
      symbols: adapted.source.symbols,
    });
    if (!resolved.ok) throw new Error(resolved.message);

    // Collect real mask & shape coverage pathData from the XFL shape blocks:
    const clipPathShapePathData = new Map<string, readonly string[]>();
    for (const [shapeId, shapeBlock] of adapted.source.shapeBlocks) {
      const maskPaths = extractFlaGraphicMaskPathData({
        shapeBlock,
        shapeId,
        renderTargetId: 'rt-ef09',
        frameIndex: 0,
      });
      if (maskPaths?.length) clipPathShapePathData.set(shapeId, maskPaths);
    }

    const base = buildProjectWithAnimation().animations[0]!;
    const assetId = base.frames[0]!.assetId!;
    const captured = captureFlaGraphicStructure(resolved.displayList, {
      fallbackAssetId: assetId,
      resolveIsolatedShape: () => ({ scope: 'subtree', viewBox: { x: 0, y: 0, width: 20, height: 20 } }),
      resolveShapeCoverage: (node) => {
        const shapeBlock = adapted.source.shapeBlocks.get(node.shapeId);
        return shapeBlock
          ? extractFlaGraphicShapeCoverage({
              shapeBlock,
              shapeId: node.shapeId,
              renderTargetId: 'rt-ef09',
              frameIndex: 0,
            })
          : undefined;
      },
      clipPathShapePathData,
    });

    // Save/Reopen round-trip through formal Zod schema:
    const definition = FlaGraphicDefinitionSchema.parse(JSON.parse(JSON.stringify({
      ...base,
      kind: 'fla-graphic',
      durationMs: 1000 / base.source.sourceFps,
      source: { ...base.source, endFrameIndex: 0, canvas: { width: 30, height: 30 }, anchor: { x: 0, y: 0 } },
      frames: [{
        ...base.frames[0]!, ordinal: 0, sourceFrameIndex: 0, createdBySequenceImport: false,
        offset: { x: 0, y: 0 }, sourceViewport: { x: 0, y: 0, width: 30, height: 30 },
      }],
      structure: captured,
    })));

    const symNode = definition.structure!.frames[0]!.layers[0]!.nodes[0]!;
    expect(symNode.type).toBe('symbol');
    if (symNode.type !== 'symbol') throw new Error('expected symbol');
    const shapeNode = resolveFlaGraphicSymbolChildren(symNode, definition.structure)[0]!;
    expect(shapeNode.type).toBe('opaque');
    if (shapeNode.type !== 'opaque') throw new Error('expected opaque shape');
    expect(shapeNode.opaqueKind).toBe('shape');
    expect(shapeNode.coveragePathData?.length).toBeGreaterThan(0);

    // Real 2D software nonzero-winding rasterizer backing canvas operations (no mocked getImageData!):
    const pointInNonzero = (px: number, py: number, rings: ReadonlyArray<ReadonlyArray<[number, number]>>): boolean => {
      let winding = 0;
      for (const ring of rings) {
        for (let i = 0; i < ring.length; i += 1) {
          const [x1, y1] = ring[i]!;
          const [x2, y2] = ring[(i + 1) % ring.length]!;
          if (y1 <= py) {
            if (y2 > py && (x2 - x1) * (py - y1) - (px - x1) * (y2 - y1) > 0) winding += 1;
          } else if (y2 <= py && (x2 - x1) * (py - y1) - (px - x1) * (y2 - y1) < 0) {
            winding -= 1;
          }
        }
      }
      return winding !== 0;
    };

    const parsePathRings = (pathD: string): Array<Array<[number, number]>> => {
      const tokens = pathD.match(/[MLZ]|[-+]?(?:\d+(?:\.\d*)?|\.\d+)/giu) ?? [];
      const rings: Array<Array<[number, number]>> = [];
      let current: Array<[number, number]> = [];
      let idx = 0;
      let cmd = '';
      while (idx < tokens.length) {
        const tok = tokens[idx]!;
        if (/^[MLZ]$/iu.test(tok)) {
          cmd = tok.toUpperCase();
          idx += 1;
          if (cmd === 'Z') {
            if (current.length) rings.push(current);
            current = [];
          }
          continue;
        }
        const x = Number(tokens[idx++]!);
        const y = Number(tokens[idx++]!);
        if (cmd === 'M') {
          if (current.length) rings.push(current);
          current = [[x, y]];
          cmd = 'L';
        } else if (cmd === 'L') {
          current.push([x, y]);
        }
      }
      if (current.length) rings.push(current);
      return rings;
    };

    class SoftwarePath2D {
      readonly rings: Array<Array<[number, number]>>;
      constructor(d: string) { this.rings = parsePathRings(d); }
    }
    vi.stubGlobal('Path2D', SoftwarePath2D);

    interface SwCanvas {
      width: number;
      height: number;
      pixels: Uint8ClampedArray;
      getContext: () => unknown;
    }

    vi.stubGlobal('document', {
      createElement: () => {
        const c: SwCanvas = {
          width: 30,
          height: 30,
          pixels: new Uint8ClampedArray(30 * 30 * 4),
          getContext: () => ctx,
        };
        let tx = 0;
        let ty = 0;
        const stack: Array<[number, number]> = [];
        let rings: Array<Array<[number, number]>> = [];
        let curRing: Array<[number, number]> = [];
        const ensureBuf = () => {
          if (c.pixels.length !== c.width * c.height * 4) {
            c.pixels = new Uint8ClampedArray(c.width * c.height * 4);
          }
        };
        const ctx = {
          globalAlpha: 1,
          globalCompositeOperation: 'source-over',
          fillStyle: '#ffffff',
          save() { stack.push([tx, ty]); },
          restore() { const s = stack.pop(); if (s) [tx, ty] = s; },
          setTransform(_a: number, _b: number, _c: number, _d: number, e: number, f: number) { tx = e; ty = f; },
          translate(dx: number, dy: number) { tx += dx; ty += dy; },
          clearRect() { ensureBuf(); c.pixels.fill(0); },
          beginPath() { rings = []; curRing = []; },
          moveTo(x: number, y: number) { if (curRing.length) rings.push(curRing); curRing = [[x, y]]; },
          lineTo(x: number, y: number) { curRing.push([x, y]); },
          closePath() { if (curRing.length) rings.push(curRing); curRing = []; },
          fill(pathOrRule?: SoftwarePath2D | string) {
            ensureBuf();
            const targetRings = pathOrRule instanceof SoftwarePath2D ? pathOrRule.rings : rings;
            const rgb = Number.parseInt(ctx.fillStyle.slice(1), 16);
            const shifted = targetRings.map((r) => r.map(([x, y]): [number, number] => [x + tx, y + ty]));
            for (let y = 0; y < c.height; y += 1) {
              for (let x = 0; x < c.width; x += 1) {
                if (pointInNonzero(x + 0.5, y + 0.5, shifted)) {
                  const i = (y * c.width + x) * 4;
                  c.pixels[i] = (rgb >> 16) & 255;
                  c.pixels[i + 1] = (rgb >> 8) & 255;
                  c.pixels[i + 2] = rgb & 255;
                  c.pixels[i + 3] = 255;
                }
              }
            }
          },
          drawImage(src: SwCanvas | FakeImage) {
            ensureBuf();
            if (!('pixels' in src)) return; // 0-alpha fallback SVG draws zero alpha pixels
            for (let i = 0; i < c.pixels.length; i += 4) {
              if (ctx.globalCompositeOperation === 'destination-in') {
                const ma = src.pixels[i + 3]! / 255;
                c.pixels[i + 3] = Math.round(c.pixels[i + 3]! * ma);
              } else if (src.pixels[i + 3]! > 0) {
                c.pixels[i] = src.pixels[i]!;
                c.pixels[i + 1] = src.pixels[i + 1]!;
                c.pixels[i + 2] = src.pixels[i + 2]!;
                c.pixels[i + 3] = Math.round(src.pixels[i + 3]! * ctx.globalAlpha);
              }
            }
          },
          getImageData(_x: number, _y: number, w: number, h: number) {
            ensureBuf();
            return { data: new Uint8ClampedArray(c.pixels.subarray(0, w * h * 4)) };
          },
          putImageData(img: { data: Uint8ClampedArray }) {
            ensureBuf();
            c.pixels.set(img.data);
          },
        };
        return c;
      },
    });

    const visual = evaluateFlaGraphicVisual({ definition, frameOrdinal: 0, mode: 'instance' })!;
    const rendered = renderFlaGraphicCanvas(
      visual,
      new Map([[assetId, new FakeImage() as unknown as CanvasImageSource]]),
    )!;
    const out = rendered.canvas as unknown as SwCanvas;
    const pixelAt = (x: number, y: number) => {
      const i = (y * out.width + x) * 4;
      return [out.pixels[i], out.pixels[i + 1], out.pixels[i + 2], out.pixels[i + 3]];
    };

    // Inside 0-alpha ring AND inside [0..16] mask => restored to [137, 34, 51, 180]:
    expect(pixelAt(3, 10)).toEqual([137, 34, 51, 180]);
    // Inside interior hole [6..14, 6..14] => stays completely transparent:
    expect(pixelAt(10, 10)).toEqual([0, 0, 0, 0]);
    // Inside ring [16..20] but OUTSIDE mask [0..16] => clipped cleanly to transparent:
    expect(pixelAt(18, 10)).toEqual([0, 0, 0, 0]);
    // Outside shape in canvas margin [25, 25] => stays transparent (no scratch rect tinting!):
    expect(pixelAt(25, 25)).toEqual([0, 0, 0, 0]);

    // Two instances sharing the same Definition with independent instanceColor render independently:
    const instA = evaluateFlaGraphicVisual({
      definition,
      frameOrdinal: 0,
      mode: 'instance',
      instanceColor: { rgbaTransform: { multipliers: [1, 1, 1, 1], offsets: [0, 80, 0, 0] } },
    })!;
    const instB = evaluateFlaGraphicVisual({
      definition,
      frameOrdinal: 0,
      mode: 'instance',
      instanceColor: { rgbaTransform: { multipliers: [1, 1, 1, 1], offsets: [0, 0, 90, 0] } },
    })!;
    const outA = renderFlaGraphicCanvas(instA, new Map([[assetId, new FakeImage() as unknown as CanvasImageSource]]))!.canvas as unknown as SwCanvas;
    const outB = renderFlaGraphicCanvas(instB, new Map([[assetId, new FakeImage() as unknown as CanvasImageSource]]))!.canvas as unknown as SwCanvas;
    const idx = (10 * outA.width + 3) * 4;
    expect([outA.pixels[idx], outA.pixels[idx + 1], outA.pixels[idx + 2], outA.pixels[idx + 3]]).toEqual([137, 114, 51, 180]);
    expect([outB.pixels[idx], outB.pixels[idx + 1], outB.pixels[idx + 2], outB.pixels[idx + 3]]).toEqual([137, 34, 141, 180]);
  });
});
