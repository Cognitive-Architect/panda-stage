/* @vitest-environment happy-dom */
import { act, createElement, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { calculateViewportTransform } from '../../src/domain';
import { useCanvasDrop } from '../../src/renderer/features/canvas/useCanvasDrop';
import { beginTrialDrag } from '../../src/renderer/features/assets/arsenalDrag';
import type { AnimationDropTarget } from '../../src/renderer/features/assets/AssetDropPayload';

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
