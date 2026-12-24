import { createHash } from 'node:crypto';
import { effectDriverTime, normalizeEffectCues } from '../../domain/models/effectCue';
import type { Asset, Project, Shot } from '../../domain';
import { collectExportPreparationMedia } from '../../domain/export-preparation';

export type FlatShotProof = { key: string; assets: Asset[] };

const SHA256_HEX = /^[a-f0-9]{64}$/u;

function verifiedShotImages(
  project: Project,
  shot: Shot,
  requireHexSha: boolean,
  maxAssets?: number,
): Extract<Asset, { kind: 'image' }>[] | undefined {
  const rawAssets = collectExportPreparationMedia({ ...project, shots: [shot] }, undefined, undefined, []).map(row => row.asset);
  if (!rawAssets.length || (maxAssets !== undefined && rawAssets.length > maxAssets)) return;
  const assets = rawAssets.filter((asset): asset is Extract<Asset, { kind: 'image' }> =>
    asset.kind === 'image' &&
    (asset.mimeType === 'image/png' || asset.mimeType === 'image/jpeg') &&
    (requireHexSha ? SHA256_HEX.test(asset.sha256 ?? '') : Boolean(asset.sha256)));
  if (assets.length !== rawAssets.length) return;
  const assetIds = new Set(assets.map(asset => asset.id));
  if (shot.layers.some(layer => layer.source.kind === 'asset' && !assetIds.has(layer.source.assetId))) return;
  return assets;
}

/**
 * Only a standalone ordinary still-image Shot is supported here. Retain every
 * input except other Shots and the Project update timestamp; nothing is inferred
 * from a revision number, an asset name or the absence of a visible movement.
 */
export function flatShotProof(project: Project, shot: Shot): FlatShotProof | undefined {
  if (project.activeEditorialSequenceId || shot.projectedCompositionId || shot.sharedSceneLink || shot.timelineEvents.length ||
      shot.dialogues.length || shot.audioClips.length || shot.effectCues?.length || shot.camera?.autoFraming ||
      (shot.camera && shot.camera.mode !== 'manual') || !shot.layers.length || shot.layers.length > 12 ||
      shot.layers.some(layer => layer.source.kind !== 'asset' || layer.parentLayerId || layer.parentKeys?.length ||
        layer.parentSpaceOffset || layer.parentAttachment || layer.pinWarp || layer.maskTargets ||
        layer.proceduralMotion || layer.effectStack || layer.visualEffects || layer.adjustment || layer.particleEmitter)) return;
  const assets = verifiedShotImages(project, shot, false, 12);
  if (!assets) return;
  const projected = { ...project, shots: [shot], updatedAt: undefined };
  return { key: createHash('sha256').update(JSON.stringify(projected)).digest('hex'), assets };
}

/** Motion is the only input allowed to differ. Hold the formal render model to
 * independent, unmasked still-image layers and exclude visual-clock consumers. */
export function flatMotionProof(project: Project, shot: Shot): FlatShotProof | undefined {
  if (shot.camera || shot.retainedBeyondDuration || shot.layers.some(layer =>
    layer.visualPlaceholder || layer.startTimeMs || layer.animationPlayback || layer.animationTimeLink ||
    layer.depthKeys?.length || layer.endEffectorLocks?.length || layer.controllerTracks?.length)) return;
  return flatShotProof(project, { ...shot, layers: shot.layers.map(layer => ({ ...layer, shotMotion: undefined })) });
}

/**
 * Accept effect cues only when every cue is settled at its live driver clock
 * with intact target references. Formal pose evaluation then captures every
 * visual follower (layers, events, parent keys, camera keys, dialogues) while
 * leaving unsettled or dangling cues on the conservative full-capture path.
 */
function hasVerifiedEffectCues(shot: Shot): boolean {
  const cues = shot.effectCues;
  if (!cues?.length) return true;
  const layerIds = new Set(shot.layers.map(layer => layer.id));
  const normalized = normalizeEffectCues(shot).effectCues;
  if (!normalized || normalized.length !== cues.length) return false;
  return cues.every((cue, i) =>
    normalized[i] === cue &&
    effectDriverTime(shot, cue.driver) === cue.lastDriverMs &&
    (!cue.sourceLayerId || layerIds.has(cue.sourceLayerId)) &&
    (!cue.anchorLayerId || layerIds.has(cue.anchorLayerId)));
}

