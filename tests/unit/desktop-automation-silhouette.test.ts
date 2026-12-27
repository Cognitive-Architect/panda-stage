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

it('measures only subject alpha in the fixed director box without treating empty space as a clear face', () => {
  const tip = png([[1, 1], [2, 2], [3, 2, 128], [4, 2], [3, 4]]);
  const clipped = png([[1, 1], [2, 2, 128], [3, 2, 128], [4, 2], [3, 4]]);
  const front = png([[1, 1], [3, 2, 128], [2, 3]]);
  const focus = (x: number) => measureSilhouetteAlpha(width, height, tip, undefined, front, false, clipped,
    undefined, { x, y: 2, width: 2, height: 2 });
  const measured = focus(2);
  expect(measured.focusVisibility).toEqual({ targetAlpha: 383, maskLossFraction: 127 / 383,
    foregroundLossFraction: 128 * 128 / (383 * 255), visibleFraction: (128 * 255 + 128 * 127) / (383 * 255) });
  expect(measured.visibilityBreakdown).toEqual(measureSilhouetteAlpha(width, height, tip, undefined, front, false, clipped).visibilityBreakdown);
  expect(focus(7).focusVisibility).toEqual({ targetAlpha: 0, maskLossFraction: null, foregroundLossFraction: null, visibleFraction: null });
});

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

it('isolates a held PNG character, its prop and real foreground on the shot 14 grid', () => {
  const base = buildProject();
  const [back, prop, actor] = base.shots[0]!.layers;
  const control = { ...back!, source: { kind: 'control' }, x: 0, y: 0, zIndex: 2 };
  const project = ProjectSchema.parse({ ...base, characters: [{ ...base.characters[0], mode: 'composite',
    bodyAssetId: IDS.assetChar, facePlacement: { offsetX: 20, offsetY: -10, scale: 0.45 } }],
    shots: [{ ...base.shots[0], backgroundLayerId: null, layers: [
      { ...actor, x: 120, y: 440, parentLayerId: control.id, zIndex: 1, flipX: true, rotationDeg: 5 },
      control, { ...prop, opacity: 0.5, zIndex: 3 }],
    timelineEvents: [{ id: crypto.randomUUID(), type: 'expression', layerId: IDS.layerChar, startMs: 42, endMs: 42,
      expressionId: IDS.expressionAngry }] }] });
  const shot = project.shots[0]!;
  const probe = { tipLayerId: IDS.layerChar, torsoLayerId: IDS.layerAsset, includeVisibilityBreakdown: true as const };
  const plan = planFlatSilhouette(project, shot, probe, [0, 42]);
  expect(plan?.lanes.find(row => row.role === 'front')?.layers).toEqual(new Set([IDS.layerAsset]));
  expect(plan?.fullContourOffset?.x).toBeGreaterThan(0);
  const opposite = planFlatSilhouette(project, shot, { ...probe, tipLayerId: IDS.layerAsset, torsoLayerId: IDS.layerChar }, [0, 42]);
  expect(opposite?.hasFront).toBe(false);
  expect(planFlatSilhouette(project, shot, { ...probe, torsoLayerId: control.id }, [0])).toBeUndefined();
  const fade = ProjectSchema.parse({ ...project, shots: [{ ...shot, timelineEvents: [...shot.timelineEvents, {
    id: crypto.randomUUID(), type: 'opacity', layerId: IDS.layerAsset,
    startMs: 0, endMs: 42, from: 0.5, to: 0, easing: 'linear',
  }] }] });
  const one = { tipLayerId: IDS.layerChar, includeVisibilityBreakdown: true as const };
  expect(planFlatSilhouette(fade, fade.shots[0]!, one, [0, 42])?.lanes.map(row => row.role)).toEqual(['tip', 'front', 'full-tip']);
  const fixedKey = { timeMs: 0, centerX: 440, centerY: 340, zoom: 1.5, rotationDeg: 10, interpolationToNext: 'linear' };
  const framed = ProjectSchema.parse({ ...project, shots: [{ ...shot, camera: { mode: 'manual', keys: [fixedKey] } }] });
  const focus = { ...one, focusRegion: { x: 20, y: 20, width: 50, height: 20 } };
  const view = planFlatSilhouette(framed, framed.shots[0]!, focus, [0, 42]);
  expect(view?.verifiedLayerTimes).toEqual(new Set([0, 42]));
  expect(view?.fullContourOffset).toBeUndefined();
  for (const lane of view!.lanes) {
    const isolated = flatSilhouetteProjection(framed, shot.id, lane.layers, lane.parts, lane.offset);
    expect(isolated.shots[0]!.camera).toEqual(framed.shots[0]!.camera);
  }
  const moving = ProjectSchema.parse({ ...project, shots: [{ ...shot, camera: { mode: 'manual',
    keys: [fixedKey, { ...fixedKey, timeMs: 42, zoom: 2 }] } }] });
  expect(planFlatSilhouette(moving, moving.shots[0]!, focus, [0, 42])).toBeUndefined();
  const sharedZ = { ...shot, layers: shot.layers.map(row => row.id === control.id ? { ...row, zIndex: 1 } : row) };
  expect(planFlatSilhouette(project, sharedZ, one, [0])?.hasFront).toBe(true);
  const unsupported = { ...shot, layers: shot.layers.map(layer => layer.id === IDS.layerAsset ? { ...layer, depth: 1 } : layer) };
  expect(planFlatSilhouette(project, unsupported, probe, [0])).toBeUndefined();
});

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

