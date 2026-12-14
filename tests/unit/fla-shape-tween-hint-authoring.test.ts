import { createRef } from 'react';
import type Konva from 'konva';
import { describe, expect, it, vi } from 'vitest';
import {
  FlaGraphicDefinitionSchema,
  LayerService,
  ProjectSchema,
  decomposeSvgToEditableShapeRegions,
  evaluateFlaGraphicVisual,
  findFlaShapeTweenTrackById,
  listFlaShapeTweenHintAnchors,
  type EvaluatedFlaGraphicNode,
  type FlaEditableShapeRegion,
  type FlaGraphicDefinition,
  type FlaGraphicStructure,
  type FlaGraphicStructureFrame,
  type FlaShapeTweenHintLocation,
  type FlaShapeTweenTrack,
  type Project,
} from '../../src/domain';
import {
  getAffineMatrixScale,
  invertAffineMatrix,
} from '../../src/shared/affine-matrix';
import {
  flaShapeTweenHintLetter,
  pickFlaShapeTweenHintAnchor,
  resolveFlaShapeTweenHintDraftPair,
  resolveFlaShapeTweenHintMarkers,
  resolveFlaShapeTweenHintSide,
  resolveFlaShapeTweenHintTolerance,
  snapFlaShapeTweenHintLocation,
  withFlaShapeTweenHintDraftPick,
} from '../../src/renderer/features/canvas/flaShapeTweenHintAuthoring';
import { FlaGraphicStructureProjection } from '../../src/renderer/features/canvas/FlaGraphicStructureProjection';
import { runDesktopGraphicShapeSource } from '../../src/renderer/shell/desktopAutomationGraphicShape';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { editorProjectStore, EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { LayerStore } from '../../src/renderer/stores/layerStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { buildProjectWithAnimation, IDS } from './domain/testProject';

const GRAPHIC_ID = 'e2000000-0000-4000-8000-000000000103';
const TWEEN_LAYER_ID = 'e3000000-0000-4000-8000-000000000103';
const SHAPE_PATH = ['group-shape', 'shape-mouth'] as const;
const IDENTITY = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } as const;
const FRAME_DURATION_MS = 1_000 / 24;

const SQUARE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="200" height="200">' +
  '<path d="M 0 0 L 100 0 L 100 100 L 0 100 Z" fill="#ff0000" fill-opacity="1" fill-rule="nonzero"/>' +
  '</svg>';

const HOLE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 200" width="240" height="200">' +
  '<path d="M 40 40 L 200 40 L 200 160 L 40 160 Z M 90 90 L 90 120 L 150 120 L 150 90 Z" fill="#ff5533" fill-opacity="1" fill-rule="nonzero"/>' +
  '</svg>';

const SQUARE = decomposeSvgToEditableShapeRegions(SQUARE_SVG).regions[0]!;

function squareAnchor(): { x: number; y: number } {
  const anchor = listFlaShapeTweenHintAnchors(SQUARE).find(
    (candidate) => Math.abs(candidate.x - 100) < 1e-6 && Math.abs(candidate.y) < 1e-6,
  );
  if (!anchor) throw new Error('Square anchor (100, 0) is missing.');
  return anchor;
}

