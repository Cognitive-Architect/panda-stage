import type { GenesisVisualEdit } from '../../shared/genesis-visual-api';
import { projectAffinePoint } from '../../shared/affine-matrix';
import { layerPoseMatrix } from '../layer-parent-space';
import type { ImageAsset, Layer, Project, Shot } from '../models';
import { ProjectSchema } from '../models/project';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { hasLayerVisualEffects } from '../models/layerVisualEffects';
import { artworkReturnShotBlock } from './ShotArtworkReturnService';
import { LayerService, isReservedLayerExpressionAsset } from './LayerService';
import { assertRecolorSource, inheritRecoloredImageEvidence } from './PartSourceEvidenceService';
import { LOCAL_PROP_PIXEL_LIMIT } from './LocalPropService';

export type GapPatchEdit = Extract<GenesisVisualEdit, { kind: 'gap-patch' }>;
function staticImage(project: Project, shot: Shot, layer: Layer | undefined): ImageAsset | undefined {
  if (!layer || layer.source.kind !== 'asset' || layer.source.artworkRegistration || layer.compositionCrop || layer.visualPlaceholder || layer.opacity !== 1 ||
      layer.parentLayerId || layer.parentAttachment || layer.parentSpaceOffset || layer.parentKeys?.length ||
      layer.depthKeys?.length || layer.cameraSpace === 'screen' || layer.animationTimeLink || layer.shotMotion?.tracks.length ||
      layer.pinWarp || layer.proceduralMotion?.length || layer.particleEmitter || layer.adjustment ||
      layer.maskTargets !== undefined || shot.layers.some(row => row.maskTargets?.includes(layer.id) || row.adjustment) ||
      layer.effectStack?.length || (layer.visualEffects && hasLayerVisualEffects(layer.visualEffects)) ||
      shot.timelineEvents.some(event => event.layerId === layer.id) || shot.effectCues?.some(cue => cue.layerIds.includes(layer.id)))
    return;
  const id = layer.source.assetId;
  const image = project.assets.find((row): row is ImageAsset => row.kind === 'image' && row.id === id);
  if (!image?.sha256 || image.mimeType !== 'image/png' || image.width * image.height > LOCAL_PROP_PIXEL_LIMIT ||
      image.derivedSource?.origin === 'gap-patch' || isReservedLayerExpressionAsset(project, image.id)) return;
  return image;
}

function sameRegistration(a: Layer, b: Layer) {
  return a.x === b.x && a.y === b.y && a.scaleX === b.scaleX && a.scaleY === b.scaleY && a.rotationDeg === b.rotationDeg &&
    a.flipX === b.flipX && a.depth === b.depth && (a.cameraSpace ?? 'world') === (b.cameraSpace ?? 'world');
}

export function inspectGapTarget(project: Project, shotId: string, layerId: string) {
  const shot = project.shots.find(row => row.id === shotId);
  const target = shot?.layers.find(row => row.id === layerId);
  const original = shot && staticImage(project, shot, target);
  if (!shot || !target || !original || !target.visible || target.locked || artworkReturnShotBlock(project, shot)) return;
  try { assertRecolorSource(project, original); } catch { return; }
  return { shot, target, original };
}

/** Only actual hidden ordinary layers in this exact native image registration.
 * This is a candidate list, not proof that a given pixel is the hidden anatomy. */
export function listRegisteredGapDonors(project: Project, shotId: string, layerId: string) {
  const scope = inspectGapTarget(project, shotId, layerId);
  if (!scope) return [];
  const { shot, target, original: targetAsset } = scope;
  return shot.layers.flatMap(layer => {
    if (layer.id === target.id || layer.visible || !sameRegistration(target, layer)) return [];
    const asset = staticImage(project, shot, layer);
    if (!asset || asset.id === targetAsset.id || asset.sha256 === targetAsset.sha256 ||
      asset.derivedSource?.origin === 'autorig-inpaint' || asset.width !== targetAsset.width || asset.height !== targetAsset.height) return [];
    try { assertRecolorSource(project, asset); } catch { return []; }
    return [{ layerId: layer.id, name: layer.name, asset }];
  });
}

