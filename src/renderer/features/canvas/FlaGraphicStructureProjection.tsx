import { resolveFlaGraphicOnionFrames } from '../../../domain/models/flaGraphicStructure';
import { resolveFlaGraphicTimelineTarget } from '../../../domain/models/flaGraphicTimeline';
import { resolveFlaShapeTweenTrajectoryGuide, type FlaShapeTweenTrajectory } from '../../../domain/models/flaShapeTween';
import { readCanvasControlColor } from './canvasControlColors';
import type { FlaInstanceColor } from '../../../shared/fla-instance-color';
import { layoutFlaStaticText } from '../../../shared/fla-static-text';
import type { FlaGraphicInstanceTextOverrides } from '../../../domain/models/flaGraphicInstanceText';
import Konva from 'konva';
import { selectFlaGraphicSubtreeVisual } from '../../../domain/fla-graphic-subtree';
import {
  Circle,
  Group,
  Image as KonvaImage,
  Rect,
  Path,
  Shape,
  Text,
} from 'react-konva';
import type {
  EvaluatedFlaGraphicNode,
  FlaEditableShapeRegion,
  FlaGraphicDefinition,
  FlaGraphicShapeOverrides,
  FlaGraphicStructureFrame,
  FlaGraphicStructureNode,
  FlaGraphicInstanceTransformOverrides,
  FlaShapeTweenHintLocation,
  FlaShapeTweenTrack,
  FlaShapeVertexTarget,
  ImageAsset,
} from '../../../domain';
import {
  cloneFlaGraphicShapeOverrides,
  commandsToSvgPathD,
  decomposeSvgToEditableShapeRegions,
  evaluateFlaGraphicVisual,
  findFlaExtractedShapeRegionByPath,
  isFlaGraphicEditableSubtreeShapeNode,
  listFlaShapeRegionVertices,
  pickFlaShapeRegionAtPoint,
  resolveFlaGraphicInternalAuthoringState,
  unapplyFlaGraphicSubtreeViewBox,
  unionFlaShapeRegionBounds,
  updateFlaGraphicStructureAuthoredTransform,
  updateFlaGraphicTimelineKeyframeTransform,
  withFlaGraphicContainerTimeline,
} from '../../../domain';
import {
  localizeAbsoluteLeafMatrix,
  type AffineMatrix2D,
} from '../../../shared/affine-matrix';
import {
  flaGraphicNodeCanTransform,
  flaGraphicNodePathKey,
  type FlaGraphicEditMode,
} from './flaGraphicEditScope';
import { renderFlaGraphicCanvas } from './flaGraphicCanvasRenderer';
import {
  drawClippedBitmapHitRegion,
  drawFlaSvgShapeHitRegion,
  drawFlaVectorVisualHitRegion,
  extractFlaSvgTextForAsset,
  parseFlaSvgShapeHitGeometry,
} from './flaSvgShapeHit';
import {
  listRenderedFlaShapeTweenHintAnchors,
  pickFlaShapeTweenHintAnchor,
  resolveFlaShapeTweenHintMarkers,
  resolveFlaShapeTweenHintTolerance,
  sampleFlaShapeTweenHintPoint,
  snapFlaShapeTweenHintLocation,
  type FlaShapeTweenHintDraft,
  type FlaShapeTweenHintSide,
} from './flaShapeTweenHintAuthoring';