function hintTrack(overrides: Partial<FlaShapeTweenTrack> = {}): FlaShapeTweenTrack {
  return {
    tweenId: 'shape-tween-authoring',
    target: {
      nodeTrackId: 'addr:shape-mouth',
      ownerKind: 'frame',
      regionRef: SQUARE.regionRef,
      sourceFrameOrdinal: 0,
      sourceNodePath: [...SHAPE_PATH],
    },
    startTimeMs: 0,
    endTimeMs: 1_000,
    easing: 'linear',
    from: SQUARE,
    to: SQUARE,
    ...overrides,
  };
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
                    fallbackViewBox: { x: 0, y: 0, width: 200, height: 200 },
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

function findDefinition(project: Project): FlaGraphicDefinition {
  const definition = project.animations.find((candidate) => candidate.id === GRAPHIC_ID);
  if (!definition || !('kind' in definition) || definition.kind !== 'fla-graphic') {
    throw new Error('Hint Graphic definition is missing.');
  }
  return definition;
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

function evaluateShapeRegion(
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

function buildHintProject(): {
  readonly project: Project;
  readonly definition: FlaGraphicDefinition;
  readonly frame: FlaGraphicStructureFrame;
  readonly tweenId: string;
  readonly shotId: string;
  readonly layerId: string;
} {
  const base = buildProjectWithAnimation();
  const template = base.animations[0]!;
  const pathKey = JSON.stringify(SHAPE_PATH);
  const definition = FlaGraphicDefinitionSchema.parse({
    id: GRAPHIC_ID,
    kind: 'fla-graphic',
    name: 'Hint Graphic',
    source: {
      ...template.source,
      targetKind: 'graphic-symbol',
      targetName: 'HintGraphic',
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
        assetId: IDS.assetChar,
        sha256: 'b'.repeat(64),
        sourceViewport: { x: 0, y: 0, width: 200, height: 200 },
        offset: { x: 0, y: 0 },
        startMs: 0,
        durationMs: FRAME_DURATION_MS,
        createdBySequenceImport: false,
      },
    ],
    structure: shapeStructure(),
    flaGraphicSharedShapeOverrides: {
      '0': {
        [pathKey]: {
          baseViewBox: { x: 0, y: 0, width: 200, height: 200 },
          regions: [SQUARE],
          excludedRegionRefs: [],
          extractedRegions: [],
        },
      },
    },
  });
  const shot = base.shots[0]!;
  const templateLayer = shot.layers[1]!;
  const layer = {
    ...templateLayer,
    id: TWEEN_LAYER_ID,
    name: '提示点图层',
    source: { kind: 'animation' as const, animationId: definition.id },
    startTimeMs: 0,
    animationPlayback: { mode: 'once' as const, endBehavior: 'hold' as const },
    zIndex: Math.max(...shot.layers.map((candidate) => candidate.zIndex)) + 1,
  };
  const project = ProjectSchema.parse({
    ...base,
    animations: [definition],
    shots: [{ ...shot, layers: [...shot.layers, layer] }],
  });
  const service = new LayerService();
  const created = service.createFlaGraphicShapeTween(project, {
    shotId: shot.id,
    layerId: TWEEN_LAYER_ID,
    frameOrdinal: 0,
    nodePath: [...SHAPE_PATH],
    regionRef: SQUARE.regionRef,
    mode: 'definition',
    svgText: SQUARE_SVG,
    startTimeMs: 0,
    durationMs: 1_000,
  });
  const withTo = service.updateFlaGraphicShapeTween(created, {
    shotId: shot.id,
    layerId: TWEEN_LAYER_ID,
    tweenId: findDefinition(created).structure!.shapeTweenTracks![0]!.tweenId,
    pose: 'to',
    region: {
      ...SQUARE,
      contours: [
        {
          closed: true,
          commands: [
            { type: 'M', x: 0, y: 0 },
            { type: 'L', x: 200, y: 0 },
            { type: 'L', x: 100, y: 180 },
            { type: 'Z' },
          ],
        },
      ],
    },
  });
  const tweenId = findDefinition(withTo).structure!.shapeTweenTracks![0]!.tweenId;
  return {
    project: withTo,
    definition: findDefinition(withTo),
    frame: findDefinition(withTo).structure!.frames[0]!,
    tweenId,
    shotId: shot.id,
    layerId: TWEEN_LAYER_ID,
  };
}

describe('canvas Shape Tween hint authoring helpers (#1489)', () => {
  it('converts a screen-pixel tolerance through scale and mirror and picks the right vertex', () => {
    const anchor = squareAnchor();
    expect(resolveFlaShapeTweenHintTolerance(2, 2, 10)).toBe(5);
    expect(resolveFlaShapeTweenHintTolerance(-2, 2, 10)).toBe(5);
    expect(resolveFlaShapeTweenHintTolerance(0, 0, 10)).toBeNull();

    // Simulate a mirrored + 2x scaled node: screen point = matrix * local point.
    const mirrored = { a: -2, b: 0, c: 0, d: 2, tx: 500, ty: 0 };
    const inverse = invertAffineMatrix(mirrored)!;
    const screenPoint = { x: mirrored.a * anchor.x + mirrored.tx, y: 6 };
    const localPoint = {
      x: inverse.a * screenPoint.x + inverse.c * screenPoint.y + inverse.tx,
      y: inverse.b * screenPoint.x + inverse.d * screenPoint.y + inverse.ty,
    };
    const scale = getAffineMatrixScale(mirrored);
    const tolerance = resolveFlaShapeTweenHintTolerance(scale.scaleX, scale.scaleY, 10)!;
    const picked = pickFlaShapeTweenHintAnchor(SQUARE, localPoint, tolerance);
    expect(picked).not.toBeNull();
    expect(picked!.x).toBeCloseTo(anchor.x, 6);
    expect(picked!.y).toBeCloseTo(anchor.y, 6);
    expect(picked!.contourIndex).toBe(0);

    // A scaled 1:1 node: zoomed-out tolerance is larger in local units.
    const zoomedOut = resolveFlaShapeTweenHintTolerance(0.25, 0.25, 10)!;
    expect(zoomedOut).toBe(40);
    expect(pickFlaShapeTweenHintAnchor(SQUARE, { x: 120, y: 0 }, zoomedOut)).not.toBeNull();
    // Outside the tolerance no pick is produced.
    expect(pickFlaShapeTweenHintAnchor(SQUARE, { x: 130, y: 0 }, 5)).toBeNull();
  });

  it('falls back to a coarse contour sample with refined segment t for drag placement', () => {
    const snapped = snapFlaShapeTweenHintLocation(SQUARE, { x: 50, y: 2 }, 4);
    expect(snapped).not.toBeNull();
    expect(snapped!.contourIndex).toBe(0);
    expect(snapped!.t).toBeGreaterThan(0.2);
    expect(snapped!.t).toBeLessThan(0.8);
    expect(snapped!.y).toBeCloseTo(0, 3);
    // Far from any contour -> null so the caller can revert the marker.
    expect(snapFlaShapeTweenHintLocation(SQUARE, { x: 50, y: 60 }, 4)).toBeNull();
  });

  it('picks anchors on a multi-contour hole region', () => {
    const hole = decomposeSvgToEditableShapeRegions(HOLE_SVG).regions[0]!;
    expect(hole.contours.length).toBe(2);
    const picked = pickFlaShapeTweenHintAnchor(hole, { x: 90, y: 90 }, 6);
    expect(picked).not.toBeNull();
    expect(picked!.contourIndex).toBe(1);
    expect(picked!.x).toBeCloseTo(90, 6);
    expect(picked!.y).toBeCloseTo(90, 6);
  });

  it('keeps an unpaired draft transient and resolves only a complete pair', () => {
    const from = { contourIndex: 0, segmentIndex: 0, t: 0.25 };
    const to = { contourIndex: 0, segmentIndex: 2, t: 0.5 };
    const oneSide = withFlaShapeTweenHintDraftPick(null, 'from', from);
    expect(resolveFlaShapeTweenHintDraftPair(oneSide)).toBeNull();
    const complete = withFlaShapeTweenHintDraftPick(oneSide, 'to', to);
    expect(resolveFlaShapeTweenHintDraftPair(complete)).toEqual({ from, to });
    // Re-picking the same side replaces it instead of completing a pair.
    const replaced = withFlaShapeTweenHintDraftPick(complete, 'from', to);
    expect(replaced.from).toEqual(to);
    expect(replaced.to).toEqual(to);
  });

  it('resolves the editable endpoint pose and lists ordered marker markers', () => {
    const track = hintTrack({
      hints: [
        { hintId: 'hint-a', from: { contourIndex: 0, segmentIndex: 0, t: 0 }, to: { contourIndex: 0, segmentIndex: 0, t: 0 } },
        { hintId: 'hint-b', from: { contourIndex: 0, segmentIndex: 1, t: 0 }, to: { contourIndex: 0, segmentIndex: 1, t: 0 } },
      ],
    });
    expect(resolveFlaShapeTweenHintSide(track, 0)).toBe('from');
    expect(resolveFlaShapeTweenHintSide(track, 1_000)).toBe('to');
    expect(resolveFlaShapeTweenHintSide(track, 500)).toBeNull();
    const markers = resolveFlaShapeTweenHintMarkers(SQUARE, track, 'from');
    expect(markers.map((marker) => marker.letter)).toEqual(['a', 'b']);
    expect(markers.map((marker) => marker.hintId)).toEqual(['hint-a', 'hint-b']);
    expect(flaShapeTweenHintLetter(26)).toBe('aa');
  });
});

/** Recursively collects rendered React elements from a component tree. */
function collectElements(node: unknown, collected: { props: Record<string, unknown> }[] = []) {
  if (!node || typeof node !== 'object') return collected;
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, collected);
    return collected;
  }
  const element = node as { props?: Record<string, unknown> };
  if (!element.props) return collected;
  collected.push({ props: element.props });
  collectElements(element.props.children, collected);
  return collected;
}

