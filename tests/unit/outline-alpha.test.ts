import { expect, it } from 'vitest';
import { applyOutlineAlpha } from '../../src/renderer/stage/outlineAlpha';

it.each([
  [1, 7, 1], [7, 1, 2], [9, 8, 2], [13, 17, 4], [5, 3, 32],
])('keeps exact edge coverage at %i × %i with a %i px outline', (width, height, radius) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data.set([i, 31, 80, [0, 73, 128, 219, 255, 0, 42][i % 7]!], i * 4);
  }
  const expected = data.slice();
  // Independent square-neighbourhood reference, including clipped borders.
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let peak = 0;
      for (let row = Math.max(0, y - radius); row <= Math.min(height - 1, y + radius); row++) {
        for (let col = Math.max(0, x - radius); col <= Math.min(width - 1, x + radius); col++) {
          peak = Math.max(peak, data[(row * width + col) * 4 + 3]!);
        }
      }
      const offset = (y * width + x) * 4 + 3;
      const alpha = data[offset]!;
      expected[offset] = alpha === 255 ? 0 : 255 * (peak - alpha) / (255 - alpha);
    }
  }
  applyOutlineAlpha({ width, height, data }, radius);
  expect(data).toEqual(expected);
});
