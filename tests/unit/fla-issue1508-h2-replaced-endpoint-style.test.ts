import { describe, expect, it } from 'vitest';
import {
  FlaGraphicDefinitionSchema,
  LayerService,
  ProjectSchema,
  computeFlaShapeRegionBounds,
  decomposeSvgToEditableShapeRegions,
  duplicateNativeGraphicDefinition,
  evaluateFlaGraphicVisual,
  evaluateShotAtTime,
  findFlaShapeTweenTrackById,
  isFlaGraphicDefinition,
  replaceNativeGraphicNode,
  resolveLayerVisualParts,
  type EvaluatedFlaGraphicNode,
  type FlaEditableShapeRegion,
  type FlaGraphicDefinition,
  type FlaGraphicStructure,
  type FlaShapeTweenTrack,
  type Layer,
  type Project,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerStore } from '../../src/renderer/stores/layerStore';
import { editableRegion, placeGraphicLayer } from '../helpers/nativeGraphicProject';
import { buildProjectWithAnimation } from './domain/testProject';

/**
 * Issue #1508 H2 (#1507 G3 follow-up) — a replacement that only matches the
 * *other* endpoint of an existing Shape Tween.
 *
 * #1507 G3 reconciled a content replacement at the real replace-command
 * boundary, but treated "the replacement content equals one authored tween
 * pose" as proof that the author's content did not change. For a legal
 * same-geometry red->blue tween whose `to` pose is blue, a blue replacement
 * (same `regionRef`, same geometry) therefore looked "still valid" and the old
 * red->blue track kept painting its red start / interpolated paint over the new
 * blue content.
 *
 * The command boundary must instead compare the content that was actually
 * authored *before* the replacement with the replacement content: only an
 * identical replacement keeps the legal track byte-for-byte; any real content
 * change reconciles the affected track locally (rebind paint while keeping the
 * authored geometry interpolation, or let the existing evaluator guard keep an
 * incompatible track inert).
 */

const GRAPHIC_ID = 'e2000000-0000-4000-8000-000000001508';
const COPY_GRAPHIC_ID = 'c8000000-0000-4000-8000-000000000001';
const SHAPE_A_PATH = ['shape-a'] as const;
const SHAPE_B_PATH = ['shape-b'] as const;
const TWEEN_END_MS = 40;
const FRAME_DURATION_MS = 1_000 / 24;
const PROJECT_ROOT = 'D:\\PandaStage-Acceptance\\issue-1508-h2';

const SHAPE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="200" height="200">' +
  '<path d="M 20 20 L 180 20 L 180 180 L 20 180 Z" fill="#ff0000" fill-opacity="1" fill-rule="nonzero" ' +
  'stroke="#112233" stroke-opacity="1" stroke-width="4" stroke-linecap="butt" stroke-linejoin="miter" stroke-miterlimit="4"/>' +
  '</svg>';

const SQUARE_REGION = decomposeSvgToEditableShapeRegions(SHAPE_SVG).regions[0]!;
const SIBLING_REGION = editableRegion('reg-sibling', 0, 0, 60, 40, '#33aa66');
const IDENTITY = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } as const;
const RANDOM_INTERNAL_TIMES_MS = [7, 13, 27, 33];

function structureFixture(): FlaGraphicStructure {
  return {
    version: 1,
    frames: [
      {
        ordinal: 0,
        layers: [
          {
            name: '原生内容',
            nodes: [
              {
                type: 'opaque',
                id: SHAPE_A_PATH[0],
                authored: 'native',
                drawOrder: 0,
                localTransform: { ...IDENTITY },
                opaqueKind: 'shape',
                fallbackScope: 'subtree',
                fallbackViewBox: { x: 0, y: 0, width: 200, height: 200 },
              },
              {
                type: 'opaque',
                id: SHAPE_B_PATH[0],
                authored: 'native',
                drawOrder: 1,
                localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 200, ty: 0 },
                opaqueKind: 'shape',
                fallbackScope: 'subtree',
                fallbackViewBox: { x: 0, y: 0, width: 60, height: 40 },
              },
            ],
          },
        ],
      },
    ],
  };
}

