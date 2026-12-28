import { isBundledGenesisFace } from '../services/genesis-face-art';
import { findAssetById, findCharacterById } from './projectCollectionIndex';
import { resolveCharacterPartVisualSource, type Character, type CharacterFaceSource, type AdaptivePartsCharacter, type CharacterSkin, type RiglessCharacterAppearance, type BorrowedRig } from '../models/character';
import type { Layer, LayerCharacterAppearance } from '../models/layer';
import type { Project } from '../models/project';
import type { TimelineEvent } from '../models/timeline-event';

/**
 * Q70/Q75/Q77: Resolves the effective named skinId at `timeMs` along the exact priority chain:
 * timeline `character-skin` switch event -> instance `layer.characterAppearance.skinId` -> character `defaultSkinId`.
 */
export function resolveActiveSkinIdAtTime(
  character: Character | undefined,
  layer: Pick<Layer, 'id' | 'characterAppearance'>,
  timelineEvents: readonly TimelineEvent[],
  timeMs: number,
): string | null {
  if (!character || character.mode === 'composite') return null;
  const skinEvents = timelineEvents
    .filter(
      (event): event is Extract<TimelineEvent, { type: 'character-skin' }> =>
        event.type === 'character-skin' && event.layerId === layer.id && event.startMs <= timeMs,
    )
    .sort((a, b) => a.startMs - b.startMs);
  if (skinEvents.length > 0) {
    const latest = skinEvents[skinEvents.length - 1]!;
    return latest.skinId !== null ? latest.skinId : (character.defaultSkinId ?? null);
  }
  if (layer.characterAppearance?.skinId !== undefined) {
    return layer.characterAppearance.skinId;
  }
  return character.defaultSkinId ?? null;
}

function skinToAppearance(skin: CharacterSkin): LayerCharacterAppearance {
  return {
    ...(skin.whole ? { whole: skin.whole } : {}),
    ...(skin.partImages ? { partImages: skin.partImages } : {}),
    ...(skin.expressionImages ? { expressionImages: skin.expressionImages } : {}),
    ...(skin.poseImages ? { poseImages: skin.poseImages } : {}),
    ...(skin.mouthOpenAssetId ? { mouthOpenAssetId: skin.mouthOpenAssetId } : {}),
  };
}

export function activeRiglessAppearance(character: Character | undefined, layer: Pick<Layer, 'characterAppearance'>) {
  if (character?.mode !== 'adaptive-parts') return undefined;
  const scoped = layer.characterAppearance?.rigless;
  return scoped === false ? undefined : scoped ?? character.riglessAppearance;
}

export function effectiveRigGeometry(character: AdaptivePartsCharacter, layer: Pick<Layer, 'characterAppearance'>): BorrowedRig | undefined {
  const scope = layer.characterAppearance?.rig;
  return scope === false ? undefined : scope ?? character.borrowedRig;
}

export function resolveEffectiveRig(character: AdaptivePartsCharacter, layer: Pick<Layer, 'characterAppearance'>): AdaptivePartsCharacter {
  const rig = effectiveRigGeometry(character, layer);
  if (!rig) return character;
  const { supplementVisibility, ...geometry } = rig;
  // A supplement retains the exact canonical geometry and controls of every
  // original Part/Bone; unlike a replacement donor, it does not invalidate them.
  if (supplementVisibility && character.parts.every(part => {
    const mapped = rig.parts.find(row => row.partId === part.partId);
    return mapped && JSON.stringify({ ...mapped, visible: part.visible }) === JSON.stringify(part);
  }) && (character.bones ?? []).every(bone =>
    rig.bones?.some(row => row.id === bone.id && JSON.stringify(row) === JSON.stringify(bone)))) {
    return { ...character, ...geometry, borrowedRig: rig };
  }
  const partIds = new Set(rig.parts.map(({ partId }) => partId));
  const canFace = character.faceBinding && partIds.has(character.faceBinding.targetPartId);
  return { ...character, ...geometry, borrowedRig: rig, vectorSkins: undefined, armChain: undefined, armChains: undefined,
    headMotionBinding: undefined,
    faceBinding: canFace ? { ...character.faceBinding!, replacePartIds: character.faceBinding!.replacePartIds.filter(id => partIds.has(id)) } : undefined,
    actions: character.actions?.filter(action => !('kind' in action) || action.tracks.every(track => partIds.has(track.partId))),
  };
}

/** Rigless view keeps every formal slot ID so authored expression and mouth events
 * continue to resolve. Illustrations drawn for a head are not shown as the body. */
function riglessProjection(character: AdaptivePartsCharacter, art: RiglessCharacterAppearance): Character {
  const base = { id: character.id, name: character.name, defaultVoiceProfileId: character.defaultVoiceProfileId,
    defaultScale: character.defaultScale, defaultFlipX: character.defaultFlipX };
  const expressionId = character.defaultExpressionId ?? character.expressions?.[0]?.id ?? character.id;
  const expressions = character.expressions?.length
    ? character.expressions.map(({ id, name }) => ({ id, name, assetId: art.assetId }))
    : [{ id: expressionId, name: '默认', assetId: art.assetId }];
  const mouthPoseSet = character.mouthPoseSet && { ...character.mouthPoseSet, poses: character.mouthPoseSet.poses.map(pose => ({
    ...pose, source: { kind: 'image' as const, assetId: art.assetId }, target: { kind: 'face' as const },
  })) };
  return { ...base, mode: 'single-image', baseAssetId: art.assetId, defaultExpressionId: expressionId,
    expressions, singleImageFraming: art.framing, ...(mouthPoseSet ? { mouthPoseSet } : {}),
    ...(character.mouthOpenAssetId || character.mouthOpenVisualSource ? { mouthOpenAssetId: art.assetId } : {}),
  };
}

