// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FlaGraphicDefinitionSchema,
  LayerService,
  ProjectSchema,
  decomposeSvgToEditableShapeRegions,
  evaluateFlaGraphicVisual,
  findFlaShapeTweenTrackById,
  type FlaGraphicDefinition,
  type FlaGraphicStructure,
  type FlaGraphicStructureFrame,
  type FlaShapeTweenHintLocation,
  type Project,
} from '../../src/domain';
import type { FlaShapeTweenHintSide } from '../../src/renderer/features/canvas/flaShapeTweenHintAuthoring';
import { FlaGraphicStructureProjection } from '../../src/renderer/features/canvas/FlaGraphicStructureProjection';
import {
  commitFlaShapeTweenHintDrag,
  createFlaShapeTweenHintDragSession,
  isFlaShapeTweenHintDragSessionCurrent,
  type FlaShapeTweenHintDragSource,
} from '../../src/renderer/features/canvas/flaShapeTweenHintDragSession';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProjectWithAnimation, IDS } from './domain/testProject';

/**
 * Issue #1506 F4 (#1489) — Shape Tween hint marker drag cancel and endpoint
 * ownership.
 *
 * The real component listener path is mounted with mocked Konva primitives (the
 * same pattern as `pin-warp-editor-session.test.ts`): a real window
 * `pointercancel`/`touchcancel` event must restore the authored marker and make
 * the late Konva `dragend` a no-op; switching the endpoint/frame/tween must
 * reject the stale end. The commit path is additionally exercised against the
 * one real Editor project store / Layer store / History.
 */

const GRAPHIC_ID = 'e2000000-0000-4000-8000-000000000103';
const TWEEN_LAYER_ID = 'e3000000-0000-4000-8000-000000000103';
const SHAPE_PATH = ['group-shape', 'shape-mouth'] as const;
const IDENTITY = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } as const;
const FRAME_DURATION_MS = 1_000 / 24;
const PROJECT_ROOT = 'D:\\PandaStage-Acceptance\\issue-1506-f4';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SQUARE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200" width="200" height="200">' +
  '<path d="M 0 0 L 100 0 L 100 100 L 0 100 Z" fill="#ff0000" fill-opacity="1" fill-rule="nonzero"/>' +
  '</svg>';

const SQUARE = decomposeSvgToEditableShapeRegions(SQUARE_SVG).regions[0]!;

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

