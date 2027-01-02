import {
  resolveLayerVisualParts,
  visualPartRenderTransform,
  type LayerHistoryVisual,
  type LayerVisualPart,
  type LayerVisualParts,
} from '../../domain/selectors/visualParts';
import {
  compareCameraDrawingLayers,
  resolveLayerCameraTransform,
} from '../../domain/shot-camera';
import type { CameraView } from '../../domain/camera-projection';
import type {
  EvaluatedFlaGraphicVisual,
  EvaluatedLayer,
  EvaluatedPinWarpMesh,
  EvaluatedShot,
  Project as FormalProject,
} from '../../domain';
import {
  buildStageLayerRenderInstruction,
  type StageLayerRenderInstruction,
} from './layer-render-contract';
import { findAssetById, findShotById } from '../../domain/selectors/projectCollectionIndex';
import { evaluatedTakeSource } from '../../domain/evaluate-shot-at-time';
import { parseFlaVideoFrameAssetKey } from '../fla-video-clock';

/**
 * Structural asset accepted by the render model. Decoupled from the
 * schema-specific `Asset` types (legacy v1 and formal v5) so the single render
 * model serves both the editor path and the shared stage path after the
 * Day 25 evaluator convergence (RISK-EVENT-001).
 */
export interface RenderModelAsset {
  readonly id: string;
  readonly kind: 'image' | 'audio' | 'video';
  readonly name: string;
  readonly relativePath: string;
  readonly mimeType: string;
  readonly sha256?: string;
  readonly width?: number;
  readonly height?: number;
}

/**
 * Structural project accepted by the render model. Intentionally decoupled
 * from the schema-specific `Project` types so both the legacy (v1) and the
 * formal (v5) domain projects render through one model.
 */
export interface RenderModelProject {
  readonly width: number;
  readonly height: number;
  readonly shots: ReadonlyArray<{ readonly id: string }>;
  readonly assets: ReadonlyArray<RenderModelAsset>;
}

export type StageAssetUrlMap = Readonly<Record<string, string | undefined>>;

export interface StageRenderPart {
  /** Stable runtime render-part identity, never a persisted Project Layer. */
  readonly id: string;
  readonly slot: 'single' | 'body' | 'head' | 'face' | 'adaptive-part';
  readonly characterPartId?: string;
  readonly drawOrder: number;
  readonly asset: RenderModelAsset;
  readonly sourceUrl: string;
  readonly flaGraphic?: EvaluatedFlaGraphicVisual;
  /** Deformed multi-bone bitmap skin mesh (V3); drawn via shared PinWarpImage triangle painter. */
  readonly bitmapSkin?: EvaluatedPinWarpMesh;
  readonly compositionClips?: LayerVisualPart['compositionClips'];
  readonly particleBatch?: LayerVisualPart['particleBatch'];
  readonly nestedGroup?: StageHistoryGroup;
  /** Local geometry; the owning logical Layer owns the root transform. */
  readonly render: StageLayerRenderInstruction;
}

export interface StageRenderResource {
  /** Stable runtime identity for one additional decoded visual resource. */
  readonly id: string;
  readonly asset: RenderModelAsset;
  readonly sourceUrl: string;
}

export interface StageHistoryGroup {
  readonly sample: LayerHistoryVisual;
  readonly parts: readonly StageRenderPart[];
  readonly resources: readonly StageRenderResource[];
  readonly histories?: readonly StageHistoryGroup[];
}

export interface StageRenderLayer extends EvaluatedLayer {
  historyGroups?: readonly StageHistoryGroup[];
  asset: RenderModelAsset;
  sourceUrl: string;
  render: StageLayerRenderInstruction;
  /** Complete runtime visual parts owned by this one logical Layer. */
  parts: StageRenderPart[];
  /** Null only for the historical structural probe compatibility path. */
  visual: LayerVisualParts | null;
  /** Non-drawn resources referenced by the shared structured renderer. */
  resources?: StageRenderResource[];
}

export interface StageRenderModel {
  /** Resolved in camera space for this exact frame; mask layers themselves are not painted. */
  coverageClips?: import('../../domain/selectors/coverageMaskGeometry').CoverageMaskClipMap['clips'];
  width: number;
  height: number;
  shotId: string;
  timeMs: number;
  layers: StageRenderLayer[];
}

