import { resolveCharacterPartVisualSource, type Character } from '../models/character';
import type { Layer, LayerCharacterAppearance } from '../models/layer';
import type { Project } from '../models/project';

/** Appearance projection only. Identity, controls, motions and authored IDs remain on the Character. */
export function resolveLayerCharacter(project: Pick<Project, 'characters'>, layer: Pick<Layer, 'source' | 'characterAppearance'>): Character | undefined {
  const source = layer.source;
  if (source.kind !== 'character') return;
  const character = project.characters.find(item => item.id === source.characterId);
  if (!character || character.mode === 'composite' || !layer.characterAppearance) return character;
  return projectCharacterAppearance(character, layer.characterAppearance);
}

export function projectCharacterAppearance(
  character: Exclude<Character, { mode: 'composite' }>, appearance: LayerCharacterAppearance,
): Exclude<Character, { mode: 'composite' }> {
  const expressions = appearance.expressionImages && character.expressions?.map(expression => {
    const assetId = appearance.expressionImages?.[expression.id];
    return assetId && !expression.visualSource ? { ...expression, assetId } : expression;
  });
  const mouthPoseSet = appearance.poseImages && character.mouthPoseSet && {
    ...character.mouthPoseSet,
    poses: character.mouthPoseSet.poses.map(pose => {
      const assetId = appearance.poseImages?.[pose.id];
      return assetId && pose.target.kind === 'face' && pose.source.kind === 'image'
        ? { ...pose, source: { kind: 'image' as const, assetId } } : pose;
    }),
  };
  const face = {
    ...(expressions ? { expressions } : {}),
    ...(mouthPoseSet ? { mouthPoseSet } : {}),
    ...(appearance.mouthOpenAssetId && !character.mouthOpenVisualSource ? { mouthOpenAssetId: appearance.mouthOpenAssetId } : {}),
  };
  if (character.mode === 'adaptive-parts') return {
    ...character, ...face,
    parts: character.parts.map(part => {
      const source = appearance.partImages?.[part.partId];
      if (!source || resolveCharacterPartVisualSource(part).kind !== 'image') return part;
      return { ...part, assetId: source.assetId, imageMapping: source.imageMapping,
        ...(part.visualSource ? { visualSource: source } : {}) };
    }),
  };
  return { ...character, ...face, expressions: expressions ?? character.expressions,
    ...(appearance.whole ? { baseAssetId: appearance.whole.assetId, singleImageFraming: appearance.whole.framing } : {}) };
}

export function* layerAppearanceAssetIds(appearance: LayerCharacterAppearance | undefined): Iterable<string> {
  if (!appearance) return;
  if (appearance.whole) yield appearance.whole.assetId;
  if (appearance.mouthOpenAssetId) yield appearance.mouthOpenAssetId;
  yield* Object.values(appearance.expressionImages ?? {});
  yield* Object.values(appearance.poseImages ?? {});
  for (const part of Object.values(appearance.partImages ?? {})) yield part.assetId;
}
