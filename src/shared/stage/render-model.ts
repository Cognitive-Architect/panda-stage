import {
  resolveLayerVisualParts,
  compareCameraDrawingLayers,
  resolveLayerCameraTransform,
  type CameraView,
  visualPartRenderTransform,
  type EvaluatedFlaGraphicVisual,
  type EvaluatedLayer,
  type EvaluatedShot,
  type LayerVisualLookup,
  type LayerVisualPart,
  type LayerVisualParts,
  type Project as FormalProject,
} from '../../domain';
import {
  buildStageLayerRenderInstruction,
  type StageLayerRenderInstruction,
} from './layer-render-contract';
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
  readonly drawOrder: number;
  readonly asset: RenderModelAsset;
  readonly sourceUrl: string;
  readonly flaGraphic?: EvaluatedFlaGraphicVisual;
  /** Local geometry; the owning logical Layer owns the root transform. */
  readonly render: StageLayerRenderInstruction;
}

export interface StageRenderResource {
  /** Stable runtime identity for one additional decoded visual resource. */
  readonly id: string;
  readonly asset: RenderModelAsset;
  readonly sourceUrl: string;
}

export interface StageRenderLayer extends EvaluatedLayer {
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
  assetsById?: ReadonlyMap<string, RenderModelAsset>,
): RenderModelAsset {
  const videoFrame = parseFlaVideoFrameAssetKey(assetId);
  if (videoFrame) {
    const videoAsset = assetsById
      ? assetsById.get(videoFrame.assetId)
      : project.assets.find((candidate) => candidate.id === videoFrame.assetId);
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
  const asset = assetsById
    ? assetsById.get(assetId)
    : project.assets.find((candidate) => candidate.id === assetId);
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
    opacity: 1,
    visible,
    zIndex: part.ownerZIndex,
    coverScale: null,
  };
}

function isFormalCompositeProject(
  project: RenderModelProject,
  evaluatedShot: EvaluatedShot,
): project is FormalProject {
  const candidate = project as Partial<FormalProject>;
  const shot = candidate.shots?.find(
    (item) => item.id === evaluatedShot.shotId,
  );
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

/**
 * Logical visuals resolved once by the owning surface for one exact evaluated
 * frame (#1616). The pair carries its own provenance so a stale frame can
 * never be reused for a different time or revision.
 */
export interface StageFrameVisuals {
  readonly evaluatedShot: EvaluatedShot;
  readonly byLayer: ReadonlyMap<string, LayerVisualParts | null>;
}

export interface StageRenderModelOptions {
  collectCandidates?: boolean;
  camera?: CameraView;
  visuals?: StageFrameVisuals;
  /** Snapshot ID indexes from the owning surface's PreparedShot (#1616). */
  lookup?: LayerVisualLookup;
}

/**
 * A provided visual was resolved without an availability predicate, so it may
 * only stand in for the authoritative resolution when every asset it names has
 * a loadable URL and no image failure is active for this frame.
 */
function providedVisualIsReusable(
  visual: LayerVisualParts,
  assetUrls: StageAssetUrlMap,
): boolean {
  const referenced: string[] = [];
  for (const part of visual.parts) {
    if (part.assetId) referenced.push(part.assetId);
    if (part.flaGraphic) referenced.push(...part.flaGraphic.resourceAssetIds);
  }
  for (const resource of visual.resources.required) referenced.push(resource.assetId);
  for (const resource of visual.resources.fallback) referenced.push(resource.assetId);
  for (const resource of visual.resources.candidates) referenced.push(resource.assetId);
  return referenced.every((assetId) => Boolean(assetUrls[assetId]));
}

function buildFormalStageRenderModel(
  project: FormalProject,
  evaluatedShot: EvaluatedShot,
  assetUrls: StageAssetUrlMap,
  failedImageAssetIds?: ReadonlySet<string>,
  options?: StageRenderModelOptions,
): StageRenderModel {
  const shot = project.shots.find(
    (candidate) => candidate.id === evaluatedShot.shotId,
  );
  if (!shot) {
    throw new StageAssetError(
      'UNKNOWN_SHOT',
      `Stage cannot render unknown shot: ${evaluatedShot.shotId}`,
    );
  }

  const assetsById = new Map(project.assets.map((asset) => [asset.id, asset] as const));
  const providedVisuals =
    options?.visuals?.evaluatedShot === evaluatedShot &&
    !(failedImageAssetIds && failedImageAssetIds.size > 0)
      ? options.visuals.byLayer
      : undefined;
  const drawingLayers = evaluatedShot.layers
    .filter((layer) => !layer.control && resolveLayerCameraTransform(layer, options?.camera, project.width, project.height) !== null)
    .sort(compareCameraDrawingLayers);
  const layers = drawingLayers.map((layer) => {
    const provided = providedVisuals?.get(layer.id);
    const visual = provided && providedVisualIsReusable(provided, assetUrls)
      ? provided
      : resolveLayerVisualParts(
          project,
          shot,
          layer,
          evaluatedShot.timeMs,
          (assetId) => !assetUrls[assetId] || (failedImageAssetIds?.has(assetId) ?? false),
          {
            collectCandidates: options?.collectCandidates,
            ...(options?.lookup ? { lookup: options.lookup } : {}),
          },
        );
    const primaryPart = visual.parts[0];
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
      ? imageAsset(project, primaryPart.assetId, layer.id, assetsById)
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

    const parts: StageRenderPart[] = visual.parts.map((part): StageRenderPart => {
      const isBackground =
        evaluatedShot.backgroundLayerId === layer.id &&
        part.slot === 'single' &&
        visual.kind === 'ordinary-image';
      const partRender = isBackground
        ? render
        : localPartRender(
            part,
            visual.ownerTransform.visible && part.visible !== false,
          );
      if (part.flaGraphic && !part.assetId) {
        return {
          id: part.partId,
          slot: part.slot,
          drawOrder: part.drawOrder,
          asset: syntheticGraphicAsset(part),
          sourceUrl: '',
          flaGraphic: part.flaGraphic,
          render: partRender,
        };
      }
      const asset = imageAsset(project, part.assetId!, layer.id, assetsById);
      // Export freezes the structured resources. The baked frame is optional
      // when none of the frame's drawable nodes use it.
      const graphic = visual.flaGraphic;
      const unusedBakedFrame = graphic?.structureFrame && graphic.frameAssetId === asset.id &&
        !graphic.resourceAssetIds.includes(asset.id);
      const isVideoFrame = Boolean(parseFlaVideoFrameAssetKey(asset.id));
      const sourceUrl = (unusedBakedFrame || isVideoFrame)
        ? (assetUrls[asset.id] ?? '')
        : sourceUrlFor(assetUrls, asset, layer.id);
      return {
        id: part.partId,
        slot: part.slot,
        drawOrder: part.drawOrder,
        asset,
        sourceUrl,
        ...(part.flaGraphic ? { flaGraphic: part.flaGraphic } : {}),
        render: partRender,
      };
    });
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
    const resources: StageRenderResource[] = resourceAssetIds.map((assetId) => {
      const asset = imageAsset(project, assetId, layer.id, assetsById);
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
      resources,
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

/**
 * Converts an evaluated snapshot into render instructions. It never evaluates
 * animation: callers must provide final layer coordinates for one exact time.
 */
export function buildStageRenderModel(
  project: RenderModelProject,
  evaluatedShot: EvaluatedShot,
  assetUrls: StageAssetUrlMap,
  failedImageAssetIds?: ReadonlySet<string>,
  options?: StageRenderModelOptions,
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
