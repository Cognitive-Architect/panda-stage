import { evaluateShotAtTime } from '../../domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../../domain/layer-parent-space';
import type { Project } from '../../domain/models/project';
import { readAuditAudioClock, readAuditSupportPoint } from '../../domain/services/rehearsalObservationAudit';
import { frameTimeMs } from '../../domain/timeline/frame-grid';
import type { RehearsalBatchRanking } from '../../shared/desktop-automation-rehearsal-api';

function stagePoint(project: Project, input: RehearsalBatchRanking['geometry']) {
  const shot = project.shots.find(row => row.id === input.shotId);
  const timeMs = frameTimeMs(input.frameIndex, project.fps);
  if (!shot || timeMs >= shot.durationMs) return;
  try {
    const { layers } = evaluateShotAtTime(shot, timeMs, project);
    if (input.boneId) return readAuditSupportPoint(project, shot, layers, {
      layerId: input.layerId, boneId: input.boneId, startFrame: input.frameIndex, endFrame: input.frameIndex,
    });
    const lane = layers.find(layer => layer.id === input.layerId);
    if (!lane?.visible || lane.opacity <= .01 || lane.control || lane.parentSpaceUnavailable ||
        lane.parentAttachmentFallback || lane.effectiveCameraSpace === 'screen') return;
    const { tx: x, ty: y } = evaluatedLayerWorldMatrix(lane);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  } catch { /* An unavailable native basis is not a zero-error observation. */ }
}

/** Use one authored stage frame and an optional authored cue clock; this never renders or listens. */
export function scoreRehearsalBatchCandidate(project: Project, ranking: RehearsalBatchRanking) {
  const point = stagePoint(project, ranking.geometry);
  const { target, scalePx, weight } = ranking.geometry;
  const distancePx = point && Math.hypot(point.x - target.x, point.y - target.y);
  const geometry = point && Number.isFinite(distancePx)
    ? { status: 'checked' as const, point, distancePx: distancePx! }
    : { status: 'unavailable' as const };
  const soundShot = ranking.sound && project.shots.find(shot => shot.id === ranking.sound!.shotId);
  const clock = ranking.sound && soundShot && readAuditAudioClock(soundShot, project.fps, ranking.sound);
  const sound = !ranking.sound ? undefined : clock?.kind === 'checked'
    ? { status: 'checked' as const, frame: clock.frame, cueTimeMs: clock.timeMs,
      actualOffsetMs: clock.actualOffsetMs, errorMs: Math.abs(clock.actualOffsetMs - clock.expectedOffsetMs) }
    : { status: 'unavailable' as const };
  const totalWeight = weight + (ranking.sound?.weight ?? 0);
  const error = geometry.status === 'checked' && (!ranking.sound || sound?.status === 'checked')
    ? weight / totalWeight * (geometry.distancePx / scalePx) +
      (ranking.sound && sound?.status === 'checked' ? ranking.sound.weight / totalWeight * (sound.errorMs / ranking.sound.scaleMs) : 0)
    : undefined;
  return { geometry, ...(sound && { sound }), ...(Number.isFinite(error) && { error: error! }) };
}
