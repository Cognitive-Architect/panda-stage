import {
  captureCharacterPartAnimationBasis, characterFaceAndMouthPartIds, evaluateShotAtTime,
  planCharacterBodyPose, resolveLayerVisualParts,
  type AdaptivePartsCharacter, type CharacterBodyPose,
  type ImageAsset, type Layer, type Project, type Shot,
} from '../../../domain';

export function createBodyPoseThumbnailScene(project: Project, shot: Shot, layerId: string, character: AdaptivePartsCharacter) {
  try {
    const layer: Layer = {
      id: layerId, name: character.name, source: { kind: 'character', characterId: character.id },
      anchor: 'center', x: 0, y: 0, scaleX: 1, scaleY: 1, flipX: false,
      rotationDeg: 0, opacity: 1, locked: false, visible: true, zIndex: 0,
      shotMotion: captureCharacterPartAnimationBasis(project, character, layerId),
    };
    const isolated: Shot = { ...shot, layers: [layer], timelineEvents: [], dialogues: [], audioClips: [], backgroundLayerId: null, camera: undefined };
    const evaluated = evaluateShotAtTime(isolated, 0, project);
    const visual = resolveLayerVisualParts(project, isolated, evaluated.layers[0]!, 0, undefined, { collectCandidates: false });
    const requiredIds = new Set([
      ...visual.resources.required.map(({ assetId }) => assetId),
      ...visual.parts.flatMap(({ assetId }) => assetId ? [assetId] : []),
    ]);
    const assets = project.assets.filter((asset): asset is ImageAsset => asset.kind === 'image' && requiredIds.has(asset.id));
    if (!visual.parts.length || assets.length !== requiredIds.size) return null;

    const expression = character.expressions?.find(({ id }) => id === character.defaultExpressionId);
    const appearanceKey = JSON.stringify([
      shot.id, layerId, character.id, layer.shotMotion, character.bones, character.vectorSkins, character.faceBinding, expression, visual.parts,
      assets.map(({ id, sha256, width, height }) => [id, sha256, width, height]),
      [...characterFaceAndMouthPartIds(character)].sort(),
    ]);
    return { project, shot: isolated, character, assets, bounds: visual.combinedLocalBounds, appearanceKey };
  } catch {
    return null;
  }
}

export type BodyPoseThumbnailScene = NonNullable<ReturnType<typeof createBodyPoseThumbnailScene>>;

export function evaluateBodyPoseThumbnail(scene: BodyPoseThumbnailScene, pose: CharacterBodyPose) {
  const layer = scene.shot.layers[0]!;
  const originalPoses = scene.character.bodyPoses ?? [];
  const isolatedProject: Project = {
    ...scene.project,
    shots: scene.project.shots.map((entry) => entry.id === scene.shot.id ? scene.shot : entry),
    characters: scene.project.characters.map((entry) => entry.id === scene.character.id && entry.mode === 'adaptive-parts'
      ? { ...entry, bodyPoses: [...originalPoses.filter(({ id }) => id !== pose.id), pose] }
      : entry),
  };
  try {
    // The gallery uses the same scope/pivot/Bone planner as committed pose
    // application, but only on its isolated neutral scene and at frame zero.
    const plan = planCharacterBodyPose(isolatedProject, {
      shotId: scene.shot.id, layerId: layer.id, timeMs: 0, autoKey: true,
    }, pose.id);
    if (plan.missingPartIds.length || plan.missingBoneIds.length || plan.actionPartIds.length || plan.unrepresentablePartIds?.length) return null;
    const shot = plan.project.shots.find(({ id }) => id === scene.shot.id)!;
    return { project: plan.project, evaluated: evaluateShotAtTime(shot, 0, plan.project) };
  } catch {
    return null;
  }
}
