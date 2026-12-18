// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import * as previewGeometry from '../../src/renderer/features/assets/animationPreviewGeometry';
import { AnimationPreview } from '../../src/renderer/features/assets/AnimationLibraryPanel';
import * as flaRaster from '../../src/renderer/features/canvas/flaGraphicCanvasRenderer';
import { containers, makeMultiFrameTextGraphic, registerRegressionCleanup, roots } from './fla-graphic-animation-preview-fixtures';

registerRegressionCleanup();

describe("FLA animation preview geometry and structured raster reuse", () => {
  it('R04: measures multi-frame staticText exceeding canvas and prevents clipping in unmeasured fallback', () => {
    const { project, animation } = makeMultiFrameTextGraphic();
    const fakeMeasurer = (text: string, run: { size: number }) => ({
      width: text.length * run.size * 0.6,
      ascent: run.size * 0.8,
      descent: run.size * 0.2,
    });

    // With canvas measurer: gets exact fit-content envelope across both frames including negative tx=-30 and tx=220+width
    const measured = previewGeometry.resolveAnimationPreviewSessionViewport({
      animation,
      assets: project.assets,
      measureText: fakeMeasurer,
    });
    expect(measured.mode).toBe('fit-content');
    expect(measured.hasUnmeasuredNodes).toBe(false);
    expect(measured.viewport.x).toBeLessThanOrEqual(-30);
    expect(measured.viewport.x + measured.viewport.width).toBeGreaterThanOrEqual(340);
    expect(measured.viewport.y + measured.viewport.height).toBeGreaterThanOrEqual(110);

    // Without canvas measurer: verify containOverflow guarantees zero clipping inside [0%, 100%]
    const unmeasuredViewport = { x: 0, y: 0, width: 200, height: 100 };
    const extendedRaster = { x: -60, y: -20, width: 420, height: 180 };
    const placement = previewGeometry.computePreviewFramePlacement(
      extendedRaster,
      unmeasuredViewport,
      true,
    );
    const left = Number.parseFloat(placement.left);
    const top = Number.parseFloat(placement.top);
    const width = Number.parseFloat(placement.width);
    const height = Number.parseFloat(placement.height);
    expect(left).toBeGreaterThanOrEqual(-0.01);
    expect(top).toBeGreaterThanOrEqual(-0.01);
    expect(left + width).toBeLessThanOrEqual(100.01);
    expect(top + height).toBeLessThanOrEqual(100.01);
  });

  it('R01: seeks across structured rasters without recomputing the session viewport', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { project, animation } = makeMultiFrameTextGraphic();
    const viewport = vi.spyOn(previewGeometry, 'resolveAnimationPreviewSessionViewport');
    const frameRects = [
      { x: -30, y: 10, width: 120, height: 40 },
      { x: 220, y: 80, width: 140, height: 40 },
    ];
    const rasterCanvas = document.createElement('canvas');
    vi.spyOn(rasterCanvas, 'toBlob').mockImplementation((callback) => {
      callback(new Blob(['frame'], { type: 'image/png' }));
    });
    const raster = vi.spyOn(flaRaster, 'renderFlaGraphicCanvas').mockImplementation((visual) => {
      const rect = frameRects[visual.frameOrdinal]!;
      return { canvas: rasterCanvas, rect, visibleRect: rect };
    });
    let urlIndex = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:frame-${++urlIndex}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.stubGlobal('Image', class {
      complete = true;
      naturalWidth = 1;
    });
    vi.stubGlobal('pandaStage', {
      assets: {
        readCanvasImage: vi.fn().mockResolvedValue({
          ok: true,
          mimeType: 'image/png',
          bytes: new Uint8Array([137, 80, 78, 71]),
        }),
      },
    });

    const container = document.body.appendChild(document.createElement('div'));
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(createElement(AnimationPreview, {
        animation,
        project,
        projectRoot: 'D:/demo.pandastage',
        titleId: 'r01-title',
      }));
    });
    const stage = container.querySelector<HTMLElement>('[data-testid="animation-preview-stage"]')!;
    const canvas = stage.querySelector<HTMLElement>('[data-testid="animation-preview-canvas"]')!;
    const readFrame = () => {
      const image = canvas.querySelector('img')!;
      return { frame: stage.dataset.frameIndex, src: image.src, left: image.style.left };
    };
    const first = readFrame();
    const initialViewport = [canvas.style.width, canvas.style.height, canvas.style.aspectRatio];
    expect(first.frame).toBe('0');
    expect(first.left).not.toBe('');
    expect(viewport).toHaveBeenCalledTimes(1);

    const seek = container.querySelector<HTMLInputElement>('[data-testid="animation-preview-seek"]')!;
    const seekTo = async (index: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(seek, index);
        seek.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    await seekTo('1');
    const second = readFrame();
    expect(second.frame).toBe('1');
    expect(second.src).not.toBe(first.src);
    expect(Number.parseFloat(second.left)).toBeGreaterThan(Number.parseFloat(first.left));
    expect([canvas.style.width, canvas.style.height, canvas.style.aspectRatio]).toEqual(initialViewport);

    await seekTo('0');
    expect(readFrame()).toMatchObject({ frame: '0', left: first.left });
    expect(raster.mock.calls.map(([visual]) => visual.frameOrdinal)).toEqual([0, 1, 0]);
    expect(viewport).toHaveBeenCalledTimes(1);
  });
});
