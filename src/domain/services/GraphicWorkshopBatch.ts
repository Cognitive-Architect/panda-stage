import { WorkshopBatchInputSchema, type GraphicWorkshopReceipt, type WorkshopBatch, type WorkshopBatchInput, type WorkshopFocus } from '../models/graphicWorkshop';
import { indexProjectAssetReferences } from '../validators/referenceScanner';
import { traceImageImpact } from './ImageImpact';
import { ProjectSchema, type Project } from '../models/project';
import { assertShotEditable } from '../models/shotFinal';
import type { ReadDrawing } from './GraphicPaletteService';
import { reconcileWorkshopDrawing, workshopDigest, workshopDrawing, type WorkshopConflict } from './GraphicWorkshopDrawing';
import { workshopDefinition, workshopLayer, workshopVersion, workshopVisibility } from './GraphicWorkshopPiece';
import { createWorkshopCache, planGraphicWorkshop, workshopReceipt, type WorkshopTarget } from './GraphicWorkshopService';
import { assertRecolorSource } from './PartSourceEvidenceService';
import { applyRehearsalChanges, structuralChanges } from './RehearsalChanges';
import { preserveShotTakes } from './ShotTakeService';

type Entry = WorkshopBatch['entries'][number];
type Selection = Pick<Entry, 'shotId'|'layerId'|'takeId'|'version'>;
type Item = { shotId: string; layerId: string; reason?: string; conflicts?: WorkshopConflict[]; pieces: string[] };
const same = (a: unknown, b: unknown) => workshopDigest(a ?? null) === workshopDigest(b ?? null);
const identify = (row: Pick<Entry, 'shotId'|'layerId'>) => row.shotId + '/' + row.layerId;

export function listWorkshopTargets(project: Project, target: WorkshopTarget, focus?: WorkshopFocus) {
  const owner = workshopLayer(project, target);
  if (!owner || workshopDefinition(project, owner)?.id !== target.animationId) throw Error('原件已换，请重新选择。');
  const image = focus && project.assets.find(row => row.id === focus.assetId);
  if (focus && (image?.kind !== 'image' || image.sha256 !== focus.version)) throw Error('选中部位已换版，请复核。');
  const uses = image?.kind === 'image' ? traceImageImpact(project, image,
    indexProjectAssetReferences(project).get(image.id) ?? [], focus?.partId).uses : undefined;
  return project.shots.flatMap(shot => {
    const set = project.shotTakes?.find(row => row.shotId === shot.id);
    return shot.layers.flatMap(layer => {
      if (workshopDefinition(project, layer)?.id !== target.animationId) return [];
      const version = workshopVersion(project, layer);
      const selection: Selection = { shotId: shot.id, layerId: layer.id, version, takeId: set?.activeId ?? null };
      const prior = workshopReceipt(project, { ...selection, animationId: target.animationId });
      const use = uses?.find(row => row.shotId === shot.id && row.layerId === layer.id && row.status !== 'alternate');
      const hidden = uses ? use?.status !== 'visible' : !layer.visible && !workshopVisibility(project, selection).some(event => event.visible);
      const reason = layer.locked ? '已锁定' : project.shotFinals?.some(row => row.shotId === shot.id) ? '定稿待复核'
        : shot.sharedSceneLink ? '共享场景' : prior && version !== prior.version ? '版本已换，请单镜复核'
        : uses && (!use || use.status === 'unused') ? '该部位未出场' : undefined;
      return [{ selection, name: shot.name + ' · ' + layer.name, take: set?.takes.find(row => row.id === set.activeId)?.name,
        reason, hidden, history: prior?.request.reason, status: use?.status, frame: use?.spans[0]?.from }];
    });
  });
}

