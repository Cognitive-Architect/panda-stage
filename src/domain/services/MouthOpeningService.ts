import type { ImageAsset, MouthPoseSource, Project } from '../models';
import { isWholeFaceMouthSource, resolveCharacterFaceSourceOrNull } from '../selectors/characterFaceSource';
import { findAssetById } from '../selectors/projectCollectionIndex';
import { CharacterService } from './CharacterService';
import { readImageSourceEvidence } from './PartSourceEvidenceService';
import { adoptLocalMouthPose, localMouthPoseChoices, type LocalMouthPoseChoice } from './LocalMouthPoseService';

type Opening = LocalMouthPoseChoice | {
  kind: 'own' | 'compatible' | 'supplement';
  label: string;
  source: MouthPoseSource;
  poseId?: string;
};

const sourceKey = (source: MouthPoseSource) => source.kind === 'image' ? source.assetId
  : JSON.stringify([source.animationId, source.firstFrame, source.internalTimeMs ?? 0]);

// Reuse the library's existing author keywords. Unknown or contradictory
// direction is left to the manual picker, never inferred from a pale background.
function profile(asset: ImageAsset) {
  const tags = asset.keywords.map(k => k.normalize('NFKC').toLowerCase().trim());
  const unique = (pattern: RegExp) => {
    const values = new Set(tags.flatMap(tag => tag.match(pattern)?.[1]?.trim() || []));
    return values.size === 1 ? [...values][0] : undefined;
  };
  const style = unique(/^(?:画风|风格|style)\s*:\s*(.+)$/u);
  const direction = unique(/^(?:(?:朝向|方向|direction)\s*:\s*)?(左|右|正面|正脸|左侧|右侧|左侧脸|右侧脸|left|right|front)$/u);
  const facing = direction?.replace(/^(左|右)侧脸?$/u, '$1').replace('正脸', '正面');
  return { style, facing, opening: tags.some(tag => /^(?:张嘴|开口|张口|open-mouth)$/u.test(tag)) };
}

/** Only an explicit choice can add artwork to this actor. The ordered list
 * is not a new playback dependency on other actors or on a remote service. */
export function mouthOpeningChoices(project: Project, characterId: string): Opening[] {
  const actor = project.characters.find(item => item.id === characterId);
  const set = actor?.mouthPoseSet;
  const rest = set?.poses.find(p => p.id === set.restPoseId);
  if (actor?.mode !== 'adaptive-parts' || !actor.faceBinding?.keepBase ||
      set?.driveMode !== 'mouth-poses' || rest?.target.kind !== 'mouth') return [];
  const partId = rest.target.partId;
  if (actor.faceBinding?.targetPartId === partId) return [];
  const result: Opening[] = [];
  const seen = new Set([sourceKey(rest.source)]);
  const current = set.poses.find(p => p.id === set.analyzerMapping.open);
  if (current?.target.kind === 'mouth' && current.target.partId === partId) seen.add(sourceKey(current.source));
  const receipts = project.supplementPlacements ?? [];
  const supplements = new Set([
    ...receipts.flatMap(row => row.slots.map(slot => slot.assetId)),
    ...(project.supplementArtwork ?? []).map(artwork => artwork.assetId),
  ]);
  function offer(option: Exclude<Opening, LocalMouthPoseChoice>) {
    const key = sourceKey(option.source);
    if (seen.has(key) || project.characters.some(owner => isWholeFaceMouthSource(owner, option.source))) return;
    const face = resolveCharacterFaceSourceOrNull(project, option.source);
    if (!face) return;
    const ids = face.flaGraphic?.resourceAssetIds ?? (face.assetId ? [face.assetId] : []);
    for (const id of ids) {
      const asset = findAssetById(project.assets, id);
      if (asset?.kind !== 'image' || (option.kind !== 'supplement' && supplements.has(asset.id))) return;
      const permission = readImageSourceEvidence(project, asset.id, 'project-use').status;
      if (permission === 'restricted' || (option.kind === 'supplement' && permission !== 'allowed')) return;
    }
    seen.add(key);
    result.push(option);
  }
  const { wide, round, closed } = set.analyzerMapping;
  for (const pose of set.poses) {
    if (pose.target.kind !== 'mouth' || pose.target.partId !== partId || pose.id === closed) continue;
    if (pose.id === wide || pose.id === round || /^(?:张嘴|张口|开口|咧嘴|圆嘴|open|wide|round)$/iu.test(pose.name)) {
      offer({ kind: 'own', label: pose.name, source: pose.source, poseId: pose.id });
    }
  }
  if (set.poses.length >= 64) return result;
  const original = rest.source.kind === 'image' ? findAssetById(project.assets, rest.source.assetId) : undefined;
  const base = original?.kind === 'image' ? profile(original) : undefined;
  if (base?.style && base.facing) {
    for (const asset of project.assets) {
      if (asset.kind !== 'image' || !asset.keywords.length || asset.flaGraphicFrame) continue;
      const candidate = profile(asset);
      if (candidate.opening && candidate.style === base.style && candidate.facing === base.facing) {
        offer({ kind: 'compatible', label: asset.name, source: { kind: 'image', assetId: asset.id } });
      }
    }
  }
  result.push(...localMouthPoseChoices(project, characterId, partId));
  // Only adopted #2567 part placements, still on the approved asset
  // version, qualify. Never use a pending trial, a prop or a withdrawn patch.
  for (const receipt of receipts) {
    if (receipt.withdrawn || receipt.characterId !== characterId || !receipt.sources.some(({ applied, candidate }) =>
      candidate.origin !== 'simulation' && applied.target.kind === 'part' &&
      applied.target.characterId === characterId && applied.target.partId === partId)) continue;
    for (const slot of receipt.slots) {
      if (slot.partId !== partId) continue;
      const asset = findAssetById(project.assets, slot.assetId);
      if (asset?.kind === 'image' && asset.sha256 === slot.sha256) {
        offer({ kind: 'supplement', label: asset.name, source: { kind: 'image', assetId: asset.id } });
      }
    }
  }
  return result;
}

export function adoptMouthOpening(project: Project, characterId: string, selected: Opening): Project {
  const actor = project.characters.find(item => item.id === characterId);
  const set = actor?.mouthPoseSet;
  const target = set?.poses.find(p => p.id === set.restPoseId)?.target;
  if (actor?.mode !== 'adaptive-parts' || !actor.faceBinding?.keepBase ||
      set?.driveMode !== 'mouth-poses' || target?.kind !== 'mouth' ||
      target.partId === actor.faceBinding.targetPartId) throw new Error('请重新选择嘴部件。');
  if ('key' in selected) return adoptLocalMouthPose(project, characterId, target.partId, selected);
  const choice = mouthOpeningChoices(project, characterId).find(option =>
    'source' in option && option.kind === selected.kind && sourceKey(option.source) === sourceKey(selected.source));
  if (!choice || !('source' in choice)) throw new Error('嘴型或许可已变化，请重新选择。');
  const open = choice.poseId ?? crypto.randomUUID();
  const poses = choice.poseId ? set.poses : [...set.poses, { target, id: open, name: '张嘴', source: choice.source }];
  return new CharacterService().setMouthPoseSet(project, characterId, {
    ...set, poses, analyzerMapping: { ...set.analyzerMapping, open },
  });
}