export class StageAssetError extends Error {
  constructor(
    readonly code: 'UNKNOWN_SHOT' | 'UNKNOWN_ASSET' | 'MISSING_ASSET_URL',
    message: string,
  ) {
    super(message);
    this.name = 'StageAssetError';
  }
}

function imageAsset(
  project: RenderModelProject,
  assetId: string,
  layerId: string,
): RenderModelAsset {
  const videoFrame = parseFlaVideoFrameAssetKey(assetId);
  if (videoFrame) {
    const videoAsset = findAssetById(project.assets, videoFrame.assetId);
    if (
      videoAsset &&
      videoAsset.kind === 'video' &&
      videoAsset.width !== undefined &&
      videoAsset.height !== undefined
    ) {
      return {
        ...videoAsset,
        id: assetId,
        kind: 'image',
        mimeType: 'image/png',
      };
    }
  }
  const asset = findAssetById(project.assets, assetId);
  if (
    !asset ||
    asset.kind !== 'image' ||
    asset.width === undefined ||
    asset.height === undefined
  ) {
    throw new StageAssetError(
      'UNKNOWN_ASSET',
      `Stage layer ${layerId} requires an image asset ${assetId}.`,
    );
  }
  return asset;
}

function sourceUrlFor(
  assetUrls: StageAssetUrlMap,
  asset: RenderModelAsset,
  layerId: string,
): string {
  const sourceUrl = assetUrls[asset.id];
  if (!sourceUrl) {
    throw new StageAssetError(
      'MISSING_ASSET_URL',
      `Stage asset "${asset.name}" has no loadable URL (${asset.relativePath}) for layer ${layerId}.`,
    );
  }
  return sourceUrl;
}

