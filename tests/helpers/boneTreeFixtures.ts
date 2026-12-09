import {
  CharacterService,
  LayerService,
  ProjectSchema,
  createCharacterPartAnimationClip,
  type AdaptivePartsCharacter,
  type CharacterBone,
  type Project,
} from '../../src/domain';
import { adaptivePartsFixture } from './adaptivePartsFixtures';
import { IDS, buildProject } from '../unit/domain/testProject';

/** Adaptive-parts fixture with horizontally spaced 640x640 image Parts. */
export function buildBoneFixture(partCount = 3) {
  const parts = adaptivePartsFixture(IDS.assetChar)
    .slice(0, partCount)
    .map((part, index) => ({
      ...part,
      restTransform: { a: 1, b: 0, c: 0, d: 1, tx: index * 120, ty: 0 },
    }));
  const created = new CharacterService().createAdaptiveParts(buildProject(), {
    name: '骨树角色',
    parts,
  });
  const character = created.characters.at(-1)!;
  const placement = new LayerService().createFromAdaptiveCharacter(
    created,
    IDS.shot,
    character.id,
    { x: 650, y: 450 },
  );
  return {
    project: placement.project,
    characterId: character.id,
    layerId: placement.layer.id,
    partIds: parts.map(({ partId }) => partId),
    shotId: IDS.shot,
  };
}

export function adaptiveCharacterOf(project: Project, characterId: string): AdaptivePartsCharacter {
  const character = project.characters.find(({ id }) => id === characterId);
  if (!character || character.mode !== 'adaptive-parts') {
    throw new Error('Expected an adaptive-parts fixture.');
  }
  return character;
}

/** Persists Bones directly through the formal Project path. */
export function withBones(
  project: Project,
  characterId: string,
  bones: readonly CharacterBone[],
): Project {
  return ProjectSchema.parse({
    ...project,
    characters: project.characters.map((character) =>
      character.id === characterId ? { ...character, bones } : character),
  });
}

/** Stable Bone identities of the two-leg rig used by the pelvis/lock tests. */
export const LEG_PAIR_BONE_IDS = {
  pelvis: '00000000-0000-4000-8000-000000000601',
  leftThigh: '00000000-0000-4000-8000-000000000602',
  leftShin: '00000000-0000-4000-8000-000000000603',
  leftFoot: '00000000-0000-4000-8000-000000000604',
  rightThigh: '00000000-0000-4000-8000-000000000605',
  rightShin: '00000000-0000-4000-8000-000000000606',
  rightFoot: '00000000-0000-4000-8000-000000000607',
} as const;

export interface LegPairFixture {
  readonly project: Project;
  readonly shotId: string;
  readonly layerId: string;
  readonly characterId: string;
  readonly partIds: readonly string[];
  readonly clipCenter: { readonly x: number; readonly y: number };
}

/**
 * Two independent leg chains below one root pelvis Bone. The root is never
 * solved, so both foot locks own their own thigh/shin chain independently.
 */
export function buildLegPairFixture(): LegPairFixture {
  const base = buildBoneFixture(4);
  const { pelvis, leftThigh, leftShin, leftFoot, rightThigh, rightShin, rightFoot } =
    LEG_PAIR_BONE_IDS;
  const bones: CharacterBone[] = [
    { id: pelvis, name: '骨盆', parentBoneId: null, restLocal: { x: 500, y: 200, rotationDeg: 0 } },
    {
      id: leftThigh, name: '左大腿', parentBoneId: pelvis,
      restLocal: { x: -80, y: 100, rotationDeg: 0 }, minDeg: -150, maxDeg: 150,
    },
    {
      id: leftShin, name: '左小腿', parentBoneId: leftThigh,
      restLocal: { x: 0, y: 120, rotationDeg: 0 }, minDeg: -150, maxDeg: 150,
    },
    {
      id: leftFoot, name: '左脚', parentBoneId: leftShin,
      restLocal: { x: 0, y: 120, rotationDeg: 0 }, partId: base.partIds[2]!, length: 60,
    },
    {
      id: rightThigh, name: '右大腿', parentBoneId: pelvis,
      restLocal: { x: 80, y: 100, rotationDeg: 0 }, minDeg: -150, maxDeg: 150,
    },
    {
      id: rightShin, name: '右小腿', parentBoneId: rightThigh,
      restLocal: { x: 0, y: 120, rotationDeg: 0 }, minDeg: -150, maxDeg: 150,
    },
    {
      id: rightFoot, name: '右脚', parentBoneId: rightShin,
      restLocal: { x: 0, y: 120, rotationDeg: 0 }, partId: base.partIds[3]!, length: 60,
    },
  ];
  const project = withClip(
    withBones(base.project, base.characterId, bones),
    base.shotId,
    base.layerId,
  );
  const layer = project.shots.find(({ id }) => id === base.shotId)!
    .layers.find(({ id }) => id === base.layerId)!;
  if (!layer.shotMotion?.adaptiveBasis) throw new Error('Expected Clip v1');
  return {
    project,
    shotId: base.shotId,
    layerId: base.layerId,
    characterId: base.characterId,
    partIds: base.partIds,
    clipCenter: layer.shotMotion.adaptiveBasis!.fixedCharacterCenter,
  };
}

/** Freezes a Character Clip v1 on the fixture Layer. */
export function withClip(project: Project, shotId: string, layerId: string): Project {
  const clip = createCharacterPartAnimationClip(project, shotId, layerId);
  return ProjectSchema.parse({
    ...project,
    shots: project.shots.map((shot) => shot.id === shotId
      ? {
          ...shot,
          layers: shot.layers.map((layer) =>
            layer.id === layerId ? { ...layer, shotMotion: clip } : layer),
        }
      : shot),
  });
}