function elementNames(elements: readonly { props: Record<string, unknown> }[]): string[] {
  return elements
    .map((element) => element.props.name)
    .filter((name): name is string => typeof name === 'string');
}

describe('canvas hint overlay wiring (#1489)', () => {
  it('renders anchors, hint markers and a draft marker for the selected endpoint pose and calls the gesture callbacks', () => {
    const fixture = buildHintProject();
    const track = findFlaShapeTweenTrackById(
      fixture.definition.structure!.shapeTweenTracks,
      fixture.tweenId,
    )!;
    const withHints: FlaShapeTweenTrack = {
      ...track,
      hints: [
        {
          hintId: 'hint-a',
          from: { contourIndex: 0, segmentIndex: 0, t: 0 },
          to: { contourIndex: 0, segmentIndex: 0, t: 0 },
        },
      ],
    };
    const pickCalls: unknown[][] = [];
    const onPick = (...args: unknown[]): void => {
      pickCalls.push(args);
    };
    const moveCalls: unknown[][] = [];
    let moveResult = true;
    const onMove = (...args: unknown[]): boolean => {
      moveCalls.push(args);
      return moveResult;
    };
    const props = {
      definition: fixture.definition,
      frame: fixture.frame,
      images: new Map(),
      svgTexts: new Map<string, string>(),
      assets: new Map(),
      scopePath: [],
      editMode: 'definition' as const,
      timelineAuthoringActive: true,
      internalTimeMs: 0,
      selectedNodePathKey: JSON.stringify(SHAPE_PATH),
      selectedRegionRef: SQUARE.regionRef,
      vertexEditActive: false,
      selectedVertexTarget: null,
      shapeTweenHintEdit: {
        track: withHints,
        pose: 'from' as const,
        region: withHints.from,
        nodePath: [...SHAPE_PATH],
      },
      shapeTweenHintDraft: { from: { contourIndex: 0, segmentIndex: 0, t: 0.5 } },
      shapeTweenHintGestureIdentity: 'hint-gesture-identity',
      draftMatrices: {},
      layerLocked: false,
      scopeParentNodeRef: createRef<Konva.Group | null>(),
      selectedNodeRef: createRef<Konva.Group | null>(),
      onSelect: vi.fn(),
      onSelectRegion: vi.fn(),
      onSelectVertex: vi.fn(),
      onMoveVertex: vi.fn(),
      onPickShapeTweenHint: onPick,
      onStartShapeTweenHintGesture: () => 1,
      onMoveShapeTweenHint: onMove,
      onEnter: vi.fn(),
      onTransformPreview: vi.fn(),
      onCommitTransform: vi.fn(),
      onError: vi.fn(),
    };
    const elements = collectElements(FlaGraphicStructureProjection(props));
    const names = elementNames(elements);
    expect(names).toContain('fla-shape-tween-hint-overlay');
    expect(names).toContain('fla-shape-tween-hint-draft');
    expect(names.some((name) => name.startsWith('fla-shape-tween-hint-anchor-'))).toBe(true);
    expect(names).toContain('fla-shape-tween-hint-marker-0');

    // Clicking the shape surface snaps to the nearest contour anchor and
    // commits one draft side through the callback.
    const surfaceElement = elements.find(
      (element) => element.props.name === 'fla-shape-tween-hint-surface',
    )!;
    const baseBounds = withHints.from.bounds;
    const firstAnchor = listFlaShapeTweenHintAnchors(withHints.from)[0]!;
    (surfaceElement.props.onClick as (event: unknown) => void)({
      cancelBubble: false,
      target: {
        getRelativePointerPosition: () => ({
          x: firstAnchor.x - baseBounds.x,
          y: firstAnchor.y - baseBounds.y,
        }),
        getAbsoluteScale: () => ({ x: 1, y: 1 }),
      },
    });
    expect(pickCalls).toHaveLength(1);
    const [pose, location] = pickCalls[0]!;
    expect(pose).toBe('from');
    expect(location).toEqual(
      expect.objectContaining({ contourIndex: 0, segmentIndex: expect.any(Number) }),
    );

    // A successful marker drag writes once with the snapped endpoint location.
    const markerElement = elements.find(
      (element) => element.props.name === 'fla-shape-tween-hint-marker-0',
    )!;
    const position = vi.fn();
    const attributes = new Map<string, unknown>();
    const dragTarget = {
      x: () => 10,
      y: () => 4,
      getAbsoluteScale: () => ({ x: 1, y: 1 }),
      getAttr: (name: string) => attributes.get(name),
      setAttr: (name: string, value: unknown) => {
        if (value === undefined) attributes.delete(name);
        else attributes.set(name, value);
      },
      getLayer: () => null,
      position,
    };
    // A real gesture starts first: the marker pins its drag session.
    (markerElement.props.onDragStart as (event: unknown) => void)({
      cancelBubble: false,
      target: dragTarget,
    });
    (markerElement.props.onDragEnd as (event: unknown) => void)({
      cancelBubble: false,
      target: dragTarget,
    });
    expect(moveCalls).toHaveLength(1);
    const [hintId, movePose, moveLocation] = moveCalls[0]!;
    expect(hintId).toBe('hint-a');
    expect(movePose).toBe('from');
    expect(moveLocation).toEqual(
      expect.objectContaining({ contourIndex: 0, segmentIndex: 0 }),
    );
    expect(moveCalls[0]![3]).toBe(1);
    expect(position).not.toHaveBeenCalled();

    // A rejected drag (invalid pair / service error) reverts the marker.
    moveResult = false;
    (markerElement.props.onDragStart as (event: unknown) => void)({
      cancelBubble: false,
      target: dragTarget,
    });
    (markerElement.props.onDragEnd as (event: unknown) => void)({
      cancelBubble: false,
      target: dragTarget,
    });
    expect(position).toHaveBeenCalledTimes(1);
  });

  it('renders the overlay only for the resolved endpoint authoring candidate', () => {
    const fixture = buildHintProject();
    const track = findFlaShapeTweenTrackById(
      fixture.definition.structure!.shapeTweenTracks,
      fixture.tweenId,
    )!;
    const baseProps = {
      definition: fixture.definition,
      frame: fixture.frame,
      images: new Map(),
      svgTexts: new Map<string, string>(),
      assets: new Map(),
      scopePath: [],
      editMode: 'definition' as const,
      timelineAuthoringActive: true,
      selectedNodePathKey: JSON.stringify(SHAPE_PATH),
      selectedRegionRef: SQUARE.regionRef,
      draftMatrices: {},
      layerLocked: false,
      scopeParentNodeRef: createRef<Konva.Group | null>(),
      selectedNodeRef: createRef<Konva.Group | null>(),
      onSelect: vi.fn(),
      onEnter: vi.fn(),
      onTransformPreview: vi.fn(),
      onCommitTransform: vi.fn(),
      onError: vi.fn(),
    };
    // CanvasStage resolves `shapeTweenHintEdit` to null mid-tween, so no
    // overlay and thus no gesture can rewrite an endpoint from an in-between
    // frame.
    const midTween = collectElements(
      FlaGraphicStructureProjection({
        ...baseProps,
        internalTimeMs: 500,
        shapeTweenHintEdit: null,
      }),
    );
    const endpoint = collectElements(
      FlaGraphicStructureProjection({
        ...baseProps,
        internalTimeMs: 0,
        shapeTweenHintEdit: {
          track,
          pose: 'from',
          region: track.from,
          nodePath: [...SHAPE_PATH],
        },
      }),
    );
    expect(elementNames(midTween)).not.toContain('fla-shape-tween-hint-overlay');
    expect(elementNames(endpoint)).toContain('fla-shape-tween-hint-overlay');
    expect(resolveFlaShapeTweenHintSide(track, 0)).toBe('from');
    expect(resolveFlaShapeTweenHintSide(track, 500)).toBeNull();
    expect(resolveFlaShapeTweenHintSide(track, 1_000)).toBe('to');
  });
});

