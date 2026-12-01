// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import {
  act,
  createElement,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import {
  buildEditorStageRenderModel,
  evaluatePinWarpMesh,
  migrateProject,
  pinWarpRectForImage,
  seedPinWarpPoints,
  type EvaluatedPinWarpMesh,
  type PinWarpPoint,
} from '../../src/domain';
import { defaultLayerVisualEffects } from '../../src/domain/models/layerVisualEffects';
import { PinWarpEditorLayer } from '../../src/renderer/features/canvas/PinWarpEditorLayer';
import {
  createPinWarpEditorDraft,
  resolvePinWarpEditorFrame,
  type PinWarpEditSessionDescriptor,
} from '../../src/renderer/features/canvas/pinWarpEditorFrame';
import { SelectableLayer } from '../../src/renderer/features/canvas/SelectableLayer';
import { resolvePinWarpDrawBounds } from '../../src/renderer/stage/pinWarpCanvas';
import type { LayerVisualEffects } from '../../src/domain/models/layerVisualEffects';
import type { SelectableLayerPinWarp } from '../../src/renderer/features/canvas/SelectableLayer';
import type { StageLayerRenderInstruction } from '../../src/shared/stage/layer-render-contract';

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
const LAYER_ID = 'pin-warp-layer';
const SHOT_ID = 'shot-1';
const TIME_MS = 500;
/** The single session the component opens for the first `dragstart`. */
const SESSION: PinWarpEditSessionDescriptor = {
  sessionId: 1,
  shotId: SHOT_ID,
  layerId: LAYER_ID,
  timeMs: TIME_MS,
};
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

interface RenderHandle {
  container: HTMLDivElement;
  root: Root;
  props: ComponentProps<typeof PinWarpEditorLayer>;
  unmount: () => void;
}

const mounted: RenderHandle[] = [];

