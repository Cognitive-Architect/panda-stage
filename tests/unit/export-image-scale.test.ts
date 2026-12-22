import { expect, it } from 'vitest';
import { exportImageSource } from '../../src/renderer/stage/export-image-scale';

it('shares a decoded image at nearby sizes but isolates successive reductions', () => {
  const original = 'blob:file:///source';
  const first = exportImageSource(original, 0.09);
  const tiny = exportImageSource(original, 0.057);
  expect(exportImageSource(original, 0.08)).toBe(first);
  expect(tiny).not.toBe(first);
  expect(tiny.split('#')[0]).toBe(original);
  expect(exportImageSource(original, 1)).toBe(original);
  expect(exportImageSource('asset.png', 0.09)).toBe('asset.png');
  expect(exportImageSource(original, 0)).toBe(original);
});
