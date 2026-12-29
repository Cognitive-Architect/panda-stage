import { expect, it } from 'vitest';
import { crowdReviewFrames, crowdVisibility } from '../../src/domain/actions/crowd-visibility';
import { crowdMembers, planCrowdReaction } from '../../src/domain/actions/crowd-reaction';
import { ProjectSchema } from '../../src/domain/models/project';
import { editShotTake } from '../../src/domain/services/ShotTakeService';
import { crowdReactionFixture } from '../helpers/crowdReactionFixture';
import { buildProject, IDS } from './domain/testProject';

it('authors facial changes on the guest occurrence and leaves the character sheet intact', () => {
  const original = buildProject(), poseId = crypto.randomUUID();
  const project = ProjectSchema.parse({ ...original, characters: original.characters.map(row => ({ ...row, mouthPoseSet: {
    poses: [{ id: poseId, name: '抿嘴', target: { kind: 'face' }, source: { kind: 'image', assetId: IDS.assetChar } }],
    restPoseId: poseId, driveMode: 'mouth-poses', analyzerMapping: { rest: poseId, open: poseId, wide: poseId, round: poseId, closed: poseId },
  } })) });
  const guest = planCrowdReaction(project, IDS.shot, { kind: 'guest', layerId: IDS.layerChar, frame: 12,
    expressionId: IDS.expressionAngry, mouth: { poseId, startMs: 600, endMs: 900 } });
  expect(guest.project.characters).toEqual(project.characters);
  expect(guest.project.shots[0]!.timelineEvents).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'expression', layerId: IDS.layerChar, startMs: 500, expressionId: IDS.expressionAngry }),
    expect.objectContaining({ type: 'mouth-pose', layerId: IDS.layerChar, poseId }),
  ]));
});

it('keeps the original action and duplicates only the requested guest performance', () => {
  const { project, shotId, actionId, ids } = crowdReactionFixture(2);
  const cast = planCrowdReaction(project, shotId, { kind: 'arrange', members: ids.map(layerId => ({ layerId, actionId })),
    firstFrame: 0, gapFrames: 2, durationFrames: 8, direction: 'left-right' });
  const event = cast.project.shots[0]!.timelineEvents.find(row => row.type === 'character-action' && row.layerId === ids[0])!;
  const samples = [...crowdReviewFrames(cast.project, cast.project.shots[0]!, ids, 17)];
  expect(samples.slice(0, 2)).toEqual([17, 0]);
  expect(samples).toContain(6);
  const guest = planCrowdReaction(cast.project, shotId, { kind: 'guest', layerId: ids[0]!, frame: 5, actionEventId: event.id });
  const after = guest.project.shots[0]!.timelineEvents;
  expect(after.filter(row => row.layerId !== ids[0])).toEqual(cast.project.shots[0]!.timelineEvents.filter(row => row.layerId !== ids[0]));
  const updated = after.find(row => row.id === event.id);
  expect(updated?.type === 'character-action' && updated.actionId).not.toBe(actionId);
});

it('reports only the visible part of a difference, ignoring hidden RGB and unrelated screen content', () => {
  const look = (red: number) => new Uint8ClampedArray([red, 0, 0, 255, red, 0, 0, 255, red, 0, 0, 0]);
  const covered = (red: number) => new Uint8ClampedArray([red, 0, 0, 255, 80, 0, 0, 255, red, 0, 0, 255]);
  expect(crowdVisibility(look(30), look(150), covered(30), covered(150)))
    .toEqual({ visible: 1, obscured: 1, bothOnScreen: true });
  expect(crowdVisibility(look(30), look(30), covered(30), covered(30))).toMatchObject({ visible: 0, obscured: 0 });
});

