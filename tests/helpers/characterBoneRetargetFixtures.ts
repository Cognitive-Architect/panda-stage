import {
  CharacterBoneService,
  CharacterService,
  LayerService,
  ProjectSchema,
  type AdaptivePartsCharacter,
  type LayeredCharacterAction,
  type Project,
} from '../../src/domain';
import { adaptivePartsFixture } from './adaptivePartsFixtures';
import { IDS, buildProject } from '../unit/domain/testProject';

export const SOURCE_ROOT = '79000000-0000-4000-8000-000000000000';
export const SOURCE_ARM = '79000000-0000-4000-8000-000000000001';
export const TARGET_ROOT = '79000000-0000-4000-8000-000000000010';
export const TARGET_ARM = '79000000-0000-4000-8000-000000000011';
export const TARGET_MIRROR_ARM = '79000000-0000-4000-8000-000000000012';
export const SOURCE_FORE = '79000000-0000-4000-8000-000000000002';
export const TARGET_FORE = '79000000-0000-4000-8000-000000000013';
export const ACTION = '79000000-0000-4000-8000-0000000000a1';

export interface RetargetRig {
  project: Project;
  sourceId: string;
  targetId: string;
  targetLayerId: string;
  sourceAction: LayeredCharacterAction;
}

function partsSlice() {
  return adaptivePartsFixture(IDS.assetChar).slice(0, 2).map((part, index) => ({
    ...part,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 65, ty: 0 },
  }));
}

export function adaptive(project: Project, id: string): AdaptivePartsCharacter {
  const found = project.characters.find((candidate) => candidate.id === id);
  if (!found || found.mode !== 'adaptive-parts') throw new Error(`Missing adaptive character ${id}.`);
  return found;
}

/** Source arm rests at +90°; the target arm rests at 0° and is twice as long. */
export function retargetRig(): RetargetRig {
  const parts = partsSlice();
  let project = new CharacterService({ createId: () => '79000000-0000-4000-8000-00000000c001' })
    .createAdaptiveParts(buildProject(), { name: '源角色', parts });
  const sourceId = project.characters.at(-1)!.id;
  // The source root rests at +90°, so its child's parent space is rotated: a
  // horizontal offset there travels along world +Y.
  let bones = new CharacterBoneService({ createId: () => SOURCE_ROOT }).createBone(project, sourceId, {
    parentBoneId: null, name: 'root', restLocal: { x: 0, y: 0, rotationDeg: 90 }, length: 5,
  });
  bones = new CharacterBoneService({ createId: () => SOURCE_ARM }).createBone(bones, sourceId, {
    parentBoneId: SOURCE_ROOT, partId: parts[0]!.partId, name: 'upperArm.L',
    restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 50,
  });
  project = new CharacterBoneService({ createId: () => SOURCE_FORE }).createBone(bones, sourceId, {
    parentBoneId: SOURCE_ARM, partId: parts[1]!.partId, name: 'forearm.L',
    restLocal: { x: 50, y: 0, rotationDeg: 0 }, length: 40,
  });
  const targetParts = parts.map((part, index) => ({
    ...part,
    partId: `79b00000-0000-4000-8000-00000000000${index}`,
    restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 90, ty: 0 },
    sourceRestTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 90, ty: 0 },
  }));
  const targetCreated = new CharacterService({ createId: () => '79000000-0000-4000-8000-00000000c002' })
    .createAdaptiveParts(project, { name: '目标角色', parts: targetParts });
  project = targetCreated;
  const targetId = project.characters.at(-1)!.id;
  project = new CharacterBoneService({ createId: () => TARGET_ROOT }).createBone(project, targetId, {
    parentBoneId: null, name: 'root', restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 5,
  });
  project = new CharacterBoneService({ createId: () => TARGET_ARM }).createBone(project, targetId, {
    parentBoneId: TARGET_ROOT, partId: targetParts[0]!.partId, name: 'upperArm.L',
    restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 100,
  });
  project = new CharacterBoneService({ createId: () => TARGET_MIRROR_ARM }).createBone(project, targetId, {
    parentBoneId: TARGET_ROOT, partId: targetParts[1]!.partId, name: 'upperArm.R',
    restLocal: { x: 0, y: 0, rotationDeg: 0 }, length: 100,
  });
  project = new CharacterBoneService({ createId: () => TARGET_FORE }).createBone(project, targetId, {
    parentBoneId: TARGET_ARM, name: 'forearm.L',
    restLocal: { x: 100, y: 0, rotationDeg: 0 }, length: 80,
  });
  const sourceAction: LayeredCharacterAction = {
    id: ACTION, name: '挥手', kind: 'layered', tracks: [],
    boneTracks: [
      {
        boneId: SOURCE_ARM,
        property: 'transform.rotationDeg',
        keys: [0, 1000].map((timeMs) => ({
          timeMs, value: timeMs === 0 ? 0 : 60, interpolationToNext: 'linear' as const,
        })),
      },
      {
        boneId: SOURCE_ARM,
        property: 'transform.offsetX',
        keys: [0, 1000].map((timeMs) => ({
          timeMs, value: timeMs === 0 ? 0 : 10, interpolationToNext: 'linear' as const,
        })),
      },
      {
        boneId: SOURCE_ARM,
        property: 'transform.offsetY',
        keys: [0, 1000].map((timeMs) => ({
          timeMs, value: 0, interpolationToNext: 'linear' as const,
        })),
      },
      {
        boneId: SOURCE_FORE,
        property: 'transform.rotationDeg',
        keys: [0, 1000].map((timeMs) => ({
          timeMs, value: timeMs === 0 ? 0 : 30, interpolationToNext: 'linear' as const,
        })),
      },
    ],
  };
  project = ProjectSchema.parse({
    ...project,
    characters: project.characters.map((entry) => entry.id !== sourceId ? entry : {
      ...entry, actions: [sourceAction],
    }),
  });
  const layer = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, targetId, { x: 800, y: 400 });
  return {
    project: layer.project, sourceId, targetId, targetLayerId: layer.layer.id, sourceAction,
  };
}