export function resolveGapPatchSource(project: Project, edit: GapPatchEdit) {
  const scope = inspectGapTarget(project, edit.shotId, edit.layerId);
  if (!scope || scope.original.sha256 !== edit.sourceSha256)
    throw new Error('请选择获准且未锁定的独立静态 PNG 原件；共享、方案、遮罩或动画范围请手调。');
  const { shot, target, original } = scope;
  const { crop } = edit;
  if (crop.x + crop.width > original.width || crop.y + crop.height > original.height ||
      crop.width * crop.height >= original.width * original.height)
    throw new Error('请选择原件内的局部缺口。');
  const overlaps = shot.layers.some(row => {
    if (row.source.kind !== 'asset') return false;
    const id = row.source.assetId;
    const asset = project.assets.find((a): a is ImageAsset => a.kind === 'image' && a.id === id);
    const existing = asset?.derivedSource?.gapPatch;
    const r = existing?.crop;
    return existing?.targetLayerId === target.id && existing.shotId === shot.id && r &&
      crop.x < r.x + r.width && r.x < crop.x + crop.width && crop.y < r.y + r.height && r.y < crop.y + crop.height;
  });
  if (overlaps) throw new Error('此范围已有独立补片，请先单独修改或撤回旧补片。');
  let donor: ReturnType<typeof listRegisteredGapDonors>[number] | undefined;
  if (edit.fill.kind === 'registered-hidden') {
    const fill = edit.fill;
    donor = listRegisteredGapDonors(project, shot.id, target.id).find(row => row.layerId === fill.layerId && row.asset.sha256 === fill.sourceSha256);
    if (!donor) throw new Error('隐藏原件的尺寸、登记或版本不匹配，无法复用。');
  } else if (edit.fill.confirmedNoSuitableOriginal !== true || !edit.fill.note.trim() || edit.fill.note.length > 400) {
    throw new Error('请先人工核对隐藏候选，并标明推测理由。');
  }
  return { shot, target, original, donor };
}

export function gapPatchDerivedSource(project: Project, edit: GapPatchEdit, scope = resolveGapPatchSource(project, edit)): NonNullable<ImageAsset['derivedSource']> {
  const source = scope.donor?.asset ?? scope.original;
  const context = { projectId: project.id, shotId: scope.shot.id, targetLayerId: scope.target.id, targetAssetId: scope.original.id,
    targetSha256: scope.original.sha256!, sourceSha256: source.sha256!, crop: edit.crop };
  return { origin: 'gap-patch', sourceAssetId: source.id, originalFormat: 'png',
    gapPatch: edit.fill.kind === 'registered-hidden'
      ? { ...context, basis: 'registered-hidden', donorLayerId: scope.donor!.layerId }
      : { ...context, basis: 'inferred-color', color: edit.fill.color, note: edit.fill.note } };
}

/** Place a new ordinary independent patch directly above its registered base.
 * No modification to the original images, performer or other patch. */
export function stageGapPatch(project: Project, edit: GapPatchEdit, patch: ImageAsset, layerId: string) {
  const scope = resolveGapPatchSource(project, edit);
  const { shot, target, original, donor } = scope;
  if (patch.width !== edit.crop.width || patch.height !== edit.crop.height || patch.mimeType !== 'image/png' ||
      stableReceiptJson(patch.derivedSource) !== stableReceiptJson(gapPatchDerivedSource(project, edit, scope)))
    throw new Error('补片像素或原件登记不一致。');
  const { x, y, width, height } = edit.crop;
  const position = projectAffinePoint(layerPoseMatrix(target), { x: x + width / 2 - original.width / 2, y: y + height / 2 - original.height / 2 });
  const service = new LayerService();
  const created = service.createFromAsset(project, shot.id, { type: 'asset-image', version: 2, assetId: patch.id, position }, layerId);
  if (created.layer.x !== position.x || created.layer.y !== position.y) throw new Error('补片位置超出舞台可编辑范围。');
  const originalOrder = [...shot.layers].sort((a, b) => a.zIndex - b.zIndex);
  const nextAbove = originalOrder[originalOrder.findIndex(row => row.id === target.id) + 1];
  const ordered = shot.backgroundLayerId === target.id ? service.reorder(created.project, shot.id, layerId, 'back')
    : nextAbove ? service.reorder(created.project, shot.id, layerId, { toLayerId: nextAbove.id }) : created.project;
  const current = ordered.shots.find(row => row.id === shot.id)!.layers.find(row => row.id === layerId)!;
  const layer: Layer = { ...current, name: donor ? '补片 · 登记隐藏裁片' : '补片 · 推测补色',
    scaleX: target.scaleX, scaleY: target.scaleY, rotationDeg: target.rotationDeg, flipX: target.flipX, depth: target.depth,
    ...(target.cameraSpace ? { cameraSpace: target.cameraSpace } : {}) };
  let next = ProjectSchema.parse({ ...ordered, shots: ordered.shots.map(row => row.id === shot.id
    ? { ...row, layers: row.layers.map(entry => entry.id === layer.id ? layer : entry) } : row) });
  next = inheritRecoloredImageEvidence(next, original, patch);
  if (donor) next = inheritRecoloredImageEvidence(next, donor.asset, patch);
  return { project: next, layer, note: donor ? '采用登记隐藏原画的指定裁片；其内容是否适合当前缺口仍需看片。'
    : '独立推测补色，非原画还原；可单独调整、隐藏或撤回。' };
}
