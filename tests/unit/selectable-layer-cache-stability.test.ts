// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type Konva from 'konva';
import {
  InteractiveSelectableLayer,
  SelectableLayer,
} from '../../src/renderer/features/canvas/SelectableLayer';
import { defaultLayerVisualEffects } from '../../src/domain/models/layerVisualEffects';
import type { Layer, LayerVisualParts } from '../../src/domain';
import type { StageLayerRenderInstruction } from '../../src/shared/stage/layer-render-contract';

function makeLayer(): Layer {
  return {
    id: '20000000-0000-4000-8000-000000000001',
    name: 'Glow Layer',
    source: {
      kind: 'asset',
      assetId: '20000000-0000-4000-8000-000000000002',
    },
    anchor: 'center',
    zIndex: 1,
    x: 400,
    y: 300,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    visible: true,
    locked: false,
    flipX: false,
  };
}

function makeRender(overrides: Partial<StageLayerRenderInstruction> = {}): StageLayerRenderInstruction {
  const base: StageLayerRenderInstruction = {
    id: '20000000-0000-4000-8000-000000000001',
    assetId: '20000000-0000-4000-8000-000000000002',
    x: 400,
    y: 300,
    offsetX: 50,
    offsetY: 50,
    width: 100,
    height: 100,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    visible: true,
    zIndex: 1,
    isBackground: false,
    listening: false,
    coverScale: null,
  };
  return { ...base, ...overrides };
}

function makeImage(width = 100, height = 100): HTMLImageElement {
  return { naturalWidth: width, naturalHeight: height, complete: true } as unknown as HTMLImageElement;
}

function findNamedElement(
  node: React.ReactNode,
  targetName: string,
): React.ReactElement<{ name?: string; ref?: unknown; children?: React.ReactNode }> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findNamedElement(item, targetName);
      if (found) return found;
    }
    return null;
  }
  if (React.isValidElement(node)) {
    const props = node.props as { name?: string; ref?: unknown; children?: React.ReactNode };
    if (props.name === targetName) return node as React.ReactElement<{ name?: string; ref?: unknown; children?: React.ReactNode }>;
    return findNamedElement(props.children, targetName);
  }
  return null;
}

