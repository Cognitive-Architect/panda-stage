import { isGeometricParticleAppearance } from '../../../domain/models/particleEmitter';
import { createStructuredWarpTexture } from '../../stage/pinWarpCanvas';
import { StageHistoryImages, StageTemporalVisual } from '../../stage/StageRenderer';
import { splitCharacterHistory, buildStageHistoryGroups, buildStageNestedGroup, type RenderModelAsset } from '../../../shared/stage/render-model';
import type { EvaluatedLayerEffect } from '../../../domain/models/layerEffectStack';
import { ParticleSprites } from '../../stage/ParticleSprites';
import { wrapCompositionPartClips } from '../../stage/coverageMaskClip';
import { readCanvasControlColor } from './canvasControlColors';
import { Fragment, useLayoutEffect, useRef } from 'react';
import Konva from 'konva';
import { CharacterMotionPart, type CharacterMotionCanvas } from './CharacterMotionPart';
import {
  characterNodeForVisualPart,
  isCharacterNodeMotionEditable,
  type CharacterNodeId,
  type CharacterView,
} from '../characters/characterView';
import {
  Group,
  Image as KonvaImage,
  Line,
  Rect,
} from 'react-konva';
import {
  clampLayerPosition,
  type EvaluatedPinWarpMesh,
  type Layer,
  type LayerTransformInput,
  type PinWarpMeshDensity,
  type PinWarpPoint,
  visualPartRenderTransform,
  visualHeadGroupRenderTransform,
  type LayerVisualParts,
} from '../../../domain';
import type { StageLayerRenderInstruction } from '../../../shared/stage/layer-render-contract';
import { PinWarpEditorLayer } from './PinWarpEditorLayer';
import { PinWarpImage } from '../../stage/PinWarpImage';
import type { PinWarpEditSessionDescriptor } from './pinWarpEditorFrame';
import type {
  PositionAuthoringCommitResult,
  PositionAuthoringSessionHandle,
} from '../../stores/positionAuthoringSessionStore';
import { canvasImageForSource } from './canvasImageResources';
import {
  FlaGraphicStructureProjection,
  type FlaGraphicStructureProjectionProps,
} from './FlaGraphicStructureProjection';
import { visibleImageRect } from '../characters/characterAssemblyPreview';
import { measureImageVisibleBounds } from '../characters/measureImageVisibleBounds';
import { cacheLayerVisualEffects } from '../../stage/layerVisualEffects';
import { resolvePinWarpDrawBounds } from '../../stage/pinWarpCanvas';
import type { LayerVisualEffects } from '../../../domain/models/layerVisualEffects';
import { renderFlaGraphicCanvas } from './flaGraphicCanvasRenderer';

interface Point {
  readonly x: number;
  readonly y: number;
}

export interface AxisTransformInput {
  x: number;
  y: number;
  scaleX: number;
  scaleY: number;
  rotationDeg: number;
}

/**
 * Editor-only projection of a Layer's authored pin warp plus the shared
 * evaluated pins/mesh (#1460). The evaluated mesh stays the single commit
 * source; the drag preview below only recomputes the same pure function.
 */
export interface SelectableLayerPinWarp {
  readonly authoredWarp?: NonNullable<Layer['pinWarp']>;
  readonly sampleTimeMs?: number;
  readonly mesh: PinWarpMeshDensity;
  readonly restPins: readonly PinWarpPoint[];
  readonly pins: readonly PinWarpPoint[];
  readonly rect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly committed: EvaluatedPinWarpMesh;
}

export interface SelectableLayerPinWarpEditing {
  readonly projectInstanceId?: number | null;
  readonly enabled: boolean;
  readonly pinRadius: number;
  /** Shot/time ownership a pin drag is bound to (#1479 G2). */
  readonly shotId: string;
  /** Frame-normalised authoring time the pin drag is bound to (#1479 G2). */
  readonly timeMs: number;
  readonly onAddPin?: (rest: PinWarpPoint) => void;
  /** The single write of an owned gesture; the session identifies its frame. */
  readonly onCommitPin: (
    pinIndex: number,
    point: PinWarpPoint,
    session: PinWarpEditSessionDescriptor,
  ) => void;
}

export interface SelectionClickModifiers {
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
  readonly source?: 'drag-start';
}

export interface SelectableLayerProps {
  characterMotion?: CharacterMotionCanvas;
  effects?: LayerVisualEffects;
  effectStack?: readonly EvaluatedLayerEffect[];
  historyAssets?: readonly RenderModelAsset[];
  characterView?: CharacterView | null;
  selectedCharacterNodeId?: CharacterNodeId | null;
  /** Compatibility primary image for ordinary/legacy callers. */
  image?: HTMLImageElement;
  /** The complete visual resolved by the domain visual-parts contract. */
  visual?: LayerVisualParts;
  /** Decoded images keyed by the runtime visual-part asset id. */
  images?: ReadonlyMap<string, HTMLImageElement>;
  /** Decoded images keyed by asset id plus source version. */
  imagesByResourceKey?: ReadonlyMap<string, HTMLImageElement>;
  /** Source versions captured by a retained complete visual. */
  visualSourceKeys?: ReadonlyMap<string, string>;
  /** Hide specific character parts in the main pass when interleaved in front of a held prop. */
  hiddenCharacterPartIds?: ReadonlySet<string>;
  /** Render only specific character parts (used for the non-interactive front-thumb slice). */
  onlyCharacterPartIds?: ReadonlySet<string>;
  layer: Layer;
  nodeRef: React.RefObject<Konva.Group | null>;
  render: StageLayerRenderInstruction;
  selected: boolean;
  transformerVisible?: boolean;
  gestureContext?: string;
  viewportScale?: number;
  directEditingEnabled?: boolean;
  inheritedSpace?: boolean;
  interactionDisabled?: boolean;
  onEnterCharacterInstance?: (layerId: string, partId: string | null) => void;
  onSelect: (
    layerId: string,
    nodeId?: CharacterNodeId,
    modifiers?: SelectionClickModifiers,
  ) => void;
  onCommitPosition: (
    layerId: string,
    position: { x: number; y: number },
  ) => void;
  onCommitTransform: (
    layerId: string,
    transform: LayerTransformInput,
  ) => void;
  /** Optional axis-preserving transform callback for independent Layer Motion targets. */
  onCommitAxisTransform?: (
    layerId: string,
    transform: AxisTransformInput,
  ) => void;
  /** A scoped Position-only capability; never writes Project data directly. */
  positionAuthoringSession?: PositionAuthoringSessionHandle | null;
  /** The visual-only Shake offset that must not be baked into Position. */
  positionAuthoringShakeOffset?: Point | null;
  flaGraphicEditProjection?: FlaGraphicStructureProjectionProps | null;
  flaGraphicEditPartId?: string;
  /** Warped bitmap rendering + pin handles for a valid pin warp (#1460). */
  pinWarp?: SelectableLayerPinWarp | null;
  pinWarpEditing?: SelectableLayerPinWarpEditing | null;
  onPositionAuthoringCommit?: (result: PositionAuthoringCommitResult) => void;
  onError: (message: string) => void;
}

