import { expect, it } from 'vitest';
import { trialFrameBox, playbackIndex } from '../../src/renderer/features/assets/arsenalStaging';

it('projects the moving crop against the entire action, even through a rotated camera', () => {
  const canvas = { width: 400, height: 100 };
  const trial = { position: { x: 500, y: 300 }, fit: { width: 800, height: 600 } };
  const frame = { x: 300, y: 0, width: 100, height: 100 };
  expect(trialFrameBox(canvas, frame, trial)).toEqual({ position: { x: 800, y: 300 }, width: 200, height: 200 });
  const rotated = trialFrameBox(canvas, frame, trial, 90);
  expect(rotated.position.x).toBeCloseTo(500);
  expect(rotated.position.y).toBeCloseTo(0);
});

it('keeps authored time after stalled animation callbacks and wraps without drifting', () => {
  expect(playbackIndex(0, 24, 60, 1000)).toBe(24);
  expect(playbackIndex(12, 24, 60, 2000)).toBe(0);
  expect(playbackIndex(1, 30, 60, 8123)).toBe(4);
});
