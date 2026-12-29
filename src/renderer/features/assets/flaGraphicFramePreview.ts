import { evaluateFlaGraphicVisual, type EvaluatedFlaGraphicVisual, type Project, type ProjectAnimationDefinition } from '../../../domain';
import { CanvasImageResourceSession, type CanvasImageState } from '../canvas/canvasImageResources';
import type { AssetCanvasImageSourceChanges } from '../../../shared/asset-canvas-image-api';
import type { PandaStageBridge } from '../../../shared/ipc/panda-stage-bridge';
import { renderFlaGraphicCanvas } from '../canvas/flaGraphicCanvasRenderer';
import { createAnimationImageBlob } from './animationImageBytes';
import type { PreviewRect } from './animationPreviewGeometry';
import { flaGraphicImageReference, isFlaGraphicNodeTransformable } from '../../../domain/models/flaGraphicStructure';
import type { EvaluatedFlaGraphicNode } from '../../../domain/evaluate-fla-graphic';

export interface FrameComparison {
  reference?: HTMLImageElement;
  loss: string;
  incomplete: boolean;
}

function compareParts(visual: EvaluatedFlaGraphicVisual, images: CanvasImageState['images']): FrameComparison {
  const flat = new Set<string>();
  const missing = new Set<string>();
  function inspect(node: EvaluatedFlaGraphicNode, layer: string) {
    const source = node.source;
    if (!node.staticText && !node.vectorVisual) {
      const image = flaGraphicImageReference(source);
      if (image?.drawable && !images.has(image.id)) missing.add(layer);
      else if (source.type === 'opaque' && source.fallbackScope && !source.editableText && !isFlaGraphicNodeTransformable(source)) flat.add(layer);
    }
    for (const child of node.children) inspect(child, layer);
  }
  for (const layer of visual.layers ?? []) for (const node of layer.nodes) inspect(node, layer.name);
  const loss = [
    missing.size && `${[...missing].join('、')} · 缺图`,
    flat.size && `${[...flat].join('、')} · 局部画面不可拆改`,
  ].filter(Boolean).join('　');
  return { loss, incomplete: missing.size > 0 };
}

/** A preview dialog draws the live parts directly. Keep only the current
 * frame's sources, so a walk can reuse its shoes without encoding a PNG. */
export class GraphicPlaybackImages {
  private readonly session = new CanvasImageResourceSession();
  private cancel?: () => void;
  private sources = new Map<string, string>();

  async draw(visual: EvaluatedFlaGraphicVisual, project: Project, projectRoot: string, referenceSha?: string) {
    this.cancel?.();
    const assets = visual.resourceAssetIds.flatMap(id => {
      const asset = project.assets.find(row => row.id === id && row.kind === 'image');
      return asset?.sha256 ? [{ id, sha256: asset.sha256 }] : [];
    });
    // Wait for the imported frame and current parts in the same cancellable request.
    const reference = referenceSha && visual.frameAssetId
      ? project.assets.find(asset => asset.id === visual.frameAssetId && asset.kind === 'image' && asset.sha256 === referenceSha)
      : undefined;
    if (reference?.sha256 && !assets.some(asset => asset.id === reference.id)) {
      assets.push({ id: reference.id, sha256: reference.sha256 });
    }
    this.sources = new Map(assets.map(asset => [asset.id, asset.sha256]));
    const images = await new Promise<CanvasImageState['images']>((resolve, reject) => {
      this.cancel = () => reject(new Error('Animation frame superseded.'));
      const ready = (state: CanvasImageState) => {
        if (!assets.every(({ id, sha256 }) => state.sourceKeys.get(id) === sha256 || state.missing.has(id))) return;
        this.cancel = undefined;
        resolve(state.images);
      };
      this.session.reconcile({ contextKey: projectRoot, projectRoot, assets }, ready);
      ready(this.session.getSnapshot());
    });
    const surface = renderFlaGraphicCanvas(visual, images);
    if (!surface) throw new Error('FLA Graphic structure could not be rendered.');
    const comparison = referenceSha ? {
      ...compareParts(visual, images),
      reference: reference ? images.get(reference.id) : undefined,
    } : null;
    return { ...surface, comparison };
  }

  invalidate(projectRoot: string, changes: AssetCanvasImageSourceChanges): boolean {
    if (!changes.some(row => row.projectRoot === projectRoot && this.sources.get(row.assetId) === row.sha256)) return false;
    this.session.invalidateSourceChanges(changes);
    return true;
  }

  dispose(): void {
    this.cancel?.();
    this.session.dispose();
  }
}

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
