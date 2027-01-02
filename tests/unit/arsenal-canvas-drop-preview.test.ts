/* @vitest-environment happy-dom */
import { visiblePixel } from '../../src/renderer/features/canvas/visibleStagePick';
import { act, createElement, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { calculateViewportTransform } from '../../src/domain';
import { useCanvasDrop } from '../../src/renderer/features/canvas/useCanvasDrop';
import { beginTrialDrag, captureTrialPartSelection } from '../../src/renderer/features/assets/arsenalDrag';
import { writeAssetBrowserDropTarget, writeAssetDropPayload, type AnimationDropTarget } from '../../src/renderer/features/assets/AssetDropPayload';

const target = { projectId: '15710000-0000-4000-8000-000000000002', projectInstanceId: 2, projectRevision: 3,
  shotId: '15710000-0000-4000-8000-000000000003' };

it('previews a live Arsenal canvas point, never imports on drag, clears stale or cancelled previews, and opens only the same drop point', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const preview = vi.fn(), audition = vi.fn(), imported = vi.fn(), error = vi.fn();
  const transform = calculateViewportTransform({ width: 1920, height: 1080 }, 'actual');
  function Harness({ current }: { current: AnimationDropTarget }) {
    const ref = useRef<HTMLDivElement>(null);
    const drop = useCanvasDrop({ viewportRef: ref, transform, disabled: false, interactionDisabled: false,
      animationDropTarget: current, onPreview: preview, onDropAsset: imported, onError: error });
    return createElement('div', { ref, onDragEnter: drop.onDragEnter, onDragOver: drop.onDragOver,
      onDragLeave: drop.onDragLeave, onDrop: drop.onDrop });
  }
  async function render(current: AnimationDropTarget) { await act(async () => root.render(createElement(Harness, { current }))); }
  function drag(type: string, transfer: DataTransfer, x = 420, y = 510) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { dataTransfer: transfer, clientX: x, clientY: y });
    act(() => host.firstElementChild!.dispatchEvent(event));
  }
  try {
    await render(target);
    const transfer = new DataTransfer();
    const stop = beginTrialDrag(transfer, target, audition);
    drag('dragover', transfer);
    expect(preview).toHaveBeenLastCalledWith({ payload: null, point: { x: 420, y: 510 }, trial: true });
    expect(imported).not.toHaveBeenCalled();
    expect(audition).not.toHaveBeenCalled();
    await render({ ...target, shotId: target.projectId });
    expect(preview).toHaveBeenLastCalledWith(null);
    drag('dragover', transfer);
    expect(preview).toHaveBeenLastCalledWith(null);
    drag('drop', transfer);
    expect(audition).not.toHaveBeenCalled();
    stop();
    await render(target);
    const second = new DataTransfer();
    const end = beginTrialDrag(second, target, audition);
    drag('dragover', second, 90, 80);
    expect(preview).toHaveBeenLastCalledWith({ payload: null, point: { x: 90, y: 80 }, trial: true });
    drag('drop', second, 90, 80);
    expect(preview).toHaveBeenLastCalledWith(null);
    expect(audition).toHaveBeenCalledExactlyOnceWith({ kind: 'canvas', point: { x: 90, y: 80 } });
    expect(imported).not.toHaveBeenCalled();
    end();
    const third = new DataTransfer();
    const cancel = beginTrialDrag(third, target, audition);
    drag('dragover', third);
    // Source DOM can be removed without a window dragend. Its existing stop
    // callback must invalidate the marker immediately.
    act(cancel);
    expect(preview).toHaveBeenLastCalledWith(null);
    expect(audition).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('only drops on a replaceable part in the original edit session, without falling through to placement', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const preview = vi.fn(), imported = vi.fn(), error = vi.fn();
  const transform = calculateViewportTransform({ width: 1920, height: 1080 }, 'actual');
  function Harness({ scope }: { scope: object | null }) {
    const ref = useRef<HTMLDivElement>(null);
    const drop = useCanvasDrop({ viewportRef: ref, transform, disabled: false, interactionDisabled: false,
      animationDropTarget: target, onPreview: preview, onDropAsset: imported, onError: error,
      replacementSession: scope, resolveTrialDestination: point => point.x < 100 ? {
        kind: 'part', point, label: '眼', partId: 'eye', layerId: 'face', selection: captureTrialPartSelection(),
        timeMs: 0, autoKey: false,
      } : { kind: 'canvas', point } });
    return createElement('div', { ref, onDragOver: drop.onDragOver, onDrop: drop.onDrop });
  }
  const transfer = new DataTransfer();
  const payload = { version: 2, type: 'asset-image', assetId: target.projectId } as const;
  writeAssetDropPayload(transfer, payload);
  writeAssetBrowserDropTarget(transfer, target);
  function drag(type: string, x: number) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { dataTransfer: transfer, clientX: x, clientY: 30 });
    act(() => host.firstElementChild!.dispatchEvent(event));
  }
  try {
    act(() => root.render(createElement(Harness, { scope: {} })));
    drag('dragover', 40);
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({ replacementLabel: '换件 · 眼' }));
    drag('dragover', 400);
    expect(preview).toHaveBeenLastCalledWith(null);
    drag('drop', 400);
    expect(imported).not.toHaveBeenCalled();
    drag('drop', 40);
    expect(imported).toHaveBeenCalledExactlyOnceWith(payload, { x: 40, y: 30 }, 'eye');
    drag('dragover', 40);
    act(() => root.render(createElement(Harness, { scope: null })));
    drag('drop', 40);
    expect(imported).toHaveBeenCalledOnce();
    drag('drop', 400);
    expect(imported).toHaveBeenLastCalledWith(payload, { x: 400, y: 30 });
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('samples at most a 3px neighbourhood and never rejects an unreadable or faint edge', () => {
  const image = new Image();
  Object.defineProperties(image, { naturalWidth: { value: 800 }, naturalHeight: { value: 400 } });
  const data = new Uint8ClampedArray(36);
  const drawImage = vi.fn(), getImageData = vi.fn(() => ({ data }));
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({ drawImage, getImageData } as unknown as CanvasRenderingContext2D);
  try {
    const uv = { x: 0.5, y: 0.25 };
    expect(visiblePixel(image, uv)).toBe(false);
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(image, 399, 99, 3, 3, 0, 0, 3, 3);
    expect(getImageData).toHaveBeenCalledExactlyOnceWith(0, 0, 3, 3);
    data[35] = 1;
    expect(visiblePixel(image, uv)).toBe(true);
    getImageData.mockImplementation(() => { throw new Error('unreadable'); });
    expect(visiblePixel(image, uv)).toBe(true);
    expect(visiblePixel(undefined, uv)).toBe(true);
  } finally { context.mockRestore(); }
});
