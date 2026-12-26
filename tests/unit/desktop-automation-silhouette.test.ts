import { expect, it } from 'vitest';
import { measureSilhouetteAlpha } from '../../src/main/ipc/desktop-automation-silhouette';
import { encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';

const width = 9, height = 8;
type Pixel = readonly [x: number, y: number, alpha?: number];

function png(pixels: readonly Pixel[]) {
  const data = new Uint8Array(width * height * 4);
  for (const [x, y, alpha = 255] of pixels) data.set([60, 80, 100, alpha], 4 * (y * width + x));
  return encodeRgbaPng({ width, height, data });
}

it('measures the farthest tip pixel to the nearest real torso pixel, including a gap inside its bounding box', () => {
  const torso = png([[1, 1], [8, 1], [1, 7], [8, 7]]);
  const tip = png([[4, 5], [4, 4, 80], [1, 1]]);
  const visible = measureSilhouetteAlpha(width, height, tip, torso, png([]), true);
  const hidden = measureSilhouetteAlpha(width, height, tip, torso, tip, true);
  expect(visible).toMatchObject({
    outsideTorsoPixels: 2, protrusionPx: Math.sqrt(18), farthestTipPixel: { x: 4, y: 4 }, visibleAlphaFraction: 1,
  });
  expect(hidden).toMatchObject({ protrusionPx: visible.protrusionPx, farthestTipPixel: visible.farthestTipPixel, visibleAlphaFraction: expect.any(Number) });
  expect(hidden.visibleAlphaFraction).toBeLessThan(visible.visibleAlphaFraction!);
});

it('separates mask loss from foreground attenuation on the actual in-stage alpha grid', () => {
  const tip = png([[2, 2], [3, 2]]);
  const torso = png([[1, 1]]);
  const clipped = png([[2, 2, 128], [3, 2]]);
  const front = png([[3, 2, 128]]);
  const result = measureSilhouetteAlpha(width, height, tip, torso, front, true, clipped);
  expect(result.visibilityBreakdown).toEqual({ scope: 'in-stage-alpha-only', stageClipping: 'unknown',
    fullContourVisibleFraction: null, maskLossFraction: 127 / 510, foregroundLossFraction: 128 / 510,
    visibleFraction: 0.5 });
  expect(result.protrusionPx).toBe(Math.sqrt(5));
});

it('reports no protrusion when the tip is inside, and unknown if either contour is absent', () => {
  const point = png([[1, 1]]);
  const empty = png([]);
  expect(measureSilhouetteAlpha(width, height, point, point, empty, true)).toMatchObject({ outsideTorsoPixels: 0, protrusionPx: 0, farthestTipPixel: null });
  expect(measureSilhouetteAlpha(width, height, point, empty, empty, true)).toMatchObject({ outsideTorsoPixels: null, protrusionPx: null, farthestTipPixel: null });
  expect(measureSilhouetteAlpha(width, height, empty, point, empty, true)).toMatchObject({ outsideTorsoPixels: null, protrusionPx: null, farthestTipPixel: null });
});

import { ProjectSchema, evaluateShotAtTime } from '../../src/domain';
import { flatSilhouetteProjection, planFlatSilhouette } from '../../src/domain/services/FlatSilhouetteObservation';
import { resolveLayerVisualParts } from '../../src/domain/selectors/visualParts';
import { prepareShotCamera } from '../../src/domain/shot-camera';
import { resizeShotDurationNonDestructive } from '../../src/domain/services/TimelineIntelligenceService';
import { buildProject, IDS } from './domain/testProject';

it('isolates explicit adaptive Parts without changing source pivot or pose and rejects ambiguous selection', () => {
  const base = buildProject();
  const ids = ['71000000-0000-4000-8000-000000000001', '71000000-0000-4000-8000-000000000002'];
  const actor = base.shots[0]!.layers[2]!;
  const project = ProjectSchema.parse({ ...base, characters: [{
    id: IDS.character, name: 'figure', mode: 'adaptive-parts', defaultVoiceProfileId: IDS.voiceProfile,
    defaultScale: 1, defaultFlipX: false,
    parts: ids.map((partId, index) => ({ partId, source: { kind: 'source-instance', sourceId: partId, sourcePoseFrame: 0, effectiveFrame: 0 },
      assetId: IDS.assetChar, imageMapping: { sourceWidth: 640, sourceHeight: 640, crop: { x: 0, y: 0, width: 640, height: 640 }, exportScale: 1 },
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 300, ty: 0 },
      staticAdjustment: { offsetX: 0, offsetY: 0, scale: 1, rotationDeg: 0 }, drawOrder: index, visible: true })),
  }], shots: [{ ...base.shots[0], backgroundLayerId: null, timelineEvents: [],
    layers: [{ ...actor, source: { kind: 'character', characterId: IDS.character } }] }] });
  const shot = project.shots[0]!;
  const probe = { tipLayerId: actor.id, torsoLayerId: actor.id, tipPartId: ids[1]!, torsoPartIds: [ids[0]!], includeProtrusion: true as const };
  const original = JSON.stringify(project);
  const plan = planFlatSilhouette(project, shot, probe, [0, 42]);
  expect(plan?.verifiedPartTimes).toEqual(new Set([0, 42]));
  const originalVisual = resolveLayerVisualParts(project, shot, evaluateShotAtTime(shot, 42, project).layers[0]!, 42);
  const lane = plan!.lanes[0]!;
  const projected = flatSilhouetteProjection(project, shot.id, lane.layers, lane.parts);
  const isolatedShot = projected.shots[0]!;
  const visual = resolveLayerVisualParts(projected, isolatedShot, evaluateShotAtTime(isolatedShot, 42, projected).layers[0]!, 42);
  expect(visual.parts.filter(part => part.visible !== false)).toEqual(originalVisual.parts.filter(part =>
    part.source.kind === 'adaptive-part' && part.source.characterPartId === ids[1]));
  expect(JSON.stringify(project)).toBe(original);
  const visibility = planFlatSilhouette(project, shot, { ...probe, tipPartId: ids[0]!, torsoPartIds: [ids[1]!],
    includeVisibilityBreakdown: true }, [0, 42]);
  // Native owner flattening + resampling need not commute with isolated
  // source-over. A valid contour is not permission to infer visibility.
  expect(visibility).toMatchObject({ hasFront: false, verifiedPartTimes: new Set([0, 42]) });
  expect(visibility?.lanes.map(lane => lane.role)).toEqual(['tip', 'torso']);
  const transformed = ProjectSchema.parse({ ...project, shots: [{ ...shot, layers: [{ ...shot.layers[0]!, scaleX: 0.5, scaleY: 0.5, rotationDeg: 25 }] }] });
  expect(planFlatSilhouette(transformed, transformed.shots[0]!, { ...probe, includeVisibilityBreakdown: true }, [0]))
    .toMatchObject({ hasFront: false, lanes: [{ role: 'tip' }, { role: 'torso' }], verifiedPartTimes: new Set([0]) });
  const withCamera = (camera: NonNullable<typeof shot.camera>) => ProjectSchema.parse({
    ...project, shots: [{ ...shot, camera }],
  });
  const staticCamera = withCamera({ mode: 'static', keys: [] });
  expect(planFlatSilhouette(staticCamera, staticCamera.shots[0]!, probe, [0, 42])?.verifiedPartTimes).toEqual(new Set([0, 42]));
  const fixedCamera = withCamera({ mode: 'manual', keys: [{ timeMs: 0, centerX: 400, centerY: 300,
    zoom: 1.25, rotationDeg: 12, interpolationToNext: 'linear' }] });
  const fixedPlan = planFlatSilhouette(fixedCamera, fixedCamera.shots[0]!, probe, [0, 42]);
  expect(fixedPlan?.verifiedPartTimes).toEqual(new Set([0, 42]));
  expect(flatSilhouetteProjection(fixedCamera, shot.id, fixedPlan!.lanes[0]!.layers, fixedPlan!.lanes[0]!.parts)
    .shots[0]!.camera).toEqual(fixedCamera.shots[0]!.camera);
  const movingCamera = withCamera({ mode: 'manual', keys: [
    { timeMs: 0, centerX: 400, centerY: 300, zoom: 1.25, rotationDeg: 12, interpolationToNext: 'linear' },
    { timeMs: 42, centerX: 500, centerY: 300, zoom: 1.25, rotationDeg: 12, interpolationToNext: 'linear' },
  ] });
  expect(planFlatSilhouette(movingCamera, movingCamera.shots[0]!, probe, [0, 42])).toBeUndefined();
  // Shortening preserves the first authored future camera key as the native
  // interpolation endpoint. One visible key does not prove a fixed camera.
  const shortenedCamera = (successorCenterX: number) => resizeShotDurationNonDestructive(
    withCamera({ mode: 'manual', keys: [
      { timeMs: 0, centerX: 400, centerY: 300, zoom: 1.25, rotationDeg: 12, interpolationToNext: 'linear' },
      { timeMs: 2000, centerX: successorCenterX, centerY: 300, zoom: 1.25, rotationDeg: 12, interpolationToNext: 'linear' },
    ] }), shot.id, 1000).project;
  const shortenedMoving = shortenedCamera(500);
  const shortenedMovingShot = shortenedMoving.shots[0]!;
  expect(shortenedMovingShot.camera!.keys).toHaveLength(1);
  expect(shortenedMovingShot.retainedBeyondDuration!.cameraKeys[0]).toMatchObject({ timeMs: 2000, centerX: 500 });
  expect(prepareShotCamera(shortenedMoving, shortenedMovingShot, 'static')(500)?.centerX).toBe(425);
  expect(planFlatSilhouette(shortenedMoving, shortenedMovingShot, probe, [0, 500])).toBeUndefined();
  const shortenedFixed = shortenedCamera(400);
  expect(shortenedFixed.shots[0]!.retainedBeyondDuration!.cameraKeys).toHaveLength(1);
  expect(planFlatSilhouette(shortenedFixed, shortenedFixed.shots[0]!, probe, [0, 500])?.verifiedPartTimes).toEqual(new Set([0, 500]));
  const autoCamera = withCamera({ mode: 'speaker-focus', keys: [] });
  expect(planFlatSilhouette(autoCamera, autoCamera.shots[0]!, probe, [0])).toBeUndefined();
  const hybrid = withCamera({ mode: 'hybrid', keys: [] });
  expect(planFlatSilhouette(hybrid, hybrid.shots[0]!, probe, [0])).toBeUndefined();
  expect(planFlatSilhouette(project, shot, { ...probe, tipPartId: 'missing' }, [0])).toBeUndefined();
  const hidden = ProjectSchema.parse({ ...project, shots: [{ ...shot, layers: [{ ...shot.layers[0]!,
    characterPartOverrides: { [ids[1]!]: { visible: false } } }] }] });
  expect(planFlatSilhouette(hidden, hidden.shots[0]!, probe, [0])).toBeUndefined();
});

