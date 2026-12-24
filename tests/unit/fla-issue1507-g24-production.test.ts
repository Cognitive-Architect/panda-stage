// @vitest-environment happy-dom
import { act, createElement, type ComponentType, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectSchema,
  type Project,
} from '../../src/domain';
import {
  CanvasStage,
  type CanvasStageProps,
} from '../../src/renderer/features/canvas/CanvasStage';
import { FlaGraphicInternalTimelineBar } from '../../src/renderer/features/timeline/FlaGraphicInternalTimelineBar';
import {
  timelineUiStore,
  type FlaGraphicInternalTimelineContext,
} from '../../src/renderer/features/timeline/timelineUiStore';
import {
  createFlaGraphicEditGestureSession,
  isFlaGraphicGestureEventOwner,
  resolveFlaGraphicEditTarget,
  resolveFlaGraphicGestureCommit,
  resolveFlaGraphicGestureOwnership,
  type FlaGraphicEditTarget,
} from '../../src/renderer/features/canvas/flaGraphicEditScope';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { layerStore } from '../../src/renderer/stores/layerStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import {
  PROJECT_ROOT,
  buildHeldNativeProject,
  buildThreeFrameNativeProject,
  definitionOf,
  identity,
} from '../helpers/nativeFrameTargetFixtures';
import { placeGraphicLayer } from '../helpers/nativeGraphicProject';

/**
 * Issue #1507 G2 + G4 — real CanvasStage production linkage.
 *
 * The actual `CanvasStage` is mounted together with the real stores, the real
 * Definition/Layer services, the real History and the real internal-timeline
 * bar. Only the Konva rendering substrate (no 2D canvas exists in happy-dom)
 * and the Electron-backed image reader are replaced by faithful fakes, so the
 * production effects and event handlers themselves are what is exercised — no
 * recovery/commit helper is called by hand.
 *
 * G2: a copied / blanked / exposure-adjusted Definition must keep the stable
 * edit session, the authoritative frame and the legal internal time.
 * G4: a real normal-node drag/transform gesture must be cancelled (native
 * cancel or context switch) without any Project/dirty/Revision/History write,
 * and a late move/end from the cancelled gesture must never claim the session.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The viewport only sizes the canvas substrate; the substrate is fake here, so
// a silent ResizeObserver avoids feeding setState on every happy-dom layout.
class SilentResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver =
  SilentResizeObserver;

/* ------------------------------------------------------------------------- *
 * Konva substrate mock: real component tree + Konva-like fake nodes so the
 * production ref / absolute-transform / stopDrag / stopTransform code paths
 * execute without a real canvas.
 * ------------------------------------------------------------------------- */

