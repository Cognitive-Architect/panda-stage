import { describe, expect, it } from 'vitest';
import {
  FlaGraphicDefinitionSchema,
  LayerService,
  ProjectSchema,
  checkFlaShapeTweenStylePair,
  computeFlaShapeRegionBounds,
  decomposeSvgToEditableShapeRegions,
  evaluateFlaGraphicVisual,
  evaluateFlaShapeTweenTrack,
  evaluateShotAtTime,
  findFlaShapeTweenTrackById,
  interpolateFlaShapeTweenStyle,
  resolveLayerVisualParts,
  withFlaShapeTweenContours,
  withFlaShapeTweenEvaluation,
  type EvaluatedFlaGraphicNode,
  type FlaEditableFill,
  type FlaEditableShapeRegion,
  type FlaEditableStroke,
  type FlaGraphicDefinition,
  type FlaGraphicStructure,
  type FlaShapeTweenTrack,
  type FlaVectorContour,
  type Layer,
  type Project,
} from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerStore } from '../../src/renderer/stores/layerStore';
import { buildProjectWithAnimation, IDS } from './domain/testProject';

const GRAPHIC_ID = 'e2000000-0000-4000-8000-000000000101';
const TWEEN_LAYER_ID = 'e3000000-0000-4000-8000-000000000101';
const SECOND_TWEEN_LAYER_ID = 'e3000000-0000-4000-8000-000000000102';
const TWEEN_START_MS = 0;
const TWEEN_END_MS = 1_000;
const SHAPE_PATH = ['group-shape', 'shape-mouth'] as const;
const IDENTITY = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } as const;
const FRAME_DURATION_MS = 1_000 / 24;

const SHAPE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 200" width="240" height="200">' +
  '<path d="M 40 100 L 120 40 L 200 100 L 120 160 Z" fill="#ff5533" fill-opacity="1" stroke="#112233" stroke-opacity="1" stroke-width="2" fill-rule="nonzero"/>' +
  '</svg>';

const IDENTITY_REGION = decomposeSvgToEditableShapeRegions(SHAPE_SVG).regions[0]!;
const CONTOURS: readonly FlaVectorContour[] = IDENTITY_REGION.contours;
const STROKE_COMMANDS = IDENTITY_REGION.strokes[0]!.commands;

function solid(color: string, opacity: number): FlaEditableFill {
  return { kind: 'solid', color, opacity, fillRule: 'nonzero' };
}

function makeStroke(
  color: string,
  opacity: number,
  lineWidth: number,
): FlaEditableStroke {
  return {
    color,
    opacity,
    lineWidth,
    lineCap: 'round',
    lineJoin: 'round',
    miterLimit: 3,
    closed: true,
    commands: STROKE_COMMANDS.map((command) => ({ ...command })),
  };
}

function makeRegion(
  fill: FlaEditableFill,
  strokes: readonly FlaEditableStroke[] = [],
  contours: readonly FlaVectorContour[] = CONTOURS,
): FlaEditableShapeRegion {
  return {
    regionRef: IDENTITY_REGION.regionRef,
    ...(IDENTITY_REGION.sourceShapeRef
      ? { sourceShapeRef: IDENTITY_REGION.sourceShapeRef }
      : {}),
    fill,
    contours: contours.map((contour) => ({
      closed: contour.closed,
      commands: contour.commands.map((command) => ({ ...command })),
    })),
    strokes: strokes.map((stroke) => ({ ...stroke, commands: stroke.commands.map((c) => ({ ...c })) })),
    bounds: computeFlaShapeRegionBounds({ contours: [...contours], strokes: [...strokes] }),
  };
}

function triangleContours(): readonly FlaVectorContour[] {
  return [
    {
      closed: true,
      commands: [
        { type: 'M', x: 40, y: 100 },
        { type: 'L', x: 200, y: 100 },
        { type: 'L', x: 120, y: 190 },
        { type: 'Z' },
      ],
    },
  ];
}

