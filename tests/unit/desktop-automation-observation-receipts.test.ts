import { expect, it } from 'vitest';
import { batchObservationStatusView } from '../../src/main/ipc/desktop-automation-observation-receipts';

const picture = { shotTimeMs: 0, width: 2, height: 2, path: 'verified.png' };
const completed = { id: 'first', version: 1, status: 'completed', totalFrames: 1, completedFrames: 1, frames: [picture] };

it.each(['failed', 'pending'] as const)('does not certify the entire discrete batch when a %s candidate has no native receipt', status => {
  const data = { jobId: 'batch', kind: 'rehearsal-observation', mode: 'independent-beats', status: 'running',
    candidates: [completed, { id: 'second', version: 1, status }] };
  const diagnostic = batchObservationStatusView(data, 'diagnostic');
  expect(diagnostic).toMatchObject({
    evidenceSummary: { candidateCount: 2, requestedFrames: null, knownRequestedFrames: 1, unknownRequestedCandidates: 1,
      frameReceipts: 1, readableFrames: 1, unreadableFrameReceipts: 0, knownUnverifiedFrames: 0 },
    evidenceChecks: { picture: 'partially-readable' },
    candidates: [{ id: 'first', frames: [{ available: true }] }, { id: 'second', status }],
  });
  expect(batchObservationStatusView(data)).toBe(data);
  expect(batchObservationStatusView(data, 'standard')).toBe(data);
  const brief = batchObservationStatusView(data, 'brief');
  expect(brief.candidates).toEqual(diagnostic.candidates);
  expect(JSON.stringify(diagnostic)).not.toContain('verified.png');
});

it('distinguishes requested, returned and readable frame counts, and certifies only complete per-lane coverage', () => {
  const data = { jobId: 'batch', kind: 'rehearsal-observation', mode: 'same-time', status: 'partial',
    candidates: [completed, { id: 'second', version: 1, status: 'failed', totalFrames: 1, completedFrames: 0 }] };
  expect(batchObservationStatusView(data, 'diagnostic')).toMatchObject({
    evidenceSummary: { requestedFrames: 2, knownRequestedFrames: 2, unknownRequestedCandidates: 0,
      frameReceipts: 1, readableFrames: 1, unreadableFrameReceipts: 0, knownUnverifiedFrames: 1 },
    evidenceChecks: { picture: 'partially-readable' },
  });
  const continuous = { ...data, mode: 'continuous',
    candidates: [completed, { id: 'second', version: 1, status: 'failed', totalFrames: 1,
      completedFrames: 0, frames: [{ shotTimeMs: 0, path: null }] }] };
  expect(batchObservationStatusView(continuous, 'diagnostic')).toMatchObject({
    evidenceSummary: { requestedFrames: 2, frameReceipts: 2, readableFrames: 1, unreadableFrameReceipts: 1, knownUnverifiedFrames: 1 },
    evidenceChecks: { picture: 'partially-readable' },
  });
  expect(batchObservationStatusView({ ...data, status: 'completed', candidates: [completed] }, 'diagnostic')).toMatchObject({
    evidenceSummary: { requestedFrames: 1, frameReceipts: 1, readableFrames: 1, unreadableFrameReceipts: 0, knownUnverifiedFrames: 0 },
    evidenceChecks: { picture: 'verified-readable' },
  });
});

it('retains target-ready timing separately from all priorities without claiming client presentation', () => {
  const progress = { basis: 'main-admission-to-verified-artifacts', targetReadableMs: 800,
    prioritiesReadableMs: 1200, openingPicturesReadableMs: 1500, openingSoundReadyMs: 2000, observationId: 'owner',
    lanes: [{ candidateId: 'a', targetPngReadableMs: 600, openingSoundReadyMs: 1800, openingSound: 'verified-waveform' },
      { candidateId: 'b', targetPngReadableMs: 800, openingSoundReadyMs: 2000, openingSound: 'explicit-silent' }],
    clientPresentation: 'not-observed-by-main' };
  expect(batchObservationStatusView({ jobId: 'batch', kind: 'rehearsal-observation', progress, candidates: [] }, 'diagnostic'))
    .toMatchObject({ progress });
});
