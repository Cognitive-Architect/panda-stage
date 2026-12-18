import { isFlaGraphicDefinition } from '../../domain/models/animation';
import { resolveFlaGraphicPreviewTimeline } from '../../domain/selectors/animationSourceTimeline';
import { readFlaGraphicFramePreview } from '../features/assets/flaGraphicFramePreview';
import type { DesktopAutomationRendererRequest, DesktopAutomationResult } from '../../shared/desktop-automation-api';
import { flaVideoFrameAssetKey, resolveImageSequenceReferenceFrame, resolveVideoReferenceFrame } from '../../shared/fla-video-clock';
import type { PandaStageBridge } from '../../shared/ipc/panda-stage-bridge';
import { editorProjectStore } from '../stores/EditorProjectStore';

type Command = Extract<DesktopAutomationRendererRequest['command'], { name: 'asset.image.read' }>;

export async function readDesktopAssetImage(
  request: DesktopAutomationRendererRequest,
  command: Command,
  api: Pick<PandaStageBridge['assets'], 'readCanvasImage'>,
): Promise<DesktopAutomationResult> {
  const before = editorProjectStore.getSnapshot();
  const { session, assetId, sampleIndex, sourceTimeMs, imageSequence } = command;
  const stale = { ok: false, code: 'STALE_SESSION', message: 'Read assets in the active Project session again.' } as const;
  if (!before || request.sessionId !== session.sessionId || before.project.id !== session.projectId ||
      editorProjectStore.getProjectInstanceId() !== session.instanceId) return stale;
  if (Date.now() >= request.deadlineMs) return { ok: false, code: 'TIMEOUT', message: 'Image observation expired.' };
  const invalidFrame = { ok: false, code: 'INVALID_REQUEST', message: 'This frame is outside the source display interval.' } as const;
  if (imageSequence && (imageSequence.assetIds[0] !== assetId || imageSequence.assetIds.some(id =>
    !before.project.assets.some(value => value.id === id && value.kind === 'image' && value.sha256)))) return invalidFrame;
  const sequenceFrame = imageSequence
    ? resolveImageSequenceReferenceFrame(imageSequence.assetIds.length, imageSequence.fps, { sampleIndex, sourceTimeMs }) : null;
  if (imageSequence && !sequenceFrame) return invalidFrame;
  const imageId = imageSequence && sequenceFrame ? imageSequence.assetIds[sequenceFrame.sampleIndex] : assetId;
  const asset = before.project.assets.find(value => value.id === imageId);
  if (!asset) return { ok: false, code: 'NOT_FOUND', message: 'This asset is not present in the active Project.' };
  if (asset.kind !== 'image' && asset.kind !== 'video' || asset.kind === 'image' && !sequenceFrame && (sampleIndex !== undefined || sourceTimeMs !== undefined)) {
    return { ok: false, code: 'INVALID_REQUEST', message: 'Choose an image, or a video with a formal frame sample index.' };
  }
  if (!asset.sha256) return { ok: false, code: 'UNAVAILABLE', message: 'This asset has no verified image source.' };
  const referenceFrame = asset.kind === 'video' ? resolveVideoReferenceFrame(asset.videoTiming, { sampleIndex, sourceTimeMs }) : sequenceFrame;
  if (asset.kind === 'video' && !referenceFrame) {
    return invalidFrame;
  }
  const sourceId = asset.kind === 'video' && referenceFrame ? flaVideoFrameAssetKey(assetId, referenceFrame.sampleIndex) : asset.id;
  const response = await api.readCanvasImage({ projectRoot: before.projectRoot, assetId: sourceId, sha256: asset.sha256 });
  const after = editorProjectStore.getSnapshot();
  if (editorProjectStore.getProjectInstanceId() !== session.instanceId || after?.project.id !== session.projectId) return stale;
  if (after.project.assets.find(value => value.id === imageId)?.sha256 !== asset.sha256) {
    return { ok: false, code: 'REVISION_CONFLICT', message: 'The asset changed during image observation.' };
  }
  if (Date.now() >= request.deadlineMs) return { ok: false, code: 'TIMEOUT', message: 'Image observation expired.' };
  if (!response.ok) return { ok: false, code: 'COMMAND_FAILED', message: response.error.message };
  return { ok: true, data: { assetId: asset.id, mimeType: response.mimeType, width: response.width, height: response.height,
    byteLength: response.byteLength, bytesBase64: encodeImage(response.bytes), ...(referenceFrame ? { ...referenceFrame, sourceSha256: asset.sha256, ...(sequenceFrame ? { sequenceAssetId: assetId } : {}) } : {}) } };
}

