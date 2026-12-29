// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import * as previewGeometry from '../../src/renderer/features/assets/animationPreviewGeometry';
import { AnimationPreview } from '../../src/renderer/features/assets/AnimationLibraryPanel';
import * as flaRaster from '../../src/renderer/features/canvas/flaGraphicCanvasRenderer';
import { evaluateFlaGraphicVisual, isFlaGraphicDefinition } from '../../src/domain';
import { GraphicPlaybackImages } from '../../src/renderer/features/assets/flaGraphicFramePreview';
import { buildNativeBitmapOnlyProject } from '../helpers/nativeGraphicProject';
import { containers, makeMultiFrameTextGraphic, registerRegressionCleanup, roots } from './fla-graphic-animation-preview-fixtures';

registerRegressionCleanup();

describe("FLA animation preview geometry and structured raster reuse", () => {
  it('shares decoded parts across poses and reloads a changed original without crossing project roots', async () => {
    const { project } = buildNativeBitmapOnlyProject();
    const definition = project.animations[0]!;
    if (!isFlaGraphicDefinition(definition)) throw new Error('Missing Graphic');
    const visual = evaluateFlaGraphicVisual({ definition, mode: 'definition', frameOrdinal: 0 })!;
    const assetId = visual.resourceAssetIds[0]!;
    const sha256 = project.assets.find(asset => asset.id === assetId)!.sha256!;
    const projectRoot = 'D:/walk.pandastage';
    const readCanvasImage = vi.fn(async () => ({ ok: true, status: 'ready',
      mimeType: 'image/png', bytes: new Uint8Array([137, 80, 78, 71]) }));
    vi.stubGlobal('pandaStage', { assets: { readCanvasImage } });
    vi.stubGlobal('Image', class {
      onload?: () => void;
      set src(value: string) { if (value) queueMicrotask(() => this.onload?.()); }
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:walk');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const rect = { x: 0, y: 0, width: 40, height: 30 };
    const draw = vi.spyOn(flaRaster, 'renderFlaGraphicCanvas').mockImplementation(() => ({
      canvas: document.createElement('canvas'), rect, visibleRect: rect,
    }));
    const player = new GraphicPlaybackImages();
    await player.draw(visual, project, projectRoot);
    await player.draw(visual, project, projectRoot);
    expect(readCanvasImage).toHaveBeenCalledTimes(1);
    expect(draw.mock.calls[0]![1].get(assetId)).toBeDefined();
    expect(player.invalidate('D:/another', [{ projectRoot, assetId, sha256 }])).toBe(false);
    expect(player.invalidate(projectRoot, [{ projectRoot, assetId, sha256 }])).toBe(true);
    await player.draw(visual, project, projectRoot);
    expect(readCanvasImage).toHaveBeenCalledTimes(2);
    expect(draw.mock.calls[2]![1].get(assetId)).not.toBe(draw.mock.calls[0]![1].get(assetId));
    player.dispose();
    expect(revoke).toHaveBeenCalledTimes(2);
  });

  it('compares the same imported frame on demand and names only the flattened area', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const { project, animation } = makeMultiFrameTextGraphic();
    const affected = animation.structure!.frames[0]!.layers[0]!;
    affected.name = '冰碎片右';
    const item = affected.nodes[0]!;
    if (item.type !== 'opaque') throw new Error('Expected local image');
    item.opaqueKind = 'filter';
    delete item.editableText;
    const missingId = '70000000-0000-4000-8000-000000000868';
    animation.structure!.frames[0]!.layers.push({ ...affected, name: '星形',
      nodes: [{ ...item, id: 'lost', fallbackAssetId: missingId }] });
    const frame = animation.frames[0]!;
    const original = project.assets.find(asset => asset.id === frame.assetId)!;
    frame.assetId = '70000000-0000-4000-8000-000000000867';
    project.assets.push({ ...original, id: frame.assetId });
    animation.frames[1]!.sha256 = 'e'.repeat(64);
    const readCanvasImage = vi.fn(async () => ({ ok: true, status: 'ready',
      mimeType: 'image/png', bytes: new Uint8Array([137, 80, 78, 71]) }));
    vi.stubGlobal('pandaStage', { assets: { readCanvasImage } });
    vi.stubGlobal('Image', function () {
      const img = document.createElement('img');
      Object.defineProperty(img, 'src', { set: () => queueMicrotask(() => img.dispatchEvent(new Event('load'))) });
      return img;
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:source');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const rect = { x: -100, y: -50, width: 200, height: 100 };
    vi.spyOn(flaRaster, 'renderFlaGraphicCanvas').mockImplementation(() => ({
      canvas: document.createElement('canvas'), rect, visibleRect: rect,
    }));
    const container = document.body.appendChild(document.createElement('div'));
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(createElement(AnimationPreview, {
        animation, project, projectRoot: 'D:/demo.pandastage', titleId: 'ice',
      }));
    });
    const toggle = container.querySelector<HTMLButtonElement>('[data-testid="animation-compare"]');
    expect(toggle?.textContent).toContain('并排对照');
    expect(readCanvasImage).not.toHaveBeenCalledWith(expect.objectContaining({ assetId: frame.assetId }));
    await act(async () => toggle!.click());
    expect(readCanvasImage).toHaveBeenCalledWith(expect.objectContaining({ assetId: frame.assetId, sha256: frame.sha256 }));
    const stage = container.querySelector<HTMLElement>('[data-testid="animation-preview-stage"]')!;
    expect(stage.querySelector('img')?.alt).toContain('第 1 帧');
    expect(stage.querySelector('canvas')).not.toBeNull();
    expect(container.textContent).toContain('冰碎片右');
    expect(container.textContent).toContain('局部画面');
    expect(container.textContent).toContain('星形 · 缺图');
    const seek = container.querySelector<HTMLInputElement>('[data-testid="animation-preview-seek"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(seek, '1');
      seek.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(stage.querySelector('img')).toBeNull();
    expect(stage.textContent).toContain('导入帧不可用');
    expect(container.textContent).not.toContain('冰碎片右');
    expect(container.textContent).not.toContain('TextLayer');
    expect(container.textContent).not.toContain('缺图');
    expect(stage.querySelector('canvas')).not.toBeNull();
    await act(async () => toggle!.click());
    expect(stage.textContent).not.toContain('导入帧不可用');
  });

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
    const canvases = frameRects.map(() => document.createElement('canvas'));
    const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback =>
      callback(new Blob(['frame'], { type: 'image/png' })));
    const raster = vi.spyOn(flaRaster, 'renderFlaGraphicCanvas').mockImplementation((visual) => {
      const rect = frameRects[visual.frameOrdinal]!;
      return { canvas: canvases[visual.frameOrdinal]!, rect, visibleRect: rect };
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
    expect(encode).not.toHaveBeenCalled();
    const canvas = stage.querySelector<HTMLElement>('[data-testid="animation-preview-canvas"]')!;
    const readFrame = () => {
      const image = canvas.querySelector('canvas')!;
      return { frame: stage.dataset.frameIndex, surface: image, left: image.parentElement!.style.left };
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
    expect(first.surface).toBe(canvases[0]);
    expect(second.surface).toBe(canvases[1]);
    expect(Number.parseFloat(second.left)).toBeGreaterThan(Number.parseFloat(first.left));
    expect([canvas.style.width, canvas.style.height, canvas.style.aspectRatio]).toEqual(initialViewport);

    await seekTo('0');
    expect(readFrame()).toMatchObject({ frame: '0', left: first.left });
    expect(encode).not.toHaveBeenCalled();
    expect(raster.mock.calls.map(([visual]) => visual.frameOrdinal)).toEqual([0, 1, 0]);
    expect(viewport).toHaveBeenCalledTimes(1);
  });
});