describe('canvas hint authoring session state (#1489)', () => {
  it('toggles hint authoring without creating a project revision and never coexists with vertex dragging', () => {
    const editorStore = new EditorProjectStore();
    const fixture = buildHintProject();
    editorStore.open('C:\\dummy\\hint-toggle', fixture.project);
    const revision = editorStore.getSnapshot()!.revision;
    selectionStore.setFlaShapeTweenHintEditActive(true);
    expect(selectionStore.isFlaShapeTweenHintEditActive()).toBe(true);
    // Toggling is renderer session state only.
    expect(editorStore.getSnapshot()!.revision).toBe(revision);
    // Vertex dragging takes over and cancels hint mode.
    selectionStore.setFlaShapeVertexEditActive(true);
    expect(selectionStore.isFlaShapeVertexEditActive()).toBe(true);
    expect(selectionStore.isFlaShapeTweenHintEditActive()).toBe(false);
    selectionStore.setFlaShapeTweenHintEditActive(true);
    expect(selectionStore.isFlaShapeVertexEditActive()).toBe(false);
    expect(selectionStore.isFlaShapeTweenHintEditActive()).toBe(true);
    // Leaving the shared definition scope cancels the transient mode.
    selectionStore.setStructuredEditScope({
      targetKey: 'session-target',
      editMode: 'definition',
      frameOrdinal: 0,
      path: [],
    });
    expect(selectionStore.isFlaShapeTweenHintEditActive()).toBe(true);
    selectionStore.setStructuredEditScope(null);
    expect(selectionStore.isFlaShapeTweenHintEditActive()).toBe(false);
  });
});

