import type { Project } from '../../domain/models/project';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import type { NormalizedOpaqueBounds } from '../../domain/services/RegionOcclusionCheckService';
import { readShotTake } from '../../domain/services/RehearsalChanges';
import { findVisibleImageBounds } from '../features/characters/characterAssemblyPreview';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'review.occlusion.check' }>;

export async function readSourcePixels(before: Pick<EditorProjectSnapshot, 'project' | 'projectRoot'>, assetId: string,
  api: Pick<PandaStageBridge['assets'], 'readCanvasImage'>) {
  const asset = before.project.assets.find(row => row.id === assetId);
  if (asset?.kind !== 'image' || !asset.sha256 || asset.width * asset.height > 4_194_304 ||
      !/^image\/(png|jpeg|webp|bmp|avif)$/iu.test(asset.mimeType)) return;
  const response = await api.readCanvasImage({ projectRoot: before.projectRoot, assetId, sha256: asset.sha256 });
  if (!response.ok || response.width * response.height > 4_194_304) return;
  const bitmap = await createImageBitmap(new Blob([new Uint8Array(response.bytes).buffer], { type: response.mimeType }));
  try {
    if (bitmap.width !== response.width || bitmap.height !== response.height) return;
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    try {
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) return;
      context.drawImage(bitmap, 0, 0);
      return context.getImageData(0, 0, canvas.width, canvas.height);
    } finally { canvas.width = 0; canvas.height = 0; }
  } finally { bitmap.close(); }
}

/** Ordinary bitmap transparency is measured from the verified source, not a
 * hand-authored rectangle. This is still geometric evidence, not a rendered
 * compositing/pixel proof. Unsupported sources return an explicit gap. */
export async function runRegionOcclusionSource(
  request: DesktopAutomationRendererRequest, command: Command,
  api: Pick<PandaStageBridge['assets'], 'readCanvasImage'>,
  run: (command: Command, unavailable: ReadonlySet<string>) => DesktopAutomationResult,
) {
  const before = editorProjectStore.getEditingSnapshot();
  if (!before || !before.project.shots.some(shot => shot.id === command.shotId) ||
      command.session.sessionId !== request.sessionId || command.session.projectId !== before.project.id ||
      command.session.instanceId !== editorProjectStore.getProjectInstanceId() ||
      command.expectedRevision !== before.revision || Date.now() >= request.deadlineMs) {
    return run(command, new Set()); // common dispatch returns precise guard result
  }
  const shot = before.project.shots.find(row => row.id === command.shotId)!;
  const takes = before.project.shotTakes?.find(row => row.shotId === shot.id);
  const compare = takes?.takes.find(row => row.id === command.compareTakeId && row.id !== takes.activeId);
  const layers = [shot, ...(compare ? [readShotTake(shot, compare.overrides)] : [])]
    .map(row => row.layers.find(layer => layer.id === command.occluderLayerId));
  const assets = new Set(layers.flatMap(layer => layer?.source.kind === 'asset' ? [layer.source.assetId] : []));
  const { bounds, unavailable } = await readOcclusionBounds(before.project, before.projectRoot, assets, api);
  // Guard against an asynchronous read being applied to another editing view.
  if (editorProjectStore.getEditingSnapshot()?.project !== before.project) return {
    ok: false, code: 'REVISION_CONFLICT', message: '工程或编辑视图已变化，请重新检查遮挡。',
  } as const;
  return run({ ...command, opaqueBoundsByAssetId: bounds }, unavailable);
}

export async function readOcclusionBounds(project: Project, projectRoot: string, assets: ReadonlySet<string>,
  api: Pick<PandaStageBridge['assets'], 'readCanvasImage'>, alpha?: Record<string, ImageData>) {
  const bounds: Record<string, NormalizedOpaqueBounds> = {}; // never treat caller hints as verified alpha
  const unavailable = new Set<string>();
  for (const assetId of assets) {
    const pixels = await readSourcePixels({ project, projectRoot }, assetId, api).catch(() => undefined);
    if (!pixels) {
      unavailable.add(assetId);
      continue;
    }
    if (alpha) alpha[assetId] = pixels;
    bounds[assetId] = findVisibleImageBounds(pixels.data, pixels.width, pixels.height, 1)
      ?? { x: 0, y: 0, width: 0, height: 0 };
  }
  return { bounds, unavailable };
}
