import { buildBoneFixture } from '../../helpers/boneTreeFixtures';
import { evaluateShotAtTime } from '../../../src/domain';
import { expect, it } from 'vitest';
import { frameTimeMs } from '../../../src/domain/timeline/frame-grid';
import { evaluateAnimationTrackAtTime } from '../../../src/domain/evaluate-animation-core';
import { ProjectSchema } from '../../../src/domain/models/project';
import { adoptMotionJoin, planMotionJoin } from '../../../src/domain/services/MotionJoinService';
import { buildProject, IDS } from './testProject';

const t = (f: number) => frameTimeMs(f);
function scene(protectedFrame = 24) {
  const project = buildProject();
  const shot = project.shots[0]!;
  const layer = shot.layers[1]!;
  layer.shotMotion = { tracks: [{ target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetX',
    keys: [0, 12, 24, 36].map((f, i) => ({ timeMs: t(f), value: [0, 8, 35, 0][i]!,
      interpolationToNext: f === 12 ? 'step' : 'linear' })) },
    { target: { kind: 'layer', layerId: layer.id }, property: 'transform.offsetY',
      keys: [0, 24].map(f => ({ timeMs: t(f), value: f, interpolationToNext: 'linear' })) }] };
  shot.timelineMarkers = [{ id: crypto.randomUUID(), name: '击中', timeMs: t(protectedFrame) }];
  return ProjectSchema.parse(project);
}
const input = { layerId: IDS.layerAsset, trackIndex: 0, atFrame: 24, frames: 6, style: 'natural',
  space: [{ kind: 'pause', fromFrame: 18, untilFrame: 24 }] } as const;
const track = (p: ReturnType<typeof scene>) => p.shots[0]!.layers[1]!.shotMotion!.tracks[0]!;
const value = (p: ReturnType<typeof scene>, f: number) => evaluateAnimationTrackAtTime(track(p), t(f));

it('joins a held fist to a hit without moving the impact, changing the other channel, or extending the shot', () => {
  const original = scene();
  const next = planMotionJoin(original, IDS.shot, input);
  expect(next.status).toBe('planned');
  expect(value(next.project, 21)).toBeGreaterThan(8);
  expect(value(next.project, 21)).toBeLessThan(35);
  expect(value(original, 21)).toBe(8);
  for (const f of [0, 5, 12, 17, 18, 24, 25, 30]) expect(value(next.project, f)).toBe(value(original, f));
  expect(next.project.shots[0]!.durationMs).toBe(3000);
  expect(next.project.shots[0]!.layers[1]!.shotMotion!.tracks[1]).toEqual(original.shots[0]!.layers[1]!.shotMotion!.tracks[1]);
});

it('counts only contiguous permitted time, keeping silent beats and reporting the exact missing frames', () => {
  const original = scene(21);
  const result = planMotionJoin(original, IDS.shot, { ...input, space: [] });
  expect(result).toMatchObject({ status: 'short', gapFrames: 6, available: 0 });
  expect(result.project).toBe(original);
  expect(planMotionJoin(original, IDS.shot, input)).toMatchObject({ status: 'short', gapFrames: 3, available: 3 });
  const fit = planMotionJoin(original, IDS.shot, { ...input, frames: 3 });
  expect(value(fit.project, 21)).toBe(value(original, 21));
  expect(value(fit.project, 23)).toBeGreaterThan(8);
});

it('can retain an intentional cut, try anticipation separately, or borrow a real gesture without editing its source', () => {
  const original = scene();
  const keep = planMotionJoin(original, IDS.shot, { ...input, style: 'original' });
  expect(keep.project).toBe(original);
  const stronger = planMotionJoin(original, IDS.shot, { ...input, style: 'exaggerated', intent: 'freeze' });
  expect(stronger).toMatchObject({ status: 'planned', reviewOnly: true });
  expect(value(stronger.project, 19)).toBeLessThan(8);
  const borrowed = planMotionJoin(original, IDS.shot, { ...input, donor: {
    shotId: IDS.shot, layerId: IDS.layerAsset, trackIndex: 0, fromFrame: 24, untilFrame: 36 } });
  expect(value(borrowed.project, 21)).toBeCloseTo(21.5, 1);
  expect(value(borrowed.project, 31)).toEqual(value(original, 31));
});

