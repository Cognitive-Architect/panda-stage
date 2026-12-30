import type { SupplementBrief } from '../../shared/part-supplement-api';
import type { ImageAsset } from '../models/asset';
import type { CompositionCrop } from '../models/compositionCrop';
import type { Project } from '../models/project';
import { characterBoneProtectedPartIds } from '../character-bone-pose';
import { resolveCharacterPartAttachmentsAtTime } from '../character-part-instance';
import { resolveCharacterPartInstanceVisualSelection } from '../character-part-instance-deformation';
import { resolveCharacterPartVisualSource } from '../models/character';
import { resolveActiveSkinIdAtTime, resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { frameTimeMs } from '../timeline/frame-grid';
import { skinRecolorScope } from './CharacterSkinRecolorService';
import { readImageSourceEvidence } from './PartSourceEvidenceService';
import { localPropCropSource, LOCAL_PROP_PIXEL_LIMIT } from './LocalPropService';

export const supplementPurpose = {
  pose: '单个姿势', turn: '翻腕关键姿势', cuff: '露缝的袖口', profile: '缺少的侧面',
  actor: '缺失的整套造型', floor: '地面缺口', prop: '新道具',
} as const;

export function assertCrop(asset: Pick<ImageAsset, 'width' | 'height'>, crop: CompositionCrop) {
  if (crop.x + crop.width > asset.width || crop.y + crop.height > asset.height ||
      crop.width * crop.height > LOCAL_PROP_PIXEL_LIMIT) throw new Error('选区超出原图，请重新框选。');
}

export function supplementParts(project: Project, shotId: string, layerId: string, frame: number) {
  const { shot, layer, character } = skinRecolorScope(project, shotId, layerId, null);
  const time = frameTimeMs(frame, project.fps);
  const skinId = resolveActiveSkinIdAtTime(character, layer, shot.timelineEvents, time);
  if (skinId && !character.skins?.some(row => row.id === skinId)) throw new Error('原造型已不存在。');
  const actor = resolveLayerCharacter(project, layer, skinId);
  if (actor?.mode !== 'adaptive-parts') throw new Error('请重新定位原镜的角色出场。');
  const attachments = resolveCharacterPartAttachmentsAtTime(shot.timelineEvents, layerId, time);
  const protectedIds = characterBoneProtectedPartIds(actor);
  // Use the same calibrated attachment, occurrence and skin precedence as the stage.
  const parts = actor.parts.flatMap(part => {
    const { partId } = part;
    if (protectedIds.has(partId)) return [];
    const { visual: instance } = resolveCharacterPartInstanceVisualSelection(project, layer, actor, partId, attachments.get(partId));
    if (!instance && layer.characterAppearance?.partImages?.[partId]) return [];
    const visual = instance?.source ?? resolveCharacterPartVisualSource(part);
    if (visual.kind !== 'image') return [];
    const asset = project.assets.find((row): row is ImageAsset => row.kind === 'image' && row.id === visual.assetId);
    return asset?.sha256 && asset.mimeType === 'image/png' ? [{ part, visual, asset, instance }] : [];
  });
  return { characterId: actor.id, skinId, layer, shot, parts };
}

function resolveTarget(project: Project, brief: SupplementBrief) {
  const { target, shotId } = brief;
  if (target.kind === 'new') {
    if (brief.protect.length || brief.references.length || !['prop', 'actor'].includes(brief.purpose))
      throw new Error('无底图新画只提交造型或道具要求，请移除图片与选区。');
    return;
  }
  if (target.kind === 'backdrop') {
    if (brief.purpose !== 'floor' && brief.purpose !== 'prop') throw new Error('请只选择道具或地面缺口。');
    const { asset } = localPropCropSource(project, { kind: 'prop-external-review', shotId,
      backgroundLayerId: target.layerId, propLayerId: target.propLayerId, sourceVersion: target.sha256, crop: target.crop });
    if (asset.id !== target.assetId) throw new Error('道具原件已变化，请重新框选。');
    return asset;
  }
  if (['floor','prop','actor'].includes(brief.purpose)) throw new Error('单个部件不扩大为整角或道具，请另提需求。');
  const current = supplementParts(project, shotId, target.layerId, brief.first);
  if (current.skinId !== target.skinId || current.characterId !== target.characterId ||
      current.shot.timelineEvents.some(event => event.layerId === target.layerId &&
        (event.type === 'character-skin' || event.type === 'character-part-attachment' && event.partId === target.partId) &&
        event.startMs > frameTimeMs(brief.first, project.fps) && event.startMs <= frameTimeMs(brief.last, project.fps)))
    throw new Error('此段造型已变化，请按换装或换件位置分段。');
  const slot = current.parts.find(row => row.part.partId === target.partId);
  if (!slot) throw new Error('该分件受骨骼或本镜手修保护，请另选原生槽或在原外观上手修。');
  if (slot.asset.id !== target.assetId || slot.asset.sha256 !== target.sha256)
    throw new Error('部件原画已变化，请重新选取。');
  return slot.asset;
}

export function resolveSupplementScope(project: Project, brief: SupplementBrief) {
  const shot = project.shots.find(row => row.id === brief.shotId);
  if (!shot || brief.first > brief.last || frameTimeMs(brief.last, project.fps) >= shot.durationMs)
    throw new Error('请在本镜头内标记异常首帧、末帧。');
  const target = resolveTarget(project, brief);
  if (target && brief.target.kind !== 'new') {
    assertCrop(target, brief.target.crop);
    for (const crop of brief.protect) assertCrop(target, crop);
  }
  const references = brief.references.map(row => {
    const refShot = project.shots.find(item => item.id === row.shotId);
    const layer = refShot?.layers.find(item => item.id === row.layerId);
    if (!refShot || !layer || frameTimeMs(row.frame, project.fps) >= refShot.durationMs)
      throw new Error('参考镜头或时点已变化。');
    const assetId = row.partId ? supplementParts(project, row.shotId, layer.id, row.frame)
      .parts.find(slot => slot.part.partId === row.partId)?.asset.id
      : layer.source.kind === 'asset' ? layer.source.assetId : undefined;
    const asset = project.assets.find((item): item is ImageAsset => item.kind === 'image' && item.id === assetId);
    if (!asset || asset.id !== row.assetId || asset.sha256 !== row.sha256) throw new Error('参考图来源已变化，请重新核对。');
    assertCrop(asset, row.crop);
    return { asset, crop: row.crop };
  });
  return { shot, target, references };
}

// Same pixel grid makes a concrete trial possible, not a claim of a semantic match.
export function supplementStock(project: Project, target: ImageAsset) {
  return project.assets.flatMap(asset => asset.kind === 'image' && asset.mimeType === 'image/png' &&
    asset.sha256 && asset.id !== target.id && asset.sha256 !== target.sha256 &&
    asset.width === target.width && asset.height === target.height
      ? [{ assetId:asset.id, sha256:asset.sha256, name:asset.name,
        use:readImageSourceEvidence(project,asset.id,'project-use').status,
        adaptation:readImageSourceEvidence(project,asset.id,'adaptation').status }] : [])
    .sort((a,b) => Number(b.use === 'allowed' && b.adaptation === 'allowed') -
      Number(a.use === 'allowed' && a.adaptation === 'allowed')).slice(0,24);
}

export function resolveSupplementStock(project: Project, target: ImageAsset | undefined, pin: {assetId:string;sha256:string}) {
  const stock = project.assets.find((asset): asset is ImageAsset => asset.kind === 'image' && asset.id === pin.assetId);
  if (!target || !stock || stock.mimeType !== 'image/png' || stock.id === target.id || stock.sha256 !== pin.sha256 ||
      stock.sha256 === target.sha256 || stock.width !== target.width || stock.height !== target.height ||
      readImageSourceEvidence(project,stock.id,'project-use').status !== 'allowed' ||
      readImageSourceEvidence(project,stock.id,'adaptation').status !== 'allowed')
    throw new Error('库存原画版本、像素尺寸或使用与改编许可未确认。');
  return stock;
}

export function supplementAlternatives(project: Project, target?: ImageAsset) {
  const matches = target && project.assets.filter(row => row.kind === 'image' && row.mimeType === 'image/png' &&
    row.sha256 && row.id !== target.id && row.width === target.width && row.height === target.height);
  return [
    matches?.length ? '可先核对 ' + matches.length + ' 件同尺寸图的借用许可' : '先查原件、其他姿势与隐藏层',
    '分槽拼装，露缝再补袖口', '局部改色或导入手绘、本地模型 PNG',
  ];
}

// Only deliberate drawing instructions are eligible. Project names, notes,
// source metadata, paths, IDs and licence declarations never build this text.
export function supplementPrompt(brief: SupplementBrief) {
  const instructions = [supplementPurpose[brief.purpose], '必守：' + brief.must, brief.free && '可发挥：' + brief.free].filter(Boolean).join('\n');
  if (/(?:[a-z]:[\\/]|\\{2}|(?:^|\s)\/\S+\/|file:|https?:|project\.json|\.pandastage|私人场记|sk-[a-z0-9_-]{12,})/iu.test(instructions))
    throw new Error('请从画稿要求中移除本机路径、外链和私人资料。');
  // HTML multipart normalizes newlines. Show and approve that exact text.
  return brief.target.kind === 'new' ? instructions : instructions.replace(/\r\n?|\n/gu, '\r\n');
}
