import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { flaVideoFrameAssetKey } from '../../shared/fla-video-clock';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { editorProjectStore } from '../stores/EditorProjectStore';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'asset.image.read' }>;

export async function readDesktopAssetImage(
  request: DesktopAutomationRendererRequest,
  command: Command,
  api: Pick<PandaStageBridge['assets'], 'readCanvasImage'>,
): Promise<DesktopAutomationResult> {
  const before = editorProjectStore.getSnapshot();
  const { session, assetId, sampleIndex } = command;
  const stale = { ok: false, code: 'STALE_SESSION', message: 'Read assets in the active Project session again.' } as const;
  if (!before || request.sessionId !== session.sessionId || before.project.id !== session.projectId ||
      editorProjectStore.getProjectInstanceId() !== session.instanceId) return stale;
  if (Date.now() >= request.deadlineMs) return { ok: false, code: 'TIMEOUT', message: 'Image observation expired.' };
  const asset = before.project.assets.find(value => value.id === assetId);
  if (!asset) return { ok: false, code: 'NOT_FOUND', message: 'This asset is not present in the active Project.' };
  if (asset.kind !== 'image' && asset.kind !== 'video' || asset.kind === 'image' && sampleIndex !== undefined) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Choose an image, or a video with a formal frame sample index.' };
  }
  if (!asset.sha256) return { ok: false, code: 'UNAVAILABLE', message: 'This asset has no verified image source.' };
  const sourceId = asset.kind === 'video' ? flaVideoFrameAssetKey(assetId, sampleIndex ?? 0) : asset.id;
  const response = await api.readCanvasImage({ projectRoot: before.projectRoot, assetId: sourceId, sha256: asset.sha256 });
  const after = editorProjectStore.getSnapshot();
  if (editorProjectStore.getProjectInstanceId() !== session.instanceId || after?.project.id !== session.projectId) return stale;
  if (after.project.assets.find(value => value.id === assetId)?.sha256 !== asset.sha256) {
    return { ok: false, code: 'REVISION_CONFLICT', message: 'The asset changed during image observation.' };
  }
  if (Date.now() >= request.deadlineMs) return { ok: false, code: 'TIMEOUT', message: 'Image observation expired.' };
  if (!response.ok) return { ok: false, code: 'COMMAND_FAILED', message: response.error.message };
  // Multiples of three allow concatenation without per-chunk base64 padding.
  const chunks: string[] = [];
  for (let offset = 0; offset < response.bytes.length; offset += 24_576) {
    chunks.push(btoa(String.fromCharCode(...response.bytes.subarray(offset, offset + 24_576))));
  }
  return { ok: true, data: { assetId, mimeType: response.mimeType, width: response.width, height: response.height,
    byteLength: response.byteLength, bytesBase64: chunks.join(''), ...(asset.kind === 'video' ? { sampleIndex: sampleIndex ?? 0 } : {}) } };
}