/**
 * Reuse gate for editorial multi-shot cuts with composite/single-image characters,
 * control parents, manual/hybrid cameras, dialogues, discrete expression/flip
 * events, and settled effect cues. Does not relax `flatShotProof` or
 * `flatMotionProof`; callers must feed the returned image digests (and a
 * process-local font session) into `prepareRepeatFrame` with the real Shot
 * (including `audioClips`).
 */
export function editorialShotPoseProof(project: Project, shot: Shot): FlatShotProof | undefined {
  if (shot.sharedSceneLink || shot.projectedCompositionId || shot.retainedBeyondDuration ||
      !hasVerifiedEffectCues(shot) || shot.camera?.autoFraming ||
      (shot.camera && shot.camera.mode !== 'manual' && shot.camera.mode !== 'hybrid') ||
      !shot.layers.length) return;
  // collectExportPreparationMedia omits skin mouthOpen overrides and silent
  // audioDurationMode talking-animation frames; stay conservative in those cases.
  if (shot.dialogues.some(dialogue => !dialogue.audioClipId && Boolean(dialogue.audioDurationMode) && !dialogue.autoSpeechDisabled)) return;
  const charactersById = new Map(project.characters.map(character => [character.id, character]));
  if (shot.layers.some(layer => {
    if (layer.visualPlaceholder || layer.pinWarp || layer.visualEffects || layer.maskTargets?.length ||
        layer.effectStack?.length || layer.adjustment || layer.particleEmitter ||
        layer.proceduralMotion?.some(controller => controller.enabled)) return true;
    const { source } = layer;
    if (source.kind === 'asset' || source.kind === 'control') return false;
    if (source.kind !== 'character') return true;
    const character = charactersById.get(source.characterId);
    return !character || character.mode === 'adaptive-parts' || Boolean('skins' in character && character.skins?.length);
  })) return;
  const assets = verifiedShotImages(project, shot, true);
  if (!assets) return;
  const key = createHash('sha256').update(JSON.stringify([
    project.width,
    project.height,
    shot.backgroundLayerId,
    assets.map(asset => [asset.id, asset.sha256, asset.width, asset.height, asset.mimeType]),
  ])).digest('hex');
  return { key, assets };
}

/** The formal renderer composites adaptive Parts into a raster before the
 * owner transform. Admit only rigid bitmap Parts with verified native sources;
 * prop/parent splits, animated graphics, meshes and dynamic source overrides
 * cannot share this proof. Named rigid bitmap skins remain catalog inputs. */
