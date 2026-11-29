import { describe, expect, it } from 'vitest';
import {
  FlaGraphicDefinitionSchema,
  LayerService,
  ProjectSchema,
  addNativeGraphicNode,
  createNativeGraphicDefinitionFromNodes,
  describeNativeGraphicNodeSource,
  duplicateNativeGraphicDefinition,
  evaluateFlaGraphicVisual,
  evaluateShotAtTime,
  extendNativeGraphicExposure,
  groupNativeGraphicNodes,
  isFlaGraphicDefinition,
  replaceNativeGraphicNode,
  resolveLayerVisualParts,
  type EvaluatedFlaGraphicNode,
  type EvaluatedFlaGraphicVisual,
  type FlaGraphicDefinition,
  type Project,
} from '../../src/domain';
import { LayerServiceError } from '../../src/domain/services/LayerService';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerStore } from '../../src/renderer/stores/layerStore';
import { collectExportPreparationMedia } from '../../src/domain/export-preparation';
import {
  CIRCLE_REGION,
  RECT_REGION,
  SOURCE_CIRCLE_PATH,
  SOURCE_GRAPHIC_ID,
  SOURCE_RECT_PATH,
  UNUSED_MEDIA_ASSET_ID,
  buildSourceGraphicFixture,
  placeGraphicLayer,
} from '../helpers/nativeGraphicProject';

/**
 * Issue #1488 (FLA-RIG-GAP-A2) — add real editable vector nodes / already-bound
 * media into a native Definition on the selected content layer of the current
 * authored frame, and replace a selected native leaf while keeping its
 * identity/order/placement and localizing reference cleanup.
 */

const FPS = 24;
const FRAME_MS = 1_000 / FPS;
const PROJECT_ROOT = 'D:\\PandaStage-Acceptance\\issue-1488';
const NATIVE_ID = '70000000-0000-4000-8000-0000000000e1';
const NATIVE_COPY_NAME = '原生内容副本';

const identity = (tx = 0, ty = 0) => ({ a: 1, b: 0, c: 0, d: 1, tx, ty });

