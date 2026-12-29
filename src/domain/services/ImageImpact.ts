import { multiplyAffineMatrices, projectAffinePoint } from '../../shared/affine-matrix';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { resolveVisualWorldMatrix } from '../layout/layerAlignDistribute';
import type { ImageAsset } from '../models/asset';
import type { Layer } from '../models/layer';
import type { Project } from '../models/project';
import type { Shot } from '../models/shot';
import { resolveLayerVisualParts, transformPointByVisualHeadGroup, transformPointByVisualPart } from '../selectors/visualParts';
import { compareCameraDrawingLayers, prepareShotCamera, resolveLayerCameraTransform } from '../shot-camera';
import { exportFrameIndexAtOrAfter, frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { scanAnimationDefinitionReferences, type AssetReference } from '../validators/referenceScanner';
import { readArsenalNotes } from './ArsenalNotes';
import { workshopDigest, workshopDrawing } from './GraphicWorkshopDrawing';
import { readShotTake } from './RehearsalChanges';
import { shotApproval } from './ShotFinalService';
import { konvaTransformToMatrix } from './StagePickService';

type State = 'visible'|'occlusion'|'hidden'|'unchecked';
type Span = { from: number; until: number; state: State };
const rank = { visible: 0, occlusion: 1, unchecked: 2, hidden: 3, alternate: 4, unused: 5 };
type Status = keyof typeof rank;

function getEvidence(project: Project, shot: Shot | undefined, layerId: string, takeId?: string) {
  const set = project.shotTakes?.find(row => row.shotId === shot?.id);
  const recipes = (project.graphicWorkshops ?? []).filter(row => row.shotId === shot?.id &&
    (row.takeId ?? set?.takes[0]?.id) === takeId && (row.layerId === layerId || row.results.some(result => result.pieceId === layerId)))
    .map(row => {
      const layer = shot?.layers.find(item => item.id === row.layerId);
      const hand = layer && (workshopDigest(workshopDrawing(layer)) !== workshopDigest(row.last) ||
        row.results.some(item => item.pieceId && workshopDigest([shot?.layers.find(piece => piece.id === item.pieceId),
          shot?.timelineEvents.filter(event => event.type === 'visibility' && event.layerId === item.pieceId)]) !== item.resultVersion));
      return { author: row.author, name: row.request.name, reason: row.request.reason, source: row.request.source,
        version: row.version, ownerId: row.layerId, hand, steps: row.request.steps.map(step => {
          const result = row.results.find(item => item.id === step.id);
          return { id: step.id, enabled: step.enabled !== false, piece: step.piece, look: step.look,
            sourceVersion: result?.sourceVersion, resultVersion: result?.resultVersion };
        }) };
    });
  const active = shot && set?.activeId === takeId;
  const notes = shot ? readArsenalNotes(project, shot).filter(row => row.layerId === layerId) : [];
  return { notes, recipes, approval: active ? shotApproval(project, shot.id) : undefined };
}

/** Check the evaluated part, including switched costumes and action frames.
 * A mask or foreground extent is a review hint, never proof of opaque pixels. */
function scanUse(project: Project, shot: Shot, layer: Layer, assetId: string, partId?: string) {
  const end = exportFrameIndexAtOrAfter(shot.durationMs, project.fps);
  const camera = prepareShotCamera(project, shot, 'static');
  const plates = new Set(shot.layers.filter(row => row.source.kind === 'asset').map(row => row.id));
  const stride = Math.max(1, Math.ceil(end / 300));
  const sample = new Set<number>();
  for (let f = 0; f < end; f += stride) sample.add(f);
  for (const event of shot.timelineEvents) if (event.layerId === layer.id)
    for (const time of [event.startMs, event.endMs]) {
      const frame = frameIndexForTimeMs(time, project.fps);
      for (const f of [frame - 1, frame, frame + 1]) if (f >= 0 && f < end) sample.add(f);
    }
  function at(frame: number): State | undefined {
    const time = frameTimeMs(frame, project.fps);
    const layers = evaluateShotAtTime(shot, time, project).layers;
    const owner = layers.find(row => row.id === layer.id);
    if (!owner || owner.parentSpaceUnavailable || owner.parentAttachmentFallback) return 'unchecked';
    const visual = resolveLayerVisualParts(project, shot, owner, time, undefined, { omitTemporalEffects: true });
    const parts = visual.parts.filter(part => part.assetId === assetId && (!partId ||
      'characterPartId' in part.source && part.source.characterPartId === partId));
    if (!parts.length) return !partId && visual.resources.required.some(row => row.assetId === assetId) ? 'unchecked' : undefined;
    if (!owner.visible || owner.opacity <= 0) return 'hidden';
    const view = camera(time);
    const projection = resolveLayerCameraTransform(owner, view, project.width, project.height);
    if (!projection) return 'hidden';
    const matrix = multiplyAffineMatrices(konvaTransformToMatrix(projection), resolveVisualWorldMatrix(owner, visual));
    let state: State = 'hidden';
    for (const part of parts) {
      if (part.visible === false || part.opacity === 0) continue;
      const { x, y, width, height } = part.localRect;
      const corners = [{ x, y }, { x: x + width, y }, { x, y: y + height }, { x: x + width, y: y + height }].map(point => {
        const local = transformPointByVisualPart(point, part);
        return projectAffinePoint(matrix, visual.headGroup?.partIds.includes(part.partId)
          ? transformPointByVisualHeadGroup(local, visual.headGroup) : local);
      });
      if (corners.every(p => p.x < 0) || corners.every(p => p.y < 0) ||
        corners.every(p => p.x >= project.width) || corners.every(p => p.y >= project.height)) continue;
      const covered = owner.coverageMask || layers.some(front => {
        if (!front.visible || front.opacity < 1 || front.id === owner.id || compareCameraDrawingLayers(front, owner) <= 0 ||
          !plates.has(front.id)) return false;
        const transform = resolveLayerCameraTransform(front, view, project.width, project.height);
        if (!transform) return false;
        const plate = resolveLayerVisualParts(project, shot, front, time, undefined, { omitTemporalEffects: true });
        const world = multiplyAffineMatrices(konvaTransformToMatrix(transform), resolveVisualWorldMatrix(front, plate));
        const rect = plate.combinedLocalBounds;
        const a = projectAffinePoint(world, rect);
        const b = projectAffinePoint(world, { x: rect.x + rect.width, y: rect.y + rect.height });
        return !world.b && !world.c && corners.every(point => point.x >= Math.min(a.x, b.x) && point.x <= Math.max(a.x, b.x)
          && point.y >= Math.min(a.y, b.y) && point.y <= Math.max(a.y, b.y));
      });
      if (!covered) return 'visible';
      state = 'occlusion';
    }
    return state;
  }
  const spans: Span[] = [];
  let status: Status = 'unused';
  for (const frame of [...sample].sort((a,b) => a-b)) {
    let state: State | undefined;
    try { state = at(frame); } catch { state = 'unchecked'; }
    if (!state) continue;
    if (rank[state] < rank[status]) status = state;
    const last = spans.at(-1);
    if (last?.state === state && last.until === frame) last.until = frame + 1;
    else spans.push({ from: frame, until: frame + 1, state });
  }
  return { spans, status: status === 'unused' && stride > 1 ? 'unchecked' as const : status, sampled: stride > 1 };
}

export function traceImageImpact(project: Project, asset: ImageAsset, refs: readonly AssetReference[], partId?: string) {
  const indexed = [...refs.map(row => row.path)];
  const animationIds = project.animations.filter((_, i) => indexed.some(path => path.startsWith('animations[' + i + '].'))).map(row => row.id);
  for (const id of animationIds) indexed.push(...scanAnimationDefinitionReferences(project, id).map(row => row.path));
  const cast = new Set(project.characters.filter((_, i) => indexed.some(path => path.startsWith('characters[' + i + '].'))).map(row => row.id));
  function usesOf(shot: Shot, prefix: string, alternate: boolean, takeId?: string, takeName?: string) {
    return shot.layers.flatMap((layer, index) => {
      const source = layer.source;
      const routes = indexed.filter(path => path.startsWith(prefix + '.layers[' + index + '].') ||
        path.startsWith(prefix + '.timelineEvents[') &&
          shot.timelineEvents[Number(path.slice((prefix + '.timelineEvents[').length).split(']')[0])]?.layerId === layer.id);
      if (source.kind === 'character' && cast.has(source.characterId)) {
        const id = project.characters.findIndex(row => row.id === source.characterId);
        routes.push(...indexed.filter(path => path.startsWith('characters[' + id + '].')));
      }
      if (source.kind === 'asset' && source.assetId === asset.id) routes.push('source.assetId');
      if (source.kind === 'animation' && animationIds.includes(source.animationId)) routes.push('source.animationId');
      if (!routes.length) return [];
      const via = source.kind === 'character' ? 'character' : source.kind === 'animation' ? 'animation' : 'direct';
      const scan = scanUse(project, shot, layer, asset.id, partId);
      const character = source.kind === 'character' && project.characters.find(row => row.id === source.characterId);
      const actions = shot.timelineEvents.flatMap(event => {
        if (event.layerId !== layer.id || event.type !== 'character-action') return [];
        if (!scan.spans.some(span => frameTimeMs(span.from, project.fps) < event.endMs &&
          frameTimeMs(span.until, project.fps) > event.startMs)) return [];
        const action = character && character.actions?.find(row => row.id === event.actionId);
        return [{ id: event.actionId, name: event.name || (action && action.name) || event.actionId,
          startMs: event.startMs, endMs: event.endMs }];
      });
      const costumes = routes.flatMap(path => {
        const index = /\.skins\[(\d+)\]/u.exec(path)?.[1];
        const skin = index && character && 'skins' in character && character.skins?.[Number(index)];
        return skin ? [skin.name] : [];
      });
      const status: Status = alternate ? 'alternate' : scan.status;
      return [{ shotId: shot.id, shotName: shot.name, layerId: layer.id, layerName: layer.name, via, routes,
        takeId, takeName, actions, costumes: [...new Set(costumes)], ...scan, status, version: asset.sha256,
        evidence: getEvidence(project, shot, layer.id, takeId) }];
    });
  }
  const uses = project.shots.flatMap((shot, index) => {
    const setIndex = project.shotTakes?.findIndex(row => row.shotId === shot.id) ?? -1;
    const set = project.shotTakes?.[setIndex];
    const prefix = 'shots[' + index + ']';
    const rows = usesOf(shot, prefix, false, set?.activeId, set?.takes.find(take => take.id === set.activeId)?.name);
    set?.takes.forEach((take, i) => {
      if (take.id === set.activeId) return;
      try {
        const alternate = readShotTake(shot, take.overrides);
        rows.push(...usesOf(alternate, take.overrides.length ? 'shotTakes[' + setIndex + '].takes[' + i + ']' : prefix,
          true, take.id, take.name));
      } catch { /* Orphaned takes keep their recorded directory paths above. */ }
    });
    return rows;
  }).sort((a,b) => rank[a.status] - rank[b.status] || (a.spans[0]?.from ?? Infinity) - (b.spans[0]?.from ?? Infinity));
  const version = (assetId: string, pinned: string) => {
    const current = project.assets.find(row => row.id === assetId);
    return { assetId, name: current?.name, pinned, current: current?.sha256,
      status: !current?.sha256 ? 'unknown' : current.sha256 === pinned ? 'matched' : 'changed' };
  };
  const patches = project.assets.flatMap(row => {
    if (row.kind !== 'image') return [];
    const gap = row.derivedSource?.gapPatch, donorId = row.derivedSource?.sourceAssetId;
    if (!gap || !donorId || ![row.id, donorId, gap.targetAssetId, gap.priorAssetId].includes(asset.id)) return [];
    const shot = gap.projectId === project.id ? project.shots.find(item => item.id === gap.shotId) : undefined;
    const active = project.shotTakes?.find(item => item.shotId === shot?.id)?.activeId;
    return [{ patchId: row.id, name: row.name, version: row.sha256, gap,
      donor: version(donorId, gap.sourceSha256), target: version(gap.targetAssetId, gap.targetSha256),
      evidence: getEvidence(project, shot, gap.targetLayerId, active) }];
  });
  return { uses, patches };
}