describe('canvas hint gesture commits through the one Project store (#1489)', () => {
  it('commits one hint pair per completed gesture with one Undo entry and no write for rejected pairs', () => {
    const fixture = buildHintProject();
    const editorStore = new EditorProjectStore();
    editorStore.open('C:\\dummy\\hint-project', fixture.project);
    const layerStore = new LayerStore(
      editorStore,
      { getCurrentShotId: () => fixture.shotId },
      new LayerService(),
    );
    const draftFrom = { contourIndex: 0, segmentIndex: 0, t: 0.25 };
    const draftTo = { contourIndex: 0, segmentIndex: 0, t: 0.5 };
    const oneSide = withFlaShapeTweenHintDraftPick(null, 'from', draftFrom);
    expect(resolveFlaShapeTweenHintDraftPair(oneSide)).toBeNull();
    const pair = resolveFlaShapeTweenHintDraftPair(
      withFlaShapeTweenHintDraftPick(oneSide, 'to', draftTo),
    )!;
    const revisionBefore = editorStore.getSnapshot()!.revision;
    layerStore.addFlaGraphicShapeTweenHint({
      layerId: fixture.layerId,
      tweenId: fixture.tweenId,
      from: pair.from,
      to: pair.to,
    });
    const afterAdd = findDefinition(editorStore.getSnapshot()!.project).structure!
      .shapeTweenTracks![0]!;
    expect(afterAdd.hints).toHaveLength(1);
    expect(editorStore.getSnapshot()!.revision).toBeGreaterThan(revisionBefore);
    expect(editorStore.undo()).toBe(true);
    expect(
      findDefinition(editorStore.getSnapshot()!.project).structure!.shapeTweenTracks![0]!
        .hints,
    ).toBeUndefined();

    // A rejected (crossing) pair never mutates the Project or revisions.
    layerStore.addFlaGraphicShapeTweenHint({
      layerId: fixture.layerId,
      tweenId: fixture.tweenId,
      from: { contourIndex: 0, segmentIndex: 0, t: 0.25 },
      to: { contourIndex: 0, segmentIndex: 0, t: 0.75 },
    });
    expect(
      findDefinition(editorStore.getSnapshot()!.project).structure!.shapeTweenTracks![0]!.hints,
    ).toHaveLength(1);
    const revisionBeforeReject = editorStore.getSnapshot()!.revision;
    expect(() =>
      layerStore.addFlaGraphicShapeTweenHint({
        layerId: fixture.layerId,
        tweenId: fixture.tweenId,
        from: { contourIndex: 0, segmentIndex: 0, t: 0.5 },
        to: { contourIndex: 0, segmentIndex: 0, t: 0.2 },
      }),
    ).toThrow(/顺序交叉/u);
    expect(editorStore.getSnapshot()!.revision).toBe(revisionBeforeReject);
    expect(
      findDefinition(editorStore.getSnapshot()!.project).structure!.shapeTweenTracks![0]!.hints,
    ).toHaveLength(1);
  });

  it('changes the formal intermediate frame from canvas picks and drags on both endpoint markers without touching the endpoints', () => {
    const fixture = buildHintProject();
    const editorStore = new EditorProjectStore();
    editorStore.open('C:\\dummy\\hint-gesture', fixture.project);
    const layerStore = new LayerStore(
      editorStore,
      { getCurrentShotId: () => fixture.shotId },
      new LayerService(),
    );
    const track = findFlaShapeTweenTrackById(
      fixture.definition.structure!.shapeTweenTracks,
      fixture.tweenId,
    )!;
    const fromRegion = track.from;
    const toRegion = track.to;
    const beforeMiddle = evaluateShapeRegion(fixture.project, fixture.layerId, 500)!;

    // Simulated canvas picks: one vertex on the from pose, one on the to pose.
    const fromPick = pickFlaShapeTweenHintAnchor(fromRegion, { x: 100, y: 0 }, 5)!;
    const toPick = pickFlaShapeTweenHintAnchor(toRegion, { x: 200, y: 0 }, 5)!;
    expect(fromPick).not.toBeNull();
    expect(toPick).not.toBeNull();
    // Drafting alone never writes the Project.
    const revisionBeforeDraft = editorStore.getSnapshot()!.revision;
    const draft = withFlaShapeTweenHintDraftPick(
      withFlaShapeTweenHintDraftPick(null, 'from', fromPick),
      'to',
      toPick,
    );
    expect(editorStore.getSnapshot()!.revision).toBe(revisionBeforeDraft);
    const pair = resolveFlaShapeTweenHintDraftPair(draft)!;
    layerStore.addFlaGraphicShapeTweenHint({
      layerId: fixture.layerId,
      tweenId: fixture.tweenId,
      from: pair.from,
      to: pair.to,
    });
    const afterPick = editorStore.getSnapshot()!.project;
    const hintedTrack = findDefinition(afterPick).structure!.shapeTweenTracks![0]!;
    expect(hintedTrack.hints).toHaveLength(1);
    const hintedMiddle = evaluateShapeRegion(afterPick, fixture.layerId, 500)!;
    expect(JSON.stringify(hintedMiddle.contours)).not.toBe(
      JSON.stringify(beforeMiddle.contours),
    );
    // Authored endpoints stay exact while hints are present.
    expect(evaluateShapeRegion(afterPick, fixture.layerId, 0)!.contours).toEqual(
      hintedTrack.from.contours,
    );
    expect(evaluateShapeRegion(afterPick, fixture.layerId, 1_000)!.contours).toEqual(
      hintedTrack.to.contours,
    );

    // Drag both endpoint markers: each release is exactly one formal write.
    const hintId = hintedTrack.hints![0]!.hintId;
    const revisionBeforeDrag = editorStore.getSnapshot()!.revision;
    layerStore.updateFlaGraphicShapeTweenHint({
      layerId: fixture.layerId,
      tweenId: fixture.tweenId,
      hintId,
      from: { contourIndex: 0, segmentIndex: 0, t: 0 } satisfies FlaShapeTweenHintLocation,
    });
    expect(editorStore.getSnapshot()!.revision).toBe(revisionBeforeDrag + 1);
    layerStore.updateFlaGraphicShapeTweenHint({
      layerId: fixture.layerId,
      tweenId: fixture.tweenId,
      hintId,
      to: { contourIndex: 0, segmentIndex: 0, t: 0 } satisfies FlaShapeTweenHintLocation,
    });
    const dragged = editorStore.getSnapshot()!.project;
    const draggedTrack = findDefinition(dragged).structure!.shapeTweenTracks![0]!;
    expect(draggedTrack.hints![0]!.from).toEqual({
      contourIndex: 0,
      segmentIndex: 0,
      t: 0,
    });
    expect(draggedTrack.hints![0]!.to).toEqual({
      contourIndex: 0,
      segmentIndex: 0,
      t: 0,
    });
    expect(JSON.stringify(evaluateShapeRegion(dragged, fixture.layerId, 500)!.contours)).not.toBe(
      JSON.stringify(hintedMiddle.contours),
    );
    expect(evaluateShapeRegion(dragged, fixture.layerId, 0)!.contours).toEqual(
      draggedTrack.from.contours,
    );
    expect(evaluateShapeRegion(dragged, fixture.layerId, 1_000)!.contours).toEqual(
      draggedTrack.to.contours,
    );
  });
});


