export interface SynchronouslyDrawableLayer {
  draw(): unknown;
}

/** Draws every output scene layer synchronously before the Stage is captured. */
export function drawStageLayersSynchronously(
  layers: readonly SynchronouslyDrawableLayer[],
): number {
  if (layers.length === 0) {
    throw new Error('The export Stage has no scene layers to draw.');
  }
  for (const layer of layers) layer.draw();
  return layers.length;
}

/** react-konva still queues a batch on prop changes with autoDrawEnabled off.
 * Only the hidden synchronous layer has a capture owner for every draw. */
export function ownSynchronousStageDraws<T extends { batchDraw(): T }>(layer: T): () => void {
  const batchDraw = layer.batchDraw;
  const deferToCapture = () => layer;
  layer.batchDraw = deferToCapture;
  return () => {
    if (layer.batchDraw === deferToCapture) layer.batchDraw = batchDraw;
  };
}
