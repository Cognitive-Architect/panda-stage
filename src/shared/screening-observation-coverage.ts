import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { stableReceiptJson } from '../domain/scene/stable-receipt-json';
import { DEFAULT_OBSERVATION_OUTPUT_SIZE } from './desktop-frame-observation';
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
    observationScope?: string;
    candidateVersions?: readonly CandidateVersion[];
    evidence?: ScreeningObservationEvidence;
  }[];
};

/** Exact native request context for historical coverage, excluding the sampled
 * frame/window and candidate lane identity checked separately below. */
export function screeningObservationScope(action: ObserveRehearsalAction) {
  const modifiers = Object.fromEntries(Object.entries(action.continuous ?? {}).filter(([key]) => key !== 'startFrame' && key !== 'endFrame'));
  return bytesToHex(sha256(stableReceiptJson({
    output: { width: action.output?.width ?? DEFAULT_OBSERVATION_OUTPUT_SIZE.width,
      height: action.output?.height ?? DEFAULT_OBSERVATION_OUTPUT_SIZE.height,
      fit: action.output?.fit ?? 'fit', transparent: action.output?.transparent ?? false },
    cameraMode: action.cameraMode ?? 'static', delivery: action.delivery ?? 'png',
    region: action.region, layerIds: action.layerIds, reachProbe: action.reachProbe,
    includeTrajectory: action.includeTrajectory, includeContactSheet: action.includeContactSheet,
    modifiers,
    ...(action.continuous?.audit?.gripSlip || action.continuous?.methodTrial || action.continuous?.alignFootContactLayerId
      ? { comparison: action.candidateVersions } : {}),
  })));
}

export function screeningCoverage(action: ObserveRehearsalAction, ledger: ScreeningCoverageLedger, fps: number, durationMs: number) {
  const continuous = action.continuous;
  const frames = action.samples?.kind === 'frames' ? action.samples.frameIndexes : continuous ?
    Array.from({ length: continuous.endFrame - continuous.startFrame + 1 }, (_, index) => continuous.startFrame + index) : [];
  const versions = action.candidateVersions ?? [];
  const checkedIds: string[] = [], overlappingIds: string[] = [];
  if (!frames.length || !versions.length) return { checkedIds, overlappingIds };
  const scope = screeningObservationScope(action);
  const invalidated = new Set(ledger.invalidatedCandidateIds);
  const times = frames.map(frame => frameTimeMs(frame, fps));
  const audioDuration = continuous && Math.min(durationMs, frameTimeMs(continuous.endFrame + 1, fps)) - times[0]!;
  for (const version of versions) {
    if (invalidated.has(version.id)) continue;
    const lanes = ledger.jobs.flatMap(job => {
      if (job.shotId !== action.shotId || job.observationScope !== scope || !job.evidence || !job.frameIndexes ||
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

/** Propose one deterministic, overlap-free rectangle of still samples.
 * Coherent sound windows stay indivisible. */
export function missingScreeningObservation(action: ObserveRehearsalAction, ledger: ScreeningCoverageLedger, fps: number, durationMs: number, maximumPictures = Infinity) {
  const coverage = screeningCoverage(action, ledger, fps, durationMs);
  const covered = new Set(coverage.checkedIds);
  const invalidated = new Set(ledger.invalidatedCandidateIds);
  const versions = (action.candidateVersions ?? []).filter(row => !covered.has(row.id) && !invalidated.has(row.id));
  const partialIds = coverage.overlappingIds.filter(id => !covered.has(id));
  const missingIds = versions.filter(row => !partialIds.includes(row.id)).map(row => row.id);
  if (action.samples?.kind === 'frames' && !action.continuous) {
    const frames = action.samples.frameIndexes;
    const missingById = new Map(versions.map(row => [row.id, frames.filter(frame => !screeningCoverage({
      ...action, samples: { kind: 'frames', frameIndexes: [frame] },
      candidateIds: [row.id], candidateVersions: [row],
    }, ledger, fps, durationMs).checkedIds.includes(row.id))]));
    // Equal missing sets can be requested together; avoid spending another
    // picture on a lane which already has that exact sample.
    const first = versions.find(row => missingById.get(row.id)?.length);
    const fullMissingFrames = first && missingById.get(first.id);
    const missingFrames = fullMissingFrames?.slice(0, Math.max(0, maximumPictures));
    const batch = missingFrames?.length ? versions.filter(row => {
      const wanted = missingById.get(row.id);
      return wanted?.length === fullMissingFrames!.length && wanted.every((frame, i) => frame === fullMissingFrames![i]);
    }).slice(0, Math.floor(maximumPictures / missingFrames.length)) : [];
    return { ...coverage, partialIds, missingIds, action: batch?.length ? {
      ...action, samples: { kind: 'frames' as const, frameIndexes: missingFrames! },
      candidateIds: batch.map(row => row.id), candidateVersions: batch,
    } : undefined };
  }
  return { ...coverage, partialIds, missingIds,
    action: versions.length && !versions.some(row => coverage.overlappingIds.includes(row.id))
      ? { ...action, candidateIds: versions.map(row => row.id), candidateVersions: versions } : undefined };
}
