import { frameTimeMs } from '../timeline/frame-grid';
import type { ObservationReachProbe, ReachFrameWindow } from '../../shared/desktop-frame-observation';

type Point = { x: number; y: number };
type ReachSample = { frameIndex: number | null; shotTimeMs: number; reachPx?: number | null; reachScreen?: { tip: Point; torso: readonly Point[] } };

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

export function summarizeAuthoredReach(probe: ObservationReachProbe, samples: readonly ReachSample[], fps?: number, window?: ReachFrameWindow, durationMs?: number) {
  const observations = samples.map(({ frameIndex, shotTimeMs, reachPx, reachScreen }) => ({ frameIndex, shotTimeMs, protrusionPx: reachPx ?? null,
    ...(reachScreen && { screenGeometry: reachScreen }) }));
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
  const native = ordered.filter(row => row.frameIndex !== null);
  const firstFrame = window?.startFrame ?? native[0]?.frameIndex;
  const lastFrame = window?.endFrame ?? native.at(-1)?.frameIndex;
  const measured = new Set(native.filter(row => row.protrusionPx !== null).map(row => row.frameIndex!));
  const missingFrames: { startFrame: number; endFrame: number }[] = [];
  // Ordinary sparse samples can span a very long Shot. Build gaps from
  // ordered measured frames, never allocate an array proportional to time.
  if (firstFrame != null && lastFrame != null) {
    let next = firstFrame;
    for (const frame of [...measured].sort((a,b) => a-b)) {
      if (frame < firstFrame || frame > lastFrame) continue;
      if (frame > next) missingFrames.push({ startFrame: next, endFrame: frame - 1 });
      next = frame + 1;
    }
    if (next <= lastFrame) missingFrames.push({ startFrame: next, endFrame: lastFrame });
  }
  const outsideIntervals = fps ? outsideSampleRuns.map(run => {
    const startMs = frameTimeMs(run.startFrame, fps);
    const endMs = Math.min(durationMs ?? Infinity, frameTimeMs(run.endFrame + 1, fps));
    const duration = endMs - startMs;
    return { ...run, startMs, endMs, durationMs: duration };
  }) : undefined;
  return { basis: 'authored-torso-box', coordinateSpace: 'project-screen-pixels', probe,
    visibility: 'unknown-not-measured', observations, outsideSampleRuns, peakOutsideSample,
    completeConsecutiveFrames: completeConsecutiveFrames && missingFrames.length === 0,
    ...(outsideIntervals && { outsideIntervals, coverageWindow: firstFrame != null && lastFrame != null ? {
      startFrame: firstFrame, endFrame: lastFrame, expectedFrames: lastFrame - firstFrame + 1,
      measuredFrames: measured.size, missingFrames,
    } : null }),
    coverage: { requestedSamples: observations.length, measuredSamples: observations.filter(row => row.protrusionPx !== null).length } };
}
