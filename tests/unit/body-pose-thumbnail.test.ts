import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';
import { expect, it } from 'vitest';
import { CharacterBoneService, CharacterMotionService, resolveLayerVisualParts, saveCharacterBodyPose, type AdaptivePartsCharacter } from '../../src/domain';
import { createBodyPoseThumbnailScene, evaluateBodyPoseThumbnail } from '../../src/renderer/features/properties/bodyPoseThumbnailScene';
import { animationCoreFixture } from '../helpers/animationCoreFixture';
import { IDS } from './domain/testProject';

it('projects stored poses through the shared renderer in a clean character scene', () => {
  const fixture = animationCoreFixture();
  const partId = fixture.clip.adaptiveBasis!.parts[0]!.target.partId;
  const project = ['Stand', 'Point', 'Hands on hips'].reduce((current, name, index) => saveCharacterBodyPose(
    current, { shotId: IDS.shot, layerId: fixture.layerId, timeMs: index * 500 }, name, [partId],
  ), fixture.project);
  const character = project.characters.at(-1)! as AdaptivePartsCharacter;
  const shot = project.shots[0]!;
  const scene = createBodyPoseThumbnailScene(project, shot, fixture.layerId, character)!;
  expect(scene.shot.layers).toHaveLength(1);
  expect(scene.shot.timelineEvents).toEqual([]);
  expect(scene.shot.dialogues).toEqual([]);
  expect(scene.shot.backgroundLayerId).toBeNull();
  expect(scene.shot.layers[0]).toMatchObject({ x: 0, y: 0, scaleX: 1, flipX: false, source: { characterId: character.id } });
  const transformations = character.bodyPoses!.map((pose) => {
    const sample = evaluateBodyPoseThumbnail(scene, pose)!;
    const layer = sample.evaluated.layers[0]!;
    expect(layer.mouthOpen).toBeUndefined();
    return resolveLayerVisualParts(sample.project, sample.project.shots[0]!, layer).parts[0]!.imageTransform;
  });
  expect(new Set(transformations.map((entry) => JSON.stringify(entry))).size).toBe(3);

  const pose = character.bodyPoses![0]!;
  expect(evaluateBodyPoseThumbnail(scene, { ...pose, parts: [{ ...pose.parts[0]!, partId: IDS.character }] })).toBeNull();
  const edited = evaluateBodyPoseThumbnail(scene, { ...pose, parts: [
    { ...pose.parts[0]!, properties: { ...pose.parts[0]!.properties, 'transform.rotationDeg': 45 } },
  ] })!;
  expect(edited.evaluated.layers[0]!.animationValues).toContainEqual(expect.objectContaining({
    property: 'transform.rotationDeg', value: 45,
  }));
  expect(character.bodyPoses?.map(({ name }) => name)).toEqual(['Stand', 'Point', 'Hands on hips']);

  const movedShot = { ...shot, name: 'New shot name', layers: shot.layers.map((layer) => ({ ...layer, x: layer.x + 10 })) };
  expect(createBodyPoseThumbnailScene(project, movedShot, fixture.layerId, character)?.appearanceKey).toBe(scene.appearanceKey);
  const asset = scene.assets[0]!;
  const changed = { ...project, assets: project.assets.map((entry) =>
    entry.id === asset.id ? { ...entry, sha256: 'f'.repeat(64) } : entry) };
  expect(createBodyPoseThumbnailScene(changed, shot, fixture.layerId, character)?.appearanceKey).not.toBe(scene.appearanceKey);
});

it('shows a Bone-only pose and mixed pose with the same formal FK as actual pose application', () => {
  const { project: initial, characterId, shotId, layerId, partIds } = buildBoneFixture(2);
  const boneId = 'bc000000-0000-4000-8000-000000000001';
  const bound = withBones(initial, characterId, [{ id: boneId, name: '关节', parentBoneId: null,
    partId: partIds[0], restLocal: { x: 10, y: 20, rotationDeg: 0 } }]);
  const address = { shotId, layerId, timeMs: 500 };
  const posedBone = new CharacterBoneService().applyBonePose(bound, { ...address, boneId, autoKey: false },
    { 'transform.rotationDeg': 40 });
  const posedMixed = new CharacterMotionService().apply(posedBone,
    { ...address, partId: partIds[1]!, autoKey: false, editScope: 'instance' }, { 'transform.offsetX': 55 });
  const bones = saveCharacterBodyPose(posedMixed, { ...address, boneIds: [boneId] }, '骨骼', []);
  const mixed = saveCharacterBodyPose(bones, { ...address, boneIds: [boneId] }, '混合', [partIds[1]!]);
  const char = mixed.characters.find(({ id }) => id === characterId)! as AdaptivePartsCharacter;
  const shot = mixed.shots.find(({ id }) => id === shotId)!;
  const scene = createBodyPoseThumbnailScene(mixed, shot, layerId, char)!;
  for (const pose of char.bodyPoses ?? []) {
    const sample = evaluateBodyPoseThumbnail(scene, pose)!;
    const layer = sample.evaluated.layers[0]!;
    expect(layer.characterBonePose?.find((bone) => bone.boneId === boneId)?.values.rotationDeg).toBeCloseTo(40);
    const previewShot = sample.project.shots.find(({ id }) => id === shotId)!;
    const visual = resolveLayerVisualParts(sample.project, previewShot, layer).parts;
    expect(visual[0]?.imageTransform?.b).not.toBeCloseTo(0);
    expect(layer.animationValues?.some((value) => value.target.kind === 'character-part' &&
      value.target.partId === partIds[1] && value.property === 'transform.offsetX' && value.value === 55) ?? false)
      .toBe(pose.name === '混合');
  }
  expect(evaluateBodyPoseThumbnail(scene, { ...char.bodyPoses![0]!,
    bones: [{ boneId: IDS.character, pose: char.bodyPoses![0]!.bones![0]!.pose }],
  })).toBeNull();
  expect(mixed.shots.find(({ id }) => id === shotId)?.layers.find(({ id }) => id === layerId)?.characterBoneBasePose?.[boneId]?.rotationDeg).toBe(40);
});
