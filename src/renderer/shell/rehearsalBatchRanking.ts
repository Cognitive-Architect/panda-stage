import { weightRehearsalBatchMeasurement } from '../../shared/rehearsal-batch-measurement';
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

export function rehearsalBatchMeasurementBasis(ranking: RehearsalBatchRanking) {
  const { shotId, layerId, boneId, frameIndex } = ranking.geometry;
  const sound = ranking.sound;
  return JSON.stringify([shotId, layerId, boneId ?? null, frameIndex, sound ? [sound.shotId, sound.cueId, sound.clipId] : null]);
}

export function readRehearsalBatchSound(project: Project, sound: RehearsalBatchRanking['sound']) {
  const shot = sound && project.shots.find(row => row.id === sound.shotId);
  const clock = shot && sound && readAuditAudioClock(shot, project.fps, sound);
  return clock?.kind === 'checked'
    ? { frame: clock.frame, cueTimeMs: clock.timeMs, actualOffsetMs: clock.actualOffsetMs } : undefined;
}

/** Use one authored stage frame and optional authored cue clock; this never renders or listens.
 * Store native measurements, not current target, scale, tolerance or weight. */
export function measureRehearsalBatchCandidate(project: Project, ranking: RehearsalBatchRanking) {
  const point = stagePoint(project, ranking.geometry);
  return { point, sound: readRehearsalBatchSound(project, ranking.sound) };
}

export type { RehearsalBatchMeasurement } from '../../shared/rehearsal-batch-measurement';
export { weightRehearsalBatchMeasurement } from '../../shared/rehearsal-batch-measurement';

export function scoreRehearsalBatchCandidate(project: Project, ranking: RehearsalBatchRanking) {
  return weightRehearsalBatchMeasurement(measureRehearsalBatchCandidate(project, ranking), ranking);
}
