import { fitExportRectangle, type ExportRenderSettings } from '../shared/export-output-profile';
import type { ExportRasterCapture } from '../shared/export-production-check';
import type { DirectExportViewport } from '../shared/stage/direct-export-viewport';
import { observationRegionFits, type ExportObservationRegion } from '../shared/desktop-frame-observation';

export interface ExportSceneLayerCanvas {
  getNativeCanvasElement(): HTMLCanvasElement;
  name?(): string;
}

export interface ExportSceneStageCanvas {
  getLayers(): readonly ExportSceneLayerCanvas[];
  toCanvas(options: { pixelRatio: number }): HTMLCanvasElement;
}

export type ExportStageCaptureStrategy =
  | 'drawn-output-layer'
  | 'stage-composite';

function captureTarget(width: number, height: number, reusable?: HTMLCanvasElement) {
  const target = reusable ?? document.createElement('canvas');
  const sameSize = reusable !== undefined && target.width === width && target.height === height;
  if (!sameSize) {
    target.width = width;
    target.height = height;
  }
  return { target, reused: sameSize };
}

/** Owns two private scratch surfaces. Callers finish capture before drawing another frame. */
export class ExportOutputSurfaces {
  private resized?: HTMLCanvasElement;
  private cropped?: HTMLCanvasElement;

  resize(source: HTMLCanvasElement, width: number, height: number, fit?: 'fit' | 'crop', transparent = true, background?: string, cropPosition?: number) {
    const result = resizeExportOutputCanvas(source, width, height, fit, transparent, background, this.resized, cropPosition);
    if (result !== source) this.resized = result;
    return result;
  }

  composeAlignedRegion(source: HTMLCanvasElement, width: number, height: number,
    region: ExportObservationRegion, fit: 'fit' | 'crop', transparent: boolean, background?: string, cropPosition?: number) {
    if (!observationRegionFits(region, width, height) || (source.width === width && source.height === height) ||
        (region.width === width && region.height === height)) return undefined;
    const output = fitExportRectangle(source.width, source.height, width, height, fit, cropPosition);
    // Translation by whole output pixels keeps the original source sampling
    // grid. Fractional destinations can filter differently at clipped edges
    // and must retain resize-then-crop.
    if (![output.x, output.y, output.width, output.height].every(Number.isInteger)) return undefined;
    const { target, reused } = captureTarget(region.width, region.height, this.cropped);
    const context = target.getContext('2d');
    if (!context) throw new Error('Cannot prepare the observation output canvas.');
    context.imageSmoothingQuality = 'high';
    if (transparent) {
      if (reused) context.clearRect(0, 0, region.width, region.height);
    } else {
      context.fillStyle = background ?? '#000';
      context.fillRect(0, 0, region.width, region.height);
    }
    context.drawImage(source, output.x - region.x, output.y - region.y, output.width, output.height);
    this.cropped = target;
    return target;
  }

  crop(source: HTMLCanvasElement, region: ExportObservationRegion) {
    const result = cropExportObservationCanvas(source, region, this.cropped);
    if (result !== source) this.cropped = result;
    return result;
  }
}