function remember(before: Project, after: Project, target: WorkshopTarget): Entry {
  const prior = workshopReceipt(before, target);
  const applied = workshopReceipt(after, target)!;
  const old = workshopLayer(before, target)!, current = workshopLayer(after, target)!;
  const shot = before.shots.find(row => row.id === target.shotId)!;
  const ids = new Set([...(prior?.results ?? []), ...applied.results].flatMap(row => row.pieceId ? [row.pieceId] : []));
  const pieces = [...ids].flatMap(id => {
    const location = { shotId: shot.id, layerId: id };
    const a = workshopLayer(before, location), b = workshopLayer(after, location);
    const beforeVisibility = workshopVisibility(before, location), afterVisibility = workshopVisibility(after, location);
    return same(a, b) && same(beforeVisibility, afterVisibility) ? [] : [{
      id, index: shot.layers.findIndex(row => row.id === id), before: a, after: b, beforeVisibility, afterVisibility,
    }];
  });
  return { shotId: shot.id, layerId: old.id, takeId: applied.takeId, version: applied.version,
    prior, applied: workshopDigest(applied), before: workshopDrawing(old), after: workshopDrawing(current), pieces };
}

function withdraw(project: Project, entry: Entry, definitionId: string) {
  const { shotId, layerId } = entry;
  const target = { shotId, layerId, animationId: definitionId };
  assertShotEditable(project, shotId);
  const layer = workshopLayer(project, target);
  const receipt = workshopReceipt(project, target);
  const set = project.shotTakes?.find(row => row.shotId === shotId);
  if (!layer || layer.locked || !receipt || (entry.takeId ?? set?.takes[0]?.id) !== set?.activeId ||
    receipt.definitionId !== definitionId || workshopVersion(project, layer) !== entry.version ||
    workshopDigest({ ...receipt, takeId: entry.takeId }) !== entry.applied) throw Error('锁定、配方或版本已变化，先切回对应版复核。');
  const conflicts: WorkshopConflict[] = [];
  const drawing = reconcileWorkshopDrawing(entry.after, workshopDrawing(layer), entry.before,
    { name: receipt.request.name, steps: [] }, conflicts);
  if (conflicts.length) return { project, conflicts };
  let draft = project;
  for (const piece of entry.pieces) {
    const location = { shotId, layerId: piece.id };
    const current = workshopLayer(draft, location);
    if (current?.locked || !same(workshopVisibility(draft, location), piece.afterVisibility))
      throw Error('装配件已锁定或有新显隐，保留手修。');
    if (piece.before && piece.after) {
      const delta = structuralChanges(piece.after, piece.before,
        [{ field: 'shots' }, { id: shotId }, { field: 'layers' }, { id: piece.id }]);
      const restored = applyRehearsalChanges(draft, delta);
      if (restored.conflicts.length) throw Error('装配件同一处已有手修，保留现状。');
      draft = restored.project;
    } else if (!same(current, piece.after)) throw Error('装配件已有手修，保留现状。');
    if (piece.before?.source.kind === 'asset') {
      const id = piece.before.source.assetId;
      const asset = project.assets.find(row => row.id === id);
      if (asset?.kind !== 'image') throw Error('旧装配件缺失。');
      assertRecolorSource(project, asset);
    }
  }
  const shot = draft.shots.find(row => row.id === shotId)!;
  const layers = shot.layers.map(row => row.id === layerId ? { ...row, ...workshopDrawing({
    ...row, flaGraphicPaletteSteps: undefined, flaGraphicHiddenLayers: undefined, flaGraphicInstanceShapeOverrides: undefined,
    flaGraphicInstanceTransformOverrides: undefined, ...drawing }) } : row);
  let events = shot.timelineEvents;
  for (const piece of [...entry.pieces].sort((a,b) => a.index - b.index)) {
    if (!piece.before) {
      if (layers.some(row => row.parentLayerId === piece.id || row.parentKeys?.some(key => key.parentLayerId === piece.id)) ||
        events.some(event => event.layerId === piece.id && event.type !== 'visibility')) throw Error('装配件后续已被引用，保留现状。');
      const index = layers.findIndex(row => row.id === piece.id);
      if (index < 0) throw Error('装配件已移除，请复核。');
      layers.splice(index, 1);
    } else if (!piece.after) layers.splice(piece.index, 0, piece.before);
    if (!same(piece.beforeVisibility, piece.afterVisibility)) events = [...events.filter(event =>
      event.layerId !== piece.id || event.type !== 'visibility'), ...piece.beforeVisibility];
  }
  const records = draft.graphicWorkshops?.filter(row => row !== receipt) ?? [];
  if (entry.prior) records.push({ ...entry.prior, takeId: receipt.takeId });
  const restored = { ...draft, shots: draft.shots.map(row => row === shot ? { ...shot, layers, timelineEvents: events } : row),
    graphicWorkshops: records.length ? records : undefined };
  return { project: preserveShotTakes(project, restored), conflicts };
}

