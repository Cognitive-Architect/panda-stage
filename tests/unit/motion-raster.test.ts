import { afterEach, expect, it, vi } from 'vitest';
import { createMotionRaster } from '../../src/export-renderer/motion-raster';

afterEach(() => vi.unstubAllGlobals());

class Tile {
  constructor(readonly width: number, readonly height: number, readonly data: Uint8ClampedArray) {}
  getContext() { return { getImageData: () => ({ data: this.data.slice() }) }; }
}

function sprite(width: number, ...row: number[]) {
  return new Tile(width, 2, new Uint8ClampedArray([...row, ...row])) as unknown as OffscreenCanvas;
}

it('preserves sub-pixel camera motion, premultiplied edges and the final partial group of pixels', () => {
  vi.stubGlobal('OffscreenCanvas', Tile);
  const frame = createMotionRaster(6, 2)!;
  const bg = sprite(2, 0, 0, 0, 255, 160, 0, 0, 255);
  expect(frame.draw(bg, 0, 0, 6, 2, true)).toBe(true);
  expect([...frame.pixels.slice(0, 4)]).toEqual([0, 0, 0, 255]);
  const before = frame.pixels[8]!;
  expect(frame.draw(bg, -0.5, 0, 6.5, 2, true)).toBe(true);
  expect(frame.pixels[8]).toBeGreaterThan(before);
  const front = sprite(2, 0, 200, 0, 128, 0, 200, 0, 128);
  expect(frame.draw(front, 3, 0, 3, 2, false)).toBe(true);
  expect([...frame.pixels.slice(-4)]).toEqual([80, 100, 0, 255]);
  expect([...frame.pixels.slice(24, 28)]).toEqual([0, 0, 0, 255]);
  expect(frame.draw(front, 0, 0, 6, 2, true)).toBe(false);
  expect(frame.draw(bg, 0.5, 0, 6, 2, true)).toBe(false);
  expect(frame.draw(front, 1, 0, -3, 2, false)).toBe(false);
});