function nativeDefinition(): FlaGraphicDefinition {
  return FlaGraphicDefinitionSchema.parse({
    id: GRAPHIC_ID,
    kind: 'fla-graphic',
    name: 'H2 端点样式替换元件',
    source: {
      origin: 'native',
      targetKind: 'graphic-symbol',
      targetName: 'H2ReplacedEndpointGraphic',
      startFrameIndex: 0,
      endFrameIndex: 0,
      sourceFps: 24,
      canvas: { width: 200, height: 200 },
      anchor: { x: 0, y: 0 },
      documentCanvas: { width: 1920, height: 1080 },
    },
    durationMs: FRAME_DURATION_MS,
    frames: [
      {
        ordinal: 0,
        sourceFrameIndex: 0,
        sourceViewport: { x: 0, y: 0, width: 200, height: 200 },
        offset: { x: 0, y: 0 },
        startMs: 0,
        durationMs: FRAME_DURATION_MS,
        createdBySequenceImport: false,
      },
    ],
    structure: structureFixture(),
    flaGraphicSharedShapeOverrides: {
      '0': {
        [JSON.stringify(SHAPE_A_PATH)]: {
          baseViewBox: { x: 0, y: 0, width: 200, height: 200 },
          regions: [SQUARE_REGION],
          excludedRegionRefs: [],
          extractedRegions: [],
        },
        [JSON.stringify(SHAPE_B_PATH)]: {
          baseViewBox: { x: 0, y: 0, width: 60, height: 40 },
          regions: [SIBLING_REGION],
          excludedRegionRefs: [],
          extractedRegions: [],
        },
      },
    },
  });
}

function definitionOf(project: Project, animationId: string): FlaGraphicDefinition {
  const candidate = project.animations.find((animation) => animation.id === animationId);
  if (!candidate || !isFlaGraphicDefinition(candidate)) {
    throw new Error(`animation ${animationId} is not a Graphic Definition`);
  }
  return candidate;
}

function tweenById(project: Project, animationId: string, tweenId: string): FlaShapeTweenTrack {
  const track = findFlaShapeTweenTrackById(
    definitionOf(project, animationId).structure?.shapeTweenTracks,
    tweenId,
  );
  if (!track) throw new Error(`tween ${tweenId} is missing`);
  return track;
}

function layerById(project: Project, layerId: string): Layer {
  for (const shot of project.shots) {
    const candidate = shot.layers.find((layer) => layer.id === layerId);
    if (candidate) return candidate;
  }
  throw new Error(`layer ${layerId} is missing`);
}

function authoredRegionAt(
  project: Project,
  animationId: string,
  path: readonly string[],
): FlaEditableShapeRegion {
  const regions = definitionOf(project, animationId).flaGraphicSharedShapeOverrides?.['0']?.[
    JSON.stringify(path)
  ]?.regions;
  const region = regions?.find((candidate) => candidate.regionRef === SQUARE_REGION.regionRef);
  if (!region) throw new Error(`authored region ${path.join('/')} is missing`);
  return region;
}