it('makes a short, editable pilot take first, reuses a distant guest and rearranges only the unpinned seats', () => {
  const { project, characterId, shotId, actionId } = crowdReactionFixture(2);
  const profiles = [
    { characterId, style: '古装 汉 酒楼 水墨', look: '高瘦 老 白须 店家', actionId },
    { characterId: project.characters.find(row => row.id !== characterId)!.id, style: '古装 汉 酒楼 水墨', look: '矮胖 少 圆脸 食客' },
  ];
  const seats = [30, 80, 130, 180].map((x, i) => ({ x, y: 215, scale: .25, near: i < 2, role: i === 0 ? '店家' : '食客' }));
  const input = { kind: 'cast' as const, frame: 1, profiles, brief: '古装 汉 水墨 酒楼', seats };
  const pilot = planCrowdReaction(project, shotId, input);
  if (pilot.receipt.kind !== 'cast') throw Error('pilot');
  const controllerId = pilot.receipt.controllerId;
  const group = crowdMembers(pilot.project.shots[0]!, controllerId, 100);
  expect(group).toHaveLength(2);
  expect(group[0]!.source).toMatchObject({ characterId });
  expect(group[1]!.source).toMatchObject({ characterId: profiles[1]!.characterId });
  expect(pilot.project.shots[0]!.timelineEvents).toContainEqual(expect.objectContaining({ type: 'character-action', layerId: group[0]!.id }));
  const originalId = pilot.project.shotTakes![0]!.takes[0]!.id;
  const original = editShotTake(pilot.project, shotId, { kind: 'switch', takeId: originalId });
  expect(original.shots).toEqual(project.shots);
  expect(() => planCrowdReaction(project, shotId, { ...input, controllerId })).toThrow(/小样/);
  const expanded = planCrowdReaction(ProjectSchema.parse(pilot.project), shotId, { ...input, controllerId });
  if (expanded.receipt.kind !== 'cast') throw Error('expand');
  expect(expanded.receipt.repeated).toBe(2);
  expect(expanded.receipt.unmatched).toEqual([]);
  const others = crowdMembers(expanded.project.shots[0]!, controllerId, 100);
  expect(others).toHaveLength(4);
  expect(others.slice(0, 2)).toEqual(group);
  const released = planCrowdReaction(expanded.project, shotId, { kind: 'extract', frame: 12, controllerId, layerId: others[0]!.id });
  expect(crowdMembers(released.project.shots[0]!, controllerId, 600)).toHaveLength(3);
  expect(editShotTake(released.project, shotId, { kind: 'switch', takeId: originalId }).shots).toEqual(project.shots);
  const pinned = [group[0]!.id];
  const locked = ProjectSchema.parse({ ...expanded.project, shots: expanded.project.shots.map(shot => ({ ...shot,
    layers: shot.layers.map(row => row.id === others[2]!.id ? { ...row, locked: true } : row) })) });
  const moved = planCrowdReaction(locked, shotId, { ...input, controllerId, pinned, shuffle: true });
  const after = crowdMembers(moved.project.shots[0]!, controllerId, 100);
  expect(after[0]).toEqual(others[0]);
  expect(after[2]).toEqual({ ...others[2], locked: true });
  expect(after[1]!.x).toBe(others[3]!.x);
  expect(after[3]!.x).toBe(others[1]!.x);
  expect(moved.project.shots[0]!.timelineEvents).toEqual(expanded.project.shots[0]!.timelineEvents);
  expect(moved.project.characters).toEqual(project.characters);
});

it('points out missing looks and repeats even if labels or gesture names differ', () => {
  const { project, characterId, shotId, actionId } = crowdReactionFixture(2);
  const cast = planCrowdReaction(project, shotId, { kind: 'cast', frame: 1,
    profiles: [{ characterId, style: '水墨', look: '甲', actionId }, { characterId, style: '水墨', look: '乙' }],
    brief: '水墨 酒楼', seats: [40, 140].map(x => ({ x, y: 90, scale: .3, near: true })) });
  expect(cast.receipt).toMatchObject({ kind: 'cast', unmatched: ['酒楼'], repeated: 1, repeatedNear: 1 });
});
