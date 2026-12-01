// @vitest-environment happy-dom
import {
  act,
  createElement,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  evaluatePinWarpMesh,
  pinWarpRectForImage,
  seedPinWarpPoints,
  type EvaluatedPinWarpMesh,
  type PinWarpPoint,
} from '../../src/domain';
import { defaultLayerVisualEffects } from '../../src/domain/models/layerVisualEffects';
import { PinWarpEditorLayer } from '../../src/renderer/features/canvas/PinWarpEditorLayer';
import type {
  SelectableLayerPinWarp,
  SelectableLayerPinWarpEditing,
} from '../../src/renderer/features/canvas/SelectableLayer';
import { resolvePinWarpDrawBounds } from '../../src/renderer/stage/pinWarpCanvas';
import type { LayerVisualEffects } from '../../src/domain/models/layerVisualEffects';

/**
 * #1479 G2: a pin-drag gesture owns an explicit {sessionId, shotId, layerId,
 * timeMs} descriptor captured on `dragstart`. These tests drive the real
 * component listener path (mocked Konva primitives) and a real `window`
 * `pointercancel` event to prove that a seek, a Layer switch, leaving editing
 * and a real cancellation write nothing and leave no stale draft.
 */
const cacheCalls = vi.hoisted(
  () =>
    [] as Array<{
      bounds: { x: number; y: number; width: number; height: number };
      effects: unknown;
    }>,
);
const nodeProps = vi.hoisted(
  () => new WeakMap<HTMLElement, Record<string, unknown>>(),
);

