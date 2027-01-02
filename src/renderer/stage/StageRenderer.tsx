import { editorialSequence } from '../../domain/selectors/editorialClock';
import { presentationCaptionArea, type CaptionArea } from '../../shared/preview/subtitle-layout';
import { isGeometricParticleAppearance } from '../../domain/models/particleEmitter';
import { exportImageSource } from './export-image-scale';
import type { StageHistoryGroup } from '../../shared/stage/render-model';
import type { EvaluatedLayerEffect } from '../../domain/models/layerEffectStack';
import { ParticleSprites } from './ParticleSprites';
import type { ActiveSubtitleCaption } from '../../shared/preview/dialogue-subtitle';
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import Konva from 'konva';
import { Group, Image as KonvaImage, Layer, Rect, Stage, Text } from 'react-konva';
import type { CameraView, EvaluatedPinWarp, EvaluatedPinWarpMesh, EvaluatedShot, Project } from '../../domain';
import { resolveLayerCameraTransform } from '../../domain/shot-camera';
import { StageLayerSpace } from './StageLayerSpace';
import type { SubtitleStyle } from '../../domain';
import type { ExportDrawMode } from '../../shared/export-draw-mode';
import type { DirectExportViewport } from '../../shared/stage/direct-export-viewport';
import {
  visualHeadGroupRenderTransform,
  type LayerVisualHeadGroup,
  type LayerVisualParts,
  type VisualLocalRect,
} from '../../domain/selectors/visualParts';
import {
  buildStageRenderModel,
  splitCharacterHistory,
  type StageAssetUrlMap,
  type StageRenderPart,
  type StageRenderResource,
  type StageRenderLayer,
} from '../../shared/stage/render-model';
import {
  buildCoverageMaskClips,
  isDrawableStageLayer,
} from '../../domain/selectors/coverageMaskGeometry';
import { resolveCharacterPropOcclusionSplits } from '../../domain/selectors/propOcclusionSplit';
import { CoverageMaskClipGroup, wrapCompositionPartClips } from './coverageMaskClip';
import { renderFlaGraphicCanvas } from '../features/canvas/flaGraphicCanvasRenderer';
import { canRetainStagePartNodes } from './persistent-stage-parts';
import {
  layoutSubtitleText,
  subtitleStyleOrDefault,
  subtitleStackNeedsRoom,
} from '../../shared/preview/subtitle-layout';
import { SubtitleRenderer, SubtitleStack } from '../features/subtitles/SubtitleRenderer';
import {
  createStageCompositeCacheSignature,
  needsCompositeRaster,
  shouldReuseStageCompositeCache,
} from './compositeCacheSignature';
import {
  hasPreviewDiagnostics,
  previewDiagnosticNow,
  previewDiagnosticScenePixelRatio,
  recordPreviewDiagnostic,
  recordPreviewDuration,
  shouldForceCompositeCacheRebuild,
} from './previewDiagnostics';
import {
  configureKonvaScenePixelRatio,
  PREVIEW_CANVAS_PIXEL_RATIO,
} from './konva-pixel-ratio';
import {
  buildStageImageSourceKey,
  EMPTY_STAGE_IMAGE_RESOURCE_STATE,
  isStageFrameReady,
  StageImageResourceSession,
  type StageImageLayerSource,
  type StageImageResourceFailure,
  type StageImageResourceState,
} from './stageImageResourceSession';
import {
  commitStageVisualFrame,
  selectStageVisualFrame,
  type StageVisualFrame,
} from './stageVisualFrame';
import type { LayerVisualEffects } from '../../domain/models/layerVisualEffects';
import type { LayerEffectPreview } from './LayerEffectPreview';
import { cacheLayerVisualEffects, drawWithLayerEffectBackdrop, layerEffectPadding, needsLayerEffectBackdrop,
  resetLayerVisualEffects, type TemporalEffectUnderlay } from './layerVisualEffects';
import { drawStageLayersSynchronously, ownSynchronousStageDraws } from './stage-draw-completion';
import { StageDirtyRectPainter } from './stage-dirty-rects';
import { attachProductPreviewDirtyCanvas } from './product-preview-dirty-canvas';
import { PinWarpImage } from './PinWarpImage';
import {
  pinWarpMeshDrawBounds,
  createStructuredWarpTexture,
  resolvePinWarpDrawPlan,
} from './pinWarpCanvas';
import { useInteractivePaint } from './direct-painter/useInteractivePaint';
import { DirectStagePainter } from './direct-painter/DirectStagePainter';
import { canDirectPaintModel } from './direct-painter/canDirectPaint';

export type StageReadiness =
  | { preferDirectCanvas?: false; onReady?: (stage: Konva.Stage) => void }
  | { preferDirectCanvas: true; onReady?: (surface: Konva.Stage | HTMLCanvasElement) => void };

type StageRendererProps = StageReadiness & {
  solidClear?: boolean;
  stageSize?: { width: number; height: number };
  directOutput?: DirectExportViewport;
  dirtyRectScope?: string;
  previewDirtyRectScope?: string;
  layerEffectPreview?: LayerEffectPreview;
  project: Project;
  evaluatedShot: EvaluatedShot;
  /** Optional precomputed per-layer visuals for this frame to avoid duplicate resolution. */
  precomputedVisuals?: ReadonlyMap<string, LayerVisualParts>;
  assetUrls: StageAssetUrlMap;
  /** Small ordered window of upcoming Product Preview source assets to decode. */
  prewarmAssetIds?: readonly string[];
  caption: string | null;
  captionStyle?: SubtitleStyle;
  captions?: readonly ActiveSubtitleCaption[];
  overlayCaptions?: readonly ActiveSubtitleCaption[];
  camera?: CameraView;
  /** Fires when a complete drawable frame exists, including an intentional Preview fallback. */
  onDisplayReady?: () => void;
  onError?: (error: Error) => void;
  onImageResourceFailure?: (failure: StageImageResourceFailure) => void;
  renderToken?: string | number;
  /** Degraded Preview is drawable, but never exact-frame ready for Export. */
  degraded?: boolean;
  /** The fixed stage label is Preview chrome and is omitted from formal MP4 frames. */
  showStageLabel?: boolean;
  /** Suppress per-frame debug JSON serialization during active production playback. */
  suppressDebugAttrs?: boolean;
  drawMode?: ExportDrawMode;
  /** Optional CSS viewport display scale from CanvasStage for 1:1 physical-pixel direct rendering. */
  displayScale?: number;
};

// Browser font readiness is document-scoped. A new ready generation or
// an unloaded glyph always goes through the same exact-ready gate again.
const readySubtitleFonts = new WeakMap<FontFaceSet, {
  generation: Promise<FontFaceSet>; samples: Set<string>;
}>();

async function waitForSubtitleFonts(
  text: string | null,
  style?: SubtitleStyle, area?: CaptionArea,
): Promise<void> {
  if (!text?.trim() || !document.fonts) return;
  const fonts = document.fonts;
  const resolvedStyle = subtitleStyleOrDefault(style);
  const layout = layoutSubtitleText(text, resolvedStyle, area);
  if (!layout.text) return;
  const descriptor = `${layout.fontSize}px ${resolvedStyle.fontFamily}`;
  const sample = JSON.stringify([descriptor, layout.text]);
  const cached = readySubtitleFonts.get(fonts);
  if (cached?.generation === fonts.ready && cached.samples.has(sample) &&
      fonts.status === 'loaded' && fonts.check(descriptor, layout.text)) return;
  await fonts.load(descriptor, layout.text);
  const generation = fonts.ready;
  await generation;
  if (fonts.ready !== generation || fonts.status !== 'loaded') return;
  const current = readySubtitleFonts.get(fonts);
  const samples = current?.generation === generation ? current.samples : new Set<string>();
  if (samples.size >= 32) samples.clear();
  samples.add(sample);
  readySubtitleFonts.set(fonts, { generation, samples });
}

