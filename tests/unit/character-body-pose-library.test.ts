import { describe, expect, it } from 'vitest';
import {
  CharacterService,
  LayerService,
  ProjectSchema,
  deleteCharacterBodyPose,
  duplicateCharacterBodyPoseMirrored,
  evaluateShotAtTime,
  mirrorCharacterBodyPose,
  migrateProject,
  planCharacterBodyPose,
  renameCharacterBodyPose,
  resolveLayerVisualParts,
  type AdaptivePartsCharacter,
  type CharacterBodyPose,
  type CharacterBone,
  type Project,
} from '../../src/domain';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { IDS, buildProject } from './domain/testProject';

const POSE_ID = '75000000-0000-4000-8000-000000000001';
const MIRRORED_ID = '75000000-0000-4000-8000-000000000002';

interface PoseRig {
  project: Project;
  characterId: string;
  layerId: string;
  leftArmId: string;
  rightArmId: string;
  bodyId: string;
}

function bone(id: string, partId: string, name: string): CharacterBone {
  return { id, parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 }, partId, name, length: 100 };
}

/** Three body Parts: a left arm, a right arm (both rig-driven) and a body. */
function poseRig(): PoseRig {
  const fixture = adaptivePartsFixture(IDS.assetChar);
  const parts = fixture.slice(0, 3).map((part, index) => ({
    ...part,
    partId: `75000000-0000-4000-8000-00000000010${index}`,
    displayName: ['com5', 'com6', 'body'][index],
    drawOrder: index,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 70, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 70, ty: 0 },
  }));
  const created = new CharacterService().createAdaptiveParts(buildProject(), { name: '姿态角色', parts });
  const characterId = created.characters.at(-1)!.id;
  const [leftArmId, rightArmId, bodyId] = parts.map((part) => part.partId) as [string, string, string];
  const withBones = ProjectSchema.parse({
    ...created,
    characters: created.characters.map((character) => character.id !== characterId || character.mode !== 'adaptive-parts'
      ? character
      : {
          ...character,
          bones: [
            // One skeleton root, both arms hanging off it (Bone tree contract).
            {
              id: '75000000-0000-4000-8000-000000000200',
              parentBoneId: null,
              restLocal: { x: 0, y: 0, rotationDeg: 0 },
              name: 'root',
              length: 1,
            } as CharacterBone,
            {
              ...bone('75000000-0000-4000-8000-000000000201', leftArmId, 'upperarm_left'),
              parentBoneId: '75000000-0000-4000-8000-000000000200',
            },
            {
              ...bone('75000000-0000-4000-8000-000000000202', rightArmId, 'upperarm_right'),
              parentBoneId: '75000000-0000-4000-8000-000000000200',
            },
          ],
          bodyPoses: [{
            id: POSE_ID,
            name: '站立',
            parts: [
              { partId: leftArmId, partName: 'com5', properties: {
                'transform.offsetX': 10,
                'transform.rotationDeg': 30,
              } },
              { partId: bodyId, partName: 'body', properties: { 'transform.rotationDeg': -15 } },
            ],
          } satisfies CharacterBodyPose],
        }),
  });
  const placed = new LayerService().createFromAdaptiveCharacter(withBones, IDS.shot, characterId, { x: 650, y: 450 });
  return { project: placed.project, characterId, layerId: placed.layer.id, leftArmId, rightArmId, bodyId };
}

function adaptive(project: Project, id: string): AdaptivePartsCharacter {
  const character = project.characters.find((candidate) => candidate.id === id);
  if (character?.mode !== 'adaptive-parts') throw new Error('Expected an Adaptive Parts Character.');
  return character;
}

function partRotation(project: Project, layerId: string, partId: string, timeMs: number): number {
  const shot = project.shots[0]!;
  const evaluated = evaluateShotAtTime(shot, timeMs, project).layers.find((layer) => layer.id === layerId)!;
  const transform = resolveLayerVisualParts(project, shot, evaluated, timeMs)
    .parts.find((entry) => entry.partId === `${layerId}:${partId}`)!.imageTransform!;
  return Math.atan2(transform.b, transform.a) * 180 / Math.PI;
}

