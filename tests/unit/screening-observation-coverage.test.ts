import { expect, it } from 'vitest';
import { missingScreeningObservation, screeningCoverage, screeningObservationScope, type ScreeningCoverageLedger } from '../../src/shared/screening-observation-coverage';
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
    continuous, frameIndexes, shotId: scope, observationScope: screeningObservationScope(action), candidateVersions: [{ id: lane.id, version: lane.version }],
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
  const changedCue = { ...action, continuous: { ...action.continuous!, audit: {
    contactSound: { ...action.continuous!.audit!.contactSound!, clipId: crypto.randomUUID() },
  } } };
  expect(screeningCoverage(changedCue, { jobs: [complete] }, fps, 500))
    .toEqual({ checkedIds: [], overlappingIds: [] });
  // Partial stills are individually verifiable, unlike coherent audio.
  // Offer only missing frames of the first lane, never a mixed repeat.
  const discrete: ObserveRehearsalAction = { ...action, continuous: undefined, samples: { kind: 'frames', frameIndexes: frames } };
  const partialJob = { ...partial, continuous: false, observationScope: screeningObservationScope(discrete) };
  const remaining = missingScreeningObservation(discrete, { jobs: [partialJob] }, fps, 500);
  expect(remaining).toMatchObject({
    checkedIds: [], overlappingIds: [id], partialIds: [id], missingIds: [otherId],
    action: { candidateIds: [id], samples: { kind: 'frames', frameIndexes: [4] } },
  });
  expect(screeningCoverage(remaining.action!, { jobs: [partialJob] }, fps, 500).overlappingIds).toEqual([]);
  const completeOther = { ...partialJob, candidateVersions: [{ id: otherId, version: 1 }],
    evidence: { status: 'completed' as const, elapsedMs: 1, candidates: [{ id: otherId, version: 1, frames: samples }] } };
  expect(missingScreeningObservation(discrete, { jobs: [partialJob, completeOther] }, fps, 500)).toMatchObject({
    checkedIds: [otherId], partialIds: [id], missingIds: [],
    action: { candidateIds: [id], samples: { kind: 'frames', frameIndexes: [4] } },
  });
  expect(missingScreeningObservation(discrete, { jobs: [partialJob, completeOther] }, fps, 500, 0).action).toBeUndefined();
  expect(missingScreeningObservation(discrete, { jobs: [] }, fps, 500, 2).action).toMatchObject({
    candidateIds: [id], samples: { kind: 'frames', frameIndexes: [2, 3] },
  });
  const last = { ...partialJob, frameIndexes: [4], evidence: { status: 'completed' as const, elapsedMs: 1,
    candidates: [{ ...version, frames: samples.slice(2) }] } };
  expect(missingScreeningObservation(discrete, { jobs: [partialJob, last] }, fps, 500)).toMatchObject({
    checkedIds: [id], partialIds: [], missingIds: [otherId],
    action: { candidateIds: [otherId], samples: { kind: 'frames', frameIndexes: frames } },
  });
});

it('only counts historical captures for the exact requested output and audit scope', () => {
  const id = crypto.randomUUID(), version = { id, version: 1 }, shotId = crypto.randomUUID();
  const action: ObserveRehearsalAction = { kind: 'observe', setId: crypto.randomUUID(), jobId: crypto.randomUUID(),
    shotId, expectedRevision: 1, candidateIds: [id], candidateVersions: [version],
    samples: { kind: 'frames', frameIndexes: [2] }, output: { width: 2, height: 2 } };
  const job: ScreeningCoverageLedger['jobs'][number] = { shotId, continuous: false, frameIndexes: [2], candidateVersions: [version],
    observationScope: screeningObservationScope(action), evidence: { status: 'completed', elapsedMs: 1,
      candidates: [{ ...version, frames: [{ timeMs: frameTimeMs(2, 24), sha256: 'a'.repeat(64) }] }] } };
  expect(screeningCoverage(action, { jobs: [job] }, 24, 500).checkedIds).toEqual([id]);
  for (const change of [
    { output: { width: 640, height: 360 } },
    { output: { width: 2, height: 2, fit: 'crop' as const } },
    { output: { width: 2, height: 2, transparent: true } },
    { cameraMode: 'speaker-focus' as const },
  ]) expect(missingScreeningObservation({ ...action, ...change }, { jobs: [job] }, 24, 500))
    .toMatchObject({ checkedIds: [], overlappingIds: [], action: { candidateIds: [id] } });
  expect(screeningCoverage(action, { jobs: [{ ...job, observationScope: undefined }] }, 24, 500))
    .toEqual({ checkedIds: [], overlappingIds: [] });
  expect(screeningObservationScope({ ...action, output: undefined })).toBe(screeningObservationScope({
    ...action, output: { width: 640, height: 360, fit: 'fit', transparent: false } }));
});