function rigidAdaptiveObservationProof(project: Project, shot: Shot): FlatShotProof | undefined {
  if (shot.sharedSceneLink || shot.projectedCompositionId || shot.retainedBeyondDuration ||
      shot.camera || shot.layers.some(layer => layer.parentLayerId || layer.parentKeys?.length ||
        layer.parentSpaceOffset || layer.parentAttachment || layer.visualPlaceholder || layer.pinWarp ||
        layer.maskTargets !== undefined || layer.visualEffects || layer.effectStack?.length || layer.adjustment ||
        layer.particleEmitter || layer.characterPartOverrides || layer.characterAppearance?.rig ||
        layer.characterAppearance?.rigless || layer.endEffectorLocks?.length)) return;
  const assets = verifiedShotImages(project, shot, true, 12);
  if (!assets) return;
  const imageIds = new Set(assets.map(asset => asset.id));
  let adaptive = false;
  for (const layer of shot.layers) {
    const source = layer.source;
    if (source.kind === 'asset' || source.kind === 'control') continue;
    if (source.kind !== 'character' || layer.id === shot.backgroundLayerId) return;
    const character = project.characters.find(row => row.id === source.characterId);
    if (character?.mode !== 'adaptive-parts' || !character.parts.length || character.bitmapSkins?.length ||
        character.vectorSkins?.length || character.riglessAppearance || character.borrowedRig || character.faceBinding ||
        character.mouthOpenVisualSource || character.talkingAnimationId || character.mouthPoseSet ||
        character.expressions?.length || (character.bones?.length ?? 0) > 32) return;
    adaptive = true;
    // Explicit URLs must cover every possible rigid bitmap, including the
    // native clip's frozen basis and selected named/instance skin art.
    if (character.parts.some(part => !part.assetId || !imageIds.has(part.assetId) ||
          (part.visualSource && part.visualSource.kind !== 'image')) ||
        layer.shotMotion?.adaptiveBasis?.parts.some(part => part.visualSource.kind !== 'image' ||
          !imageIds.has(part.visualSource.assetId))) return;
    const appearance = layer.characterAppearance;
    if (appearance?.whole || appearance?.mouthOpenAssetId || appearance?.expressionImages || appearance?.poseImages ||
        Object.values(appearance?.partImages ?? {}).some(part => !imageIds.has(part.assetId))) return;
    if (character.skins?.some(skin => skin.whole || skin.mouthOpenAssetId || skin.expressionImages || skin.poseImages ||
        Object.values(skin.partImages ?? {}).some(part => !imageIds.has(part.assetId)))) return;
  }
  return adaptive ? { assets, key: '' } : undefined;
}

/** Broader standalone observation scope: the same conservative formal bitmap
 * pose proof used by editorial review, but hold all non-motion inputs (including
 * the complete character catalog and parent/attachment dependencies) fixed.
 * Never expand the older flat-export contract. Captions, audio, unsupported
 * media and complex effects remain on the ordinary capture path. */
function compositeObservationProof(project: Project, shot: Shot, motion: boolean): FlatShotProof | undefined {
  if (project.activeEditorialSequenceId || shot.dialogues.length || shot.audioClips.length ||
      shot.effectCues?.length || shot.timelineEvents.some(event => event.type !== 'expression') || shot.layers.length > 24 ||
      shot.layers.some(layer => layer.animationTimeLink || layer.animationPlayback || layer.proceduralMotion?.length)) return;
  for (const layer of shot.layers) {
    if (layer.source.kind !== 'character') continue;
    const characterId = layer.source.characterId;
    const character = project.characters.find(row => row.id === characterId);
    // Never let a full-lane match bypass the Graphic/animation fallback.
    if (!character || character.talkingAnimationId ||
        character.mouthOpenVisualSource || character.mouthPoseSet ||
        character.expressions?.some(expression => expression.visualSource)) return;
  }
  const editorial = editorialShotPoseProof(project, shot);
  const proof = editorial ?? rigidAdaptiveObservationProof(project, shot);
  if (!proof || proof.assets.length > 12) return;
  const retainedShot = motion ? { ...shot, layers: shot.layers.map(layer => ({ ...layer, shotMotion: undefined })) } : shot;
  const projected = { ...project, shots: [retainedShot], updatedAt: undefined };
  return { assets: proof.assets, key: 'native-observation:' + (editorial ? '' : 'adaptive:') + createHash('sha256').update(JSON.stringify(projected)).digest('hex') };
}

export function observationMotionProof(project: Project, shot: Shot) {
  return flatMotionProof(project, shot) ?? compositeObservationProof(project, shot, true);
}

export function observationShotProof(project: Project, shot: Shot) {
  return flatShotProof(project, shot) ?? compositeObservationProof(project, shot, false);
}

/**
 * Distinguishes native shot subtitles (`undefined`), explicit empty overrides
 * (`[]` or inter-cue gaps), and active sequence captions so reuse never
 * equates `[]` with `undefined` or leaks native shot subtitles across lanes.
 */
export function editorialCaptionReuseKey(
  captions: readonly { id: string; text: string; anchorY?: number; style: unknown }[] | undefined,
  fontSession: string,
): string {
  if (captions === undefined) return 'native';
  if (captions.length === 0) return 'override-empty';
  return JSON.stringify(['override', fontSession, captions.map(cue => [cue.id, cue.text, cue.anchorY, cue.style])]);
}
