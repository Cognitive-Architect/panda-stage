import type { ObservationReachProbe } from '../../shared/desktop-frame-observation';

type Point = { x: number; y: number };
type ReachSample = { frameIndex: number | null; shotTimeMs: number; reachPx?: number | null };

export function distanceOutsideAuthoredBox(tip: Point, box: readonly [Point, Point, Point, Point]): number | null {
  if (![tip, ...box].every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y))) return null;
  const [a, b, , d] = box;
  const area = (b.x - a.x) * (d.y - a.y) - (b.y - a.y) * (d.x - a.x);
  if (Math.abs(area) < 1e-9) return null;
  let outside = false;
  let distance = Infinity;
  for (const [index, first] of box.entries()) {
    const next = box[(index + 1) % box.length]!;
    const dx = next.x - first.x, dy = next.y - first.y;
    const x = tip.x - first.x, y = tip.y - first.y;
    if (Math.sign(area) * (dx * y - dy * x) < -1e-9) outside = true;
    const along = Math.min(1, Math.max(0, (x * dx + y * dy) / (dx * dx + dy * dy)));
    distance = Math.min(distance, Math.hypot(x - along * dx, y - along * dy));
  }
  return Number.isFinite(distance) ? outside ? distance : 0 : null;
}

export function summarizeAuthoredReach(probe: ObservationReachProbe, samples: readonly ReachSample[]) {
  const observations = samples.map(({ frameIndex, shotTimeMs, reachPx }) => ({ frameIndex, shotTimeMs, protrusionPx: reachPx ?? null }));
  const ordered = [...new Map(observations.map(row => [row.shotTimeMs, row])).values()].sort((a, b) => a.shotTimeMs - b.shotTimeMs);
  const outsideSampleRuns: { startFrame: number; endFrame: number }[] = [];
  let peakOutsideSample: typeof ordered[number] | null = null;
  let previous: typeof ordered[number] | undefined;
  let completeConsecutiveFrames = ordered.length > 0;
  for (const point of ordered) {
    const contiguous = previous?.frameIndex != null && point.frameIndex === previous.frameIndex + 1;
    if (point.frameIndex === null || point.protrusionPx === null || (previous && !contiguous)) completeConsecutiveFrames = false;
    if (point.protrusionPx !== null && point.protrusionPx > 0) {
      if (!peakOutsideSample || point.protrusionPx > peakOutsideSample.protrusionPx!) peakOutsideSample = point;
      if (point.frameIndex !== null) {
        const run = outsideSampleRuns.at(-1);
        if (contiguous && run && run.endFrame === previous?.frameIndex) run.endFrame = point.frameIndex;
        else outsideSampleRuns.push({ startFrame: point.frameIndex, endFrame: point.frameIndex });
      }
    }
    previous = point;
  }
  return { basis: 'authored-torso-box', coordinateSpace: 'project-screen-pixels', probe,
    visibility: 'unknown-not-measured', observations, outsideSampleRuns, peakOutsideSample, completeConsecutiveFrames,
    coverage: { requestedSamples: observations.length, measuredSamples: observations.filter(row => row.protrusionPx !== null).length } };
}
