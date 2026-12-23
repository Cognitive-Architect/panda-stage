import { AdaptivePartsCharacterSchema, resolveCharacterPartVisualSource, type CharacterBone } from '../models/character';
import type { Project } from '../models/project';
import { resolveCharacterPartAttachmentAtTime, resolveCharacterPartInstanceBaseSource } from '../character-part-instance';
import { resolveCharacterPartInstanceVisualSelection } from '../character-part-instance-deformation';
import { activeRiglessAppearance, effectiveRigGeometry } from '../selectors/layerCharacterAppearance';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { TrialPartSelectionSchema, type TrialPartSelection } from '../../shared/resource-library-api';

const equal = (a: unknown, b: unknown) => stableReceiptJson(a) === stableReceiptJson(b);

/** Promote just selected, compatible trial artwork and its joint chain into a
 * portable CHARACTER definition. Never write the live or saved occurrence. */
export function selectLibraryTrialParts(project: Project, characterId: string, rawSelection: TrialPartSelection) {
  const selection = TrialPartSelectionSchema.parse(rawSelection);
  const character = project.characters.find(row => row.id === characterId);
  const shot = project.shots.find(row => row.id === selection.shotId);
  const layer = shot?.layers.find(row => row.id === selection.layerId);
  if (character?.mode !== 'adaptive-parts' || !shot || !layer || layer.source.kind !== 'character' ||
      layer.source.characterId !== characterId || selection.frameMs >= shot.durationMs || shot.sharedSceneLink ||
      activeRiglessAppearance(character, layer) || character.borrowedRig) throw Error('请选择真实的单个骨骼试装和镜头内帧。');
  const rig = effectiveRigGeometry(character, layer);
  if (!rig?.supplementVisibility || !equal(rig.sourceRootTransform, character.sourceRootTransform))
    throw Error('该实例没有可选件的补件试装。');
  const originals = new Map(character.parts.map(part => [part.partId, part]));
  const originalBones = new Map((character.bones ?? []).map(bone => [bone.id, bone]));
  if (!character.parts.every(part => rig.parts.some(candidate => candidate.partId === part.partId &&
      equal({ ...candidate, visible: part.visible }, part))) ||
      ![...originalBones].every(([id, bone]) => rig.bones?.some(candidate => candidate.id === id && equal(candidate, bone))))
    throw Error('原角色装配已经变化，请先重新试装。');
  const selected = new Set(selection.partIds), hidden = new Set(selection.hidePartIds);
  if (selection.hidePartIds.some(id => !originals.has(id) || !Object.hasOwn(rig.supplementVisibility!, id)))
    throw Error('只能选择试装时明确隐藏的原部件。');
  if (selection.partIds.some(id => originals.has(id) || !rig.parts.some(part => part.partId === id)))
    throw Error('请选择试装新增的部件。');
  const boneMap = new Map((rig.bones ?? []).map(bone => [bone.id, bone]));
  const additions = new Map<string, CharacterBone>();
  const addedParts = [], rows = [];
  const collect = (boneId: string, chain: string[]) => {
    const bone = boneMap.get(boneId);
    if (!bone || chain.includes(boneId)) throw Error('试装骨骼连接不完整。');
    chain.push(boneId);
    if (bone.parentBoneId) collect(bone.parentBoneId, chain);
    if (originalBones.has(boneId)) return;
    if (bone.partId && !selected.has(bone.partId) && !originals.has(bone.partId))
      throw Error('请同时选中依赖的上游部件，再发布。');
    additions.set(boneId, bone);
  };
  for (const part of rig.parts.filter(row => selected.has(row.partId))) {
    const bone = [...boneMap.values()].find(row => row.partId === part.partId);
    if (!bone) throw Error('试装部件缺少正式骨骼。');
    const chain: string[] = [];
    collect(bone.id, chain);
    const base = resolveCharacterPartVisualSource(part);
    const event = resolveCharacterPartAttachmentAtTime(shot.timelineEvents, layer.id, part.partId, selection.frameMs);
    const visual = resolveCharacterPartInstanceVisualSelection(project, layer, { ...character, ...rig }, part.partId, event);
    if (layer.characterAppearance?.partImages?.[part.partId] || visual.deformationIssue ||
        !equal(resolveCharacterPartInstanceBaseSource(layer, { ...character, ...rig }, part.partId), base) ||
        (event?.attachment.kind === 'source' && visual.origin !== 'event') ||
        (event?.attachment.kind !== 'source' && layer.characterPartOverrides?.[part.partId]?.visual && visual.origin !== 'instance-base'))
      throw Error('当前选件画稿或对齐未能核验，请先恢复可用的正式试装画稿。');
    const source = visual.visual?.source ?? base;
    if (base.kind !== 'image' || source.kind !== 'image' || !equal(base.imageMapping, source.imageMapping) ||
        (visual.visual && !equal(visual.visual.alignment, { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 })))
      throw Error('仅发布原注册空间一致的栅格手势，其他对齐请先整理为正式部件。');
    const asset = project.assets.find(row => row.id === source.assetId && row.kind === 'image' && row.sha256);
    if (!asset) throw Error('选件画稿版本不可核验。');
    const { visualSource: _, assetId: _asset, imageMapping: _mapping, autoRigBaseline: _baseline, ...geometry } = part;
    void _; void _asset; void _mapping; void _baseline;
    addedParts.push({ ...geometry, assetId: source.assetId, imageMapping: source.imageMapping,
      drawOrder: Math.max(...character.parts.map(row => row.drawOrder)) + 1 + addedParts.length });
    rows.push({ partId: part.partId, name: part.displayName ?? '试装部件', sourceId: part.source.sourceId,
      assetId: source.assetId, assetName: asset.name, semanticSlot: bone.semanticSlot ?? null, boneIds: chain });
  }
  const revised = AdaptivePartsCharacterSchema.parse({ ...character,
    parts: [...character.parts.map(part => hidden.has(part.partId) ? { ...part, visible: false } : part), ...addedParts],
    bones: [...originalBones.values(), ...additions.values()] });
  const staged = { ...project, characters: project.characters.map(row => row.id === characterId ? revised : row) };
  return { staged, characterName: character.name, addedParts: rows,
    hiddenParts: character.parts.filter(part => hidden.has(part.partId)).map(part => ({ partId: part.partId, name: part.displayName ?? '原部件' })) };
}