function evaluatedNodeAtPath(
  visual: ReturnType<typeof evaluateFlaGraphicVisual> | undefined,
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

function definitionRegionAt(
  project: Project,
  animationId: string,
  path: readonly string[],
  internalTimeMs: number,
): FlaEditableShapeRegion {
  const visual = evaluateFlaGraphicVisual({
    definition: definitionOf(project, animationId),
    frameOrdinal: 0,
    mode: 'definition',
    internalTimeMs,
  });
  const node = evaluatedNodeAtPath(visual, path);
  if (!node) throw new Error(`evaluated node ${path.join('/')} is missing`);
  return node.vectorVisual!.regions[0]!;
}

function instanceRegionAt(
  project: Project,
  layerId: string,
  path: readonly string[],
  internalTimeMs: number,
): FlaEditableShapeRegion {
  const layer = layerById(project, layerId);
  if (layer.source.kind !== 'animation') throw new Error('layer is not an animation layer');
  const visual = evaluateFlaGraphicVisual({
    definition: definitionOf(project, layer.source.animationId),
    frameOrdinal: 0,
    mode: 'instance',
    internalTimeMs,
    instanceTransformOverrides: layer.flaGraphicInstanceTransformOverrides,
    instanceShapeOverrides: layer.flaGraphicInstanceShapeOverrides,
  });
  const node = evaluatedNodeAtPath(visual, path);
  if (!node) throw new Error(`evaluated instance node ${path.join('/')} is missing`);
  return node.vectorVisual!.regions[0]!;
}

/** Official Stage/Preview path: evaluate the shot, then resolve the Layer visual. */
function stageRegionAt(
  project: Project,
  layerId: string,
  path: readonly string[],
  timeMs: number,
): { readonly region: FlaEditableShapeRegion; readonly internalTimeMs: number | null } {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project);
  const evaluatedLayer = evaluated.layers.find((candidate) => candidate.id === layerId)!;
  const parts = resolveLayerVisualParts(project, shot, evaluatedLayer);
  const flaGraphic = parts.kind === 'fla-graphic' ? parts.flaGraphic : null;
  const node = evaluatedNodeAtPath(flaGraphic, path);
  if (!node) throw new Error(`stage node ${path.join('/')} is missing`);
  return {
    region: node.vectorVisual!.regions[0]!,
    internalTimeMs: evaluatedLayer.animationFrame?.internalTimeMs ?? null,
  };
}

interface H2Style {
  readonly color: string;
  readonly opacity: number;
  readonly strokeWidth: number;
}

const BLUE: H2Style = { color: '#0000FF', opacity: 1, strokeWidth: 4 };
const TRANSLUCENT_BLUE: H2Style = { color: '#0000FF', opacity: 0.4, strokeWidth: 12 };

/** The `to` pose: same geometry, different paint (the old tween's other endpoint). */
function styledPose(base: FlaEditableShapeRegion, style: H2Style): FlaEditableShapeRegion {
  const strokes = base.strokes.map((stroke) => ({ ...stroke, lineWidth: style.strokeWidth }));
  return {
    ...base,
    fill: { ...base.fill, color: style.color, opacity: style.opacity },
    strokes,
    bounds: computeFlaShapeRegionBounds({ contours: base.contours, strokes }),
  };
}

interface H2Fixture {
  readonly service: LayerService;
  readonly project: Project;
  readonly shotId: string;
  readonly layerId: string;
  readonly siblingLayerId: string;
  readonly tweenAId: string;
  readonly tweenBId: string;
  /** Independent Definition copy of the same content, placed as its own Layer. */
  readonly copyAnimationId: string;
  readonly copyLayerId: string;
  readonly style: H2Style;
}

/**
 * Original Definition: `shape-a` is authored red with a legal same-geometry
 * Shape Tween from red to the requested style. `shape-b` keeps its own tween as
 * an isolation witness. The independent copy starts byte-identical.
 */
