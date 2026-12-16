import type Konva from 'konva';
import { StageDirtyRectPainter, type StageDirtyDraw } from './stage-dirty-rects';

const fullPaint: StageDirtyDraw = { mode: 'full', pixelUpperBound: null };

/** A local adapter for the read-only Preview scene Layer's existing draw
 * calls. Auto-draw, RAF, all editor Layers and hit-canvas behavior are
 * unchanged. An unknown writer or reset returns us to a full scene draw. */
export function attachProductPreviewDirtyCanvas(
  layer: Konva.Layer,
  scopeAtDraw: () => string | undefined,
  reportPaint: (paint: StageDirtyDraw) => void,
): () => void {
  const painter = new StageDirtyRectPainter();
  const canvas = layer.getNativeCanvasElement();
  const draw = layer.drawScene;
  const setSize = layer.setSize;
  const clear = layer.clear;
  let fontGeneration = canvas.ownerDocument.fonts?.ready;
  const reset = () => painter.reset();
  const contextRestored = () => { reset(); layer.batchDraw(); };

  const drawScene: typeof layer.drawScene = (...args) => {
    const alternate = args[0];
    // Konva toCanvas/cache may draw this node into a scratch surface.
    // Never clip the live canvas or record a baseline for that caller.
    if (alternate && alternate !== layer.getCanvas()) return draw.apply(layer, args);
    const fonts = canvas.ownerDocument.fonts;
    if (fontGeneration !== fonts?.ready) {
      fontGeneration = fonts?.ready;
      reset();
    }
    const scope = !args.some(value => value !== undefined) && fonts?.status === 'loaded' ? scopeAtDraw() : undefined;
    if (!scope) {
      reset();
      const result = draw.apply(layer, args);
      reportPaint(fullPaint);
      return result;
    }
    reportPaint(painter.drawPreviewScene(layer, scope, () => { draw.apply(layer, args); }));
    return layer;
  };
  const resizeScene: typeof layer.setSize = (...args) => {
    reset();
    return setSize.apply(layer, args);
  };
  const clearScene: typeof layer.clear = (...args) => {
    reset();
    return clear.apply(layer, args);
  };
  layer.drawScene = drawScene;
  layer.setSize = resizeScene;
  layer.clear = clearScene;
  canvas.addEventListener('contextlost', reset);
  canvas.addEventListener('contextrestored', contextRestored);
  return () => {
    reset();
    if (layer.drawScene === drawScene) layer.drawScene = draw;
    if (layer.setSize === resizeScene) layer.setSize = setSize;
    if (layer.clear === clearScene) layer.clear = clear;
    canvas.removeEventListener('contextlost', reset);
    canvas.removeEventListener('contextrestored', contextRestored);
  };
}
