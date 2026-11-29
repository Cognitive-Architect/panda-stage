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
  type FlaVectorContour,
  type Layer,
  type Project,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerStore } from '../../src/renderer/stores/layerStore';
import { editableRegion, placeGraphicLayer } from '../helpers/nativeGraphicProject';
import { buildProjectWithAnimation } from './domain/testProject';

/**
 * Issue #1507 G3 (#1506 F3 follow-up) — "same geometry, different style" content
 * replacement.
 *
 * The existing stale-tween guard (#1506 F3) compares `regionRef` + contours only:
 * a replacement region that keeps the source geometry but changes fill/opacity/
 * stroke was still painted over by the old tween's authored style at every
 * internal time. The real replace command must therefore distinguish an external
 * content replacement from a normal Shape Tween endpoint style edit: endpoint
 * edits keep the authored region and the owning tween pose in sync, while an
 * external replacement rewrites only the authored region. At that boundary the
 * command must keep a byte-compatible tween, or explicitly rebind the affected
 * track's poses to the replacement paint (never delete other nodes/frames/
 * Definitions' tracks, never introduce a new schema field).
 */

const GRAPHIC_ID = 'e2000000-0000-4000-8000-000000001507';
const COPY_GRAPHIC_ID = 'c5000000-0000-4000-8000-000000000001';
const SHAPE_A_PATH = ['shape-a'] as const;
const SHAPE_B_PATH = ['shape-b'] as const;
const TWEEN_END_MS = 40;
const FRAME_DURATION_MS = 1_000 / 24;
const PROJECT_ROOT = 'D:\\PandaStage-Acceptance\\issue-1507-g3';

const SHAPE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="200" height="200">' +
  '<path d="M 20 20 L 180 20 L 180 180 L 20 180 Z" fill="#ff0000" fill-opacity="1" fill-rule="nonzero" ' +
  'stroke="#112233" stroke-opacity="1" stroke-width="4" stroke-linecap="butt" stroke-linejoin="miter" stroke-miterlimit="4"/>' +
  '</svg>';

const SQUARE_REGION = decomposeSvgToEditableShapeRegions(SHAPE_SVG).regions[0]!;
const SIBLING_REGION = editableRegion('reg-sibling', 0, 0, 60, 40, '#33aa66');
const IDENTITY = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } as const;

function regionWithContours(
  base: FlaEditableShapeRegion,
  contours: readonly FlaVectorContour[],
  fill = base.fill,
  strokes = base.strokes,
): FlaEditableShapeRegion {
  const nextContours = contours.map((contour) => ({
    closed: contour.closed,
    commands: contour.commands.map((command) => ({ ...command })),
  }));
  return {
    ...base,
    fill,
    contours: nextContours,
    strokes: strokes.map((entry) => ({
      ...entry,
      commands: entry.commands.map((command) => ({ ...command })),
    })),
    bounds: computeFlaShapeRegionBounds({ contours: nextContours, strokes: [...strokes] }),
  };
}

