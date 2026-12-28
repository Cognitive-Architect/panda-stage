// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/renderer/App';
import type { CanvasStage } from '../../src/renderer/stage/CanvasStage';

vi.mock('../../src/renderer/shell/EditorShell', () => ({
  EditorShell: () => createElement('main', { 'aria-label': 'Production Editor' }),
}));

vi.mock('../../src/renderer/stage/CanvasStage', () => ({
  CanvasStage: function CanvasStub({
    evaluatedShot,
    caption,
    onReady,
  }: Extract<Parameters<typeof CanvasStage>[0], { preferDirectCanvas?: false }>) {
    // Keep the real frame request, evaluation and subtitle pipeline. The canvas draw/ready
    // boundary is stubbed here; the packaged Gate A verifier compares actual pixel output.
    useLayoutEffect(() => {
      onReady?.({} as Parameters<NonNullable<typeof onReady>>[0]);
    }, [onReady]);
    return createElement('div', {
      'data-testid': 'stage-renderer',
      'data-stage-time': evaluatedShot.timeMs,
    }, caption);
  },
}));

describe('renderer entry and packaged Gate A frame handshake', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete document.documentElement.dataset.gatePreviewReady;
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  it('opens only the formal editor when the retired demo and debug switches are present', async () => {
    window.history.replaceState(null, '', '/?demo=1&debug=1');
    await act(async () => root.render(createElement(App)));

    expect(container.querySelector('[aria-label="Production Editor"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="preview-panel"]')).toBeNull();
    expect(container.querySelector('[data-testid="debug-probes"]')).toBeNull();
  });

  it('renders packaged frame requests with their own draw token and without mounting a project session', async () => {
    window.history.replaceState(null, '', '/?gateA=1');
    await act(async () => root.render(createElement(App)));

    expect(container.querySelector('[aria-label="Production Editor"]')).toBeNull();
    await act(async () => vi.dynamicImportSettled());
    expect(document.documentElement.dataset.gatePreviewListening).toBe('true');
    expect(document.documentElement.dataset.gatePreviewReady).toBeUndefined();

    for (const [timeMs, token, caption] of [
      [1000, 'gate-a-frame-24', '风吹过竹林，新的旅程准备出发。'],
      [2000, 'gate-a-frame-48', '每一个故事，都从勇敢迈出第一步开始。'],
    ] as const) {
      await act(async () => {
        window.dispatchEvent(new CustomEvent('panda-stage:gate-preview-time', { detail: { timeMs, token } }));
      });
      const panel = container.querySelector('[data-testid="preview-panel"]');
      const stage = panel?.querySelector('[data-testid="stage-renderer"]');

      expect(panel?.getAttribute('data-preview-render-source')).toBe('packaged-main-preview-gate');
      expect(stage?.getAttribute('data-stage-time')).toBe(String(timeMs));
      expect(stage?.textContent).toBe(caption);
      expect(document.documentElement.dataset.gatePreviewReady).toBe(token);
    }
    await act(async () => root.render(null));
    expect(document.documentElement.dataset.gatePreviewListening).toBeUndefined();
  });
});
