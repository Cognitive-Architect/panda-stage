import { describe, expect, it } from 'vitest';
import {
  CharacterBoneService,
  CharacterService,
  LayerService,
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  deleteCharacterBodyPose,
  duplicateCharacterActionForInstance,
  duplicateCharacterBodyPoseMirrored,
  evaluateShotAtTime,
  evaluateCharacterBonePose,
  characterBodyPoseMirrorAmbiguousBoneIds,
  mirrorCharacterBodyPose,
  migrateProject,
  planCharacterBodyPose,
  saveBodyPoseAsAction,
  saveCharacterBodyPose,
  upsertCharacterActionEvent,
  type AdaptivePartsCharacter,
  type CharacterBodyPose,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const ROOT = '7a000000-0000-4000-8000-000000000000';
const UPPER_L = '7a000000-0000-4000-8000-000000000001';
const UPPER_R = '7a000000-0000-4000-8000-000000000002';
const ACTION_COPY = '7a000000-0000-4000-8000-0000000000a1';
const EVENT_A = '7a000000-0000-4000-8000-0000000000e1';

interface PoseRig {
  project: Project;
  characterId: string;
  layerId: string;
  otherLayerId: string;
}

function adaptive(project: Project, id: string): AdaptivePartsCharacter {
  const found = project.characters.find((candidate) => candidate.id === id);
  if (!found || found.mode !== 'adaptive-parts') throw new Error('Missing adaptive character.');
  return found;
}

/** Two instances of one Character with a left/right upper-arm Bone pair. */
function poseRig(): PoseRig {
  const parts = adaptivePartsFixture(IDS.assetChar).slice(0, 2).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
  const created = new CharacterService().createAdaptiveParts(buildProject(), { name: '骨姿态角色', parts });
  const characterId = created.characters.at(-1)!.id;
  let project = new CharacterBoneService({ createId: () => ROOT }).createBone(created, characterId, {
    parentBoneId: null, name: 'root', restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 5,
  });
  project = new CharacterBoneService({ createId: () => UPPER_L }).createBone(project, characterId, {
    parentBoneId: ROOT, partId: parts[0]!.partId, name: 'upperArm.L',
    restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 60,
  });
  project = new CharacterBoneService({ createId: () => UPPER_R }).createBone(project, characterId, {
    parentBoneId: ROOT, partId: parts[1]!.partId, name: 'upperArm.R',
    restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 60,
  });
  const left = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, characterId, { x: 400, y: 400 });
  const right = new LayerService().createFromAdaptiveCharacter(left.project, IDS.shot, characterId, { x: 900, y: 400 });
  // The first instance authors a raised left arm through the base Layer Clip.
  const posed = new CharacterBoneService().applyBonePose(right.project, {
    shotId: IDS.shot, layerId: left.layer.id, boneId: UPPER_L, timeMs: 500, actionEdit: null,
  }, { 'transform.rotationDeg': 40 });
  return { project: posed, characterId, layerId: left.layer.id, otherLayerId: right.layer.id };
}

function boneRotation(project: Project, layerId: string, boneId: string, timeMs: number): number {
  const evaluated = evaluateShotAtTime(project.shots[0]!, timeMs, project)
    .layers.find((layer) => layer.id === layerId)!;
  const pose = evaluated.characterBonePose?.find((entry) => entry.boneId === boneId);
  if (!pose) return Number.NaN;
  return Math.atan2(pose.delta.b, pose.delta.a) * 180 / Math.PI;
}

function poseOf(project: Project, characterId: string, poseId: string): CharacterBodyPose {
  const found = adaptive(project, characterId).bodyPoses?.find((pose) => pose.id === poseId);
  if (!found) throw new Error('Missing pose.');
  return found;
}

