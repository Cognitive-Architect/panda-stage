import { LayerService } from '../../domain/services/LayerService';
import type { GraphicWorkshopRequest, WorkshopBatchInput } from '../../domain/models/graphicWorkshop';
import { listWorkshopTargets, planWorkshopBatch } from '../../domain/services/GraphicWorkshopBatch';
import { createWorkshopCache, currentWorkshopRequest, planGraphicWorkshop, type WorkshopTarget } from '../../domain/services/GraphicWorkshopService';
import { workshopAttachments, workshopDefinition, workshopLayer } from '../../domain/services/GraphicWorkshopPiece';
import type { GraphicPaletteInput, PaletteDrawingCache } from '../../domain/services/GraphicPaletteService';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { editorProjectStore as editor, type EditorProjectSnapshot } from '../stores/EditorProjectStore';

type ImageApi = Pick<PandaStageBridge['assets'], 'readCanvasImage'>;
type PaletteCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'graphic.palette.plan' | 'graphic.palette.apply' }>;

export function createGraphicPaletteSession(snapshot: EditorProjectSnapshot, api: ImageApi) {
  const service = new LayerService({ ownsValidatedSnapshot: project => editor.getSnapshot()?.project === project });
  const cache: PaletteDrawingCache = new Map();
  const assets = new Map(snapshot.project.assets.map(asset => [asset.id, asset]));
  const sources = new Map<string, string>();
  const read = async (assetId: string) => {
    if (sources.has(assetId)) return sources.get(assetId);
    const asset = assets.get(assetId);
    if (asset?.kind !== 'image' || asset.mimeType !== 'image/svg+xml' || !asset.sha256) return;
    const image = await api.readCanvasImage({ projectRoot: snapshot.projectRoot, assetId, sha256: asset.sha256 });
    if (!image.ok) return;
    if (image.assetId !== assetId || image.mimeType !== 'image/svg+xml') throw Error('读取的图形与所选元件不符。');
    const svg = new TextDecoder('utf-8', { fatal: true }).decode(image.bytes);
    sources.set(assetId, svg);
    return svg;
  };
  const plan = (input: GraphicPaletteInput) => service.planGraphicPalette(snapshot.project, input, read, cache);
  function apply(preview: Awaited<ReturnType<typeof plan>>) {
    for (const id of sources.keys()) editor.assertAssetNotDeleting(id);
    return editor.editProjectWithResult(() => preview, {
      label: '元件配色',
      guard: { snapshot, onStale: () => Error('工程已变化，请重新取色。') },
    }).changed;
  }
  const checkImage = async (assetId: string) => {
    const asset = assets.get(assetId);
    if (asset?.kind !== 'image' || !asset.sha256) throw Error('请检查图片版本。');
    const image = await api.readCanvasImage({ projectRoot: snapshot.projectRoot, assetId, sha256: asset.sha256 });
    if (!image.ok || image.assetId !== assetId) throw Error('部件图像缺失或已替换。');
  };
  const workshopCache = createWorkshopCache(checkImage);
  const workshop = (target: WorkshopTarget, request: GraphicWorkshopRequest, author: 'workbench'|'assistant') =>
    planGraphicWorkshop(snapshot.project, target, request, read, author, workshopCache);
  const batch = (target: WorkshopTarget, input: WorkshopBatchInput, author: 'workbench'|'assistant') =>
    planWorkshopBatch(snapshot.project, target, input, read, author, workshopCache);
  async function verifyWorkshop(preview: Awaited<ReturnType<typeof workshop | typeof batch>>) {
    if (!preview.report.canApply) throw Error('请先处理配方缺口或选择采用成功部分。');
    const ids = new Set(sources.keys());
    if ('images' in preview) preview.images.forEach(id => ids.add(id));
    else for (const row of preview.report.results) {
      const source = row.pieceId && workshopLayer(preview.project, { shotId: preview.target.shotId, layerId: row.pieceId })?.source;
      if (source && source.kind === 'asset') ids.add(source.assetId);
    }
    for (const id of ids) await checkImage(id);
    return () => {
      for (const id of ids) editor.assertAssetNotDeleting(id);
      return editor.editProjectWithResult(() => ({ project: preview.project, value: preview.report }), {
        label: '加工配方', guard: { snapshot, onStale: () => Error('工程已变化，请重新预览。') },
      }).changed;
    };
  }
  return { plan, apply, workshop, batch, verifyWorkshop };
}