function renderLayer(
  overrides: Partial<ComponentProps<typeof PinWarpEditorLayer>> = {},
): RenderHandle {
  const props: ComponentProps<typeof PinWarpEditorLayer> = {
    canSelect: true,
    editing: {
      enabled: true,
      pinRadius: 8,
      shotId: SHOT_ID,
      timeMs: TIME_MS,
      onCommitPin: vi.fn(),
    },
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
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
  mounted.push(handle);
  return handle;
}

function effectGroup(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>(
    '[data-konva-name="selectable-layer-effects"]',
  );
}

function pinOverlay(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>(
    '[data-konva-name="pin-warp-interaction-overlay"]',
  );
}

function pinNodes(container: HTMLElement): HTMLElement[] {
  return [
    ...container.querySelectorAll<HTMLElement>('[data-konva-kind="Circle"]'),
  ];
}

function propsOf(node: HTMLElement): Record<string, unknown> {
  const props = nodeProps.get(node);
  if (!props) throw new Error('Missing mocked Konva props.');
  return props;
}

function pointTarget(point: PinWarpPoint) {
  return { x: () => point.x, y: () => point.y, getStage: () => null };
}

function dragPinTo(
  container: HTMLElement,
  pinIndex: number,
  point: PinWarpPoint,
): void {
  // A real gesture always opens a session through `dragstart` first (#1479 G2).
  const onDragStart = propsOf(pinNodes(container)[pinIndex]!).onDragStart as (
    event: unknown,
  ) => void;
  act(() => onDragStart({ cancelBubble: false, target: pointTarget(point) }));
  const onDragMove = propsOf(pinNodes(container)[pinIndex]!).onDragMove as (
    event: unknown,
  ) => void;
  act(() => onDragMove({ cancelBubble: false, target: pointTarget(point) }));
}

function endDragPin(
  container: HTMLElement,
  pinIndex: number,
  point: PinWarpPoint,
): void {
  const onDragEnd = propsOf(pinNodes(container)[pinIndex]!).onDragEnd as (
    event: unknown,
  ) => void;
  act(() => onDragEnd({ cancelBubble: false, target: pointTarget(point) }));
}

beforeEach(() => {
  cacheCalls.length = 0;
});

afterEach(() => {
  for (const handle of mounted.splice(0)) handle.unmount();
});

describe('pin-warp editor live drag with Layer effects (#1472 F2)', () => {
  it('caches the committed bounds and keeps the pin handles outside the effect group', () => {
    const pinWarp = pinWarpFixture();
    const { container } = renderLayer({ pinWarp });
    const effects = effectGroup(container);
    const overlay = pinOverlay(container);

    expect(effects).not.toBeNull();
    expect(effects!.querySelector('[data-konva-kind="Shape"]')).not.toBeNull();
    expect(overlay).not.toBeNull();
    // Handles must not be a descendant of the cached/effected bitmap group, so
    // glow/blur/tint/clip can never touch them.
    expect(effects!.contains(overlay!)).toBe(false);
    expect(effects!.querySelectorAll('[data-konva-kind="Circle"]')).toHaveLength(0);
    expect(overlay!.querySelectorAll('[data-konva-kind="Circle"]')).toHaveLength(6);
    expect(cacheCalls.length).toBeGreaterThan(0);
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).toEqual(
      resolvePinWarpDrawBounds(PLAIN_BOUNDS, pinWarp.committed),
    );
    expect(cacheCalls[cacheCalls.length - 1]!.effects).toBe(EFFECTS);
  });

  it('re-caches the existing effect with the draft mesh bounds on every drag frame', () => {
    const pinWarp = pinWarpFixture();
    const committedBounds = resolvePinWarpDrawBounds(
      PLAIN_BOUNDS,
      pinWarp.committed,
    );
    const { container } = renderLayer({ pinWarp });
    const pin = pinWarp.pins[1]!;
    const first = { x: pin.x + 30, y: pin.y + 24 };
    const second = { x: pin.x - 44, y: pin.y + 70 };
    const firstDraft = createPinWarpEditorDraft(
      null,
      SESSION.sessionId,
      pinWarp,
      1,
      first,
    );
    const firstFrame = resolvePinWarpEditorFrame({
      pinWarp,
      draft: firstDraft,
      plainBounds: PLAIN_BOUNDS,
      session: SESSION,
    });
    const secondDraft = createPinWarpEditorDraft(
      firstDraft,
      SESSION.sessionId,
      pinWarp,
      1,
      second,
    );
    const secondFrame = resolvePinWarpEditorFrame({
      pinWarp,
      draft: secondDraft,
      plainBounds: PLAIN_BOUNDS,
      session: SESSION,
    });

    dragPinTo(container, 1, first);
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).toEqual(
      firstFrame.bounds,
    );
    // The live draft rect differs from the frozen committed rect, and from the
    // next drag frame, so the effect cache is invalidated like a pose change.
    expect(firstFrame.bounds).not.toEqual(committedBounds);

    dragPinTo(container, 1, second);
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).toEqual(
      secondFrame.bounds,
    );
    expect(secondFrame.bounds).not.toEqual(firstFrame.bounds);
  });

  it('commits exactly once on pointer-up and restores the committed effect bounds', () => {
    const pinWarp = pinWarpFixture();
    const onCommitPin = vi.fn();
    const committedBounds = resolvePinWarpDrawBounds(
      PLAIN_BOUNDS,
      pinWarp.committed,
    );
    const { container } = renderLayer({
      pinWarp,
      editing: {
        enabled: true,
        pinRadius: 8,
        shotId: SHOT_ID,
        timeMs: TIME_MS,
        onCommitPin,
      },
    });
    const pin = pinWarp.pins[1]!;
    const dragPoint = { x: pin.x + 18, y: pin.y + 28 };

    dragPinTo(container, 1, dragPoint);
    expect(onCommitPin).not.toHaveBeenCalled();
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).not.toEqual(
      committedBounds,
    );

    endDragPin(container, 1, dragPoint);
    expect(onCommitPin).toHaveBeenCalledTimes(1);
    expect(onCommitPin.mock.calls[0]!.slice(0, 2)).toEqual([1, dragPoint]);
    expect(onCommitPin.mock.calls[0]![2]).toMatchObject({
      shotId: SHOT_ID,
      layerId: LAYER_ID,
      timeMs: TIME_MS,
    });
    // The local draft is dropped even when the parent writes later, so the
    // effect returns to the formal (committed) pose immediately.
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).toEqual(committedBounds);
    expect(pinOverlay(container)).not.toBeNull();
  });

  it('treats a net-zero drag as one no-change pointer-up and leaves no draft bounds', () => {
    const pinWarp = pinWarpFixture();
    const onCommitPin = vi.fn();
    const committedBounds = resolvePinWarpDrawBounds(
      PLAIN_BOUNDS,
      pinWarp.committed,
    );
    const { container } = renderLayer({
      pinWarp,
      editing: {
        enabled: true,
        pinRadius: 8,
        shotId: SHOT_ID,
        timeMs: TIME_MS,
        onCommitPin,
      },
    });
    const pin = pinWarp.pins[1]!;

    dragPinTo(container, 1, { x: pin.x + 25, y: pin.y + 25 });
    dragPinTo(container, 1, { x: pin.x, y: pin.y });
    expect(onCommitPin).not.toHaveBeenCalled();
    endDragPin(container, 1, { x: pin.x, y: pin.y });

    expect(onCommitPin).toHaveBeenCalledTimes(1);
    expect(onCommitPin.mock.calls[0]!.slice(0, 2)).toEqual([
      1,
      { x: pin.x, y: pin.y },
    ]);
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).toEqual(committedBounds);
  });

  it.each(['Escape', 'blur', 'pointercancel'])('cancels %s and ignores late dragend while restoring effect bounds', (reason) => {
    const onCommitPin = vi.fn();
    const pinWarp = pinWarpFixture();
    const { container } = renderLayer({
      pinWarp,
      editing: { enabled: true, pinRadius: 8, shotId: SHOT_ID, timeMs: TIME_MS, onCommitPin },
    });
    const point = { x: pinWarp.pins[1]!.x + 35, y: pinWarp.pins[1]!.y + 35 };
    dragPinTo(container, 1, point);
    const committedBounds = resolvePinWarpDrawBounds(PLAIN_BOUNDS, pinWarp.committed);
    expect(cacheCalls.at(-1)!.bounds).not.toEqual(committedBounds);
    act(() => window.dispatchEvent(reason === 'Escape'
      ? new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
      : new Event(reason)));
    endDragPin(container, 1, point);
    expect(onCommitPin).not.toHaveBeenCalled();
    expect(cacheCalls.at(-1)!.bounds).toEqual(committedBounds);
  });

  it('renders no handles and no overlay while the Layer is not being edited', () => {
    const pinWarp = pinWarpFixture();
    const { container } = renderLayer({ editing: null, pinWarp });

    expect(pinOverlay(container)).toBeNull();
    expect(pinNodes(container)).toHaveLength(0);
    const effects = effectGroup(container);
    expect(effects).not.toBeNull();
    expect(effects!.querySelector('[data-konva-kind="Shape"]')).not.toBeNull();
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).toEqual(
      resolvePinWarpDrawBounds(PLAIN_BOUNDS, pinWarp.committed),
    );
  });

  it('drops a stale draft when editing ends instead of re-showing it later', () => {
    const pinWarp = pinWarpFixture();
    const committedBounds = resolvePinWarpDrawBounds(
      PLAIN_BOUNDS,
      pinWarp.committed,
    );
    const handle = renderLayer({ pinWarp });
    const pin = pinWarp.pins[1]!;
    dragPinTo(handle.container, 1, { x: pin.x + 35, y: pin.y + 35 });
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).not.toEqual(
      committedBounds,
    );

    const updated: ComponentProps<typeof PinWarpEditorLayer> = {
      canSelect: true,
      editing: null,
      effects: EFFECTS,
      image: {} as HTMLImageElement,
      layerId: LAYER_ID,
      onSelect: vi.fn(),
      pinWarp,
      plainBounds: PLAIN_BOUNDS,
    };
    act(() => handle.root.render(createElement(PinWarpEditorLayer, updated)));
    expect(pinOverlay(handle.container)).toBeNull();
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).toEqual(committedBounds);

    act(() =>
      handle.root.render(
        createElement(PinWarpEditorLayer, {
          ...updated,
          editing: {
            enabled: true,
            pinRadius: 8,
            shotId: SHOT_ID,
            timeMs: TIME_MS,
            onCommitPin: vi.fn(),
          },
        }),
      ),
    );
    expect(cacheCalls[cacheCalls.length - 1]!.bounds).toEqual(committedBounds);
    expect(pinOverlay(handle.container)).not.toBeNull();
  });

  it('re-caches when a replaced decoded image arrives even at the same pose', () => {
    const handle = renderLayer();
    const callsAfterMount = cacheCalls.length;
    const nextImage = {} as HTMLImageElement;
    act(() =>
      handle.root.render(
        createElement(PinWarpEditorLayer, { ...handle.props, image: nextImage }),
      ),
    );
    expect(cacheCalls.length).toBeGreaterThan(callsAfterMount);
  });

  it('keeps the handle overlay out of the shared Stage/Preview/Export renderer', () => {
    const stageRenderer = readFileSync(
      'src/renderer/stage/StageRenderer.tsx',
      'utf8',
    );
    expect(stageRenderer).not.toContain('pin-warp-interaction-overlay');
    expect(stageRenderer).not.toContain('PinWarpPins');
    expect(stageRenderer).not.toContain('PinWarpEditorLayer');
  });
});

