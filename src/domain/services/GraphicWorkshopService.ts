import { GraphicWorkshopReceiptSchema, GraphicWorkshopRequestSchema, type GraphicWorkshopReceipt,
  type GraphicWorkshopRequest, type GraphicWorkshopStep } from '../models/graphicWorkshop';
import { assertShotEditable } from '../models/shotFinal';
import { ProjectSchema, type Project } from '../models/project';
import type { GraphicPaletteInput, PaletteDrawingCache, ReadDrawing } from './GraphicPaletteService';
import { LayerService } from './LayerService';
import { editShotTake, preserveShotTakes } from './ShotTakeService';
import { reconcileWorkshopDrawing, workshopDigest, workshopDrawing,
  type WorkshopConflict, type WorkshopDrawing } from './GraphicWorkshopDrawing';
import { captureGraphicWorkshop, placeWorkshopPiece, workshopDefinition, workshopLayer, workshopVersion, workshopVisibility } from './GraphicWorkshopPiece';
import { assertRecolorSource } from './PartSourceEvidenceService';

export type WorkshopTarget = Pick<GraphicPaletteInput, 'shotId' | 'layerId' | 'animationId'>;
type Status = { id: string; status: 'ready' | 'disabled' | 'blocked' | 'skipped'; reason?: string };
type Result = GraphicWorkshopReceipt['results'][number];
const service = new LayerService();
const activeTake = (project: Project, shotId: string) => project.shotTakes?.find(row => row.shotId === shotId)?.activeId ?? null;
export function workshopReceipt(project: Project, target: WorkshopTarget) {
  const set = project.shotTakes?.find(row => row.shotId === target.shotId);
  return project.graphicWorkshops?.find(row => row.shotId === target.shotId && row.layerId === target.layerId &&
    (row.takeId ?? set?.takes[0]?.id) === set?.activeId);
}

export function createWorkshopCache(checkImage?: (id: string) => Promise<void>) {
  return { drawings: new Map() as PaletteDrawingCache, looks: new Map<string, WorkshopDrawing>(), checkImage };
}
function draw(project: Project, target: WorkshopTarget, drawing: WorkshopDrawing): Project {
  return { ...project, shots: project.shots.map(shot => shot.id !== target.shotId ? shot : {
    ...shot, layers: shot.layers.map(layer => layer.id !== target.layerId ? layer :
      { ...layer, ...workshopDrawing({ ...layer, flaGraphicHiddenLayers: undefined, flaGraphicPaletteSteps: undefined,
        flaGraphicInstanceShapeOverrides: undefined, flaGraphicInstanceTransformOverrides: undefined, ...drawing }) }),
  }) };
}
function withPieces(project: Project, target: WorkshopTarget, results: Result[], kind: 'originalPiece'|'lastPiece') {
  if (!results.some(row => row.pieceId)) return project;
  return { ...project, shots: project.shots.map(shot => shot.id !== target.shotId ? shot : {
    ...shot, layers: shot.layers.flatMap(layer => {
      const row = results.find(item => item.pieceId === layer.id);
      return row ? (row[kind] ? [row[kind]] : []) : [layer];
    }),
    timelineEvents: [...shot.timelineEvents.filter(event => event.type !== 'visibility' ||
      !results.some(row => row.pieceId === event.layerId)), ...results.flatMap(row =>
      (kind === 'originalPiece' ? row.originalVisibility : row.lastVisibility) ?? [])],
  }) };
}

