import { expect, it } from 'vitest';
import { planCharacterReach } from '../../src/domain/services/CharacterReachService';
import { planSeatSupport } from '../../src/domain/services/SeatSupportService';
import { characterReachFixture, REACH_HAND, REACH_UPPER } from '../helpers/characterReachFixture';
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
