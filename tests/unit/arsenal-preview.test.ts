import { expect, it } from 'vitest';
import { cropBetween, zoomAround, containImage } from '../../src/renderer/features/assets/ArsenalPreview';

it('fits the entire source and excludes letterbox space from reverse drag crops', () => {
  expect(containImage(400, 500, 1600, 800)).toEqual({ width: 400, height: 200 });
  expect(containImage(400, 500, 800, 1600)).toEqual({ width: 250, height: 500 });
  const rect = { left: 100, top: 150, width: 400, height: 200 };
  expect(cropBetween(rect, { x: 300, y: 290 }, { x: 58, y: 108 })).toEqual({ x: 0, y: 0, width: 0.5, height: 0.7 });
  expect(cropBetween(rect, { x: 300, y: 250 }, { x: 501, y: 351 })).toEqual({ x: 0.5, y: 0.5, width: 0.5, height: 0.5 });
  expect(cropBetween(rect, { x: 0, y: 140 }, { x: 130, y: 150 })).toBeUndefined();
});

it('keeps the point under the pointer still as a panned preview zooms', () => {
  const previous = { x: 10, y: -10, zoom: 1 };
  const next = zoomAround(previous, 2, { x: 30, y: 20 });
  expect(next).toEqual({ x: -10, y: -40, zoom: 2 });
  expect(zoomAround(next, 0.5, { x: 30, y: 20 })).toEqual(previous);
});
