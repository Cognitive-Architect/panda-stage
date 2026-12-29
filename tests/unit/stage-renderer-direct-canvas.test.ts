// @vitest-environment happy-dom
import React, { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { evaluateShotAtTime } from '../../src/domain';
import { StageRenderer } from '../../src/renderer/stage/StageRenderer';
import { buildProject, IDS } from './domain/testProject';

const globalScope = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
globalScope.IS_REACT_ACT_ENVIRONMENT = true;

function createMock2dContext() {
  return {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textBaseline: 'alphabetic',
    textAlign: 'left',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'low',
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    strokeText: vi.fn(),
    measureText: vi.fn(() => ({
      width: 40,
      fontBoundingBoxAscent: 18,
      fontBoundingBoxDescent: 6,
      actualBoundingBoxAscent: 18,
      actualBoundingBoxDescent: 6,
    })),
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    scale: vi.fn(),
    transform: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    clip: vi.fn(),
    drawImage: vi.fn(),
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([255, 0, 0, 255]) })),
    putImageData: vi.fn(),
    createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    arc: vi.fn(),
    stroke: vi.fn(),
  };
}

describe('Phase D3: StageRenderer DirectStagePainter opt-in seam', () => {
  const OriginalImage = globalThis.Image;
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalRaf = window.requestAnimationFrame;
  const originalCancelRaf = window.cancelAnimationFrame;

  afterEach(() => {
    globalThis.Image = OriginalImage;
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancelRaf;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  function installImmediateImageAndCanvasMocks(failTarget = false) {
    const ctx = createMock2dContext();
    HTMLCanvasElement.prototype.getContext = vi.fn(function (this: HTMLCanvasElement, contextId: string) {
      if (failTarget && this.dataset.stageDirectCanvas) return null;
      return contextId === '2d' ? (ctx as unknown as CanvasRenderingContext2D) : null;
    }) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    class ImmediateImage {
      complete = false;
      naturalWidth = 0;
      naturalHeight = 0;
      width = 128;
      height = 128;
      decoding = 'async';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = '';
      get src() {
        return this._src;
      }
      set src(value: string) {
        this._src = value;
        if (!value) return;
        this.complete = true;
        this.naturalWidth = 128;
        this.naturalHeight = 128;
        queueMicrotask(() => this.onload?.());
      }
      decode() {
        return Promise.resolve();
      }
    }
    globalThis.Image = ImmediateImage as unknown as typeof Image;

    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(performance.now()));
      return 1;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = vi.fn();

    return { ctx };
  }

  it('mounts direct canvas, paints decoded images, preserves data-* attrs, and fires onReady/onDisplayReady when preferDirectCanvas=true', async () => {
    const { ctx } = installImmediateImageAndCanvasMocks();
    const project = buildProject();
    const shot = project.shots[0]!;
    const evaluatedShot = evaluateShotAtTime(shot, 0, project);
    const assetUrls = Object.fromEntries(
      project.assets
        .filter((a) => a.kind === 'image')
        .map((a) => [a.id, `blob:mock/${a.id}`]),
    );
    const onReady = vi.fn();
    const onDisplayReady = vi.fn();
    const onError = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        React.createElement(StageRenderer, {
          project,
          evaluatedShot,
          assetUrls,
          caption: '你好世界',
          preferDirectCanvas: true,
          showStageLabel: true,
          onReady,
          onDisplayReady,
          onError,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const rendererEl = container.querySelector('[data-testid="stage-renderer"]') as HTMLElement | null;
    expect(rendererEl).not.toBeNull();
    const directCanvas = container.querySelector('canvas[data-stage-direct-canvas="true"]') as HTMLCanvasElement | null;
    expect(directCanvas).not.toBeNull();
    expect(rendererEl?.dataset.stageReady).toBe('true');
    expect(rendererEl?.dataset.stageDisplayReady).toBe('true');
    expect(rendererEl?.dataset.layerRenderJson).toBeTruthy();
    expect(rendererEl?.dataset.layerVisualStateJson).toBeTruthy();
    expect(ctx.drawImage).toHaveBeenCalled();
    expect(ctx.fillText).toHaveBeenCalledWith('PANDA STAGE · 1920 × 1080', 42, 54);
    expect(onError).not.toHaveBeenCalled();
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith(directCanvas);
    expect(onDisplayReady).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });

  it.each(['#000000', '#ff0000'])('paints the opaque subtitle background %s', async (backgroundColor) => {
    const { ctx } = installImmediateImageAndCanvasMocks();
    const colors: string[] = [];
    ctx.fill.mockImplementation(() => colors.push(ctx.fillStyle));
    const root = createRoot(document.createElement('div'));
    const project = buildProject();
    try {
      await act(async () => root.render(React.createElement(StageRenderer, {
        project,
        evaluatedShot: evaluateShotAtTime(project.shots[0]!, 0, project),
        assetUrls: Object.fromEntries(project.assets.map(a => [a.id, `blob:${a.id}`])),
        caption: '字幕',
        captionStyle: { ...project.subtitleStyles[0]!, backgroundColor },
        preferDirectCanvas: true,
      })));
      expect(colors).toContain(backgroundColor);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('presents an already decoded face on its target frame before the next paint', async () => {
    installImmediateImageAndCanvasMocks();
    const project = buildProject();
    project.assets = project.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64) }));
    const shot = project.shots[0]!;
    shot.timelineEvents = [{ type: 'expression', id: crypto.randomUUID(), layerId: IDS.layerChar,
      expressionId: IDS.expressionAngry, startMs: 250, endMs: 250 }];
    const assetUrls = Object.fromEntries(project.assets.map(asset => [asset.id, 'blob:mock/' + asset.id]));
    const frame = (time: number) => React.createElement(StageRenderer, {
      project, assetUrls, evaluatedShot: evaluateShotAtTime(shot, time, project),
      caption: time === 250 ? '开口' : null, preferDirectCanvas: true, prewarmAssetIds: [IDS.assetChar2],
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(frame(0)));
      const stage = container.querySelector<HTMLElement>('[data-testid="stage-renderer"]')!;
      expect(stage.dataset.stageReady).toBe('true');
      await act(async () => {
        flushSync(() => root.render(frame(250)));
        expect(stage.dataset.stageTime).toBe('250');
        expect(stage.dataset.captionText).toBe('开口');
        expect(stage.dataset.layerVisualStateJson).toContain(IDS.assetChar2);
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('shows the Konva artwork if the target canvas has no 2D context after a successful probe', async () => {
    installImmediateImageAndCanvasMocks(true);
    const host = document.createElement('div');
    const root = createRoot(host);
    const project = buildProject();
    const onReady = vi.fn();
    try {
      await act(async () => root.render(React.createElement(StageRenderer, {
        project,
        evaluatedShot: evaluateShotAtTime(project.shots[0]!, 0, project),
        assetUrls: Object.fromEntries(project.assets.map(a => [a.id, `blob:${a.id}`])),
        caption: null,
        onReady,
        preferDirectCanvas: true,
      })));
      expect(host.querySelector('[data-stage-direct-canvas]')).toBeNull();
      expect(host.querySelector('.konvajs-content canvas')).toBeTruthy();
      expect(onReady.mock.lastCall?.[0].getLayers()).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('redraws the current subtitle when fonts finish loading across a frame change', async () => {
    const { ctx } = installImmediateImageAndCanvasMocks();
    const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    let finish!: () => void;
    const fonts = { status: 'loading', ready: new Promise<void>(resolve => { finish = resolve; }) };
    Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
    const root = createRoot(document.createElement('div'));
    const project = buildProject();
    const assetUrls = Object.fromEntries(project.assets.map(a => [a.id, `blob:${a.id}`]));
    const render = (time: number, caption: string) => act(async () => root.render(React.createElement(StageRenderer, {
      project, assetUrls, caption, preferDirectCanvas: true, showStageLabel: false,
      evaluatedShot: evaluateShotAtTime(project.shots[0]!, time, project),
    })));
    try {
      await render(0, '旧字幕');
      await render(500, '新字幕');
      ctx.fillText.mockClear();
      await act(async () => { fonts.status = 'loaded'; finish(); });
      expect(ctx.fillText.mock.calls.map(([text]) => text)).toEqual(['新字幕']);
    } finally {
      await act(async () => root.unmount());
      if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts);
      else Reflect.deleteProperty(document, 'fonts');
    }
  });

  it('stays on Konva fallback when preferDirectCanvas is false or when an unsupported feature is present', async () => {
    installImmediateImageAndCanvasMocks();
    const project = buildProject();
    const shot = project.shots[0]!;
    const evaluatedShot = evaluateShotAtTime(shot, 0, project);
    const assetUrls = Object.fromEntries(
      project.assets
        .filter((a) => a.kind === 'image')
        .map((a) => [a.id, `blob:mock/${a.id}`]),
    );

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        React.createElement(StageRenderer, {
          project,
          evaluatedShot,
          assetUrls,
          caption: null,
        }),
      );
      await Promise.resolve();
    });
    expect(container.querySelector('canvas[data-stage-direct-canvas="true"]')).toBeNull();

    // Even with preferDirectCanvas=true, previewDirtyRectScope must keep Konva active.
    await act(async () => {
      root.render(
        React.createElement(StageRenderer, {
          project,
          evaluatedShot,
          assetUrls,
          caption: null,
          preferDirectCanvas: true,
          previewDirtyRectScope: `${project.id}:${shot.id}`,
        }),
      );
      await Promise.resolve();
    });
    expect(container.querySelector('canvas[data-stage-direct-canvas="true"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});