describe('Bone body-pose library (#1536)', () => {
  it('captures a pure Bone pose from the formal evaluation and round-trips it', () => {
    const rig = poseRig();
    const saved = saveCharacterBodyPose(rig.project, {
      shotId: IDS.shot, layerId: rig.layerId, timeMs: 500,
    }, '抬手', [], { boneIds: [UPPER_L] });
    const pose = adaptive(saved, rig.characterId).bodyPoses!.at(-1)!;
    expect(pose.parts).toEqual([]);
    expect(pose.bones?.[0]?.boneId).toBe(UPPER_L);
    expect(pose.bones?.[0]?.properties['transform.rotationDeg']).toBeCloseTo(40, 6);
    // A JSON reopen keeps the Bone entry; a v50 project reads through unchanged.
    const reopened = ProjectSchema.parse(JSON.parse(JSON.stringify(saved)));
    expect(adaptive(reopened, rig.characterId).bodyPoses!.at(-1)!.bones).toEqual(pose.bones);
    expect(PROJECT_SCHEMA_VERSION).toBe(51);
    const legacy = migrateProject({
      ...saved,
      schemaVersion: 50,
      characters: saved.characters.map((character) => character.id !== rig.characterId ? character : {
        ...character,
        bodyPoses: [{
          id: '7a000000-0000-4000-8000-0000000000c1',
          name: '旧姿态',
          parts: [{ partId: adaptive(saved, rig.characterId).parts[0]!.partId, properties: { 'transform.rotationDeg': 5 } }],
        }],
      }),
    });
    expect(legacy.schemaVersion).toBe(51);
    expect(adaptive(legacy, rig.characterId).bodyPoses![0]!.bones).toBeUndefined();
  });

  it('rejects an empty capture selection instead of widening it to the whole body', () => {
    const rig = poseRig();
    expect(() => saveCharacterBodyPose(rig.project, {
      shotId: IDS.shot, layerId: rig.layerId, timeMs: 500,
    }, '空姿势', [])).toThrow(/至少选择一个可用身体部件或骨骼/);
  });

  it('applies the Bone pose to another instance through the base Layer Clip', () => {
    const rig = poseRig();
    const saved = saveCharacterBodyPose(rig.project, {
      shotId: IDS.shot, layerId: rig.layerId, timeMs: 500,
    }, '抬手', [], { boneIds: [UPPER_L] });
    const poseId = adaptive(saved, rig.characterId).bodyPoses!.at(-1)!.id;
    const plan = planCharacterBodyPose(saved, {
      shotId: IDS.shot, layerId: rig.otherLayerId, timeMs: 500,
    }, poseId);
    // A free Bone channel belongs to the base Layer Clip of the target instance.
    expect(plan.project.shots[0]!.layers.find((layer) => layer.id === rig.otherLayerId)?.animationClip)
      .toBeDefined();
    expect(plan.blockedBoneIds).toEqual([]);
    expect(boneRotation(plan.project, rig.otherLayerId, UPPER_L, 500)).toBeCloseTo(40, 3);
    // The unselected Bone and the source instance stay untouched.
    expect(boneRotation(plan.project, rig.otherLayerId, UPPER_R, 500)).toBeCloseTo(0, 3);
    expect(boneRotation(plan.project, rig.layerId, UPPER_L, 500)).toBeCloseTo(40, 3);
    // An explicitly empty Bone scope is refused.
    expect(() => planCharacterBodyPose(saved, {
      shotId: IDS.shot, layerId: rig.otherLayerId, timeMs: 500,
    }, poseId, { boneIds: [] })).toThrow(/请先选择要应用的骨骼/);
  });

  it('leaves a channel an active private action owns untouched and reports it', () => {
    const rig = poseRig();
    const saved = saveCharacterBodyPose(rig.project, {
      shotId: IDS.shot, layerId: rig.layerId, timeMs: 500,
    }, '抬手', [], { boneIds: [UPPER_L] });
    const poseId = adaptive(saved, rig.characterId).bodyPoses!.at(-1)!.id;
    // A private copy on the other instance drives the same Bone channel.
    const withAction = ProjectSchema.parse({
      ...saved,
      characters: saved.characters.map((character) => character.id !== rig.characterId ? character : {
        ...character,
        actions: [{
          id: ACTION_COPY, name: '私有动作', kind: 'layered' as const, tracks: [],
          boneTracks: [{
            boneId: UPPER_L,
            property: 'transform.rotationDeg' as const,
            keys: [0, 1000].map((timeMs) => ({
              timeMs, value: timeMs === 0 ? 0 : 80, interpolationToNext: 'linear' as const,
            })),
          }],
        }],
      }),
    });
    let project = upsertCharacterActionEvent(withAction, IDS.shot, rig.otherLayerId, {
      actionId: ACTION_COPY, startMs: 0, endMs: 1000,
    }, () => EVENT_A);
    project = duplicateCharacterActionForInstance(project, {
      shotId: IDS.shot, layerId: rig.otherLayerId, eventId: EVENT_A,
    }).project;
    const plan = planCharacterBodyPose(project, {
      shotId: IDS.shot, layerId: rig.otherLayerId, timeMs: 500,
    }, poseId);
    expect(plan.blockedBoneIds).toEqual([UPPER_L]);
    // The private action still owns the channel at the playhead.
    expect(boneRotation(plan.project, rig.otherLayerId, UPPER_L, 500)).toBeCloseTo(40, 3);
  });

  it('mirrors a Bone pose onto the opposite side and mirrors in place without a counterpart', () => {
    const rig = poseRig();
    const saved = saveCharacterBodyPose(rig.project, {
      shotId: IDS.shot, layerId: rig.layerId, timeMs: 500,
    }, '抬手', [], { boneIds: [UPPER_L] });
    const character = adaptive(saved, rig.characterId);
    const pose = character.bodyPoses!.at(-1)!;
    const mirrored = mirrorCharacterBodyPose(character, pose);
    expect(mirrored.bones?.[0]?.boneId).toBe(UPPER_R);
    expect(mirrored.bones?.[0]?.properties['transform.rotationDeg']).toBeCloseTo(-40, 6);
    // A Bone without an opposite-side counterpart is mirrored in place.
    const single = mirrorCharacterBodyPose(
      { ...character, bones: character.bones!.filter((bone) => bone.id !== UPPER_R) },
      pose,
    );
    expect(single.bones?.[0]?.boneId).toBe(UPPER_L);
    expect(single.bones?.[0]?.properties['transform.rotationDeg']).toBeCloseTo(-40, 6);
  });

  it('converts a Bone pose into a playable action with the 0 ms reference contract', () => {
    const rig = poseRig();
    const saved = saveCharacterBodyPose(rig.project, {
      shotId: IDS.shot, layerId: rig.layerId, timeMs: 500,
    }, '抬手', [], { boneIds: [UPPER_L] });
    const poseId = adaptive(saved, rig.characterId).bodyPoses!.at(-1)!.id;
    const result = saveBodyPoseAsAction(saved, {
      shotId: IDS.shot, layerId: rig.layerId, timeMs: 500,
    }, poseId, '抬手动作', () => ACTION_COPY);
    const action = adaptive(result.project, rig.characterId).actions!
      .find((candidate): candidate is LayeredCharacterAction =>
        'kind' in candidate && candidate.id === result.actionId)!;
    const track = action.boneTracks!.find((entry) => entry.boneId === UPPER_L &&
      entry.property === 'transform.rotationDeg')!;
    expect(track.keys.map((key) => [key.timeMs, key.value])).toEqual([[0, 40], [1000, 40]]);
    // The converted action plays through the formal FK on a fresh instance.
    const played = upsertCharacterActionEvent(result.project, IDS.shot, rig.otherLayerId, {
      actionId: result.actionId, startMs: 0, endMs: 1000,
    }, () => EVENT_A);
    expect(boneRotation(played, rig.otherLayerId, UPPER_L, 500)).toBeCloseTo(40, 3);
    // A duplicate name is refused, and deleting the pose keeps the action valid.
    expect(() => saveBodyPoseAsAction(result.project, {
      shotId: IDS.shot, layerId: rig.layerId, timeMs: 500,
    }, poseId, '抬手动作')).toThrow(/未使用动作名称/);
    const cleaned = deleteCharacterBodyPose(played, {
      shotId: IDS.shot, layerId: rig.layerId, timeMs: 500,
    }, poseId);
    expect(adaptive(cleaned, rig.characterId).bodyPoses?.some((entry) => entry.id === poseId)).toBe(false);
    expect(boneRotation(cleaned, rig.otherLayerId, UPPER_L, 500)).toBeCloseTo(40, 3);
    expect(poseOf(saved, rig.characterId, poseId).bones).toHaveLength(1);
  });
});