function useStageImages(
  sources: readonly StageImageLayerSource[],
  sourceKey: string,
  prewarmSources: readonly StageImageLayerSource[],
): StageImageResourceState {
  const sessionRef = useRef<StageImageResourceSession | null>(null);
  if (!sessionRef.current) {
    sessionRef.current = new StageImageResourceSession();
  }
  const [state, setState] = useState<StageImageResourceState>(
    () => sessionRef.current?.getSnapshot() ?? EMPTY_STAGE_IMAGE_RESOURCE_STATE,
  );
  const prewarmSourceKey = buildStageImageSourceKey(prewarmSources);
  const layerSourcesRef = useRef<{
    key: string;
    prewarmKey: string;
    layers: readonly StageImageLayerSource[];
    prewarmSources: readonly StageImageLayerSource[];
  }>({ key: '', prewarmKey: '', layers: [], prewarmSources: [] });
  if (
    layerSourcesRef.current.key !== sourceKey ||
    layerSourcesRef.current.prewarmKey !== prewarmSourceKey
  ) {
    layerSourcesRef.current = {
      key: sourceKey,
      prewarmKey: prewarmSourceKey,
      layers: sources,
      prewarmSources,
    };
  }

  // Reuse decoded replacements before paint. Waiting for a passive effect
  // would present the previous face and caption for one more frame.
  useLayoutEffect(() => {
    let session = sessionRef.current;
    if (!session || session.isDisposed()) {
      session = new StageImageResourceSession();
      sessionRef.current = session;
    }
    session.reconcile(layerSourcesRef.current.layers, (nextState) => {
      setState(nextState);
    });
  }, [sourceKey]);

  useEffect(() => {
    sessionRef.current?.prewarm(layerSourcesRef.current.prewarmSources);
  }, [prewarmSourceKey, sourceKey]);

  useLayoutEffect(() => {
    const session = sessionRef.current;
    return () => session?.dispose();
  }, []);

  return state;
}

function groupedStageSources(groups: readonly StageHistoryGroup[]): StageRenderResource[] {
  return groups.flatMap(group => [...group.parts, ...group.resources,
    ...groupedStageSources([...(group.histories ?? []), ...group.parts.flatMap(part => part.nestedGroup ? [part.nestedGroup] : [])])]);
}

function buildStagePartSources(
  layers: readonly StageRenderLayer[],
  projectId: string,
  imageScale?: (layer: StageRenderLayer) => number,
): StageImageLayerSource[] {
  return layers.flatMap((layer) => [
    ...layer.parts
      .filter((part) => !part.flaGraphic && part.sourceUrl.length > 0)
      .map(({ id, asset, sourceUrl }) => ({
        id,
        assetId: asset.id,
        projectId,
        sha256: asset.sha256,
        sourceUrl: imageScale && layer.visual?.kind === 'ordinary-image' && !layer.parentSpace && !layer.pinWarp
          ? exportImageSource(sourceUrl, imageScale(layer)) : sourceUrl,
      })),
    ...groupedStageSources([...(layer.historyGroups ?? []), ...layer.parts.flatMap(part => part.nestedGroup ? [part.nestedGroup] : [])])
      .filter(row => row.sourceUrl).map(({ id, asset, sourceUrl }) => ({
        id, assetId: asset.id, projectId, sha256: asset.sha256, sourceUrl,
      })),
    ...(layer.resources ?? []).map(({ id, asset, sourceUrl }) => ({
      id,
      assetId: asset.id,
      projectId,
      sha256: asset.sha256,
      sourceUrl,
    })),
  ]);
}

function buildStagePrewarmSources(
  project: Project,
  assetUrls: StageAssetUrlMap,
  assetIds: readonly string[],
): StageImageLayerSource[] {
  const seen = new Set<string>();
  return assetIds.flatMap((assetId) => {
    if (seen.has(assetId)) return [];
    seen.add(assetId);
    const asset = project.assets.find(
      (candidate) => candidate.id === assetId && candidate.kind === 'image',
    );
    const sourceUrl = assetUrls[assetId];
    if (
      !asset ||
      !asset.sha256 ||
      !/^[a-f0-9]{64}$/u.test(asset.sha256) ||
      !sourceUrl
    ) return [];
    return [{
      id: `prewarm:${assetId}`,
      assetId,
      projectId: project.id,
      sha256: asset.sha256,
      sourceUrl,
    }];
  });
}

interface StagePartImagesProps {
  ownerLayerId: string;
  effects?: LayerVisualEffects;
  effectStack?: readonly EvaluatedLayerEffect[];
  historyGroups?: readonly StageHistoryGroup[];
  sourceClip?: VisualLocalRect;
  parts: readonly StageRenderPart[];
  images: ReadonlyMap<string, HTMLImageElement>;
  composite: boolean;
  scheduleLayerDraw: boolean;
  headGroup: LayerVisualHeadGroup | null;
  visualBounds: VisualLocalRect;
  structuredVisual?: NonNullable<StageRenderLayer['visual']>['flaGraphic'];
  resources?: readonly StageRenderResource[];
  /** Shared evaluated pin-warp mesh (#1460); null keeps the ordinary image path. */
  pinWarp?: EvaluatedPinWarpMesh | null;
  /** Shared evaluated pin-warp result for cache invalidation (#1471 R3). */
  evaluatedPinWarp?: EvaluatedPinWarp | null;
}

export function StagePartImages(props: StagePartImagesProps): React.JSX.Element {
  const hasOwnHistory = props.historyGroups?.some(group =>
    group.sample.effectId && props.effectStack?.some(entry => entry.id === group.sample.effectId));
  if (!hasOwnHistory) return <StagePartImagesBody {...props} />;
  return <StageTemporalVisual bounds={props.visualBounds} sourceClip={props.sourceClip} effects={props.effects}
    stack={props.effectStack!} groups={props.historyGroups!} images={props.images} scheduleLayerDraw={props.scheduleLayerDraw}>
    <StagePartImagesBody {...props} effects={undefined} effectStack={undefined} historyGroups={undefined} />
  </StageTemporalVisual>;
}

