import { describe, expect, it } from 'vitest';
import {
  LayerService,
  ProjectSchema,
  createNativeGraphicDefinitionFromNodes,
  duplicateNativeGraphicDefinition,
  evaluateFlaGraphicVisual,
  findFlaShapeTweenTrackById,
  isFlaGraphicDefinition,
  replaceNativeGraphicNode,
  resolveLayerVisualParts,
  evaluateShotAtTime,
  type EvaluatedFlaGraphicNode,
  type FlaEditableShapeRegion,
  type FlaGraphicDefinition,
  type Project,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerStore } from '../../src/renderer/stores/layerStore';
import {
  CIRCLE_REGION,
  RECT_REGION,
  SOURCE_CIRCLE_PATH,
  SOURCE_GRAPHIC_ID,
  SOURCE_RECT_PATH,
  buildSourceGraphicFixture,
  placeGraphicLayer,
} from '../helpers/nativeGraphicProject';

/**
 * Issue #1506 F3 (#1488) — replacing a native node with a real region taken from
 * an independent Definition copy that keeps the same `regionRef` but changed
 * content must make the formal evaluation show the *new* content.
 *
 * A tween that only matches by `regionRef` would keep painting its old authored
 * contours over the replacement (including at its start pose), so `regionRef`
 * equality alone is not a compatibility proof.
 */

const FRAME_MS = 42;
const TWEEN_END_MS = 84;
const SHOT_TIMES_MS = [0, FRAME_MS, TWEEN_END_MS];