interface Bounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * The Konva node surface one live normal-node transform gesture depends on
 * (#1507 G4). Cancellation must stop the real drag and restore the authored
 * matrix without requiring a real canvas in tests.
 */
interface FlaStructureTransformNode {
  x(): number;
  y(): number;
  rotation(): number;
  scaleX(): number;
  scaleY(): number;
  skewX(): number;
  skewY(): number;
  setAttrs(attrs: Record<string, number>): unknown;
  getLayer(): { batchDraw(): void } | null;
  isDragging?(): boolean;
  stopDrag?(): unknown;
}

interface ActiveNodeTransformGesture {
  readonly kind: 'drag' | 'transform';
  readonly node: FlaStructureTransformNode;
  readonly path: readonly string[];
  readonly attrs: Readonly<Record<string, number>>;
  readonly gestureId: number | null;
  /** Clears Canvas ownership before the real Konva gesture is stopped. */
  readonly onCancel: (() => void) | undefined;
  cleanup(): void;
}

interface FlaStructureNodeTransformGestureState {
  active: ActiveNodeTransformGesture | null;
  cancelled: {
    readonly node: FlaStructureTransformNode;
    readonly attrs: Readonly<Record<string, number>>;
  } | null;
}

/**
 * Live normal-node transform gesture state (#1507 G4), keyed by one stable
 * editor-owned object. It deliberately lives outside the component: the
 * projection is also called as a pure function by contract tests, so it cannot
 * depend on React hooks. Native listeners exist only while a gesture is live;
 * the owning Canvas disposes the state on unmount.
 */
const nodeTransformGestureStates = new WeakMap<
  object,
  FlaStructureNodeTransformGestureState
>();

function nodeTransformGestureStateFor(
  key: object | undefined,
): FlaStructureNodeTransformGestureState | null {
  if (!key) return null;
  let state = nodeTransformGestureStates.get(key);
  if (!state) {
    state = { active: null, cancelled: null };
    nodeTransformGestureStates.set(key, state);
  }
  return state;
}

/** Stops the real Konva drag and restores the authored matrix. */
function stopNodeTransformGesture(
  state: FlaStructureNodeTransformGestureState,
  gesture: ActiveNodeTransformGesture,
): void {
  try {
    if (gesture.kind === 'drag' && gesture.node.isDragging?.()) {
      gesture.node.stopDrag?.();
    }
  } catch {
    // A destroyed node has no drag state left to stop.
  }
  try {
    gesture.node.setAttrs({ ...gesture.attrs });
    gesture.node.getLayer()?.batchDraw();
  } catch {
    // Detached node: React renders the authored transform instead.
  }
  state.cancelled = { node: gesture.node, attrs: { ...gesture.attrs } };
}

/**
 * Full gesture cancellation: the Canvas ownership is cleared FIRST, then the
 * real Konva drag/transform is stopped and the authored matrix restored. The
 * synchronous dragend/transformend emitted by the stop therefore cannot commit.
 */
function cancelNodeTransformGesture(
  state: FlaStructureNodeTransformGestureState,
): void {
  const gesture = state.active;
  if (!gesture) return;
  state.active = null;
  gesture.cleanup();
  // Mark the gesture cancelled before the stop so any synchronous end event
  // restores instead of committing.
  state.cancelled = { node: gesture.node, attrs: { ...gesture.attrs } };
  gesture.onCancel?.();
  stopNodeTransformGesture(state, gesture);
}

/**
 * Canvas-side cancellation (#1507 G4): the Canvas already cleared its ownership,
 * so the real Konva transform/drag is stopped and the authored matrix restored.
 * `stopRealTransform` stops the owner-provided Konva Transformer (the projection
 * does not own it); the marker is set before stopping so the synchronous
 * `transformend` restores and never commits.
 */
export function abortFlaStructureNodeTransformGesture(
  key: object,
  stopRealTransform?: () => void,
): void {
  const state = nodeTransformGestureStates.get(key);
  if (!state) return;
  const gesture = state.active;
  if (!gesture) return;
  state.active = null;
  gesture.cleanup();
  state.cancelled = { node: gesture.node, attrs: { ...gesture.attrs } };
  try {
    stopRealTransform?.();
  } catch {
    // A detached transformer has nothing left to stop.
  }
  stopNodeTransformGesture(state, gesture);
}

/** Removes the native cancel listeners of an unmounting editor instance. */
export function disposeFlaStructureNodeTransformGesture(key: object): void {
  const state = nodeTransformGestureStates.get(key);
  if (!state) return;
  const gesture = state.active;
  state.active = null;
  gesture?.cleanup();
  nodeTransformGestureStates.delete(key);
}

/** Restores the authored matrix for a late move/end of a cancelled gesture. */
function restoreCancelledNodeTransform(
  state: FlaStructureNodeTransformGestureState | null,
  event: Konva.KonvaEventObject<Event>,
): boolean {
  const cancelled = state?.cancelled;
  if (!cancelled || cancelled.node !== (event.target as unknown)) return false;
  try {
    cancelled.node.setAttrs({ ...cancelled.attrs });
    cancelled.node.getLayer()?.batchDraw();
  } catch {
    // Detached node: nothing to restore visually.
  }
  return true;
}

/**
 * Node attribute holding one live Shape Tween hint marker drag session. Kept on
 * the actual Konva node so it survives React re-renders of the projection while
 * the same marker is dragged (#1506 F4).
 */
const FLA_SHAPE_TWEEN_HINT_DRAG_ATTR = 'flaShapeTweenHintDragSession';

interface FlaShapeTweenHintDragAttr {
  readonly gestureId: number;
  readonly hintId: string;
  readonly pose: FlaShapeTweenHintSide;
  readonly identity: string | null;
  readonly markerX: number;
  readonly markerY: number;
}

/** Removes the native `pointercancel`/`touchcancel` listeners of one active drag. */
const hintDragCancelCleanups = new WeakMap<object, () => void>();

/**
 * The Konva marker-node surface this overlay relies on. Typed explicitly so
 * both drag handlers share one shape (Konva's event target is a Node|Stage
 * union whose generic `getAttr` signatures are not callable together).
 */
interface FlaShapeTweenHintMarkerNode {
  getAttr(name: string): unknown;
  setAttr(name: string, value: unknown): unknown;
  position(point: { readonly x: number; readonly y: number }): unknown;
  getAbsoluteScale(): { readonly x: number; readonly y: number };
  getLayer(): { batchDraw(): void } | null;
  x(): number;
  y(): number;
}

const identityMatrix: AffineMatrix2D = {
  a: 1,
  b: 0,
  c: 0,
  d: 1,
  tx: 0,
  ty: 0,
};

function matrixTransformProps(matrix: AffineMatrix2D): {
  x: number;
  y: number;
  rotation: number;
  scaleX: number;
  scaleY: number;
  skewX: number;
  skewY: number;
} | null {
  const decomposed = new Konva.Transform([
    matrix.a,
    matrix.b,
    matrix.c,
    matrix.d,
    matrix.tx,
    matrix.ty,
  ]).decompose();
  const values = [
    decomposed.x,
    decomposed.y,
    decomposed.rotation,
    decomposed.scaleX,
    decomposed.scaleY,
    decomposed.skewX,
    decomposed.skewY,
  ];
  if (!values.every(Number.isFinite)) return null;
  return {
    x: decomposed.x,
    y: decomposed.y,
    rotation: decomposed.rotation,
    scaleX: decomposed.scaleX,
    scaleY: decomposed.scaleY,
    skewX: decomposed.skewX,
    skewY: decomposed.skewY,
  };
}

function transformBounds(bounds: Bounds, matrix: AffineMatrix2D): Bounds {
  const points = [
    { x: bounds.x, y: bounds.y },
    { x: bounds.x + bounds.width, y: bounds.y },
    { x: bounds.x, y: bounds.y + bounds.height },
    { x: bounds.x + bounds.width, y: bounds.y + bounds.height },
  ].map((point) => ({
    x: matrix.a * point.x + matrix.c * point.y + matrix.tx,
    y: matrix.b * point.x + matrix.d * point.y + matrix.ty,
  }));
  const minX = Math.min(...points.map((point) => point.x));
  const minY = Math.min(...points.map((point) => point.y));
  const maxX = Math.max(...points.map((point) => point.x));
  const maxY = Math.max(...points.map((point) => point.y));
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function unionBounds(bounds: readonly (Bounds | null)[]): Bounds | null {
  const present = bounds.filter((item): item is Bounds => Boolean(item));
  if (present.length === 0) return null;
  const minX = Math.min(...present.map((item) => item.x));
  const minY = Math.min(...present.map((item) => item.y));
  const maxX = Math.max(...present.map((item) => item.x + item.width));
  const maxY = Math.max(...present.map((item) => item.y + item.height));
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function equalPath(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index]);
}

export interface FlaGraphicStructureProjectionProps {
  readonly definition: FlaGraphicDefinition;
  readonly frame: FlaGraphicStructureFrame;
  readonly images: ReadonlyMap<string, HTMLImageElement>;
  readonly svgTexts?: ReadonlyMap<string, string>;
  readonly assets: ReadonlyMap<string, Pick<ImageAsset, 'width' | 'height'>>;
  readonly scopePath: readonly string[];
  readonly occurrenceRootPath?: readonly string[];
  readonly exposureFrameOrdinal?: number;
  readonly editMode?: FlaGraphicEditMode;
  readonly timelineAuthoringActive?: boolean;
  readonly internalTimeMs?: number;
  readonly selectedNodePathKey: string | null;
  readonly selectedRegionRef?: string | null;
  readonly vertexEditActive?: boolean;
  readonly selectedVertexTarget?: FlaShapeVertexTarget | null;
  /**
   * Active direct Shape Tween hint authoring session (#1489). The track pose
   * region is the authored endpoint geometry; the overlay is only mounted for
   * the selected shape node while an endpoint pose is directly editable.
   */
  readonly shapeTweenHintEdit?: {
    readonly track: FlaShapeTweenTrack;
    readonly pose: FlaShapeTweenHintSide;
    readonly region: FlaEditableShapeRegion;
    readonly nodePath: readonly string[];
  } | null;
  /** Transient one-sided hint selection; never persisted until both sides exist. */
  readonly showShapeTweenGuides?: boolean;
  readonly shapeTweenGuideRevision?: number;
  readonly onMoveShapeTweenTrajectory?: (tweenId: string, startRevision: number, trajectory: FlaShapeTweenTrajectory) => boolean;
  readonly shapeTweenHintDraft?: FlaShapeTweenHintDraft | null;
  /**
   * Stable identity of the current hint-authoring candidate (tween, endpoint,
   * authored frame, internal time, node). Marker drags pin it at drag start so a
   * frame/endpoint/tween switch restores the marker instead of writing (#1506 F4).
   */
  readonly shapeTweenHintGestureIdentity?: string | null;
  readonly onPickShapeTweenHint?: (
    pose: FlaShapeTweenHintSide,
    location: FlaShapeTweenHintLocation,
  ) => void;
  /**
   * Owns the gesture at real `dragStart`; returns the per-gesture id echoed to
   * the cancel/move callbacks, or null when the gesture must not start.
   */
  readonly onStartShapeTweenHintGesture?: (
    hintId: string,
    pose: FlaShapeTweenHintSide,
  ) => number | null;
  /** `pointercancel`/`touchcancel` or a stale gesture: drop ownership and restore the marker. */
  readonly onCancelShapeTweenHintGesture?: (gestureId?: number) => void;
  /**
   * Returns false when the gesture was rejected; the overlay reverts the marker.
   * The per-gesture id lets the Canvas reject a late end from an older gesture.
   */
  readonly onMoveShapeTweenHint?: (
    hintId: string,
    pose: FlaShapeTweenHintSide,
    location: FlaShapeTweenHintLocation,
    gestureId?: number,
  ) => boolean;
  readonly instanceTransformOverrides?: FlaGraphicInstanceTransformOverrides;
  readonly instanceShapeOverrides?: FlaGraphicShapeOverrides;
  readonly instanceTextOverrides?: FlaGraphicInstanceTextOverrides;
  readonly hiddenLayers?: readonly string[];
  readonly instanceColor?: FlaInstanceColor;
  /** Transient gesture preview matrices; committed values live on the Layer. */
  readonly draftMatrices: Readonly<Record<string, AffineMatrix2D>>;
  readonly layerLocked: boolean;
  readonly scopeParentNodeRef: React.RefObject<Konva.Group | null>;
  readonly selectedNodeRef: React.RefObject<Konva.Group | null>;
  readonly onSelect: (path: readonly string[]) => void;
  readonly onSelectRegion?: (path: readonly string[], regionRef: string | null) => void;
  readonly onSelectVertex?: (target: FlaShapeVertexTarget | null) => void;
  readonly onMoveVertex?: (
    path: readonly string[],
    regionRef: string,
    target: FlaShapeVertexTarget,
    x: number,
    y: number,
  ) => void;
  readonly onEnter: (path: readonly string[]) => void;
  /**
   * Fired once when a real transform gesture starts (`dragstart`/
   * `transformstart`). The Canvas pins the gesture ownership at this point; a
   * later preview must never create/retarget ownership by itself (#1506 F2).
   * Returns the per-gesture id echoed to cancel/preview/commit, or null when the
   * gesture must not start (#1507 G4).
   */
  readonly onTransformStart?: (path: readonly string[]) => number | null;
  /**
   * Stable editor-owned object keying the live gesture cancellation state for
   * this projection instance (#1507 G4). The owning Canvas aborts/disposes the
   * state when the pinned context changes or the editor unmounts. Omitted in
   * pure-function contract renders (no live gesture state).
   */
  readonly gestureStateKey?: object;
  /**
   * Called before the projection stops the real Konva gesture. The Canvas clears
   * its gesture ownership synchronously here so the `dragend`/`transformend`
   * emitted by `stopDrag`/`stopTransform` can never commit (#1507 G4).
   */
  readonly onCancelTransform?: (path: readonly string[], gestureId?: number) => void;
  readonly onTransformPreview: (
    path: readonly string[],
    matrix: AffineMatrix2D,
    gestureId?: number,
  ) => void;
  readonly onCommitTransform: (
    path: readonly string[],
    matrix: AffineMatrix2D,
    gestureId?: number,
  ) => void;
  readonly onError: (message: string) => void;
}

/**
 * Applies transient shared-definition gesture drafts onto a temporary copy of
 * `definition` without mutating Project or History, then evaluates in pure
 * `definition` mode so all normalized symbol occurrences fan out in real time.
 */
export function evaluateFlaGraphicProjectionVisual(input: {
  readonly definition: FlaGraphicDefinition;
  readonly frameOrdinal: number;
  readonly editMode: FlaGraphicEditMode;
  readonly authoredFrameOrdinal?: number;
  readonly timelineAuthoringActive?: boolean;
  readonly internalTimeMs?: number;
  readonly instanceTransformOverrides?: FlaGraphicInstanceTransformOverrides;
  readonly instanceShapeOverrides?: FlaGraphicShapeOverrides;
  readonly instanceTextOverrides?: FlaGraphicInstanceTextOverrides;
  readonly hiddenLayers?: readonly string[];
  readonly instanceColor?: FlaInstanceColor;
  readonly draftMatrices: Readonly<Record<string, AffineMatrix2D>>;
}) {
  const {
    definition,
    frameOrdinal,
    editMode,
    internalTimeMs,
    timelineAuthoringActive = internalTimeMs !== undefined,
    instanceTransformOverrides,
    instanceShapeOverrides,
    instanceTextOverrides,
    hiddenLayers,
    instanceColor,
    draftMatrices,
    authoredFrameOrdinal = frameOrdinal,
  } = input;
  const draftEntries = Object.entries(draftMatrices);
  if (editMode === 'definition') {
    let previewDefinition = definition;
    if (draftEntries.length > 0 && definition.structure) {
      let nextStructure = definition.structure;
      let nextSharedShapeOverrides = definition.flaGraphicSharedShapeOverrides;
      for (const [pathKey, matrix] of draftEntries) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(pathKey);
        } catch {
          continue;
        }
        if (
          Array.isArray(parsed) &&
          parsed.every((part): part is string => typeof part === 'string')
        ) {
          if (timelineAuthoringActive) {
            const authoringState = resolveFlaGraphicInternalAuthoringState({
              structure: nextStructure,
              frameOrdinal,
              nodePath: parsed,
              internalTimeMs,
              timelineAuthoringActive: true,
            });
            if (
              authoringState.canEditTransform &&
              authoringState.target?.trackId &&
              internalTimeMs !== undefined
            ) {
              const nextTimeline = updateFlaGraphicTimelineKeyframeTransform(
                authoringState.target.timeline,
                authoringState.target.trackId,
                internalTimeMs,
                matrix,
              );
              nextStructure = withFlaGraphicContainerTimeline(
                nextStructure,
                authoringState.target,
                nextTimeline,
              );
            }
          } else {
            const updatedStructure = updateFlaGraphicStructureAuthoredTransform(
              nextStructure,
              frameOrdinal,
              parsed,
              matrix,
            );
            if (updatedStructure !== nextStructure) {
              nextStructure = updatedStructure;
            } else {
              const frameKey = String(frameOrdinal);
              const extracted = findFlaExtractedShapeRegionByPath(
                nextSharedShapeOverrides?.[frameKey],
                parsed,
              );
              if (extracted) {
                const cloned = cloneFlaGraphicShapeOverrides(nextSharedShapeOverrides);
                const owner = cloned?.[frameKey]?.[extracted.ownerPathKey];
                const entry = owner?.extractedRegions[extracted.entryIndex];
                if (cloned && entry) {
                  entry.localTransform = { ...matrix };
                  nextSharedShapeOverrides = cloned;
                }
              }
            }
          }
        }
      }
      if (
        nextStructure !== definition.structure ||
        nextSharedShapeOverrides !== definition.flaGraphicSharedShapeOverrides
      ) {
        previewDefinition = {
          ...definition,
          structure: nextStructure,
          flaGraphicSharedShapeOverrides: nextSharedShapeOverrides,
        };
      }
    }
    return evaluateFlaGraphicVisual({
      definition: previewDefinition,
      frameOrdinal,
      mode: 'definition',
      internalTimeMs,
    });
  }

  const evaluationOverrides = (() => {
    if (draftEntries.length === 0) return instanceTransformOverrides;
    const frameKey = String(authoredFrameOrdinal);
    return {
      ...(instanceTransformOverrides ?? {}),
      [frameKey]: {
        ...(instanceTransformOverrides?.[frameKey] ?? {}),
        ...draftMatrices,
      },
    } as FlaGraphicInstanceTransformOverrides;
  })();
  return evaluateFlaGraphicVisual({
    definition,
    frameOrdinal,
    mode: 'instance',
    internalTimeMs,
    instanceTransformOverrides: evaluationOverrides,
    instanceShapeOverrides,
    instanceTextOverrides,
    hiddenLayers,
    instanceColor,
  });
}

