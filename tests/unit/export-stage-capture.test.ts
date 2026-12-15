import { describe, expect, it, vi } from 'vitest';
import {
  captureExportStageCanvas,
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
