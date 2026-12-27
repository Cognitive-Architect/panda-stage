import { expect, it } from 'vitest';
import { fittedTrial, trialPlacement, stagePoint } from '../../src/renderer/features/assets/arsenalStaging';

const size = { width: 1920, height: 1080 };
it('fits a pose in a shared trial box without changing its aspect ratio', () => {
  expect(fittedTrial({ width: 400, height: 800 }, { width: 880, height: 400 })).toEqual({ width: 200, height: 400 });
  expect(fittedTrial({ width: 800, height: 400 }, { width: 400, height: 880 })).toEqual({ width: 400, height: 200 });
});

it('maps the stage rectangle to project pixels independently of monitor or panel zoom', () => {
  expect(stagePoint({ left: 130, top: 70, width: 960, height: 540 }, size, { x: 450, y: 270 }))
    .toEqual({ x: 640, y: 400 });
});

it('places a trial at the same visible point through a zoomed and rotated camera', () => {
  const pose = { position: { x: 1160, y: 440 }, fit: { width: 540, height: 660 } };
  expect(trialPlacement(size, pose)).toEqual(pose);
  const result = trialPlacement(size, pose, { centerX: 600, centerY: 520, rotationDeg: 90, zoom: 2 });
  expect(result.position.x).toBeCloseTo(650);
  expect(result.position.y).toBeCloseTo(620);
  expect(result.fit).toEqual({ width: 270, height: 330 });
});
