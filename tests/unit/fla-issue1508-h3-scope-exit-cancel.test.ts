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
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import {
  resolveFlaGraphicEditTarget,
  type FlaGraphicEditTarget,
} from '../../src/renderer/features/canvas/flaGraphicEditScope';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import {
  PROJECT_ROOT,
  buildThreeFrameNativeProject,
  definitionOf,
  identity,
} from '../helpers/nativeFrameTargetFixtures';
import { UNUSED_MEDIA_ASSET_ID } from '../helpers/nativeGraphicProject';

/**
 * Issue #1508 H3 (follow-up of #1507 G4) — leaving/relocating the FLA Graphic
 * edit scope must run the existing full transform-gesture cancel chain.
 *
 * The real `CanvasStage`, real stores, real Layer service and real History are
 * mounted; only the Konva rendering substrate and the Electron image reader are
 * faithful fakes. Escape-exit from instance edit and enter/pop of a nested
 * scope keep `targetKey`, edit mode, internal time and revision unchanged, so
 * this file proves the edit-active/scope-path changes themselves cancel a live
 * drag/rotate-scale preview: Canvas ownership is revoked first, the real Konva
 * drag/transform is stopped, the authored matrix is restored and the native
 * cancel listeners are removed — with no Project/dirty/revision/History write.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class SilentResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver =
  SilentResizeObserver;

/* ------------------------------------------------------------------------- *
 * Konva substrate mock — identical contract to the #1507 G2/G4 production
 * harness: a real component tree over Konva-like fake nodes, so the production
 * ref / absolute-transform / stopDrag / stopTransform paths really execute.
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

const SCOPED_GROUP_ID = 'frame-0-group';
const SCOPED_CHILD_ID = 'frame-0-node';

interface FakeNode {
  __attrs: Record<string, number>;
  __props: Record<string, unknown>;
  __dragging: boolean;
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

/**
 * Frame 0 wraps its bitmap in one real Group so an enter/pop nested scope is
 * exercised by the production projection; frames 1/2 stay plain.
 */
function buildScopedNativeProject(): HarnessFixture {
  const base = buildThreeFrameNativeProject();
  const definition = definitionOf(base.project, base.animationId);
  const frames = definition.structure!.frames.map((frame) =>
    frame.ordinal === 0
      ? {
          ...frame,
          layers: [
            {
              name: frame.layers[0]!.name,
              nodes: [
                {
                  type: 'group' as const,
                  id: SCOPED_GROUP_ID,
                  drawOrder: 0,
                  localTransform: identity(31, 17),
                  groupId: 'scoped-group',
                  children: [
                    {
                      type: 'bitmap' as const,
                      id: SCOPED_CHILD_ID,
                      authored: 'native' as const,
                      drawOrder: 0,
                      localTransform: identity(12, 5),
                      bitmapRef: '星形-1.png',
                      assetId: UNUSED_MEDIA_ASSET_ID,
                    },
                  ],
                },
              ],
            },
          ],
        }
      : frame,
  );
  const project = ProjectSchema.parse({
    ...base.project,
    animations: [
      { ...definition, structure: { ...definition.structure!, frames } },
    ],
  });
  return { ...base, project };
}

