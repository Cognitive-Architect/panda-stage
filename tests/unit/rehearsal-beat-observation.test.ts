import { expect, it } from 'vitest';
import { planRehearsalBeatWindow, rehearsalBeatLane, type BeatLane } from '../../src/domain/services/RehearsalBeatObservation';
import { editorialView } from '../../src/domain/selectors/editorialClock';
import { ProjectSchema, frameTimeMs } from '../../src/domain';
import { buildProject } from './domain/testProject';

const full = Array.from({ length: 120 }, (_, i) => i);
const lane = (onsetMs: number, tailEndMs: number): BeatLane => ({ driverMs: 3958, onsetMs, tailEndMs, sound: 'scheduled' });
it('keeps a common 12-frame window around F89 and exact A/B sync points, extending only for required tail', () => {
  expect(planRehearsalBeatWindow(full, 24, 89, [lane(3833, 3953), lane(3958, 4078)], 12, 24))
    .toEqual({ status: 'planned', startFrame: 86, endFrame: 97 });
  // Half-open F83–94 excludes the F95 onset; a right-edge required sample
  // at 4083 cannot be silently called covered by F86–97 either.
  expect(planRehearsalBeatWindow(full.slice(83, 95), 24, 89, [lane(3833, 3953), lane(3958, 4078)], 12, 24))
    .toEqual({ status: 'unavailable', reason: 'outside-context' });
  expect(planRehearsalBeatWindow(full.slice(86, 98), 24, 89, [lane(3833, 3953), lane(3958, 4084)], 12, 24))
    .toEqual({ status: 'unavailable', reason: 'outside-context' });
  const longer = planRehearsalBeatWindow(full, 24, 89, [lane(3833, 3953), lane(3958, 4290)], 12, 24);
  expect(longer.status).toBe('planned');
  if (longer.status === 'planned') {
    expect(longer.endFrame).toBeGreaterThan(97);
    expect((longer.endFrame - longer.startFrame + 1) * 1000 / 24 % 1).toBe(0);
  }
  expect(planRehearsalBeatWindow(full, 24, 89, [undefined, lane(3958, 4078)], 12, 24))
    .toEqual({ status: 'unavailable', reason: 'anchor-unverified' });
  expect(planRehearsalBeatWindow(full, 24, 89, [lane(3833, 3953), lane(3958, 4900)], 12, 24))
    .toEqual({ status: 'unavailable', reason: 'short-window-budget' });
});

it('uses the actual rounded Shot capture/audio clock, not the editorial floor at F1', () => {
  const frames = Array.from({ length: 12 }, (_, i) => i + 1);
  const at41: BeatLane = { driverMs: 41, onsetMs: 41, tailEndMs: 92, sound: 'scheduled' };
  // The output/editorial clock starts F1 at 41ms. Bare Shot sampling starts
  // F1 at 42ms, so the selected beat at 41ms is outside that audio window.
  expect(planRehearsalBeatWindow(frames, 24, 1, [at41], 12, 24).status).toBe('planned');
  expect(planRehearsalBeatWindow(frames, 24, 1, [at41], 12, 24, frameTimeMs))
    .toEqual({ status: 'unavailable', reason: 'outside-context' });
});

it('resolves the exact selected repeated occurrence and authored sync, not names or missing sound', () => {
  const base = buildProject();
  const source = base.shots[0]!;
  const assetId = crypto.randomUUID(), clipId = crypto.randomUUID(), cueId = crypto.randomUUID(), markerId = crypto.randomUUID();
  const sequenceId = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID();
  const shot = { ...source, durationMs: 2500, dialogues: [], timelineEvents: [], layers: [],
    backgroundLayerId: null, timelineMarkers: [{ id: markerId, name: '碰撞', timeMs: 1458 }],
    audioClips: [{ id: clipId, assetId, name: '碰撞', role: 'sfx' as const, startMs: 1338, endMs: 1578,
      offsetMs: 0, volume: 1, syncPointSourceMs: 120 }],
    effectCues: [{ id: cueId, name: '碰撞', driver: { kind: 'marker' as const, id: markerId }, lastDriverMs: 1458,
      layerIds: [], eventIds: [], audioClipIds: [clipId] }] };
  const project = ProjectSchema.parse({ ...base, shots: [shot], assets: [...base.assets,
    { id: assetId, kind: 'audio', name: '测试素材', relativePath: 'assets/test.wav', mimeType: 'audio/wav', durationMs: 1000, sha256: 'a'.repeat(64) }],
    editorialSequences: [{ id: sequenceId, name: '重现', occurrences: [{ id: first, shotId: shot.id, sourceInMs: 0, sourceOutMs: 2500 },
      { id: second, shotId: shot.id, sourceInMs: 0, sourceOutMs: 2500 }] }], activeEditorialSequenceId: sequenceId });
  const target = project.shots[0]!;
  const anchor = { cueId, clipId };
  expect(rehearsalBeatLane(editorialView(project, sequenceId), target, anchor, true, second))
    .toEqual(lane(3958, 4078));
  expect(rehearsalBeatLane(project, target, anchor, true)).toBeUndefined();
  expect(rehearsalBeatLane(project, target, { ...anchor, clipId: crypto.randomUUID() }, true, second)).toBeUndefined();
  expect(rehearsalBeatLane(project, target, { ...anchor, tailMs: 121 }, true, second)).toBeUndefined();
  const muted = { ...target, audioClips: target.audioClips.map(row => ({ ...row, muted: true as const })) };
  expect(rehearsalBeatLane({ ...project, shots: [muted] }, muted, anchor, true, second))
    .toEqual({ ...lane(3958, 4078), sound: 'silent' });
  const missing = { ...target, audioClips: target.audioClips.map(row => ({ ...row, syncPointSourceMs: undefined })) };
  expect(rehearsalBeatLane({ ...project, shots: [missing] }, missing, anchor, true, second)).toBeUndefined();
});