it('proves complete raster alpha with integer pan, and rejects mismatched grid evidence', () => {
  const tip = png([[0, 2], [1, 2]]), torso = png([[0, 2]]), front = png([[0, 2], [1, 2, 128]]);
  const complete = png([[1, 2], [2, 2], [3, 2], [4, 2]]);
  const evidence = { offset: { x: 3, y: 0 }, png: complete, contributionKnown: true };
  const result = measureSilhouetteAlpha(width, height, tip, torso, front, false, undefined, evidence);
  expect(result.visibilityBreakdown).toMatchObject({ scope: 'full-contour-alpha', outOfStageLossFraction: 0.5,
    fullContourAlpha: 1020, inStageContourAlpha: 510, maskLossFraction: 0,
    foregroundLossFraction: (255 + 128) / 1020, fullContourVisibleFraction: 127 / 1020 });
  expect(measureSilhouetteAlpha(width, height, tip, torso, front, false, undefined,
    { ...evidence, offset: { x: 2, y: 0 } }).visibilityBreakdown?.scope).toBe('in-stage-alpha-only');
  expect(measureSilhouetteAlpha(width, height, tip, torso, front, false, undefined,
    { ...evidence, contributionKnown: false }).visibilityBreakdown).toMatchObject({
      scope: 'full-contour-alpha', outOfStageLossFraction: 0.5, fullContourVisibleFraction: null,
      selfOcclusionLossFraction: null, foregroundLossFraction: null });
});
