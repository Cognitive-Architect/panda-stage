import { describe, expect, it } from 'vitest';
import {
  FlaGraphicDefinitionSchema,
  ProjectSchema,
  addNativeGraphicNode,
  createNativeGraphicDefinitionFromNodes,
  evaluateFlaGraphicVisual,
  isFlaGraphicDefinition,
  measureFlaGraphicSubtreeBounds,
  replaceNativeGraphicNode,
  type EvaluatedFlaGraphicNode,
  type EvaluatedFlaGraphicVisual,
  type FlaGraphicDefinition,
  type Project,
} from '../../src/domain';
import {
  ISOLATED_SVG_ASSET_ID,
  SOURCE_CIRCLE_PATH,
  SOURCE_GRAPHIC_ID,
  buildNativeBitmapOnlyProject,
  buildSourceGraphicFixture,
  placeGraphicLayer,
} from '../helpers/nativeGraphicProject';

/**
 * Issue #1510 (U1) — the evaluator already composes a subtree Shape's SVG
 * viewBox origin into `worldTransform`. Native content extraction must convert
 * that visual matrix back to an authored matrix once, so a non-zero viewBox
 * origin is never applied twice and normalized content starts at (0,0).
 */

const ORIGIN_GRAPHIC_ID = 'a5100000-0000-4000-8000-0000000000a1';
const FRAME_DURATION_MS = 40;
const NATIVE_ID = '70000000-0000-4000-8000-0000000000aa';