function shapeStructure(): FlaGraphicStructure {
  return {
    version: 1,
    frames: [
      {
        ordinal: 0,
        layers: [
          {
            name: 'main',
            nodes: [
              {
                type: 'group',
                id: 'group-shape',
                sourceAddress: 'graphic:Tween/layer-0-frame-0/0',
                drawOrder: 0,
                localTransform: { ...IDENTITY },
                groupId: 'shape-group',
                children: [
                  {
                    type: 'opaque',
                    id: 'shape-mouth',
                    sourceAddress: 'graphic:Tween/layer-0-frame-0/0/0',
                    drawOrder: 0,
                    localTransform: { ...IDENTITY },
                    opaqueKind: 'shape',
                    sourceRef: 'shape-mouth',
                    fallbackScope: 'subtree',
                    fallbackAssetId: IDS.assetChar,
                    fallbackViewBox: { x: 0, y: 0, width: 240, height: 200 },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

interface StyleFixture {
  readonly project: Project;
  readonly shotId: string;
  readonly layerId: string;
}

function buildFixture(): StyleFixture {
  const base = buildProjectWithAnimation();
  const template = base.animations[0]!;
  const definition = FlaGraphicDefinitionSchema.parse({
    id: GRAPHIC_ID,
    kind: 'fla-graphic',
    name: 'Style Tween Graphic',
    source: {
      ...template.source,
      targetKind: 'graphic-symbol',
      targetName: 'StyleTweenGraphic',
      startFrameIndex: 0,
      endFrameIndex: 0,
      sourceFps: 24,
      canvas: { width: 240, height: 200 },
      anchor: { x: 0, y: 0 },
      documentCanvas: { width: 1920, height: 1080 },
    },
    durationMs: FRAME_DURATION_MS,
    frames: [
      {
        ordinal: 0,
        sourceFrameIndex: 0,
        assetId: IDS.assetChar,
        sha256: 'b'.repeat(64),
        sourceViewport: { x: 0, y: 0, width: 240, height: 200 },
        offset: { x: 0, y: 0 },
        startMs: 0,
        durationMs: FRAME_DURATION_MS,
        createdBySequenceImport: false,
      },
    ],
    structure: shapeStructure(),
  });
  const shot = base.shots[0]!;
  const templateLayer = shot.layers[1]!;
  const layer = {
    ...templateLayer,
    id: TWEEN_LAYER_ID,
    name: '样式补间图层',
    source: { kind: 'animation' as const, animationId: definition.id },
    startTimeMs: 0,
    animationPlayback: { mode: 'once' as const, endBehavior: 'hold' as const },
    zIndex: Math.max(...shot.layers.map((candidate) => candidate.zIndex)) + 1,
  };
  const secondLayer: Layer = {
    ...layer,
    id: SECOND_TWEEN_LAYER_ID,
    name: '样式补间图层 B',
    zIndex: layer.zIndex + 1,
  };
  const project = ProjectSchema.parse({
    ...base,
    animations: [definition],
    shots: [{ ...shot, layers: [...shot.layers, layer, secondLayer] }],
  });
  return { project, shotId: shot.id, layerId: TWEEN_LAYER_ID };
}

function findDefinition(project: Project): FlaGraphicDefinition {
  const definition = project.animations.find((candidate) => candidate.id === GRAPHIC_ID);
  if (!definition || !('kind' in definition) || definition.kind !== 'fla-graphic') {
    throw new Error('Style Tween Graphic definition is missing.');
  }
  return definition;
}

function findTween(project: Project, tweenId: string): FlaShapeTweenTrack | null {
  return findFlaShapeTweenTrackById(findDefinition(project).structure?.shapeTweenTracks, tweenId);
}

function withTween(
  fixture: StyleFixture,
  fromRegion: FlaEditableShapeRegion,
  toRegion: FlaEditableShapeRegion,
): { readonly project: Project; readonly tweenId: string } {
  const service = new LayerService();
  const pathKey = JSON.stringify(SHAPE_PATH);
  const seeded = ProjectSchema.parse({
    ...fixture.project,
    animations: fixture.project.animations.map((candidate) =>
      candidate.id !== GRAPHIC_ID
        ? candidate
        : {
            ...(candidate as FlaGraphicDefinition),
            flaGraphicSharedShapeOverrides: {
              '0': {
                [pathKey]: {
                  baseViewBox: { x: 0, y: 0, width: 240, height: 200 },
                  regions: [fromRegion],
                  excludedRegionRefs: [],
                  extractedRegions: [],
                },
              },
            },
          },
    ),
  });
  const created = service.createFlaGraphicShapeTween(seeded, {
    shotId: fixture.shotId,
    layerId: fixture.layerId,
    frameOrdinal: 0,
    nodePath: [...SHAPE_PATH],
    regionRef: IDENTITY_REGION.regionRef,
    mode: 'definition',
    svgText: SHAPE_SVG,
    startTimeMs: TWEEN_START_MS,
    durationMs: TWEEN_END_MS - TWEEN_START_MS,
  });
  const tweenId = findDefinition(created).structure!.shapeTweenTracks![0]!.tweenId;
  const withTo = service.updateFlaGraphicShapeTween(created, {
    shotId: fixture.shotId,
    layerId: fixture.layerId,
    tweenId,
    pose: 'to',
    region: toRegion,
  });
  return { project: withTo, tweenId };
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

function evaluateRegionForLayer(
  project: Project,
  layerId: string,
  internalTimeMs: number,
): FlaEditableShapeRegion | null {
  const definition = findDefinition(project);
  const layer = project.shots[0]!.layers.find((candidate) => candidate.id === layerId)!;
  const visual = evaluateFlaGraphicVisual({
    definition,
    frameOrdinal: 0,
    mode: 'instance',
    internalTimeMs,
    instanceTransformOverrides: layer.flaGraphicInstanceTransformOverrides,
    instanceShapeOverrides: layer.flaGraphicInstanceShapeOverrides,
  });
  const node = findNode(visual?.layers?.flatMap((entry) => entry.nodes) ?? [], SHAPE_PATH);
  return node?.vectorVisual?.regions[0] ?? null;
}

function evaluateDefinitionRegion(
  project: Project,
  internalTimeMs: number,
): FlaEditableShapeRegion | null {
  const visual = evaluateFlaGraphicVisual({
    definition: findDefinition(project),
    frameOrdinal: 0,
    mode: 'definition',
    internalTimeMs,
  });
  const node = findNode(visual?.layers?.flatMap((entry) => entry.nodes) ?? [], SHAPE_PATH);
  return node?.vectorVisual?.regions[0] ?? null;
}

describe('real Shape Tween style interpolation (#1489)', () => {
  it('interpolates red→blue fill and 1→0.5 opacity to #800080 / 0.75 at the linear midpoint while endpoints stay exact', () => {
    const fixture = buildFixture();
    const { project, tweenId } = withTween(
      fixture,
      makeRegion(solid('#ff0000', 1), [makeStroke('#112233', 1, 2)]),
      makeRegion(solid('#0000ff', 0.5), [makeStroke('#112233', 1, 2)]),
    );
    const atStart = evaluateRegionForLayer(project, fixture.layerId, TWEEN_START_MS)!;
    const atMiddle = evaluateRegionForLayer(project, fixture.layerId, 500)!;
    const atEnd = evaluateRegionForLayer(project, fixture.layerId, TWEEN_END_MS)!;

    expect(atStart.fill.color).toBe('#ff0000');
    expect(atStart.fill.opacity).toBe(1);
    expect(atEnd.fill.color).toBe('#0000ff');
    expect(atEnd.fill.opacity).toBe(0.5);
    expect(atMiddle.fill.color).toBe('#800080');
    expect(atMiddle.fill.opacity).toBe(0.75);
    expect(atMiddle.bounds).toEqual(
      computeFlaShapeRegionBounds({ contours: atMiddle.contours, strokes: atMiddle.strokes }),
    );
    expect(findTween(project, tweenId)!.from.fill.color).toBe('#ff0000');

    // The stage/export region path consumes the same style and geometry.
    const shot = project.shots[0]!;
    const evaluatedShot = evaluateShotAtTime(shot, 500, project);
    const evaluatedLayer = evaluatedShot.layers.find(
      (candidate) => candidate.id === fixture.layerId,
    )!;
    const resolved = resolveLayerVisualParts(project, shot, evaluatedLayer);
    expect(resolved.kind).toBe('fla-graphic');
    const flaGraphic = resolved.kind === 'fla-graphic' ? resolved.flaGraphic : null;
    const stageRegion =
      findNode(
        (flaGraphic?.layers ?? []).flatMap((entry) => entry.nodes),
        SHAPE_PATH,
      )?.vectorVisual?.regions[0] ?? null;
    expect(stageRegion).not.toBeNull();
    if (evaluatedLayer.animationFrame?.internalTimeMs !== undefined) {
      expect(JSON.stringify(stageRegion)).toBe(
        JSON.stringify(
          evaluateRegionForLayer(
            project,
            fixture.layerId,
            evaluatedLayer.animationFrame.internalTimeMs,
          ),
        ),
      );
    }
  });

  it('interpolates a compatible 2→6px stroke to 4px, updates bounds, and keeps discrete attributes', () => {
    const fixture = buildFixture();
    const { project } = withTween(
      fixture,
      makeRegion(solid('#123456', 1), [makeStroke('#112233', 1, 2)]),
      makeRegion(
        solid('#123456', 1),
        [makeStroke('#445566', 0.5, 6)],
        triangleContours(),
      ),
    );
    const atMiddle = evaluateRegionForLayer(project, fixture.layerId, 500)!;
    expect(atMiddle.strokes).toHaveLength(1);
    expect(atMiddle.strokes[0]!.lineWidth).toBe(4);
    expect(atMiddle.strokes[0]!.lineCap).toBe('round');
    expect(atMiddle.strokes[0]!.lineJoin).toBe('round');
    expect(atMiddle.bounds).toEqual(
      computeFlaShapeRegionBounds({ contours: atMiddle.contours, strokes: atMiddle.strokes }),
    );
    const stroke = atMiddle.strokes[0]!;
    const boundsAtWidth = (lineWidth: number) =>
      computeFlaShapeRegionBounds({
        contours: atMiddle.contours,
        strokes: [{ ...stroke, lineWidth }],
      });
    expect(atMiddle.bounds).toEqual(boundsAtWidth(4));
    expect(boundsAtWidth(4).width).toBeCloseTo(
      (boundsAtWidth(2).width + boundsAtWidth(6).width) / 2,
      9,
    );
    expect(boundsAtWidth(4).height).toBeCloseTo(
      (boundsAtWidth(2).height + boundsAtWidth(6).height) / 2,
      9,
    );
    expect(boundsAtWidth(4).width).toBeGreaterThan(boundsAtWidth(2).width);
  });

  it('samples style with the same eased progress as geometry for hold and ease', () => {
    const fixture = buildFixture();
    const { project, tweenId } = withTween(
      fixture,
      makeRegion(solid('#ff0000', 1)),
      makeRegion(solid('#0000ff', 0.5)),
    );
    const service = new LayerService();
    const linear = service.updateFlaGraphicShapeTween(project, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      tweenId,
      easing: 'linear',
    });
    const eased = service.updateFlaGraphicShapeTween(project, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      tweenId,
      easing: 'ease',
    });
    const held = service.updateFlaGraphicShapeTween(project, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      tweenId,
      easing: 'hold',
    });
    const linearQuarter = evaluateRegionForLayer(linear, fixture.layerId, 250)!;
    const easedQuarter = evaluateRegionForLayer(eased, fixture.layerId, 250)!;
    const easedMiddle = evaluateRegionForLayer(eased, fixture.layerId, 500)!;
    const holdMiddle = evaluateRegionForLayer(held, fixture.layerId, 500)!;
    const holdEnd = evaluateRegionForLayer(held, fixture.layerId, TWEEN_END_MS)!;

    // ease quarter = 2 * 0.25^2 = 0.125 progress.
    expect(easedQuarter.fill.color).toBe('#df0020');
    expect(linearQuarter.fill.color).toBe('#bf0040');
    // Ease/linear share the same midpoint progress.
    expect(easedMiddle.fill.color).toBe('#800080');
    expect(holdMiddle.fill.color).toBe('#ff0000');
    expect(holdMiddle.fill.opacity).toBe(1);
    expect(holdEnd.fill.color).toBe('#0000ff');
    expect(holdEnd.fill.opacity).toBe(0.5);
  });

  it('keeps an identical gradient reference and rejects/degrades different paint references', () => {
    const fixture = buildFixture();
    const gradientFill = (paint: string, opacity: number): FlaEditableFill => ({
      kind: 'gradient-ref',
      opacity,
      fillRule: 'nonzero',
      svgPaint: paint,
    });
    const compatible = checkFlaShapeTweenStylePair(
      makeRegion(gradientFill('url(#grad-a)', 1)),
      makeRegion(gradientFill('url(#grad-a)', 0.5)),
    );
    expect(compatible).toEqual({ ok: true });
    const style = interpolateFlaShapeTweenStyle(
      makeRegion(gradientFill('url(#grad-a)', 1)),
      makeRegion(gradientFill('url(#grad-a)', 0.5)),
      0.5,
    )!;
    expect(style.fill.svgPaint).toBe('url(#grad-a)');
    expect(style.fill.opacity).toBe(0.75);

    // Different gradient references are not interpolable and are rejected when
    // authoring a pose.
    const service = new LayerService();
    const created = service.createFlaGraphicShapeTween(fixture.project, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      frameOrdinal: 0,
      nodePath: [...SHAPE_PATH],
      regionRef: IDENTITY_REGION.regionRef,
      mode: 'definition',
      svgText: SHAPE_SVG,
      startTimeMs: 0,
      durationMs: 1_000,
    });
    const tweenId = findDefinition(created).structure!.shapeTweenTracks![0]!.tweenId;
    expect(() =>
      service.updateFlaGraphicShapeTween(created, {
        shotId: fixture.shotId,
        layerId: fixture.layerId,
        tweenId,
        pose: 'to',
        region: makeRegion(gradientFill('url(#grad-b)', 1)),
      }),
    ).toThrow(/可插值的填充和描边样式/u);
    // A persisted legacy/external track with mismatched paint degrades to
    // style:null instead of rendering a fabricated gradient.
    const track = findTween(created, tweenId)!;
    const degradedTrack: FlaShapeTweenTrack = {
      ...track,
      from: makeRegion(gradientFill('url(#grad-a)', 1)),
      to: makeRegion(gradientFill('url(#grad-b)', 1)),
    };
    const evaluation = evaluateFlaShapeTweenTrack(degradedTrack, 500);
    expect(evaluation.ok).toBe(true);
    if (evaluation.ok) expect(evaluation.style).toBeNull();
    const degradedRegion = evaluateDefinitionRegion(
      ProjectSchema.parse({
        ...created,
        animations: [
          {
            ...findDefinition(created),
            structure: {
              ...findDefinition(created).structure!,
              shapeTweenTracks: [degradedTrack],
            },
          },
        ],
      }),
      500,
    )!;
    expect(degradedRegion.fill.kind).toBe('solid');
  });

  it('mirrors an endpoint fill edit into only the owning track pose, and rejects mid-range writes', () => {
    const fixture = buildFixture();
    const { project, tweenId } = withTween(
      fixture,
      makeRegion(solid('#ff0000', 1)),
      makeRegion(solid('#0000ff', 1)),
    );
    const service = new LayerService();
    const editedStart = service.updateFlaGraphicShapeRegionFillColor(project, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      frameOrdinal: 0,
      nodePath: [...SHAPE_PATH],
      regionRef: IDENTITY_REGION.regionRef,
      mode: 'definition',
      color: '#00FF00',
      internalTimeMs: TWEEN_START_MS,
    });
    const startTrack = findTween(editedStart, tweenId)!;
    expect(startTrack.from.fill.color).toBe('#00FF00');
    expect(startTrack.to.fill.color).toBe('#0000ff');
    expect(evaluateRegionForLayer(editedStart, fixture.layerId, 0)!.fill.color).toBe('#00FF00');

    const editedEnd = service.updateFlaGraphicShapeRegionFillColor(editedStart, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      frameOrdinal: 0,
      nodePath: [...SHAPE_PATH],
      regionRef: IDENTITY_REGION.regionRef,
      mode: 'definition',
      color: '#0000AA',
      internalTimeMs: TWEEN_END_MS,
    });
    const endTrack = findTween(editedEnd, tweenId)!;
    expect(endTrack.from.fill.color).toBe('#00FF00');
    expect(endTrack.to.fill.color).toBe('#0000AA');
    expect(() =>
      service.updateFlaGraphicShapeRegionFillColor(editedEnd, {
        shotId: fixture.shotId,
        layerId: fixture.layerId,
        frameOrdinal: 0,
        nodePath: [...SHAPE_PATH],
        regionRef: IDENTITY_REGION.regionRef,
        mode: 'definition',
        color: '#123456',
        internalTimeMs: 500,
      }),
    ).toThrow(/补间起点或终点/u);
    // The rejected mid-range edit never rewrote either pose.
    expect(findTween(editedEnd, tweenId)!.from.fill.color).toBe('#00FF00');
    expect(findTween(editedEnd, tweenId)!.to.fill.color).toBe('#0000AA');
  });

  it('keeps editing both poses when no internal time context is available', () => {
    const fixture = buildFixture();
    const { project, tweenId } = withTween(
      fixture,
      makeRegion(solid('#ff0000', 1)),
      makeRegion(solid('#0000ff', 1)),
    );
    const edited = new LayerService().updateFlaGraphicShapeRegionFillColor(project, {
      shotId: fixture.shotId,
      layerId: fixture.layerId,
      frameOrdinal: 0,
      nodePath: [...SHAPE_PATH],
      regionRef: IDENTITY_REGION.regionRef,
      mode: 'definition',
      color: '#00FF00',
    });
    const track = findTween(edited, tweenId)!;
    expect(track.from.fill.color).toBe('#00FF00');
    expect(track.to.fill.color).toBe('#00FF00');
  });

  it('commits one Undo entry per endpoint color edit through the store', () => {
    const fixture = buildFixture();
    const { project } = withTween(
      fixture,
      makeRegion(solid('#ff0000', 1)),
      makeRegion(solid('#0000ff', 1)),
    );
    const editorStore = new EditorProjectStore();
    editorStore.open('C:\\dummy\\style-project', project);
    const layerStore = new LayerStore(
      editorStore,
      { getCurrentShotId: () => fixture.shotId },
      new LayerService(),
    );
    layerStore.updateFlaGraphicShapeRegionFillColor({
      layerId: fixture.layerId,
      frameOrdinal: 0,
      nodePath: [...SHAPE_PATH],
      regionRef: IDENTITY_REGION.regionRef,
      mode: 'definition',
      color: '#00FF00',
      internalTimeMs: 0,
    });
    expect(
      findDefinition(editorStore.getSnapshot()!.project).structure!.shapeTweenTracks![0]!.from.fill
        .color,
    ).toBe('#00FF00');
    expect(editorStore.undo()).toBe(true);
    expect(
      findDefinition(editorStore.getSnapshot()!.project).structure!.shapeTweenTracks![0]!.from.fill
        .color,
    ).toBe('#ff0000');
    expect(editorStore.redo()).toBe(true);
    expect(
      findDefinition(editorStore.getSnapshot()!.project).structure!.shapeTweenTracks![0]!.from.fill
        .color,
    ).toBe('#00FF00');
  });

  it('preserves an explicit instance Shape override paint while another instance follows the tween style', () => {
    const fixture = buildFixture();
    const { project } = withTween(
      fixture,
      makeRegion(solid('#ff0000', 1)),
      makeRegion(solid('#0000ff', 1)),
    );
    const definition = findDefinition(project);
    const pathKey = JSON.stringify(SHAPE_PATH);
    const instanceRegion = makeRegion(solid('#00FF00', 1));
    const withInstancePaint = ProjectSchema.parse({
      ...project,
      shots: project.shots.map((shot) => ({
        ...shot,
        layers: shot.layers.map((layer) =>
          layer.id !== fixture.layerId
            ? layer
            : {
                ...layer,
                flaGraphicInstanceShapeOverrides: {
                  '0': {
                    [pathKey]: {
                      baseViewBox: { x: 0, y: 0, width: 240, height: 200 },
                      regions: [instanceRegion],
                      excludedRegionRefs: [],
                      extractedRegions: [],
                    },
                  },
                },
              },
        ),
      })),
    });
    expect(findDefinition(withInstancePaint).id).toBe(definition.id);
    const instanceMiddle = evaluateRegionForLayer(withInstancePaint, fixture.layerId, 500)!;
    const sharedMiddle = evaluateRegionForLayer(withInstancePaint, SECOND_TWEEN_LAYER_ID, 500)!;
    // The explicit instance paint wins for instance A ...
    expect(instanceMiddle.fill.color).toBe('#00FF00');
    // ... while instance B, without an override, follows the tween style.
    expect(sharedMiddle.fill.color).toBe('#800080');
    // Geometry still follows the tween for both instances.
    expect(JSON.stringify(instanceMiddle.contours)).toBe(JSON.stringify(sharedMiddle.contours));
  });

  it('keeps a legacy identical-style track byte-identical and round-trips through save/reopen and arbitrary seeks', () => {
    const fixture = buildFixture();
    const { project, tweenId } = withTween(fixture, IDENTITY_REGION, IDENTITY_REGION);
    const track = findTween(project, tweenId)!;
    expect(track.from.fill).toEqual(track.to.fill);
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(project)));
    const times = [0, 120, 250, 500, 750, 880, 1_000];
    for (const time of times) {
      const evaluated = evaluateRegionForLayer(reopened, fixture.layerId, time)!;
      const reference = evaluateRegionForLayer(project, fixture.layerId, time)!;
      expect(JSON.stringify(evaluated)).toBe(JSON.stringify(reference));
    }
    const middle = evaluateRegionForLayer(reopened, fixture.layerId, 500)!;
    const evaluation = evaluateFlaShapeTweenTrack(track, 500);
    expect(evaluation.ok).toBe(true);
    if (evaluation.ok) {
      const legacy = withFlaShapeTweenContours(IDENTITY_REGION, evaluation.contours);
      expect(JSON.stringify(middle)).toBe(JSON.stringify(legacy));
      expect(withFlaShapeTweenEvaluation(IDENTITY_REGION, evaluation)).toEqual(legacy);
    }
    // Source FLA Morph data is untouched: the track lives in its own additive field.
    expect(findDefinition(reopened).structure!.shapeTweenTracks).toHaveLength(1);
  });
});