vi.mock('react-konva', async () => {
  const { createElement: element, forwardRef: forward } = await import('react');
  type MockProps = Record<string, unknown>;
  const makePrimitive = (kind: string) =>
    forward<HTMLDivElement, MockProps>(function KonvaPrimitive(props, ref) {
      return element(
        'div',
        {
          'data-konva-kind': kind,
          'data-konva-name':
            typeof props.name === 'string' ? props.name : kind,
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
    Line: makePrimitive('Line'),
    Rect: makePrimitive('Rect'),
    Shape: makePrimitive('Shape'),
  };
});

vi.mock('../../src/renderer/stage/layerVisualEffects', () => ({
  cacheLayerVisualEffects: (
    _node: unknown,
    bounds: { x: number; y: number; width: number; height: number },
    effects: unknown,
  ) => {
    cacheCalls.push({ bounds: { ...bounds }, effects });
  },
}));

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

const IMAGE_RECT = pinWarpRectForImage(400, 300)!;
const MESH = { columns: 3, rows: 2 };
const PLAIN_BOUNDS = { ...IMAGE_RECT };
const LAYER_ID = 'layer-a';
const OTHER_LAYER_ID = 'layer-b';
const SHOT_ID = 'shot-1';
const FRAME_A = 500;
const FRAME_B = 1_000;
const EFFECTS: LayerVisualEffects = {
  ...defaultLayerVisualEffects,
  blur: 3,
  glow: { radius: 6, color: '#fff4ad' },
};

function evaluatedMesh(pins: readonly PinWarpPoint[]): EvaluatedPinWarpMesh {
  const result = evaluatePinWarpMesh({
    restPins: seedPinWarpPoints(IMAGE_RECT),
    pins,
    mesh: MESH,
    rect: IMAGE_RECT,
  });
  if (result.status !== 'valid') throw new Error('Expected a valid mesh.');
  return result.mesh;
}

function pinWarpFixture(): SelectableLayerPinWarp {
  const restPins = seedPinWarpPoints(IMAGE_RECT);
  return {
    mesh: MESH,
    restPins,
    pins: restPins,
    rect: IMAGE_RECT,
    committed: evaluatedMesh(restPins),
  };
}

function editingAt(
  timeMs: number,
  overrides: Partial<SelectableLayerPinWarpEditing> = {},
): SelectableLayerPinWarpEditing {
  return {
    enabled: true,
    pinRadius: 8,
    shotId: SHOT_ID,
    timeMs,
    onCommitPin: vi.fn(),
    ...overrides,
  };
}

interface RenderHandle {
  container: HTMLDivElement;
  root: Root;
  props: ComponentProps<typeof PinWarpEditorLayer>;
  rerender: (
    overrides: Partial<ComponentProps<typeof PinWarpEditorLayer>>,
  ) => void;
  unmount: () => void;
}

const mounted: RenderHandle[] = [];

function renderLayer(
  overrides: Partial<ComponentProps<typeof PinWarpEditorLayer>> = {},
): RenderHandle {
  const props: ComponentProps<typeof PinWarpEditorLayer> = {
    canSelect: true,
    editing: editingAt(FRAME_A),
    effects: EFFECTS,
    image: {} as HTMLImageElement,
    layerId: LAYER_ID,
    onSelect: vi.fn(),
    pinWarp: pinWarpFixture(),
    plainBounds: PLAIN_BOUNDS,
    ...overrides,
  };
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(createElement(PinWarpEditorLayer, props)));
  const handle: RenderHandle = {
    container,
    props,
    root,
    rerender: (next) => {
      act(() =>
        root.render(
          createElement(PinWarpEditorLayer, { ...props, ...next }),
        ),
      );
    },
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
  mounted.push(handle);
  return handle;
}

function propsOf(node: HTMLElement): Record<string, unknown> {
  const props = nodeProps.get(node);
  if (!props) throw new Error('Missing mocked Konva props.');
  return props;
}

function pinNode(container: HTMLElement, pinIndex: number): HTMLElement {
  const nodes = [
    ...container.querySelectorAll<HTMLElement>(
      '[data-konva-name="pin-warp-pin"]',
    ),
  ];
  const node = nodes[pinIndex];
  if (!node) throw new Error(`Missing pin handle #${pinIndex}`);
  return node;
}

function handlerFor(
  container: HTMLElement,
  pinIndex: number,
  name: 'onDragStart' | 'onDragMove' | 'onDragEnd',
): (event: unknown) => void {
  const handler = propsOf(pinNode(container, pinIndex))[name];
  if (typeof handler !== 'function') {
    throw new Error(`Missing ${name} handler.`);
  }
  return handler as (event: unknown) => void;
}

function pointTarget(point: PinWarpPoint) {
  return { x: () => point.x, y: () => point.y, getStage: () => null };
}

function beginDrag(container: HTMLElement, pinIndex: number): void {
  const target = pointTarget({ x: 0, y: 0 });
  act(() =>
    handlerFor(container, pinIndex, 'onDragStart')({
      cancelBubble: false,
      target,
    }),
  );
}

function moveDrag(
  container: HTMLElement,
  pinIndex: number,
  point: PinWarpPoint,
): void {
  act(() =>
    handlerFor(container, pinIndex, 'onDragMove')({
      cancelBubble: false,
      target: pointTarget(point),
    }),
  );
}

function endDrag(
  container: HTMLElement,
  pinIndex: number,
  point: PinWarpPoint,
): void {
  act(() =>
    handlerFor(container, pinIndex, 'onDragEnd')({
      cancelBubble: false,
      target: pointTarget(point),
    }),
  );
}

function committedBounds(pinWarp: SelectableLayerPinWarp): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  return resolvePinWarpDrawBounds(PLAIN_BOUNDS, pinWarp.committed);
}

function pinOverlay(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>(
    '[data-konva-name="pin-warp-interaction-overlay"]',
  );
}

beforeEach(() => {
  cacheCalls.length = 0;
});

afterEach(() => {
  for (const handle of mounted.splice(0)) handle.unmount();
});

describe('pin-warp drag session ownership and time (#1479 G2)', () => {
  it('previews the first drag frame even when dragstart and dragmove share one tick', () => {
    const pinWarp = pinWarpFixture();
    const handle = renderLayer({ pinWarp, editing: editingAt(FRAME_A) });
    const pin = pinWarp.pins[1]!;
    const dragged = { x: pin.x + 30, y: pin.y + 20 };
    const committed = committedBounds(pinWarp);
    // Konva's DragAndDrop fires `dragstart` and the first `dragmove` inside the
    // same native event, before React can re-render. The handler references are
    // therefore still the pre-drag ones; the session ref must already be live.
    const onDragStart = handlerFor(handle.container, 1, 'onDragStart');
    const onDragMove = handlerFor(handle.container, 1, 'onDragMove');

    act(() => {
      onDragStart({ cancelBubble: false, target: pointTarget(dragged) });
      onDragMove({ cancelBubble: false, target: pointTarget(dragged) });
    });

    expect(cacheCalls[cacheCalls.length - 1]!.bounds).not.toEqual(committed);
  });

  it('writes nothing after seeking to another frame with the same pose, then edits from the committed state', () => {
    const pinWarp = pinWarpFixture();
    const onCommitPin = vi.fn();
    const handle = renderLayer({
      pinWarp,
      editing: editingAt(FRAME_A, { onCommitPin }),
    });
    const pin = pinWarp.pins[1]!;
    const dragged = { x: pin.x + 40, y: pin.y + 30 };
    const committed = committedBounds(pinWarp);

    beginDrag(handle.container, 1);
    moveDrag(handle.container, 1, dragged);
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).not.toEqual(committed);

    // Worst case for a late dragend: the handler reference from before the seek.
    const staleDragEnd = handlerFor(handle.container, 1, 'onDragEnd');

    // The user seeks to another frame with the identical visual pose while
    // still holding the handle. The same committed pins keep the old draft key
    // valid, so only the session descriptor can invalidate it.
    handle.rerender({ editing: editingAt(FRAME_B, { onCommitPin }) });
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).toEqual(committed);
    expect(pinOverlay(handle.container)).not.toBeNull();

    act(() =>
      staleDragEnd({ cancelBubble: false, target: pointTarget(dragged) }),
    );
    endDrag(handle.container, 1, dragged);
    expect(onCommitPin).not.toHaveBeenCalled();

    // A fresh gesture on frame B starts from the committed pose and commits
    // exactly once, bound to frame B.
    const fresh = { x: pin.x - 30, y: pin.y + 45 };
    beginDrag(handle.container, 1);
    moveDrag(handle.container, 1, fresh);
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).not.toEqual(committed);
    endDrag(handle.container, 1, fresh);
    endDrag(handle.container, 1, fresh);

    expect(onCommitPin).toHaveBeenCalledTimes(1);
    expect(onCommitPin.mock.calls[0]!.slice(0, 2)).toEqual([1, fresh]);
    expect(onCommitPin.mock.calls[0]![2]).toMatchObject({
      shotId: SHOT_ID,
      layerId: LAYER_ID,
      timeMs: FRAME_B,
    });
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).toEqual(committed);
  });
});