function extractSelectionModifiers(
  event: Konva.KonvaEventObject<MouseEvent | TouchEvent>,
): SelectionClickModifiers | undefined {
  const evt = event.evt;
  if (!evt || !('ctrlKey' in evt)) return undefined;
  if (!evt.ctrlKey && !evt.metaKey && !evt.shiftKey && !evt.altKey) return undefined;
  return {
    ctrlKey: evt.ctrlKey,
    metaKey: evt.metaKey,
    shiftKey: evt.shiftKey,
    altKey: evt.altKey,
  };
}

function stopAndSelect(
  event: Konva.KonvaEventObject<MouseEvent | TouchEvent>,
  layerId: string,
  onSelect: (
    layerId: string,
    nodeId?: CharacterNodeId,
    modifiers?: SelectionClickModifiers,
  ) => void,
): void {
  event.cancelBubble = true;
  const modifiers = extractSelectionModifiers(event);
  if (modifiers) {
    onSelect(layerId, undefined, modifiers);
  } else {
    onSelect(layerId);
  }
}

/** Resolve the actual Konva Part target, not a bounding-box guess or list ordinal. */
export function characterInstancePartIdForHit(hit: Konva.Node | null): string | null {
  const part = hit?.findAncestor((node: Konva.Node) => typeof node.getAttr('characterInstancePartId') === 'string', true);
  const id: unknown = part?.getAttr('characterInstancePartId');
  return typeof id === 'string' ? id : null;
}

interface LayerGesture {
  node: Konva.Node;
  kind: 'drag' | 'transform';
  cancelled: boolean;
}

interface LayerGestureController {
  start(node: Konva.Node, kind: 'drag' | 'transform'): void;
  end(): LayerGesture | null;
  current(): LayerGesture | null;
}

interface AppliedVisualCacheEntry {
  mode: 'effects' | 'composite';
  boundsX: number;
  boundsY: number;
  boundsWidth: number;
  boundsHeight: number;
  effectsKey: string;
  contentKey: string;
  objectRefs: readonly unknown[];
}

const appliedVisualCache = new WeakMap<Konva.Group, AppliedVisualCacheEntry>();

function serializeEffectsKey(
  effects: LayerVisualEffects | undefined,
  effectStack: readonly EvaluatedLayerEffect[] | undefined,
): string {
  const legacy = effects
    ? `${effects.blur}|${effects.feather}|${effects.silhouette ?? ''}|${effects.blend}|${effects.glow.radius}:${effects.glow.color}|${effects.outline.radius}:${effects.outline.color}`
    : '';
  const stack = effectStack?.length ? JSON.stringify(effectStack) : '';
  return `${legacy}#${stack}`;
}

function sameCacheEntry(
  previous: AppliedVisualCacheEntry | undefined,
  next: AppliedVisualCacheEntry,
): boolean {
  if (
    !previous ||
    previous.mode !== next.mode ||
    previous.boundsX !== next.boundsX ||
    previous.boundsY !== next.boundsY ||
    previous.boundsWidth !== next.boundsWidth ||
    previous.boundsHeight !== next.boundsHeight ||
    previous.effectsKey !== next.effectsKey ||
    previous.contentKey !== next.contentKey ||
    previous.objectRefs.length !== next.objectRefs.length
  ) {
    return false;
  }
  for (let index = 0; index < next.objectRefs.length; index += 1) {
    if (!Object.is(previous.objectRefs[index], next.objectRefs[index])) {
      return false;
    }
  }
  return true;
}

function restoreLayerNode(node: Konva.Node, render: StageLayerRenderInstruction): void {
  node.position({ x: render.x, y: render.y });
  node.scale({ x: render.scaleX, y: render.scaleY });
  node.rotation(render.rotationDeg);
}

