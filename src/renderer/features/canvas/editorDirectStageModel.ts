import {
  compareCameraDrawingLayers,
  resolveLayerCameraTransform,
  resolveRuntimeImageAsset,
  visualPartRenderTransform,
  type CameraView,
  type EditorStageRenderModel,
  type EvaluatedShot,
  type LayerVisualPart,
  type Project,
} from '../../../domain';
import type { StageLayerRenderInstruction } from '../../../shared/stage/layer-render-contract';
import type {
  RenderModelAsset,
  StageRenderLayer,
  StageRenderModel,
  StageRenderPart,
} from '../../../shared/stage/render-model';
import { canDirectPaintModel } from '../../stage/direct-painter/canDirectPaint';
import type { DirectPaintFrameOptions } from '../../stage/direct-painter/DirectStagePainter';
import { canvasImageResourceKey } from './canvasImageResources';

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
  readonly hasOcclusionSplits: boolean;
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

// The painter consumes evaluated poses and mouth images in drawing order.
// Keep clocks, source tracks and dense deformation meshes out of the comparison.
export function editorPlaybackFrame(plan: ReadyPlan, options: DirectPaintFrameOptions) {
  const { shotId, width, height, layers } = plan.model;
  if (layers.some(layer => layer.pinWarp || layer.parts.some(part => part.bitmapSkin))) return;
  const poses = layers.map(layer => layer.layeredCharacterAction || layer.talkingAnimationElapsedMs !== undefined
    ? { ...layer, layeredCharacterAction: undefined, talkingAnimationElapsedMs: undefined }
    : layer);
  return { drawing: JSON.stringify([shotId, width, height, poses, options]), images: plan.borrowedImages };
}

type PlaybackFrame = ReturnType<typeof editorPlaybackFrame>;
export function sameEditorPlaybackFrame(before: PlaybackFrame, after: PlaybackFrame) {
  if (!before || !after || before.drawing !== after.drawing || before.images.size !== after.images.size) return false;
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
  if (input.hasOcclusionSplits) return { supported: false, reason: 'occlusion-splits' };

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
    if (visual.history && visual.history.length > 0) {
      return { supported: false, reason: 'history-groups' };
    }
    if (evaluated.effectStack && evaluated.effectStack.length > 0) {
      return { supported: false, reason: 'effect-stack' };
    }
    if (visual.adjustedEffects && visual.adjustedEffects.length > 0) {
      return { supported: false, reason: 'adjusted-effects' };
    }
    if (evaluated.adjustments && evaluated.adjustments.length > 0) {
      return { supported: false, reason: 'adjustments' };
    }
    if (visual.flaGraphic) {
      return { supported: false, reason: 'fla-graphic-layer' };
    }

    const layerSourceKeys = input.visualSourceKeysByLayer?.get(layer.id);
    const parts: StageRenderPart[] = [];
    for (const part of visual.parts) {
      if (part.visible === false) continue;
      if (part.flaGraphic) return { supported: false, reason: 'fla-graphic-part' };
      if (part.nestedGroup) return { supported: false, reason: 'nested-group' };
      if (part.particleBatch) return { supported: false, reason: 'particle-batch' };
      if (part.compositionClips && part.compositionClips.length > 0) {
        return { supported: false, reason: 'composition-clips' };
      }
      if (!part.assetId) return { supported: false, reason: 'missing-asset-id' };

      const sourceKey = layerSourceKeys?.get(part.assetId);
      const img =
        (sourceKey
          ? input.imagesByResourceKey.get(canvasImageResourceKey(part.assetId, sourceKey))
          : undefined) ?? input.currentReadyImages.get(part.assetId);
      if (!img) return { supported: false, reason: 'image-not-ready' };

      const runtimeAsset = resolveRuntimeImageAsset(input.project, part.assetId);
      const sha256 = sourceKey ?? runtimeAsset?.sha256;
      const borrowedAssetKey = sourceKey ? `${part.assetId}\0${sourceKey}` : part.assetId;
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
        ...(part.bitmapSkin ? { bitmapSkin: part.bitmapSkin } : {}),
        render: isBackgroundPart ? render : buildLocalPartRender(part, true),
      });
    }

    if (parts.length === 0) continue;
    const primaryPart = parts[0]!;
    renderLayers.push({
      ...evaluated,
      ...(layer.visualEffects ? { visualEffects: layer.visualEffects } : {}),
      asset: primaryPart.asset,
      sourceUrl: primaryPart.sourceUrl,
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
    hasOcclusionSplits: false,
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