interface TreeElementProps {
  name?: string;
  effects?: LayerVisualEffects;
  plainBounds?: unknown;
  children?: ReactNode;
}

type TreeElement = ReactElement<TreeElementProps>;

function treeElements(node: ReactNode): TreeElement[] {
  if (Array.isArray(node)) return node.flatMap((child) => treeElements(child));
  if (!node || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return [];
  }
  const element = node as TreeElement;
  return [element, ...treeElements(element.props.children)];
}

function editorStageLayer() {
  const project = migrateProject(exampleProject);
  const shot = project.shots[0]!;
  const model = buildEditorStageRenderModel(project, shot);
  return model.layers.find(({ render }) => render.isBackground)!;
}

function selectableLayerProps(input: {
  pinWarp?: SelectableLayerPinWarp | null;
  effects?: LayerVisualEffects;
}): ComponentProps<typeof SelectableLayer> {
  const stageLayer = editorStageLayer();
  return {
    effects: input.effects,
    image: {} as HTMLImageElement,
    layer: stageLayer.layer,
    nodeRef: { current: null },
    onCommitPosition: vi.fn(),
    onCommitTransform: vi.fn(),
    onError: vi.fn(),
    onSelect: vi.fn(),
    pinWarp: input.pinWarp ?? null,
    pinWarpEditing: input.pinWarp
      ? {
          enabled: true,
          pinRadius: 8,
          shotId: SHOT_ID,
          timeMs: TIME_MS,
          onCommitPin: vi.fn(),
        }
      : null,
    render: stageLayer.render as StageLayerRenderInstruction,
    selected: true,
    visual: stageLayer.visual,
  };
}

