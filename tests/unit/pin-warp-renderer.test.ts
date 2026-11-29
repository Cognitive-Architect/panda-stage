import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  evaluatePinWarpMesh,
  pinWarpRectForImage,
  seedPinWarpPoints,
  type EvaluatedPinWarpMesh,
  type LayerVisualPart,
  type LayerVisualParts,
  type PinWarpPoint,
} from '../../src/domain';
import {
  drawPinWarpImage,
  isFoldedPinWarpMesh,
  isRestPinWarpMesh,
  pinWarpMeshDrawBounds,
  resolvePinWarpDrawBounds,
  resolvePinWarpDrawPlan,
  resolvePinWarpMesh,
  type PinWarpCanvas2D,
  type PinWarpDrawOptions,
  type PinWarpScratchCanvasFactory,
  type PinWarpScratchSurface,
} from '../../src/renderer/stage/pinWarpCanvas';

const IMAGE_RECT = pinWarpRectForImage(400, 300)!;

function restMesh(): EvaluatedPinWarpMesh {
  const restPins = seedPinWarpPoints(IMAGE_RECT);
  const result = evaluatePinWarpMesh({
    restPins,
    pins: restPins.map((pin) => ({ x: pin.x, y: pin.y })),
    mesh: { columns: 3, rows: 2 },
    rect: IMAGE_RECT,
  });
  if (result.status !== 'valid') throw new Error('expected a valid rest mesh');
  return result.mesh;
}

function deformedMesh(): EvaluatedPinWarpMesh {
  const restPins = seedPinWarpPoints(IMAGE_RECT);
  const pins = restPins.map((pin, index) =>
    index === 1 ? { x: pin.x + 24, y: pin.y + 60 } : pin,
  );
  const result = evaluatePinWarpMesh({
    restPins,
    pins,
    mesh: { columns: 3, rows: 2 },
    rect: IMAGE_RECT,
  });
  if (result.status !== 'valid') throw new Error('expected a valid mesh');
  return result.mesh;
}

/** Scaled-out mesh: the deformation expands beyond the rest rect on every side. */
function expandedMesh(): EvaluatedPinWarpMesh {
  const restPins = seedPinWarpPoints(IMAGE_RECT);
  const pins = restPins.map((pin) => ({ x: pin.x * 1.5, y: pin.y * 1.5 }));
  const result = evaluatePinWarpMesh({
    restPins,
    pins,
    mesh: { columns: 3, rows: 2 },
    rect: IMAGE_RECT,
  });
  if (result.status !== 'valid') throw new Error('expected a valid expanded mesh');
  return result.mesh;
}

/**
 * Folded mesh (#1479 G1): the top-middle pin is dragged far down, which inverts
 * destination triangles, so genuinely overlapping triangles exist.
 */
function foldedMesh(): EvaluatedPinWarpMesh {
  const restPins = seedPinWarpPoints(IMAGE_RECT);
  const pins = restPins.map((pin, index) =>
    index === 1 ? { x: pin.x, y: pin.y + 600 } : pin,
  );
  const result = evaluatePinWarpMesh({
    restPins,
    pins,
    mesh: { columns: 3, rows: 2 },
    rect: IMAGE_RECT,
  });
  if (result.status !== 'valid') throw new Error('expected a valid folded mesh');
  if (result.mesh.flippedTriangleCount === 0) {
    throw new Error('expected the fixture to fold the mesh');
  }
  return result.mesh;
}

function ordinaryVisual(
  overrides: Partial<LayerVisualPart> = {},
): Pick<LayerVisualParts, 'kind' | 'parts'> {
  return {
    kind: 'ordinary-image',
    parts: [
      {
        partId: 'layer:single',
        ownerLayerId: 'layer',
        slot: 'single',
        source: { kind: 'asset', assetId: 'asset' },
        assetId: 'asset',
        localRect: IMAGE_RECT,
        rotationDeg: 0,
        flipX: false,
        drawOrder: 0,
        ownerZIndex: 0,
        ...overrides,
      },
    ],
  };
}

interface FakeDrawImageRecord {
  readonly image: unknown;
  readonly args: readonly number[];
  readonly compositeOperation: GlobalCompositeOperation;
  readonly clip: readonly number[] | null;
}

/** Records Canvas 2D calls; the clip stack models save/restore faithfully. */
class FakeCanvas2D implements PinWarpCanvas2D {
  stack: string[] = [];
  saves = 0;
  restores = 0;
  clips = 0;
  transforms: number[][] = [];
  draws: FakeDrawImageRecord[] = [];
  clippedTriangles: number[][] = [];
  globalCompositeOperation: GlobalCompositeOperation = 'source-over';
  private currentPath: number[] = [];
  private activeClip: number[] | null = null;
  private clipStack: (number[] | null)[] = [];