/** The target surface already has the negotiated geometry and pixels. */
export function composeCapturedExportOutput(
  source: HTMLCanvasElement,
  surfaces: ExportOutputSurfaces,
  config: {
    authorWidth: number;
    authorHeight: number;
    settings?: ExportRenderSettings;
    observationRegion?: ExportObservationRegion;
    actorCrop?: ExportObservationRegion;
    directOutput?: DirectExportViewport;
    localizedObservationComposite?: boolean;
    onComposition?: (mode: ExportRasterCapture['composition']) => void;
  },
): HTMLCanvasElement {
  const { authorWidth, authorHeight, settings, observationRegion, directOutput } = config;
  const expectedWidth = directOutput?.width ?? authorWidth;
  const expectedHeight = directOutput?.height ?? authorHeight;
  if (source.width !== expectedWidth || source.height !== expectedHeight) {
    throw new Error(`隐藏舞台尺寸错误：${source.width}x${source.height}，应为 ${expectedWidth}x${expectedHeight}。`);
  }
  if (directOutput) { config.onComposition?.('full-output'); return source; }
  const actorCrop = config.actorCrop;
  if (actorCrop) {
    if (!observationRegionFits(actorCrop, source.width, source.height)) throw new Error('ACTOR_CROP_NONEMPTY');
    // Only remove transparent pixels. Never silently trim a hand, effect or caption.
    const ctx = source.getContext('2d');
    if (!ctx) throw new Error('ACTOR_CROP_NONEMPTY');
    const bands = [[0, 0, source.width, actorCrop.y], [0, actorCrop.y + actorCrop.height, source.width, source.height - actorCrop.y - actorCrop.height],
      [0, actorCrop.y, actorCrop.x, actorCrop.height], [actorCrop.x + actorCrop.width, actorCrop.y, source.width - actorCrop.x - actorCrop.width, actorCrop.height]];
    for (const [x, y, w, h] of bands) if (w! > 0 && h! > 0) {
      const pixels = ctx.getImageData(x!, y!, w!, h!).data;
      for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== 0) throw new Error('ACTOR_CROP_NONEMPTY');
    }
    config.onComposition?.('actor-crop');
    return surfaces.crop(source, actorCrop);
  }
  const width = settings?.width ?? authorWidth;
  const height = settings?.height ?? authorHeight;
  if (observationRegion && config.localizedObservationComposite && settings && 'fit' in settings) {
    const local = surfaces.composeAlignedRegion(source, width, height, observationRegion, settings.fit,
      settings.transparent, settings.background, settings.cropPosition);
    if (local) { config.onComposition?.('aligned-region'); return local; }
  }
  const output = settings && 'fit' in settings
    ? surfaces.resize(source, width, height, settings.fit, settings.transparent, settings.background, settings.cropPosition)
    : surfaces.resize(source, width, height);
  config.onComposition?.(observationRegion ? 'observation-crop' : 'full-output');
  return observationRegion ? surfaces.crop(output, observationRegion) : output;
}

/** Rasterize the already-composed project canvas at the frozen output size. */
export function resizeExportOutputCanvas(source: HTMLCanvasElement, width: number, height: number, fit?: 'fit' | 'crop', transparent = true, background?: string, reusable?: HTMLCanvasElement, cropPosition?: number): HTMLCanvasElement {
  if (source.width === width && source.height === height && (!background || transparent)) return source;
  const { target, reused } = captureTarget(width, height, reusable === source ? undefined : reusable);
  const context = target.getContext('2d');
  if (!context) throw new Error('Cannot prepare the export output canvas.');
  if (reused && transparent) context.clearRect(0, 0, width, height);
  context.imageSmoothingQuality = 'high';
  if (!transparent) {
    context.fillStyle = background ?? '#000';
    context.fillRect(0, 0, width, height);
  }
  const output = fit ? fitExportRectangle(source.width, source.height, width, height, fit, cropPosition)
    : { x: 0, y: 0, width, height };
  context.drawImage(source, output.x, output.y, output.width, output.height);
  return target;
}

/** Extract output pixels without changing scene composition, camera, or scale. */
export function cropExportObservationCanvas(source: HTMLCanvasElement, region: ExportObservationRegion, reusable?: HTMLCanvasElement): HTMLCanvasElement {
  if (!observationRegionFits(region, source.width, source.height)) throw new Error('Observation region is outside the composed frame.');
  const { x, y, width, height } = region;
  if (x === 0 && y === 0 && width === source.width && height === source.height) return source;
  const { target, reused } = captureTarget(width, height, reusable === source ? undefined : reusable);
  const context = target.getContext('2d');
  if (!context) throw new Error('Cannot prepare the observation output canvas.');
  if (reused) context.clearRect(0, 0, width, height);
  context.drawImage(source, x, y, width, height, 0, 0, width, height);
  return target;
}

/** Reuses the already drawn output canvas when possible; multi-layer Stages are composited. */
export function captureExportStageCanvas(
  stage: ExportSceneStageCanvas,
): { canvas: HTMLCanvasElement; subtitleCanvas?: HTMLCanvasElement; strategy: ExportStageCaptureStrategy } {
  const layers = stage.getLayers();
  if (layers.length === 0) {
    throw new Error('The export Stage has no output scene layers.');
  }
  // The transition owns the picture only. Keep its subtitle layer out
  // of the stage composite until both pictures have been blended.
  if (layers.length === 2 && layers[1]!.name?.() === 'sequence-subtitles') {
    return { canvas: layers[0]!.getNativeCanvasElement(), subtitleCanvas: layers[1]!.getNativeCanvasElement(),
      strategy: 'drawn-output-layer' };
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