let idCounter = 0;
function deterministicIds(): () => string {
  return () => {
    idCounter += 1;
    return `a5100000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
  };
}

const identity = (tx = 0, ty = 0) => ({ a: 1, b: 0, c: 0, d: 1, tx, ty });

const ORIGIN_VIEW_BOX = { x: 10, y: 20, width: 100, height: 100 };
const ORIGIN_REGION = {
  regionRef: 'reg-origin',
  fill: { kind: 'solid' as const, color: '#33aa66', opacity: 1, fillRule: 'nonzero' as const },
  contours: [{
    closed: true,
    commands: [
      { type: 'M' as const, x: 10, y: 20 },
      { type: 'L' as const, x: 70, y: 20 },
      { type: 'L' as const, x: 70, y: 60 },
      { type: 'L' as const, x: 10, y: 60 },
      { type: 'Z' as const },
    ],
  }],
  strokes: [],
  bounds: { x: 10, y: 20, width: 60, height: 40 },
};

const ROTATED_VIEW_BOX = { x: -5, y: 15, width: 80, height: 60 };
const ROTATED_REGION = {
  regionRef: 'reg-rotated',
  fill: { kind: 'solid' as const, color: '#cc5533', opacity: 1, fillRule: 'nonzero' as const },
  contours: [{
    closed: true,
    commands: [
      { type: 'M' as const, x: -5, y: 15 },
      { type: 'L' as const, x: 35, y: 15 },
      { type: 'L' as const, x: 35, y: 35 },
      { type: 'L' as const, x: -5, y: 35 },
      { type: 'Z' as const },
    ],
  }],
  strokes: [],
  bounds: { x: -5, y: 15, width: 40, height: 20 },
};

/** Rotation 30° with non-uniform scale (1.5, 0.75), plus a translation. */
const ROTATED_LOCAL_TRANSFORM = (() => {
  const radians = (30 * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return {
    a: cos * 1.5,
    b: sin * 1.5,
    c: -sin * 0.75,
    d: cos * 0.75,
    tx: 40,
    ty: -30,
  };
})();

interface BaseAnimation {
  readonly source: Record<string, unknown>;
  readonly frames: readonly Record<string, unknown>[];
}

function originSourceDefinition(base: BaseAnimation): FlaGraphicDefinition {
  return FlaGraphicDefinitionSchema.parse({
    id: ORIGIN_GRAPHIC_ID,
    name: '非零 viewBox 来源元件',
    kind: 'fla-graphic',
    source: {
      ...base.source,
      targetKind: 'graphic-symbol',
      targetName: 'OriginSourceGraphic',
      startFrameIndex: 0,
      endFrameIndex: 0,
      canvas: { width: 1_000, height: 1_000 },
      anchor: { x: 0, y: 0 },
    },
    durationMs: FRAME_DURATION_MS,
    frames: [{
      ...base.frames[0]!,
      ordinal: 0,
      sourceFrameIndex: 0,
      sourceViewport: { x: 0, y: 0, width: 1_000, height: 1_000 },
      offset: { x: 0, y: 0 },
      startMs: 0,
      durationMs: FRAME_DURATION_MS,
      createdBySequenceImport: false,
    }],
    structure: {
      version: 1,
      frames: [{
        ordinal: 0,
        layers: [{
          name: '来源图层',
          nodes: [
            {
              type: 'opaque',
              id: 'origin-shape',
              sourceAddress: 'graphic:origin/frame-0/0',
              drawOrder: 0,
              // Authored translate (100,200) + viewBox origin (10,20) => the
              // evaluated/visible content starts at (110,220).
              localTransform: identity(100, 200),
              opaqueKind: 'shape',
              sourceRef: 'fla-shape-origin',
              fallbackScope: 'subtree',
              fallbackAssetId: ISOLATED_SVG_ASSET_ID,
              fallbackViewBox: { ...ORIGIN_VIEW_BOX },
            },
            {
              type: 'opaque',
              id: 'rotated-shape',
              sourceAddress: 'graphic:origin/frame-0/1',
              drawOrder: 1,
              localTransform: ROTATED_LOCAL_TRANSFORM,
              opaqueKind: 'shape',
              sourceRef: 'fla-shape-rotated',
              fallbackScope: 'subtree',
              fallbackAssetId: ISOLATED_SVG_ASSET_ID,
              fallbackViewBox: { ...ROTATED_VIEW_BOX },
            },
          ],
        }],
      }],
    },
    flaGraphicSharedShapeOverrides: {
      '0': {
        [JSON.stringify(['origin-shape'])]: {
          baseViewBox: { ...ORIGIN_VIEW_BOX },
          regions: [ORIGIN_REGION],
          excludedRegionRefs: [],
          extractedRegions: [],
        },
        [JSON.stringify(['rotated-shape'])]: {
          baseViewBox: { ...ROTATED_VIEW_BOX },
          regions: [ROTATED_REGION],
          excludedRegionRefs: [],
          extractedRegions: [],
        },
      },
    },
  });
}

interface OriginFixture {
  readonly project: Project;
  readonly shotId: string;
  readonly originLayerId: string;
}

function buildOriginFixture(): OriginFixture {
  const fixture = buildSourceGraphicFixture();
  const baseAnimation = fixture.baseProject.animations[0] as unknown as BaseAnimation;
  const nativeBitmap = buildNativeBitmapOnlyProject();
  const origin = originSourceDefinition(baseAnimation);
  const project = ProjectSchema.parse({
    ...fixture.project,
    animations: [
      ...fixture.project.animations,
      origin,
      ...nativeBitmap.project.animations,
    ],
  });
  const placed = placeGraphicLayer(project, fixture.shotId, ORIGIN_GRAPHIC_ID);
  return { project: placed.project, shotId: fixture.shotId, originLayerId: placed.layerId };
}

function definitionOf(project: Project, animationId: string): FlaGraphicDefinition {
  const definition = project.animations.find((candidate) => candidate.id === animationId);
  if (!definition || !isFlaGraphicDefinition(definition)) {
    throw new Error(`animation ${animationId} is not a Graphic Definition`);
  }
  return definition;
}

function definitionVisual(
  project: Project,
  animationId: string,
  frameOrdinal = 0,
): EvaluatedFlaGraphicVisual {
  const visual = evaluateFlaGraphicVisual({
    definition: definitionOf(project, animationId),
    frameOrdinal,
    mode: 'definition',
  });
  if (!visual) throw new Error('definition visual is missing');
  return visual;
}

function findNode(
  nodes: readonly EvaluatedFlaGraphicNode[],
  path: readonly string[],
): EvaluatedFlaGraphicNode | null {
  for (const node of nodes) {
    if (node.path.length === path.length && node.path.every((part, index) => part === path[index])) {
      return node;
    }
    const nested = findNode(node.children, path);
    if (nested) return nested;
  }
  return null;
}

function evaluatedNodeAtPath(
  visual: EvaluatedFlaGraphicVisual,
  path: readonly string[],
): EvaluatedFlaGraphicNode {
  const node = findNode(visual.layers?.flatMap((layer) => layer.nodes) ?? [], path);
  if (!node) throw new Error(`node ${JSON.stringify(path)} is missing`);
  return node;
}

interface Bounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Definition-space visible bounds of one evaluated subtree, measured by the
 * production selector the Stage/Part paths use (it applies each leaf's own
 * `baseViewBox` offset exactly like the Canvas renderer).
 */
function visibleBounds(
  visual: EvaluatedFlaGraphicVisual,
  node: EvaluatedFlaGraphicNode,
  assets: Project['assets'],
): Bounds {
  const measured = measureFlaGraphicSubtreeBounds(
    {
      ...visual,
      layers: [{ name: 'measured', nodes: [node] }],
    },
    assets,
  );
  if (!measured) throw new Error('measured bounds are missing');
  return {
    x: measured.x + visual.anchor.x,
    y: measured.y + visual.anchor.y,
    width: measured.width,
    height: measured.height,
  };
}

function expectBoundsClose(actual: Bounds, expected: Bounds): void {
  expect(actual.x).toBeCloseTo(expected.x, 6);
  expect(actual.y).toBeCloseTo(expected.y, 6);
  expect(actual.width).toBeCloseTo(expected.width, 6);
  expect(actual.height).toBeCloseTo(expected.height, 6);
}

/** Visible bounds of one node inside `animationId`, in Definition coordinates. */
function boundsIn(
  project: Project,
  animationId: string,
  nodePath: readonly string[],
): Bounds {
  const visual = definitionVisual(project, animationId);
  return visibleBounds(visual, evaluatedNodeAtPath(visual, nodePath), project.assets);
}

function nodeIdsInFirstLayer(project: Project, animationId: string): string[] {
  return definitionOf(project, animationId).structure!.frames[0]!.layers[0]!.nodes.map(
    (node) => node.id,
  );
}

describe('issue #1510 U1 non-zero viewBox origin is applied once on native extraction', () => {
  it('keeps the visible position when an origin Shape is added and copied again', () => {
    const fixture = buildOriginFixture();
    const sourceBounds = boundsIn(fixture.project, ORIGIN_GRAPHIC_ID, ['origin-shape']);
    // Authored (100,200) + viewBox origin (10,20): the visible start is (110,220).
    expectBoundsClose(sourceBounds, { x: 110, y: 220, width: 60, height: 40 });

    const added = addNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 0,
      layerIndex: 0,
      source: {
        animationId: ORIGIN_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: ['origin-shape'],
      },
      createId: deterministicIds(),
    });
    expect(nodeIdsInFirstLayer(added.project, NATIVE_ID)).toEqual([
      'native-media-node',
      added.nodePath[0],
    ]);
    // The old double application left the visible content at (120,240).
    expectBoundsClose(boundsIn(added.project, NATIVE_ID, added.nodePath), sourceBounds);

    // Copying the newly authored node must not drift by the origin again.
    const copied = addNativeGraphicNode(added.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 0,
      layerIndex: 0,
      source: {
        animationId: NATIVE_ID,
        frameOrdinal: 0,
        nodePath: added.nodePath,
      },
      afterNodePath: added.nodePath,
      createId: deterministicIds(),
    });
    expectBoundsClose(boundsIn(copied.project, NATIVE_ID, copied.nodePath), sourceBounds);
    const nodes = nodeIdsInFirstLayer(copied.project, NATIVE_ID);
    expect(nodes).toEqual(['native-media-node', added.nodePath[0], copied.nodePath[0]]);
    expect(new Set(nodes).size).toBe(nodes.length);
  });

  it('normalizes a created native Definition to a (0,0) visible origin', () => {
    const fixture = buildOriginFixture();
    const created = createNativeGraphicDefinitionFromNodes(fixture.project, {
      shotId: fixture.shotId,
      layerId: fixture.originLayerId,
      frameOrdinal: 0,
      nodePaths: [['origin-shape']],
      createId: deterministicIds(),
    });
    const definition = definitionOf(created.project, created.animationId);
    expect(definition.source.canvas).toEqual({ width: 60, height: 40 });
    const nodePath = [definition.structure!.frames[0]!.layers[0]!.nodes[0]!.id];
    const node = evaluatedNodeAtPath(definitionVisual(created.project, created.animationId), nodePath);
    // The old double application left the visible content starting at (10,20).
    expectBoundsClose(boundsIn(created.project, created.animationId, nodePath), {
      x: 0,
      y: 0,
      width: 60,
      height: 40,
    });
    // The authored Shape still carries its real viewBox origin and region.
    expect(definition.structure!.frames[0]!.layers[0]!.nodes[0]).toMatchObject({
      type: 'opaque',
      authored: 'native',
      fallbackScope: 'subtree',
      fallbackViewBox: ORIGIN_VIEW_BOX,
    });
    expect(node.vectorVisual?.regions[0]!.bounds).toEqual(ORIGIN_REGION.bounds);
  });

  it('converts a rotated and scaled source without moving or resizing the visible bounds', () => {
    const fixture = buildOriginFixture();
    const sourceBounds = boundsIn(fixture.project, ORIGIN_GRAPHIC_ID, ['rotated-shape']);
    // The AABB of the rotated/scaled region is not axis-aligned with its path.
    expect(sourceBounds.width).toBeGreaterThan(0);
    expect(sourceBounds.height).toBeGreaterThan(0);
    expect(sourceBounds.width).not.toBeCloseTo(ROTATED_REGION.bounds.width, 3);

    const added = addNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 0,
      layerIndex: 0,
      source: {
        animationId: ORIGIN_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: ['rotated-shape'],
      },
      createId: deterministicIds(),
    });
    expectBoundsClose(boundsIn(added.project, NATIVE_ID, added.nodePath), sourceBounds);

    const created = createNativeGraphicDefinitionFromNodes(fixture.project, {
      shotId: fixture.shotId,
      layerId: fixture.originLayerId,
      frameOrdinal: 0,
      nodePaths: [['rotated-shape']],
      createId: deterministicIds(),
    });
    const createdDefinition = definitionOf(created.project, created.animationId);
    const createdPath = [createdDefinition.structure!.frames[0]!.layers[0]!.nodes[0]!.id];
    const createdBounds = boundsIn(created.project, created.animationId, createdPath);
    expect(createdBounds.x).toBeCloseTo(0, 6);
    expect(createdBounds.y).toBeCloseTo(0, 6);
    expect(createdBounds.width).toBeCloseTo(sourceBounds.width, 6);
    expect(createdBounds.height).toBeCloseTo(sourceBounds.height, 6);
  });

  it('leaves the zero-origin copy and replacement contracts unchanged', () => {
    const fixture = buildOriginFixture();
    const sourceBounds = boundsIn(fixture.project, SOURCE_GRAPHIC_ID, [...SOURCE_CIRCLE_PATH]);
    expectBoundsClose(sourceBounds, { x: 10, y: 20, width: 100, height: 100 });

    const added = addNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 0,
      layerIndex: 0,
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_CIRCLE_PATH],
      },
      createId: deterministicIds(),
    });
    expectBoundsClose(boundsIn(added.project, NATIVE_ID, added.nodePath), sourceBounds);
    // A zero viewBox origin needs no correction at all.
    const addedNode = evaluatedNodeAtPath(definitionVisual(added.project, NATIVE_ID), added.nodePath);
    expect(addedNode.authoredLocalTransform).toEqual(identity(10, 20));

    // The replacement entry keeps the target authored placement contract: the
    // target local matrix is preserved and no viewBox correction is applied.
    const replaced = replaceNativeGraphicNode(added.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 0,
      nodePath: ['native-media-node'],
      source: {
        animationId: ORIGIN_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: ['origin-shape'],
      },
    });
    const replacedNode = evaluatedNodeAtPath(definitionVisual(replaced, NATIVE_ID), [
      'native-media-node',
    ]);
    expect(replacedNode.source.localTransform).toEqual(identity(0, 0));
    expect(replacedNode.vectorVisual?.regions[0]!.bounds).toEqual(ORIGIN_REGION.bounds);
    // Path coordinates start at the viewBox origin (10,20); the authored matrix
    // is identity, so the replacement's visible start is (10,20) -- the target
    // placement contract, never the (0,0) an extra unapply would produce.
    expectBoundsClose(boundsIn(replaced, NATIVE_ID, ['native-media-node']), {
      x: 10,
      y: 20,
      width: 60,
      height: 40,
    });
    expect(nodeIdsInFirstLayer(replaced, NATIVE_ID)).toEqual([
      'native-media-node',
      added.nodePath[0],
    ]);
  });
});
