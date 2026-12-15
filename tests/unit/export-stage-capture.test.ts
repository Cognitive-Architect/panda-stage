import { describe, expect, it, vi } from 'vitest';
import {
  captureExportStageCanvas,
  cropExportObservationCanvas,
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
