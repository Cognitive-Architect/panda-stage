import { isGeometricParticleAppearance } from '../../../domain/models/particleEmitter';
import {
  compareCameraDrawingLayers,
  resolveLayerCameraTransform,
  resolveRuntimeImageAsset,
  visualPartRenderTransform,
  type CameraView,
  type EditorStageRenderModel,
  type EvaluatedFlaGraphicVisual,
  type EvaluatedShot,
  type LayerVisualPart,
  type Project,
} from '../../../domain';
import type { CharacterPropOcclusionSplit } from '../../../domain/selectors/propOcclusionSplit';
import type { StageLayerRenderInstruction } from '../../../shared/stage/layer-render-contract';
import type {
  RenderModelAsset,
  StageRenderLayer,
  StageRenderModel,
  StageRenderPart,
} from '../../../shared/stage/render-model';
import { buildStageHistoryGroups } from '../../../shared/stage/render-model';
import { canDirectPaintModel } from '../../stage/direct-painter/canDirectPaint';
import type { DirectPaintFrameOptions } from '../../stage/direct-painter/DirectStagePainter';
import { canvasImageForSource, canvasImageResourceKey } from './canvasImageResources';

export interface BuildEditorDirectStageInput {
  readonly project: Project;
  readonly stageModel: EditorStageRenderModel;
  readonly evaluatedShot: EvaluatedShot;
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly displayCamera?: CameraView;
  readonly currentReadyImages: ReadonlyMap<string, HTMLImageElement>;
  readonly imagesByResourceKey: ReadonlyMap<string, HTMLImageElement>;
  readonly visualSourceKeysByLayer?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly hasCoverageMasks: boolean;
  readonly hasOcclusionSplits?: boolean;
}

export type EditorDirectStagePlan =
  | {
      readonly supported: true;
      readonly model: StageRenderModel;
      readonly borrowedImages: ReadonlyMap<string, HTMLImageElement>;
    }
  | {
      readonly supported: false;
      readonly reason: string;
    };

type ReadyPlan = Extract<EditorDirectStagePlan, { supported: true }>;

function serializeOcclusionSplit(
  occlusionSplit: CharacterPropOcclusionSplit | null | undefined,
) {
  if (
    !occlusionSplit ||
    (occlusionSplit.hiddenPartIdsByCharacterId.size === 0 &&
      occlusionSplit.frontOverlaysAfterPropId.size === 0)
  ) {
    return null;
  }
  const hidden = [...occlusionSplit.hiddenPartIdsByCharacterId.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([layerId, partIds]) => [layerId, [...partIds].sort()]);
  const front = [...occlusionSplit.frontOverlaysAfterPropId.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([propId, overlays]) => [
      propId,
      overlays.map((overlay) => [
        overlay.characterLayerId,
        [...overlay.characterPartIds].sort(),
      ]),
    ]);
  return { hidden, front };
}

// The painter consumes evaluated poses and mouth images in drawing order.
// Keep clocks, source tracks and dense deformation meshes out of the comparison.
export function editorPlaybackFrame(plan: ReadyPlan, options: DirectPaintFrameOptions) {
  const { shotId, width, height, layers } = plan.model;
  if (layers.some(layer => layer.pinWarp || layer.parts.some(part => part.bitmapSkin))) return;
  const poses = layers.map(layer => layer.layeredCharacterAction || layer.talkingAnimationElapsedMs !== undefined
    ? { ...layer, layeredCharacterAction: undefined, talkingAnimationElapsedMs: undefined }
    : layer);
  const normalizedOptions = options.occlusionSplit
    ? { ...options, occlusionSplit: serializeOcclusionSplit(options.occlusionSplit) }
    : options;
  // Native drawings contain entire vector trees, often twice (visual and
  // render part). They are immutable for the life of an evaluated snapshot.
  // A new evaluation can conservatively repaint, even with the same asset ID.
  const graphics: EvaluatedFlaGraphicVisual[] = [];
  const drawing = JSON.stringify([shotId, width, height, poses, normalizedOptions], (key, value: unknown) =>
    key === 'flaGraphic' && value ? graphics.push(value as EvaluatedFlaGraphicVisual) : value);
  return { drawing, graphics, images: plan.borrowedImages };
}

type PlaybackFrame = ReturnType<typeof editorPlaybackFrame>;
export function sameEditorPlaybackFrame(before: PlaybackFrame, after: PlaybackFrame) {
  if (!before || !after || before.drawing !== after.drawing || before.images.size !== after.images.size) return false;
  if (before.graphics.length !== after.graphics.length ||
      before.graphics.some((graphic, i) => graphic !== after.graphics[i])) return false;
  for (const [key, image] of after.images) if (before.images.get(key) !== image) return false;
  return true;
}