export async function runDesktopGraphicPalette(request: DesktopAutomationRendererRequest, command: PaletteCommand,
  api: ImageApi, canCommit: () => boolean): Promise<DesktopAutomationResult> {
  const before = editor.getSnapshot();
  const expired = { ok: false, code: 'TIMEOUT', message: '元件配色已超时。' } as const;
  const stale = { ok: false, code: 'STALE_SESSION', message: '工程会话已切换，请重新读取。' } as const;
  const conflict = { ok: false, code: 'REVISION_CONFLICT', message: '工程已变化，请重新取色。' } as const;
  const matches = () => request.sessionId === command.session.sessionId &&
    editor.getSnapshot()?.project.id === command.session.projectId &&
    editor.getProjectInstanceId() === command.session.instanceId;
  if (Date.now() >= request.deadlineMs) return expired;
  if (!before || !matches()) return stale;
  if (before.revision !== command.expectedRevision) return conflict;
  try {
    editor.assertProjectOperationIdle();
    const session = createGraphicPaletteSession(before, api);
    const target = { shotId: command.shotId, layerId: command.layerId, animationId: command.animationId };
    if (command.name === 'graphic.palette.plan' && command.captureWorkshopAtMs !== undefined) {
      const layer = workshopLayer(before.project, target);
      if (!layer || workshopDefinition(before.project, layer)?.id !== target.animationId) throw Error('请重新选择原件。');
      return { ok: true, data: { command: command.name, layerId: command.layerId, changed: false, revision: before.revision,
        workshop: currentWorkshopRequest(before.project, target, command.captureWorkshopAtMs),
        batchTargets: listWorkshopTargets(before.project, target),
        batches: before.project.graphicWorkshopBatches?.filter(row => row.definitionId === target.animationId)
          .map(({ id, name, reason, entries }) => ({ id, name, reason, count: entries.length })),
        attachments: workshopAttachments(before.project, target, command.captureWorkshopAtMs) } };
    }
    if (command.workshop || command.batch) {
      const preview = command.batch ? await session.batch(target, command.batch, 'assistant')
        : await session.workshop(target, command.workshop!, 'assistant');
      const commit = command.name === 'graphic.palette.apply' && preview.report.canApply ? await session.verifyWorkshop(preview) : undefined;
      if (Date.now() >= request.deadlineMs) return expired;
      if (!matches()) return stale;
      if (editor.getSnapshot() !== before) return conflict;
      if (commit && !canCommit()) return { ok: false, code: 'UNAVAILABLE', message: '编辑器正在操作，未应用加工。' };
      const changed = commit?.() ?? false;
      return { ok: true, data: { command: command.name, layerId: command.layerId, changed,
        ...('request' in preview ? { workshop: preview.report, recipe: preview.request } : { batch: preview.report }),
        revision: editor.getSnapshot()!.revision } };
    }
    const preview = await session.plan(command);
    if (Date.now() >= request.deadlineMs) return expired;
    if (!matches()) return stale;
    if (editor.getSnapshot() !== before) return conflict;
    let changed = false;
    if (command.name === 'graphic.palette.apply' && preview.value.changedFrames) {
      if (!canCommit()) return { ok: false, code: 'UNAVAILABLE', message: '编辑器正在操作，未应用配色。' };
      changed = session.apply(preview);
    }
    // A plan may contain a proposed new step. Only list recipes that actually exist in the editor.
    const recipes = editor.getSnapshot()!.project.shots.find(s => s.id === command.shotId)
      ?.layers.find(l => l.id === command.layerId)?.flaGraphicPaletteSteps ?? [];
    return { ok: true, data: { command: command.name, layerId: command.layerId, ...preview.value, recipes, changed,
      revision: editor.getSnapshot()!.revision } };
  } catch (error) {
    return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : '未能应用配色。' };
  }
}