vi.mock('react-konva', async () => {
  const React = await import('react');
  const Konva = (await import('konva')).default;

  const parentContext = React.createContext<unknown>(null);

  const matrixMultiply = (left: number[], right: number[]): number[] => {
    const [a1, b1, c1, d1, e1, f1] = left;
    const [a2, b2, c2, d2, e2, f2] = right;
    return [
      a1! * a2! + c1! * b2!,
      b1! * a2! + d1! * b2!,
      a1! * c2! + c1! * d2!,
      b1! * c2! + d1! * d2!,
      a1! * e2! + c1! * f2! + e1!,
      b1! * e2! + d1! * f2! + f1!,
    ];
  };
  const identityMatrix = [1, 0, 0, 1, 0, 0];
  const localMatrix = (attrs: Record<string, number>): number[] => {
    const transform = new Konva.Transform();
    transform.translate(attrs.x ?? 0, attrs.y ?? 0);
    transform.rotate(((attrs.rotation ?? 0) * Math.PI) / 180);
    transform.skew(attrs.skewX ?? 0, attrs.skewY ?? 0);
    transform.scale(attrs.scaleX ?? 1, attrs.scaleY ?? 1);
    return transform.getMatrix();
  };

  type FakeNode = Record<string, unknown> & {
    __kind: string;
    __parent: FakeNode | null;
    __attrs: Record<string, number>;
    __props: Record<string, unknown>;
    __dragging: boolean;
  };

  const createNode = (kind: string, props: Record<string, unknown>): FakeNode => {
    const node = {
      __kind: kind,
      __parent: null as FakeNode | null,
      __attrs: {} as Record<string, number>,
      __props: props,
      __dragging: false,
      __pixelRatio: 1,
    } as unknown as FakeNode;
    const readAttrs = (): Record<string, number> => node.__attrs;
    const numberGetter = (key: string, fallback: number) =>
      function getter(value?: number): number {
        if (value === undefined) return readAttrs()[key] ?? fallback;
        readAttrs()[key] = value;
        return value;
      };
    Object.assign(node, {
      getAttr: (name: string) =>
        (readAttrs() as unknown as Record<string, unknown>)[name],
      setAttr: (name: string, value: unknown) => {
        const attrs = readAttrs() as unknown as Record<string, unknown>;
        if (value === undefined) delete attrs[name];
        else attrs[name] = value;
        return node;
      },
      setAttrs: (attrs: Record<string, unknown>) => {
        Object.assign(readAttrs() as unknown as Record<string, unknown>, attrs);
        return node;
      },
      position: (point: { x: number; y: number }) => {
        readAttrs().x = point.x;
        readAttrs().y = point.y;
        return node;
      },
      x: numberGetter('x', 0),
      y: numberGetter('y', 0),
      rotation: numberGetter('rotation', 0),
      scaleX: numberGetter('scaleX', 1),
      scaleY: numberGetter('scaleY', 1),
      skewX: numberGetter('skewX', 0),
      skewY: numberGetter('skewY', 0),
      getAbsoluteScale() {
        const matrix = this.getAbsoluteTransform().getMatrix();
        return { x: Math.abs(matrix[0]!), y: Math.abs(matrix[3]!) };
      },
      getAbsoluteTransform() {
        const local = localMatrix(readAttrs());
        const parent = node.__parent as
          | (FakeNode & {
              getAbsoluteTransform(): { getMatrix(): number[] };
            })
          | null;
        const parentMatrix = parent
          ? parent.getAbsoluteTransform().getMatrix()
          : identityMatrix;
        return { getMatrix: () => matrixMultiply(parentMatrix, local) };
      },
      getLayer: () => ({ batchDraw: () => undefined, drawHit: () => undefined }),
      getCanvas: () => ({
        getPixelRatio: () => node.__pixelRatio as number,
        setPixelRatio: (ratio: number) => {
          node.__pixelRatio = ratio;
        },
      }),
      clearCache: () => undefined,
      cache: () => undefined,
      batchDraw: () => undefined,
      drawHit: () => undefined,
      isDragging: () => node.__dragging,
      stopDrag() {
        node.__dragging = false;
        const onDragEnd = node.__props.onDragEnd as
          | ((event: unknown) => void)
          | undefined;
        onDragEnd?.({ cancelBubble: false, target: node });
      },
      nodes: () => [],
      stopTransform: () => undefined,
      getStage: () => null,
      destroy: () => undefined,
    });
    for (const key of ['x', 'y', 'rotation', 'scaleX', 'scaleY', 'skewX', 'skewY'] as const) {
      const value = props[key];
      if (typeof value === 'number') readAttrs()[key] = value;
    }
    return node;
  };

  const makePrimitive = (kind: string) =>
    React.forwardRef(function KonvaPrimitive(
      props: Record<string, unknown>,
      ref: unknown,
    ) {
      const parent = React.useContext(parentContext);
      const nodeRef = React.useRef<FakeNode | null>(null);
      if (!nodeRef.current) nodeRef.current = createNode(kind, props);
      const node = nodeRef.current;
      node.__parent = parent as FakeNode | null;
      React.useImperativeHandle(ref as React.Ref<unknown>, () => node, [node]);
      // Mimic react-konva prop reconciliation: only a *changed* transform prop
      // is applied, so a live drag/transform preview is not snapped back by the
      // React re-renders that gesture drafts cause.
      const previous = node.__props;
      for (const key of ['x', 'y', 'rotation', 'scaleX', 'scaleY', 'skewX', 'skewY'] as const) {
        const next = props[key];
        if (typeof next === 'number' && previous[key] !== next) {
          node.__attrs[key] = next;
        }
      }
      node.__props = props;
      return React.createElement(
        'div',
        {
          'data-konva-kind': kind,
          'data-konva-name':
            typeof props.name === 'string' ? props.name : kind,
          ref: (element: HTMLDivElement | null) => {
            if (element) {
              (element as unknown as { __konvaNode: FakeNode }).__konvaNode = node;
            }
          },
        },
        React.createElement(
          parentContext.Provider,
          { value: node },
          props.children as ReactNode,
        ),
      );
    });

  return {
    Arc: makePrimitive('Arc'),
    Circle: makePrimitive('Circle'),
    Ellipse: makePrimitive('Ellipse'),
    Group: makePrimitive('Group'),
    Image: makePrimitive('Image'),
    Label: makePrimitive('Label'),
    Layer: makePrimitive('Layer'),
    Line: makePrimitive('Line'),
    Path: makePrimitive('Path'),
    Rect: makePrimitive('Rect'),
    RegularPolygon: makePrimitive('RegularPolygon'),
    Ring: makePrimitive('Ring'),
    Shape: makePrimitive('Shape'),
    Stage: makePrimitive('Stage'),
    Star: makePrimitive('Star'),
    Tag: makePrimitive('Tag'),
    Text: makePrimitive('Text'),
    Transformer: makePrimitive('Transformer'),
    Wedge: makePrimitive('Wedge'),
  };
});

vi.mock('../../src/renderer/features/canvas/canvasImageResources', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/renderer/features/canvas/canvasImageResources')>();
  type CanvasImageState = import('../../src/renderer/features/canvas/canvasImageResources').CanvasImageState;
  const fakeImage = (): HTMLImageElement =>
    ({
      complete: true,
      naturalWidth: 40,
      naturalHeight: 30,
      width: 40,
      height: 30,
      src: '',
    }) as unknown as HTMLImageElement;
  class ReadyCanvasImageResourceSession {
    private lastKey = '';
    private lastState: CanvasImageState | null = null;
    reconcile(
      input: {
        readonly contextKey?: string | null;
        readonly assets: readonly { id: string; sha256?: string }[];
        readonly retainedAssets?: readonly { id: string; sha256?: string }[];
      },
      listener: (state: CanvasImageState) => void,
    ): void {
      const key = JSON.stringify([
        input.contextKey ?? null,
        input.assets.map((asset) => `${asset.id}:${asset.sha256 ?? ''}`),
        (input.retainedAssets ?? []).map((asset) => `${asset.id}:${asset.sha256 ?? ''}`),
      ]);
      if (key === this.lastKey && this.lastState) return;
      this.lastKey = key;
      const images = new Map<string, HTMLImageElement>();
      const sourceKeys = new Map<string, string>();
      const imagesByResourceKey = new Map<string, HTMLImageElement>();
      const readyResourceKeys = new Set<string>();
      for (const asset of [...input.assets, ...(input.retainedAssets ?? [])]) {
        if (!asset.sha256) continue;
        const resourceKey = actual.canvasImageResourceKey(asset.id, asset.sha256);
        imagesByResourceKey.set(resourceKey, fakeImage());
        readyResourceKeys.add(resourceKey);
        images.set(asset.id, fakeImage());
        sourceKeys.set(asset.id, asset.sha256);
      }
      this.lastState = {
        images,
        sourceKeys,
        svgTexts: new Map(),
        imagesByResourceKey,
        readyResourceKeys,
        missing: new Set(),
      };
      listener(this.lastState);
    }
    dispose(): void {}
    retryMissing(): void {}
  }
  return {
    ...actual,
    CanvasImageResourceSession: ReadyCanvasImageResourceSession,
  };
});

/* ------------------------------------------------------------------------- *
 * Harness.
 * ------------------------------------------------------------------------- */

