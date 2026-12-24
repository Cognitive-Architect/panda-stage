import { expect, it } from 'vitest';
import { missingScreeningObservation, screeningCoverage, type ScreeningCoverageLedger } from '../../src/shared/screening-observation-coverage';
import type { ObserveRehearsalAction, ScreeningObservationEvidence } from '../../src/shared/desktop-automation-rehearsal-api';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';

it('does not substitute stills, disjoint windows, incomplete audio or stale version evidence for a coherent contact-sound window', () => {
  const id = crypto.randomUUID(), shotId = crypto.randomUUID(), otherId = crypto.randomUUID();
  const version = { id, version: 1 }, frames = [2, 3, 4], fps = 24;
  const samples = frames.map(frame => ({ timeMs: frameTimeMs(frame, fps), sha256: 'a'.repeat(64) }));
  const wave = { status: 'retained-not-listened' as const, sha256: 'b'.repeat(64),
    durationMs: frameTimeMs(5, fps) - frameTimeMs(2, fps) };
  const job = (continuous: boolean, frameIndexes: number[], lane: ScreeningObservationEvidence['candidates'][number],
    scope = shotId): ScreeningCoverageLedger['jobs'][number] => ({
    continuous, frameIndexes, shotId: scope, candidateVersions: [{ id: lane.id, version: lane.version }],
    evidence: { status: 'completed', elapsedMs: 1, candidates: [lane] },
  });
  const action: ObserveRehearsalAction = {
    kind: 'observe', setId: crypto.randomUUID(), jobId: crypto.randomUUID(), shotId, expectedRevision: 1,
    candidateIds: [id, otherId], candidateVersions: [version, { id: otherId, version: 1 }],
    continuous: { startFrame: 2, endFrame: 4, audit: { contactSound: { cueId: crypto.randomUUID(), clipId: crypto.randomUUID(), expectedOffsetMs: 0, toleranceMs: 10 } } },
  };
  const pictureOnly = job(false, frames, { ...version, frames: samples });
  const noSound = job(true, frames, { ...version, frames: samples });
  const shortSound = job(true, frames, { ...version, frames: samples, sound: { ...wave, durationMs: 1 } });
  const partial = job(true, frames, { ...version, frames: samples.slice(0, 2), sound: wave });
  const otherWindow = job(true, [1, ...frames], { ...version, frames: samples, sound: wave });
  const wrongVersion = job(true, frames, { ...version, version: 2, frames: samples, sound: wave });
  const otherShot = job(true, frames, { ...version, frames: samples, sound: wave }, crypto.randomUUID());
  const base = [pictureOnly, noSound, shortSound, partial, otherWindow, wrongVersion, otherShot];
  expect(screeningCoverage(action, { jobs: base }, fps, 500)).toEqual({ checkedIds: [], overlappingIds: [] });
  const complete = job(true, frames, { ...version, frames: samples, sound: wave });
  expect(missingScreeningObservation(action, { jobs: [...base, complete] }, fps, 500)).toMatchObject({
    checkedIds: [id], action: { candidateIds: [otherId], candidateVersions: [{ id: otherId, version: 1 }] },
  });
  expect(screeningCoverage(action, { jobs: [...base, complete], invalidatedCandidateIds: [id] }, fps, 500).checkedIds).toEqual([]);
  // A multi-frame discrete request can have a partially acquired lane; don't
  // offer it as a mixed repeat unless its missing samples are explicitly split.
  const discrete: ObserveRehearsalAction = { ...action, continuous: undefined, samples: { kind: 'frames', frameIndexes: frames } };
  expect(missingScreeningObservation(discrete, { jobs: [partial] }, fps, 500)).toEqual({
    checkedIds: [], overlappingIds: [id], action: undefined,
  });
});