function StagePartImagesBody({
  ownerLayerId,
  effects,
  effectStack,
  historyGroups,
  sourceClip,
  parts,
  images,
  composite,
  scheduleLayerDraw,
  headGroup,
  visualBounds,
  structuredVisual,
  resources = [],
  pinWarp = null,
  evaluatedPinWarp = null,
}: StagePartImagesProps): React.JSX.Element {
  const visualRef = useRef<Konva.Group | null>(null);
  const cachedVisualSignatureRef = useRef<string | null>(null);
  const orderedParts = useMemo(() => [...parts].sort(
    (left, right) => left.render.zIndex - right.render.zIndex || left.drawOrder - right.drawOrder,
  ), [parts]);
  const structuredImages = useMemo(() => {
    const result = new Map<string, HTMLImageElement>();
    for (const part of parts) {
      if (part.flaGraphic) continue;
      const image = images.get(part.id);
      if (image) result.set(part.asset.id, image);
    }
    for (const resource of resources) {
      const image = images.get(resource.id);
      if (image) result.set(resource.asset.id, image);
    }
    return result;
  }, [images, parts, resources]);
  const resourceAssetIdSet = useMemo(
    () => new Set(resources.map((resource) => resource.asset.id)),
    [resources],
  );
  const partStructuredCanvases = useMemo(() => {
    const result = new Map<
      string,
      NonNullable<ReturnType<typeof renderFlaGraphicCanvas>>
    >();
    for (const part of orderedParts) {
      if (!part.flaGraphic) continue;
      const rendered = renderFlaGraphicCanvas(part.flaGraphic, structuredImages);
      if (rendered) {
        result.set(part.id, rendered);
      }
    }
    return result;
  }, [orderedParts, structuredImages]);
  const complete = orderedParts.every((part) => {
    if (part.nestedGroup) return true;
    if (part.particleBatch && isGeometricParticleAppearance(part.particleBatch.appearance)) return true;
    if (!part.flaGraphic) {
      return images.has(part.id);
    }
    return part.flaGraphic.resourceAssetIds.every(
      (assetId) => !resourceAssetIdSet.has(assetId) || structuredImages.has(assetId),
    );
  });
  const structuredCanvas = useMemo(
    () => structuredVisual
      ? renderFlaGraphicCanvas(structuredVisual, structuredImages)
      : null,
    [structuredImages, structuredVisual],
  );

  const structuredWarpSource = useMemo(() => structuredCanvas && pinWarp
    ? createStructuredWarpTexture(structuredCanvas, pinWarp.rect)
    : null, [structuredCanvas, pinWarp]);
  const cacheEligible = composite && complete && orderedParts.length + (historyGroups?.length ?? 0) >= 2 &&
    visualBounds.width > 0 && visualBounds.height > 0;
  const withEffects = Boolean(effects || effectStack?.length);
  const cacheInputSignature = (cacheEligible || (withEffects && (structuredCanvas || complete)))
    ? createStageCompositeCacheSignature({
      ownerLayerId,
      composite,
      complete,
      visualBounds,
      headGroup,
      orderedParts,
      images,
      layerEffects: withEffects ? { effects, stack: effectStack, structuredVisual, resources } : undefined,
      pinWarp: evaluatedPinWarp,
      historical: historyGroups?.map(group => ({ sample: group.sample, parts: group.parts.map(({ id, asset }) => [id, asset.sha256]) })),
    }) : null;
  const appliedEffects = useRef<{ signature: string; sources: (HTMLImageElement | undefined)[] } | null>(null);
  const forceCompositeCacheRebuild = shouldForceCompositeCacheRebuild();
  useLayoutEffect(() => {
    const visual = visualRef.current;
    if (!visual) return;
    if (withEffects && cacheInputSignature !== null && (structuredCanvas || complete)) {
      const sources = [...orderedParts, ...resources].map(({ id }) => images.get(id));
      const previous = appliedEffects.current;
      if (!forceCompositeCacheRebuild && visual.isCached() && previous?.signature === cacheInputSignature &&
        sources.length === previous.sources.length && sources.every((image, index) => image === previous.sources[index])) return;
      cacheLayerVisualEffects(visual, structuredCanvas?.rect ?? visualBounds, effects, effectStack);
      cachedVisualSignatureRef.current = null;
      appliedEffects.current = { signature: cacheInputSignature, sources };
      if (scheduleLayerDraw) visual.getLayer()?.batchDraw();
      return;
    }
    if (appliedEffects.current) {
      appliedEffects.current = null;
      resetLayerVisualEffects(visual);
    }
    const previouslyCached = visual.isCached();
    if (
      shouldReuseStageCompositeCache({
        forceRebuild: forceCompositeCacheRebuild,
        previousSignature: cachedVisualSignatureRef.current,
        inputSignature: cacheInputSignature,
        cacheEligible,
        previouslyCached,
      })
    ) {
      if (cacheEligible) {
        recordPreviewDiagnostic('composite-cache-reuse', {
          ownerLayerId,
          partCount: orderedParts.length,
          visualSignature: cacheInputSignature,
        });
      }
      return;
    }
    const startedAt = previewDiagnosticNow();
    if (!cacheEligible) {
      if (previouslyCached) visual.clearCache();
      cachedVisualSignatureRef.current = cacheInputSignature;
      recordPreviewDuration('composite-cache-clear', startedAt, { ownerLayerId });
      return;
    }
    // Flatten the Body + Head + Face overlap before owner opacity is applied by
    // the outer Group. The nested Head Group is rasterized inside this
    // Character-local cache, so changing its transform leaves Body fixed.
    // Konva 10.3 replaces the canvas without releasing its pixels. clearCache()
    // also clears child caches, so leave prepared history and nested groups intact.
    if (previouslyCached && !historyGroups?.length && !orderedParts.some(part => part.nestedGroup)) {
      visual.clearCache();
    }
    visual.cache({
      x: visualBounds.x,
      y: visualBounds.y,
      width: visualBounds.width,
      height: visualBounds.height,
    });
    cachedVisualSignatureRef.current = cacheInputSignature;
    if (scheduleLayerDraw) visual.getLayer()?.batchDraw();
    recordPreviewDuration('composite-cache-rebuild', startedAt, {
      ownerLayerId,
      partCount: orderedParts.length,
      visualWidth: visualBounds.width,
      visualHeight: visualBounds.height,
      previouslyCached,
      visualSignature: cacheInputSignature,
    });
  }, [
    cacheEligible,
    cacheInputSignature,
    complete,
    effects,
    forceCompositeCacheRebuild,
    effectStack, withEffects, historyGroups, sourceClip,
    headGroup,
    images,
    orderedParts,
    resources,
    scheduleLayerDraw,
    structuredCanvas,
    visualBounds,
  ]);

  const renderPart = (part: StageRenderPart): React.JSX.Element | null => {
    const render = part.render;
    if (!render.visible) return null;
    if (part.nestedGroup) return <StageHistoryImages key={part.id} groups={[part.nestedGroup]} images={images} />;
    if (part.flaGraphic) {
      const partCanvas = partStructuredCanvases.get(part.id);
      if (!partCanvas) return null;
      return (
        <Group
          key={part.id}
          listening={false}
          opacity={render.opacity}
          offsetX={render.offsetX}
          offsetY={render.offsetY}
          rotation={render.rotationDeg}
          skewX={render.skewX ?? 0}
          skewY={render.skewY ?? 0}
          scaleX={render.scaleX}
          scaleY={render.scaleY}
          x={render.x}
          y={render.y}
        >
          <KonvaImage
            image={partCanvas.canvas}
            x={partCanvas.rect.x + part.flaGraphic.canvas.width / 2}
            y={partCanvas.rect.y + part.flaGraphic.canvas.height / 2}
            width={partCanvas.rect.width}
            height={partCanvas.rect.height}
            listening={false}
          />
        </Group>
      );
    }
    const image = images.get(part.id);
    if (part.particleBatch && (image || isGeometricParticleAppearance(part.particleBatch.appearance))) return <Group key={part.id} listening={false} opacity={render.opacity}
      x={render.x} y={render.y} offsetX={render.offsetX} offsetY={render.offsetY}
      scaleX={render.scaleX} scaleY={render.scaleY} rotation={render.rotationDeg}
      skewX={render.skewX ?? 0} skewY={render.skewY ?? 0}>
      <ParticleSprites image={image} batch={part.particleBatch} textures={structuredImages} width={render.width} height={render.height} />
    </Group>;
    if (!image) return null;
    if (pinWarp && orderedParts.length === 1) {
      // #1460: one shared evaluated mesh, painted as clipped affine triangles
      // on Canvas 2D. Mesh vertices already live in Layer-local coordinates.
      return <PinWarpImage image={image} key={part.id} mesh={pinWarp} />;
    }
    if (part.bitmapSkin) {
      // AutoRig V3: multi-bone bitmap mesh skinning shares the exact same
      // clipped affine triangle painter so Stage, Preview, and Export match.
      return (
        <Group key={part.id} listening={false} opacity={render.opacity}>
          <PinWarpImage image={image} mesh={part.bitmapSkin} />
        </Group>
      );
    }
    return (
      <KonvaImage
        height={render.height}
        image={image}
        key={part.id}
        listening={false}
        opacity={render.opacity}
        offsetX={render.offsetX}
        offsetY={render.offsetY}
        rotation={render.rotationDeg}
        skewX={render.skewX ?? 0}
        skewY={render.skewY ?? 0}
        scaleX={render.scaleX}
        scaleY={render.scaleY}
        width={render.width}
        x={render.x}
        y={render.y}
      />
    );
  };

  const headPartIds = new Set(headGroup?.partIds ?? []);

  return (
    <Group listening={false} ref={visualRef}>
      <Group listening={false} {...(sourceClip ? { clipX: sourceClip.x, clipY: sourceClip.y, clipWidth: sourceClip.width, clipHeight: sourceClip.height } : {})}>
      {historyGroups?.length ? <StageHistoryImages groups={historyGroups} images={images} /> : null}
      {structuredWarpSource && pinWarp ? <PinWarpImage image={structuredWarpSource} mesh={pinWarp} />
        : structuredCanvas && structuredVisual
        ? (
            <KonvaImage
              {...structuredCanvas.rect}
              image={structuredCanvas.canvas}
              listening={false}
            />
          )
        : complete
        ? headGroup
          ? (
              <>
                {orderedParts
                  .filter((part) => !headPartIds.has(part.id))
                  .map(renderPart)}
                <Group
                  key={headGroup.id}
                  listening={false}
                  name="stage-character-head-group"
                  {...visualHeadGroupRenderTransform(headGroup)}
                >
                  {orderedParts
                    .filter((part) => headPartIds.has(part.id))
                    .map(renderPart)}
                </Group>
              </>
            )
          : orderedParts.map(part => wrapCompositionPartClips(renderPart(part), part.compositionClips, part.id))
        : null}
      </Group>
    </Group>
  );
}

export function StageHistoryImages({ groups, images }: {
  groups: readonly StageHistoryGroup[];
  images: ReadonlyMap<string, HTMLImageElement>;
}) {
  return <>{groups.map(({ sample, parts, resources, histories }) => {
    const { a, b, c, d, tx, ty } = sample.matrix;
    const transform = new Konva.Transform([a, b, c, d, tx, ty]).decompose();
    const localImages = new Map(images);
    for (const part of [...parts, ...resources]) {
      const image = images.get(part.id) ?? images.get(part.asset.id);
      if (image) localImages.set(part.id, image);
    }
    const crop = sample.visual.explicitCompositionCrop ? sample.visual.compositionCrop : undefined;
    return <Group key={sample.id} {...transform} opacity={sample.opacity} listening={false}>
      <Group {...(crop ? { clipX: crop.x, clipY: crop.y, clipWidth: crop.width, clipHeight: crop.height } : {})} listening={false}>
        <StagePartImages ownerLayerId={`${sample.visual.ownerLayerId}:history:${sample.id}`} parts={parts} resources={resources} images={localImages}
          effects={sample.legacy} effectStack={sample.prefix} sourceClip={sample.visual.compositionCrop}
          historyGroups={histories} composite={parts.length > 1 || !!histories?.length} scheduleLayerDraw={false}
          headGroup={sample.visual.headGroup} visualBounds={sample.visual.combinedLocalBounds} structuredVisual={sample.visual.flaGraphic} />
      </Group>
    </Group>;
  })}</>;
}