interface FakeNode {
  __attrs: Record<string, number>;
  __props: Record<string, unknown>;
  getAbsoluteTransform(): { getMatrix(): number[] };
  x(): number;
  y(): number;
  setAttrs(attrs: Record<string, number>): unknown;
  isDragging(): boolean;
}

function konvaElement(
  container: HTMLElement,
  name: string,
): { node: FakeNode; props: Record<string, unknown> } {
  const element = container.querySelector<HTMLElement>(
    `[data-konva-name="${name}"]`,
  );
  if (!element) throw new Error(`missing mocked Konva node ${name}`);
  const node = (element as unknown as { __konvaNode?: FakeNode }).__konvaNode;
  if (!node) throw new Error(`missing fake Konva node for ${name}`);
  return { node, props: node.__props };
}

function eventFor(node: FakeNode) {
  return {
    cancelBubble: false,
    target: node as unknown as {
      getAbsoluteTransform(): { getMatrix(): number[] };
      setAttrs(attrs: Record<string, unknown>): void;
    },
  };
}

interface HarnessFixture {
  readonly project: Project;
  readonly shotId: string;
  readonly layerId: string;
  readonly animationId: string;
}

interface Harness {
  readonly root: Root;
  readonly container: HTMLDivElement;
  readonly fixture: HarnessFixture;
  readonly projectInstanceId: number;
  unmount(): void;
}

const mounted: Harness[] = [];
const mountedBars: { root: Root; container: HTMLDivElement }[] = [];

function mountCanvasStage(projectFixture?: HarnessFixture): Harness {
  const fixture: HarnessFixture = projectFixture ?? buildThreeFrameNativeProject();
  // Opening the project may update another already-mounted CanvasStage in the
  // same test (project/instance switch case), so the store setup is an act.
  act(() => {
    editorProjectStore.open(PROJECT_ROOT, fixture.project);
    shotStore.select(fixture.shotId);
    selectionStore.selectExplicit(fixture.layerId);
  });
  const projectInstanceId = editorProjectStore.getProjectInstanceId()!;
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      createElement(
        CanvasStage as ComponentType<CanvasStageProps>,
        { showHeading: false, showToolbar: false },
      ),
    );
  });
  const harness: Harness = {
    root,
    container,
    fixture,
    projectInstanceId,
    unmount: () => {
      act(() => root.unmount());
    },
  };
  mounted.push(harness);
  return harness;
}

function targetFor(
  harness: Harness,
  project: Project,
  exposureFrameOrdinal: number,
): FlaGraphicEditTarget {
  const shot = project.shots.find(({ id }) => id === harness.fixture.shotId)!;
  return resolveFlaGraphicEditTarget({
    project,
    projectRoot: PROJECT_ROOT,
    projectInstanceId: harness.projectInstanceId,
    shot,
    layerId: harness.fixture.layerId,
    exposure: {
      animationId: harness.fixture.animationId,
      exposureFrameOrdinal,
    },
  })!;
}

function currentContext(): FlaGraphicInternalTimelineContext {
  const context = timelineUiStore.getSnapshot().flaGraphicInternalContext;
  if (!context) throw new Error('internal timeline context is missing');
  return context;
}

/** Seeds legal internal-timeline keyframes so 120ms authoring is transformable. */
function seedInternalKeyframes(
  harness: Harness,
  frameOrdinal: number,
  nodePath: readonly string[],
): void {
  act(() => {
    layerStore.addFlaGraphicTimelineKeyframe(
      harness.fixture.layerId,
      frameOrdinal,
      [...nodePath],
      0,
      'linear',
    );
    layerStore.addFlaGraphicTimelineKeyframe(
      harness.fixture.layerId,
      frameOrdinal,
      [...nodePath],
      120,
      'linear',
    );
  });
}

/** Activates a real Definition internal edit session through the stores. */
function activateDefinitionSession(
  harness: Harness,
  exposureFrameOrdinal: number,
  internalTimeMs: number,
  nodePath: readonly string[],
  timelineAuthoringActive = true,
): FlaGraphicEditTarget {
  const live = editorProjectStore.getSnapshot()!.project;
  const target = targetFor(harness, live, exposureFrameOrdinal);
  act(() => {
    selectionStore.setStructuredEditScope({
      targetKey: target.key,
      sessionKey: target.sessionKey,
      editMode: 'definition',
      frameOrdinal: target.frameOrdinal,
      path: [],
    });
    selectionStore.setSelectedStructuredNodeSelection([...nodePath]);
    timelineUiStore.setFlaGraphicInternalContext({
      sessionKey: target.sessionKey,
      layerId: harness.fixture.layerId,
      animationId: harness.fixture.animationId,
      frameOrdinal: target.frameOrdinal,
      exposureFrameOrdinal: target.exposureFrameOrdinal,
      selectedNodePath: [...nodePath],
      internalTimeMs,
      fps: 24,
      timelineAuthoringActive,
    });
  });
  return target;
}

function renderInternalBar(): HTMLDivElement {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      createElement(FlaGraphicInternalTimelineBar, {
        context: currentContext(),
        project: editorProjectStore.getSnapshot()!.project,
      }),
    );
  });
  mountedBars.push({ root, container });
  return container;
}

function rerenderInternalBar(container: HTMLDivElement): void {
  const entry = mountedBars.find((candidate) => candidate.container === container);
  if (!entry) throw new Error('internal bar is not mounted');
  act(() => {
    entry.root.render(
      createElement(FlaGraphicInternalTimelineBar, {
        context: currentContext(),
        project: editorProjectStore.getSnapshot()!.project,
      }),
    );
  });
}

function clickBar(container: HTMLDivElement, testId: string): void {
  rerenderInternalBar(container);
  const button = container.querySelector<HTMLButtonElement>(
    `[data-testid="${testId}"]`,
  );
  if (!button) throw new Error(`missing internal-bar control ${testId}`);
  act(() => button.click());
}

