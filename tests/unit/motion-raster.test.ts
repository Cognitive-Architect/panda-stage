import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMotionRaster, motionRasterBudget } from '../../src/export-renderer/motion-raster';

beforeEach(() => { vi.stubGlobal('OffscreenCanvas', Tile); });
afterEach(() => vi.unstubAllGlobals());

class Tile {
  constructor(readonly width: number, readonly height: number, readonly data: Uint8ClampedArray) {}
  getContext() { return { getImageData: () => ({ data: this.data.slice() }) }; }
}

function sprite(width: number, ...row: number[]) {
  return new Tile(width, 2, new Uint8ClampedArray([...row, ...row])) as unknown as OffscreenCanvas;
}

it('reserves the planar output before allocating any shared camera planes', () => {
  const frame = createMotionRaster(1280, 720)!;
  const reserved = motionRasterBudget(1280, 720);
  expect(reserved).toBe(frame.byteLength + 1280 * 720 * 1.5);
  frame.toI420('bt709');
  expect(frame.byteLength).toBe(reserved);
});

it('preserves sub-pixel camera motion, premultiplied edges and the final partial group of pixels', () => {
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

it('composites a shared straight-alpha tile over two backgrounds without darkening it twice', () => {
  const row = [255, 255, 255, 0, 240, 160, 40, 128, 0, 0, 0, 255, 0, 0, 0, 0, 120, 80, 40, 64];
  const data = new Uint8ClampedArray([...row, ...row]);
  const shared = new Tile(5, 2, data);
  shared.getContext = () => ({ getImageData: () => ({ data }) });
  for (const level of [0, 255]) {
    const frame = createMotionRaster(5, 2)!;
    const bg = sprite(2, level, level, level, 255, level, level, level, 255);
    expect(frame.draw(bg, 0, 0, 5, 2, true)).toBe(true);
    expect(frame.draw(shared as unknown as OffscreenCanvas, 0, 0, 5, 2, false)).toBe(true);
    expect([...frame.pixels.slice(4, 8)]).toEqual(level ? [247, 207, 147, 255] : [120, 80, 20, 255]);
    expect([...frame.pixels.slice(-4)]).toEqual(level ? [221, 211, 201, 255] : [30, 20, 10, 255]);
  }
});

it('samples both ends when enlarging a clipped background or skipping several source pixels', () => {
  const frame = createMotionRaster(3, 2)!;
  const strip = sprite(9, ...Array.from({ length: 9 }, (_, i) => [i * 30, 255, 0, 255]).flat());
  expect(frame.draw(strip, 0, 0, 3, 2, true)).toBe(true);
  expect([...frame.pixels.slice(-12)]).toEqual([30, 255, 0, 255, 120, 255, 0, 255, 210, 255, 0, 255]);
  expect(frame.draw(strip, -15, 0, 18, 2, true)).toBe(true);
  expect([...frame.pixels.slice(-12)]).toEqual([217, 255, 0, 255, 232, 255, 0, 255, 240, 255, 0, 255]);
});
