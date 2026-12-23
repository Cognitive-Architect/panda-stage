import { expect, it } from 'vitest';
import { summarizeAuthoredReach } from '../../src/domain/services/authoredReach';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { ObservationReachProbeSchema, ObservationSamplesSchema } from '../../src/shared/desktop-frame-observation';

const layerId = '19cb6849-0b4f-4a18-8be0-fef77c1af377';
const probe = ObservationReachProbeSchema.parse({ tip: { layerId, x: 12, y: 6 }, torsoBox: { layerId, x: 0, y: 0, width: 10, height: 10 } });
const rows = Array.from({ length: 15 }, (_, index) => {
  const frameIndex = 114 + index;
  return { frameIndex, shotTimeMs: frameTimeMs(frameIndex, 24), reachPx: frameIndex === 120 ? 19 : 5 };
});
it('splits native F114–128 at an unmeasured F120 and merges only after checking it', () => {
  const window = { kind: 'reach-window' as const, startFrame: 114, endFrame: 128, omitFrames: [120] };
  const gap = summarizeAuthoredReach(probe, rows.filter(row => row.frameIndex !== 120), 24, window);
  expect(gap.coverageWindow).toEqual({ startFrame: 114, endFrame: 128, expectedFrames: 15, measuredFrames: 14, missingFrames: [{ startFrame: 120, endFrame: 120 }] });
  expect(gap.outsideIntervals).toEqual([
    { startFrame: 114, endFrame: 119, startMs: 4750, endMs: 5000, durationMs: 250 },
    { startFrame: 121, endFrame: 128, startMs: 5042, endMs: 5375, durationMs: 333 },
  ]);
  expect(gap.peakOutsideSample?.protrusionPx).toBe(5);
  const complete = summarizeAuthoredReach(probe, rows, 24, { ...window, omitFrames: [] });
  expect(complete.coverageWindow?.missingFrames).toEqual([]);
  expect(complete.outsideIntervals).toEqual([{ startFrame: 114, endFrame: 128, startMs: 4750, endMs: 5375, durationMs: 625 }]);
  expect(complete.peakOutsideSample).toMatchObject({ frameIndex: 120, protrusionPx: 19 });
  expect(complete.visibility).toBe('unknown-not-measured');
});

it('explicit missing-transform evidence remains unknown at edges, and the window is geometry bounded', () => {
  const window = { kind: 'reach-window' as const, startFrame: 114, endFrame: 128, omitFrames: [114, 128] };
  const result = summarizeAuthoredReach(probe, rows.slice(1,-1).map(row => row.frameIndex === 120 ? { ...row, reachPx: null } : row), 24, window);
  expect(result.coverageWindow?.missingFrames).toEqual([{ startFrame: 114, endFrame: 114 }, { startFrame: 120, endFrame: 120 }, { startFrame: 128, endFrame: 128 }]);
  expect(result.completeConsecutiveFrames).toBe(false);
  expect(ObservationSamplesSchema.safeParse({ ...window, endFrame: 138 }).success).toBe(false);
  expect(ObservationSamplesSchema.safeParse({ ...window, omitFrames: [114, 114] }).success).toBe(false);
});