function buildLocalPartRender(
  part: LayerVisualPart,
  visible: boolean,
): StageLayerRenderInstruction {
  const transform = visualPartRenderTransform(part);
  return {
    id: part.partId,
    assetId: part.assetId ?? part.partId,
    isBackground: false,
    listening: false,
    x: transform.x,
    y: transform.y,
    width: part.localRect.width,
    height: part.localRect.height,
    offsetX: transform.offsetX,
    offsetY: transform.offsetY,
    scaleX: transform.scaleX,
    scaleY: transform.scaleY,
    rotationDeg: transform.rotation,
    ...(transform.skewX === undefined ? {} : { skewX: transform.skewX }),
    ...(transform.skewY === undefined ? {} : { skewY: transform.skewY }),
    opacity: part.opacity ?? 1,
    visible,
    zIndex: part.ownerZIndex,
    coverScale: null,
  };
}

function borrowFlaGraphicResources(
  flaGraphic: EvaluatedFlaGraphicVisual,
  layerSourceKeys: ReadonlyMap<string, string> | undefined,
  input: BuildEditorDirectStageInput,
  borrowedImages: Map<string, HTMLImageElement>,
): boolean {
  for (const resourceAssetId of flaGraphic.resourceAssetIds) {
    const sourceKey = layerSourceKeys?.get(resourceAssetId);
    const img = canvasImageForSource(resourceAssetId, sourceKey, input.currentReadyImages, input.imagesByResourceKey);
    // The direct painter shares one raw-id map for all embedded bitmaps.
    // Konva can supply a separate version map to each layer.
    const existing = borrowedImages.get(resourceAssetId);
    if (!img || (existing && existing !== img)) return false;
    borrowedImages.set(resourceAssetId, img);
  }
  return true;
}

/**
 * Pure adapter that projects the editor's already-evaluated EditorStageRenderModel
 * into a headless StageRenderModel + borrowed decoded image map for DirectStagePainter.
 * Performs zero duplicate shot evaluation and zero image fetches (preserving C5
 * single-use panda-asset:// tickets). Any unsupported feature cleanly returns
 * `{ supported: false }` so Konva renders the frame unchanged.
 */