function mountCanvasStage(projectFixture?: HarnessFixture): Harness {
  const fixture: HarnessFixture = projectFixture ?? buildThreeFrameNativeProject();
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

/** Activates a real instance-mode edit session through the one selection store. */
function activateInstanceSession(
  harness: Harness,
  exposureFrameOrdinal: number,
  nodePath: readonly string[],
): FlaGraphicEditTarget {
  const live = editorProjectStore.getSnapshot()!.project;
  const target = targetFor(harness, live, exposureFrameOrdinal);
  act(() => {
    selectionStore.setStructuredEditScope({
      targetKey: target.key,
      sessionKey: target.sessionKey,
      editMode: 'instance',
      frameOrdinal: target.frameOrdinal,
      path: [],
    });
    selectionStore.setSelectedStructuredNodeSelection([...nodePath]);
  });
  return target;
}

function stageElement(harness: Harness): HTMLElement {
  const stage = harness.container.querySelector<HTMLElement>(
    '#project-canvas-stage',
  );
  if (!stage) throw new Error('missing project canvas stage');
  return stage;
}

function pressEscape(harness: Harness): void {
  const stage = stageElement(harness);
  act(() => {
    stage.focus({ preventScroll: true });
    stage.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

function startDrag(harness: Harness, nodeName: string): FakeNode {
  const { node, props } = konvaElement(harness.container, nodeName);
  expect(props.draggable).toBe(true);
  // Real Konva marks the node dragging between dragstart and dragend.
  node.__dragging = true;
  act(() => {
    (props.onDragStart as (event: unknown) => void)(eventFor(node));
  });
  return node;
}

function moveDrag(
  harness: Harness,
  nodeName: string,
  node: FakeNode,
  dx: number,
  dy: number,
): void {
  const authoredX = node.x();
  const authoredY = node.y();
  node.setAttrs({ x: authoredX + dx, y: authoredY + dy });
  const { props } = konvaElement(harness.container, nodeName);
  act(() => {
    (props.onDragMove as (event: unknown) => void)(eventFor(node));
  });
}

function endDrag(harness: Harness, nodeName: string, node: FakeNode): void {
  node.__dragging = false;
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

function previewTransform(
  harness: Harness,
  nodeName: string,
  node: FakeNode,
  attrs: Record<string, number>,
): void {
  node.setAttrs(attrs);
  const { props } = konvaElement(harness.container, nodeName);
  act(() => {
    (props.onTransform as (event: unknown) => void)(eventFor(node));
  });
}

interface StaleGestureHandlers {
  readonly dragMove: ((event: unknown) => void) | undefined;
  readonly dragEnd: ((event: unknown) => void) | undefined;
  readonly transform: ((event: unknown) => void) | undefined;
  readonly transformEnd: ((event: unknown) => void) | undefined;
}

/**
 * Captures the handlers a delayed Konva event would still hold. Used after the
 * projection unmounted or the node stopped being transformable, where the
 * current props no longer expose drag/transform handlers.
 */
function staleHandlers(harness: Harness, nodeName: string): StaleGestureHandlers {
  const { props } = konvaElement(harness.container, nodeName);
  return {
    dragMove: props.onDragMove as ((event: unknown) => void) | undefined,
    dragEnd: props.onDragEnd as ((event: unknown) => void) | undefined,
    transform: props.onTransform as ((event: unknown) => void) | undefined,
    transformEnd: props.onTransformEnd as ((event: unknown) => void) | undefined,
  };
}

/** Delivers a late move/end from a cancelled drag on its old Konva node. */
function lateDrag(
  stale: StaleGestureHandlers,
  node: FakeNode,
  dx: number,
  dy: number,
): void {
  node.setAttrs({ x: node.x() + dx, y: node.y() + dy });
  act(() => {
    stale.dragMove?.(eventFor(node));
    stale.dragEnd?.(eventFor(node));
  });
}

function doubleClickNode(harness: Harness, nodeName: string): void {
  const { node, props } = konvaElement(harness.container, nodeName);
  act(() => {
    (props.onDblClick as (event: unknown) => void)(eventFor(node));
  });
}

function clickNode(harness: Harness, nodeName: string): void {
  const { props } = konvaElement(harness.container, nodeName);
  act(() => {
    (props.onClick as (event: unknown) => void)({ cancelBubble: false });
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

function projectJson(): string {
  return JSON.stringify(editorProjectStore.getSnapshot()!.project);
}

function countCalls(
  spy: { mock: { calls: unknown[][] } },
  type: string,
): number {
  return spy.mock.calls.filter(([eventName]) => eventName === type).length;
}

afterEach(() => {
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
 * H3 — Escape exit from instance edit.
 * ------------------------------------------------------------------------- */

describe('issue #1508 H3 edit-active/scope-path gesture cancel', () => {
  it('cancels a live instance-edit drag and rotate/scale on Escape without writing', () => {
    const harness = mountCanvasStage();
    activateInstanceSession(harness, 0, ['frame-0-node']);
    const nodeName = 'fla-structure-node-frame-0-node';
    const countsBefore = snapshotCounts();
    const projectBefore = projectJson();
    const addListener = vi.spyOn(window, 'addEventListener');
    const removeListener = vi.spyOn(window, 'removeEventListener');
    try {
      // A real drag preview.
      const dragged = startDrag(harness, nodeName);
      const authored = { x: dragged.x(), y: dragged.y() };
      moveDrag(harness, nodeName, dragged, 40, 10);
      expect(dragged.x()).toBe(authored.x + 40);
      expect(dragged.y()).toBe(authored.y + 10);
      expect(countCalls(addListener, 'pointercancel')).toBe(1);
      expect(countCalls(addListener, 'touchcancel')).toBe(1);
      // The handlers a delayed Konva event would still hold.
      const stale = staleHandlers(harness, nodeName);

      // Escape leaves instance edit: targetKey/mode/internal time/revision are
      // unchanged, only the edit-active state changed.
      pressEscape(harness);
      expect(selectionStore.getStructuredEditScope()).toBeNull();
      expect(selectionStore.getSelectedStructuredNodePath()).toBeNull();

      // The existing full cancel chain ran: real Konva drag stopped, authored
      // matrix restored, native listeners removed, nothing written.
      expect(dragged.isDragging()).toBe(false);
      expect(dragged.x()).toBe(authored.x);
      expect(dragged.y()).toBe(authored.y);
      expect(countCalls(removeListener, 'pointercancel')).toBe(1);
      expect(countCalls(removeListener, 'touchcancel')).toBe(1);
      expect(snapshotCounts()).toEqual(countsBefore);
      expect(projectJson()).toBe(projectBefore);

      // A late move/end from the cancelled gesture writes nothing.
      lateDrag(stale, dragged, 90, 90);
      expect(snapshotCounts()).toEqual(countsBefore);
      expect(projectJson()).toBe(projectBefore);

      // Re-entering instance edit and starting a rotation/scale preview, then
      // Escape again, must cancel the same way.
      activateInstanceSession(harness, 0, ['frame-0-node']);
      const rotating = startTransform(harness, nodeName);
      previewTransform(harness, nodeName, rotating, {
        rotation: 15,
        scaleX: 1.2,
        scaleY: 1.2,
      });
      expect(rotating.__attrs.rotation).toBeCloseTo(15, 6);
      const staleTransform = staleHandlers(harness, nodeName);
      pressEscape(harness);
      expect(rotating.__attrs.rotation).toBeCloseTo(0, 6);
      expect(rotating.__attrs.scaleX).toBeCloseTo(1, 6);
      expect(rotating.__attrs.scaleY).toBeCloseTo(1, 6);
      expect(countCalls(removeListener, 'pointercancel')).toBe(2);
      expect(countCalls(removeListener, 'touchcancel')).toBe(2);
      expect(snapshotCounts()).toEqual(countsBefore);
      act(() => {
        staleTransform.transformEnd?.(eventFor(rotating));
      });
      expect(snapshotCounts()).toEqual(countsBefore);

      // A later legal gesture commits exactly once, and one Undo restores the
      // exact formal project.
      activateInstanceSession(harness, 0, ['frame-0-node']);
      const fresh = startDrag(harness, nodeName);
      moveDrag(harness, nodeName, fresh, 25, -5);
      endDrag(harness, nodeName, fresh);
      expect(snapshotCounts().undoCount).toBe(countsBefore.undoCount + 1);
      expect(snapshotCounts().dirty).toBe(true);
      act(() => {
        expect(editorProjectStore.undo()).toBe(true);
      });
      expect(projectJson()).toBe(projectBefore);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(
        countsBefore.undoCount,
      );
    } finally {
      addListener.mockRestore();
      removeListener.mockRestore();
    }
  });

  /* ----------------------------------------------------------------------- *
   * H3 — enter / pop nested scope.
   * ----------------------------------------------------------------------- */

  it('cancels a transform preview when entering a nested scope and a drag when popping it', () => {
    const harness = mountCanvasStage(buildScopedNativeProject());
    activateInstanceSession(harness, 0, [SCOPED_GROUP_ID]);
    const groupName = `fla-structure-node-${SCOPED_GROUP_ID}`;
    const countsBefore = snapshotCounts();
    const projectBefore = projectJson();
    const addListener = vi.spyOn(window, 'addEventListener');
    const removeListener = vi.spyOn(window, 'removeEventListener');
    try {
      // Real rotate/scale preview on the Group at the root scope.
      const rotating = startTransform(harness, groupName);
      previewTransform(harness, groupName, rotating, {
        rotation: 12,
        scaleX: 1.25,
        scaleY: 1.25,
      });
      expect(rotating.__attrs.rotation).toBeCloseTo(12, 6);
      expect(countCalls(addListener, 'pointercancel')).toBe(1);
      const staleTransform = staleHandlers(harness, groupName);

      // Enter the nested scope through the real double-click handler. The
      // target key, mode, internal time and revision do not change.
      const scopeBefore = selectionStore.getStructuredEditScope();
      doubleClickNode(harness, groupName);
      expect(selectionStore.getStructuredEditScope()?.path).toEqual([
        SCOPED_GROUP_ID,
      ]);
      expect(selectionStore.getStructuredEditScope()?.targetKey).toBe(
        scopeBefore?.targetKey,
      );
      expect(selectionStore.getSelectedStructuredNodePath()).toBeNull();

      // The transform was really stopped and its authored matrix restored.
      expect(rotating.__attrs.rotation).toBeCloseTo(0, 6);
      expect(rotating.__attrs.scaleX).toBeCloseTo(1, 6);
      expect(rotating.__attrs.scaleY).toBeCloseTo(1, 6);
      expect(countCalls(removeListener, 'pointercancel')).toBe(1);
      expect(countCalls(removeListener, 'touchcancel')).toBe(1);
      expect(snapshotCounts()).toEqual(countsBefore);
      expect(projectJson()).toBe(projectBefore);
      act(() => {
        staleTransform.transformEnd?.(eventFor(rotating));
      });
      expect(snapshotCounts()).toEqual(countsBefore);

      // In the nested scope the child is directly editable: start a drag
      // preview, then Escape pops back to the parent scope.
      const childName = `fla-structure-node-${SCOPED_CHILD_ID}`;
      clickNode(harness, childName);
      expect(selectionStore.getSelectedStructuredNodePath()).toEqual([
        SCOPED_GROUP_ID,
        SCOPED_CHILD_ID,
      ]);
      const child = startDrag(harness, childName);
      const childAuthored = { x: child.x(), y: child.y() };
      moveDrag(harness, childName, child, 30, 20);
      expect(child.x()).toBe(childAuthored.x + 30);
      const staleDrag = staleHandlers(harness, childName);
      pressEscape(harness);
      expect(selectionStore.getStructuredEditScope()?.path).toEqual([]);
      expect(child.isDragging()).toBe(false);
      expect(child.x()).toBe(childAuthored.x);
      expect(child.y()).toBe(childAuthored.y);
      expect(countCalls(removeListener, 'pointercancel')).toBe(2);
      expect(snapshotCounts()).toEqual(countsBefore);
      expect(projectJson()).toBe(projectBefore);
      // Late move/end from the popped scope never writes nor reclaims.
      lateDrag(staleDrag, child, 80, 80);
      expect(snapshotCounts()).toEqual(countsBefore);
      expect(projectJson()).toBe(projectBefore);

      // A legal gesture after the scope changes commits once and one Undo
      // restores the exact formal project.
      clickNode(harness, groupName);
      const fresh = startDrag(harness, groupName);
      moveDrag(harness, groupName, fresh, 18, 6);
      endDrag(harness, groupName, fresh);
      expect(snapshotCounts().undoCount).toBe(countsBefore.undoCount + 1);
      act(() => {
        expect(editorProjectStore.undo()).toBe(true);
      });
      expect(projectJson()).toBe(projectBefore);
    } finally {
      addListener.mockRestore();
      removeListener.mockRestore();
    }
  });

  /* ----------------------------------------------------------------------- *
   * H3 — cancel old gesture -> start new gesture -> old move/end is late.
   * ----------------------------------------------------------------------- */

  it('never gives a cancelled gesture late move/end to the next gesture on the same path', () => {
    const harness = mountCanvasStage();
    activateInstanceSession(harness, 0, ['frame-0-node']);
    const nodeName = 'fla-structure-node-frame-0-node';
    const countsBefore = snapshotCounts();

    // Old gesture: real preview, then Escape cancels it. The projection is
    // unmounted, so only a delayed Konva event on the old node can still reach
    // these handlers.
    const oldNode = startDrag(harness, nodeName);
    moveDrag(harness, nodeName, oldNode, 40, 10);
    const stale = staleHandlers(harness, nodeName);
    pressEscape(harness);
    expect(snapshotCounts()).toEqual(countsBefore);

    // New gesture on the SAME node path, after the projection remounted.
    activateInstanceSession(harness, 0, ['frame-0-node']);
    const fresh = startDrag(harness, nodeName);
    expect(fresh).not.toBe(oldNode);
    moveDrag(harness, nodeName, fresh, 10, 4);

    // Late old move/end arrive after the new gesture owns the same path.
    lateDrag(stale, oldNode, 50, 50);
    // The old events must not commit or clear the new gesture.
    expect(snapshotCounts()).toEqual(countsBefore);

    // The new gesture is still live: its next real end commits exactly once.
    moveDrag(harness, nodeName, fresh, 6, 3);
    endDrag(harness, nodeName, fresh);
    expect(snapshotCounts().undoCount).toBe(countsBefore.undoCount + 1);
    act(() => {
      expect(editorProjectStore.undo()).toBe(true);
    });
    expect(snapshotCounts().undoCount).toBe(countsBefore.undoCount);
  });
});