export function InteractiveSelectableLayer(props: SelectableLayerProps): React.JSX.Element {
  const { gestureContext, nodeRef, render, positionAuthoringSession } = props;
  const cancelledNode = useRef<Konva.Node | null>(null);
  const activeGesture = useRef<LayerGesture | null>(null);
  const latest = useRef({ render, positionAuthoringSession });
  latest.current = { render, positionAuthoringSession };
  const listenersCleanup = useRef<(() => void) | null>(null);

  const detachListeners = () => {
    listenersCleanup.current?.();
    listenersCleanup.current = null;
  };

  const cancelActiveGesture = () => {
    const active = activeGesture.current;
    if (!active || active.cancelled) return;
    active.cancelled = true;
    detachListeners();
    const { node, kind } = active;
    restoreLayerNode(node, latest.current.render);
    if (kind === 'drag') node.stopDrag();
    else {
      const transformer = node.getStage()?.findOne<Konva.Transformer>('.layer-transformer');
      if (transformer?.nodes().includes(node)) transformer.stopTransform();
    }
    latest.current.positionAuthoringSession?.cancel();
  };

  const attachListeners = () => {
    if (listenersCleanup.current) return;
    const cancel = () => cancelActiveGesture();
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') cancelActiveGesture();
    };
    window.addEventListener('blur', cancel);
    document.addEventListener('visibilitychange', cancel);
    window.addEventListener('pointercancel', cancel, true);
    window.addEventListener('lostpointercapture', cancel, true);
    window.addEventListener('keydown', escape, true);
    listenersCleanup.current = () => {
      window.removeEventListener('blur', cancel);
      document.removeEventListener('visibilitychange', cancel);
      window.removeEventListener('pointercancel', cancel, true);
      window.removeEventListener('lostpointercapture', cancel, true);
      window.removeEventListener('keydown', escape, true);
    };
  };

  const gestureController = useRef<LayerGestureController | null>(null);
  if (!gestureController.current) {
    gestureController.current = {
      start(node, kind) {
        activeGesture.current = { node, kind, cancelled: false };
        attachListeners();
      },
      end() {
        const active = activeGesture.current;
        activeGesture.current = null;
        detachListeners();
        return active;
      },
      current() {
        return activeGesture.current;
      },
    };
  }

  useLayoutEffect(() => {
    if (cancelledNode.current && cancelledNode.current === nodeRef.current) {
      restoreLayerNode(cancelledNode.current, latest.current.render);
    }
    cancelledNode.current = null;
    return () => {
      if (activeGesture.current) {
        cancelledNode.current = activeGesture.current.node;
        cancelActiveGesture();
      }
    };
    // The context identifies the baseline evaluated values for the active gesture.
  }, [gestureContext, positionAuthoringSession]);

  useLayoutEffect(() => () => {
    detachListeners();
  }, []);

  return <SelectableLayer {...props} gesture={gestureController.current} />;
}