function buildFixture(style: H2Style = BLUE): H2Fixture {
  const base = buildProjectWithAnimation();
  const shot = base.shots[0]!;
  const seeded = ProjectSchema.parse({
    ...base,
    animations: [nativeDefinition()],
  });
  const placed = placeGraphicLayer(seeded, shot.id, GRAPHIC_ID);
  // A second instance of the very same Definition.
  const siblingPlaced = placeGraphicLayer(placed.project, shot.id, GRAPHIC_ID);
  const service = new LayerService();
  const withTweenA = service.createFlaGraphicShapeTween(siblingPlaced.project, {
    shotId: shot.id,
    layerId: placed.layerId,
    frameOrdinal: 0,
    nodePath: [...SHAPE_A_PATH],
    regionRef: SQUARE_REGION.regionRef,
    mode: 'definition',
    startTimeMs: 0,
    durationMs: TWEEN_END_MS,
  });
  const tweenAId = definitionOf(withTweenA, GRAPHIC_ID).structure!.shapeTweenTracks![0]!.tweenId;
  const withStyleTo = service.updateFlaGraphicShapeTween(withTweenA, {
    shotId: shot.id,
    layerId: placed.layerId,
    tweenId: tweenAId,
    pose: 'to',
    region: styledPose(SQUARE_REGION, style),
  });
  const withTweenB = service.createFlaGraphicShapeTween(withStyleTo, {
    shotId: shot.id,
    layerId: placed.layerId,
    frameOrdinal: 0,
    nodePath: [...SHAPE_B_PATH],
    regionRef: SIBLING_REGION.regionRef,
    mode: 'definition',
    startTimeMs: 0,
    durationMs: TWEEN_END_MS,
  });
  const tweenB = definitionOf(withTweenB, GRAPHIC_ID).structure!.shapeTweenTracks!.find(
    (track) => track.target.regionRef === SIBLING_REGION.regionRef,
  )!;

  let idCounter = 0;
  const createId = (): string => {
    idCounter += 1;
    return `c8000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
  };
  const duplicated = duplicateNativeGraphicDefinition(withTweenB, {
    animationId: GRAPHIC_ID,
    name: 'H2 独立副本',
    createId,
  });
  if (duplicated.animationId !== COPY_GRAPHIC_ID) {
    throw new Error(`unexpected copy id ${duplicated.animationId}`);
  }
  const placedCopy = placeGraphicLayer(duplicated.project, shot.id, duplicated.animationId);
  return {
    service,
    project: placedCopy.project,
    shotId: shot.id,
    layerId: placed.layerId,
    siblingLayerId: siblingPlaced.layerId,
    tweenAId,
    tweenBId: tweenB.tweenId,
    copyAnimationId: duplicated.animationId,
    copyLayerId: placedCopy.layerId,
    style,
  };
}

/**
 * Edits only the independent copy so its authored content becomes exactly the
 * original tween's `to` pose (same `regionRef`, same geometry, same paint).
 */
function editCopyToTweenEndpoint(fixture: H2Fixture, project: Project = fixture.project): Project {
  let next = fixture.service.updateFlaGraphicShapeRegionFillColor(project, {
    shotId: fixture.shotId,
    layerId: fixture.copyLayerId,
    frameOrdinal: 0,
    nodePath: [...SHAPE_A_PATH],
    regionRef: SQUARE_REGION.regionRef,
    mode: 'definition',
    color: fixture.style.color,
    opacity: fixture.style.opacity,
    internalTimeMs: 0,
  });
  if (fixture.style.strokeWidth !== SQUARE_REGION.strokes[0]!.lineWidth) {
    next = fixture.service.updateFlaGraphicShapeRegionStrokeWidth(next, {
      shotId: fixture.shotId,
      layerId: fixture.copyLayerId,
      frameOrdinal: 0,
      nodePath: [...SHAPE_A_PATH],
      regionRef: SQUARE_REGION.regionRef,
      mode: 'definition',
      lineWidth: fixture.style.strokeWidth,
      internalTimeMs: 0,
    });
  }
  return next;
}

function copyRegionAtStart(fixture: H2Fixture, project: Project): FlaEditableShapeRegion {
  return instanceRegionAt(project, fixture.copyLayerId, [...SHAPE_A_PATH], 0);
}

function replaceFromCopy(fixture: H2Fixture, project: Project): Project {
  return replaceNativeGraphicNode(project, {
    animationId: GRAPHIC_ID,
    frameOrdinal: 0,
    nodePath: [...SHAPE_A_PATH],
    source: {
      animationId: fixture.copyAnimationId,
      frameOrdinal: 0,
      nodePath: [...SHAPE_A_PATH],
    },
  });
}

function expectPaint(
  region: FlaEditableShapeRegion,
  expected: { readonly color: string; readonly opacity: number; readonly strokeWidth: number },
): void {
  expect(region.fill.kind).toBe('solid');
  expect(region.fill.color?.toLowerCase()).toBe(expected.color.toLowerCase());
  expect(region.fill.opacity).toBeCloseTo(expected.opacity, 9);
  expect(region.strokes).toHaveLength(1);
  expect(region.strokes[0]!.lineWidth).toBeCloseTo(expected.strokeWidth, 9);
  expect(region.bounds).toEqual(
    computeFlaShapeRegionBounds({ contours: region.contours, strokes: region.strokes }),
  );
}

/** The replacement must equal the old tween pose exactly (regionRef + content). */
function expectSameAuthoredContent(
  actual: FlaEditableShapeRegion,
  expected: FlaEditableShapeRegion,
): void {
  expect(actual.regionRef).toBe(expected.regionRef);
  expect(JSON.stringify(actual.contours)).toBe(JSON.stringify(expected.contours));
  expect(JSON.stringify(actual.fill)).toBe(JSON.stringify(expected.fill));
  expect(JSON.stringify(actual.strokes)).toBe(JSON.stringify(expected.strokes));
}

describe('issue #1508 H2: replacement matching the other tween endpoint does not keep the old style track', () => {
  it('shows the replaced blue content when it exactly matches the old tween other endpoint', () => {
    const fixture = buildFixture(BLUE);
    const oldTrackA = tweenById(fixture.project, GRAPHIC_ID, fixture.tweenAId);
    const oldTrackB = tweenById(fixture.project, GRAPHIC_ID, fixture.tweenBId);
    const oldNodes = definitionOf(fixture.project, GRAPHIC_ID).structure!.frames[0]!.layers[0]!.nodes;

    const editedCopy = editCopyToTweenEndpoint(fixture);
    // The copy Definition is the replacement source; it must never be rewritten
    // by replacing content in the original Definition.
    const oldCopyDefinition = JSON.stringify(definitionOf(editedCopy, fixture.copyAnimationId));
    const newRegion = copyRegionAtStart(fixture, editedCopy);
    // Precondition: the replacement keeps `regionRef`/geometry and is exactly the
    // old tween's *other* endpoint (`to`), not the authored `from` content.
    expectSameAuthoredContent(newRegion, oldTrackA.to);
    expect(newRegion.regionRef).toBe(SQUARE_REGION.regionRef);
    expect(JSON.stringify(newRegion.contours)).toBe(JSON.stringify(SQUARE_REGION.contours));
    expect(JSON.stringify(newRegion.fill)).not.toBe(JSON.stringify(oldTrackA.from.fill));

    const replaced = replaceFromCopy(fixture, editedCopy);
    const replacedDefinition = definitionOf(replaced, GRAPHIC_ID);

    // The black-box symptom: the replacement's blue content must be shown at the
    // tween start, not the old red `from` pose of the retained track.
    expectPaint(definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], 0), {
      color: '#0000FF',
      opacity: 1,
      strokeWidth: 4,
    });

    // No global track deletion: the same authored tween id/identity stays.
    expect(replacedDefinition.structure!.shapeTweenTracks).toHaveLength(2);
    const nextTrackA = tweenById(replaced, GRAPHIC_ID, fixture.tweenAId);
    expect(nextTrackA.target).toEqual(oldTrackA.target);
    // The affected track is explicitly rebound to the replacement paint at both
    // poses, so the old red start / red->blue interpolation cannot resurface.
    expectPaint(nextTrackA.from, { color: '#0000ff', opacity: 1, strokeWidth: 4 });
    expectPaint(nextTrackA.to, { color: '#0000ff', opacity: 1, strokeWidth: 4 });
    // ...while the authored geometry (the legal interpolation) is preserved.
    expect(JSON.stringify(nextTrackA.from.contours)).toBe(JSON.stringify(SQUARE_REGION.contours));
    expect(JSON.stringify(nextTrackA.to.contours)).toBe(JSON.stringify(SQUARE_REGION.contours));
    // Other nodes' tracks and every other Definition are untouched.
    expect(JSON.stringify(tweenById(replaced, GRAPHIC_ID, fixture.tweenBId))).toBe(
      JSON.stringify(oldTrackB),
    );
    expect(JSON.stringify(definitionOf(replaced, fixture.copyAnimationId))).toBe(oldCopyDefinition);

    // The authored replacement keeps its ref/geometry and is the only content.
    expectSameAuthoredContent(
      authoredRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH]),
      newRegion,
    );

    // Node identity / draw order / matrix survive the content replacement.
    const nextNodes = replacedDefinition.structure!.frames[0]!.layers[0]!.nodes;
    expect(nextNodes.map((node) => node.id)).toEqual(oldNodes.map((node) => node.id));
    expect(nextNodes.map((node) => node.drawOrder)).toEqual(oldNodes.map((node) => node.drawOrder));
    expect(nextNodes.map((node) => node.localTransform)).toEqual(
      oldNodes.map((node) => node.localTransform),
    );

    // Formal evaluation shows the replacement paint at start/mid/end and random
    // internal times instead of the old tween paint.
    for (const internalTimeMs of [
      0,
      TWEEN_END_MS / 2,
      TWEEN_END_MS,
      ...RANDOM_INTERNAL_TIMES_MS,
    ]) {
      const region = definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], internalTimeMs);
      expectPaint(region, { color: '#0000FF', opacity: 1, strokeWidth: 4 });
      // Same-geometry tween: the evaluated square never morphs into the old
      // red->blue endpoint shape, and endpoints return the authored contours.
      expect(region.bounds).toEqual(SQUARE_REGION.bounds);
    }
    for (const internalTimeMs of [0, TWEEN_END_MS]) {
      expect(
        JSON.stringify(
          definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], internalTimeMs).contours,
        ),
      ).toBe(JSON.stringify(SQUARE_REGION.contours));
    }

    // Every instance sharing the Definition shows the replacement content.
    for (const layerId of [fixture.layerId, fixture.siblingLayerId]) {
      for (const internalTimeMs of [0, TWEEN_END_MS / 2, TWEEN_END_MS]) {
        expectPaint(
          instanceRegionAt(replaced, layerId, [...SHAPE_A_PATH], internalTimeMs),
          { color: '#0000ff', opacity: 1, strokeWidth: 4 },
        );
      }
    }
    // The sibling node keeps its own authored content.
    expect(instanceRegionAt(replaced, fixture.layerId, [...SHAPE_B_PATH], 0).regionRef).toBe(
      SIBLING_REGION.regionRef,
    );

    // Official Stage/Preview/Export visual-part path at random shot seek times.
    for (const timeMs of [0, 5, 20, 39]) {
      const stage = stageRegionAt(replaced, fixture.layerId, [...SHAPE_A_PATH], timeMs);
      expectPaint(stage.region, { color: '#0000ff', opacity: 1, strokeWidth: 4 });
      if (stage.internalTimeMs !== null) {
        expect(JSON.stringify(stage.region)).toBe(
          JSON.stringify(
            instanceRegionAt(replaced, fixture.layerId, [...SHAPE_A_PATH], stage.internalTimeMs),
          ),
        );
      }
    }
  });

  it('applies the replaced opacity and compatible stroke width instead of the old endpoint style', () => {
    const fixture = buildFixture(TRANSLUCENT_BLUE);
    const oldTrackA = tweenById(fixture.project, GRAPHIC_ID, fixture.tweenAId);
    const editedCopy = editCopyToTweenEndpoint(fixture);
    const newRegion = copyRegionAtStart(fixture, editedCopy);

    // Same precondition: the replacement is exactly the old `to` endpoint.
    expectSameAuthoredContent(newRegion, oldTrackA.to);
    expect(newRegion.fill.opacity).toBeCloseTo(0.4, 9);
    expect(newRegion.strokes[0]!.lineWidth).toBe(12);

    const replaced = replaceFromCopy(fixture, editedCopy);
    const track = tweenById(replaced, GRAPHIC_ID, fixture.tweenAId);
    expectPaint(track.from, { color: '#0000ff', opacity: 0.4, strokeWidth: 12 });
    expectPaint(track.to, { color: '#0000ff', opacity: 0.4, strokeWidth: 12 });
    expect(track.from.strokes[0]!.color).toBe('#112233');

    for (const internalTimeMs of [
      0,
      TWEEN_END_MS / 2,
      TWEEN_END_MS,
      ...RANDOM_INTERNAL_TIMES_MS,
    ]) {
      expectPaint(
        definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], internalTimeMs),
        { color: '#0000ff', opacity: 0.4, strokeWidth: 12 },
      );
    }
    // The authored geometry and its interpolation stay valid.
    const start = definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], 0);
    const end = definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], TWEEN_END_MS);
    expect(JSON.stringify(start.contours)).toBe(JSON.stringify(end.contours));
    expect(JSON.stringify(start.contours)).toBe(JSON.stringify(SQUARE_REGION.contours));
    for (const timeMs of [0, 5, 20, 39]) {
      expectPaint(stageRegionAt(replaced, fixture.layerId, [...SHAPE_A_PATH], timeMs).region, {
        color: '#0000ff',
        opacity: 0.4,
        strokeWidth: 12,
      });
    }
  });

  it('reuses a still-valid tween when the replacement content is byte-identical', () => {
    const fixture = buildFixture(BLUE);
    const oldTracks = JSON.stringify(
      definitionOf(fixture.project, GRAPHIC_ID).structure!.shapeTweenTracks,
    );
    // The independent copy is still byte-identical to the authored content.
    const replaced = replaceFromCopy(fixture, fixture.project);
    expect(
      JSON.stringify(definitionOf(replaced, GRAPHIC_ID).structure!.shapeTweenTracks),
    ).toBe(oldTracks);
    const start = definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], 0);
    const middle = definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], TWEEN_END_MS / 2);
    const end = definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], TWEEN_END_MS);
    expectPaint(start, { color: '#ff0000', opacity: 1, strokeWidth: 4 });
    expectPaint(end, { color: '#0000FF', opacity: 1, strokeWidth: 4 });
    // The legal same-geometry style interpolation is still active.
    expect(JSON.stringify(middle.fill)).not.toBe(JSON.stringify(start.fill));
    expect(JSON.stringify(middle.fill)).not.toBe(JSON.stringify(end.fill));
    // Endpoints return the authored contours exactly; the tween stays same-shape.
    expect(JSON.stringify(start.contours)).toBe(JSON.stringify(SQUARE_REGION.contours));
    expect(JSON.stringify(end.contours)).toBe(JSON.stringify(SQUARE_REGION.contours));
    expect(middle.bounds).toEqual(SQUARE_REGION.bounds);
  });

  it('writes one undoable replacement step and undo restores the original content and tween', () => {
    const fixture = buildFixture(TRANSLUCENT_BLUE);
    const editedCopy = editCopyToTweenEndpoint(fixture);
    const editorStore = new EditorProjectStore();
    editorStore.open(PROJECT_ROOT, editedCopy);
    const layerStore = new LayerStore(
      editorStore,
      { getCurrentShotId: () => fixture.shotId },
      new LayerService(),
      { select: () => undefined },
    );
    const before = JSON.stringify(editorStore.getSnapshot()!.project);
    const revisionBefore = editorStore.getSnapshot()!.revision;
    const undoBefore = editorStore.history.getSnapshot().undoCount;
    expectPaint(instanceRegionAt(editedCopy, fixture.layerId, [...SHAPE_A_PATH], 0), {
      color: '#ff0000',
      opacity: 1,
      strokeWidth: 4,
    });

    layerStore.replaceNativeGraphicNode({
      animationId: GRAPHIC_ID,
      frameOrdinal: 0,
      nodePath: [...SHAPE_A_PATH],
      source: {
        animationId: fixture.copyAnimationId,
        frameOrdinal: 0,
        nodePath: [...SHAPE_A_PATH],
      },
    });
    const afterReplace = editorStore.getSnapshot()!.project;
    expect(editorStore.getSnapshot()!.revision).toBe(revisionBefore + 1);
    expect(editorStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    for (const internalTimeMs of [0, TWEEN_END_MS / 2, TWEEN_END_MS]) {
      expectPaint(
        definitionRegionAt(afterReplace, GRAPHIC_ID, [...SHAPE_A_PATH], internalTimeMs),
        { color: '#0000ff', opacity: 0.4, strokeWidth: 12 },
      );
    }

    expect(editorStore.undo()).toBe(true);
    const undone = editorStore.getSnapshot()!.project;
    expect(JSON.stringify(undone)).toBe(before);
    // One undo restored both the original content and the old authored tween.
    const restoredTrack = tweenById(undone, GRAPHIC_ID, fixture.tweenAId);
    expect(restoredTrack.from.fill.color?.toLowerCase()).toBe('#ff0000');
    expect(restoredTrack.to.fill.color?.toLowerCase()).toBe('#0000ff');
    expect(restoredTrack.from.strokes[0]!.lineWidth).toBe(4);
    expectPaint(instanceRegionAt(undone, fixture.layerId, [...SHAPE_A_PATH], 0), {
      color: '#ff0000',
      opacity: 1,
      strokeWidth: 4,
    });
    expect(editorStore.redo()).toBe(true);
    expectPaint(
      definitionRegionAt(
        editorStore.getSnapshot()!.project,
        GRAPHIC_ID,
        [...SHAPE_A_PATH],
        TWEEN_END_MS,
      ),
      { color: '#0000ff', opacity: 0.4, strokeWidth: 12 },
    );
  });

  it('stays consistent after save/reopen and random seek', () => {
    const fixture = buildFixture(TRANSLUCENT_BLUE);
    const replaced = replaceFromCopy(fixture, editCopyToTweenEndpoint(fixture));
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(replaced)));
    expect(reopened.schemaVersion).toBe(replaced.schemaVersion);
    expect(JSON.stringify(reopened)).toBe(JSON.stringify(replaced));
    const reopenedTrack = tweenById(reopened, GRAPHIC_ID, fixture.tweenAId);
    expectPaint(reopenedTrack.from, { color: '#0000ff', opacity: 0.4, strokeWidth: 12 });
    expectPaint(reopenedTrack.to, { color: '#0000ff', opacity: 0.4, strokeWidth: 12 });
    for (const internalTimeMs of [0, 11, TWEEN_END_MS / 2, 29, TWEEN_END_MS]) {
      expectPaint(
        definitionRegionAt(reopened, GRAPHIC_ID, [...SHAPE_A_PATH], internalTimeMs),
        { color: '#0000ff', opacity: 0.4, strokeWidth: 12 },
      );
    }
    // Stage seek on the reopened project resolves the same replacement content.
    for (const timeMs of [0, 9, 24, 38]) {
      const stage = stageRegionAt(reopened, fixture.layerId, [...SHAPE_A_PATH], timeMs);
      expectPaint(stage.region, { color: '#0000ff', opacity: 0.4, strokeWidth: 12 });
    }
    // Normal endpoint authoring continues to work on the reopened project.
    const recolored = new LayerService().updateFlaGraphicShapeRegionFillColor(reopened, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      frameOrdinal: 0,
      nodePath: [...SHAPE_A_PATH],
      regionRef: SQUARE_REGION.regionRef,
      mode: 'definition',
      color: '#00ff00',
      internalTimeMs: 0,
    });
    expect(
      definitionRegionAt(recolored, GRAPHIC_ID, [...SHAPE_A_PATH], 0).fill.color?.toLowerCase(),
    ).toBe('#00ff00');
    expect(
      definitionRegionAt(recolored, GRAPHIC_ID, [...SHAPE_A_PATH], TWEEN_END_MS).fill.color?.toLowerCase(),
    ).toBe('#0000ff');
  });
});