describe('bone-only pose scope (#1539 R08)', () => {
  it.each([
    { 'transform.offsetX': 0 },
    { 'transform.offsetX': 1e-13 },
    { 'transform.offsetX': 10, 'transform.offsetY': 0 },
  ])('keeps the selected axes when mirroring and saving %j (#1569 F01)', properties => {
    const rig = poseRig();
    const character = adaptive(rig.project, rig.characterId);
    const pose: CharacterBodyPose = { id: EVENT_A, name: 'Offset', parts: [],
      bones: [{ boneId: UPPER_L, properties }] };
    const project = ProjectSchema.parse({ ...rig.project, characters: rig.project.characters.map(entry =>
      entry.id === rig.characterId ? { ...entry, bodyPoses: [pose] } : entry) });
    const result = duplicateCharacterBodyPoseMirrored(project,
      { shotId: IDS.shot, layerId: rig.layerId, timeMs: 500 }, pose.id, 'Mirror');
    const mirrored = poseOf(result.project, rig.characterId, result.poseId);
    expect(mirrored.bones).toEqual(mirrorCharacterBodyPose(character, pose).bones);
    expect(mirrored.bones).toEqual([{ boneId: UPPER_R, properties: {
      'transform.offsetX': 0 - properties['transform.offsetX'],
      ...(properties['transform.offsetY'] === undefined ? {} : { 'transform.offsetY': 0 }),
    } }]);
  });

  it('uses both necessary target axes for a single source axis in different FK frames (#1569 F01)', () => {
    const rig = poseRig();
    const character = adaptive(rig.project, rig.characterId);
    const differentFrames = { ...character, bones: character.bones!.map(bone => bone.id === ROOT
      ? { ...bone, restLocal: { ...bone.restLocal, rotationDeg: 30 } }
      : bone.id === UPPER_R ? { ...bone, inheritRotation: false } : bone) };
    const pose: CharacterBodyPose = { id: EVENT_A, name: 'Offset', parts: [],
      bones: [{ boneId: UPPER_L, properties: { 'transform.offsetX': 10 } }] };
    const mirrored = mirrorCharacterBodyPose(differentFrames, pose).bones![0]!;
    expect(mirrored.boneId).toBe(UPPER_R);
    expect(mirrored.properties['transform.offsetX']).toBeCloseTo(-10 * Math.cos(Math.PI / 6), 8);
    expect(mirrored.properties['transform.offsetY']).toBeCloseTo(5, 8);
  });

  it.each([true, false])('mirrors translation in FK space using each Bone inheritance rule (%s, #1541 R03)', (inheritRotation) => {
    const rig = poseRig();
    const character = adaptive(rig.project, rig.characterId);
    const mirroredRig = { ...character, bones: character.bones!.map(bone => bone.id === ROOT
      ? { ...bone, restLocal: { ...bone.restLocal, rotationDeg: 65 } }
      : { ...bone, inheritRotation }) };
    const pose: CharacterBodyPose = { id: EVENT_A, name: '位移', parts: [], bones: [{
      boneId: UPPER_L, properties: { 'transform.offsetX': 9, 'transform.offsetY': 4 },
    }] };
    const mirrored = mirrorCharacterBodyPose(mirroredRig, pose);
    const fk = (boneId: string, x: number, y: number) => evaluateCharacterBonePose({
      character: mirroredRig, values: [
        { target: { kind: 'character-bone', layerId: rig.layerId, boneId }, property: 'transform.offsetX', value: x },
        { target: { kind: 'character-bone', layerId: rig.layerId, boneId }, property: 'transform.offsetY', value: y },
      ],
    }).get(boneId)!;
    const source = fk(UPPER_L, 9, 4);
    const values = mirrored.bones![0]!.properties;
    const target = fk(UPPER_R, values['transform.offsetX']!, values['transform.offsetY']!);
    expect(target.world.tx - target.restWorld.tx).toBeCloseTo(-(source.world.tx - source.restWorld.tx), 6);
    expect(target.world.ty - target.restWorld.ty).toBeCloseTo(source.world.ty - source.restWorld.ty, 6);
  });

  it.each(['source', 'target'] as const)('retains every Bone in place for duplicate %s semantics, independent of array order (#1541 R04)', (side) => {
    const rig = poseRig();
    const character = adaptive(rig.project, rig.characterId);
    const duplicateId = '7a000000-0000-4000-8000-000000000003';
    const duplicate = { ...character.bones!.find(bone => bone.id === (side === 'source' ? UPPER_L : UPPER_R))!,
      id: duplicateId, partId: undefined };
    const bones = [...character.bones!, duplicate];
    const pose: CharacterBodyPose = { id: EVENT_A, name: '抬手', parts: [], bones: [
      { boneId: UPPER_L, properties: { 'transform.rotationDeg': 12 } },
      { boneId: UPPER_R, properties: { 'transform.rotationDeg': 34 } },
      { boneId: duplicateId, properties: { 'transform.rotationDeg': 56 } },
    ] };
    const expected = pose.bones!.map(entry => ({ ...entry,
      properties: { 'transform.rotationDeg': -entry.properties['transform.rotationDeg']! },
    }));
    for (const ordered of [bones, [...bones].reverse()]) {
      const current = { ...character, bones: ordered };
      expect(mirrorCharacterBodyPose(current, pose).bones).toEqual(expected);
      expect(characterBodyPoseMirrorAmbiguousBoneIds(current, pose)).toEqual([UPPER_L, UPPER_R, duplicateId]);
    }
    const project = ProjectSchema.parse({ ...rig.project, characters: rig.project.characters.map(entry =>
      entry.id === rig.characterId ? { ...character, bones, bodyPoses: [pose] } : entry) });
    const plan = planCharacterBodyPose(project, { shotId: IDS.shot, layerId: rig.otherLayerId, timeMs: 625 }, pose.id,
      { mirror: true, partIds: [], boneIds: [UPPER_L] });
    expect(plan.ambiguousMirrorBoneIds).toEqual([UPPER_L]);
    expect(boneRotation(plan.project, rig.otherLayerId, UPPER_L, 625)).toBeCloseTo(-12, 6);
  });

  it('applies an explicit Bone scope with an explicitly empty Part scope', () => {
    const rig = poseRig();
    const saved = saveCharacterBodyPose(rig.project, {
      shotId: IDS.shot, layerId: rig.layerId, timeMs: 500,
    }, '抬手', [], { boneIds: [UPPER_L] });
    const poseId = adaptive(saved, rig.characterId).bodyPoses!.at(-1)!.id;
    const plan = planCharacterBodyPose(saved, {
      shotId: IDS.shot, layerId: rig.otherLayerId, timeMs: 625,
    }, poseId, { partIds: [], boneIds: [UPPER_L] });
    expect(plan.missingBoneIds).toEqual([]);
    expect(boneRotation(plan.project, rig.otherLayerId, UPPER_L, 625)).toBeCloseTo(40, 3);
    expect(boneRotation(plan.project, rig.otherLayerId, UPPER_R, 625)).toBeCloseTo(0, 3);
    // An explicit Part scope that is empty never widens to the whole body: no
    // Part channel is written at that frame.
    const layer = plan.project.shots[0]!.layers.find((entry) => entry.id === rig.otherLayerId)!;
    const partKeys = (layer.animationClip?.version === 1 ? layer.animationClip.tracks : [])
      .filter((track) => track.target.kind === 'character-part')
      .flatMap((track) => track.keys.map((key) => key.timeMs));
    expect(partKeys).not.toContain(625);
    // Two empty scopes have no target at all and are refused.
    expect(() => planCharacterBodyPose(saved, {
      shotId: IDS.shot, layerId: rig.otherLayerId, timeMs: 625,
    }, poseId, { partIds: [], boneIds: [] })).toThrow(/部件或骨骼/);
  });
});