function encodeImage(bytes: Uint8Array): string {
  const chunks: string[] = [];
  // Multiples of three allow concatenation without padding between chunks.
  for (let offset = 0; offset < bytes.length; offset += 24_576) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24_576))));
  }
  return chunks.join('');
}

type AnimationCommand = Extract<DesktopAutomationRendererRequest['command'], { name: 'animation.frame.read' }>;

export async function readDesktopAnimationFrame(
  request: DesktopAutomationRendererRequest,
  command: AnimationCommand,
  api: Pick<PandaStageBridge['assets'], 'readCanvasImage'>,
): Promise<DesktopAutomationResult> {
  const before = editorProjectStore.getSnapshot();
  const { session, animationId, frameIndex = 0 } = command;
  const matchesSession = () => request.sessionId === session.sessionId &&
    editorProjectStore.getSnapshot()?.project.id === session.projectId &&
    editorProjectStore.getProjectInstanceId() === session.instanceId;
  const stale = { ok: false, code: 'STALE_SESSION', message: 'Read animations in the active Project session again.' } as const;
  const expired = { ok: false, code: 'TIMEOUT', message: 'Animation frame observation expired.' } as const;
  if (!before || !matchesSession()) return stale;
  if (Date.now() >= request.deadlineMs) return expired;
  const animation = before.project.animations.find(item => item.id === animationId);
  if (!animation) return { ok: false, code: 'NOT_FOUND', message: 'This animation is not present in the active Project.' };
  const timeline = resolveFlaGraphicPreviewTimeline(animation);
  if (frameIndex >= timeline.totalFrames) return { ok: false, code: 'INVALID_REQUEST', message: 'The index is outside the animation preview timeline.' };
  const { frameOrdinal, internalTimeMs } = timeline.sampleAtFrameIndex(frameIndex);
  let sample: { bytes: Uint8Array; mimeType: string; width: number; height: number };
  let renderKind: 'native-graphic' | 'raster-frame';
  try {
    if (isFlaGraphicDefinition(animation)) {
      const preview = await readFlaGraphicFramePreview(animation, before.project, before.projectRoot, frameOrdinal, internalTimeMs, api, true);
      sample = preview;
      renderKind = preview.structured ? 'native-graphic' : 'raster-frame';
    } else {
      const frame = animation.frames.find(item => item.ordinal === frameOrdinal);
      const asset = before.project.assets.find(item => item.id === frame?.assetId);
      if (asset?.kind !== 'image' || !asset.sha256 || asset.sha256 !== frame?.sha256) {
        return { ok: false, code: 'UNAVAILABLE', message: 'The selected animation frame has no verified image asset.' };
      }
      const response = await api.readCanvasImage({ projectRoot: before.projectRoot, assetId: asset.id, sha256: asset.sha256 });
      if (!response.ok) return { ok: false, code: 'COMMAND_FAILED', message: response.error.message };
      sample = response;
      renderKind = 'raster-frame';
    }
  } catch (error) {
    return { ok: false, code: 'COMMAND_FAILED', message: error instanceof Error ? error.message : 'The animation frame could not be rendered.' };
  }
  if (!matchesSession()) return stale;
  // Both node edits and image dependencies come from the same immutable Project snapshot.
  if (editorProjectStore.getSnapshot()?.revision !== before.revision) {
    return { ok: false, code: 'REVISION_CONFLICT', message: 'The Project changed during animation frame observation.' };
  }
  if (Date.now() >= request.deadlineMs) return expired;
  return { ok: true, data: { animationId, frameIndex, frameOrdinal, totalFrames: timeline.totalFrames, renderKind,
    ...(internalTimeMs !== undefined ? { internalTimeMs } : {}), mimeType: sample.mimeType,
    width: sample.width, height: sample.height, byteLength: sample.bytes.byteLength, bytesBase64: encodeImage(sample.bytes) } };
}
