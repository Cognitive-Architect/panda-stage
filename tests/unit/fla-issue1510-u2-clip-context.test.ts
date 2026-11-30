import { describe, expect, it } from 'vitest';
import {
  FlaGraphicDefinitionSchema,
  LayerService,
  ProjectSchema,
  addNativeGraphicNode,
  createNativeGraphicDefinitionFromNodes,
  describeNativeGraphicNodeSource,
  evaluateFlaGraphicNodeCompositePlan,
  evaluateFlaGraphicVisual,
  isFlaGraphicDefinition,
  measureFlaGraphicSubtreeBounds,
  replaceNativeGraphicNode,
  type EvaluatedFlaGraphicNode,
  type EvaluatedFlaGraphicVisual,
  type FlaGraphicDefinition,
  type FlaGraphicStructureNode,
  type Project,
} from '../../src/domain';
import type { AffineMatrix2D } from '../../src/shared/affine-matrix';
import { LayerServiceError } from '../../src/domain/services/LayerService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerStore } from '../../src/renderer/stores/layerStore';
import {
  ISOLATED_SVG_ASSET_ID,
  UNUSED_MEDIA_ASSET_ID,
  buildNativeBitmapOnlyProject,
  buildSourceGraphicFixture,
  placeGraphicLayer,
} from '../helpers/nativeGraphicProject';

/**
 * Issue #1510 (U2) — supported static `clipPaths` must survive native content
 * extraction (add / copy / create / replace), transformed with the content they
 * clip, without re-applying the U1 viewBox-origin correction. Ancestor
 * compositing that cannot be flattened losslessly gets an explicit local
 * "not applicable" error instead of silently changing the appearance.
 */

const CLIP_GRAPHIC_ID = 'a5100000-0000-4000-8000-0000000000b1';
const FRAME_DURATION_MS = 40;
const NATIVE_ID = '70000000-0000-4000-8000-0000000000aa';
const PROJECT_ROOT = 'D:\\PandaStage-Acceptance\\issue-1510-u2';

