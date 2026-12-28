import { commandsToSvgPathD } from '../../domain/fla-shape-vector';
import type { NativeBitmapTraceOptions } from '../../domain/models/nativeBitmapTrace';
import { createNativeGraphicFromSvgPlan } from '../../domain/services/NativeGraphicDefinitionService';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';

type ImageApi = Pick<PandaStageBridge['assets'], 'readCanvasImage'>;
type BitmapCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'graphic.native.trace.plan' | 'graphic.native.trace.apply' }>;

export async function previewNativeBitmapTrace(snapshot: EditorProjectSnapshot, assetId: string, settings: NativeBitmapTraceOptions, api: ImageApi) {
  const asset = snapshot.project.assets.find(row => row.id === assetId);
  if (asset?.kind !== 'image' || !asset.sha256) throw new Error('请选择工程中有已验证原图的位图素材。');
  const response = await api.readCanvasImage({ projectRoot: snapshot.projectRoot, assetId, sha256: asset.sha256 });
  if (!response.ok) throw new Error(response.error.message);
  if (!/^image\/(png|jpeg|webp|gif|bmp|avif)$/iu.test(response.mimeType)) throw new Error('只描摹位图素材，SVG 请用可编辑几何导入。');
  const maxSide = 512;
  const full = { width: response.width, height: response.height };
  const ratio = Math.min(1, maxSide / Math.max(full.width, full.height));
  const width = Math.max(1, Math.round(full.width * ratio)), height = Math.max(1, Math.round(full.height * ratio));
  const source = await createImageBitmap(new Blob([new Uint8Array(response.bytes).buffer], { type: response.mimeType }),
    { resizeWidth: width, resizeHeight: height, resizeQuality: 'high' });
  try {
    const { traceBitmapToNativeGraphic } = await import('../../domain/native-bitmap-trace');
    const sample = document.createElement('canvas');
    sample.width = width;
    sample.height = height;
    const context = sample.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('位图像素读取未就绪。');
    context.drawImage(source, 0, 0, width, height);
    return { plan: traceBitmapToNativeGraphic(context.getImageData(0, 0, width, height), full, settings),
      name: `${asset.name} · 矢量描摹` };
  } finally { source.close(); }
}

export async function runDesktopNativeBitmapTrace(request: DesktopAutomationRendererRequest, command: BitmapCommand,
  api: ImageApi, canCommit: () => boolean): Promise<DesktopAutomationResult> {
  const before = editorProjectStore.getSnapshot();
  const matchesSession = () => request.sessionId === command.session.sessionId &&
    editorProjectStore.getSnapshot()?.project.id === command.session.projectId &&
    editorProjectStore.getProjectInstanceId() === command.session.instanceId;
  const stale = { ok: false, code: 'STALE_SESSION', message: '工程会话已切换，请重新读取。' } as const;
  const expired = { ok: false, code: 'TIMEOUT', message: '描摹请求已超时。' } as const;
  const conflict = { ok: false, code: 'REVISION_CONFLICT', message: '工程或原图已变化，请重新比较描摹结果。' } as const;
  if (Date.now() >= request.deadlineMs) return expired;
  if (!before || !matchesSession()) return stale;
  if (before.revision !== command.expectedRevision) return conflict;
  try {
    editorProjectStore.assertProjectOperationIdle();
    const { plan, name } = await previewNativeBitmapTrace(before, command.assetId, command.settings, api);
    if (Date.now() >= request.deadlineMs) return expired;
    if (!matchesSession()) return stale;
    if (editorProjectStore.getSnapshot()?.revision !== before.revision) return conflict;
    const report = { command: command.name, sourceAssetId: command.assetId, width: plan.width, height: plan.height,
      elements: plan.shapes.length, colors: [...new Set(plan.shapes.map(shape => shape.region.fill.color))], warnings: plan.warnings };
    if (command.name === 'graphic.native.trace.plan') {
      let budget = 60_000;
      const contours = plan.shapes.flatMap(shape => {
        const d = shape.region.contours.map(row => commandsToSvgPathD(row.commands)).join(' ');
        if (d.length > budget) return [];
        budget -= d.length;
        return [{ d, color: shape.region.fill.color, transform: shape.matrix }];
      });
      return { ok: true, data: { ...report, revision: before.revision, contours, truncated: contours.length < plan.shapes.length } };
    }
    if (!canCommit()) return { ok: false, code: 'UNAVAILABLE', message: '编辑器正在操作，未提交描摹。' };
    const imported = editorProjectStore.editProjectWithResult(project => {
      const result = createNativeGraphicFromSvgPlan(project, plan, { name: command.title ?? name });
      return { project: result.project, value: result.animationId };
    }, '确认位图描摹');
    return { ok: true, data: { ...report, revision: editorProjectStore.getSnapshot()!.revision, animationId: imported.value } };
  } catch (error) {
    return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : '未能描摹位图。' };
  }
}
