import type { RehearsalBatchRanking } from './desktop-automation-rehearsal-api';

export type RehearsalBatchMeasurement = {
  point?: { x: number; y: number };
  sound?: { frame: number; cueTimeMs: number; actualOffsetMs: number };
};

/** Score a previously measured native point and authored clock without rendering or remeasurement. */
export function weightRehearsalBatchMeasurement(measurement: RehearsalBatchMeasurement, ranking: RehearsalBatchRanking) {
  const { point } = measurement;
  const { target, scalePx, weight } = ranking.geometry;
  const distancePx = point && Math.hypot(point.x - target.x, point.y - target.y);
  const geometry = point && Number.isFinite(distancePx)
    ? { status: 'checked' as const, point, distancePx: distancePx! }
    : { status: 'unavailable' as const };
  const sound = !ranking.sound ? undefined : measurement.sound
    ? { status: 'checked' as const, ...measurement.sound,
      errorMs: Math.abs(measurement.sound.actualOffsetMs - ranking.sound.expectedOffsetMs) }
    : { status: 'unavailable' as const };
  const totalWeight = weight + (ranking.sound?.weight ?? 0);
  const error = geometry.status === 'checked' && (!ranking.sound || sound?.status === 'checked')
    ? weight / totalWeight * (geometry.distancePx / scalePx) +
      (ranking.sound && sound?.status === 'checked' ? ranking.sound.weight / totalWeight * (sound.errorMs / ranking.sound.scaleMs) : 0)
    : undefined;
  return { geometry, ...(sound && { sound }), ...(Number.isFinite(error) && { error: error! }) };
}