  constructor(
    private readonly deviceTransform = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
  ) {}

  save(): void {
    this.saves += 1;
    this.stack.push('save');
    this.clipStack.push(this.activeClip);
  }

  restore(): void {
    this.restores += 1;
    this.stack.pop();
    this.activeClip = this.clipStack.pop() ?? null;
  }

  beginPath(): void {
    this.currentPath = [];
  }

  moveTo(x: number, y: number): void {
    this.currentPath.push(x, y);
  }

  lineTo(x: number, y: number): void {
    this.currentPath.push(x, y);
  }

  closePath(): void {
    // no-op for the fake
  }

  clip(): void {
    this.clips += 1;
    this.activeClip = [...this.currentPath];
    this.clippedTriangles.push([...this.currentPath]);
  }

  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.transforms.push([a, b, c, d, e, f]);
  }

  drawImage(
    image: CanvasImageSource,
    dx: number,
    dy: number,
    dWidth?: number,
    dHeight?: number,
  ): void {
    this.draws.push({
      image,
      args: dWidth === undefined ? [dx, dy] : [dx, dy, dWidth, dHeight ?? 0],
      compositeOperation: this.globalCompositeOperation,
      clip: this.activeClip ? [...this.activeClip] : null,
    });
  }

  getTransform(): { a: number; b: number; c: number; d: number; e: number; f: number } {
    return this.deviceTransform;
  }
}

class FakeScratchFactory {
  readonly surfaces: { canvas: CanvasImageSource; context: FakeCanvas2D }[] = [];
  readonly sizes: [number, number][] = [];

  readonly create: PinWarpScratchCanvasFactory = (width, height) => {
    const context = new FakeCanvas2D();
    const canvas = { scratchIndex: this.surfaces.length } as unknown as CanvasImageSource;
    this.surfaces.push({ canvas, context });
    this.sizes.push([width, height]);
    return { canvas, context } satisfies PinWarpScratchSurface;
  };
}

const fakeImage = { width: 400, height: 300 } as unknown as CanvasImageSource;

function pointInTriangle(
  point: { x: number; y: number },
  triangle: readonly number[],
): boolean {
  const x0 = triangle[0]!;
  const y0 = triangle[1]!;
  const x1 = triangle[2]!;
  const y1 = triangle[3]!;
  const x2 = triangle[4]!;
  const y2 = triangle[5]!;
  const side = (ax: number, ay: number, bx: number, by: number): number =>
    (point.x - bx) * (ay - by) - (ax - bx) * (point.y - by);
  const d1 = side(x0, y0, x1, y1);
  const d2 = side(x1, y1, x2, y2);
  const d3 = side(x2, y2, x0, y0);
  const hasNegative = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPositive = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNegative && hasPositive);
}

/** Sub-pixel sampling used to model the real Canvas 2D antialiased clip coverage. */
const COVERAGE_GRID = 8;
/** Irrational-ish offset keeps samples off clip edges without leaving the pixel. */
const COVERAGE_JITTER = 0.137;

/**
 * Fraction of the device pixel centred on `point` (scratch coordinates) covered
 * by one recorded clip triangle. A real Canvas 2D clip is antialiased, so a
 * triangle write contributes partial coverage at every clip edge.
 */
function clipCoverage(
  point: PinWarpPoint,
  clip: readonly number[],
  grid = COVERAGE_GRID,
): number {
  let inside = 0;
  for (let row = 0; row < grid; row += 1) {
    for (let column = 0; column < grid; column += 1) {
      const sample = {
        x: point.x - 0.5 + (column + 0.5 + COVERAGE_JITTER) / grid,
        y: point.y - 0.5 + (row + 0.5 + COVERAGE_JITTER) / grid,
      };
      if (pointInTriangle(sample, clip)) inside += 1;
    }
  }
  return inside / (grid * grid);
}

/** Total antialiased clip coverage of all recorded triangles at one pixel. */
function totalCoverage(
  draws: readonly FakeDrawImageRecord[],
  point: PinWarpPoint,
  grid = COVERAGE_GRID,
): number {
  let coverage = 0;
  for (const draw of draws) {
    if (draw.clip) coverage += clipCoverage(point, draw.clip, grid);
  }
  return coverage;
}

/**
 * Replays recorded scratch writes the way Canvas 2D composites a real,
 * antialiased clip: each write contributes `coverage * sourceAlpha`, `'lighter'`
 * adds the contributions (clamped to one pixel), `'copy'` replaces the
 * destination with the partially covered source, and `'source-over'` blends.
 * Exact tiling triangles give complementary coverages that add up to one pixel.
 */