function localPartRender(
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

// A separated thumb and palm must not each draw the entire character's trails.
export function splitCharacterHistory(
  groups: readonly StageHistoryGroup[] | undefined,
  only?: ReadonlySet<string>,
  hidden?: ReadonlySet<string>,
): readonly StageHistoryGroup[] {
  if (!only && !hidden) return groups ?? [];
  return (groups ?? []).map(group => ({
    ...group,
    parts: group.parts.filter(({ characterPartId: id }) => only
      ? Boolean(id && only.has(id)) : !id || !hidden?.has(id)),
    histories: group.histories && splitCharacterHistory(group.histories, only, hidden),
  }));
}

export function buildStageHistoryGroups(
  project: Pick<RenderModelProject, 'assets'>, visual: LayerVisualParts, assetUrls: StageAssetUrlMap = {},
): StageHistoryGroup[] {
  return (visual.history ?? []).map(sample => buildStageNestedGroup(project, sample, assetUrls, `${visual.ownerLayerId}:${sample.id}`));
}

export function buildStageNestedGroup(project: Pick<RenderModelProject, 'assets'>, sample: LayerHistoryVisual,
  assetUrls: StageAssetUrlMap = {}, identity?: string): StageHistoryGroup {
    const owner = identity ?? `${sample.visual.ownerLayerId}:visual-group:${sample.id}`;
    const parts = sample.visual.parts.map((part): StageRenderPart => {
      const asset = part.assetId ? findAssetById(project.assets, part.assetId) : undefined;
      const id = `${owner}:${part.partId}`;
      return { id, slot: part.slot, drawOrder: part.drawOrder,
        ...('characterPartId' in part.source ? { characterPartId: part.source.characterPartId } : {}),
        asset: asset ?? { id: part.partId, kind: 'image', name: part.partId, relativePath: '', mimeType: 'image/png',
          width: part.localRect.width, height: part.localRect.height },
        sourceUrl: asset && !part.nestedGroup ? assetUrls[asset.id] ?? '' : '',
        ...(part.nestedGroup ? { nestedGroup: buildStageNestedGroup(project, part.nestedGroup, assetUrls, id) } : {}),
        render: localPartRender(part, part.visible !== false),
        flaGraphic: part.flaGraphic, bitmapSkin: part.bitmapSkin, compositionClips: part.compositionClips, particleBatch: part.particleBatch,
      };
    });
    const ids = new Set(sample.visual.resources.required.map(row => row.assetId));
    const resources = [...ids].flatMap(assetId => {
      const asset = findAssetById(project.assets, assetId);
      return asset && !parts.some(part => !part.flaGraphic && !part.nestedGroup && part.asset.id === assetId)
        ? [{ id: `${owner}:resource:${assetId}`, asset, sourceUrl: assetUrls[assetId] ?? '' }] : [];
    });
    const histories = sample.visual.history?.map(child => buildStageNestedGroup(project, child, assetUrls, `${owner}:${child.id}`));
    return { sample, parts, resources, ...(histories?.length ? { histories } : {}) };
}

function isFormalCompositeProject(
  project: RenderModelProject,
  evaluatedShot: EvaluatedShot,
): project is FormalProject {
  const candidate = project as Partial<FormalProject>;
  const shot = evaluatedShot[evaluatedTakeSource] ?? findShotById(candidate.shots, evaluatedShot.shotId);
  return Boolean(
    Array.isArray(candidate.characters) &&
      shot &&
      shot.layers.some((layer) => 'source' in layer),
  );
}

function buildLegacyStageRenderModel(
  project: RenderModelProject,
  evaluatedShot: EvaluatedShot,
  assetUrls: StageAssetUrlMap,
): StageRenderModel {
  const assetsById = new Map(project.assets.map((asset) => [asset.id, asset]));
  const layers = evaluatedShot.layers.map((layer) => {
    const asset = assetsById.get(layer.assetId);
    if (!asset) {
      throw new StageAssetError(
        'UNKNOWN_ASSET',
        `Stage layer ${layer.id} references missing asset ${layer.assetId}.`,
      );
    }

    const sourceUrl = sourceUrlFor(assetUrls, asset, layer.id);
    if (
      asset.kind !== 'image' ||
      asset.width === undefined ||
      asset.height === undefined
    ) {
      throw new StageAssetError(
        'UNKNOWN_ASSET',
        `Stage layer ${layer.id} requires an image asset.`,
      );
    }
    const render = buildStageLayerRenderInstruction(
      {
        id: layer.id,
        assetId: asset.id,
        assetWidth: asset.width,
        assetHeight: asset.height,
        x: layer.x,
        y: layer.y,
        scaleX: layer.scaleX,
        scaleY: layer.scaleY,
        flipX: layer.flipX,
        rotationDeg: layer.rotationDeg,
        opacity: layer.opacity,
        visible: layer.visible,
        zIndex: layer.zIndex,
      },
      { width: project.width, height: project.height },
      evaluatedShot.backgroundLayerId === layer.id,
    );

    const parts: StageRenderPart[] = [
      {
        id: layer.id,
        slot: 'single',
        drawOrder: 0,
        asset,
        sourceUrl,
        render,
      },
    ];
    return {
      ...layer,
      asset,
      sourceUrl,
      render,
      parts,
      visual: null,
    };
  });

  return {
    width: project.width,
    height: project.height,
    shotId: evaluatedShot.shotId,
    timeMs: evaluatedShot.timeMs,
    layers,
  };
}

const bitmapSceneParts = new WeakMap<LayerVisualPart, {
  readonly asset: RenderModelAsset;
  readonly visible: boolean;
  readonly material: LayerVisualPart[];
  readonly parts: StageRenderPart[];
}>();

function canReusePrecomputedVisual(
  visual: LayerVisualParts,
  assetUrls: StageAssetUrlMap,
  failedImageAssetIds?: ReadonlySet<string>,
): boolean {
  if (failedImageAssetIds && failedImageAssetIds.size > 0) {
    for (const { assetId } of visual.resources.required) {
      if (failedImageAssetIds.has(assetId)) return false;
    }
    if (visual.activeFace && failedImageAssetIds.has(visual.activeFace.assetId)) return false;
    if (visual.activeFace?.mouthResourceAssetIds?.some((id) => failedImageAssetIds.has(id))) return false;
  }
  for (const { assetId } of visual.resources.required) {
    if (!assetUrls[assetId]) return false;
  }
  for (const part of visual.parts) {
    if (
      part.assetId &&
      !part.flaGraphic &&
      !parseFlaVideoFrameAssetKey(part.assetId) &&
      !assetUrls[part.assetId]
    ) {
      return false;
    }
  }
  return true;
}

function buildFormalStageRenderModel(
  project: FormalProject,
  evaluatedShot: EvaluatedShot,
  assetUrls: StageAssetUrlMap,
  failedImageAssetIds?: ReadonlySet<string>,
  options?: {
    collectCandidates?: boolean;
    camera?: CameraView;
    precomputedVisuals?: ReadonlyMap<string, LayerVisualParts>;
  },
): StageRenderModel {
  const shot = evaluatedShot[evaluatedTakeSource] ?? findShotById(project.shots, evaluatedShot.shotId);
  if (!shot) {
    throw new StageAssetError(
      'UNKNOWN_SHOT',
      `Stage cannot render unknown shot: ${evaluatedShot.shotId}`,
    );
  }

  const drawingLayers = evaluatedShot.layers
    .filter((layer) => !layer.control && resolveLayerCameraTransform(layer, options?.camera, project.width, project.height) !== null)
    .sort(compareCameraDrawingLayers);
  const layers = drawingLayers.map((layer) => {
    const precomputed = options?.precomputedVisuals?.get(layer.id);
    const visual =
      precomputed && canReusePrecomputedVisual(precomputed, assetUrls, failedImageAssetIds)
        ? precomputed
        : resolveLayerVisualParts(
            project,
            shot,
            layer,
            evaluatedShot.timeMs,
            (assetId) => !assetUrls[assetId] || (failedImageAssetIds?.has(assetId) ?? false),
            options,
          );
    const primaryPart = visual.parts[0];
    if (!primaryPart && visual.kind === 'composition') return null;
    if (!primaryPart) {
      throw new StageAssetError(
        'UNKNOWN_ASSET',
        `Stage layer ${layer.id} has no renderable visual part.`,
      );
    }
    const syntheticGraphicAsset = (part: LayerVisualPart): RenderModelAsset => ({
      id: part.partId,
      kind: 'image',
      name: part.partId,
      relativePath: '',
      mimeType: 'image/png',
      width: part.localRect.width,
      height: part.localRect.height,
    });
    const primaryAsset = primaryPart.assetId
      ? imageAsset(project, primaryPart.assetId, layer.id)
      : syntheticGraphicAsset(primaryPart);
    const render = buildStageLayerRenderInstruction(
      {
        id: layer.id,
        assetId: primaryAsset.id,
        assetWidth: visual.flaGraphic?.canvas.width ?? primaryAsset.width!,
        assetHeight: visual.flaGraphic?.canvas.height ?? primaryAsset.height!,
        ...visual.ownerTransform,
      },
      { width: project.width, height: project.height },
      evaluatedShot.backgroundLayerId === layer.id,
    );

    const buildParts = () => visual.parts.map((part): StageRenderPart => {
      const isBackground =
        evaluatedShot.backgroundLayerId === layer.id &&
        part.slot === 'single' &&
        !visual.adjustedEffects?.length &&
        visual.kind === 'ordinary-image';
      const partRender = isBackground
        ? render
        : localPartRender(
            part,
            visual.ownerTransform.visible && part.visible !== false,
          );
      // Standalone native symbols carry the structured drawing on the layer.
      // Its single part supplies geometry only, with no baked frame to look up.
      const structuredLayer = part.slot === 'single' && visual.flaGraphic?.structureFrame;
      const characterPartId = 'characterPartId' in part.source ? part.source.characterPartId : undefined;
      if (!part.assetId && (part.flaGraphic || part.particleBatch || structuredLayer)) {
        return {
          id: part.partId,
          slot: part.slot,
          ...(characterPartId ? { characterPartId } : {}),
          drawOrder: part.drawOrder,
          asset: syntheticGraphicAsset(part),
          sourceUrl: '',
          flaGraphic: part.flaGraphic,
          ...(part.particleBatch ? { particleBatch: part.particleBatch } : {}),
          ...(part.nestedGroup ? { nestedGroup: buildStageNestedGroup(project, part.nestedGroup, assetUrls, part.partId) } : {}),
          ...(part.compositionClips ? { compositionClips: part.compositionClips } : {}),
          render: partRender,
        };
      }
      const asset = imageAsset(project, part.assetId!, layer.id);
      // Export freezes the structured resources. The baked frame is optional
      // when none of the frame's drawable nodes use it.
      const graphic = visual.flaGraphic;
      const unusedBakedFrame = graphic?.structureFrame && graphic.frameAssetId === asset.id &&
        !graphic.resourceAssetIds.includes(asset.id);
      const isVideoFrame = Boolean(parseFlaVideoFrameAssetKey(asset.id));
      const sourceUrl = part.nestedGroup ? '' : (unusedBakedFrame || isVideoFrame)
        ? (assetUrls[asset.id] ?? '')
        : sourceUrlFor(assetUrls, asset, layer.id);
      return {
        id: part.partId,
        slot: part.slot,
        ...(characterPartId ? { characterPartId } : {}),
        drawOrder: part.drawOrder,
        asset,
        sourceUrl,
        ...(part.flaGraphic ? { flaGraphic: part.flaGraphic } : {}),
        ...(part.bitmapSkin ? { bitmapSkin: part.bitmapSkin } : {}),
        ...(part.particleBatch ? { particleBatch: part.particleBatch } : {}),
        ...(part.nestedGroup ? { nestedGroup: buildStageNestedGroup(project, part.nestedGroup, assetUrls, part.partId) } : {}),
        ...(part.compositionClips ? { compositionClips: part.compositionClips } : {}),
        render: partRender,
      };
    });
    const bitmap = evaluatedShot.backgroundLayerId !== layer.id && !visual.flaGraphic &&
      (visual.kind === 'ordinary-image' || visual.kind === 'single-image-character' || visual.kind === 'composite-character') &&
      visual.parts.every(part => part.assetId && !part.flaGraphic && !parseFlaVideoFrameAssetKey(part.assetId));
    const previous = bitmap ? bitmapSceneParts.get(primaryPart) : undefined;
    const visible = visual.ownerTransform.visible;
    const parts = previous && previous.asset === primaryAsset && previous.material === visual.parts &&
      previous.visible === visible && previous.parts.every(part => assetUrls[part.asset.id] === part.sourceUrl)
      ? previous.parts : buildParts();
    if (bitmap && parts !== previous?.parts) {
      bitmapSceneParts.set(primaryPart, { asset: primaryAsset, material: visual.parts, visible, parts });
    }
    const hasPartGraphic = visual.parts.some((part) => Boolean(part.flaGraphic));
    const resourceAssetIds =
      visual.flaGraphic || hasPartGraphic
        ? [...new Set(visual.resources.required.map((resource) => resource.assetId))]
            .filter(
              (assetId) =>
                !visual.parts.some(
                  (part) => !part.flaGraphic && part.assetId === assetId,
                ),
            )
        : [];
    const completeResourceIds = [...new Set([...resourceAssetIds, ...visual.parts.flatMap(part => part.particleBatch?.textureIds ?? [])])]
      .filter(id => !parts.some(part => part.asset.id === id));
    const resources: StageRenderResource[] = completeResourceIds.map((assetId) => {
      const asset = imageAsset(project, assetId, layer.id);
      return {
        id: layer.id + ':fla-graphic-resource:' + asset.id,
        asset,
        sourceUrl: sourceUrlFor(assetUrls, asset, layer.id),
      };
    });

    return {
      ...layer,
      asset: primaryAsset,
      sourceUrl:
        parts.find((candidate) => candidate.sourceUrl.length > 0)?.sourceUrl ?? '',
      render,
      parts,
      visual,
      ...(visual.history?.length ? { historyGroups: buildStageHistoryGroups(project, visual, assetUrls) } : {}),
      ...(resources.length > 0 ? { resources } : {}),
    };
  });

  return {
    width: project.width,
    height: project.height,
    shotId: evaluatedShot.shotId,
    timeMs: evaluatedShot.timeMs,
    layers: layers.filter(layer => layer !== null),
  };
}

/**
 * Converts an evaluated snapshot into render instructions. It never evaluates
 * animation: callers must provide final layer coordinates for one exact time.
 */
export function buildStageRenderModel(
  project: RenderModelProject,
  evaluatedShot: EvaluatedShot,
  assetUrls: StageAssetUrlMap,
  failedImageAssetIds?: ReadonlySet<string>,
  options?: {
    collectCandidates?: boolean;
    camera?: CameraView;
    precomputedVisuals?: ReadonlyMap<string, LayerVisualParts>;
  },
): StageRenderModel {
  if (!project.shots.some((shot) => shot.id === evaluatedShot.shotId)) {
    throw new StageAssetError(
      'UNKNOWN_SHOT',
      `Stage cannot render unknown shot: ${evaluatedShot.shotId}`,
    );
  }

  return isFormalCompositeProject(project, evaluatedShot)
    ? buildFormalStageRenderModel(project, evaluatedShot, assetUrls, failedImageAssetIds, options)
    : buildLegacyStageRenderModel(project, evaluatedShot, assetUrls);
}