it('extends the capture without moving the native origin or accepting resampled pixels', () => {
  const tip = png([[2, 7]]), torso = png([[2, 6]]), foreground = png([[2, 7, 128]]);
  const stageSize = { width: 6, height: 12 };
  const data = new Uint8Array(6 * 12 * 4);
  data[(7 * 6 + 2) * 4 + 3] = 255;
  data[(8 * 6 + 2) * 4 + 3] = 255;
  const capture = () => encodeRgbaPng({ ...stageSize, data });
  const full = { offset: { x: 0, y: 0, stageSize }, wholeCharacter: true, contributionKnown: true };
  const read = (bytes?: Uint8Array) => measureSilhouetteAlpha(width, height, tip, torso, foreground, false, undefined,
    { ...full, png: bytes }).visibilityBreakdown;
  expect(read(capture())).toMatchObject({ scope: 'full-contour-alpha', fullContourAlpha: 510, outOfStageLossFraction: 0.5,
    foregroundLossFraction: 128 / 510, fullContourVisibleFraction: 127 / 510, selfClipLossFraction: null });
  expect(read()).toMatchObject({ scope: 'in-stage-alpha-only', fullContourVisibleFraction: null });
  data[(7 * 6 + 2) * 4 + 3] = 254;
  expect(read(capture())?.scope).toBe('in-stage-alpha-only');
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
    { ...evidence, wholeCharacter: true }).visibilityBreakdown).toMatchObject({
      scope: 'full-contour-alpha', outOfStageLossFraction: 0.5, fullContourVisibleFraction: 127 / 1020,
      selfClipLossFraction: null, selfOcclusionLossFraction: null, foregroundLossFraction: (255 + 128) / 1020 });
  expect(measureSilhouetteAlpha(width, height, tip, torso, front, false, undefined,
    { ...evidence, offset: { x: 2, y: 0 } }).visibilityBreakdown?.scope).toBe('in-stage-alpha-only');
  expect(measureSilhouetteAlpha(width, height, tip, torso, front, false, undefined,
    { ...evidence, contributionKnown: false }).visibilityBreakdown).toMatchObject({
      scope: 'full-contour-alpha', outOfStageLossFraction: 0.5, fullContourVisibleFraction: null,
      selfOcclusionLossFraction: null, foregroundLossFraction: null });
});
