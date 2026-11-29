import { expect, it } from 'vitest';
import { resolveFlaGraphicEditActive } from '../../src/renderer/features/canvas/flaGraphicEditScope';

const active = {
  cameraViewActive: false,
  cameraTool: false,
  playbackActive: false,
  targetKey: 'target',
  scopeTargetKey: 'target',
};

it('lets a matching FLA Graphic edit scope own the canvas', () => {
  expect(resolveFlaGraphicEditActive(active)).toBe(true);
});

it('suspends the projection while playback owns the frame and resumes from the kept scope', () => {
  expect(resolveFlaGraphicEditActive({ ...active, playbackActive: true })).toBe(false);
  expect(resolveFlaGraphicEditActive({ ...active, playbackActive: false })).toBe(true);
});

it('does not own the canvas for a stale target, missing target, camera view or camera tool', () => {
  expect(resolveFlaGraphicEditActive({ ...active, scopeTargetKey: 'other' })).toBe(false);
  expect(resolveFlaGraphicEditActive({ ...active, targetKey: null })).toBe(false);
  expect(resolveFlaGraphicEditActive({ ...active, cameraViewActive: true })).toBe(false);
  expect(resolveFlaGraphicEditActive({ ...active, cameraTool: true })).toBe(false);
});
