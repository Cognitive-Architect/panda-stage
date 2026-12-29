import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { remapLayerMotionOwner } from '../layer-animation';
import { layerAttachmentTargetKey, resolveLayerAttachmentTargets } from '../layer-attachment';
import { evaluatedLayerWorldMatrix, layerAttachmentWorldMatrix, layerPoseMatrix } from '../layer-parent-space';
import type { GraphicWorkshopReceipt, GraphicWorkshopRequest, GraphicWorkshopStep } from '../models/graphicWorkshop';
import { LayerSchema, type Layer } from '../models/layer';
import type { Project } from '../models/project';
import type { VisibilityEvent } from '../models/timeline-event';
import { invertAffineMatrix, multiplyAffineMatrices } from '../../shared/affine-matrix';
import { assertRecolorSource } from './PartSourceEvidenceService';
import { workshopDigest, workshopDrawing, type WorkshopConflict } from './GraphicWorkshopDrawing';

type Piece = NonNullable<GraphicWorkshopStep['piece']>;
type Result = GraphicWorkshopReceipt['results'][number];
type Location = Pick<Piece, 'shotId' | 'layerId'>;
export const workshopLayer = (project: Project, target: Location) =>
  project.shots.find(row => row.id === target.shotId)?.layers.find(row => row.id === target.layerId);

export function workshopDefinition(project: Project, layer: Layer) {
  const source = layer.source;
  if (source.kind === 'animation') return project.animations.find(row => row.id === source.animationId);
  if (source.kind === 'character') return project.characters.find(row => row.id === source.characterId);
  if (source.kind === 'asset') return project.assets.find(row => row.id === source.assetId && row.kind === 'image');
}

export const workshopVersion = (project: Project, layer: Layer) =>
  workshopDigest([layer.source, workshopDefinition(project, layer)]);
export const workshopVisibility = (project: Project, target: Location) =>
  project.shots.find(row => row.id === target.shotId)?.timelineEvents.filter((row): row is VisibilityEvent =>
    row.type === 'visibility' && row.layerId === target.layerId) ?? [];
const pieceVersion = (project: Project, layer: Layer, visibility: VisibilityEvent[]) =>
  workshopDigest([workshopVersion(project, layer), workshopDrawing(layer), layer.pinWarp, layer.shotMotion,
    layerPoseMatrix(layer), layer.parentAttachment, layer.parentSpaceOffset, layer.parentLayerId, visibility]);

function pose(project: Project, target: Location, timeMs: number) {
  const shot = project.shots.find(row => row.id === target.shotId);
  const layer = workshopLayer(project, target);
  const evaluated = shot && evaluateShotAtTime(shot, timeMs, project).layers.find(row => row.id === target.layerId);
  if (!layer || !evaluated) throw Error('当前格找不到部件，请换时间或来源。');
  return { layer, evaluated };
}
function attachments(project: Project, target: Location, timeMs: number) {
  const { layer, evaluated } = pose(project, target, timeMs);
  return resolveLayerAttachmentTargets(project, layer, evaluated).map(row => ({ ...row, key: layerAttachmentTargetKey(row.target) }));
}
export function workshopAttachments(project: Project, target: Location, timeMs: number) {
  return attachments(project, target, timeMs).map(({ key, label }) => ({ key, label }));
}

function gapFor(project: Project, layer: Layer) {
  const asset = workshopDefinition(project, layer);
  return asset && 'derivedSource' in asset ? asset.derivedSource?.gapPatch : undefined;
}