function startDrag(
  harness: Harness,
  nodeName: string,
): FakeNode {
  const { node, props } = konvaElement(harness.container, nodeName);
  expect(props.draggable).toBe(true);
  act(() => {
    (props.onDragStart as (event: unknown) => void)(eventFor(node));
  });
  return node;
}

function moveDrag(harness: Harness, nodeName: string, node: FakeNode, dx: number, dy: number): void {
  const authoredX = node.x();
  const authoredY = node.y();
  node.setAttrs({ x: authoredX + dx, y: authoredY + dy });
  const { props } = konvaElement(harness.container, nodeName);
  act(() => {
    (props.onDragMove as (event: unknown) => void)(eventFor(node));
  });
}

function endDrag(harness: Harness, nodeName: string, node: FakeNode): void {
  const { props } = konvaElement(harness.container, nodeName);
  act(() => {
    (props.onDragEnd as (event: unknown) => void)(eventFor(node));
  });
}

function startTransform(harness: Harness, nodeName: string): FakeNode {
  const { node, props } = konvaElement(harness.container, nodeName);
  act(() => {
    (props.onTransformStart as (event: unknown) => void)(eventFor(node));
  });
  return node;
}

function endTransform(harness: Harness, nodeName: string, node: FakeNode): void {
  const { props } = konvaElement(harness.container, nodeName);
  act(() => {
    (props.onTransformEnd as (event: unknown) => void)(eventFor(node));
  });
}

function snapshotCounts(): {
  revision: number;
  dirty: boolean;
  undoCount: number;
} {
  const snapshot = editorProjectStore.getSnapshot()!;
  return {
    revision: snapshot.revision,
    dirty: snapshot.dirty,
    undoCount: editorProjectStore.history.getSnapshot().undoCount,
  };
}

afterEach(() => {
  for (const entry of mountedBars.splice(0)) {
    try {
      act(() => entry.root.unmount());
    } catch {
      // already unmounted
    }
    entry.container.remove();
  }
  for (const harness of mounted.splice(0)) {
    try {
      harness.unmount();
    } catch {
      // already unmounted
    }
    harness.container.remove();
  }
  editorProjectStore.clear();
  selectionStore.clear();
  timelineUiStore.setFlaGraphicInternalContext(null);
});

/* ------------------------------------------------------------------------- *
 * G2 — stable session + internal timeline production linkage.
 * ------------------------------------------------------------------------- */

it('displays the actual selected group source or unique occurrence in visible canvas chrome (#2257 R14)', () => {
  const fixture = buildThreeFrameNativeProject();
  const shot = fixture.project.shots.find(row => row.id === fixture.shotId)!;
  const second = { ...shot.layers.find(row => row.id === fixture.layerId)!,
    id: '12900000-0000-4000-8000-000000000091', zIndex: 999 };
  const sequenceId = '12900000-0000-4000-8000-000000000092';
  const first = { id: '12900000-0000-4000-8000-000000000093', shotId: shot.id,
    sourceInMs: 0, sourceOutMs: shot.durationMs };
  const project = ProjectSchema.parse({ ...fixture.project,
    shots: fixture.project.shots.map(row => row.id === shot.id ? { ...row, layers: [...row.layers, second] } : row),
    activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '试拍序列', occurrences: [first] }],
  });
  const harness = mountCanvasStage({ ...fixture, project });
  const getLabel = () => harness.container.querySelector<HTMLOutputElement>('[data-testid="canvas-selection-location"]');
  act(() => {
    timelineUiStore.seek(0, shot.durationMs);
    selectionStore.toggleLayerSelection(second.id);
  });
  expect(getLabel()?.textContent).toBe('试拍序列 · 出场 1');
  expect(getLabel()?.closest('[hidden]')).toBeNull();
  const repeated = ProjectSchema.parse({ ...project, editorialSequences: [{ id: sequenceId, name: '试拍序列',
    occurrences: [first, { ...first, id: '12900000-0000-4000-8000-000000000094' }] }] });
  act(() => editorProjectStore.updateProject(repeated));
  expect(getLabel()).toBeNull();
  act(() => {
    selectionStore.select(fixture.layerId);
    selectionStore.toggleLayerSelection(second.id);
  });
  expect(getLabel()?.textContent).toBe('重复出场 · 仅源图层');
  expect(getLabel()?.closest('[hidden]')).toBeNull();
  act(() => selectionStore.clear());
  expect(getLabel()).toBeNull();
});

