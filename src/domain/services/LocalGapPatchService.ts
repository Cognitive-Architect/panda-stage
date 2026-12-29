import type { GenesisVisualEdit } from '../../shared/genesis-visual-api';
import { projectAffinePoint } from '../../shared/affine-matrix';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { layerAttachmentTargetKey, resolveLayerAttachmentTargets } from '../layer-attachment';
import { layerPoseMatrix } from '../layer-parent-space';
import { isFlaGraphicDefinition } from '../models/animation';
import type { ImageAsset, Layer, Project, Shot } from '../models';
import { ProjectSchema } from '../models/project';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { hasLayerVisualEffects } from '../models/layerVisualEffects';
import { sharedOrFinalShotBlock } from './ShotArtworkReturnService';
import { readShotTake } from './RehearsalChanges';
import { preserveShotTakes } from './ShotTakeService';
import { LayerService, isReservedLayerExpressionAsset } from './LayerService';
import { assertRecolorSource, inheritRecoloredImageEvidence } from './PartSourceEvidenceService';
import { LOCAL_PROP_PIXEL_LIMIT } from './LocalPropService';

export type GapPatchEdit = Extract<GenesisVisualEdit, { kind: 'gap-patch' }>;
export function gapPatchLabel(info: NonNullable<NonNullable<ImageAsset['derivedSource']>['gapPatch']>) {
  if (info.basis === 'inferred-color') return '推测补色 · ' + info.note;
  if (info.basis === 'supplement') return '补件 · ' + info.candidateId;
  if (info.basis === 'registered-hidden') return '登记隐藏原画 · ' + info.donorLayerId;
  if (info.basis === 'registered-frame') return '登记序列源帧 ' + info.sourceFrameIndex + ' · ' + info.animationSha256;
  const name = info.basis === 'nearby' ? '邻近纹理' : ({ 'registered-shot': '别镜', 'registered-version': '备用版', similar: '相似件' })[info.route];
  return name + ' · (' + info.sourceX + ', ' + info.sourceY + ')' + (info.basis === 'borrowed' ? ' · ' + (info.takeId ?? info.donorShotId) : '');
}
// Only Main can supply a checked private candidate. The public gap-patch
// command keeps its existing local-donor union.
export type SupplementGapPatch = Omit<GapPatchEdit,'fill'> & { fill: {
  kind:'supplement'; candidateId:string; candidateSha256:string;
} };
type StagedGap = GapPatchEdit | SupplementGapPatch;
function simpleRegistration(shot: Shot, layer: Layer | undefined, overlay = false): layer is Layer {
  if (!layer || layer.compositionCrop || layer.visualPlaceholder || layer.opacity !== 1 ||
      layer.parentLayerId || layer.parentAttachment || layer.parentSpaceOffset || layer.parentKeys?.length ||
      layer.depthKeys?.length || layer.cameraSpace === 'screen' || layer.animationTimeLink || layer.shotMotion?.tracks.length ||
      layer.pinWarp || layer.proceduralMotion?.length || layer.particleEmitter || layer.adjustment ||
      layer.maskTargets !== undefined || shot.layers.some(row => (row.maskTargets?.includes(layer.id) && (!overlay || row.locked)) || row.adjustment) ||
      layer.effectStack?.length || (layer.visualEffects && hasLayerVisualEffects(layer.visualEffects)) ||
      shot.timelineEvents.some(event => event.layerId === layer.id) || shot.effectCues?.some(cue => cue.layerIds.includes(layer.id)))
    return false;
  return true;
}
function ordinaryPng(project: Project, id: string): ImageAsset | undefined {
  const image = project.assets.find((row): row is ImageAsset => row.kind === 'image' && row.id === id);
  if (!image?.sha256 || image.mimeType !== 'image/png' || image.width * image.height > LOCAL_PROP_PIXEL_LIMIT ||
      image.derivedSource?.origin === 'gap-patch' || isReservedLayerExpressionAsset(project, image.id)) return;
  return image;
}
function staticImage(project: Project, shot: Shot, layer: Layer | undefined, overlay = false): ImageAsset | undefined {
  if (!simpleRegistration(shot, layer, overlay) || layer.source.kind !== 'asset' || layer.source.artworkRegistration) return;
  return ordinaryPng(project, layer.source.assetId);
}