export async function planWorkshopBatch(project: Project, target: WorkshopTarget, raw: WorkshopBatchInput,
  read: ReadDrawing, author: GraphicWorkshopReceipt['author'], cache = createWorkshopCache()) {
  const input = WorkshopBatchInputSchema.parse(raw);
  const choices = listWorkshopTargets(project, target, input.kind === 'update' ? input.focus : undefined);
  const items: Item[] = [];
  const images = new Set<string>();
  if (input.kind === 'update' && input.focus) {
    const id = input.focus.assetId;
    const asset = project.assets.find(row => row.id === id);
    if (asset?.kind !== 'image') throw Error('所选部位已缺失。');
    assertRecolorSource(project, asset);
    images.add(id);
  }
  const previous = project.graphicWorkshopBatches ?? [];
  let draft = project;
  let batch: WorkshopBatch;
  let batches: WorkshopBatch[];
  if (input.kind === 'update') {
    const ids = new Set(input.targets.map(identify));
    if (ids.size !== input.targets.length) throw Error('同一处只需选择一次。');
    const entries: Entry[] = [];
    const forked = new Set<string>();
    for (const chosen of input.targets) {
      const { shotId, layerId } = chosen;
      const item: Item = { shotId, layerId, pieces: [] };
      items.push(item);
      const choice = choices.find(row => identify(row.selection) === identify(chosen));
      if (!choice || !same(choice.selection, chosen)) { item.reason = '原件或版本已变，重新选镜。'; continue; }
      if (choice.reason) { item.reason = choice.reason; continue; }
      try {
        const location = { shotId, layerId, animationId: target.animationId };
        const recipe = forked.has(shotId) ? { ...input.recipe, saveAsTake: undefined } : input.recipe;
        const plan = await planGraphicWorkshop(draft, location, recipe, read, author, cache);
        item.conflicts = plan.report.conflicts;
        if (!plan.report.canApply) {
          item.reason = plan.report.steps.find(step => step.reason)?.reason ?? '同一处已有手修，请留手修或另存。';
          continue;
        }
        if (plan.project === draft) continue;
        const entry = remember(draft, plan.project, location);
        entries.push(entry);
        item.pieces = entry.pieces.map(row => row.id);
        if (recipe.saveAsTake) forked.add(shotId);
        draft = plan.project;
      } catch (error) { item.reason = error instanceof Error ? error.message : '请重新选镜。'; }
    }
    batch = { id: crypto.randomUUID(), definitionId: target.animationId, name: input.recipe.name, reason: input.recipe.reason, entries };
    batches = [...previous, batch];
  } else {
    const found = previous.find(row => row.id === input.id && row.definitionId === target.animationId);
    if (!found) throw Error('该来源没有这批加工。');
    batch = found;
    for (const entry of [...batch.entries].reverse()) {
      const item: Item = { shotId: entry.shotId, layerId: entry.layerId, pieces: entry.pieces.map(row => row.id) };
      items.push(item);
      try {
        const result = withdraw(draft, entry, target.animationId);
        item.conflicts = result.conflicts;
        if (result.conflicts.length) item.reason = '同一处已有手修，保留现状。';
        draft = result.project;
      } catch (error) { item.reason = error instanceof Error ? error.message : '请重新核对。'; }
    }
    batches = previous.filter(row => row !== found);
  }
  for (const item of items) for (const id of [item.layerId, ...item.pieces]) {
    const source = workshopLayer(draft, { shotId: item.shotId, layerId: id })?.source;
    if (source?.kind === 'asset') images.add(source.assetId);
  }
  const canApply = batch.entries.length > 0 && !items.some(row => row.reason);
  const next = canApply ? ProjectSchema.parse({ ...draft, graphicWorkshopBatches: batches.length ? batches : undefined }) : draft;
  return { project: next, images: [...images], report: { id: batch.id, kind: input.kind, items, canApply } };
}