it('authors prepared regions and Shape Tween timing through the formal desktop contract', () => {
  const fixture = buildHintProject();
  editorProjectStore.open('D:/verify/graphic-shape.pandastage', fixture.project);
  const sessionId = '20900000-0000-4000-8000-000000000001';
  const session = { sessionId, projectId: fixture.project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
  const address = { shotId: fixture.shotId, layerId: fixture.layerId, animationId: GRAPHIC_ID, frameOrdinal: 0, nodePath: [...SHAPE_PATH] };
  const run = (command: unknown) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: sessionId, sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000, command,
  }), () => false);
  const author = (edit: unknown) => run({ name: 'graphic.shape.edit', session, ...address,
    expectedRevision: editorProjectStore.getSnapshot()!.revision, edit });
  const query = (scope: 'instance' | 'definition') => run({ name: 'query', target: { kind: 'graphic-shape-state', ...address, scope } });
  try {
    const before = editorProjectStore.getSnapshot()!;
    expect(query('definition')).toMatchObject({ ok: true, data: { geometryStatus: 'authored',
      items: [expect.objectContaining({ regionRef: SQUARE.regionRef })], tweens: [{ tweenId: fixture.tweenId, endTimeMs: 1000 }] } });
    const fill = { kind: 'fill', scope: 'definition', regionRef: SQUARE.regionRef, color: '#234567' };
    expect(author(fill)).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(author({ ...fill, internalTimeMs: 500 })).toMatchObject({ ok: false, code: 'COMMAND_FAILED' });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(author({ ...fill, internalTimeMs: 0 })).toMatchObject({ ok: true, data: { changed: true } });
    const current = editorProjectStore.getSnapshot()!.project;
    const track = findDefinition(current).structure?.shapeTweenTracks?.[0];
    expect(track?.from.fill).toMatchObject({ color: '#234567' });
    expect(track?.to.fill).toEqual(findDefinition(before.project).structure?.shapeTweenTracks?.[0]?.to.fill);
    expect(author({ ...fill, scope: 'instance', color: '#dd8844' })).toMatchObject({ ok: true, data: { changed: true } });
    expect(query('instance')).toMatchObject({ ok: true, data: { items: [{ color: '#DD8844' }] } });
    expect(query('definition')).toMatchObject({ ok: true, data: { items: [{ color: '#234567' }] } });
    expect(author({ kind: 'tween.update', scope: 'definition', tweenId: fixture.tweenId, endTimeMs: 1500, easing: 'ease' }))
      .toMatchObject({ ok: true, data: { tweens: [{ tweenId: fixture.tweenId, endTimeMs: 1500, easing: 'ease' }] } });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(3);
    expect(editorProjectStore.undo()).toBe(true);
    expect(query('definition')).toMatchObject({ ok: true, data: { tweens: [{ endTimeMs: 1000 }] } });
  } finally { editorProjectStore.clear(); }
});

