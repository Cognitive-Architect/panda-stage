import type { ArtworkCalibration, ArtworkRegistration } from '../models/artworkRegistration';
import type { Layer } from '../models';
import { findVisibleImageBounds } from '../../shared/visible-image-bounds';

type Size = { width: number; height: number };
type Point = { x: number; y: number };
type Pixels = Size & { data: ArrayLike<number> };

/** Invert the same similarity applied to this layer by artwork replacement. */
export function artworkPixel(point: Point, size: Size, fit?: ArtworkRegistration) {
  if (!fit) return { x: point.x + size.width / 2, y: point.y + size.height / 2 };
  const angle = fit.rotationDeg * Math.PI / 180;
  const x = (point.x - fit.x) / fit.scale, y = (point.y - fit.y) / fit.scale;
  return { x: x * Math.cos(angle) + y * Math.sin(angle), y: -x * Math.sin(angle) + y * Math.cos(angle) };
}

export function visibleArtworkFits(original?: Pixels, replacement?: Pixels) {
  const bounds = (pixels?: Pixels) => {
    if (!pixels) return;
    const { width, height, data } = pixels;
    const box = findVisibleImageBounds(data, width, height);
    if (!box) return;
    // Recover integer pixel edges before projecting the marks back with floor().
    const radius = Math.round(box.width * width) / 2;
    return { x: Math.round(box.x * width) + radius, y: Math.round((box.y + box.height) * height), radius };
  };
  const a = bounds(original), b = bounds(replacement);
  if (!a || !b || !original || !replacement || Math.min(a.radius, b.radius) < 1) return;
  // Anchor the visible base, not the centre of the (possibly padded) file.
  const align = (keepSize: boolean): ArtworkCalibration => {
    const line = (box: typeof a, size: Size): [Point, Point] => [
      { x: box.x, y: box.y },
      { x: Math.min(size.width, box.x + (keepSize ? Math.min(a.radius, b.radius) : box.radius)), y: box.y },
    ];
    return { original: line(a, original), replacement: line(b, replacement) };
  };
  return { fitWidth: align(false), keepSize: align(true) };
}

/** Sample the *source*, before compositing. A sleeve or finger may legitimately
 * cover this pixel on stage. An opaque pixel alone does not prove a good grip. */
export function artworkGripSamples(layer: Layer, size: Size, fit?: ArtworkRegistration, pixels?: Pixels) {
  return (layer.contactPasses ?? []).flatMap(pass => {
    if (pass.kind !== 'handoff' || pass.layerId !== layer.id || !pass.handoffTiming) return [];
    const { first, second } = pass.handoffTiming;
    return [first, second].map(grip => {
      const mark = layer.contactMarks?.find(m => m.kind === 'grip' && m.id === grip.markId);
      const point = mark && artworkPixel(mark.start, size, fit);
      const x = point && Math.floor(point.x), y = point && Math.floor(point.y);
      const outside = x !== undefined && y !== undefined && (x < 0 || x >= size.width || y < 0 || y >= size.height);
      const alpha = !outside && x !== undefined && y !== undefined && pixels?.width === size.width && pixels.height === size.height
        ? pixels.data[(y * size.width + x) * 4 + 3] : undefined;
      // Compare distances in the unchanged prop basis, even when the new
      // painting was scaled. This is an axis sample, not a penetration test.
      let axisEdgePx: number | undefined;
      if (alpha && pixels && x !== undefined && y !== undefined) {
        const opaque = (u: number, v: number) => u >= 0 && u < size.width && v >= 0 && v < size.height &&
          pixels.data[(v * size.width + u) * 4 + 3]! > 0;
        let d = 1;
        while (opaque(x - d, y) && opaque(x + d, y) && opaque(x, y - d) && opaque(x, y + d)) d++;
        axisEdgePx = (d - 0.5) * (fit?.scale ?? 1);
      }
      return { frame: grip.graspFrame, actorId: grip.actorId, markId: grip.markId, label: mark?.name,
        point, axisEdgePx, status: outside ? '图外' : alpha === undefined ? '未查' : alpha === 0 ? '透明' : '有像素' };
    });
  }).sort((a, b) => a.frame - b.frame);
}