/** Source samples are rasterized once per temporal pass, not painted as
 * independent stage layers. The common pixel stack inserts each underlay at
 * its authored position and applies later spatial effects to the whole owner.
 */
export function StageTemporalVisual({ bounds, sourceClip, effects, stack, groups, images, scheduleLayerDraw = true, children }: {
  bounds: VisualLocalRect;
  sourceClip?: VisualLocalRect;
  effects?: LayerVisualEffects;
  stack: readonly EvaluatedLayerEffect[];
  groups: readonly StageHistoryGroup[];
  images: ReadonlyMap<string, HTMLImageElement>;
  scheduleLayerDraw?: boolean;
  children: React.ReactNode;
}) {
  const body = useRef<Konva.Group>(null);
  const inputs = useRef(new Map<string, Konva.Group>());
  const historyBackdrops = useRef(new WeakMap<Konva.Group, HTMLCanvasElement>());
  const lastRasterized = useRef<{
    node: Konva.Group;
    bounds: VisualLocalRect;
    sourceClip: VisualLocalRect | undefined;
    effects: LayerVisualEffects | undefined;
    stack: readonly EvaluatedLayerEffect[];
    groups: readonly StageHistoryGroup[];
    images: ReadonlyMap<string, HTMLImageElement>;
    children: React.ReactNode;
  } | null>(null);
  const passes = new Map<string, StageHistoryGroup[]>();
  const detached: StageHistoryGroup[] = [];
  for (const group of groups) {
    const id = group.sample.effectId;
    if (!id || !stack.some(entry => entry.id === id)) { detached.push(group); continue; }
    const list = passes.get(id);
    if (list) list.push(group);
    else passes.set(id, [group]);
  }
  useLayoutEffect(() => {
    const node = body.current;
    if (!node) return;
    const prev = lastRasterized.current;
    if (
      prev &&
      prev.node === node &&
      node.isCached() &&
      prev.bounds.x === bounds.x &&
      prev.bounds.y === bounds.y &&
      prev.bounds.width === bounds.width &&
      prev.bounds.height === bounds.height &&
      prev.sourceClip === sourceClip &&
      prev.effects === effects &&
      prev.stack === stack &&
      prev.groups === groups &&
      prev.images === images &&
      prev.children === children
    ) {
      return;
    }
    const rasters = new Map<string, TemporalEffectUnderlay>();
    for (const [id, samples] of passes) {
      const host = inputs.current.get(id);
      if (!host) continue;
      const client = host.getClientRect({ skipTransform: true });
      const pad = Math.max(0, ...samples.map(({ sample }) => {
        const m = sample.matrix;
        return layerEffectPadding(sample.legacy, sample.prefix) * Math.max(Math.hypot(m.a, m.b), Math.hypot(m.c, m.d));
      }));
      let left = client.x - pad, top = client.y - pad;
      let right = client.x + client.width + pad, bottom = client.y + client.height + pad;
      if (sourceClip) {
        left = Math.max(left, sourceClip.x); top = Math.max(top, sourceClip.y);
        right = Math.min(right, sourceClip.x + sourceClip.width); bottom = Math.min(bottom, sourceClip.y + sourceClip.height);
      }
      if (right <= left || bottom <= top) continue;
      const x = Math.floor(left), y = Math.floor(top);
      const rect = { x, y, width: Math.ceil(right) - x, height: Math.ceil(bottom) - y };
      const capture = () => {
        // Konva.cache replaces this node's canvas. clearCache would also
        // erase every descendant's prepared prefix before we capture it.
        host.cache({ ...rect, pixelRatio: 1 });
        return host._getCachedSceneCanvas()._canvas;
      };
      const canvas = capture();
      if (samples.some(({ sample }) => needsLayerEffectBackdrop(sample.prefix))) {
        let aligned: CanvasRenderingContext2D | null | undefined;
        rasters.set(id, { rect, canvas, renderWithBackdrop: (backdrop, origin) => {
          if (aligned === undefined) {
            const surface = document.createElement('canvas'); surface.width = rect.width; surface.height = rect.height;
            aligned = surface.getContext('2d');
          }
          if (!aligned) return canvas;
          aligned.clearRect(0, 0, rect.width, rect.height);
          aligned.drawImage(backdrop, origin.x - rect.x, origin.y - rect.y);
          historyBackdrops.current.set(host, aligned.canvas);
          try { return capture(); }
          finally { historyBackdrops.current.delete(host); }
        } });
      } else rasters.set(id, { canvas, rect });
    }
    cacheLayerVisualEffects(node, bounds, effects, stack, rasters);
    lastRasterized.current = { node, bounds, sourceClip, effects, stack, groups, images, children };
    if (scheduleLayerDraw) node.getLayer()?.batchDraw();
  });
  const clip = sourceClip ? { clipX: sourceClip.x, clipY: sourceClip.y,
    clipWidth: sourceClip.width, clipHeight: sourceClip.height } : {};
  return <>
    {[...passes].map(([id, samples]) => <Group key={id} listening={false} {...clip} ref={host => {
      if (!host) { inputs.current.delete(id); return; }
      // Capture explicitly with cache(top = host). Never paint this source
      // directly in the stage or in an ancestor's effect/composition cache.
      if (host.drawScene === Konva.Group.prototype.drawScene) {
        const draw = host.drawScene;
        host.drawScene = function (canvas, top, buffer) {
          if (top !== this) return this;
          const backdrop = historyBackdrops.current.get(host);
          return backdrop && canvas
            ? drawWithLayerEffectBackdrop(canvas.getContext()._context, backdrop, () => draw.call(this, canvas, top, buffer))
            : draw.call(this, canvas, top, buffer);
        };
      }
      inputs.current.set(id, host);
    }}><StageHistoryImages groups={samples} images={images} /></Group>)}
    <Group ref={body}>
      {detached.length > 0 && <Group {...clip}><StageHistoryImages groups={detached} images={images} /></Group>}
      {children}
    </Group>
  </>;
}

const PersistentStageParts = memo(StagePartImages, (before, after) => {
  if (shouldForceCompositeCacheRebuild() || before.effects || after.effects || before.effectStack || after.effectStack || before.sourceClip || after.sourceClip || before.historyGroups || after.historyGroups ||
      before.pinWarp || after.pinWarp || before.evaluatedPinWarp || after.evaluatedPinWarp) return false;
  return canRetainStagePartNodes(before, after);
});