describe('issue #1527 nested scope exposure continuity in real CanvasStage', () => {
  it.each([true, false])('falls back locally on held exposure without clearing 500ms (authoring=%s)', (authoring) => {
    const fixture = buildHeldNativeProject();
    const definition = definitionOf(fixture.project, fixture.animationId);
    const frames = definition.structure!.frames;
    const group = (id: string, children: typeof frames[number]['layers'][number]['nodes']) => ({
      type: 'group' as const, id, groupId: id, drawOrder: 0,
      localTransform: identity(), children,
    });
    // Distinct authored-frame node IDs are required by the formal schema.
    // The missing nested group must therefore fall back to the instance root.
    const project = ProjectSchema.parse({
      ...fixture.project,
      animations: [{ ...definition, structure: { ...definition.structure,
        frames: frames.map((frame) => frame.ordinal === 0
          ? { ...frame, layers: [{ ...frame.layers[0], nodes: [group('outer', [
              group('inner', frame.layers[0]!.nodes),
            ])] }] }
          : frame),
      } }],
    });
    const harness = mountCanvasStage({ ...fixture, project });
    activateDefinitionSession(harness, 0, 500, ['outer', 'inner', 'frame-0-node'], authoring);
    act(() => selectionStore.setStructuredEditScope({
      ...selectionStore.getStructuredEditScope()!, path: ['outer', 'inner'],
    }));
    const oldNodeName = 'fla-structure-node-frame-0-node';
    const oldGesture = !authoring ? konvaElement(harness.container, oldNodeName) : null;
    if (oldGesture) {
      startDrag(harness, oldNodeName);
      moveDrag(harness, oldNodeName, oldGesture.node, 15, 8);
    }
    const before = editorProjectStore.getSnapshot();
    const counts = snapshotCounts();
    const observations: (FlaGraphicInternalTimelineContext | null)[] = [];
    const unsubscribe = timelineUiStore.subscribe(() => {
      observations.push(timelineUiStore.getSnapshot().flaGraphicInternalContext);
    });
    try {
      act(() => timelineUiStore.setFlaGraphicInternalExposureFrameOrdinal(2));
      expect(observations.length).toBeGreaterThan(0);
      expect(observations.every((context) => context !== null && context.internalTimeMs === 500)).toBe(true);
      expect(selectionStore.getStructuredEditScope()!.path).toEqual([]);
      expect(selectionStore.getSelectedStructuredNodePath()).toBeNull();
      expect(currentContext()).toMatchObject({ exposureFrameOrdinal: 2, frameOrdinal: 1,
        internalTimeMs: 500, timelineAuthoringActive: authoring, suspended: false });
      if (oldGesture) {
        act(() => {
          oldGesture.node.setAttrs({ x: 90, y: 45 });
          (oldGesture.props.onDragMove as (event: unknown) => void)(eventFor(oldGesture.node));
          (oldGesture.props.onDragEnd as (event: unknown) => void)(eventFor(oldGesture.node));
        });
      }
      for (const playbackActive of [true, false]) {
        act(() => harness.root.render(createElement(CanvasStage as ComponentType<CanvasStageProps>, {
          showHeading: false, showToolbar: false, playbackActive,
        })));
        expect(currentContext()).toMatchObject({ exposureFrameOrdinal: 2, frameOrdinal: 1,
          internalTimeMs: 500, timelineAuthoringActive: authoring, suspended: playbackActive });
      }
      expect(editorProjectStore.getSnapshot()).toBe(before);
      expect(snapshotCounts()).toEqual(counts);
    } finally {
      unsubscribe();
    }
  });
});