export function singleImageArtTransform(
  character: Extract<Character, { mode: 'single-image' }>, visualSource: CharacterFaceSource,
  asset: { width: number; height: number },
) {
  const framing = character.singleImageFraming;
  const defaultArt = visualSource.kind === 'image' && visualSource.assetId === character.baseAssetId;
  // Fitting is specific to the new default Art. Deliberate whole-character
  // adjustments stay active through expressions, mouth poses and speaking.
  const widthFit = framing ? framing.width / asset.width : 1;
  const heightFit = framing ? framing.height / asset.height : 1;
  const fit = !framing || !defaultArt || framing.fit === 'native' ? 1
    : framing.fit === 'height' ? heightFit
      : framing.fit === 'width' ? widthFit : Math.min(widthFit, heightFit);
  const factor = fit * (framing?.scale ?? 1);
  return {
    offsetX: framing?.offsetX ?? 0, offsetY: framing?.offsetY ?? 0,
    scaleX: factor, scaleY: factor, rotationDeg: 0, flipX: false,
  };
}

/** Appearance projection only. Identity, controls, motions and authored IDs remain on the Character. */
export function resolveLayerCharacter(
  project: Pick<Project, 'characters'> & Partial<Pick<Project, 'assets'>>,
  layer: Pick<Layer, 'source' | 'characterAppearance'>,
  activeSkinIdOverride?: string | null,
): Character | undefined {
  const source = layer.source;
  if (source.kind !== 'character') return;
  let character = findCharacterById(project.characters, source.characterId);
  if (character?.mode === 'adaptive-parts') {
    const rigless = activeRiglessAppearance(character, layer);
    if (rigless) return riglessProjection(character, rigless);
    const applied = resolveEffectiveRig(character, layer);
    const geometry = effectiveRigGeometry(character, layer);
    const head = geometry && !geometry.supplementVisibility ? applied.parts.find(part => part.partId === applied.faceBinding?.targetPartId) : undefined;
    const visual = head && (layer.characterAppearance?.partImages?.[head.partId] ?? resolveCharacterPartVisualSource(head));
    if (visual?.kind === 'image' && project.assets) {
      const assets = project.assets;
      const replace = (id: string | undefined) => {
        const asset = findAssetById(assets, id);
        return asset?.kind === 'image' && isBundledGenesisFace(asset, 'rig');
      };
      character = { ...applied,
        expressions: applied.expressions?.map(entry => !entry.visualSource && replace(entry.assetId) ? { ...entry, assetId: visual.assetId } : entry),
        mouthOpenAssetId: !applied.mouthOpenVisualSource && replace(applied.mouthOpenAssetId) ? visual.assetId : applied.mouthOpenAssetId,
        mouthPoseSet: applied.mouthPoseSet && { ...applied.mouthPoseSet, poses: applied.mouthPoseSet.poses.map(pose =>
          pose.source.kind === 'image' && replace(pose.source.assetId) ? { ...pose, source: { kind: 'image', assetId: visual.assetId } } : pose) },
      };
    } else character = applied;
  }
  if (!character || character.mode === 'composite') return character;

  // Q70/Q75/Q77: Apply active named skin first, then explicit per-instance overrides on top.
  const effectiveSkinId =
    activeSkinIdOverride !== undefined
      ? activeSkinIdOverride
      : layer.characterAppearance?.skinId !== undefined
        ? layer.characterAppearance.skinId
        : (character.defaultSkinId ?? null);
  let projected: Exclude<Character, { mode: 'composite' }> = character;
  if (effectiveSkinId) {
    const skin = character.skins?.find((entry) => entry.id === effectiveSkinId);
    if (skin) {
      projected = projectCharacterAppearance(projected, skinToAppearance(skin));
    }
  }
  if (!layer.characterAppearance) return projected;
  return projectCharacterAppearance(projected, layer.characterAppearance);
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
  if (appearance.rigless) yield appearance.rigless.assetId;
  if (appearance.rig) for (const part of appearance.rig.parts) {
    const source = resolveCharacterPartVisualSource(part);
    if (source.kind === 'image') yield source.assetId;
  }
  if (appearance.mouthOpenAssetId) yield appearance.mouthOpenAssetId;
  yield* Object.values(appearance.expressionImages ?? {});
  yield* Object.values(appearance.poseImages ?? {});
  for (const part of Object.values(appearance.partImages ?? {})) yield part.assetId;
}

export function remapBorrowedRigAssets(rig: BorrowedRig, remap: (id: string) => string): BorrowedRig {
  return { ...rig, parts: rig.parts.map(part => {
    const visual = resolveCharacterPartVisualSource(part);
    if (visual.kind !== 'image') return part;
    const assetId = remap(visual.assetId);
    return { ...part, assetId, ...(part.visualSource ? { visualSource: { ...visual, assetId } } : {}) };
  }) };
}