/** Reuse existing native palette records, registered patches and parent attachments. */
export function captureGraphicWorkshop(project: Project, target: Location, timeMs: number): GraphicWorkshopRequest {
  const owner = workshopLayer(project, target);
  if (!owner) throw Error('找不到配方原件。');
  const steps: GraphicWorkshopStep[] = [];
  for (const [index, look] of (owner.flaGraphicPaletteSteps ?? []).entries()) {
    const dependsOn = steps.filter(row => row.look?.colors.some(pair => look.colors.some(next =>
      pair.to.toUpperCase() === next.from.toUpperCase()))).map(row => row.id);
    steps.push({ id: '画稿' + (index + 1), look, ...(dependsOn.length ? { dependsOn } : {}) });
  }
  const { shotId, layerId } = target;
  for (const layer of project.shots.find(row => row.id === shotId)!.layers) {
    const patch = gapFor(project, layer);
    if (layer.parentLayerId !== layerId && !(patch?.targetLayerId === layerId && patch.shotId === shotId)) continue;
    steps.push({ id: (patch ? '补片' : '装配') + (steps.length + 1), piece: {
      shotId, layerId: layer.id, version: pieceVersion(project, layer, workshopVisibility(project, { shotId, layerId: layer.id })),
      kind: patch ? 'patch' : 'assembly',
    } });
  }
  return { name: owner.name.slice(0, 100), timeMs, source: { shotId, layerId, version: workshopVersion(project, owner) }, steps };
}

function mappedParts(project: Project, parent: Location, target: Location, partId: string) {
  const source = workshopLayer(project, parent)?.source;
  const destination = workshopLayer(project, target)?.source;
  if (source?.kind !== 'character' || destination?.kind !== 'character') return [];
  const from = project.characters.find(row => row.id === source.characterId);
  const to = project.characters.find(row => row.id === destination.characterId);
  if (from?.mode !== 'adaptive-parts' || to?.mode !== 'adaptive-parts') return [];
  const mappings = to.motionMappings?.filter(row => row.sourceCharacterId === from.id) ?? [];
  const confirmed = mappings.flatMap(row => row.rules.filter(rule => rule.sourcePartId === partId).map(rule => rule.targetPartId));
  if (confirmed.some(Boolean)) return confirmed;
  const sourcePart = from.parts?.find(row => row.partId === partId);
  const key = sourcePart?.source.kind === 'source-instance' && sourcePart.source.semanticReuseKey;
  const parts = to.parts?.filter(row => key && row.source.kind === 'source-instance' && row.source.semanticReuseKey === key) ?? [];
  if (parts.length === 1) return [parts[0]!.partId];
  const bone = from.bones?.find(row => row.partId === partId);
  if (!bone) return [];
  const ids = mappings.flatMap(row => row.boneRules?.filter(rule => rule.sourceBoneId === bone.id).map(rule => rule.targetBoneId) ?? []);
  return to.bones?.filter(row => ids.length ? ids.includes(row.id) : row.semanticSlot
    ? row.semanticSlot === bone.semanticSlot : row.name && row.name === bone.name).map(row => row.partId) ?? [];
}
function partBounds(project: Project, target: Location, partId: string) {
  const source = workshopLayer(project, target)?.source;
  if (source?.kind !== 'character') return;
  const character = project.characters.find(row => row.id === source.characterId);
  if (character?.mode !== 'adaptive-parts') return;
  const part = character.parts?.find(row => row.partId === partId);
  if (part?.source.kind !== 'source-instance') return;
  const bounds = part.source.semanticBounds;
  const image = project.assets.find(row => row.id === part.assetId);
  if (!bounds || bounds.imageSha256 !== image?.sha256) return;
  return bounds;
}
function resolveAnchor(project: Project, donor: Layer, piece: Piece, target: Location, timeMs: number, parent?: Location) {
  const key = donor.parentAttachment && layerAttachmentTargetKey(donor.parentAttachment.target);
  const from = parent && key ? attachments(project, parent, timeMs).find(row => row.key === key) : undefined;
  const candidates = attachments(project, target, timeMs);
  if (piece.attachment !== undefined || !key) {
    const to = candidates.find(row => row.key === piece.attachment);
    if (piece.attachment && !to) throw Error('指定挂点已失效，请重新点选。');
    return { from, to };
  }
  if (parent && from?.target.kind === 'character-part') {
    const ids = mappedParts(project, parent, target, from.target.partId);
    const confirmed = candidates.filter(row => row.target.kind === 'character-part' && ids.includes(row.target.partId));
    if (confirmed.length === 1) return { from, to: confirmed[0] };
    if (confirmed.length > 1) throw Error('已有多种部件对应关系，请点选挂点。');
  }
  const exact = candidates.find(row => row.key === key);
  if (exact) return { from, to: exact };
  const named = from && candidates.filter(row => row.label === from.label);
  if (named?.length === 1) return { from, to: named[0] };
  // Do not guess a side when two similar parts are close to the same point.
  const near = from && candidates.filter(row =>
    row.target.kind === from.target.kind &&
    Math.hypot(row.transform.tx - from.transform.tx, row.transform.ty - from.transform.ty) < 12 &&
    Math.abs(Math.hypot(row.transform.a, row.transform.b) - Math.hypot(from.transform.a, from.transform.b)) < 0.1);
  if (near?.length === 1) return { from, to: near[0] };
  throw Error(named?.length || near?.length ? '有多个相近部件，请点选挂点。' : '未找到对应部件，请直接指定挂点。');
}