export function buildEditorDirectStagePlan(
  input: BuildEditorDirectStageInput,
): EditorDirectStagePlan {
  if (input.hasCoverageMasks) return { supported: false, reason: 'coverage-masks' };

  const sortedLayers = [...input.stageModel.layers].sort((a, b) =>
    compareCameraDrawingLayers(a.evaluated, b.evaluated),
  );
  const borrowedImages = new Map<string, HTMLImageElement>();
  const renderLayers: StageRenderLayer[] = [];

  for (const stageLayer of sortedLayers) {
    const { layer, evaluated, render, visual } = stageLayer;
    if (!render.visible || render.opacity <= 0) continue;
    if (evaluated.control) continue;
    // Editor displays visible mask-layers at 0.35 opacity as authoring aids; defer to Konva.
    if (evaluated.coverageMask?.role === 'mask-layer') {
      return { supported: false, reason: 'mask-layer-visible' };
    }
    if (
      resolveLayerCameraTransform(
        evaluated,
        input.displayCamera,
        input.stageWidth,
        input.stageHeight,
      ) === null
    ) {
      continue;
    }
    const layerSourceKeys = input.visualSourceKeysByLayer?.get(layer.id);
    if (visual.flaGraphic) {
      if (evaluated.pinWarp) {
        return { supported: false, reason: 'fla-graphic-pin-warp' };
      }
      if (!borrowFlaGraphicResources(visual.flaGraphic, layerSourceKeys, input, borrowedImages)) {
        return { supported: false, reason: 'fla-graphic-resource-not-ready' };
      }
    }

    const parts: StageRenderPart[] = [];
    for (const part of visual.parts) {
      if (part.visible === false) continue;
      if (part.nestedGroup) return { supported: false, reason: 'nested-group' };
      if (part.particleBatch?.textureIds?.length) return { supported: false, reason: 'particle-sequence' };

      if (part.flaGraphic) {
        if (evaluated.pinWarp || part.bitmapSkin) {
          return { supported: false, reason: 'fla-graphic-part-warp' };
        }
        if (!borrowFlaGraphicResources(part.flaGraphic, layerSourceKeys, input, borrowedImages)) {
          return { supported: false, reason: 'fla-graphic-resource-not-ready' };
        }
      }

      // A standalone structured drawing lives on the layer. Its single part
      // supplies geometry, with a baked frame only if the drawing uses it.
      const graphic = part.slot === 'single' ? visual.flaGraphic : undefined;
      const geometryOnly = graphic?.structureFrame && (!part.assetId ||
        (graphic.frameAssetId === part.assetId && !graphic.resourceAssetIds.includes(part.assetId)));
      if (!part.assetId || geometryOnly) {
        if (!part.flaGraphic && !geometryOnly && !isGeometricParticleAppearance(part.particleBatch?.appearance)) return { supported: false, reason: 'missing-asset-id' };
        const characterPartId =
          'characterPartId' in part.source ? part.source.characterPartId : undefined;
        const syntheticAsset: RenderModelAsset = {
          id: part.assetId ?? part.partId,
          kind: 'image',
          name: part.partId,
          relativePath: '',
          mimeType: 'image/png',
          width: part.localRect.width,
          height: part.localRect.height,
        };
        parts.push({
          id: part.partId,
          slot: part.slot,
          ...(characterPartId ? { characterPartId } : {}),
          drawOrder: part.drawOrder,
          asset: syntheticAsset,
          sourceUrl: '',
          particleBatch: part.particleBatch, compositionClips: part.compositionClips,
          flaGraphic: part.flaGraphic,
          render: buildLocalPartRender(part, true),
        });
        continue;
      }

      const sourceKey = layerSourceKeys?.get(part.assetId);
      const img = canvasImageForSource(part.assetId, sourceKey, input.currentReadyImages, input.imagesByResourceKey);
      if (!img) return { supported: false, reason: 'image-not-ready' };

      const runtimeAsset = resolveRuntimeImageAsset(input.project, part.assetId);
      const sha256 = sourceKey ?? runtimeAsset?.sha256;
      const borrowedAssetKey = sourceKey ? canvasImageResourceKey(part.assetId, sourceKey) : part.assetId;
      const existing = borrowedImages.get(borrowedAssetKey);
      if (existing && existing !== img) return { supported: false, reason: 'image-version-conflict' };
      borrowedImages.set(borrowedAssetKey, img);

      const partAsset: RenderModelAsset = {
        id: borrowedAssetKey,
        kind: 'image',
        name: runtimeAsset?.name ?? part.partId,
        relativePath: runtimeAsset?.relativePath ?? '',
        mimeType: runtimeAsset?.mimeType ?? 'image/png',
        ...(sha256 ? { sha256 } : {}),
        width: runtimeAsset?.width ?? part.localRect.width,
        height: runtimeAsset?.height ?? part.localRect.height,
      };
      const isBackgroundPart =
        render.isBackground && part.slot === 'single' && visual.kind === 'ordinary-image';
      const characterPartId =
        'characterPartId' in part.source ? part.source.characterPartId : undefined;
      parts.push({
        id: part.partId,
        slot: part.slot,
        ...(characterPartId ? { characterPartId } : {}),
        drawOrder: part.drawOrder,
        asset: partAsset,
        sourceUrl: sha256 ?? borrowedAssetKey,
        particleBatch: part.particleBatch, compositionClips: part.compositionClips,
        ...(part.flaGraphic ? { flaGraphic: part.flaGraphic } : {}),
        ...(part.bitmapSkin ? { bitmapSkin: part.bitmapSkin } : {}),
        render: isBackgroundPart ? render : buildLocalPartRender(part, true),
      });
    }

    if (parts.length === 0 && !visual.flaGraphic) continue;
    const primaryAsset: RenderModelAsset = parts[0]?.asset ?? {
      id: layer.id,
      kind: 'image',
      name: layer.name,
      relativePath: '',
      mimeType: 'image/png',
      width: visual.flaGraphic?.canvas.width ?? render.width,
      height: visual.flaGraphic?.canvas.height ?? render.height,
    };
    const primarySourceUrl = parts[0]?.sourceUrl ?? layer.id;
    // Pin historical samples to this layer's already-decoded version, not
    // whichever image happens to be under the raw asset ID in another layer.
    const historyGroups = visual.history?.length
      ? buildStageHistoryGroups(input.project, visual).map(group => ({
          ...group,
          parts: group.parts.map(part => {
            const source = layerSourceKeys?.get(part.asset.id);
            const key = source ? canvasImageResourceKey(part.asset.id, source) : part.asset.id;
            const current = parts.find(row => row.asset.id === key);
            return current ? { ...part, asset: current.asset, sourceUrl: current.sourceUrl } : part;
          }),
        }))
      : undefined;
    renderLayers.push({
      historyGroups,
      ...evaluated,
      ...(layer.visualEffects ? { visualEffects: layer.visualEffects } : {}),
      asset: primaryAsset,
      sourceUrl: primarySourceUrl,
      render,
      parts,
      visual,
    });
  }

  const model: StageRenderModel = {
    width: input.stageWidth,
    height: input.stageHeight,
    shotId: input.stageModel.shotId,
    timeMs: input.evaluatedShot.timeMs,
    layers: renderLayers,
  };
  const check = canDirectPaintModel(model, {
    hasCoverageMasks: false,
    hasOcclusionSplits: input.hasOcclusionSplits,
    hasExplicitBackground: false,
  });
  if (!check.supported) {
    return { supported: false, reason: check.reason ?? 'unsupported' };
  }

  return {
    supported: true,
    model,
    borrowedImages,
  };
}