let idCounter = 0;
function deterministicIds(): () => string {
  return () => {
    idCounter += 1;
    return `b2000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
  };
}

function bitmapNode(id: string, drawOrder: number, tx: number, ty: number) {
  return {
    type: 'bitmap' as const,
    id,
    authored: 'native' as const,
    drawOrder,
    localTransform: identity(tx, ty),
    bitmapRef: '星形.png',
    assetId: UNUSED_MEDIA_ASSET_ID,
  };
}

function frameRecord(ordinal: number) {
  return {
    ordinal,
    sourceFrameIndex: ordinal,
    sourceViewport: { x: 0, y: 0, width: 40, height: 30 },
    offset: { x: 0, y: 0 },
    startMs: ordinal * FRAME_MS,
    durationMs: FRAME_MS,
    createdBySequenceImport: false,
  };
}

function multiLayerNativeDefinition(): FlaGraphicDefinition {
  return FlaGraphicDefinitionSchema.parse({
    id: NATIVE_ID,
    name: '多帧多图层原生元件',
    kind: 'fla-graphic',
    source: {
      origin: 'native',
      targetKind: 'graphic-symbol',
      targetName: '多帧多图层原生元件',
      startFrameIndex: 0,
      endFrameIndex: 1,
      sourceFps: FPS,
      canvas: { width: 40, height: 30 },
      anchor: { x: 0, y: 0 },
      documentCanvas: { width: 40, height: 30 },
    },
    durationMs: 2 * FRAME_MS,
    frames: [frameRecord(0), frameRecord(1)],
    structure: {
      version: 1,
      frames: [
        {
          ordinal: 0,
          layers: [
            { name: '底层', nodes: [bitmapNode('f0-lower', 0, 0, 0)] },
            { name: '上层', nodes: [bitmapNode('f0-upper', 0, 10, 5)] },
          ],
        },
        {
          ordinal: 1,
          layers: [
            { name: '底层', nodes: [bitmapNode('f1-lower', 0, 0, 10)] },
            { name: '上层', nodes: [bitmapNode('f1-upper', 0, 20, 15)] },
          ],
        },
      ],
    },
  });
}

interface AuthoringFixture {
  readonly project: Project;
  readonly shotId: string;
  readonly layerAId: string;
  readonly layerBId: string;
  readonly animationId: string;
}

function buildAuthoringFixture(): AuthoringFixture {
  const base = buildSourceGraphicFixture();
  const project = ProjectSchema.parse({
    ...base.project,
    animations: [...base.project.animations, multiLayerNativeDefinition()],
  });
  const placedA = placeGraphicLayer(project, base.shotId, NATIVE_ID);
  const placedB = placeGraphicLayer(placedA.project, base.shotId, NATIVE_ID);
  return {
    project: placedB.project,
    shotId: base.shotId,
    layerAId: placedA.layerId,
    layerBId: placedB.layerId,
    animationId: NATIVE_ID,
  };
}

function definitionOf(project: Project, animationId: string): FlaGraphicDefinition {
  const animation = project.animations.find((candidate) => candidate.id === animationId);
  if (!animation || !isFlaGraphicDefinition(animation)) {
    throw new Error(`animation ${animationId} is not a Graphic Definition`);
  }
  return animation;
}

function evaluatedNodeAtPath(
  visual: ReturnType<typeof evaluateFlaGraphicVisual>,
  path: readonly string[],
): EvaluatedFlaGraphicNode | null {
  if (!visual?.layers) return null;
  const visit = (nodes: readonly EvaluatedFlaGraphicNode[]): EvaluatedFlaGraphicNode | null => {
    for (const node of nodes) {
      if (node.path.length === path.length && node.path.every((part, index) => part === path[index])) {
        return node;
      }
      const nested = visit(node.children);
      if (nested) return nested;
    }
    return null;
  };
  return visit(visual.layers.flatMap((layer) => layer.nodes));
}

function definitionVisual(
  project: Project,
  animationId: string,
  frameOrdinal: number,
  internalTimeMs?: number,
): EvaluatedFlaGraphicVisual {
  const visual = evaluateFlaGraphicVisual({
    definition: definitionOf(project, animationId),
    frameOrdinal,
    mode: 'definition',
    ...(internalTimeMs === undefined ? {} : { internalTimeMs }),
  });
  if (!visual) throw new Error('definition visual is missing');
  return visual;
}

function instanceVisual(
  project: Project,
  animationId: string,
  frameOrdinal: number,
  layerId: string,
) {
  const layer = project.shots.flatMap((shot) => shot.layers).find((candidate) => candidate.id === layerId);
  return evaluateFlaGraphicVisual({
    definition: definitionOf(project, animationId),
    frameOrdinal,
    mode: 'instance',
    ...(layer?.flaGraphicInstanceTransformOverrides
      ? { instanceTransformOverrides: layer.flaGraphicInstanceTransformOverrides }
      : {}),
    ...(layer?.flaGraphicInstanceShapeOverrides
      ? { instanceShapeOverrides: layer.flaGraphicInstanceShapeOverrides }
      : {}),
  });
}

function layerAt(project: Project, layerId: string) {
  return project.shots.flatMap((shot) => shot.layers).find((layer) => layer.id === layerId)!;
}

function nodeIdsInLayer(definition: FlaGraphicDefinition, ordinal: number, layerIndex: number): string[] {
  return definition.structure!.frames
    .find((frame) => frame.ordinal === ordinal)!
    .layers[layerIndex]!
    .nodes.map((node) => node.id);
}

function expectErrorCode(run: () => unknown, code: string): void {
  let caught: unknown = null;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(LayerServiceError);
  expect((caught as LayerServiceError).code).toBe(code);
}

describe('issue #1488 add native content on the selected content layer', () => {
  it('inserts a real vector source into the selected layer of the authoritative non-zero frame only', () => {
    const fixture = buildAuthoringFixture();
    const framesBefore = JSON.stringify(definitionOf(fixture.project, NATIVE_ID).structure!.frames);
    const frame0Before = JSON.stringify(definitionVisual(fixture.project, NATIVE_ID, 0).layers);
    const sourceBackedBefore = JSON.stringify(
      evaluateFlaGraphicVisual({
        definition: definitionOf(fixture.project, SOURCE_GRAPHIC_ID),
        frameOrdinal: 0,
        mode: 'definition',
      }),
    );
    const otherDefinitionsBefore = JSON.stringify(
      fixture.project.animations.filter((candidate) => candidate.id !== NATIVE_ID),
    );

    const added = addNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 1,
      layerIndex: 1,
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_CIRCLE_PATH],
      },
      createId: deterministicIds(),
    });
    const definition = definitionOf(added.project, NATIVE_ID);
    expect(added.layerIndex).toBe(1);
    expect(added.authoredFrameOrdinal).toBe(1);
    expect(added.nodePath).toHaveLength(1);
    expect(nodeIdsInLayer(definition, 1, 1)).toEqual(['f1-upper', added.nodePath[0]]);
    // The neighbouring layer and the other authored frame are byte-identical.
    expect(nodeIdsInLayer(definition, 1, 0)).toEqual(['f1-lower']);
    const framesAfter = definition.structure!.frames;
    expect(JSON.stringify(framesAfter[0])).toBe(
      JSON.stringify(JSON.parse(framesBefore)[0]),
    );
    // Draw order stays contiguous inside the target layer.
    expect(
      framesAfter[1]!.layers[1]!.nodes.map((node) => node.drawOrder),
    ).toEqual([0, 1]);
    // The shared shape override lands on frame 1 by the full node path only.
    const override =
      definition.flaGraphicSharedShapeOverrides!['1']![JSON.stringify(added.nodePath)]!;
    expect(override.regions[0]!.regionRef).toBe(CIRCLE_REGION.regionRef);
    expect(definition.flaGraphicSharedShapeOverrides!['0']?.[JSON.stringify(added.nodePath)])
      .toBeUndefined();

    // The formal evaluator draws the new content on frame 1 and keeps frame 0 intact.
    const frame1 = definitionVisual(added.project, NATIVE_ID, 1);
    const addedNode = evaluatedNodeAtPath(frame1, added.nodePath);
    expect(addedNode).not.toBeNull();
    expect(addedNode!.renderable).toBe(true);
    expect(addedNode!.vectorVisual?.regions[0]!.regionRef).toBe(CIRCLE_REGION.regionRef);
    expect(JSON.stringify(definitionVisual(added.project, NATIVE_ID, 0).layers)).toBe(frame0Before);

    // Both shared instances display the new node on frame 1.
    for (const layerId of [fixture.layerAId, fixture.layerBId]) {
      expect(evaluatedNodeAtPath(instanceVisual(added.project, NATIVE_ID, 1, layerId), added.nodePath))
        .not.toBeNull();
    }
    // No other Definition is rewritten.
    expect(JSON.stringify(
      added.project.animations.filter((candidate) => candidate.id !== NATIVE_ID),
    )).toBe(otherDefinitionsBefore);
    // Legacy source-backed / fallback evaluation never regresses.
    expect(JSON.stringify(
      evaluateFlaGraphicVisual({
        definition: definitionOf(added.project, SOURCE_GRAPHIC_ID),
        frameOrdinal: 0,
        mode: 'definition',
      }),
    )).toBe(sourceBackedBefore);
  });

  it('keeps the legacy default layer and afterNodePath contract for old callers', () => {
    const fixture = buildAuthoringFixture();
    // Omitted layerIndex keeps the historical first-layer append behaviour.
    const legacy = addNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 1,
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_CIRCLE_PATH],
      },
      afterNodePath: ['f1-lower'],
      createId: deterministicIds(),
    });
    expect(legacy.layerIndex).toBe(0);
    expect(nodeIdsInLayer(definitionOf(legacy.project, NATIVE_ID), 1, 0))
      .toEqual(['f1-lower', legacy.nodePath[0]]);
    expect(nodeIdsInLayer(definitionOf(legacy.project, NATIVE_ID), 1, 1)).toEqual(['f1-upper']);

    // An insert anchor in the same selected layer is supported for the
    // historical "duplicate after sibling" contract (including nested layers).
    const duplicated = addNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 1,
      layerIndex: 1,
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_CIRCLE_PATH],
      },
      afterNodePath: ['f1-upper'],
      createId: deterministicIds(),
    });
    expect(nodeIdsInLayer(definitionOf(duplicated.project, NATIVE_ID), 1, 1))
      .toEqual(['f1-upper', duplicated.nodePath[0]]);

    // An insert anchor in a different layer is rejected instead of silently retargeting.
    expectErrorCode(
      () =>
        addNativeGraphicNode(fixture.project, {
          animationId: NATIVE_ID,
          frameOrdinal: 1,
          layerIndex: 1,
          source: {
            animationId: SOURCE_GRAPHIC_ID,
            frameOrdinal: 0,
            nodePath: [...SOURCE_CIRCLE_PATH],
          },
          afterNodePath: ['f1-lower'],
          createId: deterministicIds(),
        }),
      'NATIVE_GRAPHIC_SELECTION_INVALID',
    );
  });

  it('rejects a missing target layer without writing', () => {
    const fixture = buildAuthoringFixture();
    const before = JSON.stringify(fixture.project);
    expectErrorCode(
      () =>
        addNativeGraphicNode(fixture.project, {
          animationId: NATIVE_ID,
          frameOrdinal: 1,
          layerIndex: 9,
          source: {
            animationId: SOURCE_GRAPHIC_ID,
            frameOrdinal: 0,
            nodePath: [...SOURCE_CIRCLE_PATH],
          },
          createId: deterministicIds(),
        }),
      'NATIVE_GRAPHIC_LAYER_NOT_FOUND',
    );
    expect(JSON.stringify(fixture.project)).toBe(before);
  });

  it('writes to the authored frame when the selected exposure cell is held', () => {
    const fixture = buildAuthoringFixture();
    const extended = extendNativeGraphicExposure(fixture.project, {
      animationId: NATIVE_ID,
      count: 2,
    });
    const added = addNativeGraphicNode(extended.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 3,
      layerIndex: 1,
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_CIRCLE_PATH],
      },
      createId: deterministicIds(),
    });
    expect(added.authoredFrameOrdinal).toBe(1);
    const definition = definitionOf(added.project, NATIVE_ID);
    expect(definition.flaGraphicSharedShapeOverrides!['1']?.[JSON.stringify(added.nodePath)])
      .toBeDefined();
    expect(definition.flaGraphicSharedShapeOverrides!['2']).toBeUndefined();
    expect(definition.flaGraphicSharedShapeOverrides!['3']).toBeUndefined();
    for (const heldOrdinal of [2, 3]) {
      expect(
        evaluatedNodeAtPath(definitionVisual(added.project, NATIVE_ID, heldOrdinal), added.nodePath),
      ).not.toBeNull();
    }
  });

  it('adds a real image asset as already-bound media without fabricating a source', () => {
    const fixture = buildAuthoringFixture();
    const assetsBefore = JSON.stringify(fixture.project.assets);
    const added = addNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 1,
      layerIndex: 1,
      source: { kind: 'media-asset', assetId: UNUSED_MEDIA_ASSET_ID },
      createId: deterministicIds(),
    });
    const definition = definitionOf(added.project, NATIVE_ID);
    const node = definition.structure!.frames[1]!.layers[1]!.nodes.find(
      (candidate) => candidate.id === added.nodePath[0],
    )!;
    expect(node).toMatchObject({
      type: 'bitmap',
      authored: 'native',
      assetId: UNUSED_MEDIA_ASSET_ID,
      bitmapRef: '星形.png',
      // 40x30 media centered in the 40x30 authored canvas.
      localTransform: identity(0, 0),
    });
    // Media placement must not leak a foreign Definition path or a baked frame.
    expect(definition.source.basename).toBeUndefined();
    expect(definition.source.sha256).toBeUndefined();
    // The asset is reused, never re-created.
    expect(JSON.stringify(added.project.assets)).toBe(assetsBefore);

    const visual = definitionVisual(added.project, NATIVE_ID, 1);
    expect(visual!.resourceAssetIds).toContain(UNUSED_MEDIA_ASSET_ID);
    expect(evaluatedNodeAtPath(visual, added.nodePath)!.source).toMatchObject({
      type: 'bitmap',
      assetId: UNUSED_MEDIA_ASSET_ID,
    });
    // Reopen parity.
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(added.project)));
    expect(JSON.stringify(
      evaluateFlaGraphicVisual({
        definition: definitionOf(reopened, NATIVE_ID),
        frameOrdinal: 1,
        mode: 'definition',
      }),
    )).toBe(JSON.stringify(visual));
  });

  it('summarizes a real source before the write and refuses unusable selections', () => {
    const fixture = buildAuthoringFixture();
    const vector = describeNativeGraphicNodeSource(fixture.project, {
      animationId: SOURCE_GRAPHIC_ID,
      frameOrdinal: 0,
      nodePath: [...SOURCE_CIRCLE_PATH],
    });
    expect(vector).toEqual({ leafCount: 1, kinds: ['vector'] });
    const media = describeNativeGraphicNodeSource(fixture.project, {
      kind: 'media-asset',
      assetId: UNUSED_MEDIA_ASSET_ID,
    });
    expect(media).toEqual({ leafCount: 1, kinds: ['bitmap'] });
    // A read-only text node is not a legal editable source.
    expectErrorCode(
      () =>
        describeNativeGraphicNodeSource(fixture.project, {
          animationId: SOURCE_GRAPHIC_ID,
          frameOrdinal: 0,
          nodePath: ['readonly-caption'],
        }),
      'NATIVE_GRAPHIC_SOURCE_NODE_NOT_EDITABLE',
    );
    // A missing media asset must not be faked into an empty bitmap.
    expectErrorCode(
      () =>
        describeNativeGraphicNodeSource(fixture.project, {
          kind: 'media-asset',
          assetId: '10000000-0000-4000-8000-0000000000ff',
        }),
      'NATIVE_GRAPHIC_MEDIA_UNRESOLVED',
    );
  });
});

describe('issue #1488 replace a selected native leaf node', () => {
  it('preserves node identity, order and local matrix while registering real new bounds', () => {
    const fixture = buildAuthoringFixture();
    const before = definitionOf(fixture.project, NATIVE_ID);
    const targetBefore = before.structure!.frames[1]!.layers[1]!.nodes[0]!;
    const otherFrameBefore = JSON.stringify(before.structure!.frames[0]);
    const otherDefinitionsBefore = JSON.stringify(
      fixture.project.animations.filter((candidate) => candidate.id !== NATIVE_ID),
    );

    const replaced = replaceNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 1,
      nodePath: ['f1-upper'],
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_CIRCLE_PATH],
      },
    });
    const definition = definitionOf(replaced, NATIVE_ID);
    const targetAfter = definition.structure!.frames[1]!.layers[1]!.nodes[0]!;
    expect(targetAfter.id).toBe('f1-upper');
    expect(targetAfter.drawOrder).toBe(0);
    expect(targetAfter.localTransform).toEqual(targetBefore.localTransform);
    expect(nodeIdsInLayer(definition, 1, 1)).toEqual(['f1-upper']);
    expect(JSON.stringify(definition.structure!.frames[0])).toBe(otherFrameBefore);
    expect(JSON.stringify(
      replaced.animations.filter((candidate) => candidate.id !== NATIVE_ID),
    )).toBe(otherDefinitionsBefore);

    // Real content bounds and resource references of the replaced content.
    const override = definition.flaGraphicSharedShapeOverrides!['1']![JSON.stringify(['f1-upper'])]!;
    expect(override.regions[0]!.regionRef).toBe(CIRCLE_REGION.regionRef);
    expect(override.regions[0]!.bounds).toEqual(CIRCLE_REGION.bounds);
    expect(override.baseViewBox).toEqual({ x: 0, y: 0, width: 100, height: 100 });
    const visual = definitionVisual(replaced, NATIVE_ID, 1);
    const replacedNode = evaluatedNodeAtPath(visual, ['f1-upper'])!;
    expect(replacedNode.renderable).toBe(true);
    expect(replacedNode.vectorVisual!.regions[0]!.bounds).toEqual(CIRCLE_REGION.bounds);
    // The old bitmap media reference is gone from the replaced node.
    expect(replacedNode.source).toMatchObject({ type: 'opaque' });
    expect((replacedNode.source as { assetId?: string }).assetId).toBeUndefined();
    expect(replacedNode.vectorVisual!.regions[0]!.regionRef).toBe(CIRCLE_REGION.regionRef);

    // A/B shared instances see the replacement.
    for (const layerId of [fixture.layerAId, fixture.layerBId]) {
      const node = evaluatedNodeAtPath(
        instanceVisual(replaced, NATIVE_ID, 1, layerId),
        ['f1-upper'],
      )!;
      expect(node.vectorVisual?.regions[0]!.regionRef).toBe(CIRCLE_REGION.regionRef);
    }
  });

  it('replaces a shape with bound media and media with a shape on a non-zero frame', () => {
    const fixture = buildAuthoringFixture();
    const asMedia = replaceNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 1,
      nodePath: ['f1-upper'],
      source: { kind: 'media-asset', assetId: UNUSED_MEDIA_ASSET_ID },
    });
    const mediaDefinition = definitionOf(asMedia, NATIVE_ID);
    expect(
      mediaDefinition.flaGraphicSharedShapeOverrides?.['1']?.[JSON.stringify(['f1-upper'])],
    ).toBeUndefined();
    const mediaNode = mediaDefinition.structure!.frames[1]!.layers[1]!.nodes[0]!;
    expect(mediaNode).toMatchObject({
      type: 'bitmap',
      id: 'f1-upper',
      localTransform: identity(20, 15),
    });

    const asVector = replaceNativeGraphicNode(asMedia, {
      animationId: NATIVE_ID,
      frameOrdinal: 1,
      nodePath: ['f1-upper'],
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_RECT_PATH],
      },
    });
    const vectorDefinition = definitionOf(asVector, NATIVE_ID);
    const vectorNode = vectorDefinition.structure!.frames[1]!.layers[1]!.nodes[0]!;
    expect(vectorNode.type).toBe('opaque');
    expect(vectorNode.localTransform).toEqual(identity(20, 15));
    expect(
      vectorDefinition.flaGraphicSharedShapeOverrides!['1']![JSON.stringify(['f1-upper'])]!
        .regions[0]!.regionRef,
    ).toBe(RECT_REGION.regionRef);
  });

  it('cleans only the replaced path/frame instance references and keeps other edits', () => {
    const fixture = buildAuthoringFixture();
    // Author instance-only shape edits on A for the replaced node and on other
    // nodes/frames. Only the replaced path at the authored frame may be pruned.
    const staleOverride = {
      baseViewBox: { x: 0, y: 0, width: 40, height: 30 },
      regions: [{ ...CIRCLE_REGION }],
      excludedRegionRefs: [],
      extractedRegions: [],
    };
    const keptOverride = {
      baseViewBox: { x: 0, y: 0, width: 40, height: 30 },
      regions: [{ ...RECT_REGION }],
      excludedRegionRefs: [],
      extractedRegions: [],
    };
    const withInstanceEdits = ProjectSchema.parse({
      ...fixture.project,
      shots: fixture.project.shots.map((shot) => ({
        ...shot,
        layers: shot.layers.map((layer) =>
          layer.id === fixture.layerAId
            ? {
                ...layer,
                flaGraphicInstanceShapeOverrides: {
                  ...(layer.flaGraphicInstanceShapeOverrides ?? {}),
                  '1': {
                    [JSON.stringify(['f1-upper'])]: staleOverride,
                    [JSON.stringify(['f1-lower'])]: keptOverride,
                  },
                  '0': { [JSON.stringify(['f0-upper'])]: keptOverride },
                },
              }
            : layer,
        ),
      })),
    });
    const layerBBefore = JSON.stringify(
      withInstanceEdits.shots
        .flatMap((shot) => shot.layers)
        .find((layer) => layer.id === fixture.layerBId)!,
    );
    const replaced = replaceNativeGraphicNode(withInstanceEdits, {
      animationId: NATIVE_ID,
      frameOrdinal: 1,
      nodePath: ['f1-upper'],
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_CIRCLE_PATH],
      },
    });
    const layerA = layerAt(replaced, fixture.layerAId);
    // The stale region edit of the replaced node is pruned at its own frame.
    expect(
      layerA.flaGraphicInstanceShapeOverrides?.['1']?.[JSON.stringify(['f1-upper'])],
    ).toBeUndefined();
    // Other node/frame instance edits survive.
    expect(
      layerA.flaGraphicInstanceShapeOverrides?.['1']?.[JSON.stringify(['f1-lower'])],
    ).toEqual(keptOverride);
    expect(
      layerA.flaGraphicInstanceShapeOverrides?.['0']?.[JSON.stringify(['f0-upper'])],
    ).toEqual(keptOverride);
    // The other instance keeps its own data untouched.
    expect(JSON.stringify(layerAt(replaced, fixture.layerBId))).toBe(layerBBefore);
  });

  it('refuses unsupported replace targets and multi-node sources without writing', () => {
    const fixture = buildAuthoringFixture();
    const before = JSON.stringify(fixture.project);
    // Source-backed Definitions stay read-only for native structure edits.
    expectErrorCode(
      () =>
        replaceNativeGraphicNode(fixture.project, {
          animationId: SOURCE_GRAPHIC_ID,
          frameOrdinal: 0,
          nodePath: [...SOURCE_CIRCLE_PATH],
          source: {
            animationId: SOURCE_GRAPHIC_ID,
            frameOrdinal: 0,
            nodePath: [...SOURCE_RECT_PATH],
          },
        }),
      'NATIVE_GRAPHIC_NOT_NATIVE',
    );
    // Build two real vector nodes on the same layer, then group them.
    const withFirst = addNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 1,
      layerIndex: 1,
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_CIRCLE_PATH],
      },
      createId: deterministicIds(),
    });
    const withTwo = addNativeGraphicNode(withFirst.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 1,
      layerIndex: 1,
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_RECT_PATH],
      },
      createId: deterministicIds(),
    });
    const groupedVectors = groupNativeGraphicNodes(withTwo.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 1,
      nodePaths: [withFirst.nodePath, withTwo.nodePath],
      createId: deterministicIds(),
    });
    const groupId = groupedVectors.groupPath[0]!;
    // Group targets cannot silently drop children.
    expectErrorCode(
      () =>
        replaceNativeGraphicNode(groupedVectors.project, {
          animationId: NATIVE_ID,
          frameOrdinal: 1,
          nodePath: [groupId],
          source: {
            animationId: SOURCE_GRAPHIC_ID,
            frameOrdinal: 0,
            nodePath: [...SOURCE_CIRCLE_PATH],
          },
        }),
      'NATIVE_GRAPHIC_TARGET_NOT_LEAF',
    );
    // A group source resolves to multiple leaves and cannot replace one node.
    expectErrorCode(
      () =>
        replaceNativeGraphicNode(groupedVectors.project, {
          animationId: NATIVE_ID,
          frameOrdinal: 1,
          nodePath: ['f1-upper'],
          source: {
            animationId: NATIVE_ID,
            frameOrdinal: 1,
            nodePath: [groupId],
          },
        }),
      'NATIVE_GRAPHIC_SELECTION_INVALID',
    );
    // The rejected calls above never changed the original project.
    expect(JSON.stringify(fixture.project)).toBe(before);
  });
});

describe('issue #1488 definition scope, history, persistence and output', () => {
  function createStore(fixture: AuthoringFixture) {
    const store = new EditorProjectStore();
    store.open(PROJECT_ROOT, fixture.project);
    const layerStore = new LayerStore(
      store,
      { getCurrentShotId: () => fixture.shotId },
      new LayerService(),
      { select: () => undefined },
    );
    return { store, layerStore };
  }

  it('updates every shared instance in one undoable step and undoes/redoes cleanly', () => {
    const fixture = buildAuthoringFixture();
    const { store, layerStore } = createStore(fixture);
    const undoBefore = store.history.getSnapshot().undoCount;
    const revisionBefore = store.getSnapshot()!.revision;

    const createdPath = layerStore.addNativeGraphicNode({
      animationId: NATIVE_ID,
      frameOrdinal: 1,
      layerIndex: 1,
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_CIRCLE_PATH],
      },
    });
    expect(createdPath).toHaveLength(1);
    expect(store.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    expect(store.getSnapshot()!.revision).toBe(revisionBefore + 1);
    const edited = store.getSnapshot()!.project;
    expect(nodeIdsInLayer(definitionOf(edited, NATIVE_ID), 1, 1)).toEqual([
      'f1-upper',
      createdPath[0],
    ]);
    for (const layerId of [fixture.layerAId, fixture.layerBId]) {
      expect(evaluatedNodeAtPath(instanceVisual(edited, NATIVE_ID, 1, layerId), createdPath))
        .not.toBeNull();
    }

    expect(store.undo()).toBe(true);
    expect(nodeIdsInLayer(definitionOf(store.getSnapshot()!.project, NATIVE_ID), 1, 1))
      .toEqual(['f1-upper']);
    expect(store.redo()).toBe(true);
    expect(nodeIdsInLayer(definitionOf(store.getSnapshot()!.project, NATIVE_ID), 1, 1))
      .toEqual(['f1-upper', createdPath[0]]);
  });

  it('keeps an independent Definition copy independent after a shared edit', () => {
    const fixture = buildAuthoringFixture();
    const duplicated = duplicateNativeGraphicDefinition(fixture.project, {
      animationId: NATIVE_ID,
      name: NATIVE_COPY_NAME,
      createId: deterministicIds(),
    });
    const placedCopy = placeGraphicLayer(
      duplicated.project,
      fixture.shotId,
      duplicated.animationId,
      { x: 500, y: 300 },
    );
    const editedCopy = replaceNativeGraphicNode(placedCopy.project, {
      animationId: duplicated.animationId,
      frameOrdinal: 1,
      nodePath: ['f1-upper'],
      source: { kind: 'media-asset', assetId: UNUSED_MEDIA_ASSET_ID },
    });
    // The copy's replacement did not touch the original shared Definition.
    expect(
      definitionOf(editedCopy, NATIVE_ID).structure!.frames[1]!.layers[1]!.nodes[0]!.type,
    ).toBe('bitmap');
    expect(
      definitionOf(editedCopy, NATIVE_ID).flaGraphicSharedShapeOverrides?.['1']?.[
        JSON.stringify(['f1-upper'])
      ],
    ).toBeUndefined();
    // And the reverse edit still updates the original.
    const replacedShared = replaceNativeGraphicNode(editedCopy, {
      animationId: NATIVE_ID,
      frameOrdinal: 1,
      nodePath: ['f1-upper'],
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_CIRCLE_PATH],
      },
    });
    expect(
      definitionOf(replacedShared, duplicated.animationId).structure!.frames[1]!.layers[1]!
        .nodes[0]!.type,
    ).toBe('bitmap');
  });

  it('survives save/reopen, random seek and the shared Stage visual-part path', () => {
    const fixture = buildAuthoringFixture();
    const added = addNativeGraphicNode(fixture.project, {
      animationId: NATIVE_ID,
      frameOrdinal: 1,
      layerIndex: 1,
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_CIRCLE_PATH],
      },
      createId: deterministicIds(),
    });
    const reopenAdded = ProjectSchema.parse(JSON.parse(JSON.stringify(added.project)));
    const before = definitionVisual(added.project, NATIVE_ID, 1);
    const after = definitionVisual(reopenAdded, NATIVE_ID, 1);
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));

    // Random seek keeps the authored frame content available in Stage parts.
    const shot = reopenAdded.shots.find((candidate) => candidate.id === fixture.shotId)!;
    for (const timeMs of [0, 40, 137, 1_234]) {
      const evaluated = evaluateShotAtTime(shot, timeMs, reopenAdded);
      const layer = evaluated.layers.find((candidate) => candidate.id === fixture.layerAId)!;
      const parts = resolveLayerVisualParts(reopenAdded, shot, layer, timeMs);
      expect(parts.flaGraphic?.structureFrame).not.toBeNull();
    }
    // Export preparation reuses only existing project media.
    const media = collectExportPreparationMedia(reopenAdded);
    const assetIds = new Set(reopenAdded.assets.map((asset) => asset.id));
    expect(media.every((entry) => assetIds.has(entry.asset.id))).toBe(true);
  });

  it('keeps authored shape tween tracks on a replaced node and degrades safely', () => {
    const base = buildSourceGraphicFixture();
    const placed = placeGraphicLayer(base.project, base.shotId, SOURCE_GRAPHIC_ID);
    const created = createNativeGraphicDefinitionFromNodes(placed.project, {
      shotId: base.shotId,
      layerId: placed.layerId,
      frameOrdinal: 0,
      nodePaths: [SOURCE_CIRCLE_PATH, SOURCE_RECT_PATH],
      createId: deterministicIds(),
    });
    const placedNative = placeGraphicLayer(
      created.project,
      base.shotId,
      created.animationId,
    );
    const nativeDefinition = definitionOf(placedNative.project, created.animationId);
    const circleNodeId = nativeDefinition.structure!.frames[0]!.layers[0]!.nodes[0]!.id;
    const service = new LayerService();
    const withTween = service.createFlaGraphicShapeTween(placedNative.project, {
      shotId: base.shotId,
      layerId: placedNative.layerId,
      frameOrdinal: 0,
      nodePath: [circleNodeId],
      mode: 'definition',
      startTimeMs: 0,
      durationMs: 40,
    });
    const tweenBefore = JSON.stringify(
      definitionOf(withTween, created.animationId).structure!.shapeTweenTracks,
    );
    expect(tweenBefore).not.toBe('undefined');

    // Replacing the tween's region with a different region keeps the authored
    // track (never silently deletes it) and degrades to the authored content.
    const replaced = replaceNativeGraphicNode(withTween, {
      animationId: created.animationId,
      frameOrdinal: 0,
      nodePath: [circleNodeId],
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_RECT_PATH],
      },
    });
    const replacedDefinition = definitionOf(replaced, created.animationId);
    expect(JSON.stringify(replacedDefinition.structure!.shapeTweenTracks)).toBe(tweenBefore);
    const inertVisual = evaluateFlaGraphicVisual({
      definition: replacedDefinition,
      frameOrdinal: 0,
      mode: 'definition',
      internalTimeMs: FRAME_MS / 2,
    });
    const replacedNode = evaluatedNodeAtPath(inertVisual, [circleNodeId])!;
    expect(replacedNode.renderable).toBe(true);
    expect(replacedNode.vectorVisual!.regions[0]!.regionRef).toBe(RECT_REGION.regionRef);

    // Replacing it back with the matching region re-enables the same track.
    const restored = replaceNativeGraphicNode(replaced, {
      animationId: created.animationId,
      frameOrdinal: 0,
      nodePath: [circleNodeId],
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_CIRCLE_PATH],
      },
    });
    const restoredDefinition = definitionOf(restored, created.animationId);
    expect(JSON.stringify(restoredDefinition.structure!.shapeTweenTracks)).toBe(tweenBefore);
    const restoredVisual = evaluateFlaGraphicVisual({
      definition: restoredDefinition,
      frameOrdinal: 0,
      mode: 'definition',
      internalTimeMs: FRAME_MS / 2,
    });
    const restoredNode = evaluatedNodeAtPath(restoredVisual, [circleNodeId])!;
    expect(restoredNode.renderable).toBe(true);
    expect(restoredNode.vectorVisual!.regions[0]!.regionRef).toBe(CIRCLE_REGION.regionRef);
  });
});
