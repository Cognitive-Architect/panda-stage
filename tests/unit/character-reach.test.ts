import { createCharacterPartAnimationClip } from '../../src/domain/character-part-animation';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { ProjectSchema } from '../../src/domain/models/project';
import { expect, it } from 'vitest';
import { planCharacterReach } from '../../src/domain/services/CharacterReachService';
import { planSeatSupport } from '../../src/domain/services/SeatSupportService';
import { characterReachFixture, walkingReachFixture, REACH_HAND, REACH_UPPER } from '../helpers/characterReachFixture';
import { FOOT } from '../helpers/seatSupportFixture';

it('keeps a near grip unchanged and uses an arm-only native action for a mid grip while protecting the foot and other poses', () => {
  const near = characterReachFixture({ x: 0, y: 0 });
  expect(planCharacterReach(near.project, near.input)).toMatchObject({ status: 'planned', tier: 'contact', support: 'foot-locks-preserved', project: near.project });
  const mid = characterReachFixture({ x: -30, y: 50 });
  const next = planCharacterReach(mid.project, mid.input);
  expect(next).toMatchObject({ status: 'planned', tier: 'arm', support: 'foot-locks-preserved' });
  if (next.status !== 'planned') throw Error(next.message);
  expect(mid.sample(next.project, 6).x).toBeCloseTo(mid.hand.x - 30, 0);
  expect(mid.sample(next.project, 6).y).toBeCloseTo(mid.hand.y + 50, 0);
  for (let frame = 2; frame <= 10; frame++) expect(mid.sample(next.project, frame, FOOT)).toEqual(mid.foot);
  expect(mid.sample(next.project, 2)).toEqual(mid.sample(mid.project, 2));
  expect(mid.sample(next.project, 10)).toEqual(mid.sample(mid.project, 10));
  expect(next.project.shots[0]!.layers).toEqual(mid.project.shots[0]!.layers);
  const protectedReach = planCharacterReach(mid.project, { ...mid.input, protectedBoneIds: [REACH_UPPER] });
  expect(protectedReach).toMatchObject({ status: 'constraint' });
});

it('does not overwrite a distant unreachable grip, and reports options; known seat cannot be silently stood up', () => {
  const far = characterReachFixture({ x: 700, y: 0 });
  const original = JSON.stringify(far.project);
  expect(planCharacterReach(far.project, { ...far.input, maxBodyShift: 100 })).toMatchObject({ status: 'constraint', alternatives: ['move-grip', 'step-before-handoff', 'change-handoff'] });
  expect(JSON.stringify(far.project)).toEqual(original);
  const seated = planSeatSupport(far.project, far.seat).project;
  expect(planCharacterReach(seated, { ...far.input, posture: 'seated', maxBodyShift: 200 })).toMatchObject({ status: 'constraint', alternatives: ['move-grip', 'change-handoff'] });
});

it('tries an explicitly permitted bounded body shift only for verified standing support, preserving the foot at contact', () => {
  const far = characterReachFixture({ x: 15, y: 0 });
  expect(planCharacterReach(far.project, far.input)).toMatchObject({ status: 'constraint' });
  const next = planCharacterReach(far.project, { ...far.input, maxBodyShift: 20 });
  expect(next).toMatchObject({ status: 'planned', tier: 'body', support: 'foot-locks-preserved' });
  if (next.status !== 'planned') throw Error(next.message);
  const hand = far.sample(next.project, 6), foot = far.sample(next.project, 6, FOOT);
  expect(hand.x).toBeCloseTo(far.hand.x + 15, 0);
  expect(Math.hypot(foot.x - far.foot.x, foot.y - far.foot.y)).toBeLessThanOrEqual(.75);
  const seated = planSeatSupport(far.project, far.seat).project;
  const inSeat = planCharacterReach(seated, { ...far.input, approachFrame: 5, contactFrame: 8, recoveryFrame: 12,
    posture: 'seated', maxBodyShift: 20 });
  expect(inSeat).toMatchObject({ status: 'constraint', support: 'seat-and-foot-locks-preserved' });
});