describe('SelectableLayer pin-warp effect-cache wiring (#1472 F2)', () => {
  it('lets the pin-warp editor child own the Layer effects instead of double-wrapping it', () => {
    const pinWarp = pinWarpFixture();
    const props = selectableLayerProps({ effects: EFFECTS, pinWarp });
    const elements = treeElements(SelectableLayer(props));
    const effectGroups = elements.filter(
      (element) => element.props?.name === 'selectable-layer-effects',
    );
    const editorLayers = elements.filter(
      (element) => element.type === PinWarpEditorLayer,
    );

    expect(editorLayers).toHaveLength(1);
    expect(editorLayers[0]!.props.effects).toBe(EFFECTS);
    expect(editorLayers[0]!.props.plainBounds).toEqual(
      props.visual!.combinedLocalBounds,
    );
    // The generic effects wrapper would freeze the bitmap at the committed
    // bounds; the draft-aware child replaces it for a warped Layer.
    expect(effectGroups).toHaveLength(0);
  });

  it('keeps a non-warp Layer inside the existing effects wrapper', () => {
    const props = selectableLayerProps({ effects: EFFECTS });
    const elements = treeElements(SelectableLayer(props));
    const effectGroups = elements.filter(
      (element) => element.props?.name === 'selectable-layer-effects',
    );

    expect(effectGroups).toHaveLength(1);
    expect(
      elements.some((element) => element.type === PinWarpEditorLayer),
    ).toBe(false);
    // Non-warp Layers keep the exact #1471 bounds contract.
    expect(effectGroups[0]!.props).toMatchObject({
      name: 'selectable-layer-effects',
    });
  });

  it('keeps non-warp Layers unchanged when no effects are set', () => {
    const props = selectableLayerProps({});
    const elements = treeElements(SelectableLayer(props));
    expect(
      elements.some((element) => element.props?.name === 'selectable-layer-effects'),
    ).toBe(false);
    expect(
      elements.some((element) => element.type === PinWarpEditorLayer),
    ).toBe(false);
  });
});
