// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { evaluateShotAtTime } from '../../src/domain';
import { StageRenderer } from '../../src/renderer/stage/StageRenderer';
import { buildProject } from './domain/testProject';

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

  function installImmediateImageAndCanvasMocks() {
    const ctx = createMock2dContext();
    HTMLCanvasElement.prototype.getContext = vi.fn(function (contextId: string) {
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
    expect(ctx.fillText).toHaveBeenCalledWith('PANDA STAGE · 1920 × 1080', 42, 48);
    expect(onError).not.toHaveBeenCalled();
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onDisplayReady).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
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
