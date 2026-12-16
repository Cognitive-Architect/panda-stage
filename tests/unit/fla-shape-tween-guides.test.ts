import { expect, it } from 'vitest';
import { resolveFlaGraphicOnionFrames } from '../../src/domain/models/flaGraphicStructure';
import { retainValidFlaShapeTweenHints, evaluateFlaShapeTweenTrack, type FlaShapeTweenTrack } from '../../src/domain/models/flaShapeTween';
import { computeFlaShapeRegionBounds, type FlaEditableShapeRegion, type FlaVectorContour } from '../../src/domain/fla-shape-vector';

const square = (x: number, y: number): FlaVectorContour => ({ closed: true, commands: [
  { type: 'M', x, y }, { type: 'L', x: x + 8, y }, { type: 'L', x: x + 8, y: y + 8 }, { type: 'L', x, y: y + 8 }, { type: 'Z' },
] });
function region(contours: FlaVectorContour[]): FlaEditableShapeRegion {
  return { regionRef: 'eye', contours, strokes: [], fill: { kind: 'solid', color: '#4488cc', opacity: 1, fillRule: 'nonzero' },
    bounds: computeFlaShapeRegionBounds({ contours, strokes: [] }) };
}

it('samples previous/next actual author frames exactly once even from the middle of held exposure', () => {
  const structure = { frames: [
    { ordinal: 0, layers: [] }, { ordinal: 1, holdFromOrdinal: 0, layers: [] },
    { ordinal: 2, layers: [] }, { ordinal: 3, holdFromOrdinal: 2, layers: [] },
    { ordinal: 4, holdFromOrdinal: 2, layers: [] }, { ordinal: 5, layers: [] },
  ] };
  expect(resolveFlaGraphicOnionFrames(structure, 2)).toEqual({ previous: 0, next: 5 });
  expect(resolveFlaGraphicOnionFrames(structure, 4)).toEqual({ previous: 0, next: 5 });
  expect(resolveFlaGraphicOnionFrames(structure, 5)).toEqual({ previous: 2, next: undefined });
});

it('retires only a hint targeting deleted topology and keeps the surviving correspondence usable', () => {
  const track: FlaShapeTweenTrack = {
    tweenId: 'blink', easing: 'linear', startTimeMs: 0, endTimeMs: 100,
    target: { nodeTrackId: 'eye', ownerKind: 'frame', regionRef: 'eye', sourceFrameOrdinal: 0, sourceNodePath: ['eye'] },
    from: region([square(0, 0), square(20, 0)]), to: region([square(0, 4)]),
    hints: [0, 1].map(contourIndex => ({ hintId: `hint-${contourIndex}`,
      from: { contourIndex, segmentIndex: 0, t: 0 }, to: { contourIndex, segmentIndex: 0, t: 0 } })),
  };
  const repaired = retainValidFlaShapeTweenHints(track);
  expect(repaired.hints?.map(hint => hint.hintId)).toEqual(['hint-0']);
  expect(repaired.invalidatedHintIds).toEqual(['hint-1']);
  expect(evaluateFlaShapeTweenTrack(repaired, 50)).toMatchObject({ ok: true, progress: 0.5 });
});