function triangleContours(): readonly FlaVectorContour[] {
  return [
    {
      closed: true,
      commands: [
        { type: 'M', x: 20, y: 20 },
        { type: 'L', x: 180, y: 20 },
        { type: 'L', x: 100, y: 180 },
        { type: 'Z' },
      ],
    },
  ];
}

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
    name: 'G3 替换样式元件',
    source: {
      origin: 'native',
      targetKind: 'graphic-symbol',
      targetName: 'G3ReplacedStyleGraphic',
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

interface G3Fixture {
  readonly service: LayerService;
  /** Placed original Definition with two real tween tracks (`shape-a`, `shape-b`). */
  readonly project: Project;
  readonly shotId: string;
  readonly layerId: string;
  readonly siblingLayerId: string;
  readonly tweenAId: string;
  readonly tweenBId: string;
  /** Independent Definition copy of the same content, placed as its own Layer. */
  readonly copyAnimationId: string;
  readonly copyLayerId: string;
}

const RANDOM_INTERNAL_TIMES_MS = [7, 13, 27, 33];

function buildFixture(): G3Fixture {
  const base = buildProjectWithAnimation();
  const shot = base.shots[0]!;
  const seeded = ProjectSchema.parse({
    ...base,
    animations: [nativeDefinition()],
  });
  const placed = placeGraphicLayer(seeded, shot.id, GRAPHIC_ID);
  // A second instance of the very same Definition, so shared-Definition content
  // replacement is checked against an independent Layer instance too.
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
  const withAToPose = service.updateFlaGraphicShapeTween(withTweenA, {
    shotId: shot.id,
    layerId: placed.layerId,
    tweenId: tweenAId,
    pose: 'to',
    region: regionWithContours(SQUARE_REGION, triangleContours()),
  });
  const withTweenB = service.createFlaGraphicShapeTween(withAToPose, {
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
    return `c5000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
  };
  const duplicated = duplicateNativeGraphicDefinition(withTweenB, {
    animationId: GRAPHIC_ID,
    name: 'G3 独立副本',
    createId,
  });
  if (duplicated.animationId !== COPY_GRAPHIC_ID) {
    // Keep the deterministic copy id explicit for assertions.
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
  };
}

/** Edits only the independent copy: red -> blue fill (and optional opacity). */
function editCopyFill(fixture: G3Fixture, opacity?: number): Project {
  return fixture.service.updateFlaGraphicShapeRegionFillColor(fixture.project, {
    shotId: fixture.shotId,
    layerId: fixture.copyLayerId,
    frameOrdinal: 0,
    nodePath: [...SHAPE_A_PATH],
    regionRef: SQUARE_REGION.regionRef,
    mode: 'definition',
    color: '#0000ff',
    ...(opacity !== undefined ? { opacity } : {}),
    internalTimeMs: 0,
  });
}

function editCopyStrokeWidth(fixture: G3Fixture, project: Project, lineWidth: number): Project {
  return fixture.service.updateFlaGraphicShapeRegionStrokeWidth(project, {
    shotId: fixture.shotId,
    layerId: fixture.copyLayerId,
    frameOrdinal: 0,
    nodePath: [...SHAPE_A_PATH],
    regionRef: SQUARE_REGION.regionRef,
    mode: 'definition',
    lineWidth,
    internalTimeMs: 0,
  });
}

function copyRegionAtStart(fixture: G3Fixture, project: Project): FlaEditableShapeRegion {
  return instanceRegionAt(project, fixture.copyLayerId, [...SHAPE_A_PATH], 0);
}

function replaceFromCopy(fixture: G3Fixture, project: Project): Project {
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

function expectColor(actual: string | undefined, expected: string): void {
  expect(actual?.toLowerCase()).toBe(expected.toLowerCase());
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

describe('issue #1507 G3: same-geometry style replacement over a stale shape tween', () => {
  it('shows the replaced fill at start/mid/end and random internal times instead of the old tween paint', () => {
    const fixture = buildFixture();
    const beforeReplacement = definitionOf(fixture.project, GRAPHIC_ID);
    const oldTrackA = tweenById(fixture.project, GRAPHIC_ID, fixture.tweenAId);
    const oldTrackB = tweenById(fixture.project, GRAPHIC_ID, fixture.tweenBId);
    const oldNodes = beforeReplacement.structure!.frames[0]!.layers[0]!.nodes;

    const editedCopy = editCopyFill(fixture, 1);
    const oldCopyDefinition = JSON.stringify(definitionOf(editedCopy, fixture.copyAnimationId));
    const newRegion = copyRegionAtStart(fixture, editedCopy);
    // The replacement source really changed the style while keeping the geometry.
    expect(newRegion.regionRef).toBe(SQUARE_REGION.regionRef);
    expectColor(newRegion.fill.color, '#0000ff');
    expect(JSON.stringify(newRegion.contours)).toBe(JSON.stringify(SQUARE_REGION.contours));

    const replaced = replaceFromCopy(fixture, editedCopy);
    const replacedDefinition = definitionOf(replaced, GRAPHIC_ID);

    // No global track deletion: the same authored tween ids/identities stay.
    expect(replacedDefinition.structure!.shapeTweenTracks).toHaveLength(2);
    const nextTrackA = tweenById(replaced, GRAPHIC_ID, fixture.tweenAId);
    expect(nextTrackA.target).toEqual(oldTrackA.target);
    // The affected track is explicitly rebound to the replaced paint...
    expectPaint(nextTrackA.from, { color: '#0000ff', opacity: 1, strokeWidth: 4 });
    expectPaint(nextTrackA.to, { color: '#0000ff', opacity: 1, strokeWidth: 4 });
    // ...while its authored geometry (the geometry interpolation) is preserved.
    expect(JSON.stringify(nextTrackA.from.contours)).toBe(JSON.stringify(SQUARE_REGION.contours));
    expect(JSON.stringify(nextTrackA.to.contours)).toBe(JSON.stringify(triangleContours()));
    // Other nodes' tracks are untouched.
    expect(JSON.stringify(tweenById(replaced, GRAPHIC_ID, fixture.tweenBId))).toBe(
      JSON.stringify(oldTrackB),
    );
    // Other Definitions (the independent copy) are untouched.
    expect(JSON.stringify(definitionOf(replaced, fixture.copyAnimationId))).toBe(oldCopyDefinition);

    // Node identity / draw order / matrix survive the content replacement.
    const nextNodes = replacedDefinition.structure!.frames[0]!.layers[0]!.nodes;
    expect(nextNodes.map((node) => node.id)).toEqual(oldNodes.map((node) => node.id));
    expect(nextNodes.map((node) => node.drawOrder)).toEqual(oldNodes.map((node) => node.drawOrder));
    expect(nextNodes.map((node) => node.localTransform)).toEqual(
      oldNodes.map((node) => node.localTransform),
    );

    // Formal evaluation shows the new paint at every sampled time.
    for (const internalTimeMs of [
      0,
      TWEEN_END_MS / 2,
      TWEEN_END_MS,
      ...RANDOM_INTERNAL_TIMES_MS,
    ]) {
      expectPaint(definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], internalTimeMs), {
        color: '#0000ff',
        opacity: 1,
        strokeWidth: 4,
      });
    }
    // Geometry interpolation still runs between the authored poses.
    const start = definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], 0);
    const middle = definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], TWEEN_END_MS / 2);
    const end = definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], TWEEN_END_MS);
    expect(JSON.stringify(start.contours)).toBe(JSON.stringify(SQUARE_REGION.contours));
    expect(JSON.stringify(end.contours)).toBe(JSON.stringify(triangleContours()));
    expect(JSON.stringify(middle.contours)).not.toBe(JSON.stringify(start.contours));
    expect(JSON.stringify(middle.contours)).not.toBe(JSON.stringify(end.contours));

    // Every instance sharing the Definition shows the new content.
    for (const layerId of [fixture.layerId, fixture.siblingLayerId]) {
      expectColor(instanceRegionAt(replaced, layerId, [...SHAPE_A_PATH], 0).fill.color, '#0000ff');
      expectColor(
        instanceRegionAt(replaced, layerId, [...SHAPE_A_PATH], TWEEN_END_MS).fill.color,
        '#0000ff',
      );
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

  it('applies the replaced opacity and compatible stroke-width change instead of the old tween style', () => {
    const fixture = buildFixture();
    const editedCopy = editCopyStrokeWidth(fixture, editCopyFill(fixture, 0.4), 12);
    const newRegion = copyRegionAtStart(fixture, editedCopy);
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
      expectPaint(definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], internalTimeMs), {
        color: '#0000ff',
        opacity: 0.4,
        strokeWidth: 12,
      });
    }
    // The end pose keeps its authored geometry.
    expect(
      JSON.stringify(definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], TWEEN_END_MS).contours),
    ).toBe(JSON.stringify(triangleContours()));
  });

  it('reuses a still-valid tween when the replacement content is byte-identical', () => {
    const fixture = buildFixture();
    const oldTracks = JSON.stringify(definitionOf(fixture.project, GRAPHIC_ID).structure!.shapeTweenTracks);
    const replaced = replaceFromCopy(fixture, fixture.project);
    // Identical content keeps the authored track data byte-for-byte.
    expect(JSON.stringify(definitionOf(replaced, GRAPHIC_ID).structure!.shapeTweenTracks)).toBe(
      oldTracks,
    );
    const start = definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], 0);
    const middle = definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], TWEEN_END_MS / 2);
    const end = definitionRegionAt(replaced, GRAPHIC_ID, [...SHAPE_A_PATH], TWEEN_END_MS);
    expectPaint(start, { color: '#ff0000', opacity: 1, strokeWidth: 4 });
    expectPaint(end, { color: '#ff0000', opacity: 1, strokeWidth: 4 });
    // The legal geometry interpolation is still active.
    expect(JSON.stringify(middle.contours)).not.toBe(JSON.stringify(start.contours));
    expect(JSON.stringify(middle.contours)).not.toBe(JSON.stringify(end.contours));
  });

  it('keeps normal endpoint style and geometry authoring working after the rebind', () => {
    const fixture = buildFixture();
    const replaced = replaceFromCopy(fixture, editCopyFill(fixture, 0.4));
    // Normal Shape Tween endpoint authoring (fill color + opacity + stroke width)
    // stays a local endpoint edit; it must not be mistaken for a replacement.
    const recolored = fixture.service.updateFlaGraphicShapeRegionFillColor(replaced, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      frameOrdinal: 0,
      nodePath: [...SHAPE_A_PATH],
      regionRef: SQUARE_REGION.regionRef,
      mode: 'definition',
      color: '#00ff00',
      opacity: 0.6,
      internalTimeMs: 0,
    });
    const widened = fixture.service.updateFlaGraphicShapeRegionStrokeWidth(recolored, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      frameOrdinal: 0,
      nodePath: [...SHAPE_A_PATH],
      regionRef: SQUARE_REGION.regionRef,
      mode: 'definition',
      lineWidth: 6,
      internalTimeMs: 0,
    });
    const track = tweenById(widened, GRAPHIC_ID, fixture.tweenAId);
    expectColor(track.from.fill.color, '#00ff00');
    expectColor(track.to.fill.color, '#0000ff');
    expect(track.from.strokes[0]!.lineWidth).toBe(6);
    expect(track.to.strokes[0]!.lineWidth).toBe(4);

    const start = definitionRegionAt(widened, GRAPHIC_ID, [...SHAPE_A_PATH], 0);
    const middle = definitionRegionAt(widened, GRAPHIC_ID, [...SHAPE_A_PATH], TWEEN_END_MS / 2);
    const end = definitionRegionAt(widened, GRAPHIC_ID, [...SHAPE_A_PATH], TWEEN_END_MS);
    expectColor(start.fill.color, '#00ff00');
    expect(start.fill.opacity).toBeCloseTo(0.6, 9);
    expectColor(end.fill.color, '#0000ff');
    expect(end.fill.opacity).toBeCloseTo(0.4, 9);
    expectColor(middle.fill.color, '#008080');
    expect(middle.fill.opacity).toBeCloseTo(0.5, 9);
    expect(start.strokes[0]!.lineWidth).toBe(6);
    expect(middle.strokes[0]!.lineWidth).toBe(5);
    expect(end.strokes[0]!.lineWidth).toBe(4);

    // Geometry endpoint authoring still interpolates along the rebuilt track.
    const moved = fixture.service.moveFlaGraphicShapeRegionVertex(widened, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      frameOrdinal: 0,
      nodePath: [...SHAPE_A_PATH],
      regionRef: SQUARE_REGION.regionRef,
      mode: 'definition',
      target: { contourIndex: 0, commandIndex: 1, pointKind: 'anchor' },
      x: 160,
      y: 60,
      internalTimeMs: 0,
    });
    const movedStart = definitionRegionAt(moved, GRAPHIC_ID, [...SHAPE_A_PATH], 0);
    const movedMiddle = definitionRegionAt(moved, GRAPHIC_ID, [...SHAPE_A_PATH], TWEEN_END_MS / 2);
    const movedEnd = definitionRegionAt(moved, GRAPHIC_ID, [...SHAPE_A_PATH], TWEEN_END_MS);
    expect(JSON.stringify(movedStart.contours)).not.toBe(JSON.stringify(SQUARE_REGION.contours));
    expect(JSON.stringify(movedMiddle.contours)).not.toBe(JSON.stringify(movedStart.contours));
    expect(JSON.stringify(movedEnd.contours)).toBe(JSON.stringify(triangleContours()));
    expectPaint(movedStart, { color: '#00ff00', opacity: 0.6, strokeWidth: 6 });
  });

  it('writes one undoable replacement step and undo restores the original content and tween', () => {
    const fixture = buildFixture();
    const editedCopy = editCopyStrokeWidth(fixture, editCopyFill(fixture, 0.4), 12);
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
      expectPaint(definitionRegionAt(afterReplace, GRAPHIC_ID, [...SHAPE_A_PATH], internalTimeMs), {
        color: '#0000ff',
        opacity: 0.4,
        strokeWidth: 12,
      });
    }

    expect(editorStore.undo()).toBe(true);
    const undone = editorStore.getSnapshot()!.project;
    expect(JSON.stringify(undone)).toBe(before);
    // One undo restored both the original content and the old authored tween.
    const restoredTrack = tweenById(undone, GRAPHIC_ID, fixture.tweenAId);
    expectColor(restoredTrack.from.fill.color, '#ff0000');
    expect(restoredTrack.from.strokes[0]!.lineWidth).toBe(4);
    expectPaint(instanceRegionAt(undone, fixture.layerId, [...SHAPE_A_PATH], 0), {
      color: '#ff0000',
      opacity: 1,
      strokeWidth: 4,
    });
    expect(editorStore.redo()).toBe(true);
    expectPaint(
      definitionRegionAt(editorStore.getSnapshot()!.project, GRAPHIC_ID, [...SHAPE_A_PATH], TWEEN_END_MS),
      { color: '#0000ff', opacity: 0.4, strokeWidth: 12 },
    );
  });

  it('behaves the same after save/reopen and random seek', () => {
    const fixture = buildFixture();
    const replaced = replaceFromCopy(fixture, editCopyStrokeWidth(fixture, editCopyFill(fixture, 0.4), 12));
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(replaced)));
    expect(reopened.schemaVersion).toBe(replaced.schemaVersion);
    const reopenedTrack = tweenById(reopened, GRAPHIC_ID, fixture.tweenAId);
    expectPaint(reopenedTrack.from, { color: '#0000ff', opacity: 0.4, strokeWidth: 12 });
    for (const internalTimeMs of [0, 11, TWEEN_END_MS / 2, 29, TWEEN_END_MS]) {
      expectPaint(definitionRegionAt(reopened, GRAPHIC_ID, [...SHAPE_A_PATH], internalTimeMs), {
        color: '#0000ff',
        opacity: 0.4,
        strokeWidth: 12,
      });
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
    expectColor(definitionRegionAt(recolored, GRAPHIC_ID, [...SHAPE_A_PATH], 0).fill.color, '#00ff00');
    expectColor(
      definitionRegionAt(recolored, GRAPHIC_ID, [...SHAPE_A_PATH], TWEEN_END_MS).fill.color,
      '#0000ff',
    );
  });
});
