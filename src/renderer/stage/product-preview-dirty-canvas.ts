import type Konva from 'konva';
import { StageDirtyRectPainter, type StageDirtyDraw } from './stage-dirty-rects';

const fullPaint: StageDirtyDraw = { mode: 'full', pixelUpperBound: null };

/** Clip only the native artwork draw in Preview or the editor. Konva still
 * owns scheduling, hit testing and overlays. Resets force a full draw. */
export function attachProductPreviewDirtyCanvas(
  layer: Konva.Layer,
  scopeAtDraw: () => string | undefined,
  reportPaint: (paint: StageDirtyDraw) => void,
  coalescedEditorDraw?: () => boolean,
  beforePaint?: () => void,
): () => void {
  const painter = new StageDirtyRectPainter();
  const canvas = layer.getNativeCanvasElement();
  const draw = layer.drawScene;
  const setSize = layer.setSize;
  const clear = layer.clear;
  const batch = layer.batchDraw;
  let queued = false;
  // The automation view already waited for a frame. Collect React-Konva's
  // prop changes in that same turn, including the ordinary hit-canvas draw.
  const drawBatch: typeof layer.batchDraw = () => {
    if (!coalescedEditorDraw?.()) return batch.call(layer);
    if (!queued) {
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (layer.batchDraw === drawBatch) layer.draw();
      });
    }
    return layer;
  };
  if (coalescedEditorDraw) layer.batchDraw = drawBatch;
  let fontGeneration = canvas.ownerDocument.fonts?.ready;
  const reset = () => painter.reset();
  const contextRestored = () => { reset(); layer.batchDraw(); };

  const drawScene: typeof layer.drawScene = (...args) => {
    const alternate = args[0];
    // Konva toCanvas/cache may draw this node into a scratch surface.
    // Never clip the live canvas or record a baseline for that caller.
    if (alternate && alternate !== layer.getCanvas()) return draw.apply(layer, args);
    // A changed backing size must be visible to the dirty-region planner.
    beforePaint?.();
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
    if (layer.batchDraw === drawBatch) layer.batchDraw = batch;
    if (layer.drawScene === drawScene) layer.drawScene = draw;
    if (layer.setSize === resizeScene) layer.setSize = setSize;
    if (layer.clear === clearScene) layer.clear = clear;
    canvas.removeEventListener('contextlost', reset);
    canvas.removeEventListener('contextrestored', contextRestored);
  };
}