function simulateAlpha(
  draws: readonly FakeDrawImageRecord[],
  point: PinWarpPoint,
  sourceAlpha: number,
  grid = COVERAGE_GRID,
): number {
  let alpha = 0;
  for (const draw of draws) {
    if (!draw.clip) continue;
    const coverage = clipCoverage(point, draw.clip, grid);
    if (coverage === 0) continue;
    if (draw.compositeOperation === 'lighter') {
      alpha = Math.min(1, alpha + sourceAlpha * coverage);
    } else if (draw.compositeOperation === 'copy') {
      alpha = sourceAlpha * coverage;
    } else {
      alpha = alpha + sourceAlpha * coverage * (1 - alpha);
    }
  }
  return alpha;
}

/** Midpoints of mesh edges shared by exactly two triangles (interior seams). */
function seamPoints(mesh: EvaluatedPinWarpMesh): PinWarpPoint[] {
  const edges = new Map<string, { a: number; b: number; count: number }>();
  for (const triangle of mesh.triangles) {
    const pairs: [number, number][] = [
      [triangle[0], triangle[1]],
      [triangle[1], triangle[2]],
      [triangle[2], triangle[0]],
    ];
    for (const [left, right] of pairs) {
      const a = Math.min(left, right);
      const b = Math.max(left, right);
      const key = `${a}:${b}`;
      const entry = edges.get(key) ?? { a, b, count: 0 };
      entry.count += 1;
      edges.set(key, entry);
    }
  }
  return [...edges.values()]
    .filter((edge) => edge.count === 2)
    .map(({ a, b }) => {
      const from = mesh.vertices[a]!;
      const to = mesh.vertices[b]!;
      return { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
    });
}

function scratchPoint(
  point: PinWarpPoint,
  bounds: { x: number; y: number },
  scaleX: number,
  scaleY: number,
): PinWarpPoint {
  return {
    x: (point.x - bounds.x) * scaleX,
    y: (point.y - bounds.y) * scaleY,
  };
}

function drawWarped(
  mesh: EvaluatedPinWarpMesh,
  options?: PinWarpDrawOptions,
): { target: FakeCanvas2D; factory: FakeScratchFactory } {
  const target = new FakeCanvas2D();
  const factory = new FakeScratchFactory();
  drawPinWarpImage(target, fakeImage, mesh, {
    createScratchCanvas: factory.create,
    ...options,
  });
  return { target, factory };
}

describe('pin-warp Canvas 2D renderer contract', () => {
  function deviceRectOf(
    bounds: { x: number; y: number; width: number; height: number },
    scaleX = 1,
    scaleY = 1,
    offsetX = 0,
    offsetY = 0,
  ): { left: number; top: number; width: number; height: number } {
    const left = Math.floor(bounds.x * scaleX + offsetX);
    const top = Math.floor(bounds.y * scaleY + offsetY);
    const right = Math.ceil((bounds.x + bounds.width) * scaleX + offsetX);
    const bottom = Math.ceil((bounds.y + bounds.height) * scaleY + offsetY);
    return { left, top, width: right - left, height: bottom - top };
  }

  it('flattens the mesh into exact-tiling additive scratch writes then blits once', () => {
    const mesh = deformedMesh();
    const { target, factory } = drawWarped(mesh);
    const bounds = pinWarpMeshDrawBounds(mesh);

    expect(mesh.triangles.length).toBe(3 * 2 * 2);
    expect(factory.surfaces).toHaveLength(1);
    const surface = factory.surfaces[0]!.context;
    // Every triangle is one clipped whole-image draw inside the scratch surface.
    expect(surface.draws).toHaveLength(mesh.triangles.length);
    expect(surface.clips).toBe(mesh.triangles.length);
    expect(surface.saves).toBe(mesh.triangles.length);
    expect(surface.restores).toBe(mesh.triangles.length);
    expect(surface.stack).toHaveLength(0);
    expect(
      surface.draws.every(
        (draw) => draw.image === fakeImage && draw.args[0] === 0 && draw.args[1] === 0,
      ),
    ).toBe(true);
    // #1472 F1: additive coverage instead of partial-coverage 'copy' overwrites.
    expect(surface.draws.every((draw) => draw.compositeOperation === 'lighter')).toBe(true);
    expect(surface.clippedTriangles.every((path) => path.length === 6)).toBe(true);
    // The clips are the exact destination triangles: compositing no longer relies
    // on a local-unit seam expansion (the old 0.5 px dilation is gone).
    const blit = target.draws[0]!;
    const originX = blit.args[0]!;
    const originY = blit.args[1]!;
    mesh.triangles.forEach((triangle, triangleIndex) => {
      const clip = surface.clippedTriangles[triangleIndex]!;
      triangle.forEach((vertexIndex, corner) => {
        expect(clip[corner * 2]!).toBeCloseTo(mesh.vertices[vertexIndex]!.x - originX, 9);
        expect(clip[corner * 2 + 1]!).toBeCloseTo(mesh.vertices[vertexIndex]!.y - originY, 9);
      });
    });
    expect(
      surface.transforms.every((values) => values.every(Number.isFinite)),
    ).toBe(true);
    // The scratch raster and its single blit are snapped to whole device pixels.
    const device = deviceRectOf(bounds);
    expect(factory.sizes[0]).toEqual([device.width, device.height]);
    expect(blit.args).toEqual([
      device.left,
      device.top,
      device.width,
      device.height,
    ]);
    // The target is written exactly once, by the scratch blit.
    expect(target.draws).toHaveLength(1);
    expect(blit.image).toBe(factory.surfaces[0]!.canvas);
    expect(blit.compositeOperation).toBe('source-over');
    expect(target.clips).toBe(0);
  });

  it('is deterministic: the same mesh paints identical records', () => {    const mesh = deformedMesh();
    const first = drawWarped(mesh);
    const second = drawWarped(mesh);
    expect(second.factory.surfaces[0]!.context.draws).toEqual(
      first.factory.surfaces[0]!.context.draws,
    );
    expect(second.factory.surfaces[0]!.context.transforms).toEqual(
      first.factory.surfaces[0]!.context.transforms,
    );
    expect(second.target.draws).toEqual(first.target.draws);
  });

  it('paints flipped triangles with a finite affine instead of skipping them', () => {
    const base = deformedMesh();
    const triangles = base.triangles.map(
      (triangle, index): readonly [number, number, number] =>
        index === 0
          ? [triangle[1]!, triangle[0]!, triangle[2]!]
          : triangle,
    );
    const flipped: EvaluatedPinWarpMesh = { ...base, triangles };
    const { target, factory } = drawWarped(flipped);
    const surface = factory.surfaces[0]!.context;

    expect(flipped.triangles.length).toBe(base.triangles.length);
    expect(surface.draws).toHaveLength(flipped.triangles.length);
    expect(surface.transforms.every((values) => values.every(Number.isFinite))).toBe(true);
    expect(target.draws).toHaveLength(1);
  });

  it('detects a folded mesh from the existing flipped-triangle diagnostic', () => {
    // #1479 G1: the fold trigger is the evaluator's flippedTriangleCount, i.e.
    // the same evaluated mesh data every backend shares; no session flag.
    expect(isFoldedPinWarpMesh(restMesh())).toBe(false);
    expect(isFoldedPinWarpMesh(deformedMesh())).toBe(false);
    expect(isFoldedPinWarpMesh(expandedMesh())).toBe(false);
    const folded = foldedMesh();
    expect(folded.flippedTriangleCount).toBeGreaterThan(0);
    expect(isFoldedPinWarpMesh(folded)).toBe(true);
    // A non-finite diagnostic never selects the fold composition.
    expect(
      isFoldedPinWarpMesh({ ...folded, flippedTriangleCount: Number.NaN }),
    ).toBe(false);
  });

  it('composes a folded mesh with non-additive copy writes so alpha cannot accumulate', () => {
    const mesh = foldedMesh();
    const { target, factory } = drawWarped(mesh);
    const surface = factory.surfaces[0]!.context;
    const originX = target.draws[0]!.args[0]!;
    const originY = target.draws[0]!.args[1]!;

    // Every triangle (flipped ones included) is still painted, but each write is
    // a 'copy' that replaces the scratch pixel instead of adding coverage.
    expect(surface.draws).toHaveLength(mesh.triangles.length);
    expect(surface.draws.every((draw) => draw.compositeOperation === 'copy')).toBe(true);
    expect(surface.transforms.every((values) => values.every(Number.isFinite))).toBe(true);
    // Fold mode keeps the historical seam guard band (expanded clips) because
    // 'copy' cannot rely on complementary coverage.
    mesh.triangles.forEach((triangle, triangleIndex) => {
      const clip = surface.clippedTriangles[triangleIndex]!;
      triangle.forEach((vertexIndex, corner) => {
        const vertex = mesh.vertices[vertexIndex]!;
        const deltaX = clip[corner * 2]! - (vertex.x - originX);
        const deltaY = clip[corner * 2 + 1]! - (vertex.y - originY);
        expect(Math.hypot(deltaX, deltaY)).toBeCloseTo(mesh.seamOverlap, 6);
      });
    });
    // One final source-over blit: layer opacity/blend apply once and lower
    // layers are never erased.
    expect(target.draws).toHaveLength(1);
    expect(target.draws[0]!.compositeOperation).toBe('source-over');
    expect(target.clips).toBe(0);

    // Find destination pixels fully covered by several overlapping triangles.
    const bounds = pinWarpMeshDrawBounds(mesh);
    const overlapPoints: PinWarpPoint[] = [];
    for (let y = bounds.y + 2; y < bounds.y + bounds.height - 2; y += 4) {
      for (let x = bounds.x + 2; x < bounds.x + bounds.width - 2; x += 4) {
        const point = scratchPoint({ x, y }, { x: originX, y: originY }, 1, 1);
        if (totalCoverage(surface.draws, point) >= 2 - 1e-9) {
          overlapPoints.push(point);
        }
      }
    }
    expect(overlapPoints.length).toBeGreaterThan(20);
    for (const point of overlapPoints) {
      // 'copy' never accumulates: at most the authored alpha once.
      expect(simulateAlpha(surface.draws, point, 0.5)).toBeLessThanOrEqual(0.5 + 1e-9);
      // The normal additive composition would have saturated this pixel to
      // opaque, which is the #1479 G1 defect.
      const additiveAlpha = simulateAlpha(
        surface.draws.map((draw) => ({ ...draw, compositeOperation: 'lighter' as const })),
        point,
        0.5,
      );
      expect(additiveAlpha).toBeGreaterThan(0.5 + 0.1);
    }
  });

  it('never paints NaN geometry (an unusable mesh draws nothing)', () => {
    const base = deformedMesh();
    const broken: EvaluatedPinWarpMesh = {
      ...base,
      vertices: base.vertices.map((vertex, index) =>
        index === 0 ? { x: Number.NaN, y: vertex.y } : vertex,
      ),
    };
    const { target, factory } = drawWarped(broken);

    expect(factory.surfaces).toHaveLength(0);
    expect(target.draws).toHaveLength(0);
    expect(target.transforms).toHaveLength(0);
  });

  it('draws a rest identity mesh as the plain bitmap path', () => {
    const mesh = restMesh();
    expect(isRestPinWarpMesh(mesh)).toBe(true);
    const { target, factory } = drawWarped(mesh);

    // No scratch, no clip, no transform: a single ordinary 1:1 image draw.
    expect(factory.surfaces).toHaveLength(0);
    expect(target.draws).toHaveLength(1);
    expect(target.draws[0]!.compositeOperation).toBe('source-over');
    expect(target.draws[0]!.clip).toBeNull();
    expect(target.draws[0]!.args).toEqual([IMAGE_RECT.x, IMAGE_RECT.y]);
    expect(target.clips).toBe(0);
    expect(target.transforms).toHaveLength(0);

    // Byte-identical to a plain image draw at the same rect.
    const plain = new FakeCanvas2D();
    plain.drawImage(fakeImage, IMAGE_RECT.x, IMAGE_RECT.y);
    expect(target.draws).toEqual(plain.draws);
  });

  it('routes a strict rest mesh to the plain image path in the shared draw plan', () => {
    const rest = restMesh();
    const evaluated = {
      pinWarp: {
        status: 'valid' as const,
        mesh: rest,
        pins: seedPinWarpPoints(IMAGE_RECT),
        mode: 'exact' as const,
      },
    };
    expect(resolvePinWarpDrawPlan(evaluated, ordinaryVisual())).toEqual({ kind: 'plain' });
    // Authoring still sees the mesh so the pin handles stay visible at rest.
    expect(resolvePinWarpMesh(evaluated, ordinaryVisual())).toBe(rest);
    expect(isRestPinWarpMesh(deformedMesh())).toBe(false);
    expect(resolvePinWarpDrawPlan(
      { pinWarp: { ...evaluated.pinWarp, mesh: deformedMesh() } },
      ordinaryVisual(),
    )).toMatchObject({ kind: 'pin-warp' });
  });

  it('covers every interior seam with complementary antialiased clip coverage', () => {
    const mesh = deformedMesh();
    const { target, factory } = drawWarped(mesh);
    const surface = factory.surfaces[0]!.context;
    const originX = target.draws[0]!.args[0]!;
    const originY = target.draws[0]!.args[1]!;
    const points = seamPoints(mesh).map((point) =>
      scratchPoint(point, { x: originX, y: originY }, 1, 1),
    );

    expect(points.length).toBeGreaterThan(0);
    for (const point of points) {
      // Exact tiling: the antialiased clip coverages partition one full pixel, so
      // there is neither a transparent crack nor a double-covered pixel.
      expect(totalCoverage(surface.draws, point)).toBeCloseTo(1, 6);
      expect(simulateAlpha(surface.draws, point, 1)).toBeCloseTo(1, 6);
    }
  });

  it('keeps a 50%-alpha seam at the authored alpha under fractional clip coverage', () => {
    const mesh = deformedMesh();
    const { target, factory } = drawWarped(mesh);
    const surface = factory.surfaces[0]!.context;
    const bounds = pinWarpMeshDrawBounds(mesh);
    const originX = target.draws[0]!.args[0]!;
    const originY = target.draws[0]!.args[1]!;
    const points = seamPoints(mesh).map((point) =>
      scratchPoint(point, { x: originX, y: originY }, 1, 1),
    );

    // Additive coverage keeps the authored 50% alpha exactly once.
    for (const point of points) {
      expect(simulateAlpha(surface.draws, point, 0.5)).toBeCloseTo(0.5, 6);
    }
    // #1472 root cause: with the same antialiased coverage, 'copy' keeps only the
    // last triangle's partial coverage (the reported light seam)...
    const copyAlpha = points.map((point) =>
      simulateAlpha(
        surface.draws.map((draw) => ({ ...draw, compositeOperation: 'copy' as const })),
        point,
        0.5,
      ),
    );
    expect(Math.min(...copyAlpha)).toBeLessThan(0.5 - 0.02);
    // ...and source-over blends the complementary halves twice.
    const doubleBlended = points.map((point) =>
      simulateAlpha(
        surface.draws.map((draw) => ({ ...draw, compositeOperation: 'source-over' as const })),
        point,
        0.5,
      ),
    );
    expect(Math.min(...doubleBlended)).toBeLessThan(0.5 - 0.02);

    // Modeled per-pixel result across the whole deformed draw area: fully covered
    // pixels keep the authored alpha, partially covered silhouette pixels keep
    // their proportional antialiased alpha (never a crack or a double write).
    let fullyCovered = 0;
    for (let y = bounds.y + 1; y < bounds.y + bounds.height; y += 6) {
      for (let x = bounds.x + 1; x < bounds.x + bounds.width; x += 6) {
        const point = { x: x - originX, y: y - originY };
        const coverage = totalCoverage(surface.draws, point);
        if (coverage > 0.999) {
          fullyCovered += 1;
          expect(simulateAlpha(surface.draws, point, 0.5)).toBeCloseTo(0.5, 6);
        } else if (coverage > 0.001) {
          expect(simulateAlpha(surface.draws, point, 0.5)).toBeCloseTo(0.5 * coverage, 6);
        }
      }
    }
    expect(fullyCovered).toBeGreaterThan(1000);
    // The target still receives exactly one (unclipped) blit.
    expect(target.draws).toHaveLength(1);
  });

  it('keeps the authored seam alpha on a device-pixel-ratio 2 scratch raster', () => {
    const mesh = deformedMesh();
    const target = new FakeCanvas2D({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 });
    const factory = new FakeScratchFactory();
    drawPinWarpImage(target, fakeImage, mesh, { createScratchCanvas: factory.create });

    const surface = factory.surfaces[0]!.context;
    const originX = target.draws[0]!.args[0]!;
    const originY = target.draws[0]!.args[1]!;
    const points = seamPoints(mesh).map((point) =>
      scratchPoint(point, { x: originX, y: originY }, 2, 2),
    );
    for (const point of points) {
      expect(totalCoverage(surface.draws, point)).toBeCloseTo(1, 6);
      expect(simulateAlpha(surface.draws, point, 0.5)).toBeCloseTo(0.5, 6);
    }
  });

  it('snaps the scratch raster and its single blit to whole device pixels', () => {
    const mesh = deformedMesh();
    const bounds = pinWarpMeshDrawBounds(mesh);
    const target = new FakeCanvas2D({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 });
    const factory = new FakeScratchFactory();
    drawPinWarpImage(target, fakeImage, mesh, { createScratchCanvas: factory.create });

    const device = deviceRectOf(bounds, 2, 2);
    expect(factory.sizes[0]).toEqual([device.width, device.height]);
    expect(target.draws).toHaveLength(1);
    const args = target.draws[0]!.args;
    // The blit rect covers exactly the snapped device pixel range 1:1.
    expect(args[0]! * 2).toBeCloseTo(device.left, 9);
    expect(args[1]! * 2).toBeCloseTo(device.top, 9);
    expect((args[0]! + args[2]!) * 2).toBeCloseTo(device.left + device.width, 9);
    expect((args[1]! + args[3]!) * 2).toBeCloseTo(device.top + device.height, 9);
  });

  it('includes the context translation in the device-pixel scratch snap', () => {
    const mesh = deformedMesh();
    const bounds = pinWarpMeshDrawBounds(mesh);
    const target = new FakeCanvas2D({ a: 2, b: 0, c: 0, d: 2, e: 3, f: 5 });
    const factory = new FakeScratchFactory();
    drawPinWarpImage(target, fakeImage, mesh, { createScratchCanvas: factory.create });

    const device = deviceRectOf(bounds, 2, 2, 3, 5);
    expect(factory.sizes[0]).toEqual([device.width, device.height]);
    const args = target.draws[0]!.args;
    expect(args[0]! * 2 + 3).toBeCloseTo(device.left, 9);
    expect(args[1]! * 2 + 5).toBeCloseTo(device.top, 9);
    expect((args[0]! + args[2]!) * 2 + 3).toBeCloseTo(device.left + device.width, 9);
    expect((args[1]! + args[3]!) * 2 + 5).toBeCloseTo(device.top + device.height, 9);
  });

  it('falls back to the direct expanded source-over path when no scratch surface exists', () => {
    const mesh = deformedMesh();
    const target = new FakeCanvas2D();
    drawPinWarpImage(target, fakeImage, mesh, { createScratchCanvas: () => null });

    expect(target.draws).toHaveLength(mesh.triangles.length);
    expect(target.clips).toBe(mesh.triangles.length);
    expect(target.draws.every((draw) => draw.compositeOperation === 'source-over')).toBe(true);
    // The degraded fallback keeps the historical local-unit dilation (its clips
    // are expanded by seamOverlap) because it cannot accumulate coverage
    // additively; the primary scratch path above deliberately does not.
    mesh.triangles.forEach((triangle, triangleIndex) => {
      const clip = target.clippedTriangles[triangleIndex]!;
      triangle.forEach((vertexIndex, corner) => {
        const vertex = mesh.vertices[vertexIndex]!;
        const deltaX = clip[corner * 2]! - vertex.x;
        const deltaY = clip[corner * 2 + 1]! - vertex.y;
        expect(Math.hypot(deltaX, deltaY)).toBeCloseTo(mesh.seamOverlap, 6);
        expect(pointInTriangle(vertex, clip)).toBe(true);
      });
    });
  });

  it('reports deformed draw bounds and keeps plain bounds for non-warped layers', () => {
    const mesh = expandedMesh();
    const bounds = pinWarpMeshDrawBounds(mesh);
    // The scaled-out deformation leaves the rest rect on every side.
    expect(bounds.x).toBeLessThan(IMAGE_RECT.x);
    expect(bounds.y).toBeLessThan(IMAGE_RECT.y);
    expect(bounds.x + bounds.width).toBeGreaterThan(IMAGE_RECT.x + IMAGE_RECT.width);
    expect(bounds.y + bounds.height).toBeGreaterThan(IMAGE_RECT.y + IMAGE_RECT.height);
    for (const vertex of mesh.vertices) {
      expect(vertex.x).toBeGreaterThanOrEqual(bounds.x);
      expect(vertex.x).toBeLessThanOrEqual(bounds.x + bounds.width);
      expect(vertex.y).toBeGreaterThanOrEqual(bounds.y);
      expect(vertex.y).toBeLessThanOrEqual(bounds.y + bounds.height);
    }
    // Rest mesh bounds are the plain image rect exactly.
    expect(pinWarpMeshDrawBounds(restMesh())).toEqual(IMAGE_RECT);
    // Non-warped layers reuse their existing combined bounds untouched.
    const plainBounds = { x: 5, y: 7, width: 120, height: 90 };
    expect(resolvePinWarpDrawBounds(plainBounds, null)).toBe(plainBounds);
    expect(resolvePinWarpDrawBounds(plainBounds, undefined)).toBe(plainBounds);
    expect(resolvePinWarpDrawBounds(plainBounds, mesh)).toEqual(bounds);
  });

  it('draws the plain image path when the Layer has no valid pin warp', () => {
    // The decision helper is what the shared Stage renderer consumes: only a
    // valid, non-rest warp on a single ordinary image part selects the triangle
    // painter.
    expect(
      resolvePinWarpDrawPlan({ pinWarp: undefined }, ordinaryVisual()),
    ).toEqual({ kind: 'plain' });
    expect(
      resolvePinWarpDrawPlan(
        {
          pinWarp: {
            status: 'invalid',
            reason: 'pin-count-mismatch',
          },
        },
        ordinaryVisual(),
      ),
    ).toEqual({ kind: 'plain' });
    expect(
      resolvePinWarpDrawPlan(
        {
          pinWarp: {
            status: 'valid',
            mesh: deformedMesh(),
            pins: seedPinWarpPoints(IMAGE_RECT),
            mode: 'exact',
          },
        },
        ordinaryVisual(),
      ),
    ).toMatchObject({ kind: 'pin-warp' });
    expect(
      resolvePinWarpDrawPlan(
        {
          pinWarp: {
            status: 'valid',
            mesh: deformedMesh(),
            pins: seedPinWarpPoints(IMAGE_RECT),
            mode: 'exact',
          },
        },
        ordinaryVisual(),
        { isBackground: true },
      ),
    ).toEqual({ kind: 'plain' });
    expect(
      resolvePinWarpDrawPlan(
        {
          pinWarp: {
            status: 'valid',
            mesh: deformedMesh(),
            pins: seedPinWarpPoints(IMAGE_RECT),
            mode: 'exact',
          },
        },
        { ...ordinaryVisual(), kind: 'composite-character' },
      ),
    ).toEqual({ kind: 'plain' });
    expect(
      resolvePinWarpDrawPlan(
        {
          pinWarp: {
            status: 'valid',
            mesh: deformedMesh(),
            pins: seedPinWarpPoints(IMAGE_RECT),
            mode: 'exact',
          },
        },
        ordinaryVisual({ flipX: true }),
      ),
    ).toEqual({ kind: 'plain' });
  });

  it('wires the shared Stage renderer, editor canvas, and draw module together', () => {
    const stage = readFileSync('src/renderer/stage/StageRenderer.tsx', 'utf8');
    const selectable = readFileSync(
      'src/renderer/features/canvas/SelectableLayer.tsx',
      'utf8',
    );
    const editorLayer = readFileSync(
      'src/renderer/features/canvas/PinWarpEditorLayer.tsx',
      'utf8',
    );
    const editorFrame = readFileSync(
      'src/renderer/features/canvas/pinWarpEditorFrame.ts',
      'utf8',
    );
    const canvas = readFileSync(
      'src/renderer/features/canvas/CanvasStage.tsx',
      'utf8',
    );
    const editSession = readFileSync(
      'src/renderer/features/canvas/pinWarpEditSession.ts',
      'utf8',
    );
    const drawModule = readFileSync(
      'src/renderer/stage/pinWarpCanvas.ts',
      'utf8',
    );

    // Shared Stage/Preview/Export: per-triangle path only when the evaluated
    // plan is `pin-warp`; the ordinary `KonvaImage` path stays for everything
    // else (including non-warped and strict rest Layers).
    expect(stage).toContain('resolvePinWarpDrawPlan');
    expect(stage).toContain('pinWarpPlan.kind === ');
    expect(stage).toContain('<PinWarpImage');
    expect(stage).toContain('if (pinWarp && orderedParts.length === 1)');
    expect(stage).toContain('image={image}');
    // Stage composite/effects bounds follow the deformed mesh (R3).
    expect(stage).toContain('pinWarpMeshDrawBounds');
    expect(stage).toContain('evaluatedPinWarp={layer.pinWarp ?? null}');
    // Editor canvas uses the same evaluated mesh for authoring (pins stay
    // visible at rest) and the same bounds helper (R3).
    expect(canvas).toContain('resolvePinWarpMesh');
    // #1479 G2: the pointer-up write validates the drag-session descriptor
    // against the live shot/layer/frame and writes at the session's own time.
    expect(canvas).toContain('commitPinWarpEditorSession');
    expect(canvas).toContain('resolvePinWarpAuthoringTimeMs');
    expect(editSession).toContain('setPinWarpPin');
    expect(editSession).toContain('isPinWarpEditSessionCurrent');
    expect(editSession).toContain('input.session.timeMs');
    expect(canvas).toContain('pinWarpEditing');
    expect(selectable).toContain('PinWarpEditorLayer');
    expect(selectable).toContain('resolvePinWarpDrawBounds');
    // #1472 F2: the editor child resolves the draft/committed frame through the
    // one pure helper, caches its own effects from the frame bounds and renders
    // the handles in a separate interaction overlay.
    expect(editorFrame).toContain('evaluatePinWarpMesh');
    expect(editorFrame).toContain('resolvePinWarpDrawBounds');
    expect(editorLayer).toContain('resolvePinWarpEditorFrame');
    expect(editorLayer).toContain('createPinWarpMeshCacheFingerprint');
    expect(editorLayer).toContain('cacheLayerVisualEffects');
    expect(editorLayer).toContain('pin-warp-interaction-overlay');
    expect(editorLayer).toContain('PinWarpImage');
    expect(editorLayer).toContain('PinWarpPins');
    expect(drawModule).toContain('drawImage(image, 0, 0)');
    expect(drawModule).toContain('context.clip()');
    // #1472 F1: exact-tiling additive coverage on a device-pixel-aligned scratch.
    expect(drawModule).toContain("'lighter'");
    expect(drawModule).toContain('contextDeviceTransform');
    expect(drawModule).toContain('deviceLeft');
    expect(drawModule).toContain('scratchLocalWidth');
  });
});