function sameRegistration(a: Layer, b: Layer) {
  return a.x === b.x && a.y === b.y && a.scaleX === b.scaleX && a.scaleY === b.scaleY && a.rotationDeg === b.rotationDeg &&
    a.flipX === b.flipX && a.depth === b.depth && (a.cameraSpace ?? 'world') === (b.cameraSpace ?? 'world');
}

export function inspectGapTarget(project: Project, shotId: string, layerId: string, backgroundOverlay = true) {
  const shot = project.shots.find(row => row.id === shotId);
  const target = shot?.layers.find(row => row.id === layerId);
  const original = shot && staticImage(project, shot, target, true);
  // Native backgrounds are always locked. A separate overlay reads their
  // registration without unlocking or changing the background layer.
  if (!shot || !target || !original || !target.visible || (target.locked &&
    !(backgroundOverlay && target.id===shot.backgroundLayerId)) || sharedOrFinalShotBlock(project, shot)) return;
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

type FrameDonor = { layerId: string; name: string; asset: ImageAsset;
  animationId: string; animationSha256: string; sourceFrameIndex: number };
type GapTarget = NonNullable<ReturnType<typeof inspectGapTarget>>;

export type GapBorrowDonor = { route: 'registered-shot'|'registered-version'|'similar'; shotId: string; layerId: string;
  takeId?: string; name: string; asset: ImageAsset };

/** Read alternate versions without switching either the working shot or the source shot. */
export function listGapBorrowDonors(project: Project, shotId: string, layerId: string): GapBorrowDonor[] {
  const scope = inspectGapTarget(project, shotId, layerId);
  if (!scope) return [];
  const rows: GapBorrowDonor[] = [];
  const inspect = (shot: Shot, take?: { id: string; name: string }) => {
    for (const layer of shot.layers) {
      const asset = staticImage(project, shot, layer);
      if (!asset || asset.sha256 === scope.original.sha256 || asset.derivedSource?.origin === 'autorig-inpaint') continue;
      try { assertRecolorSource(project, asset); } catch { continue; }
      const aligned = sameRegistration(layer, scope.target) && asset.width === scope.original.width && asset.height === scope.original.height;
      if (shot.id === shotId && !take && aligned && !layer.visible) continue;
      const route = aligned && take ? 'registered-version' : aligned && shot.id !== shotId ? 'registered-shot' : 'similar';
      rows.push({ route, shotId: shot.id, layerId: layer.id, takeId: take?.id, asset,
        name: [shot.name, take?.name, layer.name].filter(Boolean).join(' · ') });
    }
  };
  for (const shot of project.shots) {
    inspect(shot);
    const set = project.shotTakes?.find(row => row.shotId === shot.id);
    for (const take of set?.takes ?? []) {
      if (take.id === set?.activeId) continue;
      try { inspect(readShotTake(shot, take.overrides), take); } catch { /* A retired take cannot supply original pixels. */ }
    }
  }
  const rank = { 'registered-shot': 0, 'registered-version': 1, similar: 2 };
  return rows.sort((a, b) => rank[a.route] - rank[b.route]);
}

/** A hidden full-canvas registered sequence frame is an exact local image
 * source, not proof of continuity, camera motion or recovered background. */
function registeredFrameDonor(project: Project, scope: GapTarget, layer: Layer, sourceFrameIndex: number): FrameDonor | undefined {
  const {shot,target,original}=scope;
  if (layer.id === target.id || layer.visible || !simpleRegistration(shot,layer) || layer.source.kind !== 'animation' ||
      layer.source.flaOccurrence || layer.animationSourceRange || !sameRegistration(target,layer)) return;
  const animationId=layer.source.animationId;
  const animation=project.animations.find(row=>row.id===animationId);
  if (!animation || isFlaGraphicDefinition(animation) || !['image-sequence','video-frames'].includes(animation.source.targetKind) ||
      animation.source.canvas.width!==original.width || animation.source.canvas.height!==original.height) return;
  const frame=animation.frames.find(row=>row.sourceFrameIndex===sourceFrameIndex);
  const asset=frame && ordinaryPng(project,frame.assetId);
  if (!frame || !asset || asset.sha256!==frame.sha256 || asset.id===original.id || asset.sha256===original.sha256 ||
      asset.derivedSource?.origin==='autorig-inpaint' || asset.width!==original.width || asset.height!==original.height ||
      frame.offset.x!==0 || frame.offset.y!==0 || frame.sourceViewport.width!==asset.width || frame.sourceViewport.height!==asset.height) return;
  try { assertRecolorSource(project,asset); } catch { return; }
  return {layerId:layer.id,name:layer.name,asset,animationId:animation.id,animationSha256:animation.source.sha256,sourceFrameIndex};
}
export function listRegisteredGapFrameDonors(project: Project, shotId: string, layerId: string) {
  const scope=inspectGapTarget(project,shotId,layerId);
  if (!scope) return [];
  const rows: FrameDonor[]=[];
  for (const layer of scope.shot.layers) {
    if (layer.visible || layer.source.kind!=='animation') continue;
    const animation=project.animations.find(row=>layer.source.kind==='animation' && row.id===layer.source.animationId);
    if (!animation || isFlaGraphicDefinition(animation)) continue;
    for (const frame of animation.frames) {
      const candidate=registeredFrameDonor(project,scope,layer,frame.sourceFrameIndex);
      if (candidate) rows.push(candidate);
      if (rows.length>=48) return rows;
    }
  }
  return rows;
}

export function resolveGapPatchSource(project: Project, edit: StagedGap) {
  const scope = inspectGapTarget(project, edit.shotId, edit.layerId);
  if (!scope || scope.original.sha256 !== edit.sourceSha256)
    throw new Error('请选择获准的独立静态 PNG 底图，或重新核对底图版本。');
  const { shot, target, original } = scope;
  const { crop } = edit;
  if (crop.x + crop.width > original.width || crop.y + crop.height > original.height ||
      crop.width * crop.height >= original.width * original.height)
    throw new Error('请选择原件内的局部缺口。');
  if (edit.interval && edit.interval.endMs > shot.durationMs) throw Error('换片区间超出镜头。');
  if (edit.finish && edit.finish.feather * 2 > Math.min(crop.width, crop.height)) throw Error('接缝宽度超过补片短边的一半。');
  const replacement = edit.replace && shot.layers.find(row => row.id === edit.replace?.layerId);
  const priorId = replacement?.source.kind === 'asset' ? replacement.source.assetId : undefined;
  const prior = project.assets.find((row): row is ImageAsset => row.kind === 'image' && row.id === priorId);
  const record = prior?.derivedSource?.gapPatch;
  if (edit.replace && (!replacement || replacement.locked || prior?.sha256 !== edit.replace.assetSha256 ||
    !record || record.shotId !== shot.id || record.targetLayerId !== target.id || record.targetSha256 !== original.sha256 ||
    stableReceiptJson(record.crop) !== stableReceiptJson(crop))) throw Error('原补片范围、锁定状态或版本已变，请重新选区。');
  if (replacement && (edit.interval || edit.follow)) throw Error('原位换源保留原件的挂接和区间，请单独调整时间或挂点。');
  const overlaps = shot.layers.some(row => {
    if (row === replacement) return false;
    if (row.source.kind !== 'asset') return false;
    const id = row.source.assetId;
    const asset = project.assets.find((a): a is ImageAsset => a.kind === 'image' && a.id === id);
    const existing = asset?.derivedSource?.gapPatch;
    const r = existing?.crop;
    const interval = edit.interval ?? record?.interval;
    if (interval && existing?.interval && (interval.endMs <= existing.interval.startMs || existing.interval.endMs <= interval.startMs)) return false;
    return existing?.targetLayerId === target.id && existing.shotId === shot.id && r &&
      crop.x < r.x + r.width && r.x < crop.x + crop.width && crop.y < r.y + r.height && r.y < crop.y + crop.height;
  });
  if (overlaps) throw new Error('此范围已有补片，请选中该补片换源，或另选时间。');
  let donor: ReturnType<typeof listRegisteredGapDonors>[number] | undefined;
  let frameDonor: FrameDonor | undefined;
  if (edit.fill.kind === 'borrowed') {
    const fill = edit.fill;
    donor = listGapBorrowDonors(project, shot.id, target.id).find(row => row.shotId === fill.shotId && row.takeId === fill.takeId &&
      row.route === fill.route && row.layerId === fill.layerId && row.asset.sha256 === fill.sourceSha256);
    if (!donor) throw Error('借用的原件版本或位置已变，请重新选取。');
  } else if (edit.fill.kind === 'nearby') {
    const { sourceX, sourceY } = edit.fill;
    if (Math.abs(sourceX - crop.x) < crop.width && Math.abs(sourceY - crop.y) < crop.height)
      throw Error('请在缺口以外取一块纹理。');
  } else if (edit.fill.kind === 'registered-hidden') {
    const fill = edit.fill;
    donor = listRegisteredGapDonors(project, shot.id, target.id).find(row => row.layerId === fill.layerId && row.asset.sha256 === fill.sourceSha256);
    if (!donor) throw new Error('隐藏原件的尺寸、登记或版本不匹配，无法复用。');
  } else if (edit.fill.kind === 'registered-frame') {
    const fill = edit.fill;
    const layer = shot.layers.find(row=>row.id===fill.layerId);
    frameDonor = layer && registeredFrameDonor(project,scope,layer,fill.sourceFrameIndex);
    if (!frameDonor || frameDonor.animationId!==fill.animationId || frameDonor.animationSha256!==fill.animationSha256 ||
      frameDonor.asset.sha256!==fill.sourceSha256) throw new Error('选定序列画格的登记、画幅或版本不匹配。');
    donor = frameDonor;
  } else if (edit.fill.kind === 'inferred-color' && (edit.fill.confirmedNoSuitableOriginal !== true || !edit.fill.note.trim() || edit.fill.note.length > 400)) {
    throw new Error('请先人工核对隐藏候选，并标明推测理由。');
  }
  const sourceCrop = 'sourceX' in edit.fill ? { ...crop, x: edit.fill.sourceX, y: edit.fill.sourceY } : crop;
  const source = donor?.asset ?? original;
  if (sourceCrop.x + sourceCrop.width > source.width || sourceCrop.y + sourceCrop.height > source.height)
    throw Error('借用位置超出供图范围。');
  return { shot, target, original, donor, frameDonor, replacement, prior, sourceCrop };
}

export function gapPatchDerivedSource(project: Project, edit: StagedGap, scope = resolveGapPatchSource(project, edit)): NonNullable<ImageAsset['derivedSource']> {
  const source = scope.donor?.asset ?? scope.original;
  const context = { projectId: project.id, shotId: scope.shot.id, targetLayerId: scope.target.id, targetAssetId: scope.original.id,
    ...(scope.prior ? { priorAssetId: scope.prior.id, priorSha256: scope.prior.sha256 } : {}),
    finish: edit.finish, follow: edit.follow ?? scope.prior?.derivedSource?.gapPatch?.follow,
    interval: edit.interval ?? scope.prior?.derivedSource?.gapPatch?.interval,
    targetSha256: scope.original.sha256!, sourceSha256: source.sha256!, crop: edit.crop };
  return { origin: 'gap-patch', sourceAssetId: source.id, originalFormat: 'png',
    gapPatch: edit.fill.kind === 'supplement'
      ? { ...context, basis:'supplement', candidateId:edit.fill.candidateId, candidateSha256:edit.fill.candidateSha256 }
      : edit.fill.kind === 'nearby'
      ? { ...context, basis: 'nearby', sourceX: edit.fill.sourceX, sourceY: edit.fill.sourceY }
      : edit.fill.kind === 'borrowed'
      ? { ...context, basis: 'borrowed', route: edit.fill.route, donorShotId: edit.fill.shotId, donorLayerId: edit.fill.layerId,
          takeId: edit.fill.takeId, sourceX: edit.fill.sourceX, sourceY: edit.fill.sourceY }
      : edit.fill.kind === 'registered-hidden'
      ? { ...context, basis: 'registered-hidden', donorLayerId: scope.donor!.layerId }
      : edit.fill.kind === 'registered-frame'
        ? { ...context, basis: 'registered-frame', donorLayerId: scope.frameDonor!.layerId,
            animationId: scope.frameDonor!.animationId, animationSha256: scope.frameDonor!.animationSha256, sourceFrameIndex: scope.frameDonor!.sourceFrameIndex }
        : { ...context, basis: 'inferred-color', color: edit.fill.color, note: edit.fill.note } };
}

export function gapAttachmentOptions(project: Project, shotId: string, layerId: string, timeMs: number) {
  const shot = project.shots.find(row => row.id === shotId);
  const owner = shot?.layers.find(row => row.id === layerId);
  if (!shot || !owner || timeMs >= shot.durationMs) return [];
  const pose = evaluateShotAtTime(shot, timeMs, project).layers.find(row => row.id === owner.id);
  return pose ? resolveLayerAttachmentTargets(project, owner, pose).map(option => ({
    label: option.label, target: option.target, key: layerAttachmentTargetKey(option.target),
  })) : [];
}

/** Place a new ordinary independent patch directly above its registered base.
 * No modification to the original images, performer or other patch. */
export function stageGapPatch(project: Project, edit: StagedGap, patch: ImageAsset, layerId: string) {
  const scope = resolveGapPatchSource(project, edit);
  const { shot, target, original, donor } = scope;
  if (patch.width !== edit.crop.width || patch.height !== edit.crop.height || patch.mimeType !== 'image/png' ||
      stableReceiptJson(patch.derivedSource) !== stableReceiptJson(gapPatchDerivedSource(project, edit, scope)))
    throw new Error('补片像素或原件登记不一致。');
  const finish = (draft: Project, layer: Layer, note: string) => {
    let next = inheritRecoloredImageEvidence(draft, original, patch);
    if (donor) next = inheritRecoloredImageEvidence(next, donor.asset, patch);
    return { project: preserveShotTakes(project, next), layer, note };
  };
  if (scope.replacement) {
    const layer: Layer = { ...scope.replacement, source: { kind: 'asset', assetId: patch.id } };
    const next = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id === shot.id
      ? { ...row, layers: row.layers.map(entry => entry.id === layer.id ? layer : entry) } : row) });
    return finish(next, layer, '已在原位换源，保留原来的手修、遮挡和时间。');
  }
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
  const label = edit.fill.kind === 'nearby' ? '邻近纹理' : edit.fill.kind === 'borrowed'
    ? ({ 'registered-shot': '别镜原画', 'registered-version': '备用版原画', similar: '相似件' })[edit.fill.route] : undefined;
  const layer: Layer = { ...current, name: label ? '补片 · ' + label : edit.fill.kind === 'supplement' ? '补片 · 地面补件' : scope.frameDonor ? '补片 · 登记序列裁片' : donor ? '补片 · 登记隐藏裁片' : '补片 · 推测补色',
    scaleX: target.scaleX, scaleY: target.scaleY, rotationDeg: target.rotationDeg, flipX: target.flipX, depth: target.depth,
    visible: !edit.interval?.startMs,
    ...(target.cameraSpace ? { cameraSpace: target.cameraSpace } : {}) };
  const switches = edit.interval ? [edit.interval.startMs, edit.interval.endMs].flatMap((time, index) =>
    time <= 0 || time >= shot.durationMs ? [] : [{ type: 'visibility', id: crypto.randomUUID(), layerId,
      switchClock: 'frame', startMs: time, endMs: time, visible: index === 0 }]) : [];
  let next = ProjectSchema.parse({ ...ordered, shots: ordered.shots.map(row => row.id === shot.id
    ? { ...row, timelineEvents: [...row.timelineEvents, ...switches],
      layers: row.layers.map(entry => entry.id === layer.id ? layer : entry.maskTargets?.includes(target.id)
        ? { ...entry, maskTargets: [...entry.maskTargets, layer.id] } : entry) } : row) });
  let note = label ? '采用' + label + '。' : edit.fill.kind === 'supplement' ? '采用原位补件。' : scope.frameDonor
    ? '采用登记序列的实际源画格裁片；当前缺口适配及运动连续性仍需看片。' : donor ? '采用登记隐藏原画的指定裁片；其内容是否适合当前缺口仍需看片。'
      : '独立推测补色，非原画还原；可单独调整、隐藏或撤回。';
  if (edit.follow) {
    const follow = edit.follow;
    try {
      const anchor = follow.attachment && gapAttachmentOptions(next, shot.id, follow.layerId, follow.timeMs).find(row => row.key === follow.attachment);
      if ((follow.attachment && !anchor) || follow.timeMs >= shot.durationMs) throw Error('挂点失效');
      next = service.setParent(next, shot.id, layer.id, follow.layerId, follow.timeMs, anchor ? anchor.target : undefined);
    } catch {
      note += '挂点不可用，' + (edit.interval?.startMs ?? 0) + '–' + (edit.interval?.endMs ?? shot.durationMs) + ' ms 保留静态补片。';
    }
  }
  return finish(next, next.shots.find(row => row.id === shot.id)!.layers.find(row => row.id === layer.id)!, note);
}