/** Every preview starts on the original drawing. Only successful, unchanged inputs are memoized in the open session. */
export async function planGraphicWorkshop(project: Project, target: WorkshopTarget, input: GraphicWorkshopRequest,
  read: ReadDrawing, author: GraphicWorkshopReceipt['author'], cache = createWorkshopCache()) {
  const request = GraphicWorkshopRequestSchema.parse(input);
  const { shotId, layerId } = target;
  assertShotEditable(project, shotId);
  const owner = workshopLayer(project, target);
  const definition = owner && workshopDefinition(project, owner);
  if (!owner || !definition || definition.id !== target.animationId) throw Error('目标原件已换，请重新选取。');
  if (owner.locked) throw Error('目标图层已锁定。');
  if ('kind' in definition && definition.kind === 'image') assertRecolorSource(project, definition);
  const version = workshopVersion(project, owner);
  const receipt = workshopReceipt(project, target);
  const previous = receipt?.version === version ? receipt : undefined;
  const live = workshopDrawing(owner);
  const inspect = (p: Project) => workshopDrawing(workshopLayer(p, target)!);
  const steps: Status[] = [];
  const conflicts: WorkshopConflict[] = [];
  const results: Result[] = [];

  async function applyLook(draft: Project, look: NonNullable<GraphicWorkshopStep['look']>) {
    const key = workshopDigest([target, version, inspect(draft), look]);
    const known = cache.looks.get(key);
    if (known) return draw(draft, target, known);
    let next: Project;
    if (look.extraction) next = service.replayGraphicExtraction(draft, target, look);
    else {
      const plan = await service.planGraphicPaletteStep(draft, { ...target, ...look }, read, cache.drawings);
      const missing = look.colors.filter((_, i) => !plan.matchedPairIndexes.includes(i)).map(row => row.from);
      const gaps = [...plan.value.missingLayers, ...missing];
      if (gaps.length) throw Error('未匹配 ' + gaps.join('、'));
      if (plan.value.skippedShapes) throw Error('有受保护的画稿，请重新指定部位。');
      if (!plan.value.changedFrames) throw Error('此处已满足，或没有可加工区域。');
      next = plan.project;
    }
    cache.looks.set(key, inspect(next));
    return next;
  }

  let original = previous?.original ?? live;
  let last = previous?.last ?? live;
  // Upgrade legacy native recipes without mistaking subsequent hand work for their input.
  if (!previous && owner.flaGraphicPaletteSteps?.length) {
    original = {};
    let replay = draw(project, target, original);
    for (const look of owner.flaGraphicPaletteSteps) {
      try { replay = await applyLook(replay, look); }
      catch { break; } // Differences remain hand-owned until the user explicitly resolves them.
    }
    last = inspect(replay);
  }
  const originals = receipt?.results ?? [];
  const baseline = withPieces(draw(project, target, original), target, originals, 'originalPiece');
  const prior = withPieces(draw(project, target, last), target, originals, 'lastPiece');
  let draft = draw(project, target, original);

  if (!request.source) request.source = { shotId, layerId, version };
  const source = workshopLayer(project, request.source);
  if (source && !request.source.version) request.source.version = workshopVersion(project, source);
  const staleSource = request.source.version && (!source || workshopVersion(project, source) !== request.source.version);
  async function preserveStep(before?: Result) {
    if (before?.pieceId) results.push(before);
    if (before?.appliedLook && previous) {
      try {
        draft = await applyLook(draft, before.appliedLook);
        results.push(before);
      } catch { /* An unavailable old drawing must not prevent independent new work. */ }
    }
  }
  for (const step of request.steps) {
    const id = step.id;
    const before = originals.find(row => row.id === id);
    if (step.enabled === false) { steps.push({ id, status: 'disabled' }); continue; }
    const dependency = step.dependsOn?.find(key => !steps.some(row => row.id === key && row.status === 'ready'));
    if (dependency) {
      steps.push({ id, status: 'skipped', reason: '先完成「' + dependency + '」' });
      await preserveStep(before);
      continue;
    }
    try {
      if (step.look) {
        if (staleSource) throw Error('来源画稿已更换，请重新选择来源。');
        const sourceVersion = workshopDigest([version, inspect(draft)]);
        draft = await applyLook(draft, step.look);
        results.push({ id, sourceVersion, resultVersion: workshopDigest(inspect(draft)), appliedLook: step.look });
      } else if (step.piece) {
        const source = workshopLayer(project, step.piece)?.source;
        if (source?.kind === 'asset') await cache.checkImage?.(source.assetId);
        const output = placeWorkshopPiece(draft, target, step, request, before, conflicts, project,
          results.some(row => row.pieceId === step.piece?.layerId));
        draft = output.project;
        step.piece.version = output.result.sourceVersion;
        results.push(output.result);
      }
      steps.push({ id, status: 'ready' });
    } catch (error) {
      await preserveStep(before);
      steps.push({ id, status: 'blocked', reason: error instanceof Error ? error.message : '请重新指定来源。' });
    }
  }
  for (const before of originals) {
    if (!before.pieceId || results.some(row => row.pieceId === before.pieceId)) continue;
    const current = workshopLayer(project, { shotId, layerId: before.pieceId });
    if (current?.locked) { results.push(before); steps.push({ id: before.id, status: 'blocked', reason: '装配件已锁定。' }); continue; }
    const visibility = workshopVisibility(project, { shotId, layerId: before.pieceId });
    if (current && workshopDigest([current, visibility]) !== before.resultVersion) {
      const key = workshopDigest([before.id, current, before.originalPiece]);
      const choice = request.conflicts?.[key];
      conflicts.push({ key, name: current.name, choice });
      if (choice !== 'replace' && !request.saveAsTake) { results.push(before); continue; }
    }
    draft = withPieces(draft, target, [before], 'originalPiece');
  }
  const desired = inspect(draft);
  draft = draw(draft, target, reconcileWorkshopDrawing(last, live, desired, request, conflicts));
  const partial = steps.some(row => row.status === 'blocked' || row.status === 'skipped');
  const canApply = (!partial || !!request.acceptPartial) && (steps.some(row => row.status === 'ready') ||
    (!!previous && steps.every(row => row.status === 'disabled'))) &&
    (!!request.saveAsTake || conflicts.every(row => row.choice));
  const forked = request.saveAsTake ? editShotTake(project, shotId, { kind: 'fork', name: request.saveAsTake }) : project;
  const takeId = activeTake(forked, shotId);
  const record = GraphicWorkshopReceiptSchema.parse({ shotId, layerId, takeId, definitionId: definition.id, version,
    author, request: { ...request, saveAsTake: undefined }, original, last: desired, results });
  const existing = (project.graphicWorkshops ?? []).filter(row => row !== receipt || !!request.saveAsTake);
  // A fork copies every live drawing. Keep the other instances' recipes with
  // them, including when a batch goes on to edit a second copy in this Shot.
  const inherited = request.saveAsTake ? existing.filter(row => row.shotId === shotId && row.layerId !== layerId &&
    row === workshopReceipt(project, { shotId, layerId: row.layerId, animationId: row.definitionId }))
    .map(row => ({ ...row, takeId })) : [];
  const firstTake = forked.shotTakes?.find(row => row.shotId === shotId)?.takes[0]?.id;
  const graphicWorkshops = [...existing.map(row => firstTake && row.shotId === shotId && !row.takeId
    ? { ...row, takeId: firstTake } : row), ...inherited, record];
  const next = preserveShotTakes(forked, { ...forked, shots: draft.shots, graphicWorkshops });
  const unchanged = !request.saveAsTake && workshopDigest(previous ?? null) === workshopDigest(record)
    && workshopDigest(project.shots.find(row => row.id === shotId)) === workshopDigest(next.shots.find(row => row.id === shotId));
  return { project: unchanged ? project : ProjectSchema.parse(next), baseline, prior, request, target,
    report: { steps, conflicts, canApply, partial, results: results.map(({ id, pieceId, sourceVersion, resultVersion }) =>
      ({ id, pieceId, sourceVersion, resultVersion })) } };
}

export function currentWorkshopRequest(project: Project, target: WorkshopTarget, timeMs: number) {
  const previous = workshopReceipt(project, target);
  if (!previous) return captureGraphicWorkshop(project, target, timeMs);
  return { ...previous.request, acceptPartial: undefined, conflicts: undefined, saveAsTake: undefined };
}