it('previews a verified project SVG without edits, then authors only its selected instance', async () => {
  const f = buildHintProject();
  const project = ProjectSchema.parse({
    ...f.project,
    animations: [{ ...f.definition, flaGraphicSharedShapeOverrides: undefined, structure: shapeStructure() }],
    assets: f.project.assets.map(asset => asset.id === IDS.assetChar ? { ...asset, mimeType: 'image/svg+xml' } : asset),
  });
  const root = 'D:/verify/source-shape.pandastage';
  editorProjectStore.open(root, project);
  const sessionId = '20900000-0000-4000-8000-000000000001';
  const address = { shotId: f.shotId, layerId: f.layerId, animationId: GRAPHIC_ID, frameOrdinal: 0, nodePath: [...SHAPE_PATH] };
  const request = (command: unknown) => DesktopAutomationRendererRequestSchema.parse({
    requestId: sessionId, sessionId, appVersion: '0.1.0', deadlineMs: Date.now() + 5000, command,
  });
  const bytes = new TextEncoder().encode(SQUARE_SVG);
  const response = { ok: true, status: 'ready', assetId: IDS.assetChar, mimeType: 'image/svg+xml',
    byteLength: bytes.length, bytes, width: 200, height: 200 } as const;
  const read = vi.fn().mockResolvedValue(response);
  try {
    const before = editorProjectStore.getSnapshot()!;
    const query = request({ name: 'query', target: { kind: 'graphic-shape-state', ...address, scope: 'instance', fromSource: true } });
    if (query.command.name !== 'query' || query.command.target.kind !== 'graphic-shape-state') throw new Error('Bad query fixture');
    expect(await runDesktopGraphicShapeSource(query, query.command.target, { readCanvasImage: read })).toMatchObject({
      ok: true, data: { geometryStatus: 'source-drawing', revision: before.revision, items: [{ regionRef: SQUARE.regionRef, color: '#FF0000' }] },
    });
    expect(read).toHaveBeenCalledWith({ projectRoot: root, assetId: IDS.assetChar, sha256: project.assets.find(asset => asset.id === IDS.assetChar)!.sha256 });
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    const cmd = request({ name: 'graphic.shape.edit', ...address, expectedRevision: before.revision,
      session: { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! },
      edit: { kind: 'fill', scope: 'instance', regionRef: SQUARE.regionRef, color: '#123abc' } });
    if (cmd.command.name !== 'graphic.shape.edit') throw new Error('Bad edit fixture');
    const commit = vi.fn((svg?: string) => executeDesktopAutomation(cmd, () => false, undefined, svg));
    expect(await runDesktopGraphicShapeSource(cmd, cmd.command, { readCanvasImage: read }, commit, () => false))
      .toMatchObject({ ok: false, code: 'UNAVAILABLE' });
    expect(commit).not.toHaveBeenCalled();
    expect(editorProjectStore.getSnapshot()).toBe(before);
    expect(await runDesktopGraphicShapeSource(cmd, cmd.command, { readCanvasImage: read }, commit, () => true))
      .toMatchObject({ ok: true, data: { changed: true, geometryStatus: 'authored', items: [{ color: '#123ABC' }] } });
    expect(evaluateShapeRegion(editorProjectStore.getSnapshot()!.project, f.layerId, 0)?.fill).toMatchObject({ color: '#123ABC' });
    expect(findDefinition(editorProjectStore.getSnapshot()!.project).flaGraphicSharedShapeOverrides).toBeUndefined();
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(evaluateShapeRegion(editorProjectStore.getSnapshot()!.project, f.layerId, 0)).toBeNull();
    expect(await runDesktopGraphicShapeSource(query, query.command.target, { readCanvasImage: async () => {
      editorProjectStore.editProject(value => ({ ...value, name: 'Concurrent edit' }));
      return response;
    } })).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
  } finally { editorProjectStore.clear(); }
});