function definitionOf(project: Project, animationId: string): FlaGraphicDefinition {
  const candidate = project.animations.find((animation) => animation.id === animationId);
  if (!candidate || !isFlaGraphicDefinition(candidate)) {
    throw new Error(`animation ${animationId} is not a Graphic Definition`);
  }
  return candidate;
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

function frameVisual(
  project: Project,
  animationId: string,
  internalTimeMs: number,
): ReturnType<typeof evaluateFlaGraphicVisual> {
  return evaluateFlaGraphicVisual({
    definition: definitionOf(project, animationId),
    frameOrdinal: 0,
    mode: 'definition',
    internalTimeMs,
  });
}

function regionsAtPath(
  project: Project,
  animationId: string,
  path: readonly string[],
  internalTimeMs: number,
): readonly FlaEditableShapeRegion[] {
  const node = evaluatedNodeAtPath(frameVisual(project, animationId, internalTimeMs), path);
  if (!node) throw new Error(`evaluated node ${path.join('/')} is missing`);
  return node.vectorVisual?.regions ?? [];
}

function expectContours(
  regions: readonly FlaEditableShapeRegion[],
  expected: FlaEditableShapeRegion,
): void {
  expect(regions).toHaveLength(expected.contours.length === 0 ? 0 : 1);
  expect(JSON.stringify(regions[0]!.contours)).toBe(JSON.stringify(expected.contours));
}

/** Triangle so the tween's midpoint is visibly different from its start pose. */
function triangleRegion(base: FlaEditableShapeRegion): FlaEditableShapeRegion {
  return {
    ...base,
    contours: [
      {
        closed: true,
        commands: [
          { type: 'M', x: 0, y: 0 },
          { type: 'L', x: 100, y: 0 },
          { type: 'L', x: 50, y: 90 },
          { type: 'Z' },
        ],
      },
    ],
    bounds: { x: 0, y: 0, width: 100, height: 90 },
  };
}

interface StaleTweenFixture {
  readonly service: LayerService;
  readonly project: Project;
  readonly shotId: string;
  readonly layerId: string;
  readonly animationId: string;
  readonly circleNodeId: string;
  readonly rectNodeId: string;
  readonly tweenId: string;
  /** Independent Definition copy referencing the same source, edited separately. */
  readonly copyAnimationId: string;
  readonly copyCircleNodeId: string;
}

/**
 * Builds one native Definition with a circle + rect (each with a real tween
 * source region), then creates an independent copy that the test edits without
 * touching the original Definition.
 */
function buildStaleTweenFixture(): StaleTweenFixture {
  const base = buildSourceGraphicFixture();
  const placedSource = placeGraphicLayer(base.project, base.shotId, SOURCE_GRAPHIC_ID);
  let idCounter = 0;
  const createId = (): string => {
    idCounter += 1;
    return `c3000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
  };
  const created = createNativeGraphicDefinitionFromNodes(placedSource.project, {
    shotId: base.shotId,
    layerId: placedSource.layerId,
    frameOrdinal: 0,
    nodePaths: [SOURCE_CIRCLE_PATH, SOURCE_RECT_PATH],
    createId,
  });
  const placedNative = placeGraphicLayer(
    created.project,
    base.shotId,
    created.animationId,
  );
  const definition = definitionOf(placedNative.project, created.animationId);
  const nodes = definition.structure!.frames[0]!.layers[0]!.nodes;
  const circleNodeId = nodes[0]!.id;
  const rectNodeId = nodes[1]!.id;
  const service = new LayerService();
  const withTween = service.createFlaGraphicShapeTween(placedNative.project, {
    shotId: base.shotId,
    layerId: placedNative.layerId,
    frameOrdinal: 0,
    nodePath: [circleNodeId],
    mode: 'definition',
    startTimeMs: 0,
    durationMs: TWEEN_END_MS,
  });
  const tweenId = definitionOf(withTween, created.animationId).structure!
    .shapeTweenTracks![0]!.tweenId;
  const withToPose = service.updateFlaGraphicShapeTween(withTween, {
    shotId: base.shotId,
    layerId: placedNative.layerId,
    tweenId,
    pose: 'to',
    region: triangleRegion(CIRCLE_REGION),
  });

  // Independent copy: same content and the same tween ids/regionRefs, but its
  // own Definition id, layers, and per-instance edits.
  const duplicated = duplicateNativeGraphicDefinition(withToPose, {
    animationId: created.animationId,
    createId,
  });
  const copyDefinition = definitionOf(duplicated.project, duplicated.animationId);
  const copyCircleNodeId = copyDefinition.structure!.frames[0]!.layers[0]!.nodes[0]!.id;
  const placedCopy = placeGraphicLayer(
    duplicated.project,
    base.shotId,
    duplicated.animationId,
  );
  return {
    service,
    project: placedCopy.project,
    shotId: base.shotId,
    layerId: placedNative.layerId,
    animationId: created.animationId,
    circleNodeId,
    rectNodeId,
    tweenId,
    copyAnimationId: duplicated.animationId,
    copyCircleNodeId,
  };
}

/** Moves one vertex on the independent copy while keeping its regionRef. */
function moveCopyRegionVertex(fixture: StaleTweenFixture): Project {
  const copyLayer = fixture.project.shots
    .flatMap((shot) => shot.layers)
    .find(
      (layer) =>
        layer.source.kind === 'animation' &&
        layer.source.animationId === fixture.copyAnimationId,
    );
  if (!copyLayer) throw new Error('independent copy layer is missing');
  return fixture.service.moveFlaGraphicShapeRegionVertex(fixture.project, {
    shotId: fixture.shotId,
    layerId: copyLayer.id,
    frameOrdinal: 0,
    nodePath: [fixture.copyCircleNodeId],
    regionRef: CIRCLE_REGION.regionRef,
    mode: 'definition',
    target: { contourIndex: 0, commandIndex: 1, pointKind: 'anchor' },
    x: 150,
    y: 0,
    internalTimeMs: 0,
  });
}

function copyRegion(fixture: StaleTweenFixture, project: Project): FlaEditableShapeRegion {
  const copyDefinition = definitionOf(project, fixture.copyAnimationId);
  const override =
    copyDefinition.flaGraphicSharedShapeOverrides?.['0']?.[
      JSON.stringify([fixture.copyCircleNodeId])
    ];
  if (!override) throw new Error('copy shared override is missing');
  return override.regions[0]!;
}

function replaceWithCopySource(fixture: StaleTweenFixture, project: Project): Project {
  return replaceNativeGraphicNode(project, {
    animationId: fixture.animationId,
    frameOrdinal: 0,
    nodePath: [fixture.circleNodeId],
    source: {
      animationId: fixture.copyAnimationId,
      frameOrdinal: 0,
      nodePath: [fixture.copyCircleNodeId],
    },
  });
}

describe('issue #1506 F3 replaced content is not overwritten by a stale shape tween', () => {
  it('shows the new content when a same-regionRef copy region changed its geometry', () => {
    const fixture = buildStaleTweenFixture();
    const copyEdited = moveCopyRegionVertex(fixture);
    const newRegion = copyRegion(fixture, copyEdited);
    // The independent edit really changed the geometry while keeping the ref.
    expect(newRegion.regionRef).toBe(CIRCLE_REGION.regionRef);
    expect(JSON.stringify(newRegion.contours)).not.toBe(JSON.stringify(CIRCLE_REGION.contours));
    const oldTweenBefore = JSON.stringify(
      definitionOf(fixture.project, fixture.animationId).structure!.shapeTweenTracks,
    );

    const replaced = replaceWithCopySource(fixture, copyEdited);
    const definition = definitionOf(replaced, fixture.animationId);
    // The authored replacement really carries the new geometry.
    const authoredRegion = definition.flaGraphicSharedShapeOverrides!['0']![
      JSON.stringify([fixture.circleNodeId])
    ]!.regions[0]!;
    expect(authoredRegion.regionRef).toBe(CIRCLE_REGION.regionRef);
    expect(JSON.stringify(authoredRegion.contours)).toBe(JSON.stringify(newRegion.contours));

    // The stale tween is kept as authored data (no global track deletion)...
    expect(JSON.stringify(definition.structure!.shapeTweenTracks)).toBe(oldTweenBefore);
    // ...but it must not paint over the replacement at any internal time.
    for (const internalTimeMs of SHOT_TIMES_MS) {
      expectContours(
        regionsAtPath(replaced, fixture.animationId, [fixture.circleNodeId], internalTimeMs),
        newRegion,
      );
    }
    // The sibling node, other Definition and its tween stay untouched.
    expectContours(
      regionsAtPath(replaced, fixture.animationId, [fixture.rectNodeId], 0),
      RECT_REGION,
    );
    expect(
      JSON.stringify(definitionOf(replaced, fixture.copyAnimationId)),
    ).toBe(JSON.stringify(definitionOf(copyEdited, fixture.copyAnimationId)));
    expect(definition.structure!.shapeTweenTracks).toHaveLength(1);
  });

  it('keeps a still-compatible tween when an identical independent copy is used', () => {
    const fixture = buildStaleTweenFixture();
    const copyDefinition = definitionOf(fixture.project, fixture.copyAnimationId);
    const copyOverride = copyDefinition.flaGraphicSharedShapeOverrides!['0']![
      JSON.stringify([fixture.copyCircleNodeId])
    ]!;
    // The copy starts byte-compatible with the tween's authored source.
    expect(JSON.stringify(copyOverride.regions[0]!.contours)).toBe(
      JSON.stringify(CIRCLE_REGION.contours),
    );
    const replaced = replaceWithCopySource(fixture, fixture.project);
    const track = findFlaShapeTweenTrackById(
      definitionOf(replaced, fixture.animationId).structure!.shapeTweenTracks,
      fixture.tweenId,
    );
    expect(track).not.toBeNull();
    // Mid-tween interpolation is still active (not degraded to authored data).
    const mid = regionsAtPath(
      replaced,
      fixture.animationId,
      [fixture.circleNodeId],
      FRAME_MS,
    );
    expect(JSON.stringify(mid[0]!.contours)).not.toBe(JSON.stringify(CIRCLE_REGION.contours));
    // Endpoints stay byte-exact with the authored poses.
    expectContours(
      regionsAtPath(replaced, fixture.animationId, [fixture.circleNodeId], 0),
      CIRCLE_REGION,
    );
    expectContours(
      regionsAtPath(replaced, fixture.animationId, [fixture.circleNodeId], TWEEN_END_MS),
      triangleRegion(CIRCLE_REGION),
    );
  });

  it('still degrades a different-regionRef replacement and restores the tween with the content', () => {
    const fixture = buildStaleTweenFixture();
    const replaced = replaceNativeGraphicNode(fixture.project, {
      animationId: fixture.animationId,
      frameOrdinal: 0,
      nodePath: [fixture.circleNodeId],
      source: {
        animationId: SOURCE_GRAPHIC_ID,
        frameOrdinal: 0,
        nodePath: [...SOURCE_RECT_PATH],
      },
    });
    // Existing contract: a different regionRef keeps the authored track inert.
    expect(
      definitionOf(replaced, fixture.animationId).structure!.shapeTweenTracks,
    ).toHaveLength(1);
    expectContours(
      regionsAtPath(replaced, fixture.animationId, [fixture.circleNodeId], FRAME_MS),
      RECT_REGION,
    );

    // Formal Stage/Preview/Export evaluation shows the same replacement.
    const shot = replaced.shots[0]!;
    for (const timeMs of SHOT_TIMES_MS) {
      const evaluated = evaluateShotAtTime(shot, timeMs, replaced);
      const layer = evaluated.layers.find((candidate) => candidate.id === fixture.layerId)!;
      const parts = resolveLayerVisualParts(replaced, shot, layer, timeMs);
      expect(parts.flaGraphic?.structureFrame).not.toBeNull();
    }
    const reopen = ProjectSchema.parse(JSON.parse(JSON.stringify(replaced)));
    expectContours(
      regionsAtPath(reopen, fixture.animationId, [fixture.circleNodeId], 0),
      RECT_REGION,
    );
  });

  it('writes one undoable step, and undo restores the original content and tween', () => {
    const fixture = buildStaleTweenFixture();
    const copyEdited = moveCopyRegionVertex(fixture);
    const editorStore = new EditorProjectStore();
    editorStore.open('D:\\PandaStage-Acceptance\\issue-1506-f3', copyEdited);
    const layerStore = new LayerStore(
      editorStore,
      { getCurrentShotId: () => fixture.shotId },
      new LayerService(),
      { select: () => undefined },
    );
    const before = JSON.stringify(editorStore.getSnapshot()!.project);
    const revisionBefore = editorStore.getSnapshot()!.revision;
    const undoBefore = editorStore.history.getSnapshot().undoCount;
    const newRegion = copyRegion(fixture, copyEdited);
    layerStore.replaceNativeGraphicNode({
      animationId: fixture.animationId,
      frameOrdinal: 0,
      nodePath: [fixture.circleNodeId],
      source: {
        animationId: fixture.copyAnimationId,
        frameOrdinal: 0,
        nodePath: [fixture.copyCircleNodeId],
      },
    });
    const after = editorStore.getSnapshot()!.project;
    expect(editorStore.getSnapshot()!.revision).toBe(revisionBefore + 1);
    expect(editorStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    expectContours(
      regionsAtPath(after, fixture.animationId, [fixture.circleNodeId], FRAME_MS),
      newRegion,
    );
    expect(editorStore.undo()).toBe(true);
    expect(JSON.stringify(editorStore.getSnapshot()!.project)).toBe(before);
    // The authored tween is still exactly there after undo.
    expect(
      definitionOf(editorStore.getSnapshot()!.project, fixture.animationId).structure!
        .shapeTweenTracks,
    ).toHaveLength(1);
  });
});