describe('body pose library (#1525)', () => {
  it('mirrors a pose onto the opposite side and flips horizontal channels', () => {
    const rig = poseRig();
    const character = adaptive(rig.project, rig.characterId);
    const mirrored = mirrorCharacterBodyPose(character, character.bodyPoses![0]!);
    expect(mirrored.parts).toEqual([
      { partId: rig.rightArmId, partName: 'com6', properties: {
        'transform.offsetX': -10,
        'transform.rotationDeg': -30,
      } },
      { partId: rig.bodyId, partName: 'body', properties: { 'transform.rotationDeg': 15 } },
    ]);
  });

  it('keeps the Part in place when the rig has no opposite-side counterpart', () => {
    const rig = poseRig();
    const character = adaptive(rig.project, rig.characterId);
    const mirrored = mirrorCharacterBodyPose(character, character.bodyPoses![0]!, { swapSides: false });
    expect(mirrored.parts.map((part) => part.partId)).toEqual([rig.leftArmId, rig.bodyId]);
    expect(mirrored.parts[0]!.properties).toEqual({
      'transform.offsetX': -10,
      'transform.rotationDeg': -30,
    });
  });

  it('applies the mirrored pose to the opposite Part through the formal evaluator', () => {
    const rig = poseRig();
    const address = { shotId: IDS.shot, layerId: rig.layerId, timeMs: 500 };
    const plain = planCharacterBodyPose(rig.project, address, POSE_ID);
    expect(partRotation(plain.project, rig.layerId, rig.leftArmId, 500)).toBeCloseTo(30, 6);
    expect(partRotation(plain.project, rig.layerId, rig.rightArmId, 500)).toBeCloseTo(0, 6);
    const mirrored = planCharacterBodyPose(rig.project, address, POSE_ID, { mirror: true });
    expect(partRotation(mirrored.project, rig.layerId, rig.rightArmId, 500)).toBeCloseTo(-30, 6);
    expect(partRotation(mirrored.project, rig.layerId, rig.leftArmId, 500)).toBeCloseTo(0, 6);
    // The stored pose is never rewritten by a mirror preview or apply.
    expect(adaptive(mirrored.project, rig.characterId).bodyPoses).toEqual(
      adaptive(rig.project, rig.characterId).bodyPoses);
  });

  it('applies only the requested Parts of a pose', () => {
    const rig = poseRig();
    const address = { shotId: IDS.shot, layerId: rig.layerId, timeMs: 500 };
    const scoped = planCharacterBodyPose(rig.project, address, POSE_ID, { partIds: [rig.bodyId] });
    expect(partRotation(scoped.project, rig.layerId, rig.bodyId, 500)).toBeCloseTo(-15, 6);
    expect(partRotation(scoped.project, rig.layerId, rig.leftArmId, 500)).toBeCloseTo(0, 6);
  });

  it('stores a mirrored copy and renames poses without touching their content', () => {
    const rig = poseRig();
    const address = { shotId: IDS.shot, layerId: rig.layerId, timeMs: 500 };
    const duplicated = duplicateCharacterBodyPoseMirrored(rig.project, address, POSE_ID, '站立 镜像', () => MIRRORED_ID);
    const poses = adaptive(duplicated.project, rig.characterId).bodyPoses!;
    expect(poses).toHaveLength(2);
    expect(poses[1]).toMatchObject({ id: MIRRORED_ID, name: '站立 镜像' });
    expect(poses[1]!.parts[0]!.partId).toBe(rig.rightArmId);
    expect(poses[1]!.parts[0]!.properties['transform.rotationDeg']).toBe(-30);
    const renamed = renameCharacterBodyPose(duplicated.project, address, MIRRORED_ID, '左向站立');
    expect(adaptive(renamed, rig.characterId).bodyPoses![1]).toEqual({
      ...poses[1]!, name: '左向站立',
    });
    // A duplicate name is refused instead of silently producing an ambiguous list.
    expect(() => renameCharacterBodyPose(renamed, address, MIRRORED_ID, '站立')).toThrow(/未使用姿势名称/);
    expect(deleteCharacterBodyPose(renamed, address, MIRRORED_ID)
      .characters.find((entry) => entry.id === rig.characterId)).toMatchObject({
      bodyPoses: [expect.objectContaining({ id: POSE_ID })],
    });
  });

  it('round-trips the mirrored pose through save, reopen and the current migration', () => {
    const rig = poseRig();
    const address = { shotId: IDS.shot, layerId: rig.layerId, timeMs: 500 };
    const duplicated = duplicateCharacterBodyPoseMirrored(rig.project, address, POSE_ID, '镜像', () => MIRRORED_ID);
    const reopened = migrateProject(JSON.parse(JSON.stringify(duplicated.project)));
    expect(reopened).toEqual(duplicated.project);
    const reopenedPose = adaptive(reopened, rig.characterId).bodyPoses!.find((pose) => pose.id === MIRRORED_ID)!;
    expect(reopenedPose.parts[0]).toMatchObject({ partId: rig.rightArmId });
    // The v48 reader still accepts a #1525 pose library unchanged.
    expect(migrateProject({ ...reopened, schemaVersion: 48 })).toEqual(reopened);
  });
});