export function placeWorkshopPiece(project: Project, target: Location, step: GraphicWorkshopStep, request: GraphicWorkshopRequest,
  prior: Result | undefined, conflicts: WorkshopConflict[], sourceProject: Project, duplicate: boolean) {
  const piece = step.piece!;
  const timeMs = request.timeMs ?? 0;
  const owner = workshopLayer(project, target)!;
  const live = workshopLayer(sourceProject, piece);
  const donor = prior?.originalPiece?.id === piece.layerId && target.shotId === piece.shotId ? prior.originalPiece : live;
  if (!donor || (piece.shotId === target.shotId && piece.layerId === target.layerId)) throw Error('请另选现有部件。');
  const definition = workshopDefinition(project, donor);
  if (!definition || (donor.source.kind !== 'asset' && donor.source.kind !== 'animation')) throw Error('请选择图片或图形部件。');
  if ('kind' in definition && definition.kind === 'image') assertRecolorSource(project, definition);
  const donorVisibility = donor !== live ? prior?.originalVisibility ?? [] : workshopVisibility(sourceProject, piece);
  const sourceVersion = pieceVersion(project, donor, donorVisibility);
  if (piece.version && sourceVersion !== piece.version) throw Error('部件来源有变，请核对并重新选择。');
  const patch = gapFor(project, donor);
  if (piece.kind === 'patch' && !patch) throw Error('所选图层没有已登记的补片。');
  const parentId = donor.parentLayerId ?? patch?.targetLayerId;
  const parent = parentId ? { shotId: piece.shotId, layerId: parentId } : undefined;
  const { from, to } = resolveAnchor(project, donor, piece, target, timeMs, parent);
  const shot = project.shots.find(row => row.id === target.shotId)!;
  const existing = prior?.pieceId ? shot.layers.find(row => row.id === prior.pieceId)
    : !duplicate && parentId === target.layerId && piece.shotId === target.shotId ? shot.layers.find(row => row.id === donor.id) : undefined;
  if (existing?.locked) throw Error('装配件已锁定。');
  if (existing?.parentKeys?.length || donor.parentKeys?.length) throw Error('这件有多个分时挂点，请选择单挂点部件。');
  let relative = prior?.sourceVersion === sourceVersion ? prior.relative : undefined;
  if (!relative) {
    if (donor.parentLayerId) {
      const local = layerPoseMatrix(donor);
      relative = donor.parentSpaceOffset ? multiplyAffineMatrices(donor.parentSpaceOffset, local) : local;
    } else if (parent) {
      const anchor = pose(project, parent, timeMs).evaluated;
      const inverse = invertAffineMatrix(from ? layerAttachmentWorldMatrix(anchor, from.transform, anchor.parentSpace)
        : evaluatedLayerWorldMatrix(anchor));
      if (!inverse) throw Error('原件挂点不可定位。');
      relative = multiplyAffineMatrices(inverse, evaluatedLayerWorldMatrix(pose(project, piece, timeMs).evaluated));
    } else relative = layerPoseMatrix({ ...donor, x: 0, y: 0 });
  }
  // Alpha bounds describe the visible shape, unlike the often full-body transparent PNG.
  let mapped = relative;
  if (parent && from?.target.kind === 'character-part' && to?.target.kind === 'character-part') {
    const a = partBounds(project, parent, from.target.partId);
    const b = partBounds(project, target, to.target.partId);
    if (a && b) {
      const sx = b.width / a.width, sy = b.height / a.height;
      mapped = multiplyAffineMatrices({ a: sx, d: sy, b: 0, c: 0, tx: b.x - sx * a.x, ty: b.y - sy * a.y }, relative);
    }
  }
  const id = existing?.id ?? prior?.pieceId ?? crypto.randomUUID();
  const adjustment = { x: piece.offsetX ?? 0, y: piece.offsetY ?? 0, scaleX: piece.scaleX ?? 1, scaleY: piece.scaleY ?? 1,
    rotationDeg: piece.rotationDeg ?? 0, flipX: false };
  // Leave animated channels in their authored space. Only transfer their frame of reference.
  const undoPose = donor.shotMotion && invertAffineMatrix(layerPoseMatrix(donor));
  const parentSpaceOffset = undoPose ? multiplyAffineMatrices(multiplyAffineMatrices(mapped, layerPoseMatrix(adjustment)), undoPose) : mapped;
  const proposed = LayerSchema.parse({
    ...(existing ?? {}), id, name: donor.name, source: donor.source, anchor: donor.anchor,
    ...(undoPose ? { x: donor.x, y: donor.y, scaleX: donor.scaleX, scaleY: donor.scaleY,
      rotationDeg: donor.rotationDeg, flipX: donor.flipX } : adjustment),
    locked: false, opacity: donor.opacity, shotMotion: remapLayerMotionOwner(donor, id).shotMotion,
    ...workshopDrawing(donor), pinWarp: donor.pinWarp, startTimeMs: donor.startTimeMs, animationFirstFrame: donor.animationFirstFrame,
    animationPlayback: donor.animationPlayback, parentLayerId: owner.id, parentSpaceOffset,
    parentAttachment: to ? { target: to.target, ownerLocalFallback: to.transform } : undefined,
    zIndex: existing?.zIndex ?? 1 + Math.max(...shot.layers.map(row => row.zIndex)),
  });
  const visibility = existing ? workshopVisibility(project, { shotId: target.shotId, layerId: existing.id }) : [];
  const lastVisibility = donorVisibility.filter(row => row.startMs < shot.durationMs).map((row, index) =>
    ({ ...row, id: donor.id === id ? row.id : prior?.lastVisibility?.[index]?.id ?? crypto.randomUUID(), layerId: id }));
  const resultVersion = workshopDigest([proposed, lastVisibility]);
  const current = workshopDigest([existing ?? null, visibility]);
  const result = { id: step.id, sourceVersion, relative, resultVersion, pieceId: proposed.id,
    originalPiece: prior ? prior.originalPiece : existing, lastPiece: proposed, lastVisibility,
    originalVisibility: prior ? prior.originalVisibility : visibility };
  if (prior && current !== prior.resultVersion && current !== resultVersion) {
    if (prior.resultVersion === resultVersion) return { project, result };
    const key = workshopDigest([step.id, prior.resultVersion, current, resultVersion]);
    const choice = request.conflicts?.[key];
    conflicts.push({ key, name: donor.name, choice });
    if (choice !== 'replace' && !request.saveAsTake) return { project, result };
  }
  const layers = existing ? shot.layers.map(row => row === existing ? proposed : row) : [...shot.layers, proposed];
  const timelineEvents = workshopDigest(visibility) === workshopDigest(lastVisibility) ? shot.timelineEvents : [
    ...shot.timelineEvents.filter(row => row.type !== 'visibility' || row.layerId !== id), ...lastVisibility,
  ];
  return { project: { ...project, shots: project.shots.map(row => row === shot ? { ...shot, layers, timelineEvents } : row) }, result };
}
