import { stageLocalProp } from './LocalPropService';
import { stageGapPatch } from './LocalGapPatchService';
import type { GenesisVisualArt, GenesisVisualEdit } from '../../shared/genesis-visual-api';
import { GENESIS_BACKGROUNDS } from '../scene/genesisSceneNeeds';
import { ProjectSchema, type Project } from '../models/project';
import type { ImageAsset } from '../models/asset';
import type { Layer } from '../models/layer';
import { defaultLayerVisualEffects } from '../models/layerVisualEffects';
import { LayerService, isReservedLayerExpressionAsset } from './LayerService';

export const genesisVisualNames: Record<GenesisVisualArt['style'], string> = {
  '排练室': '排练室', '草地': '草地', '夜色': '夜色', '圆凳': '圆凳', '方箱': '方箱',
  solid: '纯色背景', rectangle: '方形道具', circle: '圆形道具', glow: '光晕',
};

function isBackgroundArt(style: GenesisVisualArt['style']): boolean {
  return style === 'solid' || GENESIS_BACKGROUNDS.some(name => name === style);
}

export function genesisVisualUsage(style: GenesisVisualArt['style']): ImageAsset['usage'] {
  return isBackgroundArt(style) ? 'background' : 'prop';
}

function generatedGlow(art: GenesisVisualArt, previous?: Layer['visualEffects']): Layer['visualEffects'] {
  return {
    ...(previous ?? defaultLayerVisualEffects),
    blend: previous?.blend ?? 'add',
    glow: previous?.glow.radius ? previous.glow : { radius: 18, color: art.color ?? '#ffdb79' },
  };
}

export function planGenesisVisual(
  project: Project, edit: GenesisVisualEdit, image?: ImageAsset, id?: string, repair?: ImageAsset,
): { project: Project; layer: Layer; note?: string } {
  const shot = project.shots.find(({ id }) => id === edit.shotId);
  if (!shot) throw new Error('镜头已不存在。');
  if (edit.kind === 'expression-tone') throw new Error('表情底色须通过原图试色。');
  if (edit.kind === 'skin-recolor') throw new Error('改色造型须通过局部服饰预演。');
  if (edit.kind === 'supplement-try' || edit.kind === 'supplement-withdraw') throw new Error('补件须先按原尺寸试装。');
  if (edit.kind === 'supplement-review' || edit.kind === 'prop-external-review') throw new Error('外制范围核对不写入工程。');
  if (edit.kind === 'gap-patch') {
    if (!id || !image) throw new Error('缺少登记补片。');
    return stageGapPatch(project, edit, image, id);
  }
  if (edit.kind === 'prop-cutout') {
    if (!id || !image || !repair) throw new Error('缺少道具或修补底图。');
    return stageLocalProp(project, edit, image, repair, id);
  }
  const service = new LayerService(id ? { createId: () => id } : undefined);
  if (edit.kind === 'create') {
    if (!image || !project.assets.some(asset => asset.id === image.id)) throw new Error('生成来源不可用。');
    const background = isBackgroundArt(edit.art.style);
    if (background && shot.backgroundLayerId) throw new Error('此镜头已有背景，请在原背景上换源。');
    const created = service.createFromAsset(project, shot.id, {
      version: 2, type: 'asset-image', assetId: image.id, position: { x: project.width / 2, y: project.height / 2 },
    });
    const next = background ? service.setBackground(created.project, shot.id, created.layer.id) : created.project;
    const layer = next.shots.find(entry => entry.id === shot.id)!.layers.find(entry => entry.id === created.layer.id)!;
    const named = { ...layer, name: genesisVisualNames[edit.art.style],
      ...(edit.placeholder ? { visualPlaceholder: true as const } : {}),
      ...(edit.art.style === 'glow' ? { visualEffects: generatedGlow(edit.art) } : {}),
    };
    return replaceLayer(next, shot.id, named);
  }
  const layer = shot.layers.find(({ id }) => id === edit.layerId);
  if (!layer || layer.source.kind !== 'asset') throw new Error('请选择普通图片图层。');
  if (layer.locked) throw new Error('请先解锁图层。');
  if (edit.kind === 'prop-placeholder') {
    if (!layer.localProp || !image || image.width !== layer.localProp.crop.width || image.height !== layer.localProp.crop.height)
      throw new Error('缺少对应原位登记的占位图。');
    return replaceLayer(project, shot.id, { ...layer, source: { kind: 'asset', assetId: image.id }, visualPlaceholder: true });
  }
  if (edit.kind === 'finish') {
    if (!layer.visualPlaceholder) throw new Error('此图层不是主动占位。');
    return replaceLayer(project, shot.id, { ...layer, visualPlaceholder: undefined });
  }
  const oldId = layer.source.assetId;
  const old = project.assets.find(asset => asset.id === oldId && asset.kind === 'image');
  const newId = edit.kind === 'replace' ? edit.assetId : image?.id;
  const replacement = project.assets.find(asset => asset.id === newId);
  if (replacement?.kind !== 'image') throw new Error('请选择工程中可用的图片。');
  if (isReservedLayerExpressionAsset(project, replacement.id)) {
    throw new Error('此图片由角色表情使用，请选择普通视觉素材。');
  }
  // Mesh coordinates are authored in original image pixels. Never silently drop
  // or stretch an authored mesh when the replacement uses a different grid.
  const sameSize = old?.kind === 'image' && old.width === replacement.width && old.height === replacement.height;
  if (layer.pinWarp && !sameSize) throw new Error('图钉网格需要同尺寸图片；现有图层未改动。');
  const placeholder = edit.kind === 'restyle' || edit.keepPlaceholder ? layer.visualPlaceholder : undefined;
  const effects = edit.kind === 'restyle' && edit.art.style === 'glow' ? generatedGlow(edit.art, layer.visualEffects) : layer.visualEffects;
  if (newId === oldId && placeholder === layer.visualPlaceholder && JSON.stringify(effects) === JSON.stringify(layer.visualEffects)) throw new Error('没有需要保存的改动。');
  const result = replaceLayer(project, shot.id, {
    ...layer, source: { kind: 'asset', assetId: replacement.id }, visualPlaceholder: placeholder,
    ...(effects ? { visualEffects: effects } : {}),
  });
  return sameSize ? result : { ...result, note: '保留原定位、缩放和动画。来源尺寸不同，可预演后用现有变换调整构图。' };
}

function replaceLayer(project: Project, shotId: string, layer: Layer): { project: Project; layer: Layer } {
  return { project: ProjectSchema.parse({
    ...project,
    shots: project.shots.map(shot => shot.id === shotId
      ? { ...shot, layers: shot.layers.map(current => current.id === layer.id ? layer : current) } : shot),
  }), layer };
}