export function StageRenderer({
  project,
  evaluatedShot,
  precomputedVisuals,
  assetUrls,
  prewarmAssetIds = [],
  caption,
  captionStyle,
  captions,
  overlayCaptions,
  camera,
  onReady,
  onDisplayReady,
  onError,
  onImageResourceFailure,
  renderToken,
  degraded = false,
  showStageLabel = true,
  suppressDebugAttrs = false,
  drawMode = 'legacy-raf',
  preferDirectCanvas,
  displayScale,
  solidClear = false,
  stageSize,
  directOutput,
  dirtyRectScope,
  previewDirtyRectScope,
  layerEffectPreview,
}: StageRendererProps): React.JSX.Element {
  const renderStartedAt = previewDiagnosticNow();
  const [failedExpressionUrls, setFailedExpressionUrls] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const stageRef = useRef<Konva.Stage | null>(null);
  const directCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const directPainterRef = useRef<DirectStagePainter | null>(null);
  const borrowedImagesRef = useRef<{
    scopeKey: string;
    images: Map<string, HTMLImageElement>;
    urls: Map<string, string>;
  }>({ scopeKey: '', images: new Map(), urls: new Map() });
  const directCanvasSupportedRef = useRef<boolean | null>(null);
  if (directCanvasSupportedRef.current === null) {
    try {
      directCanvasSupportedRef.current =
        typeof document !== 'undefined' && Boolean(document.createElement('canvas').getContext('2d'));
    } catch {
      directCanvasSupportedRef.current = false;
    }
  }
  const dirtyRectPainter = useRef<StageDirtyRectPainter | null>(null);
  const stageRendererRef = useRef<HTMLDivElement | null>(null);
  const currentPreviewDirtyScope = useRef<string | undefined>(undefined);
  const detachPreviewDirtyCanvas = useRef<(() => void) | undefined>(undefined);
  const instrumentedLayers = useRef(new WeakSet<Konva.Layer>());
  const configurePreviewLayer = useCallback((layer: Konva.Layer | null) => {
    detachPreviewDirtyCanvas.current?.();
    detachPreviewDirtyCanvas.current = undefined;
    if (layer) {
      configureKonvaScenePixelRatio(
        layer,
        directOutput ? 1 : PREVIEW_CANVAS_PIXEL_RATIO * previewDiagnosticScenePixelRatio(),
        drawMode === 'legacy-raf',
      );
      if (previewDiagnosticNow() !== null && !instrumentedLayers.current.has(layer)) {
        instrumentedLayers.current.add(layer);
        const drawScene = layer.drawScene.bind(layer);
        layer.drawScene = ((...args: Parameters<Konva.Layer['drawScene']>) => {
          const startedAt = previewDiagnosticNow();
          const result = drawScene(...args);
          recordPreviewDuration('konva-draw-scene', startedAt, {});
          return result;
        }) as Konva.Layer['drawScene'];
      }
      if (drawMode === 'explicit-sync') return ownSynchronousStageDraws(layer);
      if (previewDirtyRectScope && drawMode === 'legacy-raf') {
        detachPreviewDirtyCanvas.current = attachProductPreviewDirtyCanvas(layer, () => currentPreviewDirtyScope.current, paint => {
          const surface = stageRendererRef.current;
          if (!surface) return;
          surface.dataset.previewDirtyPaintMode = paint.mode;
          surface.dataset.previewDirtyPixelUpperBound = paint.pixelUpperBound == null ? '' : String(paint.pixelUpperBound);
        });
      }
    }
  }, [directOutput, drawMode, previewDirtyRectScope]);
  const configureSubtitleLayer = useCallback((layer: Konva.Layer | null) => {
    if (!layer) return;
    configureKonvaScenePixelRatio(layer, PREVIEW_CANVAS_PIXEL_RATIO, drawMode === 'legacy-raf');
    if (drawMode === 'explicit-sync') return ownSynchronousStageDraws(layer);
  }, [drawMode]);
  const modelResult = useMemo(() => {
    const startedAt = previewDiagnosticNow();
    try {
      const failedImageAssetIds = new Set(
        [...failedExpressionUrls]
          .filter(([assetId, url]) => assetUrls[assetId] === url)
          .map(([assetId]) => assetId),
      );
      const model = buildStageRenderModel(stageSize ? { ...project, ...stageSize } : project, evaluatedShot, assetUrls, failedImageAssetIds, {
        camera,
        collectCandidates: false,
        precomputedVisuals,
      });
      recordPreviewDuration('stage-render-model', startedAt, {
        timeMs: evaluatedShot.timeMs,
        layerCount: model.layers.length,
      });
      return {
        model,
        error: null,
      };
    } catch (error) {
      return {
        model: null,
        error: error instanceof Error ? error : new Error('舞台模型无效。'),
      };
    }
  }, [assetUrls, camera, evaluatedShot, failedExpressionUrls, precomputedVisuals, project, stageSize]);
  const layers = modelResult.model?.layers ?? [];
  const { sources, imageSourceKey } = useMemo(() => {
    const model = modelResult.model;
    const imageScale = model && directOutput && drawMode === 'explicit-sync' ? (layer: StageRenderLayer) => {
      const projection = resolveLayerCameraTransform(layer, camera, model.width, model.height);
      return directOutput.scale * (projection?.scaleX ?? 1) *
        Math.max(Math.abs(layer.render.scaleX), Math.abs(layer.render.scaleY));
    } : undefined;
    const sources = buildStagePartSources(model?.layers ?? [], project.id, imageScale);
    return { sources, imageSourceKey: buildStageImageSourceKey(sources) };
  }, [modelResult.model, project.id, directOutput, drawMode, camera]);
  const prewarmSources = useMemo(
    () => buildStagePrewarmSources(project, assetUrls, prewarmAssetIds),
    [assetUrls, prewarmAssetIds, project],
  );
  const desiredFrame = modelResult.model
    ? {
        model: modelResult.model,
        caption,
        captionStyle,
        captions,
        overlayCaptions,
        camera,
      }
    : null;
  const imageState = useStageImages(sources, imageSourceKey, prewarmSources);
  const imageStateCurrent = imageState.desiredSourceKey === imageSourceKey;
  const recoverableFailure = imageStateCurrent && !onImageResourceFailure && imageState.failures.find((failure) =>
    assetUrls[failure.assetId] === failure.sourceUrl &&
    layers.some(({ visual, talkingAnimationElapsedMs }) => {
      const face = visual?.activeFace;
      if (talkingAnimationElapsedMs !== undefined && face?.source === 'mouth') {
        return face.assetId === failure.assetId || face.mouthResourceAssetIds?.includes(failure.assetId);
      }
      return face?.source === 'expression' && face.assetId === failure.assetId &&
        face.originalPartsFallback?.partId === failure.partId;
    }),
  );
  useEffect(() => {
    if (!recoverableFailure) return;
    setFailedExpressionUrls((previous) => new Map(previous).set(
      recoverableFailure.assetId, recoverableFailure.sourceUrl,
    ));
  }, [recoverableFailure]);
  useEffect(() => {
    imageState.optionalFailures.forEach((failure) => {
      recordPreviewDiagnostic('stage-image-prewarm-failure', {
        assetId: failure.assetId,
        reason: failure.reason,
      });
    });
  }, [imageState.optionalFailures]);
  const error = modelResult.error ?? (imageStateCurrent && !recoverableFailure ? imageState.error : null);
  const ready = isStageFrameReady({
    error,
    hasModel: modelResult.model !== null,
    imageState,
    layerCount: layers.length,
    sourceKey: imageSourceKey,
  }) && !degraded;
  const displayReady = isStageFrameReady({
    error,
    hasModel: modelResult.model !== null,
    imageState,
    layerCount: layers.length,
    sourceKey: imageSourceKey,
  });
  const committedFrameRef = useRef<StageVisualFrame | null>(null);
  useLayoutEffect(() => {
    committedFrameRef.current = commitStageVisualFrame(
      committedFrameRef.current,
      desiredFrame,
      displayReady,
    );
  }, [desiredFrame, displayReady]);
  const displayFrame = selectStageVisualFrame(
    committedFrameRef.current,
    desiredFrame,
    displayReady,
  );
  const committedFrame = committedFrameRef.current;
  const displayModel = displayFrame?.model ?? modelResult.model;
  useLayoutEffect(() => {
    recordPreviewDiagnostic('stage-commit', {
      timeMs: displayModel?.timeMs ?? -1,
      ready,
      displayReady,
    });
    recordPreviewDuration('stage-render-to-commit', renderStartedAt, {
      timeMs: displayModel?.timeMs ?? -1,
    });
  });
  const displayCaption = displayFrame?.caption ?? caption;
  const displayCaptionStyle = displayFrame?.captionStyle ?? captionStyle;
  const displayCaptions = displayFrame ? displayFrame.captions : captions;
  const displayOverlay = displayFrame ? displayFrame.overlayCaptions : overlayCaptions;
  const subtitleViewport = editorialSequence(project)?.subtitleViewport;
  const captionArea = useMemo(() => subtitleViewport ? presentationCaptionArea(project.width, project.height, subtitleViewport) : undefined,
    [project.width, project.height, subtitleViewport]);
  const outputCaptions = captionArea ? displayCaptions ?? (displayCaption ? [{ id: 'caption', text: displayCaption, style: displayCaptionStyle }] : []) : displayCaptions;

  const displayCamera = displayFrame ? displayFrame.camera : camera;
  const imageSizes = useMemo(() => {
    const sizes = new Map<string, { width: number; height: number }>();
    for (const asset of project.assets) {
      if (asset.kind === 'image' && asset.width && asset.height) {
        sizes.set(asset.id, { width: asset.width, height: asset.height });
      }
    }
    return sizes;
  }, [project.assets]);
  const coverageMaskClips = useMemo(
    () =>
      displayModel
        ? buildCoverageMaskClips(
            {
              width: displayModel.width,
              height: displayModel.height,
              layers: displayModel.layers.map((layer) => ({
                evaluated: layer,
                visual: layer.visual,
                render: layer.render,
              })),
            },
            displayCamera,
            imageSizes,
          )
        : { clips: new Map(), unresolvedMaskLayerIds: new Set<string>(), emptyMaskLayerIds: new Set<string>(), issues: [] },
    [displayCamera, displayModel, imageSizes],
  );

  const occlusionSplit = useMemo(() => {
    if (!displayModel) return null;
    const shotForOcclusion = project.shots.find((candidate) => candidate.id === displayModel.shotId);
    if (!shotForOcclusion) return null;
    return resolveCharacterPropOcclusionSplits({
      project,
      shot: shotForOcclusion,
      timeMs: displayModel.timeMs,
      layers: displayModel.layers.flatMap((stageLayer) => {
        const sourceLayer = shotForOcclusion.layers.find((row) => row.id === stageLayer.id);
        if (!sourceLayer || !isDrawableStageLayer(stageLayer)) return [];
        return [{
          id: stageLayer.id,
          layer: sourceLayer,
          effectiveDepth: stageLayer.effectiveDepth,
          visible: stageLayer.render.visible,
          opacity: stageLayer.render.opacity,
          parts: stageLayer.parts.map((part) => ({
            characterPartId: part.characterPartId,
            drawOrder: part.drawOrder,
          })),
        }];
      }),
    });
  }, [displayModel, project]);
  const hasOcclusionSplits = Boolean(
    occlusionSplit &&
      (occlusionSplit.hiddenPartIdsByCharacterId.size > 0 ||
        occlusionSplit.frontOverlaysAfterPropId.size > 0),
  );
  const directCaptions = useMemo(() => {
    if (outputCaptions) return outputCaptions;
    if (displayCaption && displayCaption.trim().length > 0) {
      return [{ id: 'caption', text: displayCaption, style: displayCaptionStyle }];
    }
    return undefined;
  }, [displayCaption, displayCaptionStyle, outputCaptions]);
  const { paint, failed } = useInteractivePaint(`${project.id}:${displayModel?.shotId}`);
  const directModel = useMemo(() => displayModel && coverageMaskClips.clips.size
    ? { ...displayModel, coverageClips: coverageMaskClips.clips } : displayModel, [displayModel, coverageMaskClips]);
  const useDirectCanvas = Boolean(
    preferDirectCanvas &&
      !degraded && !failed &&
      directCanvasSupportedRef.current &&
      drawMode === 'legacy-raf' &&
      !previewDirtyRectScope &&
      !dirtyRectScope &&
      !layerEffectPreview &&
      !displayOverlay?.length &&
      directModel &&
      !coverageMaskClips.unresolvedMaskLayerIds.size &&
      canDirectPaintModel(directModel, {
        hasCoverageMasks: Boolean(coverageMaskClips.clips.size),
        hasOcclusionSplits,
        hasExplicitBackground: Boolean(directOutput?.fill),
      }).supported,
  );
  useEffect(() => () => {
    directPainterRef.current?.dispose();
    directPainterRef.current = null;
  }, []);
  useLayoutEffect(() => {
    if (!useDirectCanvas) {
      if (directPainterRef.current) {
        directPainterRef.current.dispose();
        directPainterRef.current = null;
      }
      return;
    }
    const canvas = directCanvasRef.current;
    if (!canvas || !displayModel || !directModel || (!displayReady && !committedFrame)) return;
    const painter = directPainterRef.current ?? (directPainterRef.current = new DirectStagePainter(true));
    const borrowed = borrowedImagesRef.current;
    const scopeKey = `${project.id}:${displayModel.shotId}`;
    if (borrowed.scopeKey !== scopeKey) {
      borrowed.images.clear();
      borrowed.urls.clear();
      borrowed.scopeKey = scopeKey;
    }
    for (const [assetId, url] of borrowed.urls) {
      if (assetUrls[assetId] !== url) {
        borrowed.urls.delete(assetId);
        borrowed.images.delete(assetId);
      }
    }
    for (const layer of displayModel.layers) {
      if (!layer.render.visible) continue;
      for (const part of layer.parts) {
        const img = imageState.images.get(part.id);
        if (img) {
          borrowed.images.set(part.asset.id, img);
          borrowed.urls.set(part.asset.id, part.sourceUrl);
        }
      }
      for (const resource of layer.resources ?? []) {
        const img = imageState.images.get(resource.id);
        if (img) {
          borrowed.images.set(resource.asset.id, img);
          borrowed.urls.set(resource.asset.id, resource.sourceUrl);
        }
      }
    }
    painter.syncBorrowedAssets(borrowed.images);
    const baseRatio = directOutput ? 1 : PREVIEW_CANVAS_PIXEL_RATIO * previewDiagnosticScenePixelRatio();
    const deviceRatio = typeof window === 'undefined' ? 1 : Math.min(Math.max(window.devicePixelRatio || 1, 1), 2);
    const directPixelRatio =
      !directOutput && displayScale && displayScale > 0
        ? Math.min(baseRatio, Math.max(0.25, displayScale * deviceRatio))
        : baseRatio;
    const paintStartedAt = previewDiagnosticNow();
    paint(painter, canvas, directModel, {
      camera: displayCamera ?? null,
      solidClear,
      directOutput: directOutput ?? null,
      pixelRatio: directPixelRatio,
      captions: directCaptions,
      captionArea,
      defaultAnchorY: subtitleViewport?.subtitleAnchorY,
      showStageLabel,
      occlusionSplit: occlusionSplit ?? null,
    });
    recordPreviewDuration('direct-stage-paint', paintStartedAt, {
      timeMs: displayModel.timeMs,
    });
  }, [
    assetUrls,
    captionArea,
    directCaptions,
    directModel,
    directOutput,
    displayCamera,
    displayModel,
    displayScale,
    displayReady,
    committedFrame,
    occlusionSplit,
    paint,
    imageState.images,
    project.id,
    showStageLabel,
    solidClear,
    subtitleViewport?.subtitleAnchorY,
    useDirectCanvas,
  ]);
  const dirtyEligible = (dirtyRectScope !== undefined || previewDirtyRectScope !== undefined) && !directOutput && !displayCaption && !displayCaptions?.length && !displayOverlay?.length &&
    !layerEffectPreview && !coverageMaskClips.clips.size && !displayModel?.layers.some(layer =>
      layer.visualEffects || layer.effectStack?.length || layer.adjustments?.length || layer.pinWarp?.status === 'valid');
  const dirtyScope = dirtyEligible && !showStageLabel ? dirtyRectScope : undefined;
  useLayoutEffect(() => {
    currentPreviewDirtyScope.current = ready && dirtyEligible && !shouldForceCompositeCacheRebuild()
      ? previewDirtyRectScope : undefined;
    if (!previewDirtyRectScope && stageRendererRef.current) {
      delete stageRendererRef.current.dataset.previewDirtyPaintMode;
      delete stageRendererRef.current.dataset.previewDirtyPixelUpperBound;
    }
  }, [ready, dirtyEligible, previewDirtyRectScope]);

  useEffect(() => {
    if (modelResult.error) {
      onError?.(modelResult.error);
      return;
    }
    if (!imageStateCurrent || recoverableFailure) return;
    if (imageState.failures.length > 0) {
      if (onImageResourceFailure) {
        imageState.failures.forEach(onImageResourceFailure);
      } else {
        imageState.failures.forEach((failure) => onError?.(failure.error));
      }
      return;
    }
    if (imageState.error) {
      onError?.(imageState.error);
      return;
    }
    if (!ready) return;
    const readyEffectStartedAt = performance.now();

    if (drawMode === 'legacy-raf') {
      const frame = window.requestAnimationFrame(() => {
        const stage = stageRef.current;
        const stageRenderer = stageRendererRef.current;
        if (stageRenderer) {
          stageRenderer.dataset.stageReadyWaitMs = String(
            performance.now() - readyEffectStartedAt,
          );
        }
        if (stage) onReady?.(stage);
        else if (preferDirectCanvas && useDirectCanvas && directCanvasRef.current) onReady?.(directCanvasRef.current);
        else onError?.(new Error('Hidden export Stage is unavailable.'));
      });
      return () => window.cancelAnimationFrame(frame);
    }

    let cancelled = false;
    void (async () => {
      try {
        const fontWaitStartedAt = performance.now();
        if (displayCaptions) {
          await Promise.all(displayCaptions.map(({ text, style }) => waitForSubtitleFonts(text, style, captionArea)));
        } else await waitForSubtitleFonts(displayCaption, displayCaptionStyle, captionArea);
        if (displayOverlay?.length) await Promise.all(displayOverlay.map(({ text, style }) => waitForSubtitleFonts(text, style, captionArea)));
        if (cancelled) return;
        const stage = stageRef.current;
        const stageRenderer = stageRendererRef.current;
        if (!stage || !stageRenderer) {
          throw new Error('Hidden export Stage is unavailable.');
        }
        const fontWaitMs = performance.now() - fontWaitStartedAt;
        const drawStartedAt = performance.now();
        const sceneLayers = stage.getLayers();
        if (directOutput) {
          for (const layer of sceneLayers) {
            const context = layer.getNativeCanvasElement().getContext('2d');
            if (!context) throw new Error('The target output canvas has no 2D context.');
            context.imageSmoothingQuality = 'high';
          }
        }
        stageRenderer.dataset.stagePreviousDrawnRenderToken = stageRenderer.dataset.stageDrawnRenderToken ?? '';
        stageRenderer.dataset.stageRasterPatch = '';
        let drawnLayerCount: number;
        if (dirtyScope && sceneLayers.length === 1) {
          const painter = dirtyRectPainter.current ?? (dirtyRectPainter.current = new StageDirtyRectPainter());
          const paint = painter.draw(sceneLayers, dirtyScope);
          const patch = painter.rasterPatch();
          if (patch !== undefined) stageRenderer.dataset.stageRasterPatch = JSON.stringify(patch);
          stageRenderer.dataset.stageDirtyPaintMode = paint.mode;
          stageRenderer.dataset.stageDirtyPixelUpperBound = paint.pixelUpperBound == null ? '' : String(paint.pixelUpperBound);
          drawnLayerCount = sceneLayers.length;
        } else {
          dirtyRectPainter.current?.reset();
          drawnLayerCount = drawStageLayersSynchronously(sceneLayers);
          stageRenderer.dataset.stageDirtyPaintMode = 'full';
          stageRenderer.dataset.stageDirtyPixelUpperBound = '';
        }
        const drawDurationMs = performance.now() - drawStartedAt;
        stageRenderer.dataset.stageReadyWaitMs = String(
          performance.now() - readyEffectStartedAt,
        );
        stageRenderer.dataset.stageFontWaitMs = String(fontWaitMs);
        stageRenderer.dataset.stageDrawDurationMs = String(drawDurationMs);
        stageRenderer.dataset.stageDrawnRenderToken =
          renderToken == null ? '' : String(renderToken);
        stageRenderer.dataset.stageDrawnLayerCount = String(drawnLayerCount);
        onReady?.(stage);
      } catch (error) {
        if (!cancelled) {
          onError?.(
            error instanceof Error
              ? error
              : new Error('Hidden export Stage drawing failed.'),
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    displayCaption,
    displayCaptionStyle,
    displayCaptions,
    displayOverlay,
    captionArea,
    directOutput,
    dirtyScope,
    drawMode,
    imageState.error,
    imageState.failures,
    imageStateCurrent,
    modelResult.error,
    modelResult.model?.timeMs,
    onError,
    onImageResourceFailure,
    onReady,
    preferDirectCanvas,
    ready,
    recoverableFailure,
    renderToken,
    useDirectCanvas,
  ]);
  useEffect(() => {
    if (!displayReady) return;
    const frame = window.requestAnimationFrame(() => onDisplayReady?.());
    return () => window.cancelAnimationFrame(frame);
  }, [displayReady, onDisplayReady, renderToken]);

  const emitStageDebug = !suppressDebugAttrs || hasPreviewDiagnostics();
  const lastStageDebugAttrsRef = useRef<{
    layerRenderJson: string;
    coverageMaskLayerIds: string;
    coverageMaskTargetJson: string;
    coverageMaskUnresolvedLayerIds: string;
    pinWarpLayerIds: string;
    pinWarpInvalidLayerIds: string;
    cameraView: string;
  } | null>(null);
  const stageDebugAttrs = useMemo(() => {
    if (!displayModel) return null;
    if (!emitStageDebug) return lastStageDebugAttrsRef.current;
    const next = {
      layerRenderJson: JSON.stringify(displayModel.layers.map((layer) => layer.render)),
      coverageMaskLayerIds: JSON.stringify(
        displayModel.layers.filter((layer) => !isDrawableStageLayer(layer)).map((layer) => layer.id),
      ),
      coverageMaskTargetJson: JSON.stringify(
        [...coverageMaskClips.clips].map(([targetLayerId, clip]) => ({
          targetLayerId,
          maskLayerId: clip.maskLayerId,
        })),
      ),
      coverageMaskUnresolvedLayerIds: JSON.stringify([
        ...coverageMaskClips.unresolvedMaskLayerIds,
      ]),
      pinWarpLayerIds: JSON.stringify(
        displayModel.layers
          .filter((layer) => layer.pinWarp?.status === 'valid')
          .map((layer) => layer.id),
      ),
      pinWarpInvalidLayerIds: JSON.stringify(
        displayModel.layers
          .filter((layer) => layer.pinWarp?.status === 'invalid')
          .map((layer) => layer.id),
      ),
      cameraView: displayCamera ? JSON.stringify(displayCamera) : '',
    };
    lastStageDebugAttrsRef.current = next;
    return next;
  }, [coverageMaskClips, displayCamera, displayModel, emitStageDebug]);

  if (!modelResult.model || (error && !committedFrame)) {
    return (
      <div className="stage-error" role="alert" data-testid="stage-error">
        <strong>舞台无法渲染</strong>
        <span>{error?.message ?? '未知错误'}</span>
      </div>
    );
  }

  recordPreviewDuration('stage-render-pre-jsx', renderStartedAt, {
    timeMs: displayModel?.timeMs ?? -1,
  });

  // Only the delivery viewport is shared. Camera transforms belong to the world.
  const outputSpace = directOutput ? {
    x: directOutput.x,
    y: directOutput.y,
    scaleX: directOutput.scale,
    scaleY: directOutput.scale,
    clipWidth: displayModel!.width,
    clipHeight: displayModel!.height,
  } : {};
  const SubtitleSpace = directOutput ? Group : Fragment;
  return (
    <div
      className="stage-renderer"
      ref={stageRendererRef}
      data-logical-height={displayModel!.height}
      data-logical-width={displayModel!.width}
      data-caption-visible={String(Boolean(displayCaption))}
      data-caption-text={displayCaption ?? ''}
      data-layer-render-json={stageDebugAttrs?.layerRenderJson ?? '[]'}
      data-layer-visual-state-json={
        showStageLabel && emitStageDebug
          ? JSON.stringify(
              displayModel!.layers.map(({ id, visual }) => ({
                layerId: id,
                activeFace: visual?.activeFace
                  ? {
                      source: visual.activeFace.source,
                      assetId: visual.activeFace.assetId,
                    }
                  : null,
              })),
            )
          : undefined
      }
      data-coverage-mask-layer-ids={stageDebugAttrs?.coverageMaskLayerIds ?? '[]'}
      data-coverage-mask-target-json={stageDebugAttrs?.coverageMaskTargetJson ?? '[]'}
      data-coverage-mask-unresolved-layer-ids={stageDebugAttrs?.coverageMaskUnresolvedLayerIds ?? '[]'}
      data-pin-warp-layer-ids={stageDebugAttrs?.pinWarpLayerIds ?? '[]'}
      data-pin-warp-invalid-layer-ids={stageDebugAttrs?.pinWarpInvalidLayerIds ?? '[]'}
      data-render-contract="shared-stage-layer-v1"
      data-stage-error={String(Boolean(error))}
      data-stage-display-ready={String(displayReady)}
      data-stage-degraded={String(degraded)}
      data-stage-ready={String(ready)}
      data-stage-render-token={renderToken == null ? '' : String(renderToken)}
      data-stage-draw-mode={drawMode}
      data-stage-shot-id={displayModel!.shotId}
      data-stage-time={displayModel!.timeMs}
      data-camera-view={stageDebugAttrs?.cameraView ?? ''}
      data-testid="stage-renderer"
    >
      {showStageLabel && outputCaptions && subtitleStackNeedsRoom(outputCaptions, displayModel!.height, captionArea, subtitleViewport?.subtitleAnchorY) && (
        <span className="p63-subtitle-room-warning" role="status">字幕空间不足，请在对白属性中调整位置、字号或显示时间。</span>
      )}
      {useDirectCanvas ? (
        <canvas
          ref={directCanvasRef}
          data-stage-direct-canvas="true"
          style={{
            display: 'block',
            width: directOutput?.width ?? displayModel!.width,
            height: directOutput?.height ?? displayModel!.height,
          }}
        />
      ) : (
      <Stage
        height={directOutput?.height ?? displayModel!.height}
        listening={false}
        ref={stageRef}
        width={directOutput?.width ?? displayModel!.width}
      >
        <Layer listening={false} ref={configurePreviewLayer}>
          {directOutput?.fill ? <Rect width={directOutput.width} height={directOutput.height} fill={directOutput.fill} listening={false} /> : null}
          {!directOutput && solidClear ? <Rect width={displayModel!.width} height={displayModel!.height} fill="black" listening={false} /> : null}
          <Group
            name="camera-world"
            listening={false}
            {...outputSpace}
          >
          {directOutput && solidClear ? <Rect width={displayModel!.width} height={displayModel!.height} fill="black" listening={false} /> : null}
          {(() => {
            const layerById = new Map(displayModel!.layers.map(row => [row.id, row]));
            return displayModel!.layers.map((layer) => {
            const render = layer.render;
            // Author-level mask Layers are authoring-only; their coverage is
            // applied by `CoverageMaskClipGroup` on each target Layer.
            if (!isDrawableStageLayer(layer)) return null;
            const projection = resolveLayerCameraTransform(layer, displayCamera, displayModel!.width, displayModel!.height);
            if (!projection) return null;
            const primaryPart = layer.parts[0];
            if (!primaryPart || !render.visible) {
              return null;
            }
            const clip = coverageMaskClips.clips.get(layer.id) ?? null;
            const image = imageState.images.get(primaryPart.id);
            if (!image && !layer.visual) return null;
            const hiddenPartIds = occlusionSplit?.hiddenPartIdsByCharacterId.get(layer.id);
            const mainParts = hiddenPartIds
              ? layer.parts.filter(part => !(part.characterPartId && hiddenPartIds.has(part.characterPartId)))
              : layer.parts;
            const frontOverlays = occlusionSplit?.frontOverlaysAfterPropId.get(layer.id);
            const renderFrontOverlays = () => frontOverlays?.map((overlay) => {
              const charLayer = layerById.get(overlay.characterLayerId);
              if (!charLayer?.visual || !charLayer.render.visible) return null;
              const charProjection = resolveLayerCameraTransform(charLayer, displayCamera, displayModel!.width, displayModel!.height);
              if (!charProjection) return null;
              const charClip = coverageMaskClips.clips.get(charLayer.id) ?? null;
              const thumbParts = charLayer.parts.filter(part => Boolean(part.characterPartId && overlay.characterPartIds.has(part.characterPartId)));
              if (thumbParts.length === 0) return null;
              const charPinWarpPlan = resolvePinWarpDrawPlan(charLayer, charLayer.visual, {
                isBackground: charLayer.render.isBackground,
              });
              const charPinWarp = charPinWarpPlan.kind === 'pin-warp' ? charPinWarpPlan.mesh : null;
              const charVisualBounds = charPinWarp
                ? pinWarpMeshDrawBounds(charPinWarp)
                : charLayer.visual.combinedLocalBounds;
              return (
                <CoverageMaskClipGroup clip={charClip} key={`${charLayer.id}:thumb-front:${layer.id}`}>
                <StageLayerSpace space={charLayer.parentSpace} projection={charProjection}>
                <Group
                  listening={false}
                  name="stage-prop-front-thumb"
                  {...(charLayer.visual.explicitCompositionCrop && charLayer.visual.compositionCrop ? {
                    clipX: charLayer.visual.compositionCrop.x,
                    clipY: charLayer.visual.compositionCrop.y,
                    clipWidth: charLayer.visual.compositionCrop.width,
                    clipHeight: charLayer.visual.compositionCrop.height,
                  } : {})}
                  opacity={charLayer.render.opacity}
                  rotation={charLayer.render.rotationDeg}
                  scaleX={charLayer.render.scaleX}
                  scaleY={charLayer.render.scaleY}
                  x={charLayer.render.x}
                  y={charLayer.render.y}
                >
                  <PersistentStageParts
                    composite={needsCompositeRaster(charLayer.visual.kind, charLayer.render.opacity, directOutput)}
                    effects={layerEffectPreview?.shotId === displayModel!.shotId &&
                      layerEffectPreview.layerId === charLayer.id ? layerEffectPreview.effects : charLayer.visualEffects}
                    effectStack={charLayer.visual.adjustedEffects ?? charLayer.effectStack}
                    sourceClip={charLayer.visual.compositionCrop}
                    historyGroups={splitCharacterHistory(charLayer.historyGroups, overlay.characterPartIds)}
                    evaluatedPinWarp={charLayer.pinWarp ?? null}
                    headGroup={charLayer.visual.headGroup}
                    images={imageState.images}
                    ownerLayerId={`${charLayer.id}:thumb-front:${layer.id}`}
                    parts={thumbParts}
                    pinWarp={charPinWarp}
                    resources={charLayer.resources}
                    scheduleLayerDraw={drawMode === 'legacy-raf'}
                    structuredVisual={charLayer.visual.flaGraphic}
                    visualBounds={charVisualBounds}
                  />
                </Group>
                </StageLayerSpace>
                </CoverageMaskClipGroup>
              );
            });
            // #1460: one shared decision for the per-triangle pin-warp texture
            // path vs. the ordinary image path. Invalid/unsupported warp data
            // resolves to `plain` and keeps the pre-#1460 rendering.
            const pinWarpPlan = resolvePinWarpDrawPlan(layer, layer.visual, {
              isBackground: render.isBackground,
            });
            const pinWarp = pinWarpPlan.kind === 'pin-warp' ? pinWarpPlan.mesh : null;
            // Adjusted backgrounds use the same local part and effect cache as all
            // other images. The plain fast path would silently drop the grade.
            if ((render.isBackground && layer.visual?.kind !== 'fla-graphic' && !layer.visual?.adjustedEffects?.length) || !layer.visual) {
              if (!image) return null;
              return (
                <Fragment key={layer.id}>
                <CoverageMaskClipGroup clip={clip}>
                <StageLayerSpace space={layer.parentSpace} projection={projection}>
                <KonvaImage
                  height={render.height}
                  image={image}
                  listening={render.listening}
                  offsetX={render.offsetX}
                  offsetY={render.offsetY}
                  opacity={render.opacity}
                  rotation={render.rotationDeg}
                  scaleX={render.scaleX}
                  scaleY={render.scaleY}
                  width={render.width}
                  x={render.x}
                  y={render.y}
                />
                </StageLayerSpace>
                </CoverageMaskClipGroup>
                {renderFrontOverlays()}
                </Fragment>
              );
            }
            // #1471 R3: the warped Layer's composite/effects cache rect follows
            // the actual deformed draw bounds so the deformation is never
            // clipped; every other Layer keeps its existing rest bounds.
            const visualBounds = pinWarp
              ? pinWarpMeshDrawBounds(pinWarp)
              : layer.visual.combinedLocalBounds;
            return (
              <Fragment key={layer.id}>
              <CoverageMaskClipGroup clip={clip}>
              <StageLayerSpace space={layer.parentSpace} projection={projection}>
              <Group
                listening={render.listening}
                {...(layer.visual.explicitCompositionCrop && layer.visual.compositionCrop ? { clipX: layer.visual.compositionCrop.x,
                  clipY: layer.visual.compositionCrop.y, clipWidth: layer.visual.compositionCrop.width,
                  clipHeight: layer.visual.compositionCrop.height } : {})}
                opacity={render.opacity}
                rotation={render.rotationDeg}
                scaleX={render.scaleX}
                scaleY={render.scaleY}
                x={render.x}
                y={render.y}
              >
                <PersistentStageParts
                  composite={needsCompositeRaster(layer.visual.kind, render.opacity, directOutput)}
                  effects={layerEffectPreview?.shotId === displayModel!.shotId &&
                    layerEffectPreview.layerId === layer.id ? layerEffectPreview.effects : layer.visualEffects}
                  effectStack={layer.visual.adjustedEffects ?? layer.effectStack}
                  sourceClip={layer.visual.compositionCrop}
                  historyGroups={hiddenPartIds ? splitCharacterHistory(layer.historyGroups, undefined, hiddenPartIds) : layer.historyGroups}
                  evaluatedPinWarp={layer.pinWarp ?? null}
                  headGroup={layer.visual.headGroup}
                  images={imageState.images}
                  ownerLayerId={layer.id}
                  parts={mainParts}
                  pinWarp={pinWarp}
                  resources={layer.resources}
                  scheduleLayerDraw={drawMode === 'legacy-raf'}
                  structuredVisual={layer.visual.flaGraphic}
                  visualBounds={visualBounds}
                />
              </Group>
              </StageLayerSpace>
              </CoverageMaskClipGroup>
              {renderFrontOverlays()}
              </Fragment>
            );
            });
          })()}
          </Group>
          <SubtitleSpace {...outputSpace}>
            {outputCaptions
              ? <SubtitleStack captions={outputCaptions} area={captionArea} stageHeight={project.height} defaultAnchorY={subtitleViewport?.subtitleAnchorY} />
              : <SubtitleRenderer text={displayCaption} style={displayCaptionStyle} />}
          </SubtitleSpace>
          <Text
            fill="#e3e7ed"
            fontFamily="Segoe UI, sans-serif"
            fontSize={24}
            name="stage-preview-label"
            text="PANDA STAGE · 1920 × 1080"
            visible={showStageLabel}
            x={42}
            y={36}
          />
        </Layer>
        {!!displayOverlay?.length && <Layer listening={false} name="sequence-subtitles" ref={configureSubtitleLayer}>
          <SubtitleStack captions={displayOverlay} area={captionArea} stageHeight={project.height} defaultAnchorY={subtitleViewport?.subtitleAnchorY} />
        </Layer>}
      </Stage>
      )}
    </div>
  );
}