export function FlaGraphicStructureProjection({
  definition,
  frame,
  images,
  svgTexts,
  assets,
  scopePath,
  occurrenceRootPath,
  exposureFrameOrdinal,
  editMode = 'instance',
  timelineAuthoringActive = false,
  internalTimeMs,
  selectedNodePathKey,
  selectedRegionRef = null,
  vertexEditActive = false,
  selectedVertexTarget = null,
  shapeTweenHintEdit = null,
  showShapeTweenGuides = false,
  shapeTweenGuideRevision,
  onMoveShapeTweenTrajectory,
  shapeTweenHintDraft = null,
  shapeTweenHintGestureIdentity = null,
  onPickShapeTweenHint,
  onStartShapeTweenHintGesture,
  onCancelShapeTweenHintGesture,
  onMoveShapeTweenHint,
  instanceTransformOverrides,
  instanceShapeOverrides,
  instanceTextOverrides,
  hiddenLayers,
  instanceColor,
  draftMatrices,
  layerLocked,
  scopeParentNodeRef,
  selectedNodeRef,
  onSelect,
  onSelectRegion,
  onSelectVertex,
  onMoveVertex,
  onEnter,
  onTransformStart,
  gestureStateKey,
  onCancelTransform,
  onTransformPreview,
  onCommitTransform,
  onError,
}: FlaGraphicStructureProjectionProps): React.JSX.Element {
  const gestureState = nodeTransformGestureStateFor(gestureStateKey);
  const beginNodeTransformGesture = (
    event: Konva.KonvaEventObject<Event>,
    path: readonly string[],
    kind: 'drag' | 'transform',
    gestureId: number | null,
  ): void => {
    if (!gestureState) return;
    // Defensive: a newer real start replaces any stale tracked gesture.
    cancelNodeTransformGesture(gestureState);
    gestureState.cancelled = null;
    const node = event.target as unknown as FlaStructureTransformNode;
    const cancel = (): void => cancelNodeTransformGesture(gestureState);
    const cleanup = (): void => {
      if (typeof window === 'undefined') return;
      window.removeEventListener('pointercancel', cancel, true);
      window.removeEventListener('touchcancel', cancel, true);
    };
    gestureState.active = {
      kind,
      node,
      path: [...path],
      attrs: {
        x: node.x(),
        y: node.y(),
        rotation: node.rotation(),
        scaleX: node.scaleX(),
        scaleY: node.scaleY(),
        skewX: node.skewX(),
        skewY: node.skewY(),
      },
      gestureId,
      onCancel: onCancelTransform
        ? () => onCancelTransform(path, gestureId ?? undefined)
        : undefined,
      cleanup,
    };
    if (typeof window !== 'undefined') {
      // Native listeners exist only for the duration of one live gesture.
      window.addEventListener('pointercancel', cancel, true);
      window.addEventListener('touchcancel', cancel, true);
    }
  };
  const activeNodeTransformGestureId = (
    path: readonly string[],
    node: unknown,
  ): number | undefined => {
    const gesture = gestureState?.active;
    // A delayed event from the node a cancelled gesture used must never be
    // attributed to the replacement gesture that now owns the same path
    // (#1508 H3).
    return gesture &&
      (gesture.node as unknown) === node &&
      equalPath(gesture.path, path)
      ? gesture.gestureId ?? undefined
      : undefined;
  };
  const finishNodeTransformGesture = (
    path: readonly string[],
    node: unknown,
  ): number | undefined => {
    const gesture = gestureState?.active;
    if (
      !gestureState ||
      !gesture ||
      (gesture.node as unknown) !== node ||
      !equalPath(gesture.path, path)
    ) {
      return undefined;
    }
    gestureState.active = null;
    gesture.cleanup();
    return gesture.gestureId ?? undefined;
  };
  const rawVisual = evaluateFlaGraphicProjectionVisual({
    definition,
    frameOrdinal: exposureFrameOrdinal ?? frame.ordinal,
    authoredFrameOrdinal: frame.ordinal,
    editMode,
    timelineAuthoringActive,
    internalTimeMs,
    instanceTransformOverrides,
    instanceShapeOverrides,
    instanceTextOverrides,
    hiddenLayers,
    instanceColor,
    draftMatrices,
  });
  const evaluatedVisual = rawVisual && occurrenceRootPath?.length
    ? selectFlaGraphicSubtreeVisual(rawVisual, occurrenceRootPath)
    : rawVisual;
  const renderedCanvas = evaluatedVisual
    ? renderFlaGraphicCanvas(evaluatedVisual, images)
    : null;
  const onionFrames = showShapeTweenGuides && editMode === 'definition' && definition.structure
    ? resolveFlaGraphicOnionFrames(definition.structure, exposureFrameOrdinal ?? frame.ordinal)
    : undefined;
  const onionCanvases = [onionFrames?.previous, onionFrames?.next].flatMap((ordinal, side) => {
    if (ordinal === undefined) return [];
    const full = evaluateFlaGraphicVisual({ definition, frameOrdinal: ordinal, mode: 'definition' });
    const ghost = full && occurrenceRootPath?.length ? selectFlaGraphicSubtreeVisual(full, occurrenceRootPath) : full;
    const raster = ghost && renderFlaGraphicCanvas(ghost, images);
    return raster ? [{ side, ordinal, raster }] : [];
  });
  const animationFrame = definition.frames.find(
    (candidate) => candidate.ordinal === frame.ordinal,
  ) ?? definition.frames[0];
  const boundsCache = new Map<string, Bounds | null>();

  const fallbackCrop = (
    node: Extract<FlaGraphicStructureNode, { type: 'opaque' }>,
    image: HTMLImageElement,
  ): { x: number; y: number; width: number; height: number } | null => {
    if (!node.fallbackViewBox || !node.fallbackScope) return null;
    if (node.fallbackScope === 'subtree') {
      return { x: 0, y: 0, width: image.naturalWidth, height: image.naturalHeight };
    }
    if (!animationFrame || !node.fallbackAssetId) return null;
    const viewport = animationFrame.sourceViewport;
    if (viewport.width <= 0 || viewport.height <= 0) return null;
    const scaleX = image.naturalWidth / viewport.width;
    const scaleY = image.naturalHeight / viewport.height;
    const raw = {
      x: (node.fallbackViewBox.x - viewport.x) * scaleX,
      y: (node.fallbackViewBox.y - viewport.y) * scaleY,
      width: node.fallbackViewBox.width * scaleX,
      height: node.fallbackViewBox.height * scaleY,
    };
    const x = Math.max(0, raw.x);
    const y = Math.max(0, raw.y);
    const right = Math.min(image.naturalWidth, raw.x + raw.width);
    const bottom = Math.min(image.naturalHeight, raw.y + raw.height);
    if (right <= x || bottom <= y) return null;
    return { x, y, width: right - x, height: bottom - y };
  };

  const nodeContentBounds = (node: EvaluatedFlaGraphicNode): Bounds | null => {
    const key = flaGraphicNodePathKey(node.path);
    if (boundsCache.has(key)) return boundsCache.get(key) ?? null;
    if (!node.renderable) {
      boundsCache.set(key, null);
      return null;
    }
    const source = node.source;
    let result: Bounds | null = null;
    if (node.staticText) {
      result = layoutFlaStaticText(node.staticText).bounds;
    } else if (node.vectorVisual) {
      if (
        node.vectorVisual.regions.length > 0 ||
        (node.vectorVisual.residueStrokes?.length ?? 0) > 0
      ) {
        const bounds = unionFlaShapeRegionBounds(
          node.vectorVisual.regions,
          node.vectorVisual.residueStrokes,
        );
        if (bounds) {
          result = {
            x: bounds.x - node.vectorVisual.baseViewBox.x,
            y: bounds.y - node.vectorVisual.baseViewBox.y,
            width: bounds.width,
            height: bounds.height,
          };
        }
      }
    } else if (source.type === 'bitmap') {
      const asset = source.assetId ? assets.get(source.assetId) : undefined;
      if (source.assetId && images.has(source.assetId) && asset) {
        result = { x: 0, y: 0, width: asset.width, height: asset.height };
      }
    } else if (source.type === 'opaque') {
      const image = source.fallbackAssetId
        ? images.get(source.fallbackAssetId)
        : undefined;
      const asset = source.fallbackAssetId
        ? assets.get(source.fallbackAssetId)
        : undefined;
      if (
        source.fallbackScope &&
        source.fallbackViewBox &&
        image &&
        asset &&
        fallbackCrop(source, image)
      ) {
        result = {
          x: 0,
          y: 0,
          width: source.fallbackViewBox.width,
          height: source.fallbackViewBox.height,
        };
      }
    } else {
      result = unionBounds(node.children.map((child) => {
        const childBounds = nodeContentBounds(child);
        return childBounds
          ? transformBounds(childBounds, child.localTransform)
          : null;
      }));
    }
    boundsCache.set(key, result);
    return result;
  };

  const renderNode = (
    evaluatedNode: EvaluatedFlaGraphicNode,
    directScopePath: readonly string[],
    selectionAncestorPath: readonly string[] | null,
  ): React.JSX.Element | null => {
    const node = evaluatedNode.source;
    const path = evaluatedNode.path;
    const key = flaGraphicNodePathKey(path);
    const localMatrix = evaluatedNode.localTransform;
    const transform = matrixTransformProps(localMatrix);
    const content = nodeContentBounds(evaluatedNode);
    if (!transform) return null;
    const isDirectChild = equalPath(path.slice(0, -1), directScopePath);
    const imageReady = Boolean(content);
    const selectedFromTree = selectedNodePathKey === key;
    const selectable = (isDirectChild || selectedFromTree) && imageReady && !layerLocked;
    const canEditNodeTransform =
      editMode === 'definition' && timelineAuthoringActive
        ? resolveFlaGraphicInternalAuthoringState({
            structure: definition.structure,
            frameOrdinal: frame.ordinal,
            nodePath: path,
            internalTimeMs,
            timelineAuthoringActive: true,
          }).canEditTransform
        : true;
    const transformable =
      selectable && flaGraphicNodeCanTransform(node) && canEditNodeTransform;
    const bubbleToSelectionAncestor =
      !isDirectChild && selectionAncestorPath !== null && !layerLocked;
    const selectedPath: readonly string[] | null = selectedNodePathKey ? JSON.parse(selectedNodePathKey) : null;
    const containsSelection = selectedPath && path.every((id, index) => selectedPath[index] === id);
    const containsScope = path.every((id, index) => scopePath[index] === id);
    const listening = selectable || bubbleToSelectionAncestor || Boolean(containsSelection) || containsScope;
    const selected = selectable && selectedNodePathKey === key;
    const childSelectionAncestorPath = selectable &&
        (node.type === 'group' || node.type === 'symbol')
      ? path
      : selectionAncestorPath;
    const setSelection = (event: Konva.KonvaEventObject<MouseEvent | TouchEvent>): void => {
      event.cancelBubble = true;
      onSelect(path);
    };
    const handleTransformEnd = (event: Konva.KonvaEventObject<Event>): void => {
      event.cancelBubble = true;
      // A late end from a gesture cancelled by a context switch/native cancel
      // restores the authored matrix and never commits.
      if (restoreCancelledNodeTransform(gestureState, event)) return;
      const gestureId = finishNodeTransformGesture(path, event.target);
      if (!transformable) return;
      const parentKonvaMatrix = scopeParentNodeRef.current
        ?.getAbsoluteTransform()
        .getMatrix();
      if (!parentKonvaMatrix) {
        event.target.setAttrs(transform);
        onError('Graphic parent transform is unavailable; the gesture was reverted.');
        return;
      }
      const absolute = event.target.getAbsoluteTransform().getMatrix();
      const localized = localizeAbsoluteLeafMatrix(
        matrixFromKonva(parentKonvaMatrix),
        matrixFromKonva(absolute),
      );
      if (!localized.ok) {
        event.target.setAttrs(transform);
        onError(localized.message);
        return;
      }
      onCommitTransform(
        path,
        unapplyFlaGraphicSubtreeViewBox(node, localized.value),
        gestureId,
      );
    };
    const handleTransformStart = (event: Konva.KonvaEventObject<Event>): void => {
      event.cancelBubble = true;
      if (!transformable) return;
      const gestureId = onTransformStart?.(path) ?? null;
      beginNodeTransformGesture(event, path, 'transform', gestureId);
    };
    const handleTransformPreview = (event: Konva.KonvaEventObject<Event>): void => {
      event.cancelBubble = true;
      if (restoreCancelledNodeTransform(gestureState, event)) return;
      if (!transformable) return;
      const parentKonvaMatrix = scopeParentNodeRef.current
        ?.getAbsoluteTransform()
        .getMatrix();
      if (!parentKonvaMatrix) return;
      const absolute = event.target.getAbsoluteTransform().getMatrix();
      const localized = localizeAbsoluteLeafMatrix(
        matrixFromKonva(parentKonvaMatrix),
        matrixFromKonva(absolute),
      );
      if (localized.ok) {
        onTransformPreview(
          path,
          unapplyFlaGraphicSubtreeViewBox(node, localized.value),
          activeNodeTransformGestureId(path, event.target),
        );
      }
    };
    const handleDragStart = (event: Konva.KonvaEventObject<DragEvent>): void => {
      event.cancelBubble = true;
      if (!transformable) return;
      onSelect(path);
      const gestureId = onTransformStart?.(path) ?? null;
      beginNodeTransformGesture(event as Konva.KonvaEventObject<Event>, path, 'drag', gestureId);
    };
    const handleDragEnd = (event: Konva.KonvaEventObject<DragEvent>): void => {
      event.cancelBubble = true;
      handleTransformEnd(event as Konva.KonvaEventObject<Event>);
    };
    const children = evaluatedNode.children.map((child) =>
      renderNode(child, directScopePath, childSelectionAncestorPath),
    );
    const canEnter =
      selectable &&
      (node.type === 'group' || node.type === 'symbol') &&
      evaluatedNode.children.length > 0;
    const wrapperRef = selected
      ? selectedNodeRef
      : equalPath(path, selectedPath ? selectedPath.slice(0, -1) : scopePath)
        ? scopeParentNodeRef
        : undefined;

    const assetId = node.type === 'opaque' ? node.fallbackAssetId : undefined;
    const shapeSvgText =
      isFlaGraphicEditableSubtreeShapeNode(node)
        ? extractFlaSvgTextForAsset(
            assetId,
            assetId ? images.get(assetId) : undefined,
            svgTexts,
          )
        : null;
    const vectorVisual = evaluatedNode.vectorVisual;
    const baseViewBoxForShape =
      vectorVisual?.baseViewBox ??
      (node.type === 'opaque' ? node.fallbackViewBox : undefined);
    const regionsForShape = (() => {
      if (vectorVisual) return vectorVisual.regions;
      if (shapeSvgText && isFlaGraphicEditableSubtreeShapeNode(node)) {
        return decomposeSvgToEditableShapeRegions(shapeSvgText, {
          ...(node.sourceRef ? { sourceShapeRef: node.sourceRef } : {}),
          ...(node.fallbackViewBox ? { baseViewBox: node.fallbackViewBox } : {}),
        }).regions;
      }
      return [];
    })();
    const activeEditRegion =
      selected && vertexEditActive && !layerLocked && regionsForShape.length > 0
        ? regionsForShape.find((candidate) => candidate.regionRef === selectedRegionRef) ??
          (regionsForShape.length === 1 ? regionsForShape[0] : undefined)
        : undefined;
    const editingVerticesHere = Boolean(activeEditRegion && baseViewBoxForShape);
    const hintEditHere =
      shapeTweenHintEdit &&
      selected &&
      !layerLocked &&
      !editingVerticesHere &&
      Boolean(baseViewBoxForShape) &&
      equalPath(shapeTweenHintEdit.nodePath, path)
        ? shapeTweenHintEdit
        : null;

    const setLeafSelection = (
      event: Konva.KonvaEventObject<MouseEvent | TouchEvent>,
    ): void => {
      event.cancelBubble = true;
      let pickedRef: string | null = evaluatedNode.regionRef ?? null;
      if (!pickedRef && regionsForShape.length > 0 && baseViewBoxForShape) {
        const pointer = event.target.getRelativePointerPosition();
        if (pointer) {
          const picked = pickFlaShapeRegionAtPoint(
            regionsForShape,
            pointer.x + baseViewBoxForShape.x,
            pointer.y + baseViewBoxForShape.y,
          );
          pickedRef = picked?.regionRef ?? null;
        } else if (regionsForShape.length === 1) {
          pickedRef = regionsForShape[0]!.regionRef;
        }
      }
      if (onSelectRegion) onSelectRegion(path, pickedRef);
      else onSelect(path);
    };

    const isLeafNode = node.type === 'bitmap' || node.type === 'opaque';
    const shouldMountLeafHit =
      isLeafNode && Boolean(content) && !layerLocked && (selectable || bubbleToSelectionAncestor);
    const leafHitElement = (() => {
      if (!shouldMountLeafHit || !content) return null;
      const hitName = `fla-structure-hit-${node.id}`;
      const hitHandlers = selectable
        ? { onClick: setLeafSelection, onTap: setLeafSelection }
        : {};
      if (vectorVisual) {
        if (
          vectorVisual.regions.length === 0 &&
          (vectorVisual.residueStrokes?.length ?? 0) === 0
        ) {
          return null;
        }
        const worldTransform = evaluatedNode.worldTransform;
        const clipPaths = evaluatedNode.clipPaths;
        return (
          <Shape
            height={content.height}
            hitFunc={(context, shape) => {
              drawFlaVectorVisualHitRegion(context, shape, {
                vectorVisual,
                nodeWorldTransform: worldTransform,
                clipPaths,
              });
            }}
            listening
            name={hitName}
            width={content.width}
            x={content.x}
            y={content.y}
            {...hitHandlers}
          />
        );
      }
      if (isFlaGraphicEditableSubtreeShapeNode(node)) {
        if (shapeSvgText !== null) {
          const geometry = parseFlaSvgShapeHitGeometry(shapeSvgText);
          if (geometry.primitives.length === 0) return null;
          const viewBox = node.fallbackViewBox!;
          const worldTransform = evaluatedNode.worldTransform;
          const clipPaths = evaluatedNode.clipPaths;
          return (
            <Shape
              height={content.height}
              hitFunc={(context, shape) => {
                drawFlaSvgShapeHitRegion(context, shape, {
                  viewBox,
                  geometry,
                  nodeWorldTransform: worldTransform,
                  clipPaths,
                });
              }}
              listening
              name={hitName}
              width={content.width}
              x={content.x}
              y={content.y}
              {...hitHandlers}
            />
          );
        }
      }
      if (node.type === 'bitmap' && evaluatedNode.clipPaths.length > 0) {
        const worldTransform = evaluatedNode.worldTransform;
        const clipPaths = evaluatedNode.clipPaths;
        return (
          <Shape
            height={content.height}
            hitFunc={(context, shape) => {
              drawClippedBitmapHitRegion(context, shape, {
                width: content.width,
                height: content.height,
                nodeWorldTransform: worldTransform,
                clipPaths,
              });
            }}
            listening
            name={hitName}
            width={content.width}
            x={content.x}
            y={content.y}
            {...hitHandlers}
          />
        );
      }
      return (
        <Rect
          fill="#000000"
          height={content.height}
          listening
          name={hitName}
          opacity={0}
          width={content.width}
          x={content.x}
          y={content.y}
          {...hitHandlers}
        />
      );
    })();

    const vertexEditOverlay =
      editingVerticesHere && activeEditRegion && baseViewBoxForShape
        ? (() => {
            const handles = listFlaShapeRegionVertices(activeEditRegion);
            const originX = baseViewBoxForShape.x;
            const originY = baseViewBoxForShape.y;
            const contourPaths = activeEditRegion.contours
              .map((c) => commandsToSvgPathD(c.commands))
              .filter(Boolean);
            return (
              <Group name="fla-shape-vertex-overlay">
                <Shape
                  listening={false}
                  name="fla-shape-region-outline"
                  sceneFunc={(context) => {
                    const Path2DConstructor = globalThis.Path2D;
                    if (!Path2DConstructor || contourPaths.length === 0) return;
                    const raw = context._context;
                    raw.save();
                    raw.translate(-originX, -originY);
                    raw.strokeStyle = '#55b6ff';
                    raw.lineWidth = 1.5;
                    for (const d of contourPaths) {
                      raw.stroke(new Path2DConstructor(d));
                    }
                    raw.restore();
                  }}
                />
                {handles.map((handle) => {
                  const isControl = handle.pointKind !== 'anchor';
                  const isSelectedHandle =
                    selectedVertexTarget !== null &&
                    selectedVertexTarget.contourIndex === handle.contourIndex &&
                    selectedVertexTarget.commandIndex === handle.commandIndex &&
                    selectedVertexTarget.pointKind === handle.pointKind;
                  const handleKey = `${handle.contourIndex}:${handle.commandIndex}:${handle.pointKind}`;
                  return (
                    <Circle
                      key={handleKey}
                      draggable
                      fill={
                        isSelectedHandle
                          ? '#ffb74d'
                          : isControl
                            ? '#7cd2ff'
                            : '#ffffff'
                      }
                      name={`fla-shape-vertex-${handleKey}`}
                      onClick={(event) => {
                        event.cancelBubble = true;
                        onSelectVertex?.({
                          contourIndex: handle.contourIndex,
                          commandIndex: handle.commandIndex,
                          pointKind: handle.pointKind,
                        });
                      }}
                      onDragStart={(event) => {
                        event.cancelBubble = true;
                        onSelectVertex?.({
                          contourIndex: handle.contourIndex,
                          commandIndex: handle.commandIndex,
                          pointKind: handle.pointKind,
                        });
                      }}
                      onDragEnd={(event) => {
                        event.cancelBubble = true;
                        const nextSvgX = event.target.x() + originX;
                        const nextSvgY = event.target.y() + originY;
                        onMoveVertex?.(
                          path,
                          activeEditRegion.regionRef,
                          {
                            contourIndex: handle.contourIndex,
                            commandIndex: handle.commandIndex,
                            pointKind: handle.pointKind,
                          },
                          nextSvgX,
                          nextSvgY,
                        );
                      }}
                      radius={isControl ? 4 : 5}
                      stroke="#1b3a57"
                      strokeWidth={1.5}
                      x={handle.x - originX}
                      y={handle.y - originY}
                    />
                  );
                })}
              </Group>
            );
          })()
        : null;

    const trajectoryOwner = showShapeTweenGuides && selected && !layerLocked && baseViewBoxForShape && definition.structure
      ? resolveFlaGraphicTimelineTarget(definition.structure, frame.ordinal, path) : null;
    const trajectoryTrack = trajectoryOwner?.trackId && definition.structure?.shapeTweenTracks?.find(track =>
      track.target.nodeTrackId === trajectoryOwner.trackId && track.target.ownerKind === trajectoryOwner.ownerKind &&
      (track.target.ownerSymbolDefId ?? null) === trajectoryOwner.ownerSymbolDefId &&
      (!selectedRegionRef || track.target.regionRef === selectedRegionRef));
    const trajectoryOverlay = trajectoryTrack && baseViewBoxForShape ? (() => {
      const { x, y } = baseViewBoxForShape;
      const guide = resolveFlaShapeTweenTrajectoryGuide(trajectoryTrack);
      const local = (point: { x: number; y: number }) => `${point.x - x} ${point.y - y}`;
      return <Group name="fla-shape-tween-trajectory-overlay">
        {!onionCanvases.length && [trajectoryTrack.from, trajectoryTrack.to].map((pose, index) => <Path key={index}
          data={pose.contours.map(contour => commandsToSvgPathD(contour.commands)).join(' ')} listening={false}
          x={-x} y={-y} opacity={0.45} stroke={index === 0 ? '#57b8ff' : '#ffb74d'} strokeWidth={1.5} />)}
        <Path name="fla-shape-tween-trajectory" listening={false} stroke="#c6f9e5" strokeWidth={1.5} dash={[5, 3]}
          data={`M ${local(guide.start)} C ${local(guide.first)} ${local(guide.second)} ${local(guide.end)}`} />
        {(['first', 'second'] as const).map(side => {
          const control = guide[side], base = side === 'first' ? guide.baseFirst : guide.baseSecond;
          return <Circle key={side} x={control.x - x} y={control.y - y} radius={5}
            name={`fla-shape-tween-trajectory-${side}`} fill="#95eed1" stroke="#23485a" strokeWidth={1.5}
            draggable={onMoveShapeTweenTrajectory !== undefined}
            onDragStart={event => { event.cancelBubble = true; (event.target as Konva.Circle).setAttr('trajectoryRevision', shapeTweenGuideRevision); }}
            onDragEnd={event => {
              event.cancelBubble = true;
              const point = event.target as Konva.Circle;
              const revision = point.getAttr('trajectoryRevision');
              point.setAttr('trajectoryRevision', undefined);
              const limit = (v: number) => Math.max(-8192, Math.min(8192, v));
              const next = { ...(trajectoryTrack.trajectory ?? { first: { x: 0, y: 0 }, second: { x: 0, y: 0 } }),
                [side]: { x: limit(point.x() + x - base.x), y: limit(point.y() + y - base.y) } };
              if (event.evt.type.endsWith('cancel') || typeof revision !== 'number' || !onMoveShapeTweenTrajectory?.(trajectoryTrack.tweenId, revision, next))
                point.position({ x: control.x - x, y: control.y - y });
            }} />;
        })}
      </Group>;
    })() : null;

    const shapeTweenHintOverlay =
      hintEditHere && baseViewBoxForShape && content
        ? (() => {
            const { track, pose, region } = hintEditHere;
            const originX = baseViewBoxForShape.x;
            const originY = baseViewBoxForShape.y;
            const poseColor = pose === 'from' ? '#57b8ff' : '#ffb74d';
            const anchors = listRenderedFlaShapeTweenHintAnchors(region);
            const markers = resolveFlaShapeTweenHintMarkers(region, track, pose);
            const draftLocation = shapeTweenHintDraft?.[pose];
            const draftPoint = draftLocation
              ? sampleFlaShapeTweenHintPoint(region, draftLocation)
              : null;
            /**
             * One full-shape hit surface keeps the pick reachable at any zoom /
             * mirror: Konva resolves the pointer through the node's inverse
             * transform, then the screen-pixel tolerance (derived from the
             * absolute scale) snaps it to the nearest contour vertex first and
             * to a refined segment-t second. Anchor dots stay visual only.
             */
            const handleHintSurfacePick = (
              event: Konva.KonvaEventObject<MouseEvent | TouchEvent>,
            ): void => {
              event.cancelBubble = true;
              const pointer = event.target.getRelativePointerPosition();
              if (!pointer) return;
              const absoluteScale = event.target.getAbsoluteScale();
              const tolerance =
                resolveFlaShapeTweenHintTolerance(
                  absoluteScale.x,
                  absoluteScale.y,
                ) ?? 2;
              const shapePoint = {
                x: pointer.x + content.x + originX,
                y: pointer.y + content.y + originY,
              };
              const picked =
                pickFlaShapeTweenHintAnchor(region, shapePoint, tolerance) ??
                snapFlaShapeTweenHintLocation(region, shapePoint, tolerance);
              if (!picked) return;
              onPickShapeTweenHint?.(pose, {
                contourIndex: picked.contourIndex,
                segmentIndex: picked.segmentIndex,
                t: picked.t,
              });
            };
            return (
              <Group name="fla-shape-tween-hint-overlay">
                <Shape
                  height={content.height}
                  hitFunc={(context, shape) => {
                    context.beginPath();
                    context.rect(0, 0, content.width, content.height);
                    context.closePath();
                    context.fillStrokeShape(shape);
                  }}
                  name="fla-shape-tween-hint-surface"
                  onClick={handleHintSurfacePick}
                  onTap={handleHintSurfacePick}
                  width={content.width}
                  x={content.x}
                  y={content.y}
                />
                {anchors.map((anchor) => (
                  <Circle
                    key={`hint-anchor-${anchor.contourIndex}:${anchor.segmentIndex}:${anchor.t}`}
                    fill="#ffffff"
                    listening={false}
                    name={`fla-shape-tween-hint-anchor-${anchor.contourIndex}-${anchor.segmentIndex}`}
                    radius={3.5}
                    stroke={poseColor}
                    strokeWidth={1.5}
                    x={anchor.x - originX}
                    y={anchor.y - originY}
                  />
                ))}
                {markers.map((marker) => {
                  const markerX = marker.x - originX;
                  const markerY = marker.y - originY;
                  const captureGesture = (
                    event: Konva.KonvaEventObject<MouseEvent | TouchEvent>,
                  ): void => {
                    event.cancelBubble = true;
                    if (!onStartShapeTweenHintGesture) return;
                    const node = event.target as unknown as FlaShapeTweenHintMarkerNode;
                    const gestureId = onStartShapeTweenHintGesture(marker.hintId, pose);
                    if (gestureId === null) return;
                    const revertMarker = (): void => {
                      node.position({ x: markerX, y: markerY });
                      node.getLayer()?.batchDraw();
                    };
                    hintDragCancelCleanups.get(node)?.();
                    // A real `pointercancel`/`touchcancel` invalidates the drag
                    // before Konva's late `dragend`: restore the authored marker
                    // and drop ownership so nothing is written (#1506 F4).
                    const cancel = (): void => {
                      const active = node.getAttr(
                        FLA_SHAPE_TWEEN_HINT_DRAG_ATTR,
                      ) as FlaShapeTweenHintDragAttr | undefined;
                      node.setAttr(FLA_SHAPE_TWEEN_HINT_DRAG_ATTR, undefined);
                      if (active) revertMarker();
                      cleanup();
                      if (active) onCancelShapeTweenHintGesture?.(active.gestureId);
                    };
                    const cleanup = (): void => {
                      if (typeof window !== 'undefined') {
                        window.removeEventListener('pointercancel', cancel, true);
                        window.removeEventListener('touchcancel', cancel, true);
                      }
                      hintDragCancelCleanups.delete(node);
                    };
                    node.setAttr(FLA_SHAPE_TWEEN_HINT_DRAG_ATTR, {
                      gestureId,
                      hintId: marker.hintId,
                      pose,
                      identity: shapeTweenHintGestureIdentity,
                      markerX,
                      markerY,
                    } satisfies FlaShapeTweenHintDragAttr);
                    if (typeof window !== 'undefined') {
                      window.addEventListener('pointercancel', cancel, true);
                      window.addEventListener('touchcancel', cancel, true);
                      hintDragCancelCleanups.set(node, cleanup);
                    }
                  };
                  return (
                    <Group key={`hint-marker-${marker.hintId}`}>
                      <Circle
                        draggable
                        fill={poseColor}
                        name={`fla-shape-tween-hint-marker-${marker.index}`}
                        onClick={(event) => {
                          event.cancelBubble = true;
                        }}
                        onDragStart={captureGesture}
                        onDragEnd={(event) => {
                          event.cancelBubble = true;
                          const node = event.target as unknown as FlaShapeTweenHintMarkerNode;
                          const active = node.getAttr(
                            FLA_SHAPE_TWEEN_HINT_DRAG_ATTR,
                          ) as FlaShapeTweenHintDragAttr | undefined;
                          node.setAttr(FLA_SHAPE_TWEEN_HINT_DRAG_ATTR, undefined);
                          hintDragCancelCleanups.get(node)?.();
                          const revertMarker = (): void => {
                            node.position({ x: markerX, y: markerY });
                            node.getLayer()?.batchDraw();
                          };
                          // No start, cancelled gesture, or a switch of tween /
                          // endpoint / authored frame: never write.
                          if (!active) {
                            revertMarker();
                            return;
                          }
                          if (
                            active.hintId !== marker.hintId ||
                            active.pose !== pose ||
                            active.identity !== shapeTweenHintGestureIdentity
                          ) {
                            revertMarker();
                            onCancelShapeTweenHintGesture?.(active.gestureId);
                            return;
                          }
                          const absoluteScale = node.getAbsoluteScale();
                          const tolerance =
                            resolveFlaShapeTweenHintTolerance(
                              absoluteScale.x,
                              absoluteScale.y,
                            ) ?? 2;
                          const location = snapFlaShapeTweenHintLocation(
                            region,
                            {
                              x: node.x() + originX,
                              y: node.y() + originY,
                            },
                            tolerance,
                          );
                          const committed = location
                            ? onMoveShapeTweenHint?.(
                                marker.hintId,
                                pose,
                                location,
                                active.gestureId,
                              ) ?? false
                            : false;
                          if (!committed) {
                            revertMarker();
                          }
                        }}
                        radius={7}
                        stroke="#10232f"
                        strokeWidth={1.5}
                        x={markerX}
                        y={markerY}
                      />
                      <Text
                        fill="#10232f"
                        fontSize={8}
                        fontStyle="bold"
                        listening={false}
                        text={marker.letter}
                        x={markerX - 3.2}
                        y={markerY - 4}
                      />
                    </Group>
                  );
                })}
                {draftPoint ? (
                  <Circle
                    dash={[3, 2]}
                    fill="rgba(245, 217, 10, 0.18)"
                    listening={false}
                    name="fla-shape-tween-hint-draft"
                    radius={8}
                    stroke="#f5d90a"
                    strokeWidth={1.5}
                    x={draftPoint.x - originX}
                    y={draftPoint.y - originY}
                  />
                ) : null}
              </Group>
            );
          })()
        : null;

    return (
      <Group
        {...transform}
        draggable={transformable && !editingVerticesHere && !hintEditHere}
        key={key}
        listening={listening}
        name={`fla-structure-node-${node.id}`}
        onClick={selectable && !hintEditHere ? setSelection : undefined}
        onTap={selectable && !hintEditHere ? setSelection : undefined}
        onDblClick={canEnter ? (event) => {
          event.cancelBubble = true;
          onSelect(path);
          onEnter(path);
        } : undefined}
        onDragStart={transformable && !editingVerticesHere && !hintEditHere ? handleDragStart : undefined}
        onDragMove={transformable && !editingVerticesHere && !hintEditHere ? handleTransformPreview : undefined}
        onDragEnd={transformable && !editingVerticesHere && !hintEditHere ? handleDragEnd : undefined}
        onTransformStart={transformable ? handleTransformStart : undefined}
        onTransform={transformable ? handleTransformPreview : undefined}
        onTransformEnd={transformable ? handleTransformEnd : undefined}
        opacity={node.type === 'symbol' || node.type === 'group' ? node.opacity ?? 1 : 1}
        ref={wrapperRef}
      >
        {leafHitElement}
        {children}
        {content && selected ? (
          <Rect
            height={content.height}
            listening={false}
            name="fla-structure-selected-bounds"
            stroke={readCanvasControlColor('action-primary')}
            strokeWidth={2}
            width={content.width}
            x={content.x}
            y={content.y}
          />
        ) : null}
        {vertexEditOverlay}
        {shapeTweenHintOverlay}
        {trajectoryOverlay}
      </Group>
    );
  };

  const rootPath = selectedNodePathKey
    ? (JSON.parse(selectedNodePathKey) as string[]).length === 1
    : scopePath.length === 0;
  const rootTransform = matrixTransformProps({
    ...identityMatrix,
    tx: -definition.source.anchor.x - definition.source.canvas.width / 2,
    ty: -definition.source.anchor.y - definition.source.canvas.height / 2,
  });
  if (!rootTransform || !evaluatedVisual) {
    return <Group name="fla-structure-projection" />;
  }
  const roots = evaluatedVisual.layers?.flatMap((layer) => layer.nodes) ?? [];
  return (
    <>
      {onionCanvases.map(({ raster, side, ordinal }) => <KonvaImage key={ordinal} {...raster.rect} image={raster.canvas}
        opacity={0.24} listening={false} name={side === 0 ? 'fla-onion-previous-author-frame' : 'fla-onion-next-author-frame'} />)}
      {renderedCanvas ? (
        <KonvaImage
          {...renderedCanvas.rect}
          image={renderedCanvas.canvas}
          listening={false}
          name="fla-structure-shared-render"
        />
      ) : null}
      <Group
        {...rootTransform}
        listening
        name="fla-structure-projection"
        ref={rootPath ? scopeParentNodeRef : undefined}
      >
        {roots.map((node) => renderNode(node, scopePath, null))}
      </Group>
    </>
  );
}

function matrixFromKonva(matrix: number[]): AffineMatrix2D {
  return {
    a: matrix[0] ?? 1,
    b: matrix[1] ?? 0,
    c: matrix[2] ?? 0,
    d: matrix[3] ?? 1,
    tx: matrix[4] ?? 0,
    ty: matrix[5] ?? 0,
  };
}