function createMockKonvaGroup() {
  let cached = false;
  const layer = { batchDraw: vi.fn(), drawHit: vi.fn() };
  const node = {
    cache: vi.fn(() => { cached = true; }),
    clearCache: vi.fn(() => { cached = false; }),
    isCached: vi.fn(() => cached),
    filters: vi.fn(),
    globalCompositeOperation: vi.fn(),
    getLayer: vi.fn(() => layer),
    _drawCachedSceneCanvas: vi.fn(),
  };
  return { node: node as unknown as Konva.Group, spies: node, layer };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SelectableLayer cache & gesture listener stability', () => {
  it('keeps filtered pixels across new motion callbacks and refreshes selection handles', () => {
    const { node, spies } = createMockKonvaGroup();
    const image = makeImage();
    const paint = (contextKey: string, selectedPartId: string | null) => {
      const tree = SelectableLayer({
        layer: makeLayer(), image, render: makeRender(), selected: false,
        effects: { ...defaultLayerVisualEffects, blur: 3 }, nodeRef: { current: null },
        onSelect: vi.fn(), onCommitPosition: vi.fn(), onCommitTransform: vi.fn(), onError: vi.fn(),
        characterMotion: { contextKey, selectedPartId, enabled: true, select: vi.fn(), begin: vi.fn(),
          pivot: () => ({ x: 0, y: 0 }), error: vi.fn() },
      });
      const group = findNamedElement(tree, 'selectable-layer-effects')!;
      (group.props.ref as (value: Konva.Group) => void)(node);
    };
    paint('1', null);
    paint('2', null);
    expect(spies.cache).toHaveBeenCalledTimes(1);
    paint('3', 'part');
    paint('4', null);
    expect(spies.cache).toHaveBeenCalledTimes(3);
  });

  it('skips re-caching layer visual effects when only outer transform changes, and invalidates when effects or images change', () => {
    const layer = makeLayer();
    const imgA = makeImage(100, 100);
    const imgB = makeImage(100, 100);
    const imagesA = new Map([[layer.source.kind === 'asset' ? layer.source.assetId : '', imgA]]);
    const imagesB = new Map([[layer.source.kind === 'asset' ? layer.source.assetId : '', imgB]]);
    const effectsA = { ...defaultLayerVisualEffects, glow: { radius: 8, color: '#ff0000' } };
    const effectsB = { ...defaultLayerVisualEffects, glow: { radius: 14, color: '#ff0000' } };

    const { node, spies } = createMockKonvaGroup();

    const first = SelectableLayer({
      layer,
      image: imgA,
      images: imagesA,
      effects: effectsA,
      nodeRef: { current: null },
      render: makeRender({ x: 400, y: 300 }),
      selected: false,
      onSelect: vi.fn(),
      onCommitPosition: vi.fn(),
      onCommitTransform: vi.fn(),
      onError: vi.fn(),
    });
    const firstEffectsGroup = findNamedElement(first, 'selectable-layer-effects');
    expect(firstEffectsGroup).not.toBeNull();
    const firstRef = (firstEffectsGroup as unknown as { ref?: (n: Konva.Group | null) => void; props: { ref?: (n: Konva.Group | null) => void } }).props.ref
      ?? (firstEffectsGroup as unknown as { ref?: (n: Konva.Group | null) => void }).ref;
    expect(typeof firstRef).toBe('function');
    firstRef!(node);
    expect(spies.cache).toHaveBeenCalledTimes(1);

    // Move outer transform only — must NOT recache!
    const second = SelectableLayer({
      layer,
      image: imgA,
      images: imagesA,
      effects: { ...defaultLayerVisualEffects, glow: { radius: 8, color: '#ff0000' } },
      nodeRef: { current: null },
      render: makeRender({ x: 520, y: 360, rotationDeg: 15, opacity: 0.7 }),
      selected: true,
      onSelect: vi.fn(),
      onCommitPosition: vi.fn(),
      onCommitTransform: vi.fn(),
      onError: vi.fn(),
    });
    const secondEffectsGroup = findNamedElement(second, 'selectable-layer-effects')!;
    const secondRef = (secondEffectsGroup as unknown as { props: { ref?: (n: Konva.Group | null) => void }; ref?: (n: Konva.Group | null) => void }).props.ref
      ?? (secondEffectsGroup as unknown as { ref?: (n: Konva.Group | null) => void }).ref;
    secondRef!(null);
    secondRef!(node);
    expect(spies.cache).toHaveBeenCalledTimes(1);

    // Change glow radius — MUST recache!
    const third = SelectableLayer({
      layer,
      image: imgA,
      images: imagesA,
      effects: effectsB,
      nodeRef: { current: null },
      render: makeRender({ x: 520, y: 360 }),
      selected: false,
      onSelect: vi.fn(),
      onCommitPosition: vi.fn(),
      onCommitTransform: vi.fn(),
      onError: vi.fn(),
    });
    const thirdEffectsGroup = findNamedElement(third, 'selectable-layer-effects')!;
    const thirdRef = (thirdEffectsGroup as unknown as { props: { ref?: (n: Konva.Group | null) => void }; ref?: (n: Konva.Group | null) => void }).props.ref
      ?? (thirdEffectsGroup as unknown as { ref?: (n: Konva.Group | null) => void }).ref;
    thirdRef!(node);
    expect(spies.cache).toHaveBeenCalledTimes(2);

    // Change image instance — MUST recache!
    const fourth = SelectableLayer({
      layer,
      image: imgB,
      images: imagesB,
      effects: effectsB,
      nodeRef: { current: null },
      render: makeRender({ x: 520, y: 360 }),
      selected: false,
      onSelect: vi.fn(),
      onCommitPosition: vi.fn(),
      onCommitTransform: vi.fn(),
      onError: vi.fn(),
    });
    const fourthEffectsGroup = findNamedElement(fourth, 'selectable-layer-effects')!;
    const fourthRef = (fourthEffectsGroup as unknown as { props: { ref?: (n: Konva.Group | null) => void }; ref?: (n: Konva.Group | null) => void }).props.ref
      ?? (fourthEffectsGroup as unknown as { ref?: (n: Konva.Group | null) => void }).ref;
    fourthRef!(node);
    expect(spies.cache).toHaveBeenCalledTimes(3);
  });

  it('skips re-caching composite visuals when only outer transform changes', () => {
    const layer = makeLayer();
    const imgA = makeImage(100, 100);
    const assetId = layer.source.kind === 'asset' ? layer.source.assetId : '';
    const images = new Map([[assetId, imgA]]);
    const visual: LayerVisualParts = {
      ownerLayerId: layer.id,
      kind: 'composite-character',
      combinedLocalBounds: { x: -50, y: -50, width: 100, height: 100 },
      ownerTransform: { anchor: 'center', x: 400, y: 300, scaleX: 1, scaleY: 1, flipX: false, rotationDeg: 0, opacity: 1, visible: true, zIndex: 1 },
      facePlacement: null,
      headGroup: null,
      activeFace: null,
      parts: [{
        partId: 'body',
        ownerLayerId: layer.id,
        slot: 'body',
        source: { kind: 'asset', assetId },
        assetId,
        localRect: { x: -50, y: -50, width: 100, height: 100 },
        rotationDeg: 0,
        flipX: false,
        drawOrder: 0,
        ownerZIndex: 1,
      }],
      resources: { required: [{ assetId, reason: 'body' }], candidates: [], fallback: [] },
    };
    const { node, spies } = createMockKonvaGroup();

    const first = SelectableLayer({
      layer,
      image: imgA,
      images,
      visual,
      nodeRef: { current: null },
      render: makeRender({ x: 100 }),
      selected: false,
      onSelect: vi.fn(),
      onCommitPosition: vi.fn(),
      onCommitTransform: vi.fn(),
      onError: vi.fn(),
    });
    const firstGroup = findNamedElement(first, 'selectable-canvas-visual')!;
    const firstRef = (firstGroup as unknown as { props: { ref?: (n: Konva.Group | null) => void }; ref?: (n: Konva.Group | null) => void }).props.ref
      ?? (firstGroup as unknown as { ref?: (n: Konva.Group | null) => void }).ref;
    firstRef!(node);
    expect(spies.cache).toHaveBeenCalledTimes(1);
    expect(spies.clearCache).toHaveBeenCalledTimes(1);

    const second = SelectableLayer({
      layer,
      image: imgA,
      images,
      visual: { ...visual, ownerTransform: { ...visual.ownerTransform, x: 250 } },
      nodeRef: { current: null },
      render: makeRender({ x: 250, y: 400 }),
      selected: false,
      onSelect: vi.fn(),
      onCommitPosition: vi.fn(),
      onCommitTransform: vi.fn(),
      onError: vi.fn(),
    });
    const secondGroup = findNamedElement(second, 'selectable-canvas-visual')!;
    const secondRef = (secondGroup as unknown as { props: { ref?: (n: Konva.Group | null) => void }; ref?: (n: Konva.Group | null) => void }).props.ref
      ?? (secondGroup as unknown as { ref?: (n: Konva.Group | null) => void }).ref;
    secondRef!(node);
    expect(spies.cache).toHaveBeenCalledTimes(1);
    expect(spies.clearCache).toHaveBeenCalledTimes(1);
  });

  it('does not attach or churn window listeners when gestureContext changes with no active gesture', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const layer = makeLayer();
    const imgA = makeImage();
    const images = new Map([[layer.source.kind === 'asset' ? layer.source.assetId : '', imgA]]);
    const baseProps = {
      layer,
      image: imgA,
      images,
      nodeRef: { current: null },
      render: makeRender(),
      selected: false,
      onSelect: vi.fn(),
      onCommitPosition: vi.fn(),
      onCommitTransform: vi.fn(),
      onError: vi.fn(),
    };

    // Mock react-konva primitives in jsdom? No — render InteractiveSelectableLayer with a stubbed Group via vi.mock?
    // Actually check listener counts directly by rendering inside a lightweight div container isn't possible for real Konva without Stage,
    // so assert via the public gestureContext hook behavior below in a separate non-Konva test if Konva throws.
    try {
      act(() => {
        root.render(React.createElement(InteractiveSelectableLayer, { ...baseProps, gestureContext: 't:0' }));
      });
      const afterMountAdds = addSpy.mock.calls.filter(([type]) =>
        type === 'blur' || type === 'pointercancel' || type === 'lostpointercapture' || type === 'keydown',
      ).length;
      const afterMountRemoves = removeSpy.mock.calls.filter(([type]) =>
        type === 'blur' || type === 'pointercancel' || type === 'lostpointercapture' || type === 'keydown',
      ).length;

      for (let frame = 1; frame <= 5; frame += 1) {
        act(() => {
          root.render(React.createElement(InteractiveSelectableLayer, { ...baseProps, gestureContext: `t:${frame * 42}` }));
        });
      }

      const afterFramesAdds = addSpy.mock.calls.filter(([type]) =>
        type === 'blur' || type === 'pointercancel' || type === 'lostpointercapture' || type === 'keydown',
      ).length;
      const afterFramesRemoves = removeSpy.mock.calls.filter(([type]) =>
        type === 'blur' || type === 'pointercancel' || type === 'lostpointercapture' || type === 'keydown',
      ).length;

      expect(afterFramesAdds - afterMountAdds).toBe(0);
      expect(afterFramesRemoves - afterMountRemoves).toBe(0);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
