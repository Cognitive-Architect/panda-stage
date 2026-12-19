import { expect, it } from 'vitest';
import { measureSilhouetteAlpha } from '../../src/main/ipc/desktop-automation-silhouette';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';

const width = 9, height = 8;
type Pixel = readonly [x: number, y: number, alpha?: number];

function png(pixels: readonly Pixel[]) {
  const data = new Uint8Array(width * height * 4);
  for (const [x, y, alpha = 255] of pixels) data.set([60, 80, 100, alpha], 4 * (y * width + x));
  return encodeRgbaPng({ width, height, data });
}

it('measures the farthest tip pixel to the nearest real torso pixel, including a gap inside its bounding box', () => {
  const torso = png([[1, 1], [8, 1], [1, 7], [8, 7]]);
  const tip = png([[4, 5], [4, 4, 80], [1, 1]]);
  const visible = measureSilhouetteAlpha(width, height, tip, torso, png([]), true);
  const hidden = measureSilhouetteAlpha(width, height, tip, torso, tip, true);
  expect(visible).toMatchObject({
    outsideTorsoPixels: 2, protrusionPx: Math.sqrt(18), farthestTipPixel: { x: 4, y: 4 }, visibleAlphaFraction: 1,
  });
  expect(hidden).toMatchObject({ protrusionPx: visible.protrusionPx, farthestTipPixel: visible.farthestTipPixel, visibleAlphaFraction: expect.any(Number) });
  expect(hidden.visibleAlphaFraction).toBeLessThan(visible.visibleAlphaFraction!);
});

it('reports no protrusion when the tip is inside, and unknown if either contour is absent', () => {
  const point = png([[1, 1]]);
  const empty = png([]);
  expect(measureSilhouetteAlpha(width, height, point, point, empty, true)).toMatchObject({ outsideTorsoPixels: 0, protrusionPx: 0, farthestTipPixel: null });
  expect(measureSilhouetteAlpha(width, height, point, empty, empty, true)).toMatchObject({ outsideTorsoPixels: null, protrusionPx: null, farthestTipPixel: null });
  expect(measureSilhouetteAlpha(width, height, empty, point, empty, true)).toMatchObject({ outsideTorsoPixels: null, protrusionPx: null, farthestTipPixel: null });
});