describe('issue #1507 G2 production CanvasStage internal session', () => {
  it('rebinds the edit session across a copied frame and keeps editing the new frame', () => {
    const harness = mountCanvasStage();
    seedInternalKeyframes(harness, 1, ['frame-1-node']);
    const targetBefore = activateDefinitionSession(harness, 1, 120, ['frame-1-node']);
    expect(targetBefore.frameOrdinal).toBe(1);
    expect(currentContext().internalTimeMs).toBe(120);
    expect(
      konvaElement(harness.container, 'fla-structure-node-frame-1-node').props.draggable,
    ).toBe(true);

    // Real internal-timeline copy: cell 1 -> appended authored frame 3.
    const bar = renderInternalBar();
    clickBar(bar, 'fla-internal-copy-frame');

    const copiedProject = editorProjectStore.getSnapshot()!.project;
    const copiedDefinition = definitionOf(copiedProject, harness.fixture.animationId);
    expect(copiedDefinition.structure!.frames).toHaveLength(4);
    const copiedTarget = targetFor(harness, copiedProject, 3);
    expect(copiedTarget.frameOrdinal).toBe(3);
    expect(copiedTarget.sessionKey).toBe(targetBefore.sessionKey);

    // Production recovery kept the ONE scope, re-keyed to the live target.
    const scope = selectionStore.getStructuredEditScope();
    expect(scope).not.toBeNull();
    expect(scope!.sessionKey).toBe(targetBefore.sessionKey);
    expect(scope!.targetKey).toBe(copiedTarget.key);
    expect(scope!.frameOrdinal).toBe(3);
    // The Canvas did not mis-detect the recovery as "edit ended".
    expect(currentContext()).toMatchObject({
      layerId: harness.fixture.layerId,
      frameOrdinal: 3,
      exposureFrameOrdinal: 3,
      internalTimeMs: 120,
      timelineAuthoringActive: true,
    });
    // The old node identity does not exist in the copied authored frame.
    expect(selectionStore.getSelectedStructuredNodePath()).toBeNull();

    // Continue editing the new frame from the real Canvas: select its node,
    // author a legal 120ms keyframe (production service), then drag it.
    const copiedNodeId = copiedDefinition.structure!.frames[3]!.layers[0]!.nodes[0]!.id;
    const copiedPath = [copiedNodeId];
    const copiedNodeElement = konvaElement(
      harness.container,
      `fla-structure-node-${copiedNodeId}`,
    );
    act(() => {
      (copiedNodeElement.props.onClick as (event: unknown) => void)({
        cancelBubble: false,
      });
    });
    expect(selectionStore.getSelectedStructuredNodePath()).toEqual(copiedPath);
    const undoBeforeEdit = snapshotCounts().undoCount;
    act(() => {
      layerStore.addFlaGraphicTimelineKeyframe(
        harness.fixture.layerId,
        3,
        copiedPath,
        120,
        'linear',
      );
    });
    const nodeName = `fla-structure-node-${copiedNodeId}`;
    const dragged = startDrag(harness, nodeName);
    moveDrag(harness, nodeName, dragged, 40, 10);
    endDrag(harness, nodeName, dragged);
    // Exactly one formal write + one History entry for the completed gesture.
    expect(snapshotCounts().undoCount).toBe(undoBeforeEdit + 2);
    const editedProject = editorProjectStore.getSnapshot()!.project;
    // Old authored frames keep their own transforms.
    const transforms = definitionOf(editedProject, harness.fixture.animationId)
      .structure!.frames.slice(0, 3)
      .map((frame) => frame.layers[0]?.nodes[0]?.localTransform);
    expect(transforms[0]).toEqual(identity(0, 0));
    expect(transforms[1]).toEqual(identity(120, 10));
    expect(transforms[2]).toEqual(identity(240, 20));

    // Undo the gesture, the added keyframe and the copy: the session stays a
    // legal internal context, then Redo restores the copied frame.
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    expect(editorProjectStore.getSnapshot()!.project).toBeDefined();
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    expect(
      definitionOf(editorProjectStore.getSnapshot()!.project, harness.fixture.animationId)
        .structure!.frames,
    ).toHaveLength(3);
    // Exposure cell 3 no longer exists; the shared context and session are
    // still legal (clamped cell, same session, same internal time).
    expect(selectionStore.getStructuredEditScope()?.sessionKey).toBe(
      targetBefore.sessionKey,
    );
    expect(currentContext().internalTimeMs).toBe(120);
    expect(currentContext().exposureFrameOrdinal).toBeLessThanOrEqual(2);
    act(() => {
      expect(editorProjectStore.redo()).toBe(true);
    });
    const redoneProject = editorProjectStore.getSnapshot()!.project;
    // The timeline exposure selection is session UI state (never History data),
    // so it stays on the clamped legal cell after Undo/Redo; the session, the
    // authoritative cell/frame resolution and the internal time stay legal.
    const redoneExposure = currentContext().exposureFrameOrdinal;
    const redoneTarget = targetFor(harness, redoneProject, redoneExposure);
    expect(selectionStore.getStructuredEditScope()).not.toBeNull();
    expect(selectionStore.getStructuredEditScope()!.targetKey).toBe(
      redoneTarget.key,
    );
    expect(selectionStore.getStructuredEditScope()!.sessionKey).toBe(
      targetBefore.sessionKey,
    );
    expect(selectionStore.getStructuredEditScope()!.frameOrdinal).toBe(
      redoneTarget.frameOrdinal,
    );
    expect(currentContext().internalTimeMs).toBe(120);
    expect(currentContext().frameOrdinal).toBe(redoneTarget.frameOrdinal);
    expect(
      definitionOf(redoneProject, harness.fixture.animationId).structure!.frames,
    ).toHaveLength(4);
  });

  it('keeps the legal session and internal time across blank frame + exposure resize', () => {
    const harness = mountCanvasStage();
    seedInternalKeyframes(harness, 1, ['frame-1-node']);
    const targetBefore = activateDefinitionSession(harness, 1, 120, ['frame-1-node']);
    const bar = renderInternalBar();

    // Blank keyframe replaces authored frame 1 content (mutable Structure).
    clickBar(bar, 'fla-internal-insert-blank-frame');
    const blankedProject = editorProjectStore.getSnapshot()!.project;
    const blankedTarget = targetFor(harness, blankedProject, 1);
    expect(blankedTarget.sessionKey).toBe(targetBefore.sessionKey);
    expect(selectionStore.getStructuredEditScope()).not.toBeNull();
    expect(selectionStore.getStructuredEditScope()!.targetKey).toBe(
      blankedTarget.key,
    );
    expect(selectionStore.getStructuredEditScope()!.sessionKey).toBe(
      targetBefore.sessionKey,
    );
    // Nothing is selected in the blank authored frame, the session remains.
    expect(selectionStore.getSelectedStructuredNodePath()).toBeNull();
    expect(currentContext().internalTimeMs).toBe(120);
    expect(currentContext().frameOrdinal).toBe(blankedTarget.frameOrdinal);

    // Extend exposure appends held structure frames (Authority re-resolved).
    clickBar(bar, 'fla-internal-extend-exposure');
    const extendedProject = editorProjectStore.getSnapshot()!.project;
    const extendedTarget = targetFor(
      harness,
      extendedProject,
      currentContext().exposureFrameOrdinal,
    );
    expect(selectionStore.getStructuredEditScope()).not.toBeNull();
    expect(selectionStore.getStructuredEditScope()!.sessionKey).toBe(
      targetBefore.sessionKey,
    );
    expect(currentContext().internalTimeMs).toBe(120);
    expect(currentContext().frameOrdinal).toBe(extendedTarget.frameOrdinal);

    // Shorten exposure removes trailing held cells; still the same session.
    clickBar(bar, 'fla-internal-shorten-exposure');
    expect(selectionStore.getStructuredEditScope()).not.toBeNull();
    expect(selectionStore.getStructuredEditScope()!.sessionKey).toBe(
      targetBefore.sessionKey,
    );
    expect(currentContext().internalTimeMs).toBe(120);
  });

  it('ends the session on a real project / shot / Definition switch', () => {
    // Shot switch: same project, another real Shot.
    const shotFixture = buildThreeFrameNativeProject();
    const baseShot = shotFixture.project.shots[0]!;
    const secondShot = {
      ...baseShot,
      id: '70000000-0000-4000-8000-0000000000f1',
      name: '第二镜头',
      // A second real Shot in the same project; the background layer reference
      // must stay resolvable.
      layers: [...baseShot.layers],
    };
    const twoShotProject = ProjectSchema.parse({
      ...shotFixture.project,
      shots: [...shotFixture.project.shots, secondShot],
    });
    const shotHarness = mountCanvasStage({
      ...shotFixture,
      project: twoShotProject,
    });
    seedInternalKeyframes(shotHarness, 1, ['frame-1-node']);
    activateDefinitionSession(shotHarness, 1, 120, ['frame-1-node']);
    expect(selectionStore.getStructuredEditScope()).not.toBeNull();
    act(() => shotStore.select(secondShot.id));
    expect(selectionStore.getStructuredEditScope()).toBeNull();
    expect(selectionStore.getSelectedStructuredNodePath()).toBeNull();
    expect(timelineUiStore.getSnapshot().flaGraphicInternalContext).toBeNull();

    // Definition / instance switch: select another Layer referencing another
    // Definition of the same project.
    const definitionFixture = buildThreeFrameNativeProject();
    const otherDefinition = {
      ...definitionOf(
        definitionFixture.project,
        definitionFixture.animationId,
      ),
      id: '70000000-0000-4000-8000-0000000000f2',
      name: '第二元件',
    };
    const withSecondDefinition = ProjectSchema.parse({
      ...definitionFixture.project,
      animations: [...definitionFixture.project.animations, otherDefinition],
    });
    const placed = placeGraphicLayer(
      withSecondDefinition,
      definitionFixture.shotId,
      otherDefinition.id,
    );
    const definitionHarness = mountCanvasStage({
      ...definitionFixture,
      project: placed.project,
    });
    seedInternalKeyframes(definitionHarness, 1, ['frame-1-node']);
    activateDefinitionSession(definitionHarness, 1, 120, ['frame-1-node']);
    expect(selectionStore.getStructuredEditScope()).not.toBeNull();
    act(() => selectionStore.selectExplicit(placed.layerId));
    expect(selectionStore.getStructuredEditScope()).toBeNull();
    expect(timelineUiStore.getSnapshot().flaGraphicInternalContext).toBeNull();

    // Project / instance switch through the single project session controller
    // (a new open instance ends the renderer session context).
    const otherProject = buildThreeFrameNativeProject();
    act(() => {
      editorProjectStore.open(
        'D:\\PandaStage-Acceptance\\issue-1507-g24-other',
        otherProject.project,
      );
    });
    expect(selectionStore.getStructuredEditScope()).toBeNull();
    expect(timelineUiStore.getSnapshot().flaGraphicInternalContext).toBeNull();
  });
});

