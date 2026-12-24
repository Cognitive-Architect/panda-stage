import { compositeEditorialCanvases } from '../../src/export-renderer/editorial-transition-canvas';
import { describe, expect, it, vi } from 'vitest';
import {
  captureExportStageCanvas,
  composeCapturedExportOutput,
  cropExportObservationCanvas,
  ExportOutputSurfaces,
  type ExportSceneStageCanvas,
} from '../../src/export-renderer/stage-capture';

function makeCanvas(): HTMLCanvasElement {
  return { width: 1_920, height: 1_080 } as HTMLCanvasElement;
}

function makeLayer(canvas: HTMLCanvasElement) {
  return { getNativeCanvasElement: () => canvas };
}

describe('captureExportStageCanvas', () => {
  it('captures the already drawn scene canvas without drawing the Stage again', () => {
    const layerCanvas = makeCanvas();
    const toCanvas = vi.fn(() => makeCanvas());
    const stage: ExportSceneStageCanvas = {
      getLayers: () => [makeLayer(layerCanvas)],
      toCanvas,
    };

    expect(captureExportStageCanvas(stage)).toEqual({
      canvas: layerCanvas,
      strategy: 'drawn-output-layer',
    });
    expect(toCanvas).not.toHaveBeenCalled();
  });

  it('composites every layer when the Stage has multiple output layers', () => {
    const compositeCanvas = makeCanvas();
    const toCanvas = vi.fn(() => compositeCanvas);
    const stage: ExportSceneStageCanvas = {
      getLayers: () => [makeLayer(makeCanvas()), makeLayer(makeCanvas())],
      toCanvas,
    };

    expect(captureExportStageCanvas(stage)).toEqual({
      canvas: compositeCanvas,
      strategy: 'stage-composite',
    });
    expect(toCanvas).toHaveBeenCalledWith({ pixelRatio: 1 });
  });

  it('draws the sequence subtitle surface at full width and opacity after the picture wipe', () => {
    const outgoing = makeCanvas(), incoming = makeCanvas(), subtitle = makeCanvas();
    const stage = { getLayers: () => [makeLayer(incoming), { ...makeLayer(subtitle), name: () => 'sequence-subtitles' }],
      toCanvas: vi.fn(() => makeCanvas()) };
    const capture = captureExportStageCanvas(stage);
    const draws: [HTMLCanvasElement, number, number][] = [];
    let width = 1920;
    const context = { globalAlpha: 1, save() {}, restore() { width = 1920; }, beginPath() {}, clip() {},
      rect(_x: number, _y: number, w: number) { width = w; },
      drawImage(source: HTMLCanvasElement) { draws.push([source, width, this.globalAlpha]); } };
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
    try {
      compositeEditorialCanvases(outgoing, capture.canvas, { kind: 'wipe', progress: 0.5 }, capture.subtitleCanvas);
      expect(draws).toHaveLength(3);
      expect(draws[1]?.[0]).toBe(incoming);
      expect(draws[1]?.[1]).toBe(960);
      expect(draws[2]?.[0]).toBe(subtitle);
      expect(draws[2]?.slice(1)).toEqual([1920, 1]);
    } finally { vi.unstubAllGlobals(); }
  });

  it('rejects a Stage with no output layers', () => {
    const stage: ExportSceneStageCanvas = {
      getLayers: () => [],
      toCanvas: vi.fn(() => makeCanvas()),
    };

    expect(() => captureExportStageCanvas(stage)).toThrow(/no output scene layers/);
  });
});

describe('cropExportObservationCanvas', () => {
  it('copies output pixels from the already composed scene one-for-one before encoding', () => {
    const source = makeCanvas();
    const drawImage = vi.fn();
    const target = { getContext: vi.fn(() => ({ drawImage })) };
    const saved = vi.stubGlobal('document', { createElement: vi.fn(() => target) });
    try {
      const cropped = cropExportObservationCanvas(source, { x: 73, y: 115, width: 82, height: 43 });
      expect(cropped).toMatchObject({ width: 82, height: 43 });
      expect(drawImage).toHaveBeenCalledExactlyOnceWith(source, 73, 115, 82, 43, 0, 0, 82, 43);
      expect(() => cropExportObservationCanvas(source, { x: 1910, y: 0, width: 20, height: 20 }))
        .toThrow(/outside the composed frame/);
    } finally {
      saved.unstubAllGlobals();
    }
  });
});