it('keeps the real authored seating hierarchy and foot lock when a seated reach works, and never labels an unknown foot as supported', () => {
  const fixture = characterReachFixture({ x: -35, y: 45 });
  const seated = planSeatSupport(fixture.project, fixture.seat).project;
  const input = { ...fixture.input, approachFrame: 5, contactFrame: 8, recoveryFrame: 12, posture: 'seated' as const };
  const plan = planCharacterReach(seated, { ...input, maxBodyShift: 100 });
  expect(plan).toMatchObject({ status: 'planned', tier: 'arm', support: 'seat-and-foot-locks-preserved' });
  if (plan.status !== 'planned') throw Error(plan.message);
  expect(plan.project.shots[0]!.layers).toEqual(seated.shots[0]!.layers);
  const unlocked = { ...fixture.project, shots: fixture.project.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === fixture.input.layerId ? { ...layer, endEffectorLocks: undefined } : layer) })) };
  expect(planCharacterReach(unlocked, fixture.input)).toMatchObject({ status: 'planned', support: 'unknown' });
});


it('refuses an approved shot or hidden mapped hand while retaining legacy bone-only grips', () => {
  const { project, input } = characterReachFixture({ x: -30, y: 50 });
  const digest = 'a'.repeat(64);
  expect(() => planCharacterReach({ ...project, shotFinals: [{ shotId: input.shotId, shot: digest, assets: digest, cast: digest, dialogue: digest, scene: digest }] }, input)).toThrow('已定稿');
  const actor = project.characters.find(row => row.mode === 'adaptive-parts' && row.bones?.some(bone => bone.id === REACH_HAND));
  if (actor?.mode !== 'adaptive-parts') throw Error('fixture');
  const partId = actor.bones!.find(row => row.id === REACH_HAND)!.partId!;
  const hidden = { ...project, shots: project.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer => layer.id === input.layerId
    ? { ...layer, characterPartOverrides: { ...layer.characterPartOverrides, [partId]: { visible: false } } } : layer) })) };
  expect(() => planCharacterReach(hidden, input)).toThrow(/手掌不可见/);
  const legacy = { ...project, characters: project.characters.map(row => row.id === actor.id ? { ...actor, bones: actor.bones!.map(bone => bone.id === REACH_HAND ? { ...bone, partId: undefined } : bone) } : row) };
  expect(planCharacterReach(legacy, input)).toMatchObject({ status: 'planned', tier: 'arm' });
});

it('does not generate steps for a near grip and rejects unsafe walk windows, locked feet and missing leg maps', () => {
  const near = characterReachFixture({ x: 0, y: 0 });
  const walk = { startFrame: 0, endFrame: 40, distance: 20 };
  expect(planCharacterReach(near.project, { ...near.input, walkApproach: walk })).toMatchObject({ tier: 'contact', project: near.project });
  const far = characterReachFixture({ x: 30, y: 0 });
  expect(planCharacterReach(far.project, { ...far.input, walkApproach: walk })).toMatchObject({ status: 'constraint', message: expect.stringContaining('十二帧') });
  const input = { ...far.input, approachFrame: 14, contactFrame: 18, recoveryFrame: 22, walkApproach: walk };
  expect(planCharacterReach(far.project, input)).toMatchObject({ status: 'constraint', message: expect.stringContaining('末端锁') });
  const unlocked = { ...far.project, shots: far.project.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id === input.layerId ? { ...layer, endEffectorLocks: undefined } : layer) })) };
  expect(planCharacterReach(unlocked, input)).toMatchObject({ status: 'constraint', message: expect.stringContaining('映射') });
  expect(planCharacterReach(unlocked, { ...input, posture: 'seated' })).toMatchObject({ status: 'constraint', message: expect.stringContaining('站姿') });
});

