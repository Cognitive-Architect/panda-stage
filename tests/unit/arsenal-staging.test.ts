import { expect, it } from 'vitest';
import { fitImportedLayer } from '../../src/domain/services/LayerPlacementService';
import { fittedTrial, trialFrameBox, trialPlacement, stagePoint } from '../../src/renderer/features/assets/arsenalStaging';

const size = { width: 1920, height: 1080 } as const;

it('keeps tiny poses and moving crops at the same legal scale as the placed layer through camera zoom', () => {
  const canvas = { width: 32, height: 32 };
  const trial = { position: { x: 960, y: 540 }, fit: { width: 1248, height: 702 } };
  const camera = { centerX: 960, centerY: 540, zoom: 0.5 };
  expect(fittedTrial(canvas, trial.fit)).toEqual({ width: 640, height: 640 });
  expect(fittedTrial(canvas, trial.fit, camera.zoom)).toEqual({ width: 320, height: 320 });
  expect(trialFrameBox(canvas, { x: 16, y: 0, width: 16, height: 32 }, trial, 0, camera.zoom))
    .toEqual({ position: { x: 1040, y: 540 }, width: 160, height: 320 });
  expect(fitImportedLayer(size, canvas, trialPlacement(size, trial, camera)).initialScale).toBe(20);
  expect(fitImportedLayer(size, canvas, {}).initialScale).toBe(1);
});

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