describe('pin-warp drag session cancellation (#1479 G2)', () => {
  it.each(['seek', 'pointercancel'] as const)(
    'stops and restores the actual dragged handle on %s without committing',
    (reason) => {
      const pinWarp = pinWarpFixture();
      const onCommitPin = vi.fn();
      const handle = renderLayer({
        pinWarp,
        editing: editingAt(FRAME_A, { onCommitPin }),
      });
      const pin = pinWarp.pins[1]!;
      const moved = { x: pin.x + 30, y: pin.y + 20 };
      let actualPosition = { ...pin };
      let dragging = true;
      const batchDraw = vi.fn();
      const target = {
        x: () => actualPosition.x,
        y: () => actualPosition.y,
        getStage: () => ({}),
        getLayer: () => ({ batchDraw }),
        isDragging: () => dragging,
        position: vi.fn((point: PinWarpPoint) => {
          actualPosition = { ...point };
        }),
        stopDrag: vi.fn((): void => {
          dragging = false;
          // Konva stopDrag synchronously emits dragend.
          handlerFor(handle.container, 1, 'onDragEnd')({
            cancelBubble: false,
            target,
          });
        }),
      };

      act(() => {
        handlerFor(handle.container, 1, 'onDragStart')({
          cancelBubble: false,
          target,
        });
      });
      actualPosition = moved;
      act(() => {
        handlerFor(handle.container, 1, 'onDragMove')({
          cancelBubble: false,
          target,
        });
      });
      expect(cacheCalls[cacheCalls.length - 1]!.bounds)
        .not.toEqual(committedBounds(pinWarp));

      if (reason === 'seek') {
        handle.rerender({ editing: editingAt(FRAME_B, { onCommitPin }) });
      } else {
        act(() => window.dispatchEvent(new Event('pointercancel')));
      }

      expect(target.stopDrag).toHaveBeenCalledTimes(1);
      expect(target.isDragging()).toBe(false);
      expect(actualPosition).toEqual(pin);
      expect(batchDraw).toHaveBeenCalled();
      expect(cacheCalls[cacheCalls.length - 1]!.bounds)
        .toEqual(committedBounds(pinWarp));
      // A real Konva node is no longer draggable by this old gesture.
      if (target.isDragging()) actualPosition = moved;
      endDrag(handle.container, 1, moved);
      expect(actualPosition).toEqual(pin);
      expect(onCommitPin).not.toHaveBeenCalled();
    },
  );

  it('cancels on a real window pointercancel event and ignores the late dragend', () => {
    const pinWarp = pinWarpFixture();
    const onCommitPin = vi.fn();
    const handle = renderLayer({
      pinWarp,
      editing: editingAt(FRAME_A, { onCommitPin }),
    });
    const pin = pinWarp.pins[1]!;
    const dragged = { x: pin.x + 25, y: pin.y - 35 };
    const committed = committedBounds(pinWarp);

    beginDrag(handle.container, 1);
    moveDrag(handle.container, 1, dragged);
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).not.toEqual(committed);

    // Real DOM cancellation path: Konva's Stage listens to native
    // `pointercancel` on its content element, so it bubbles to `window`.
    act(() => {
      window.dispatchEvent(new Event('pointercancel'));
    });
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).toEqual(committed);

    // A cancelled gesture must not be revivable by later stale handle events.
    moveDrag(handle.container, 1, { x: pin.x + 60, y: pin.y });
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).toEqual(committed);
    endDrag(handle.container, 1, dragged);
    expect(onCommitPin).not.toHaveBeenCalled();

    // The handles stay available for the next (valid) gesture.
    expect(pinOverlay(handle.container)).not.toBeNull();
    beginDrag(handle.container, 1);
    moveDrag(handle.container, 1, dragged);
    endDrag(handle.container, 1, dragged);
    expect(onCommitPin).toHaveBeenCalledTimes(1);
    expect(onCommitPin.mock.calls[0]![2]).toMatchObject({ timeMs: FRAME_A });
  });

  it('cancels when editing ends mid-drag and ignores a late stale dragend', () => {
    const pinWarp = pinWarpFixture();
    const onCommitPin = vi.fn();
    const handle = renderLayer({
      pinWarp,
      editing: editingAt(FRAME_A, { onCommitPin }),
    });
    const pin = pinWarp.pins[1]!;
    const dragged = { x: pin.x + 20, y: pin.y + 20 };
    const committed = committedBounds(pinWarp);

    beginDrag(handle.container, 1);
    moveDrag(handle.container, 1, dragged);
    const staleDragEnd = handlerFor(handle.container, 1, 'onDragEnd');

    // Exit editing (Escape / selection cleared / camera tool) removes the
    // overlay; Konva's node removal would synchronously fire the stored
    // dragend, so the session must already be disarmed by then.
    handle.rerender({ editing: null });
    expect(pinOverlay(handle.container)).toBeNull();
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).toEqual(committed);

    act(() =>
      staleDragEnd({ cancelBubble: false, target: pointTarget(dragged) }),
    );
    expect(onCommitPin).not.toHaveBeenCalled();

    // Re-entering editing allows a fresh, owned gesture.
    handle.rerender({ editing: editingAt(FRAME_A, { onCommitPin }) });
    beginDrag(handle.container, 1);
    moveDrag(handle.container, 1, dragged);
    // The detached old handle cannot finish or alter this new gesture.
    act(() => staleDragEnd({ cancelBubble: false, target: pointTarget({ x: 99, y: 99 }) }));
    expect(onCommitPin).not.toHaveBeenCalled();
    endDrag(handle.container, 1, dragged);
    expect(onCommitPin).toHaveBeenCalledTimes(1);
  });

  it('cancels when the edited Layer identity changes mid-drag', () => {
    const pinWarp = pinWarpFixture();
    const onCommitPin = vi.fn();
    const handle = renderLayer({
      pinWarp,
      editing: editingAt(FRAME_A, { onCommitPin }),
    });
    const pin = pinWarp.pins[1]!;
    const dragged = { x: pin.x + 15, y: pin.y + 25 };
    const committed = committedBounds(pinWarp);

    beginDrag(handle.container, 1);
    moveDrag(handle.container, 1, dragged);
    const staleDragEnd = handlerFor(handle.container, 1, 'onDragEnd');

    // The canvas reuses this editor child for a different Layer identity; the
    // session descriptor still names layer-a, so the gesture is stale.
    handle.rerender({ layerId: OTHER_LAYER_ID });
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).toEqual(committed);
    act(() =>
      staleDragEnd({ cancelBubble: false, target: pointTarget(dragged) }),
    );
    expect(onCommitPin).not.toHaveBeenCalled();
  });
});