it('offers a native walk candidate only when the mapped leg images actually move and the hand reaches its grip', () => {
  const { project, input, layerId } = walkingReachFixture();
  const plan = planCharacterReach(project, input);
  if (plan.status !== 'planned') throw Error(plan.message);
  expect(plan).toMatchObject({ status: 'planned', tier: 'walk', support: 'unknown', walk: { landingEvidence: 'native-inferred-not-verified' } });
  const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project)));
  expect(reopened.shots[0]!.timelineEvents.filter(event => event.type === 'move' && event.layerId === layerId)).toHaveLength(4);
  // Existing source action, shot layers, dialogue and other actors are untouched.
  expect(reopened.shots[0]!.layers).toEqual(project.shots[0]!.layers);
});


it('preserves authored layer transform keys inside a walk even when the endpoint poses match', () => {
  const { project, input, layerId } = walkingReachFixture();
  const clip = createCharacterPartAnimationClip(project, input.shotId, layerId);
  const keyed = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(layer => layer.id !== layerId ? layer : { ...layer, shotMotion: { ...clip, tracks: [...clip.tracks.filter(track => track.target.kind !== 'layer' || track.property !== 'transform.offsetY'),
      { target: { kind: 'layer', layerId }, property: 'transform.offsetY', keys: [
        { timeMs: 0, value: 0, interpolationToNext: 'linear' },
        { timeMs: frameTimeMs(7), value: 20, interpolationToNext: 'linear' },
        { timeMs: frameTimeMs(14), value: 0, interpolationToNext: 'linear' },
      ] },
    ] } }) })) });
  expect(planCharacterReach(keyed, input)).toMatchObject({ status: 'constraint', message: expect.stringContaining('手修根图层') });
  expect(keyed.shots[0]!.timelineEvents.filter(event => event.type === 'move')).toHaveLength(0);
});


it('checks explicitly marked soles against a finite ground line at native landings and standing frames', () => {
  const { project, input, layerId } = walkingReachFixture();
  const shot = project.shots[0]!;
  const prop = shot.layers.find(row => row.id === input.targetLayerId)!;
  const id = (n: number) => 'aacd0000-0000-4000-8000-' + String(n).padStart(12, '0');
  const surfaceId = id(1), markId = id(2), left = id(3), right = id(4);
  const grounded = (y: number, end: number) => ProjectSchema.parse({ ...project, shots: [{ ...shot,
    layers: [...shot.layers, { ...prop, id: surfaceId, x: 0, y, contactMarks: [
      { id: markId, name: '地面', kind: 'ground', start: { x: 250, y: 0 }, end: { x: end, y: 0 } },
    ] }],
    timelineMarkers: [...(shot.timelineMarkers ?? []), ...([['left', left, 378], ['right', right, 423]] as const).map(([side, markerId, x]) => ({
      id: markerId, name: side, timeMs: 0, footContact: { layerId, side, phase: 'support', occurrence: 1, origin: 'manual',
        source: { version: 'sole calibration', frame: 0, fps: 24 }, heel: { x, y: 519 }, forefoot: { x: x + 24, y: 519 } },
    }))],
  }] });
  const request = { ...input, walkApproach: { ...input.walkApproach, ground: { layerId: surfaceId, markId, leftMarkerId: left, rightMarkerId: right } } };
  const valid = grounded(519, 700);
  const plan = planCharacterReach(valid, request);
  if (plan.status !== 'planned') throw Error(plan.message);
  expect(plan.walk?.landingEvidence).toBe('marked-landing-geometry-verified');
  expect(plan.support).toBe('unknown'); // no claim of continuous support or visible pixel contact
  for (const invalid of [grounded(525, 700), grounded(519, 407)]) {
    expect(planCharacterReach(invalid, request)).toMatchObject({ status: 'constraint', message: expect.stringContaining('地面线') });
    expect(invalid.shots[0]!.timelineEvents.filter(event => event.type === 'move')).toHaveLength(0);
  }
  expect(planCharacterReach(valid, { ...request, walkApproach: { ...request.walkApproach,
    ground: { ...request.walkApproach.ground, leftMarkerId: right } } })).toMatchObject({ status: 'constraint', message: expect.stringContaining('手标') });
});