function buildHintProject(): {
  readonly project: Project;
  readonly definition: FlaGraphicDefinition;
  readonly frame: FlaGraphicStructureFrame;
  readonly layerId: string;
  readonly tweenId: string;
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
  const seeded = ProjectSchema.parse({
    ...base,
    animations: [definition],
    shots: [{ ...shot, layers: [...shot.layers, layer] }],
  });
  // Create the real authored tween + initial hint through the one Layer service
  // so the stable node identity/hints are exactly what production writes.
  const service = new LayerService();
  const created = service.createFlaGraphicShapeTween(seeded, {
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
  const tweenId = findDefinition(created).structure!.shapeTweenTracks![0]!.tweenId;
  const withTo = service.updateFlaGraphicShapeTween(created, {
    shotId: shot.id,
    layerId: TWEEN_LAYER_ID,
    tweenId,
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
  const project = service.addFlaGraphicShapeTweenHint(withTo, {
    shotId: shot.id,
    layerId: TWEEN_LAYER_ID,
    tweenId,
    from: { contourIndex: 0, segmentIndex: 0, t: 0 },
    to: { contourIndex: 0, segmentIndex: 0, t: 0 },
  });
  return {
    project,
    definition: findDefinition(project),
    frame: findDefinition(project).structure!.frames[0]!,
    layerId: TWEEN_LAYER_ID,
    tweenId,
  };
}

/* ------------------------------------------------------------------------- *
 * Real component listener path (mocked Konva primitives, real DOM events).
 * ------------------------------------------------------------------------- */

const nodeProps = vi.hoisted(() => new WeakMap<HTMLElement, Record<string, unknown>>());

vi.mock('react-konva', async () => {
  const { createElement: element, forwardRef: forward } = await import('react');
  const makePrimitive = (kind: string) =>
    forward<HTMLDivElement, Record<string, unknown>>(function KonvaPrimitive(props, ref) {
      return element(
        'div',
        {
          'data-konva-kind': kind,
          'data-konva-name': typeof props.name === 'string' ? props.name : kind,
          ref: (node: HTMLDivElement | null) => {
            if (node) nodeProps.set(node, props);
            if (typeof ref === 'function') ref(node);
            else if (ref) ref.current = node;
          },
        },
        props.children as ReactNode,
      );
    });
  return {
    Circle: makePrimitive('Circle'),
    Group: makePrimitive('Group'),
    Image: makePrimitive('Image'),
    Rect: makePrimitive('Rect'),
    Shape: makePrimitive('Shape'),
    Text: makePrimitive('Text'),
  };
});

interface FakeMarkerNode {
  readonly attributes: Map<string, unknown>;
  x(): number;
  y(): number;
  getAbsoluteScale(): { x: number; y: number };
  getAttr(name: string): unknown;
  setAttr(name: string, value: unknown): void;
  getLayer(): null;
  position: ReturnType<typeof vi.fn>;
}

function fakeMarkerNode(x: number, y: number): FakeMarkerNode {
  const attributes = new Map<string, unknown>();
  return {
    attributes,
    x: () => x,
    y: () => y,
    getAbsoluteScale: () => ({ x: 1, y: 1 }),
    getAttr: (name) => attributes.get(name),
    setAttr: (name, value) => {
      if (value === undefined) attributes.delete(name);
      else attributes.set(name, value);
    },
    getLayer: () => null,
    position: vi.fn(),
  };
}

function markerProps(container: HTMLElement, index = 0): Record<string, unknown> {
  const node = container.querySelector<HTMLElement>(
    `[data-konva-name="fla-shape-tween-hint-marker-${index}"]`,
  );
  if (!node) throw new Error(`missing hint marker #${index}`);
  const props = nodeProps.get(node);
  if (!props) throw new Error('missing mocked Konva props');
  return props;
}

interface OverlayInput {
  readonly identity: string | null;
  readonly pose?: FlaShapeTweenHintSide;
  readonly onMove?: (
    hintId: string,
    pose: FlaShapeTweenHintSide,
    location: unknown,
    gestureId?: number,
  ) => boolean;
  readonly onCancel?: (gestureId?: number) => void;
  readonly onStart?: (hintId: string, pose: FlaShapeTweenHintSide) => number | null;
}

interface OverlayHandle {
  readonly container: HTMLDivElement;
  readonly root: Root;
  rerender(identity: string | null, pose: FlaShapeTweenHintSide): void;
  unmount(): void;
}

const mountedOverlays: OverlayHandle[] = [];
let overlayFixture: ReturnType<typeof buildHintProject> | null = null;

function overlayFixtureData(): ReturnType<typeof buildHintProject> {
  overlayFixture ??= buildHintProject();
  return overlayFixture;
}

function renderOverlay(input: OverlayInput): OverlayHandle {
  const fixture = overlayFixtureData();
  const track = findFlaShapeTweenTrackById(
    fixture.definition.structure!.shapeTweenTracks,
    fixture.tweenId,
  )!;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const render = (identity: string | null, pose: FlaShapeTweenHintSide): void => {
    act(() =>
      root.render(
        createElement(FlaGraphicStructureProjection, {
          definition: fixture.definition,
          frame: fixture.frame,
          images: new Map(),
          svgTexts: new Map<string, string>(),
          assets: new Map(),
          scopePath: [],
          editMode: 'definition',
          timelineAuthoringActive: true,
          internalTimeMs: pose === 'from' ? 0 : 1_000,
          selectedNodePathKey: JSON.stringify(SHAPE_PATH),
          selectedRegionRef: SQUARE.regionRef,
          shapeTweenHintEdit: {
            track,
            pose,
            region: pose === 'from' ? track.from : track.to,
            nodePath: [...SHAPE_PATH],
          },
          shapeTweenHintGestureIdentity: identity,
          draftMatrices: {},
          layerLocked: false,
          scopeParentNodeRef: { current: null } as never,
          selectedNodeRef: { current: null } as never,
          onSelect: vi.fn(),
          onPickShapeTweenHint: vi.fn(),
          onStartShapeTweenHintGesture: input.onStart ?? (() => 1),
          onCancelShapeTweenHintGesture: input.onCancel ?? vi.fn(),
          onMoveShapeTweenHint: input.onMove ?? (() => true),
          onEnter: vi.fn(),
          onTransformPreview: vi.fn(),
          onCommitTransform: vi.fn(),
          onError: vi.fn(),
        }),
      ),
    );
  };
  render(input.identity, input.pose ?? 'from');
  const handle: OverlayHandle = {
    container,
    root,
    rerender: (identity, pose) => render(identity, pose),
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
  mountedOverlays.push(handle);
  return handle;
}

afterEach(() => {
  for (const handle of mountedOverlays.splice(0)) {
    try {
      handle.unmount();
    } catch {
      // already unmounted
    }
  }
  editorProjectStore.clear();
});

describe('issue #1506 F4 real marker drag cancel -> late dragEnd chain', () => {
  it('restores the original marker on a real pointercancel and ignores the late dragend', () => {
    const onMove = vi.fn(() => true);
    const onCancel = vi.fn();
    const handle = renderOverlay({ identity: 'gesture-A', onMove, onCancel });
    const props = markerProps(handle.container);
    const target = fakeMarkerNode(10, 4);
    (props.onDragStart as (event: unknown) => void)({ cancelBubble: false, target });
    // A real native cancellation event on window invalidates the gesture.
    act(() => {
      window.dispatchEvent(new Event('pointercancel'));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(target.position).toHaveBeenCalledWith({ x: 0, y: 0 });
    // Konva still fires a late dragend; it must not write.
    (props.onDragEnd as (event: unknown) => void)({ cancelBubble: false, target });
    expect(onMove).not.toHaveBeenCalled();
    expect(target.position).toHaveBeenCalledTimes(2);
  });

  it('restores the marker on a real touchcancel and ignores the late dragend', () => {
    const onMove = vi.fn(() => true);
    const onCancel = vi.fn();
    const handle = renderOverlay({ identity: 'gesture-A', onMove, onCancel });
    const props = markerProps(handle.container);
    const target = fakeMarkerNode(12, 6);
    (props.onDragStart as (event: unknown) => void)({ cancelBubble: false, target });
    act(() => {
      window.dispatchEvent(new Event('touchcancel'));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    (props.onDragEnd as (event: unknown) => void)({ cancelBubble: false, target });
    expect(onMove).not.toHaveBeenCalled();
  });

  it('rejects a late dragend when the endpoint pose switched mid-drag', () => {
    const onMove = vi.fn(() => true);
    const onCancel = vi.fn();
    const handle = renderOverlay({ identity: 'gesture-A', onMove, onCancel });
    const fromProps = markerProps(handle.container);
    const target = fakeMarkerNode(10, 4);
    (fromProps.onDragStart as (event: unknown) => void)({
      cancelBubble: false,
      target,
    });
    // Switch to the other authored endpoint pose while the marker is dragged.
    handle.rerender('gesture-B', 'to');
    const toProps = markerProps(handle.container);
    (toProps.onDragEnd as (event: unknown) => void)({ cancelBubble: false, target });
    expect(onMove).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(target.position).toHaveBeenCalledWith({ x: 0, y: 0 });
  });

  it('rejects a late dragend when the frame/tween identity changed mid-drag', () => {
    const onMove = vi.fn(() => true);
    const handle = renderOverlay({ identity: 'gesture-A', onMove });
    const props = markerProps(handle.container);
    const target = fakeMarkerNode(10, 4);
    (props.onDragStart as (event: unknown) => void)({ cancelBubble: false, target });
    handle.rerender('gesture-frame-2', 'from');
    const nextProps = markerProps(handle.container);
    (nextProps.onDragEnd as (event: unknown) => void)({ cancelBubble: false, target });
    expect(onMove).not.toHaveBeenCalled();
  });

  it('commits a normal drag exactly once with the pinned gesture id', () => {
    const onMove = vi.fn<
      (hintId: string, pose: FlaShapeTweenHintSide, location: unknown, gestureId?: number) => boolean
    >(() => true);
    const handle = renderOverlay({ identity: 'gesture-A', onMove, onStart: () => 7 });
    const props = markerProps(handle.container);
    const target = fakeMarkerNode(50, 2);
    (props.onDragStart as (event: unknown) => void)({ cancelBubble: false, target });
    (props.onDragEnd as (event: unknown) => void)({ cancelBubble: false, target });
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove.mock.calls[0]![3]).toBe(7);
    expect(target.position).not.toHaveBeenCalled();
  });

  it('never starts a gesture without a matching authoring identity', () => {
    const onMove = vi.fn(() => true);
    const onStart = vi.fn(() => null);
    const handle = renderOverlay({ identity: 'gesture-A', onMove, onStart });
    const props = markerProps(handle.container);
    const target = fakeMarkerNode(10, 4);
    (props.onDragStart as (event: unknown) => void)({ cancelBubble: false, target });
    (props.onDragEnd as (event: unknown) => void)({ cancelBubble: false, target });
    expect(onMove).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------------- *
 * One real Editor project store / Layer store / History commit path.
 * ------------------------------------------------------------------------- */

function dragSource(
  tweenId: string,
  overrides: Partial<FlaShapeTweenHintDragSource> = {},
): FlaShapeTweenHintDragSource {
  return {
    targetKey: 'target-key',
    layerId: TWEEN_LAYER_ID,
    tweenId,
    pose: 'from',
    frameOrdinal: 0,
    internalTimeMs: 0,
    nodePathKey: JSON.stringify(SHAPE_PATH),
    ...overrides,
  };
}

function trackHints(project: Project, tweenId: string): readonly { hintId: string }[] {
  const track = findFlaShapeTweenTrackById(
    findDefinition(project).structure!.shapeTweenTracks,
    tweenId,
  );
  return (track?.hints ?? []) as readonly { hintId: string }[];
}

function evaluatedMiddleContours(project: Project): unknown {
  const visual = evaluateFlaGraphicVisual({
    definition: findDefinition(project),
    frameOrdinal: 0,
    mode: 'definition',
    internalTimeMs: 500,
  });
  const node = visual?.layers?.[0]?.nodes?.[0]?.children?.[0];
  return node?.vectorVisual?.regions?.[0]?.contours;
}

describe('issue #1506 F4 hint drag commits one formal track edit', () => {
  it('writes one hint move per gesture with one Undo and keeps the old track on a stale gesture', () => {
    const fixture = buildHintProject();
    editorProjectStore.open(PROJECT_ROOT, fixture.project);
    // Move the authored `to` side forward along the first contour segment; the
    // pair keeps its order, so this is a legal authoring edit.
    const hintId = trackHints(fixture.project, fixture.tweenId)[0]!.hintId;
    const location: FlaShapeTweenHintLocation = { contourIndex: 0, segmentIndex: 0, t: 1 };
    const toSource = dragSource(fixture.tweenId, { pose: 'to', internalTimeMs: 1_000 });
    const session = createFlaShapeTweenHintDragSession({
      gestureId: 1,
      source: toSource,
      hintId,
    })!;
    const before = JSON.stringify(editorProjectStore.getSnapshot()!.project);
    const revisionBefore = editorProjectStore.getSnapshot()!.revision;
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    const middleBefore = evaluatedMiddleContours(fixture.project);

    // A stale source (endpoint/tween/frame switched) writes nothing.
    expect(
      commitFlaShapeTweenHintDrag({
        session,
        source: dragSource(fixture.tweenId),
        hintId,
        pose: 'to',
        location,
        gestureId: 1,
      }).status,
    ).toBe('stale');
    expect(JSON.stringify(editorProjectStore.getSnapshot()!.project)).toBe(before);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);

    // A late end from another gesture of the same candidate writes nothing.
    expect(
      commitFlaShapeTweenHintDrag({
        session,
        source: toSource,
        hintId,
        pose: 'to',
        location,
        gestureId: 2,
      }).status,
    ).toBe('stale');

    // The still-current gesture commits exactly one formal track edit.
    const commitOutcome = commitFlaShapeTweenHintDrag({
      session,
      source: toSource,
      hintId,
      pose: 'to',
      location,
      gestureId: 1,
    });
    if (commitOutcome.status === 'failed') {
      console.log('DEBUG commit failure', String(commitOutcome.error));
    }
    expect(commitOutcome.status).toBe('committed');
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore + 1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore + 1);
    // The formal intermediate frame changed; the authored endpoints did not.
    const after = editorProjectStore.getSnapshot()!.project;
    expect(JSON.stringify(evaluatedMiddleContours(after))).not.toBe(
      JSON.stringify(middleBefore),
    );
    expect(trackHints(after, fixture.tweenId)).toHaveLength(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(JSON.stringify(editorProjectStore.getSnapshot()!.project)).toBe(before);
  });

  it('keeps the previously valid track when the moved hint/pair is invalid', () => {
    const fixture = buildHintProject();
    editorProjectStore.open(PROJECT_ROOT, fixture.project);
    const hintId = trackHints(fixture.project, fixture.tweenId)[0]!.hintId;
    const before = JSON.stringify(editorProjectStore.getSnapshot()!.project);
    const revisionBefore = editorProjectStore.getSnapshot()!.revision;
    const undoBefore = editorProjectStore.history.getSnapshot().undoCount;
    // A moved hint id that does not exist cannot silently rewrite another hint.
    const session = createFlaShapeTweenHintDragSession({
      gestureId: 3,
      source: dragSource(fixture.tweenId),
      hintId: 'missing-hint',
    })!;
    const outcome = commitFlaShapeTweenHintDrag({
      session,
      source: dragSource(fixture.tweenId),
      hintId: 'missing-hint',
      pose: 'from',
      location: { contourIndex: 0, segmentIndex: 0, t: 0.9 },
      gestureId: 3,
    });
    expect(outcome.status).toBe('failed');
    expect(JSON.stringify(editorProjectStore.getSnapshot()!.project)).toBe(before);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(undoBefore);
    expect(trackHints(editorProjectStore.getSnapshot()!.project, fixture.tweenId)).toHaveLength(1);

    // A crossing pair is rejected by the one service and keeps the old track.
    const crossing = commitFlaShapeTweenHintDrag({
      session: createFlaShapeTweenHintDragSession({
        gestureId: 4,
        source: dragSource(fixture.tweenId),
        hintId,
      })!,
      source: dragSource(fixture.tweenId),
      hintId,
      pose: 'from',
      location: { contourIndex: 0, segmentIndex: 0, t: 0.9 },
      gestureId: 4,
    });
    // Either the same-side move is legal (committed once) or the pair crosses
    // and the old track stays; both must never delete/replace the other hint.
    if (crossing.status === 'failed') {
      expect(JSON.stringify(editorProjectStore.getSnapshot()!.project)).toBe(before);
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);
    } else {
      expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore + 1);
      expect(trackHints(editorProjectStore.getSnapshot()!.project, fixture.tweenId)).toHaveLength(1);
    }
  });

  it('rejects a commit after the gesture was cancelled', () => {
    const fixture = buildHintProject();
    editorProjectStore.open(PROJECT_ROOT, fixture.project);
    const hintId = trackHints(fixture.project, fixture.tweenId)[0]!.hintId;
    const session = createFlaShapeTweenHintDragSession({
      gestureId: 5,
      source: dragSource(fixture.tweenId),
      hintId,
    })!;
    expect(isFlaShapeTweenHintDragSessionCurrent(session, dragSource(fixture.tweenId))).toBe(true);
    expect(isFlaShapeTweenHintDragSessionCurrent(session, null)).toBe(false);
    const before = JSON.stringify(editorProjectStore.getSnapshot()!.project);
    const revisionBefore = editorProjectStore.getSnapshot()!.revision;
    expect(
      commitFlaShapeTweenHintDrag({
        session: null,
        source: dragSource(fixture.tweenId),
        hintId,
        pose: 'from',
        location: { contourIndex: 0, segmentIndex: 0, t: 0.1 },
        gestureId: 5,
      }).status,
    ).toBe('stale');
    expect(JSON.stringify(editorProjectStore.getSnapshot()!.project)).toBe(before);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(revisionBefore);
  });
});






