import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CharacterService, ProjectSchema, ShotService } from '../../src/domain';
import { adaptiveCharacterOf, buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';

const pose = { offsetX: 12, offsetY: -4, rotationDeg: 26, scaleX: 1.2, scaleY: 0.8 };

function fixture() {
  const base = buildBoneFixture();
  const boneId = randomUUID();
  const foreignBoneId = randomUUID();
  const bones = [{ id: boneId, parentBoneId: null, restLocal: { x: 0, y: 0, rotationDeg: 0 } }];
  const rigged = withBones(base.project, base.characterId, bones);
  const character = adaptiveCharacterOf(rigged, base.characterId);
  const next = new CharacterService().createAdaptiveParts(rigged, {
    name: 'Other rig',
    parts: character.parts,
  });
  const otherId = next.characters.at(-1)!.id;
  const project = withBones(next, otherId, [{ ...bones[0]!, id: foreignBoneId }]);
  const shotIndex = project.shots.findIndex(({ id }) => id === base.shotId);
  const layerIndex = project.shots[shotIndex]!.layers.findIndex(({ id }) => id === base.layerId);
  return { ...base, project, boneId, foreignBoneId, shotIndex, layerIndex };
}

describe('V56 Bone pose references', () => {
  it('rejects a Bone base belonging to a different Character in a live Layer', () => {
    const { project, foreignBoneId, shotIndex, layerIndex } = fixture();
    project.shots[shotIndex]!.layers[layerIndex]!.characterBoneBasePose = { [foreignBoneId]: pose };
    const result = ProjectSchema.safeParse(project);
    expect(result.error?.issues).toContainEqual(expect.objectContaining({
      path: ['shots', shotIndex, 'layers', layerIndex, 'characterBoneBasePose', foreignBoneId],
    }));
  });

  it('rejects a foreign Bone in a saved template, and a foreign Bone in a Character pose preset', () => {
    const { project, characterId, shotId, boneId, foreignBoneId, shotIndex, layerIndex } = fixture();
    project.shots[shotIndex]!.layers[layerIndex]!.characterBoneBasePose = { [boneId]: pose };
    const saved = new ShotService().saveShotTemplate(project, shotId, { name: 'Bone pose' });
    const template = saved.shotTemplates![0]!.snapshot;
    const templateIndex = template.layers.findIndex(({ characterBoneBasePose }) => characterBoneBasePose);
    template.layers[templateIndex]!.characterBoneBasePose = { [foreignBoneId]: pose };
    const characterIndex = saved.characters.findIndex(({ id }) => id === characterId);
    const character = adaptiveCharacterOf(saved, characterId);
    character.bodyPoses = [{ id: randomUUID(), name: 'Foreign', parts: [], bones: [{ boneId: foreignBoneId, pose }] }];
    const result = ProjectSchema.safeParse(saved);
    expect(result.error?.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: ['shotTemplates', 0, 'snapshot', 'layers', templateIndex, 'characterBoneBasePose', foreignBoneId] }),
      expect.objectContaining({ path: ['characters', characterIndex, 'bodyPoses', 0, 'bones', 0, 'boneId'] }),
    ]));
  });
});
