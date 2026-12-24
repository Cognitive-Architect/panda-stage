import { frameTimeMs } from '../domain/timeline/frame-grid';
import type { ObserveRehearsalAction, ScreeningObservationEvidence } from './desktop-automation-rehearsal-api';

type CandidateVersion = { id: string; version: number };
/** Only the durable receipt fields needed to prove a previously acquired sample. */
export type ScreeningCoverageLedger = {
  invalidatedCandidateIds?: readonly string[];
  jobs: readonly {
    shotId?: string;
    frameIndexes?: readonly number[];
    continuous?: boolean;
    candidateVersions?: readonly CandidateVersion[];
    evidence?: ScreeningObservationEvidence;
  }[];
};

export function screeningCoverage(action: ObserveRehearsalAction, ledger: ScreeningCoverageLedger, fps: number, durationMs: number) {
  const continuous = action.continuous;
  const frames = action.samples?.kind === 'frames' ? action.samples.frameIndexes : continuous ?
    Array.from({ length: continuous.endFrame - continuous.startFrame + 1 }, (_, index) => continuous.startFrame + index) : [];
  const versions = action.candidateVersions ?? [];
  const checkedIds: string[] = [], overlappingIds: string[] = [];
  if (!frames.length || !versions.length) return { checkedIds, overlappingIds };
  const invalidated = new Set(ledger.invalidatedCandidateIds);
  const times = frames.map(frame => frameTimeMs(frame, fps));
  const audioDuration = continuous && Math.min(durationMs, frameTimeMs(continuous.endFrame + 1, fps)) - times[0]!;
  for (const version of versions) {
    if (invalidated.has(version.id)) continue;
    const lanes = ledger.jobs.flatMap(job => {
      if (job.shotId !== action.shotId || !job.evidence || !job.frameIndexes ||
          !job.candidateVersions?.some(row => row.id === version.id && row.version === version.version)) return [];
      const lane = job.evidence.candidates.find(row => row.id === version.id && row.version === version.version);
      return lane ? [{ job, lane }] : [];
    });
    if (continuous) {
      // A contiguous sound window must come from one exact capture. Combining
      // arbitrary stills/partial windows cannot prove an aligned waveform.
      const checked = lanes.some(({ job, lane }) => job.continuous && job.frameIndexes!.length === frames.length &&
        job.frameIndexes!.every((frame, i) => frame === frames[i]) &&
        times.every(time => lane.frames.some(frame => frame.timeMs === time)) &&
        (!continuous.audit?.contactSound || (lane.sound?.status === 'retained-not-listened' &&
          audioDuration !== undefined && audioDuration > 0 && Math.abs(lane.sound.durationMs - audioDuration) <= 1)));
      if (checked) checkedIds.push(version.id);
      if (checked) overlappingIds.push(version.id);
      continue;
    }
    const acquired = frames.filter((frame, index) => lanes.some(({ job, lane }) =>
      job.frameIndexes!.includes(frame) && lane.frames.some(sample => sample.timeMs === times[index])));
    if (acquired.length) overlappingIds.push(version.id);
    if (acquired.length === frames.length) checkedIds.push(version.id);
  }
  return { checkedIds, overlappingIds };
}

/** A shortlist proposes common samples; only complete, missing candidate windows can be submitted together. */
export function missingScreeningObservation(action: ObserveRehearsalAction, ledger: ScreeningCoverageLedger, fps: number, durationMs: number) {
  const coverage = screeningCoverage(action, ledger, fps, durationMs);
  const covered = new Set(coverage.checkedIds);
  const versions = action.candidateVersions?.filter(row => !covered.has(row.id));
  if (!versions || versions.some(row => coverage.overlappingIds.includes(row.id)))
    return { ...coverage, action: undefined };
  return { ...coverage, action: versions.length ? { ...action, candidateIds: versions.map(row => row.id), candidateVersions: versions } : undefined };
}
