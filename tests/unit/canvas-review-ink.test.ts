import { expect, it } from 'vitest';
import { reviewPoint, reviewPath, visibleAt } from '../../src/renderer/features/canvas/reviewInkGeometry';

it('records stage units after a zoom and clamps the end of a captured stroke', () => {
  const rect = { left: -30, top: 87, width: 960, height: 540 };
  expect(reviewPoint({ clientX: 220, clientY: 246 }, rect, { width: 1920, height: 1080 }))
    .toEqual({ x: 500, y: 318 });
  expect(reviewPoint({ clientX: 1100, clientY: 25 }, rect, { width: 1920, height: 1080 }))
    .toEqual({ x: 1920, y: 0 });
});

it('keeps a backwards ellipse in the dragged box and a short arrow within its length', () => {
  const points = [{ x: 43, y: 30 }, { x: 13, y: 10 }];
  expect(reviewPath('ellipse', points, 1)).toContain('A 15 10');
  expect(reviewPath('box', points, 1)).toContain('M 13 10');
  expect(reviewPath('freehand', points, 1)).toBe('M 43 30 L 13 10');
  expect(reviewPath('arrow', [{ x: 0, y: 0 }, { x: 2, y: 0 }], 0.1)).not.toContain('NaN');
  expect(reviewPath('arrow', [], 0.3)).toBe('');
});

it('shows review ink only on its frame or selected range and recorded camera mode', () => {
  const mark = { timeMs: 83 };
  expect(visibleAt(mark, 83, false)).toBe(true);
  expect(visibleAt(mark, 125, false)).toBe(false);
  expect(visibleAt(mark, 83, true)).toBe(false);
  const span = { ...mark, range: { startMs: 42, endMs: 210 }, camera: true };
  expect(visibleAt(span, 42, true)).toBe(true);
  expect(visibleAt(span, 210, true)).toBe(false);
});