/* ------------------------------------------------------------------------- *
 * G4 — ordinary child transform gesture cancel + null semantics.
 * ------------------------------------------------------------------------- */

describe('issue #1507 G4 gesture null state and ownership', () => {
  it('treats the base pose (null) and an internal time as distinct pinned states', () => {
    const fixture = buildThreeFrameNativeProject();
    const shot = fixture.project.shots.find(({ id }) => id === fixture.shotId)!;
    const target = resolveFlaGraphicEditTarget({
      project: fixture.project,
      projectRoot: PROJECT_ROOT,
      projectInstanceId: 73,
      shot,
      layerId: fixture.layerId,
    })!;
    const at120 = createFlaGraphicEditGestureSession(target, ['frame-1-node'], {
      editMode: 'definition',
      internalTimeMs: 120,
      snapshotKey: '3',
    });
    // 120ms -> base pose (null) is a different gesture.
    expect(
      resolveFlaGraphicGestureCommit({
        session: at120,
        target,
        nodePath: ['frame-1-node'],
        state: { editMode: 'definition', internalTimeMs: null, snapshotKey: '3' },
      }).status,
    ).toBe('stale');
    // Base pose -> 120ms is a different gesture too.
    const basePose = createFlaGraphicEditGestureSession(target, ['frame-1-node'], {
      editMode: 'definition',
      internalTimeMs: null,
      snapshotKey: '3',
    });
    expect(
      resolveFlaGraphicGestureCommit({
        session: basePose,
        target,
        nodePath: ['frame-1-node'],
        state: { editMode: 'definition', internalTimeMs: 120, snapshotKey: '3' },
      }).status,
    ).toBe('stale');
    // The matching states still commit.
    expect(
      resolveFlaGraphicGestureCommit({
        session: basePose,
        target,
        nodePath: ['frame-1-node'],
        state: { editMode: 'definition', internalTimeMs: null, snapshotKey: '3' },
      }).status,
    ).toBe('commit');
    expect(
      resolveFlaGraphicGestureCommit({
        session: at120,
        target,
        nodePath: ['frame-1-node'],
        state: { editMode: 'definition', internalTimeMs: 120, snapshotKey: '3' },
      }).status,
    ).toBe('commit');
  });

  it('never lets a cancelled/older gesture event claim the newer session', () => {
    const fixture = buildThreeFrameNativeProject();
    const shot = fixture.project.shots.find(({ id }) => id === fixture.shotId)!;
    const target = resolveFlaGraphicEditTarget({
      project: fixture.project,
      projectRoot: PROJECT_ROOT,
      projectInstanceId: 73,
      shot,
      layerId: fixture.layerId,
    })!;
    const session = createFlaGraphicEditGestureSession(
      target,
      ['frame-1-node'],
      { editMode: 'definition', internalTimeMs: 120, snapshotKey: '3' },
      7,
    );
    expect(isFlaGraphicGestureEventOwner(session, 7)).toBe(true);
    expect(isFlaGraphicGestureEventOwner(session, 8)).toBe(false);
    // A late event with no gesture id is not the owner of an id-pinned gesture.
    expect(isFlaGraphicGestureEventOwner(session, undefined)).toBe(false);
    expect(
      resolveFlaGraphicGestureOwnership({
        session,
        target,
        nodePath: ['frame-1-node'],
        state: { editMode: 'definition', internalTimeMs: 120, snapshotKey: '3' },
        gestureId: 8,
      }),
    ).toBe('ignore');
    expect(
      resolveFlaGraphicGestureOwnership({
        session,
        target,
        nodePath: ['frame-1-node'],
        state: { editMode: 'definition', internalTimeMs: 120, snapshotKey: '3' },
        gestureId: 7,
      }),
    ).toBe('record');
  });

  it('cancels a 120ms drag when the base pose is shown, writing nothing', () => {
    const harness = mountCanvasStage();
    seedInternalKeyframes(harness, 1, ['frame-1-node']);
    const target = activateDefinitionSession(harness, 1, 120, ['frame-1-node']);
    const nodeName = 'fla-structure-node-frame-1-node';
    const countsBefore = snapshotCounts();
    const node = startDrag(harness, nodeName);
    const authored = { x: node.x(), y: node.y() };
    moveDrag(harness, nodeName, node, 40, 10);
    expect(node.x()).toBe(authored.x + 40);

    // Switch to the authored base pose: the pinned 120ms gesture is invalid.
    act(() => timelineUiStore.setFlaGraphicTimelineAuthoringActive(false));
    // The real Konva drag was stopped and the authored matrix restored.
    expect(node.x()).toBe(authored.x);
    expect(node.y()).toBe(authored.y);
    expect(snapshotCounts()).toEqual(countsBefore);
    // Late move/end from the cancelled gesture never write.
    moveDrag(harness, nodeName, node, 90, 90);
    endDrag(harness, nodeName, node);
    expect(snapshotCounts()).toEqual(countsBefore);

    // A fresh base-pose gesture commits exactly once with one Undo.
    const freshNode = startDrag(harness, nodeName);
    moveDrag(harness, nodeName, freshNode, 25, -5);
    endDrag(harness, nodeName, freshNode);
    expect(snapshotCounts().undoCount).toBe(countsBefore.undoCount + 1);
    const committedFrame = definitionOf(
      editorProjectStore.getSnapshot()!.project,
      harness.fixture.animationId,
    ).structure!.frames[1]!;
    expect(committedFrame.layers[0]!.nodes[0]!.localTransform.tx).toBe(
      authored.x + 25,
    );
    // The same context switch also cancels a real rotate/scale transform.
    const countsAfterCommit = snapshotCounts();
    act(() => timelineUiStore.setFlaGraphicTimelineAuthoringActive(true));
    const rotating = startTransform(harness, nodeName);
    rotating.setAttrs({ rotation: 15, scaleX: 1.2, scaleY: 1.2 });
    act(() => timelineUiStore.setFlaGraphicTimelineAuthoringActive(false));
    expect(rotating.__attrs.rotation).toBeCloseTo(0, 6);
    expect(rotating.__attrs.scaleX).toBeCloseTo(1, 6);
    expect(snapshotCounts()).toEqual(countsAfterCommit);
    endTransform(harness, nodeName, rotating);
    expect(snapshotCounts()).toEqual(countsAfterCommit);
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    expect(
      definitionOf(editorProjectStore.getSnapshot()!.project, harness.fixture.animationId)
        .structure!.frames[1]!.layers[0]!.nodes[0]!.localTransform,
    ).toEqual(identity(120, 10));
    expect(target.sessionKey).toBe(
      selectionStore.getStructuredEditScope()?.sessionKey,
    );
  });

  it('handles native pointercancel / touchcancel -> late end without writing, then commits a new transform', () => {
    const harness = mountCanvasStage();
    seedInternalKeyframes(harness, 1, ['frame-1-node']);
    activateDefinitionSession(harness, 1, 120, ['frame-1-node']);
    const nodeName = 'fla-structure-node-frame-1-node';
    const countsBefore = snapshotCounts();
    const projectBefore = JSON.stringify(
      editorProjectStore.getSnapshot()!.project,
    );

    // Native pointercancel on a real drag.
    const dragged = startDrag(harness, nodeName);
    const authored = { x: dragged.x(), y: dragged.y() };
    moveDrag(harness, nodeName, dragged, 30, 20);
    act(() => {
      window.dispatchEvent(new Event('pointercancel'));
    });
    expect(dragged.x()).toBe(authored.x);
    expect(dragged.y()).toBe(authored.y);
    expect(snapshotCounts()).toEqual(countsBefore);
    // Konva may still deliver a late dragend; it must not write.
    endDrag(harness, nodeName, dragged);
    expect(snapshotCounts()).toEqual(countsBefore);

    // Native touchcancel on a real rotation/scale transform.
    const transformed = startTransform(harness, nodeName);
    transformed.setAttrs({ rotation: 18, scaleX: 1.2, scaleY: 1.2 });
    const previewProps = konvaElement(harness.container, nodeName).props;
    act(() => {
      (previewProps.onTransform as (event: unknown) => void)(eventFor(transformed));
    });
    act(() => {
      window.dispatchEvent(new Event('touchcancel'));
    });
    expect(transformed.__attrs.rotation).toBeCloseTo(0, 8);
    expect(snapshotCounts()).toEqual(countsBefore);
    endTransform(harness, nodeName, transformed);
    expect(snapshotCounts()).toEqual(countsBefore);

    // A normal rotation gesture after cancellation commits once at 120ms.
    const rotation = startTransform(harness, nodeName);
    rotation.setAttrs({ rotation: 12, scaleX: 1.1, scaleY: 1.1 });
    const liveProps = konvaElement(harness.container, nodeName).props;
    act(() => {
      (liveProps.onTransform as (event: unknown) => void)(eventFor(rotation));
    });
    endTransform(harness, nodeName, rotation);
    expect(snapshotCounts().undoCount).toBe(countsBefore.undoCount + 1);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(
      countsBefore.undoCount + 1,
    );
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    // One Undo restores the exact formal project and the History depth; a
    // renderer revision counter may keep moving forward, which is not a write.
    expect(JSON.stringify(editorProjectStore.getSnapshot()!.project)).toBe(
      projectBefore,
    );
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(
      countsBefore.undoCount,
    );
    // Authored base transform untouched; the write was the 120ms internal track.
    expect(
      definitionOf(editorProjectStore.getSnapshot()!.project, harness.fixture.animationId)
        .structure!.frames[1]!.layers[0]!.nodes[0]!.localTransform,
    ).toEqual(identity(120, 10));
  });

  it('adds native cancel listeners only while a gesture is live', () => {
    const harness = mountCanvasStage();
    seedInternalKeyframes(harness, 1, ['frame-1-node']);
    activateDefinitionSession(harness, 1, 120, ['frame-1-node']);
    const nodeName = 'fla-structure-node-frame-1-node';
    const addListener = vi.spyOn(window, 'addEventListener');
    const removeListener = vi.spyOn(window, 'removeEventListener');
    const countCalls = (
      spy: typeof addListener,
      type: string,
    ): number => spy.mock.calls.filter(([eventName, handler]) =>
      eventName === type && addListener.mock.calls.some(([registeredName, registeredHandler]) =>
        registeredName === type && registeredHandler === handler),
    ).length;
    try {
      const node = startDrag(harness, nodeName);
      expect(countCalls(addListener, 'pointercancel')).toBe(1);
      expect(countCalls(addListener, 'touchcancel')).toBe(1);
      moveDrag(harness, nodeName, node, 15, 0);
      endDrag(harness, nodeName, node);
      expect(countCalls(removeListener, 'pointercancel')).toBe(1);
      expect(countCalls(removeListener, 'touchcancel')).toBe(1);
    } finally {
      addListener.mockRestore();
      removeListener.mockRestore();
    }
  });
});
