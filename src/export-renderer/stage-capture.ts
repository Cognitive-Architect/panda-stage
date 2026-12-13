import { fitExportRectangle } from '../shared/export-output-profile';

export interface ExportSceneLayerCanvas {
  getNativeCanvasElement(): HTMLCanvasElement;
}

export interface ExportSceneStageCanvas {
  getLayers(): readonly ExportSceneLayerCanvas[];
  toCanvas(options: { pixelRatio: number }): HTMLCanvasElement;
}

export type ExportStageCaptureStrategy =
  | 'drawn-output-layer'
  | 'stage-composite';

/** Rasterize the already-composed project canvas at the frozen output size. */
export function resizeExportOutputCanvas(source: HTMLCanvasElement, width: number, height: number, fit?: 'fit' | 'crop', transparent = true, background?: string): HTMLCanvasElement {
  if (source.width === width && source.height === height && (!background || transparent)) return source;
  const target = document.createElement('canvas');
  target.width = width;
  target.height = height;
  const context = target.getContext('2d');
  if (!context) throw new Error('Cannot prepare the export output canvas.');
  context.imageSmoothingQuality = 'high';
  if (!transparent) {
    context.fillStyle = background ?? '#000';
    context.fillRect(0, 0, width, height);
  }
  const output = fit ? fitExportRectangle(source.width, source.height, width, height, fit)
    : { x: 0, y: 0, width, height };
  context.drawImage(source, output.x, output.y, output.width, output.height);
  return target;
}

/** Reuses the already drawn output canvas when possible; multi-layer Stages are composited. */
export function captureExportStageCanvas(
  stage: ExportSceneStageCanvas,
): { canvas: HTMLCanvasElement; strategy: ExportStageCaptureStrategy } {
  const layers = stage.getLayers();
  if (layers.length === 0) {
    throw new Error('The export Stage has no output scene layers.');
  }
  if (layers.length === 1) {
    return {
      canvas: layers[0]!.getNativeCanvasElement(),
      strategy: 'drawn-output-layer',
    };
  }
  return {
    canvas: stage.toCanvas({ pixelRatio: 1 }),
    strategy: 'stage-composite',
  };
}