export function SelectableLayer({
  characterMotion,
  effects,
  effectStack,
  historyAssets,
  characterView,
  selectedCharacterNodeId,
  image,
  images,
  imagesByResourceKey,
  layer,
  nodeRef,
  render,
  selected,
  transformerVisible = false,
  gesture,
  viewportScale = 1,
  visual,
  visualSourceKeys,
  hiddenCharacterPartIds,
  onlyCharacterPartIds,
  directEditingEnabled = true,
  inheritedSpace = false,
  interactionDisabled = false,
  onEnterCharacterInstance,
  onSelect,
  onCommitPosition,
  onCommitTransform,
  onCommitAxisTransform,
  positionAuthoringSession = null,
  positionAuthoringShakeOffset = null,
  flaGraphicEditProjection = null,
  flaGraphicEditPartId,
  pinWarp = null,
  pinWarpEditing = null,
  onPositionAuthoringCommit = () => undefined,
  onError,
}: SelectableLayerProps & { gesture?: LayerGestureController }): React.JSX.Element {
  const pixel = 1 / Math.max(0.001, viewportScale);
  const selectionStroke = readCanvasControlColor('action-primary');
  const guideStroke = readCanvasControlColor('text-secondary');
  const headGroupRef: { current: Konva.Group | null } = { current: null };
  const canSelect = !interactionDisabled;
  const positionAuthoringEnabled = positionAuthoringSession !== null;
  const canMove =
    canSelect && (directEditingEnabled || positionAuthoringEnabled) && !layer.locked;
  const editingPart = Boolean(
    characterMotion?.selectedPartId ||
      characterMotion?.selectedTargetId ||
      (characterView && selectedCharacterNodeId && selectedCharacterNodeId !== 'root'),
  );
  const canTransform = canMove && !flaGraphicEditProjection && !editingPart;

  const legacyBounds = {
    x: -render.offsetX,
    y: -render.offsetY,
    width: render.width,
    height: render.height,
  };
  const visualParts = visual?.parts ?? [
    {
      partId: `${layer.id}:single`,
      ownerLayerId: layer.id,
      slot: 'single' as const,
      source: { kind: 'asset' as const, assetId: render.assetId },
      assetId: render.assetId,
      localRect: legacyBounds,
      rotationDeg: 0,
      flipX: false,
      drawOrder: 0,
      ownerZIndex: render.zIndex,
    },
  ];
  // #1471 R3: a warped Layer uses its evaluated deformed draw bounds so the
  // editor effects cache / selection outline cannot clip the deformation; every
  // other Layer keeps its existing combined bounds. #1472 F2: the pin-warp
  // editor child recomputes the same bounds from its live draft mesh and owns
  // that Layer's effect cache, so a pin drag stays live instead of frozen.
  const plainVisualBounds = visual?.combinedLocalBounds ?? legacyBounds;
  const visualBounds = resolvePinWarpDrawBounds(
    plainVisualBounds,
    pinWarp?.committed,
  );
  const firstPart = visualParts[0];
  const layerImage = (assetId: string) =>
    canvasImageForSource(assetId, visualSourceKeys?.get(assetId), images, imagesByResourceKey);
  const imageForPart = (part: (typeof visualParts)[number]) => {
    if (!part.assetId) return undefined;
    return layerImage(part.assetId) ??
      (part === firstPart && part.assetId === render.assetId && !visualSourceKeys?.has(part.assetId) ? image : undefined);
  };
  const renderGraphic = (graphic: LayerVisualParts['flaGraphic']) => {
    if (!graphic || !images) return null;
    if (!visualSourceKeys?.size) return renderFlaGraphicCanvas(graphic, images);
    const resources = new Map<string, HTMLImageElement>();
    for (const id of graphic.resourceAssetIds) {
      const source = layerImage(id);
      if (source) resources.set(id, source);
      else if (visualSourceKeys.has(id)) return null;
    }
    return renderFlaGraphicCanvas(graphic, resources);
  };
  const resolvedPartImages = visualParts.map((part) => {
    const flaGraphicCanvas = renderGraphic(part.flaGraphic);
    return {
      part,
      image: imageForPart(part),
      flaGraphicCanvas,
    };
  });
  const completeVisualReady = resolvedPartImages.every(
    ({ part, image: partImage, flaGraphicCanvas }) =>
      part.nestedGroup ? true : part.flaGraphic
        ? Boolean(flaGraphicCanvas) ||
          part.flaGraphic.resourceAssetIds.every(
            (assetId) => !visual?.resources.required.some((r) => r.assetId === assetId) || layerImage(assetId),
          )
        : Boolean(partImage) || isGeometricParticleAppearance(part.particleBatch?.appearance),
  );
  // The pin-warp editor child renders its own draft-aware effect cache, so the
  // generic effects wrapper below must not cache the live bitmap a second time.
  const pinWarpOwnsEffects = Boolean(
    pinWarp && completeVisualReady && resolvedPartImages.length === 1,
  );
  const compositeVisual =
    visual?.kind === 'composite-character' ||
    visual?.kind === 'adaptive-parts-character' ||
    visual?.kind === 'composition';
  // Adaptive FLA parts can share a pose-sized transparent canvas. Use
  // the same visible hit areas as composite face/body layers.
  const compositeNodeSelection = (visual?.kind === 'composite-character' ||
    visual?.kind === 'adaptive-parts-character') && Boolean(characterView);
  const animationVisual = visual?.parts.some(
    (part) => part.source.kind === 'animation-frame',
  ) ?? false;
  const structuredCanvas = renderGraphic(visual?.flaGraphic);
  const headGroup = visual?.headGroup ?? null;
  const headPartIds = new Set(headGroup?.partIds ?? []);
  // Motion handlers are rebuilt on each project revision. Only a selected
  // part draws handles or holds a drag draft inside the filtered group.
  const motionOverlay = characterMotion && (characterMotion.selectedTargetId ||
    characterMotion.selectedPartId || characterMotion.selectedPartIds?.length);
  const buildLocalCacheSignature = (): { contentKey: string; objectRefs: unknown[] } => {
    const objectRefs: unknown[] = [
      structuredCanvas?.canvas ?? null,
      pinWarp?.committed ?? null,
      motionOverlay ? characterMotion : Boolean(characterMotion),
      hiddenCharacterPartIds ?? null,
      onlyCharacterPartIds ?? null,
    ];
    const partsKey: string[] = [];
    for (const { part, image: partImage, flaGraphicCanvas } of resolvedPartImages) {
      objectRefs.push(
        partImage ?? null,
        flaGraphicCanvas?.canvas ?? null,
        part.bitmapSkin ?? null,
        part.particleBatch ?? null,
        part.compositionClips ?? null,
        part.nestedGroup ?? null,
      );
      if (part.imageTransform) {
        const { a, b, c, d, tx, ty } = part.imageTransform;
        partsKey.push([a, b, c, d, tx, ty].join(','));
      }
      partsKey.push(
        `${part.partId}:${part.assetId ?? ''}:${part.visible === false ? 0 : 1}:${part.opacity ?? 1}:${part.rotationDeg}:${part.flipX ? 1 : 0}:${part.localRect.x},${part.localRect.y},${part.localRect.width},${part.localRect.height}:${partImage?.naturalWidth ?? 0}x${partImage?.naturalHeight ?? 0}`,
      );
    }
    const headKey = headGroup
      ? `${headGroup.pivot.x},${headGroup.pivot.y},${headGroup.transform.translateX},${headGroup.transform.translateY},${headGroup.transform.rotationDeg},${headGroup.transform.scaleX},${headGroup.transform.scaleY},${headGroup.partIds.join(',')}`
      : '';
    const cropKey = visual?.compositionCrop
      ? `${visual.compositionCrop.x},${visual.compositionCrop.y},${visual.compositionCrop.width},${visual.compositionCrop.height}:${visual.explicitCompositionCrop ? 1 : 0}`
      : '';
    const contentKey = `${completeVisualReady ? 1 : 0}|${compositeVisual ? 1 : 0}|${flaGraphicEditPartId ?? ''}|${headKey}|${cropKey}|${partsKey.join(';')}`;
    return { contentKey, objectRefs };
  };
  const cacheCompositeVisual = (visualNode: Konva.Group | null): void => {
    if (!visualNode) return;
    if (characterMotion || flaGraphicEditPartId) {
      appliedVisualCache.delete(visualNode);
      visualNode.clearCache();
      // Refresh per-Part hit targets after all children have committed, including
      // on an unselected Layer. Avoid retaining the previous composite hit map.
      queueMicrotask(() => visualNode.getLayer()?.drawHit());
      return;
    }
    if (
      !compositeVisual ||
      !completeVisualReady ||
      visualBounds.width <= 0 ||
      visualBounds.height <= 0
    ) {
      appliedVisualCache.delete(visualNode);
      visualNode.clearCache();
      return;
    }
    const signature = buildLocalCacheSignature();
    const nextEntry: AppliedVisualCacheEntry = {
      mode: 'composite',
      boundsX: visualBounds.x,
      boundsY: visualBounds.y,
      boundsWidth: visualBounds.width,
      boundsHeight: visualBounds.height,
      effectsKey: '',
      contentKey: signature.contentKey,
      objectRefs: signature.objectRefs,
    };
    if (visualNode.isCached() && sameCacheEntry(appliedVisualCache.get(visualNode), nextEntry)) {
      return;
    }
    // Konva applies a Group opacity while drawing each child. Cache the
    // complete Body+Head+Face group first so the logical Character opacity is
    // applied once to the flattened overlap, while the outer root remains
    // the only transform/interaction owner.
    visualNode.clearCache();
    visualNode.cache({
      height: visualBounds.height,
      width: visualBounds.width,
      x: visualBounds.x,
      y: visualBounds.y,
    });
    appliedVisualCache.set(visualNode, nextEntry);
    visualNode.getLayer()?.batchDraw();
  };
  const selectVisualPart = (event: Konva.KonvaEventObject<MouseEvent | TouchEvent>, part: LayerVisualParts['parts'][number]) => {
    event.cancelBubble = true;
    const node = characterNodeForVisualPart(characterView, part);
    if (characterMotion && node?.motion === 'character-clip-v1') {
      characterMotion.select(node.partId, event.evt && 'ctrlKey' in event.evt
        ? { toggle: event.evt.ctrlKey || event.evt.metaKey, extend: event.evt.shiftKey } : undefined);
    } else if (characterMotion && node?.motion === 'character-clip-v3') {
      characterMotion.select(node.id);
    } else if (node) {
      const modifiers = extractSelectionModifiers(event);
      if (modifiers) {
        onSelect(layer.id, node.id, modifiers);
      } else {
        onSelect(layer.id, node.id);
      }
    } else {
      const modifiers = extractSelectionModifiers(event);
      if (modifiers) {
        onSelect(layer.id, undefined, modifiers);
      } else {
        onSelect(layer.id);
      }
    }
  };
  const renderPart = ({
    part,
    image: partImage,
    flaGraphicCanvas,
  }: (typeof resolvedPartImages)[number], listening = canSelect): React.JSX.Element | null => {
    const select = (event: Konva.KonvaEventObject<MouseEvent | TouchEvent>) => selectVisualPart(event, part);
    if (part.nestedGroup && historyAssets && images) return <StageHistoryImages key={part.partId}
      groups={[buildStageNestedGroup({ assets: historyAssets }, part.nestedGroup)]} images={images} />;
    if (part.flaGraphic) {
      if (flaGraphicEditProjection && flaGraphicEditPartId &&
          part.source.kind === 'adaptive-part-fla-graphic' &&
          part.source.characterPartId === flaGraphicEditPartId) {
        return (
          <Group key={part.partId} {...visualPartRenderTransform(part)} opacity={part.opacity ?? 1}>
            <Group x={part.flaGraphic.canvas.width / 2} y={part.flaGraphic.canvas.height / 2}>
              <FlaGraphicStructureProjection {...flaGraphicEditProjection} />
            </Group>
          </Group>
        );
      }
      if (!flaGraphicCanvas) return null;
      return (
        <Group
          key={part.partId}
          listening={listening}
          opacity={part.opacity ?? 1}
          onClick={select}
          onTap={select}
          {...visualPartRenderTransform(part)}
        >
          <KonvaImage
            height={flaGraphicCanvas.rect.height}
            image={flaGraphicCanvas.canvas}
            listening={listening}
            width={flaGraphicCanvas.rect.width}
            x={flaGraphicCanvas.rect.x + part.flaGraphic.canvas.width / 2}
            y={flaGraphicCanvas.rect.y + part.flaGraphic.canvas.height / 2}
          />
        </Group>
      );
    }
    if (pinWarp && partImage && resolvedPartImages.length === 1) {
      // #1460: the pin-warped bitmap + pin handles live in a hook-owning child
      // so this adapter stays a pure function of its props. Mesh vertices are
      // Layer-local, so the child applies no part transform.
      return (
        <PinWarpEditorLayer
          canSelect={listening}
          editing={pinWarpEditing}
          effects={effects ?? null}
          image={partImage}
          key={part.partId}
          layerId={layer.id}
          onSelect={select}
          pinWarp={pinWarp}
          plainBounds={visual?.combinedLocalBounds ?? visualBounds}
        />
      );
    }
    if (part.particleBatch && (partImage || isGeometricParticleAppearance(part.particleBatch.appearance))) return <Group key={part.partId} listening={listening}
      opacity={part.opacity ?? 1} {...visualPartRenderTransform(part)} onClick={select} onTap={select}>
      <Rect width={part.localRect.width} height={part.localRect.height} fill="transparent" />
      <ParticleSprites image={partImage} batch={part.particleBatch} textures={images} width={part.localRect.width} height={part.localRect.height} />
    </Group>;
    if (part.bitmapSkin && partImage) {
      return (
        <Group
          key={part.partId}
          listening={listening}
          opacity={part.opacity ?? 1}
          onClick={select}
          onTap={select}
        >
          <PinWarpImage image={partImage} mesh={part.bitmapSkin} />
        </Group>
      );
    }
    return (
      <KonvaImage
        height={part.localRect.height}
        image={partImage}
        key={part.partId}
        listening={listening}
        opacity={part.opacity ?? 1}
        onClick={select}
        onTap={select}
        {...visualPartRenderTransform(part)}
        width={part.localRect.width}
      />
    );
  };
  const interactionBoundsForPart = ({
    part,
    image: partImage,
    flaGraphicCanvas,
  }: (typeof resolvedPartImages)[number]) => {
    const graphic = part.flaGraphic;
    const visible = flaGraphicCanvas?.visibleRect;
    const alpha = graphic ? null : measureImageVisibleBounds(partImage);
    return graphic
      ? visible && {
          ...visible,
          x: visible.x + graphic.canvas.width / 2,
          y: visible.y + graphic.canvas.height / 2,
        }
      : alpha && visibleImageRect({ x: 0, y: 0, width: part.localRect.width, height: part.localRect.height }, alpha);
  };
  const renderMotionPart = (entry: (typeof resolvedPartImages)[number]) => {
    if (!characterMotion) return renderPart(entry, canSelect && !compositeNodeSelection);
    const { part } = entry;
    const node = characterNodeForVisualPart(characterView, part);
    if (node && !isCharacterNodeMotionEditable(node)) {
      return (
        <Fragment key={part.partId}>
          {renderPart(entry, false)}
          {renderHitArea(entry)}
        </Fragment>
      );
    }
    const targetId = node
      ? node.motion === 'character-clip-v1'
        ? node.partId
        : node.id
      : undefined;
    const fallbackBounds = {
      x: 0,
      y: 0,
      width: part.localRect.width,
      height: part.localRect.height,
    };
    return (
      <CharacterMotionPart
        key={motionOverlay ? part.partId + characterMotion.contextKey : part.partId}
        part={part}
        targetId={targetId}
        capabilities={node?.capabilities}
        interactionBounds={
          interactionBoundsForPart(entry) ??
          (visual?.kind === 'composite-character' ? fallbackBounds : null)
        }
        motion={characterMotion}
        owner={nodeRef}
        pointerOwner={headPartIds.has(part.partId) ? headGroupRef : nodeRef}
      >
        {renderPart(entry, false)}
      </CharacterMotionPart>
    );
  };
  const renderHitArea = (entry: (typeof resolvedPartImages)[number]): React.JSX.Element => {
    const { part } = entry;
    const visible = compositeNodeSelection ? interactionBoundsForPart(entry) : null;
    const bounds =
      visible ??
      (part.imageTransform
        ? {
            x: part.localRect.x,
            y: part.localRect.y,
            width: part.localRect.width,
            height: part.localRect.height,
          }
        : {
            x: 0,
            y: 0,
            width: part.localRect.width,
            height: part.localRect.height,
          });
    const node = characterNodeForVisualPart(characterView, part);
    const selectedNode = Boolean(node && node.id !== 'root' && node.id === selectedCharacterNodeId);
    const transform = visualPartRenderTransform(part);
    return (
      <Rect
        fill="transparent"
        height={bounds.height}
        key={`${part.partId}:hit`}
        {...(node?.role === 'part' ? { characterInstancePartId: node.partId } : {})}
        listening={canSelect}
        name={selectedNode ? 'character-node-selection' : 'composite-visual-hit-area'}
        stroke={selectedNode ? selectionStroke : undefined}
        strokeWidth={1}
        strokeScaleEnabled={false}
        hitStrokeWidth={0}
        onClick={(event) => selectVisualPart(event, part)}
        onTap={(event) => selectVisualPart(event, part)}
        {...transform}
        offsetX={transform.offsetX - bounds.x}
        offsetY={transform.offsetY - bounds.y}
        width={bounds.width}
      />
    );
  };
  const orderedPartImages = resolvedPartImages.sort(
    (left, right) => left.part.drawOrder - right.part.drawOrder,
  );
  const visiblePartImages = orderedPartImages.filter(({ part }) => {
    if (part.visible === false || (part.opacity ?? 1) <= 0) return false;
    const characterPartId = 'characterPartId' in part.source ? part.source.characterPartId : undefined;
    if (onlyCharacterPartIds) return Boolean(characterPartId && onlyCharacterPartIds.has(characterPartId));
    if (hiddenCharacterPartIds && characterPartId && hiddenCharacterPartIds.has(characterPartId)) return false;
    return true;
  });
  const renderedParts = completeVisualReady
    ? headGroup
      ? (
          <>
            {visiblePartImages
              .filter(({ part }) => !headPartIds.has(part.partId))
              .map(renderMotionPart)}
            <Group
              key={headGroup.id}
              listening={canSelect}
              name="selectable-canvas-head-group"
              ref={headGroupRef}
              {...visualHeadGroupRenderTransform(headGroup)}
            >
              {visiblePartImages
                .filter(({ part }) => headPartIds.has(part.partId))
                .map(renderMotionPart)}
            </Group>
          </>
        )
      : visiblePartImages.length === 1
        ? renderMotionPart(visiblePartImages[0]!)
        : visiblePartImages.map(renderMotionPart)
    : null;
  const renderedHitAreas =
    compositeVisual && completeVisualReady
      ? headGroup
        ? (
            <>
            {visiblePartImages
                .filter(({ part }) => !headPartIds.has(part.partId))
                .map(renderHitArea)}
              <Group
                listening={canSelect}
                name="selectable-canvas-head-hit-group"
                {...visualHeadGroupRenderTransform(headGroup)}
              >
                {visiblePartImages
                  .filter(({ part }) => headPartIds.has(part.partId))
                  .map(renderHitArea)}
              </Group>
            </>
          )
        : visiblePartImages.map(renderHitArea)
      : null;

  const structuredTexture = structuredCanvas && pinWarp && createStructuredWarpTexture(structuredCanvas, pinWarp.rect);
  const structuredVisual = structuredTexture && pinWarp ? <PinWarpEditorLayer image={structuredTexture} layerId={layer.id}
    pinWarp={pinWarp} editing={pinWarpEditing} canSelect={canSelect} plainBounds={visual?.combinedLocalBounds ?? visualBounds}
    effects={effects} onSelect={event => stopAndSelect(event, layer.id, onSelect)} />
    : structuredCanvas && visual?.flaGraphic ? (
    <KonvaImage {...structuredCanvas.rect} image={structuredCanvas.canvas} listening={canSelect}
      onClick={(event) => stopAndSelect(event, layer.id, onSelect)}
      onTap={(event) => stopAndSelect(event, layer.id, onSelect)} />
  ) : null;
  const effectBounds = pinWarp ? visualBounds : structuredCanvas?.rect ?? visualBounds;
  const historyGroups = visual?.history?.length && historyAssets && images
    ? splitCharacterHistory(buildStageHistoryGroups({ assets: historyAssets }, visual), onlyCharacterPartIds, hiddenCharacterPartIds) : [];
  const orderedHistory = Boolean(images && historyGroups.some(({ sample }) => sample.effectId &&
    effectStack?.some(entry => entry.id === sample.effectId)) && (visual?.compositionCrop || structuredVisual || completeVisualReady));
  const compositionContents = visual?.compositionCrop ? <Group clipX={visual.compositionCrop.x} clipY={visual.compositionCrop.y}
    clipWidth={visual.compositionCrop.width} clipHeight={visual.compositionCrop.height}>
    <Rect {...visual.compositionCrop} fill="transparent" />
    {!orderedHistory && historyGroups.length > 0 && images ? <StageHistoryImages groups={historyGroups} images={images} /> : null}
    {visiblePartImages.map(entry => wrapCompositionPartClips(renderMotionPart(entry), entry.part.compositionClips, entry.part.partId))}
  </Group> : null;
  const clampNode = (node: Konva.Node): void => {
    if (inheritedSpace) return;
    const position = clampLayerPosition({
      x: node.x(),
      y: node.y(),
    });
    node.position(position);
  };

  const mainPositionFromVisual = (node: Konva.Node): Point => ({
    x: node.x() - (positionAuthoringShakeOffset?.x ?? 0),
    y: node.y() - (positionAuthoringShakeOffset?.y ?? 0),
  });

  const clampPositionAuthoringNode = (node: Konva.Node): void => {
    const mainPosition = clampLayerPosition(mainPositionFromVisual(node));
    node.position({
      x: mainPosition.x + (positionAuthoringShakeOffset?.x ?? 0),
      y: mainPosition.y + (positionAuthoringShakeOffset?.y ?? 0),
    });
  };

  const resetNode = (node: Konva.Node): void => restoreLayerNode(node, render);


  return (
    <Group
      draggable={canTransform}
      id={`canvas-layer-${layer.id}`}
      listening={canSelect}
      name="selectable-canvas-layer"
      onDragStart={(event) => {
        if (gesture && event.target !== nodeRef.current) return;
        if (gesture) gesture.start(event.target, 'drag');
        event.cancelBubble = true;
        onSelect(layer.id, undefined, { source: 'drag-start' });
      }}
      onClick={(event) =>
        stopAndSelect(event, layer.id, onSelect)
      }
      onDblClick={onEnterCharacterInstance ? (event) => {
        event.cancelBubble = true;
        onEnterCharacterInstance(layer.id, characterInstancePartIdForHit(event.target));
      } : undefined}
      onDragEnd={(event) => {
        if (gesture && event.target !== nodeRef.current) return;
        if (gesture) {
          const active = gesture.end();
          if (!active || active.cancelled) return;
        }
        if (positionAuthoringSession) {
          clampPositionAuthoringNode(event.target);
          const result = positionAuthoringSession.commit(
            mainPositionFromVisual(event.target),
          );
          if (result.status === 'rejected' || result.status === 'stale') {
            resetNode(event.target);
            onError(result.error.message);
          } else {
            onPositionAuthoringCommit(result);
          }
          return;
        }
        if (!directEditingEnabled) {
          resetNode(event.target);
          return;
        }
        clampNode(event.target);
        if (Math.abs(event.target.x() - render.x) < 1e-5 && Math.abs(event.target.y() - render.y) < 1e-5) return;
        try {
          onCommitPosition(layer.id, {
            x: event.target.x(),
            y: event.target.y(),
          });
        } catch (error) {
          event.target.position({ x: render.x, y: render.y });
          onError(
            error instanceof Error
              ? error.message
              : '图层位置提交失败。',
          );
        }
      }}
      onDragMove={(event) => {
        if (gesture && (event.target !== nodeRef.current || gesture.current()?.cancelled)) return;
        if (positionAuthoringSession) {
          clampPositionAuthoringNode(event.target);
        } else {
          clampNode(event.target);
        }
        if (!positionAuthoringSession) return;
        const result = positionAuthoringSession.setDraft({
          ...mainPositionFromVisual(event.target),
        });
        if (!result.ok) {
          resetNode(event.target);
          onError(result.error.message);
        }
      }}
      onTap={(event) =>
        stopAndSelect(event, layer.id, onSelect)
      }
      opacity={render.opacity}
      onTransformStart={(event) => {
        if (gesture && event.target === nodeRef.current) gesture.start(event.target, 'transform');
      }}
      onTransformEnd={(event) => {
        if (gesture && event.target !== nodeRef.current) return;
        if (gesture) {
          const active = gesture.end();
          if (!active || active.cancelled) return;
        }
        const node = event.target as Konva.Group;
        if (positionAuthoringSession || !directEditingEnabled || flaGraphicEditProjection) {
          resetNode(node);
          return;
        }
        const scaleX = Math.abs(node.scaleX());
        const scaleY = Math.abs(node.scaleY());
        if (Math.abs(node.x() - render.x) < 1e-5 && Math.abs(node.y() - render.y) < 1e-5 &&
          Math.abs(node.rotation() - render.rotationDeg) < 1e-5 &&
          Math.abs(scaleX - Math.abs(render.scaleX)) < 1e-5 && Math.abs(scaleY - Math.abs(render.scaleY)) < 1e-5) return;
        try {
          if (onCommitAxisTransform) {
            node.scaleX(layer.flipX ? -scaleX : scaleX);
            node.scaleY(scaleY);
            onCommitAxisTransform(layer.id, {
              x: node.x(),
              y: node.y(),
              scaleX,
              scaleY,
              rotationDeg: node.rotation(),
            });
          } else {
            const scale = scaleX;
            node.scaleX(layer.flipX ? -scale : scale);
            node.scaleY(scale);
            onCommitTransform(layer.id, {
              x: node.x(),
              y: node.y(),
              scale,
              rotationDeg: node.rotation(),
              opacity: layer.opacity,
              flipX: layer.flipX,
            });
          }
        } catch (error) {
          resetNode(node);
          onError(
            error instanceof Error
              ? error.message
              : '图层变换提交失败。',
          );
        }
      }}
      ref={nodeRef}
      rotation={render.rotationDeg}
      scaleX={render.scaleX}
      scaleY={render.scaleY}
      visible={render.visible || Boolean(flaGraphicEditProjection)}
      x={render.x}
      y={render.y}
      >
        {!orderedHistory && !visual?.compositionCrop && historyGroups.length > 0 && images
          ? <StageHistoryImages groups={historyGroups} images={images} /> : null}
        {layer.source.kind === 'control' ? (
          <Group name="canvas-control-marker">
            <Rect x={-36} y={-36} width={72} height={72} fill="transparent" />
            <Line points={[-36, 0, 36, 0]} stroke={selected ? selectionStroke : guideStroke} strokeWidth={4} />
            <Line points={[0, -36, 0, 36]} stroke={selected ? selectionStroke : guideStroke} strokeWidth={4} />
          </Group>
        ) : visual?.compositionCrop ? (
          <Group {...(visual.explicitCompositionCrop ? { clipX: visual.compositionCrop.x, clipY: visual.compositionCrop.y,
            clipWidth: visual.compositionCrop.width, clipHeight: visual.compositionCrop.height } : {})}>
          {orderedHistory && images ? <StageTemporalVisual bounds={visual.compositionCrop} sourceClip={visual.compositionCrop}
            effects={effects} stack={effectStack!} groups={historyGroups} images={images}>{compositionContents}</StageTemporalVisual> :
          <Group ref={effects || effectStack?.length ? node => {
            if (!node) return;
            const signature = buildLocalCacheSignature();
            const historyRef = historyGroups.length > 0 ? historyGroups : null;
            const nextEntry: AppliedVisualCacheEntry = {
              mode: 'effects',
              boundsX: visual.compositionCrop!.x,
              boundsY: visual.compositionCrop!.y,
              boundsWidth: visual.compositionCrop!.width,
              boundsHeight: visual.compositionCrop!.height,
              effectsKey: serializeEffectsKey(effects, effectStack),
              contentKey: signature.contentKey,
              objectRefs: [...signature.objectRefs, historyRef],
            };
            if (node.isCached() && sameCacheEntry(appliedVisualCache.get(node), nextEntry)) return;
            cacheLayerVisualEffects(node, visual.compositionCrop!, effects, effectStack);
            appliedVisualCache.set(node, nextEntry);
          } : cacheCompositeVisual}>
            {compositionContents}
          </Group>}
          </Group>
        ) : flaGraphicEditProjection && !flaGraphicEditPartId ? (
          <FlaGraphicStructureProjection {...flaGraphicEditProjection} />
        ) : orderedHistory && images ? (
          <StageTemporalVisual bounds={effectBounds} effects={pinWarpOwnsEffects ? undefined : effects}
            stack={effectStack!} groups={historyGroups} images={images}>{structuredVisual ?? renderedParts}</StageTemporalVisual>
        ) : (effects && !pinWarpOwnsEffects || effectStack?.length) && (structuredVisual || completeVisualReady) ? (
          <Group name="selectable-layer-effects" ref={(node) => {
            if (!node) return;
            const activeEffects = pinWarpOwnsEffects ? undefined : effects;
            const signature = buildLocalCacheSignature();
            const nextEntry: AppliedVisualCacheEntry = {
              mode: 'effects',
              boundsX: effectBounds.x,
              boundsY: effectBounds.y,
              boundsWidth: effectBounds.width,
              boundsHeight: effectBounds.height,
              effectsKey: serializeEffectsKey(activeEffects, effectStack),
              contentKey: signature.contentKey,
              objectRefs: signature.objectRefs,
            };
            if (node.isCached() && sameCacheEntry(appliedVisualCache.get(node), nextEntry)) return;
            cacheLayerVisualEffects(node, effectBounds, activeEffects, effectStack);
            appliedVisualCache.set(node, nextEntry);
            node.getLayer()?.batchDraw();
          }}>
            {structuredVisual ?? renderedParts}
          </Group>
        ) : structuredVisual ?? (compositeVisual ? (
          <Group
            listening={canSelect && (!compositeNodeSelection || Boolean(characterMotion) || Boolean(flaGraphicEditPartId))}
            name="selectable-canvas-visual"
            ref={cacheCompositeVisual}
          >
            {renderedParts}
          </Group>
        ) : (
          renderedParts
        ))}
        {!flaGraphicEditProjection && !characterMotion ? renderedHitAreas : null}
        {!flaGraphicEditProjection && animationVisual ? (
          <Rect
            fill="#000000"
            height={visualBounds.height}
            listening={canSelect}
            name="selectable-animation-canvas-hit-area"
            opacity={0}
            onClick={(event) => stopAndSelect(event, layer.id, onSelect)}
            onTap={(event) => stopAndSelect(event, layer.id, onSelect)}
            width={visualBounds.width}
            x={visualBounds.x}
            y={visualBounds.y}
          />
        ) : null}
        {selected && !transformerVisible && completeVisualReady && !flaGraphicEditProjection && !editingPart ? (
          <Rect
          dash={layer.locked ? [6 * pixel, 4 * pixel] : undefined}
          height={visualBounds.height}
          listening={false}
          stroke={selectionStroke}
          strokeScaleEnabled={false}
          strokeWidth={1.5 * pixel}
          width={visualBounds.width}
          x={visualBounds.x}
          y={visualBounds.y}
          />
        ) : null}
    </Group>
  );
}