let idCounter = 0;
function deterministicIds(): () => string {
  return () => {
    idCounter += 1;
    return `b5100000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
  };
}

const identity = (tx = 0, ty = 0): AffineMatrix2D => ({ a: 1, b: 0, c: 0, d: 1, tx, ty });

const ORIGIN_VIEW_BOX = { x: 10, y: 20, width: 100, height: 100 };
const ORIGIN_REGION = {
  regionRef: 'reg-clip-shape',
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

const SQUARE_REGION = {
  regionRef: 'reg-square',
  fill: { kind: 'solid' as const, color: '#4477cc', opacity: 1, fillRule: 'nonzero' as const },
  contours: [{
    closed: true,
    commands: [
      { type: 'M' as const, x: 0, y: 0 },
      { type: 'L' as const, x: 20, y: 0 },
      { type: 'L' as const, x: 20, y: 20 },
      { type: 'L' as const, x: 0, y: 20 },
      { type: 'Z' as const },
    ],
  }],
  strokes: [],
  bounds: { x: 0, y: 0, width: 20, height: 20 },
};

/**
 * Path rectangles of every static clip authored by this fixture. The renderer
 * fills each clip Shape through its evaluated world matrix; for these
 * axis-aligned clip rectangles that is exactly a transformed AABB.
 */
const CLIP_RECTS: Record<string, { x: number; y: number; width: number; height: number }> = {
  'clip-shape-left': { x: 10, y: 20, width: 30, height: 40 },
  'clip-media-left': { x: 0, y: 0, width: 20, height: 30 },
  'clip-group-top': { x: 0, y: 0, width: 20, height: 10 },
};

function squareShapeNode(id: string, localTransform: AffineMatrix2D = identity()) {
  return {
    type: 'opaque' as const,
    id,
    drawOrder: 0,
    localTransform,
    opaqueKind: 'shape' as const,
    fallbackScope: 'subtree' as const,
    fallbackAssetId: ISOLATED_SVG_ASSET_ID,
    fallbackViewBox: { x: 0, y: 0, width: 20, height: 20 },
  };
}

function squareOverride() {
  return {
    baseViewBox: { x: 0, y: 0, width: 20, height: 20 },
    regions: [SQUARE_REGION],
    excludedRegionRefs: [],
    extractedRegions: [],
  };
}

function sourceFrame() {
  return {
    ordinal: 0,
    sourceFrameIndex: 0,
    sourceViewport: { x: 0, y: 0, width: 1_000, height: 1_000 },
    offset: { x: 0, y: 0 },
    startMs: 0,
    durationMs: FRAME_DURATION_MS,
    createdBySequenceImport: false,
  };
}

interface BaseAnimation {
  readonly source: Record<string, unknown>;
  readonly frames: readonly Record<string, unknown>[];
}

function clipSourceDefinition(base: BaseAnimation, clippedBlend = false): FlaGraphicDefinition {
  return FlaGraphicDefinitionSchema.parse({
    id: CLIP_GRAPHIC_ID,
    name: '裁剪来源元件',
    kind: 'fla-graphic',
    source: {
      ...base.source,
      targetKind: 'graphic-symbol',
      targetName: 'ClipSourceGraphic',
      startFrameIndex: 0,
      endFrameIndex: 0,
      canvas: { width: 1_000, height: 1_000 },
      anchor: { x: 0, y: 0 },
    },
    durationMs: FRAME_DURATION_MS,
    frames: [{ ...base.frames[0]!, ...sourceFrame() }],
    structure: {
      version: 1,
      symbolDefinitions: {
        'sym-faded': {
          symbolRef: 'FadedChild',
          children: [squareShapeNode('faded-shape')],
        },
        'sym-plain': {
          symbolRef: 'PlainChild',
          children: [squareShapeNode('plain-shape')],
        },
      },
      frames: [{
        ordinal: 0,
        layers: [{
          name: '来源裁剪图层',
          nodes: [
            {
              type: 'opaque',
              id: 'clip-shape',
              drawOrder: 0,
              // Authored translate (100,200); path/viewBox origin (10,20).
              localTransform: identity(100, 200),
              opaqueKind: 'shape',
              sourceRef: 'fla-shape-clipped',
              fallbackScope: 'subtree',
              fallbackAssetId: ISOLATED_SVG_ASSET_ID,
              fallbackViewBox: { ...ORIGIN_VIEW_BOX },
              clipPaths: [{
                shapes: [{
                  shapeId: 'clip-shape-left',
                  worldTransform: identity(100, 200),
                  pathData: ['M10 20 L40 20 L40 60 L10 60 Z'],
                }],
              }],
            },
            {
              type: 'bitmap',
              id: 'clip-media',
              drawOrder: 1,
              localTransform: identity(300, 40),
              bitmapRef: '星形.png',
              assetId: UNUSED_MEDIA_ASSET_ID,
              clipPaths: [{
                shapes: [{
                  shapeId: 'clip-media-left',
                  worldTransform: identity(300, 40),
                  pathData: ['M0 0 L20 0 L20 30 L0 30 Z'],
                }],
              }],
            },
            ...(clippedBlend ? [{
              ...squareShapeNode('clip-group-backdrop', identity(500, 0)),
              drawOrder: 2,
            }] : []),
            {
              type: 'group',
              id: 'clip-group',
              drawOrder: clippedBlend ? 3 : 2,
              groupId: 'clip-group',
              localTransform: identity(500, 0),
              clipPaths: [{
                shapes: [{
                  shapeId: 'clip-group-top',
                  worldTransform: identity(500, 0),
                  pathData: ['M0 0 L20 0 L20 10 L0 10 Z'],
                }],
              }],
              children: [{
                ...squareShapeNode('clip-group-shape'),
                ...(clippedBlend ? { blendMode: 'multiply' as const } : {}),
              }],
            },
            {
              type: 'symbol',
              id: 'faded-symbol',
              drawOrder: clippedBlend ? 4 : 3,
              symbolRef: 'FadedChild',
              nestedDefinitionId: 'sym-faded',
              opacity: 0.5,
              localTransform: identity(800, 0),
            },
            {
              type: 'symbol',
              id: 'plain-symbol',
              drawOrder: clippedBlend ? 5 : 4,
              symbolRef: 'PlainChild',
              nestedDefinitionId: 'sym-plain',
              localTransform: identity(900, 0),
            },
            {
              type: 'opaque',
              id: 'blend-shape',
              drawOrder: clippedBlend ? 6 : 5,
              localTransform: identity(700, 300),
              opaqueKind: 'shape',
              blendMode: 'multiply',
              fallbackScope: 'subtree',
              fallbackAssetId: ISOLATED_SVG_ASSET_ID,
              fallbackViewBox: { x: 0, y: 0, width: 20, height: 20 },
            },
          ],
        }],
      }],
    },
    flaGraphicSharedShapeOverrides: {
      '0': {
        [JSON.stringify(['clip-shape'])]: {
          baseViewBox: { ...ORIGIN_VIEW_BOX },
          regions: [ORIGIN_REGION],
          excludedRegionRefs: [],
          extractedRegions: [],
        },
        ...(clippedBlend ? {
          [JSON.stringify(['clip-group-backdrop'])]: {
            ...squareOverride(),
            regions: [{ ...SQUARE_REGION, fill: { ...SQUARE_REGION.fill, color: '#ff0000' } }],
          },
        } : {}),
        [JSON.stringify(['clip-group', 'clip-group-shape'])]: squareOverride(),
        [JSON.stringify(['faded-symbol', 'faded-shape'])]: squareOverride(),
        [JSON.stringify(['plain-symbol', 'plain-shape'])]: squareOverride(),
        [JSON.stringify(['blend-shape'])]: squareOverride(),
      },
    },
  });
}

interface ClipFixture {
  readonly project: Project;
  readonly shotId: string;
  readonly clipLayerId: string;
}

function buildClipFixture(clippedBlend = false): ClipFixture {
  const fixture = buildSourceGraphicFixture();
  const baseAnimation = fixture.baseProject.animations[0] as unknown as BaseAnimation;
  const nativeBitmap = buildNativeBitmapOnlyProject();
  const project = ProjectSchema.parse({
    ...fixture.project,
    animations: [
      ...fixture.project.animations,
      clipSourceDefinition(baseAnimation, clippedBlend),
      ...nativeBitmap.project.animations,
    ],
  });
  const placed = placeGraphicLayer(project, fixture.shotId, CLIP_GRAPHIC_ID);
  // A real coverage-mask layer must survive native content authoring unchanged.
  const shot = placed.project.shots.find((candidate) => candidate.id === fixture.shotId)!;
  const background = shot.layers[0]!;
  const withMaskLayer = ProjectSchema.parse({
    ...placed.project,
    shots: placed.project.shots.map((candidate) =>
      candidate.id === fixture.shotId
        ? {
            ...candidate,
            layers: [
              ...candidate.layers,
              {
                ...background,
                id: 'c5100000-0000-4000-8000-0000000000f1',
                name: '遮罩层 1510',
                maskTargets: [placed.layerId],
              },
            ],
          }
        : candidate,
    ),
  });
  return {
    project: withMaskLayer,
    shotId: fixture.shotId,
    clipLayerId: placed.layerId,
  };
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

/** Unclipped visible content bounds in Definition coordinates (production selector). */
function contentBounds(
  visual: EvaluatedFlaGraphicVisual,
  node: EvaluatedFlaGraphicNode,
  assets: Project['assets'],
): Bounds {
  const measured = measureFlaGraphicSubtreeBounds(
    { ...visual, layers: [{ name: 'measured', nodes: [node] }] },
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

function transformedAabb(matrix: AffineMatrix2D, rect: Bounds): Bounds {
  const corners: readonly [number, number][] = [
    [rect.x, rect.y],
    [rect.x + rect.width, rect.y],
    [rect.x, rect.y + rect.height],
    [rect.x + rect.width, rect.y + rect.height],
  ];
  const xs = corners.map(([x, y]) => matrix.a * x + matrix.c * y + matrix.tx);
  const ys = corners.map(([x, y]) => matrix.b * x + matrix.d * y + matrix.ty);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
}

function intersectBounds(left: Bounds, right: Bounds): Bounds {
  const minX = Math.max(left.x, right.x);
  const minY = Math.max(left.y, right.y);
  const maxX = Math.min(left.x + left.width, right.x + right.width);
  const maxY = Math.min(left.y + left.height, right.y + right.height);
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Visible bounds after the same clip semantics the Canvas renderer uses: the
 * Shapes of one clip path form a union applied with `destination-in`, and
 * separate clip paths intersect. The fixture authors axis-aligned clip
 * rectangles, so the clipped AABB is exact.
 */
function clippedBounds(
  visual: EvaluatedFlaGraphicVisual,
  node: EvaluatedFlaGraphicNode,
  assets: Project['assets'],
): Bounds {
  let bounds = contentBounds(visual, node, assets);
  for (const clipPath of node.clipPaths) {
    const shapeAabbs = clipPath.shapes.map((shape) => {
      const rect = CLIP_RECTS[shape.shapeId];
      if (!rect) throw new Error(`unexpected clip shape ${shape.shapeId}`);
      return transformedAabb(shape.worldTransform, rect);
    });
    if (shapeAabbs.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
    const minX = Math.min(...shapeAabbs.map((aabb) => aabb.x));
    const minY = Math.min(...shapeAabbs.map((aabb) => aabb.y));
    const maxX = Math.max(...shapeAabbs.map((aabb) => aabb.x + aabb.width));
    const maxY = Math.max(...shapeAabbs.map((aabb) => aabb.y + aabb.height));
    bounds = intersectBounds(bounds, {
      x: minX,
      y: minY,
      width: maxX - minX,
      height: maxY - minY,
    });
  }
  return bounds;
}

function expectBoundsClose(actual: Bounds, expected: Bounds): void {
  expect(actual.x).toBeCloseTo(expected.x, 6);
  expect(actual.y).toBeCloseTo(expected.y, 6);
  expect(actual.width).toBeCloseTo(expected.width, 6);
  expect(actual.height).toBeCloseTo(expected.height, 6);
}

function structureNodeAtPath(
  definition: FlaGraphicDefinition,
  path: readonly string[],
): FlaGraphicStructureNode {
  let nodes: readonly FlaGraphicStructureNode[] = definition.structure!.frames[0]!.layers
    .flatMap((layer) => layer.nodes);
  let current: FlaGraphicStructureNode | undefined;
  for (const id of path) {
    current = nodes.find((node) => node.id === id);
    if (!current) throw new Error(`structure node ${JSON.stringify(path)} is missing`);
    nodes = current.type === 'group' ? current.children : [];
  }
  return current!;
}

/** Authored clip-path count on one structure node (the ticket's copiedClipCount). */
function structureClipCount(definition: FlaGraphicDefinition, path: readonly string[]): number {
  return structureNodeAtPath(definition, path).clipPaths?.length ?? 0;
}

describe('issue #1510 U2 supported static clips survive native content extraction', () => {
  it('carries a static clip on a vector Shape through add, copy and create', () => {
    const fixture = buildClipFixture();
    const sourceDefinition = definitionOf(fixture.project, CLIP_GRAPHIC_ID);
    expect(structureClipCount(sourceDefinition, ['clip-shape'])).toBe(1);
    const sourceVisual = definitionVisual(fixture.project, CLIP_GRAPHIC_ID);
    const sourceNode = evaluatedNodeAtPath(sourceVisual, ['clip-shape']);
    expect(sourceNode.clipPaths).toHaveLength(1);
    expectBoundsClose(clippedBounds(sourceVisual, sourceNode, fixture.project.assets), {
      x: 110,
      y: 220,
      width: 30,
      height: 40,
    });

    const added = addNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 0,
      layerIndex: 0,
      source: {
        animationId: CLIP_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: ['clip-shape'],
      },
      createId: deterministicIds(),
    });
    const addedDefinition = definitionOf(added.project, NATIVE_ID);
    // sourceClipCount=1 must not become copiedClipCount=0.
    expect(structureClipCount(addedDefinition, added.nodePath)).toBe(1);
    let addedVisual = definitionVisual(added.project, NATIVE_ID);
    let addedNode = evaluatedNodeAtPath(addedVisual, added.nodePath);
    expect(addedNode.clipPaths).toHaveLength(1);
    // The clip keeps its Definition-space placement: no viewBox-origin offset
    // is re-applied on top of the U1 content correction.
    expect(addedNode.clipPaths[0]!.shapes[0]!.worldTransform).toEqual(identity(100, 200));
    expectBoundsClose(clippedBounds(addedVisual, addedNode, added.project.assets), {
      x: 110,
      y: 220,
      width: 30,
      height: 40,
    });
    // The clipped material is no longer a full, unclipped block.
    expectBoundsClose(contentBounds(addedVisual, addedNode, added.project.assets), {
      x: 110,
      y: 220,
      width: 60,
      height: 40,
    });

    // Copying the new node keeps the clip (and never accumulates the offset).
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
    expect(structureClipCount(definitionOf(copied.project, NATIVE_ID), copied.nodePath)).toBe(1);
    addedVisual = definitionVisual(copied.project, NATIVE_ID);
    addedNode = evaluatedNodeAtPath(addedVisual, copied.nodePath);
    expectBoundsClose(clippedBounds(addedVisual, addedNode, copied.project.assets), {
      x: 110,
      y: 220,
      width: 30,
      height: 40,
    });

    // Normalized creation shifts the content and its clip together to (0,0).
    const created = createNativeGraphicDefinitionFromNodes(fixture.project, {
      shotId: fixture.shotId,
      layerId: fixture.clipLayerId,
      frameOrdinal: 0,
      nodePaths: [['clip-shape']],
      createId: deterministicIds(),
    });
    const createdDefinition = definitionOf(created.project, created.animationId);
    const createdPath = [createdDefinition.structure!.frames[0]!.layers[0]!.nodes[0]!.id];
    expect(structureClipCount(createdDefinition, createdPath)).toBe(1);
    const createdVisual = definitionVisual(created.project, created.animationId);
    const createdNode = evaluatedNodeAtPath(createdVisual, createdPath);
    expect(createdNode.clipPaths).toHaveLength(1);
    expect(createdDefinition.source.canvas).toEqual({ width: 60, height: 40 });
    expectBoundsClose(clippedBounds(createdVisual, createdNode, created.project.assets), {
      x: 0,
      y: 0,
      width: 30,
      height: 40,
    });
    // The source Definition itself is untouched byte-for-byte.
    expect(JSON.stringify(definitionOf(created.project, CLIP_GRAPHIC_ID)))
      .toBe(JSON.stringify(sourceDefinition));
  });

  it('carries a static clip on bound media through add and replace', () => {
    const fixture = buildClipFixture();
    const sourceDefinition = definitionOf(fixture.project, CLIP_GRAPHIC_ID);
    expect(structureClipCount(sourceDefinition, ['clip-media'])).toBe(1);

    const added = addNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 0,
      layerIndex: 0,
      source: {
        animationId: CLIP_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: ['clip-media'],
      },
      createId: deterministicIds(),
    });
    expect(structureClipCount(definitionOf(added.project, NATIVE_ID), added.nodePath)).toBe(1);
    let visual = definitionVisual(added.project, NATIVE_ID);
    let node = evaluatedNodeAtPath(visual, added.nodePath);
    expect(node.clipPaths).toHaveLength(1);
    expect(node.clipPaths[0]!.shapes[0]!.worldTransform).toEqual(identity(300, 40));
    expectBoundsClose(clippedBounds(visual, node, added.project.assets), {
      x: 300,
      y: 40,
      width: 20,
      height: 30,
    });

    // Replacement keeps the target authored placement (identity) and moves the
    // clip with the replaced media instead of leaving it at the source position.
    const replaced = replaceNativeGraphicNode(added.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 0,
      nodePath: ['native-media-node'],
      source: {
        animationId: CLIP_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: ['clip-media'],
      },
    });
    const replacedDefinition = definitionOf(replaced, NATIVE_ID);
    const replacedNode = structureNodeAtPath(replacedDefinition, ['native-media-node']);
    expect(replacedNode.type).toBe('bitmap');
    expect(replacedNode.localTransform).toEqual(identity(0, 0));
    expect(replacedNode.clipPaths).toHaveLength(1);
    visual = definitionVisual(replaced, NATIVE_ID);
    node = evaluatedNodeAtPath(visual, ['native-media-node']);
    expectBoundsClose(clippedBounds(visual, node, replaced.assets), {
      x: 0,
      y: 0,
      width: 20,
      height: 30,
    });
    // Target identity and the untouched sibling node are preserved.
    expect(replacedDefinition.structure!.frames[0]!.layers[0]!.nodes.map((entry) => entry.id))
      .toEqual(['native-media-node', added.nodePath[0]]);
    expect(node.clipPaths[0]!.shapes[0]!.pathData)
      .toEqual(['M0 0 L20 0 L20 30 L0 30 Z']);
  });

  it('inherits an ancestor Group clip when the selected child is extracted', () => {
    const fixture = buildClipFixture();
    const added = addNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 0,
      layerIndex: 0,
      source: {
        animationId: CLIP_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: ['clip-group', 'clip-group-shape'],
      },
      createId: deterministicIds(),
    });
    expect(structureClipCount(definitionOf(added.project, NATIVE_ID), added.nodePath)).toBe(1);
    const visual = definitionVisual(added.project, NATIVE_ID);
    const node = evaluatedNodeAtPath(visual, added.nodePath);
    expect(node.clipPaths).toHaveLength(1);
    expect(node.clipPaths[0]!.shapes[0]!.shapeId).toBe('clip-group-top');
    expectBoundsClose(clippedBounds(visual, node, added.project.assets), {
      x: 500,
      y: 0,
      width: 20,
      height: 10,
    });
    // The source Definition keeps its Group clip.
    expect(structureClipCount(definitionOf(added.project, CLIP_GRAPHIC_ID), ['clip-group'])).toBe(1);
  });

  it('does not flatten a blended leaf out of its clipped Group composite space', () => {
    const fixture = buildClipFixture(true);
    const before = JSON.stringify(fixture.project);
    const visual = definitionVisual(fixture.project, CLIP_GRAPHIC_ID);
    const group = evaluatedNodeAtPath(visual, ['clip-group']);
    const child = evaluatedNodeAtPath(visual, ['clip-group', 'clip-group-shape']);
    // The external red backdrop overlaps the child but sits outside the
    // clipped Group's scratch canvas. Multiply must not be moved onto it.
    expect(evaluatedNodeAtPath(visual, ['clip-group-backdrop']).vectorVisual!.regions[0]!.fill)
      .toMatchObject({ color: '#ff0000' });
    expect(evaluateFlaGraphicNodeCompositePlan(group))
      .toMatchObject({ needsComposite: true, hasClips: true, blendMode: 'normal' });
    expect(evaluateFlaGraphicNodeCompositePlan(child))
      .toMatchObject({ blendMode: 'multiply', canvasCompositeOperation: 'multiply' });

    const source = {
      animationId: CLIP_GRAPHIC_ID,
      frameOrdinal: 0,
      nodePath: ['clip-group', 'clip-group-shape'],
    };
    const expectUnsupported = (run: () => unknown) => {
      let caught: unknown;
      try {
        run();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(LayerServiceError);
      expect((caught as LayerServiceError).code).toBe('NATIVE_GRAPHIC_COMPOSITE_UNSUPPORTED');
      expect((caught as LayerServiceError).message).toContain('混合模式');
    };
    expectUnsupported(() => describeNativeGraphicNodeSource(fixture.project, source));
    expectUnsupported(() => addNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID, frameOrdinal: 0, layerIndex: 0, source,
      createId: deterministicIds(),
    }));
    expectUnsupported(() => replaceNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID, frameOrdinal: 0, nodePath: ['native-media-node'], source,
    }));
    expectUnsupported(() => createNativeGraphicDefinitionFromNodes(fixture.project, {
      shotId: fixture.shotId, layerId: fixture.clipLayerId, frameOrdinal: 0,
      nodePaths: [['clip-group']], createId: deterministicIds(),
    }));
    expect(JSON.stringify(fixture.project)).toBe(before);
  });

  it('refuses to silently flatten a non-neutral ancestor composite and keeps healthy sources editable', () => {
    const fixture = buildClipFixture();
    const before = JSON.stringify(fixture.project);
    const expectUnsupported = (run: () => unknown) => {
      let caught: unknown = null;
      try {
        run();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(LayerServiceError);
      expect((caught as LayerServiceError).code).toBe('NATIVE_GRAPHIC_COMPOSITE_UNSUPPORTED');
      expect((caught as LayerServiceError).message).toContain('不透明度');
      expect((caught as LayerServiceError).message).toContain('外观');
    };
    expectUnsupported(() =>
      addNativeGraphicNode(fixture.project, {
        animationId: NATIVE_ID,
        frameOrdinal: 0,
        layerIndex: 0,
        source: {
          animationId: CLIP_GRAPHIC_ID,
          frameOrdinal: 0,
          nodePath: ['faded-symbol'],
        },
        createId: deterministicIds(),
      }),
    );
    expectUnsupported(() =>
      createNativeGraphicDefinitionFromNodes(fixture.project, {
        shotId: fixture.shotId,
        layerId: fixture.clipLayerId,
        frameOrdinal: 0,
        nodePaths: [['faded-symbol', 'faded-shape']],
        createId: deterministicIds(),
      }),
    );
    // The picker pre-check reports the same explicit local not-applicable path.
    expectUnsupported(() =>
      describeNativeGraphicNodeSource(fixture.project, {
        animationId: CLIP_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: ['faded-symbol'],
      }),
    );
    // A refused source never writes.
    expect(JSON.stringify(fixture.project)).toBe(before);

    // A neutral Symbol ancestor stays editable.
    const added = addNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 0,
      layerIndex: 0,
      source: {
        animationId: CLIP_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: ['plain-symbol'],
      },
      createId: deterministicIds(),
    });
    const visual = definitionVisual(added.project, NATIVE_ID);
    const node = evaluatedNodeAtPath(visual, added.nodePath);
    expectBoundsClose(contentBounds(visual, node, added.project.assets), {
      x: 900,
      y: 0,
      width: 20,
      height: 20,
    });

    // A Shape's own supported blend mode belongs to the node itself, so it is a
    // lossless preserve (unlike a flattened ancestor composite).
    const blended = addNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 0,
      layerIndex: 0,
      source: {
        animationId: CLIP_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: ['blend-shape'],
      },
      createId: deterministicIds(),
    });
    const blendedNode = evaluatedNodeAtPath(
      definitionVisual(blended.project, NATIVE_ID),
      blended.nodePath,
    );
    expect(blendedNode.source).toMatchObject({ type: 'opaque', blendMode: 'multiply' });
    expect(evaluateFlaGraphicNodeCompositePlan(blendedNode).blendMode).toBe('multiply');
  });

  it('keeps source clips, other instances and maskTargets intact in one undo and across reopen', () => {
    const fixture = buildClipFixture();
    const store = new EditorProjectStore();
    store.open(PROJECT_ROOT, fixture.project);
    const layerStore = new LayerStore(
      store,
      { getCurrentShotId: () => fixture.shotId },
      new LayerService(),
      { select: () => undefined },
    );
    const projectBefore = JSON.stringify(fixture.project);
    const shotsBefore = JSON.stringify(fixture.project.shots);
    const sourceDefinitionBefore = JSON.stringify(
      definitionOf(fixture.project, CLIP_GRAPHIC_ID),
    );
    const undoBefore = store.history.getSnapshot().undoCount;
    const revisionBefore = store.getSnapshot()!.revision;

    const createdPath = layerStore.addNativeGraphicNode({
      animationId: NATIVE_ID,
      frameOrdinal: 0,
      layerIndex: 0,
      source: {
        animationId: CLIP_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: ['clip-shape'],
      },
    });
    expect(store.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    expect(store.getSnapshot()!.revision).toBe(revisionBefore + 1);
    const edited = store.getSnapshot()!.project;
    expect(structureClipCount(definitionOf(edited, NATIVE_ID), createdPath)).toBe(1);
    // The source Definition, every existing Layer (including maskTargets) and
    // therefore every other instance are untouched.
    expect(JSON.stringify(definitionOf(edited, CLIP_GRAPHIC_ID))).toBe(sourceDefinitionBefore);
    expect(JSON.stringify(edited.shots)).toBe(shotsBefore);

    expect(store.undo()).toBe(true);
    expect(JSON.stringify(store.getSnapshot()!.project)).toBe(projectBefore);
    expect(store.redo()).toBe(true);
    const redone = store.getSnapshot()!.project;
    expect(structureClipCount(definitionOf(redone, NATIVE_ID), createdPath)).toBe(1);

    // Save/reopen keeps the carried clip legal and visually identical.
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(redone)));
    expect(structureClipCount(definitionOf(reopened, NATIVE_ID), createdPath)).toBe(1);
    const editedVisual = definitionVisual(redone, NATIVE_ID);
    const reopenedVisual = definitionVisual(reopened, NATIVE_ID);
    expect(JSON.stringify(reopenedVisual)).toBe(JSON.stringify(editedVisual));
    const node = evaluatedNodeAtPath(reopenedVisual, createdPath);
    expectBoundsClose(clippedBounds(reopenedVisual, node, reopened.assets), {
      x: 110,
      y: 220,
      width: 30,
      height: 40,
    });
  });
});
