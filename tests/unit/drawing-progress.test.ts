import { expect, it } from 'vitest';
import { trackDrawingProgress } from '../../src/main/services/drawing-progress';

it('estimates only stable drawing work, never extrapolating a reused span or a previous worker count', () => {
  const sample = trackDrawingProgress(400);
  expect(sample(0, 0, 0, 1).remainingSeconds).toBeUndefined();
  expect(sample(1000, 20, 20, 1).remainingSeconds).toBeUndefined();
  expect(sample(3000, 60, 60, 1)).toMatchObject({ fps: 20, remainingSeconds: 17 });
  expect(sample(3100, 180, 60, 1).remainingSeconds).toBeUndefined();
  expect(sample(6100, 240, 120, 1)).toMatchObject({ fps: 20, remainingSeconds: 8 });
  expect(sample(6200, 241, 121, 3).remainingSeconds).toBeUndefined();
  expect(sample(9200, 361, 241, 3)).toMatchObject({ fps: 40, remainingSeconds: 1 });
  expect(sample(10100, 400, 280, 3).remainingSeconds).toBeUndefined();
});

it('resets on a paused, stalled or restarted renderer', () => {
  const sample = trackDrawingProgress(300);
  sample(2000, 20, 20, 2);
  expect(sample(5000, 80, 80, 2).remainingSeconds).toBe(11);
  expect(sample(20000, 81, 81, 2).remainingSeconds).toBeUndefined();
  expect(sample(20500, 5, 5, 2).remainingSeconds).toBeUndefined();
  expect(sample(24000, 5, 5, 2).remainingSeconds).toBeUndefined();
});