it('keeps the chosen side of a portrait crop and centers fitted output', () => {
  const source = makeCanvas();
  const context = { drawImage: vi.fn(), clearRect: vi.fn() };
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
  try {
    const capture = new ExportOutputSurfaces();
    capture.resize(source, 608, 1080, 'crop', true, undefined, 0);
    expect(context.drawImage).toHaveBeenLastCalledWith(source, -0, 0, 1920, 1080);
    capture.resize(source, 608, 1080, 'crop', true, undefined, 1);
    expect(context.drawImage).toHaveBeenLastCalledWith(source, -1312, 0, 1920, 1080);
    capture.resize(source, 1920, 800, 'crop', true, undefined, 0.25);
    expect(context.drawImage).toHaveBeenLastCalledWith(source, 0, -70, 1920, 1080);
    capture.resize(source, 1920, 2160, 'fit', true, undefined, 1);
    expect(context.drawImage).toHaveBeenLastCalledWith(source, 0, 540, 1920, 1080);
  } finally { vi.unstubAllGlobals(); }
});

it('reuses separate output and crop surfaces, clearing stale alpha on both', () => {
  const source = makeCanvas();
  const resizeContext = { drawImage: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn() };
  const cropContext = { drawImage: vi.fn(), clearRect: vi.fn() };
  const resized = { getContext: () => resizeContext };
  const cropped = { getContext: () => cropContext };
  const createElement = vi.fn().mockReturnValueOnce(resized).mockReturnValueOnce(cropped);
  vi.stubGlobal('document', { createElement });
  try {
    const capture = new ExportOutputSurfaces();
    const region = { x: 10, y: 20, width: 64, height: 36 };
    const first = capture.resize(source, 1280, 720, 'fit', false, '#ff00ff');
    const firstCrop = capture.crop(first, region);
    expect(capture.resize(source, 1280, 720, 'fit', true)).toBe(first);
    expect(capture.crop(first, region)).toBe(firstCrop);
    expect(createElement).toHaveBeenCalledTimes(2);
    expect(resizeContext.fillRect).toHaveBeenCalledExactlyOnceWith(0, 0, 1280, 720);
    expect(resizeContext.clearRect).toHaveBeenCalledExactlyOnceWith(0, 0, 1280, 720);
    expect(cropContext.clearRect).toHaveBeenCalledExactlyOnceWith(0, 0, 64, 36);
    expect(cropContext.drawImage).toHaveBeenLastCalledWith(first, 10, 20, 64, 36, 0, 0, 64, 36);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('composes aligned regions directly into their delivery surface, but keeps fractional sampling on the old path', () => {
  const source = makeCanvas();
  const context = { drawImage: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn() };
  const createElement = vi.fn(() => ({ getContext: () => context }));
  vi.stubGlobal('document', { createElement });
  try {
    const surface = new ExportOutputSurfaces();
    const region = { x: 21, y: 18, width: 256, height: 239 };
    const first = surface.composeAlignedRegion(source, 576, 360, region, 'fit', false, '#ff00ff');
    expect(first).toMatchObject({ width: 256, height: 239 });
    expect(context.fillRect).toHaveBeenCalledExactlyOnceWith(0, 0, 256, 239);
    expect(context.drawImage).toHaveBeenLastCalledWith(source, -21, 0, 576, 324);
    expect(surface.composeAlignedRegion(source, 576, 360, region, 'fit', true)).toBe(first);
    expect(context.clearRect).toHaveBeenCalledExactlyOnceWith(0, 0, 256, 239);
    expect(surface.composeAlignedRegion(source, 240, 402, { x: 95, y: 225, width: 115, height: 104 }, 'crop', true))
      .toBeUndefined();
    expect(createElement).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllGlobals(); }
});

it('records region composition independently from Stage drawing at fixed output scale', () => {
  const source = makeCanvas();
  const context = { drawImage: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn() };
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
  try {
    const surfaces = new ExportOutputSurfaces();
    const settings = { width: 1280, height: 720, fit: 'fit' as const, transparent: true, fps: 24 } as import('../../src/shared/export-output-profile').ExportRenderSettings;
    const onComposition = vi.fn();
    const region = { x: 100, y: 50, width: 440, height: 520 };
    const base = { authorWidth: 1920, authorHeight: 1080, settings, observationRegion: region, onComposition };
    const clipped = composeCapturedExportOutput(source, surfaces, { ...base, localizedObservationComposite: true });
    expect(clipped).toMatchObject({ width: 440, height: 520 });
    expect(onComposition).toHaveBeenLastCalledWith('aligned-region');
    expect(context.drawImage).toHaveBeenLastCalledWith(source, -100, -50, 1280, 720);
    const full = composeCapturedExportOutput(source, surfaces, base);
    expect(full).toMatchObject({ width: 440, height: 520 });
    expect(onComposition).toHaveBeenLastCalledWith('observation-crop');
    expect(context.drawImage.mock.calls.at(-2)).toEqual([source, 0, 0, 1280, 720]);
    expect(context.drawImage.mock.calls.at(-1)?.slice(1)).toEqual([100, 50, 440, 520, 0, 0, 440, 520]);
  } finally { vi.unstubAllGlobals(); }
});