it('keeps locked edits in a separate trial and precludes replacing a different plan after the shot changed', () => {
  const saved = scene();
  saved.shots[0]!.layers[1]!.locked = true;
  const plan = planMotionJoin(saved, IDS.shot, input);
  expect(plan.reviewOnly).toBe(true);
  expect(() => adoptMotionJoin(saved, IDS.shot, input, plan.signature)).toThrow(/另存/);
  const draft = adoptMotionJoin(saved, IDS.shot, input, plan.signature, '不改原镜');
  expect(draft.shots).toEqual(saved.shots);
  expect(draft.shotTakes?.[0]?.takes.at(-1)?.name).toBe('不改原镜');
  const newer = scene();
  track(newer).keys[1]!.value = 15;
  expect(() => adoptMotionJoin(newer, IDS.shot, input, plan.signature)).toThrow(/变化/);
});

it('moves an unprotected cut only within the offered pause and keeps each pose on an intentional step', () => {
  const saved = scene(30);
  const trial = planMotionJoin(saved, IDS.shot, { ...input, style: 'cut', advance: 2 });
  expect(value(trial.project, 21)).toEqual(8);
  expect(value(trial.project, 22)).toEqual(35);
  expect(value(trial.project, 24)).toEqual(35);
  expect(value(trial.project, 25)).toEqual(value(saved, 25));
  expect(planMotionJoin(scene(), IDS.shot, { ...input, style: 'cut', advance: 2 }).reviewOnly).toBe(true);
});

it('eases only the right hand between two real action segments and keeps the other arm, actor and original actions', () => {
  const f = buildBoneFixture(2);
  const gesture = (name: string, right: number, left: number) => ({
    id: crypto.randomUUID(), name, kind: 'layered',
    tracks: [right, left].map((value, i) => ({ partId: f.partIds[i]!, property: 'transform.rotationDeg',
      keys: [0, 1000].map(timeMs => ({ value, timeMs, interpolationToNext: 'linear' })) })),
  });
  const actions = [gesture('托住碗', -15, 55), gesture('递碗', 35, 7)];
  const events = actions.map(({ id }, i) => ({ id: crypto.randomUUID(), layerId: f.layerId,
    actionId: id, type: 'character-action', startMs: 1000*i, endMs: 1000*(i+1) }));
  const base = ProjectSchema.parse({ ...f.project,
    shots: f.project.shots.map(s => ({ ...s, timelineEvents: [...s.timelineEvents, ...events] })),
    characters: f.project.characters.map(c => c.id === f.characterId ? { ...c, actions } : c) });
  const req = { ...input, layerId: f.layerId, actionEventId: events[1]!.id };
  const plan = planMotionJoin(base, f.shotId, req);
  const saved = adoptMotionJoin(base, f.shotId, req, plan.signature);
  const p = ProjectSchema.parse(JSON.parse(JSON.stringify(saved)));
  expect(p.shots[0]!.timelineEvents.slice(0, -1)).toEqual(base.shots[0]!.timelineEvents);
  expect(p.characters.find(c => c.id === f.characterId)!.actions!.slice(0,2)).toEqual(actions);
  const vals = (time: number) => evaluateShotAtTime(p.shots[0]!, time, p).layers.find(l => l.id === f.layerId)!
    .layeredCharacterAction?.mixedPartValues;
  for (const [ms, angle] of [[750, -15], [875, 10]] as const) {
    for (const [i, value] of [angle, 55].entries())
      expect(vals(ms)?.find(v => v.target.kind === 'character-part' && v.target.partId === f.partIds[i])?.value)
        .toBeCloseTo(value);
  }
  expect(vals(1000)).toBeUndefined();
  const separate = adoptMotionJoin(base, f.shotId, req, plan.signature, '右手自然');
  expect(separate.shots).toEqual(base.shots);
  expect(separate.shotTakes?.[0]?.takes[1]?.overrides).toHaveLength(1);
});
