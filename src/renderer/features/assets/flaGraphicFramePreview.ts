import { evaluateFlaGraphicVisual, type Project, type ProjectAnimationDefinition } from '../../../domain';
import type { PandaStageBridge } from '../../../shared/ipc/panda-stage-bridge';
import { renderFlaGraphicCanvas } from '../canvas/flaGraphicCanvasRenderer';
import { createAnimationImageBlob } from './animationImageBytes';
import type { PreviewRect } from './animationPreviewGeometry';

async function canvasPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((value) => {
      if (value) resolve(value);
      else reject(new Error('FLA Graphic preview could not be encoded.'));
    }, 'image/png');
  });
  return new Uint8Array(await blob.arrayBuffer());
}

export async function decodeCanvasImage(
  bytes: Uint8Array,
  mimeType: string,
): Promise<HTMLImageElement> {
  const objectUrl = URL.createObjectURL(
    createAnimationImageBlob(bytes, mimeType),
  );
  try {
    const image = new Image();
    image.decoding = 'async';
    image.src = objectUrl;
    await new Promise<void>((resolve, reject) => {
      if (image.complete && image.naturalWidth > 0) {
        resolve();
        return;
      }
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('FLA Graphic preview image could not be decoded.'));
    });
    return image;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function readFlaGraphicFramePreview(
  animation: Extract<ProjectAnimationDefinition, { kind: 'fla-graphic' }>,
  project: Project,
  projectRoot: string,
  frameOrdinal: number,
  internalTimeMs?: number,
  assets: Pick<PandaStageBridge['assets'], 'readCanvasImage'> = window.pandaStage.assets,
  requireComplete = false,
): Promise<{
  bytes: Uint8Array;
  mimeType: string;
  structured: boolean;
  width: number;
  height: number;
  rasterRect?: PreviewRect;
  visibleRect?: PreviewRect | null;
}> {
  const frame = animation.frames.find((candidate) => candidate.ordinal === frameOrdinal);
  if (!frame) throw new Error('The selected FLA Graphic frame is unavailable.');
  const visual = evaluateFlaGraphicVisual({
    definition: animation,
    frameOrdinal,
    mode: 'definition',
    internalTimeMs,
  });
  if (!visual?.structureFrame) {
    const frameAsset = frame.assetId
      ? project.assets.find((asset) => asset.id === frame.assetId)
      : undefined;
    if (
      !frameAsset || frameAsset.kind !== 'image' ||
      frameAsset.sha256 !== frame.sha256
    ) {
      throw new Error('The selected FLA Graphic frame asset is missing or changed.');
    }
    const frameResponse = await assets.readCanvasImage({
      projectRoot,
      assetId: frameAsset.id,
      sha256: frame.sha256 ?? '',
    });
    if (!frameResponse.ok) throw new Error(frameResponse.error.message);
    return {
      bytes: frameResponse.bytes,
      mimeType: frameResponse.mimeType,
      structured: false,
      width: frameResponse.width,
      height: frameResponse.height,
    };
  }

  const images = new Map<string, HTMLImageElement>();
  const imageEntries = await Promise.all(visual.resourceAssetIds.map(async (assetId) => {
    const asset = project.assets.find(
      (candidate) => candidate.id === assetId && candidate.kind === 'image',
    );
    if (!asset?.sha256) return null;
    try {
      const response = await assets.readCanvasImage({
        projectRoot,
        assetId: asset.id,
        sha256: asset.sha256,
      });
      if (!response.ok) return null;
      return [asset.id, await decodeCanvasImage(response.bytes, response.mimeType)] as const;
    } catch {
      return null;
    }
  }));
  for (const entry of imageEntries) {
    if (entry) images.set(entry[0], entry[1]);
  }
  if (requireComplete && visual.resourceAssetIds.some(id => !images.has(id))) {
    throw new Error('A required Graphic image is unavailable; a complete preview cannot be rendered.');
  }
  const canvas = renderFlaGraphicCanvas(visual, images);
  if (!canvas) throw new Error('FLA Graphic structure could not be rendered.');
  return {
    bytes: await canvasPngBytes(canvas.canvas),
    mimeType: 'image/png',
    structured: true,
    width: canvas.canvas.width,
    height: canvas.canvas.height,
    rasterRect: canvas.rect,
    visibleRect: canvas.visibleRect,
  };
}
