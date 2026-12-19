import { hasLayerVisualEffects } from '../models/layerVisualEffects';
import type { GenesisVisualEdit, PropExternalReview } from '../../shared/genesis-visual-api';
import { layerPoseMatrix } from '../layer-parent-space';
import type { ImageAsset, Layer, Project } from '../models';
import type { CompositionCrop } from '../models/compositionCrop';
import { imageSourceIdentity } from '../models/partSourceEvidence';
import { ProjectSchema } from '../models/project';
import { pointThroughContactMatrix } from './LayerContactMarkService';
import { LayerService, isReservedLayerExpressionAsset } from './LayerService';
import { readImageSourceEvidence } from './PartSourceEvidenceService';

type ExtractEdit = Extract<GenesisVisualEdit, { kind: 'prop-cutout' | 'prop-external-review' }>;
type Create = Extract<ExtractEdit, { kind: 'prop-cutout' }>;
export const LOCAL_PROP_PIXEL_LIMIT = 16_000_000;

const inside = (outer: CompositionCrop, inner: CompositionCrop) => inner.x >= outer.x && inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;

export function localPropCropSource(project: Project, edit: ExtractEdit) {
  const shot = project.shots.find(row => row.id === edit.shotId);
  const layer = shot?.layers.find(row => row.id === edit.backgroundLayerId);
  if (!shot || !layer || layer.id !== shot.backgroundLayerId || layer.source.kind !== 'asset')
    throw new Error('请在本镜头的原图背景上选择桌子的范围。');
  const related = edit.kind === 'prop-external-review' && edit.propLayerId
    ? shot.layers.find(row => row.id === edit.propLayerId)?.localProp : undefined;
  if (edit.kind === 'prop-external-review' && edit.propLayerId &&
    (!related || related.backgroundLayerId !== layer.id || !inside(related.crop, edit.crop)))
    throw new Error('所选范围不在此道具原件中。');
  const assetId = related?.sourceAssetId ?? layer.source.assetId;
  const asset = project.assets.find((row): row is ImageAsset => row.kind === 'image' && row.id === assetId);
  if (!asset?.sha256 || asset.sha256 !== edit.sourceVersion) throw new Error('背景原图版本已变，请重新圈选。');
  const identity = imageSourceIdentity(project.id, asset);
  if (related && (!identity || identity.projectId !== related.sourceProjectId || identity.assetId !== related.originalAssetId))
    throw new Error('当前文件无法核对为该道具的同一原件。');
  if (!inside({ x: 0, y: 0, width: asset.width, height: asset.height }, edit.crop) ||
    edit.crop.width * edit.crop.height >= asset.width * asset.height ||
    edit.crop.width * edit.crop.height > LOCAL_PROP_PIXEL_LIMIT) throw new Error('请只圈选边界内的局部桌子。');
  return { shot, layer, asset };
}

export function externalPropReview(project: Project, edit: Extract<ExtractEdit, { kind: 'prop-external-review' }>): PropExternalReview {
  const { asset } = localPropCropSource(project, edit);
  const { bounds, requested, crop } = edit;
  const evidence = readImageSourceEvidence(project, asset.id, 'external-distribution');
  if (evidence.status !== 'allowed' || !bounds || !requested) return { status: 'permission-required', called: false,
    reason: '当前原图版本没有可用的对外记录，或尚未确认局部、金额、次数；未调用服务。' };
  if (!inside({ x: 0, y: 0, width: asset.width, height: asset.height }, bounds.allowedCrop) || !inside(bounds.allowedCrop, crop) ||
    requested.currency !== bounds.currency || requested.costMinor > bounds.maxCostMinor || requested.attempts > bounds.maxAttempts)
    return { status: 'scope-exceeded', called: false, reason: '必须先取得相应范围、费用或次数的授权；未调用服务。' };
  return { status: 'unavailable', called: false, approvedRange: crop, requested, limits: bounds,
    reason: '仅核对记录和范围。没有已接入的外制执行路径；请走人工导入，现有占位和表演不变。' };
}

export function stageLocalProp(project: Project, edit: Create, prop: ImageAsset, repair: ImageAsset, id: string) {
  const { shot, layer: background, asset: source } = localPropCropSource(project, edit);
  const identity = imageSourceIdentity(project.id, source);
  if (!identity) throw new Error('缺少可核对的原件版本。');
  if (isReservedLayerExpressionAsset(project, prop.id) || isReservedLayerExpressionAsset(project, repair.id))
    throw new Error('所选成品或清洁底图由角色表情保留，请选择普通视觉素材。');
  if (background.parentLayerId || background.parentKeys?.length || background.parentSpaceOffset || background.parentAttachment ||
    background.depthKeys?.length || background.cameraSpace === 'screen' || background.animationTimeLink ||
    background.shotMotion?.tracks.length || background.pinWarp || background.proceduralMotion?.length ||
    shot.timelineEvents.some(event => event.layerId === background.id))
    throw new Error('背景位置、深度或变形会随时间变化；不会修改原场。');
  if (!background.visible || background.opacity !== 1 || background.adjustment || background.particleEmitter ||
    background.maskTargets !== undefined || shot.layers.some(row => row.maskTargets?.includes(background.id)) ||
    background.effectStack?.length || (background.visualEffects && hasLayerVisualEffects(background.visualEffects)))
    throw new Error('背景不是静态不透明原图，或带受控效果／遮罩；不会修改原场。');
  const crop = edit.crop;
  if (repair.width !== source.width || repair.height !== source.height)
    throw new Error('修补底图必须与原背景尺寸相同，保留原定位。');
  if (prop.width !== crop.width || prop.height !== crop.height)
    throw new Error('首版道具必须与圈选范围同尺寸，才能精确登记原位。');
  const at = pointThroughContactMatrix(layerPoseMatrix(background), {
    x: crop.x + crop.width / 2 - source.width / 2, y: crop.y + crop.height / 2 - source.height / 2,
  });
  const layers = new LayerService({ createId: () => id });
  const created = layers.createFromAsset(project, shot.id, { type: 'asset-image', version: 2, assetId: prop.id, position: at });
  if (created.layer.x !== at.x || created.layer.y !== at.y) throw new Error('圈选中心不在可登记的舞台坐标内。');
  const ordered = layers.reorder(created.project, shot.id, id, 'back');
  const foreground = ordered.shots.find(row => row.id === shot.id)!.layers.find(row => row.id === id)!;
  const layer: Layer = { ...foreground, name: '桌子 · 独立道具', scaleX: background.scaleX, scaleY: background.scaleY,
    rotationDeg: background.rotationDeg, flipX: background.flipX, depth: background.depth,
    visualPlaceholder: edit.foreground.kind === 'placeholder' ? true : undefined,
    localProp: { backgroundLayerId: background.id, sourceAssetId: source.id, sourceVersion: identity.version,
      sourceProjectId: identity.projectId, originalAssetId: identity.assetId, crop, repair: edit.repair.kind },
  };
  const out = ProjectSchema.parse({ ...ordered, shots: ordered.shots.map(row => row.id === shot.id ? {
    ...row, layers: row.layers.map(entry => entry.id === layer.id ? layer : entry.id === background.id
      ? { ...entry, source: { kind: 'asset', assetId: repair.id } } : entry),
  } : row) });
  return { project: out, layer, note: edit.repair.kind === 'color-fill'
    ? '背景缺口已用指定颜色覆盖（不是自动还原）。原背景、动作键及音轨保留。' : '已换为所选清洁底图，原道具已独立。' };
}
