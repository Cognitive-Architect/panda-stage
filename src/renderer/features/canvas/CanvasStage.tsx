import { resolveEffectiveRig } from '../../../domain/selectors/layerCharacterAppearance';
import { isIndependentMouthPart } from '../../../domain/character-bone-pose';
import { characterEndEffectorLayerStageMatrix } from '../../../domain/character-end-effector-lock';
import { pointThroughContactMatrix } from '../../../domain/services/LayerContactMarkService';
import { readCanvasControlColor } from './canvasControlColors';
import { AdaptivePreviewQualityController, attachAdaptiveEditorCanvas } from './adaptivePreviewQuality';
import { resolveCompositionDialogues } from '../../../domain/composition-playback';
import { enterCompositionEditor } from '../../shell/compositionEditorContext';
import './creativeStagePick.css';
import { placeCharacterInCurrentShot } from '../characters/placeCharacterInCurrentShot';
import { DynamicToolStageGuide, type DynamicToolGuide } from './DynamicToolStageGuide';
import { useActionWorkbench } from '../actions/actionWorkbench';
import {
  CanvasPropertyPreviewContext,
  SetCanvasPropertyPreviewContext,
  type CanvasPropertyPreview,
} from '../properties/CanvasPropertyPreview';
import { isEditableKeyboardTarget, isImeComposingEvent, isMenuOrModalKeyboardTarget } from '../../ui/keyboard';
import { LayerEffectPreviewContext } from '../../stage/LayerEffectPreview';
import { CurveMotionStageOverlay, type CurveMotionStageDraft } from './CurveMotionStageOverlay';
import { StaticArrayStageOverlay, type StaticArrayStageDraft } from './StaticArrayStageOverlay';
import { hasVisibleModal } from '../../ui/hasVisibleModal';
import {
  Fragment,
  createRef,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type Konva from 'konva';
import type { DialogueSilence } from '../../../shared/dialogue-silence';
import { CharacterMotionGesture, selectedPartActionTarget } from './characterMotionGesture';
import { CharacterPartRigidFallbackRequired } from '../../../domain/services/CharacterPartInstanceService';
import {
  captureCharacterPartInstanceEditTarget,
  characterPartInstanceImageSource,
  replaceCharacterPartInstanceSource,
} from '../characters/characterPartInstanceEdit';
import type { AssetDropPayload } from '../assets/AssetDropPayload';
import { CharacterArmAssemblyOverlay, characterArmAssemblyPrompt } from './CharacterArmAssemblyOverlay';
import { CharacterBonePoseOverlay } from './CharacterBonePoseOverlay';
import { FootSupportCanvasOverlay } from './FootSupportCanvasOverlay';
import { frameIndexForTimeMs } from '../../../domain/timeline/frame-grid';
import { resolveCharacterPropOcclusionSplits } from '../../../domain/selectors/propOcclusionSplit';
import { characterArmChainLabels, updateArmAssemblyPart, useCharacterArmAssembly, useCharacterArmTool } from './CharacterArmTool';
import { CharacterArmHandle } from './CharacterArmHandle';
import type { AnimationCurveDraft } from '../timeline/AnimationCurveDraft';
import type { CharacterMotionCanvas } from './CharacterMotionPart';
import {
  adaptivePartIdForNodeId,
  isCharacterNodeMotionEditable,
  resolveCharacterView,
  type CharacterView,
} from '../characters/characterView';
import {
  CHARACTER_PART_MAX_SCALE,
  CHARACTER_PART_MIN_SCALE,
  characterArmTipOnStage,
  characterBoneProtectedPartIds,
  characterNodeMotionScaleBounds,
  compareCameraDrawingLayers,
  computeMarqueeIntersectingLayerIds,
  describeStageLayerTarget,
  formatStagePickBlockedLabel,
  pickNextLayerInStack,
  resolveStagePickStack,
  stagePickSelectionLocation,
  resolveLayerAttachmentTargets,
  resolveLayerCameraTransform,
  createCharacterPartAnimationClip,
  evaluateCompositeFacePoseAtTime,
  evaluateManualCamera,
  prepareShotCamera,
  findFlaShapeTweenTrackForTarget,
  resolveFlaShapeTweenPoseEdit,
  resolveFlaGraphicTimelineTarget,
  validLayerParentTargets,
  isValidFrameTime,
  type EvaluatedLayer,
  type FlaEditableShapeRegion,
  type FlaShapeTweenHintLocation,
  type FlaShapeTweenTrack,
  type FlaShapeVertexTarget,
  type Layer,
  type Project,
} from '../../../domain';
import {
  Circle, Group, Line,
  Layer as KonvaLayer,
  Rect,
  Stage,
  Text,
} from 'react-konva';
import {
  PROJECT_HEIGHT,
  PROJECT_WIDTH,
  calculateViewportTransform,
  getFlaGraphicInstanceTransformOverride,
  evaluateShotAtTime,
  listShotRuntimeImageAssets,
  listShotGraphicImageAssetsAtTime,
  resolveFlaGraphicInternalAuthoringState,
  resolveImageAsset,
  resolveRuntimeImageAsset,
  resolveCharacterArmAssemblyParts,
  resolveCharacterArmChains,
  resolvePinWarpAuthoringTimeMs,
  resolveTimelineFrameTime, lastValidFrameTime,
  resolveCharacterActionRootPatch,
  buildCoverageMaskClips,
  type CharacterArmChainEntry,
  type CoverageMaskClipMap,
  type ImageAsset,
  type Shot,
  type ViewportTransform,
} from '../../../domain';
import type { AffineMatrix2D } from '../../../shared/affine-matrix';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { useConfirmDialog } from '../../ui';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import {
  canvasViewportStore,
} from '../../stores/canvasViewportStore';
import { layerStore } from '../../stores/layerStore';
import { useOpacityPreview } from '../../stores/opacityPreviewStore';
import { useDepthPreview } from '../../stores/depthPreviewStore';
import { useLayoutPreview } from '../../stores/layoutPreviewStore';
import { scenePreviewStore, useScenePreview } from '../../stores/scenePreviewStore';
import {
  usePositionAuthoringSession,
  positionAuthoringSessionStore,
} from '../../stores/positionAuthoringSessionStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { CanvasToolbar } from './CanvasToolbar';
import { ReviewInk } from './ReviewInk';
import { ShotCameraControls } from './ShotCameraControls';
import {
  resolveActiveShotCameraCurveDraft,
  type ShotCameraCurveDraft,
} from './ShotCameraCurveDraft';
import { ShotCameraFrame } from './ShotCameraFrame';
import { commitCameraFrame } from '../../stores/shotCameraEdits';
import { CanvasViewport } from './CanvasViewport';
import canvasEmptyStateArt from './assets/canvas-empty-state.webp';
import {
  isTransformerOverlayVisible,
  LayerTransformer,
  structuredChildTransformerScales,
} from './LayerTransformer';
import { ParentLayerTransformer } from './ParentLayerTransformer';
import { CanvasSelectionGeometryOverlay } from './CanvasSelectionGeometryOverlay';
import { hasPreviewDiagnostics } from '../../stage/previewDiagnostics';
import type { VisualLocalRect } from '../../../domain';
import { characterInstancePartIdForHit, InteractiveSelectableLayer } from './SelectableLayer';
import { applyCharacterInstanceBatchMove, projectCharacterInstanceBatchTargets, type CharacterInstanceBatchAddress } from '../characters/characterInstanceBatchEdit';
import { commitNestedCharacterPartGraphicTransform } from '../characters/characterPartGraphicEdit';
import { type SelectableLayerPinWarp, type SelectableLayerPinWarpEditing } from './SelectableLayer';
import { commitPinWarpEditorSession } from './pinWarpEditSession';
import { resolvePinWarpMesh } from '../../stage/pinWarpCanvas';
import { StageLayerSpace } from '../../stage/StageLayerSpace';
import { CoverageMaskClipGroup } from '../../stage/coverageMaskClip';
import { SubtitleStack } from '../subtitles/SubtitleRenderer';
import {
  flaGraphicExposureSelectionFromContext,
  timelineUiStore,
} from '../timeline/timelineUiStore';
import { subtitleStackNeedsRoom } from '../../../shared/preview/subtitle-layout';
import { buildDialogueSubtitleCues, resolveActiveSubtitleCaptions } from '../../../shared/preview/dialogue-subtitle';
import { evaluateSubtitleAtTime } from '../../../shared/preview/subtitle-engine';
import { captureTrialPartSelection } from '../assets/arsenalDrag';
import type { CanvasDropPreview } from './useCanvasDrop';
import {
  configureKonvaScenePixelRatio,
  resolveEditorCanvasPixelRatio,
} from '../../stage/konva-pixel-ratio';
import {
  CanvasImageResourceSession,
  canvasImageForSource,
  canvasImageResourceKey,
  EMPTY_CANVAS_IMAGE_STATE,
  getCachedFlaSvgAssetText,
  type CanvasImageAssetSource,
  type CanvasImageState,
} from './canvasImageResources';
import { visiblePixel, visibleStageHits } from './visibleStagePick';
import {
  buildEditorTemporalCanvasModel,
  evaluateEditorCanvasShot,
} from './editorTemporalCanvasModel';
import { useInteractivePaint } from '../../stage/direct-painter/useInteractivePaint';
import { DirectStagePainter } from '../../stage/direct-painter/DirectStagePainter';
import { buildEditorDirectStagePlan, editorPlaybackFrame, sameEditorPlaybackFrame } from './editorDirectStageModel';
import { visualAssetIds } from './temporalVisualContinuity';
import {
  isAnimationBaseTransformEditableAtTime,
  isLayerMotionTransformEditableAtTime,
  isSupportedLayerMotionLayer,
} from '../properties/layerTransformTemporalGuard';
import {
  failedRequiredCanvasLayers,
  scheduleCanvasPendingFeedback,
} from './canvasReadinessFeedback';
import {
  commitEditorTemporalContinuityBucket,
  createEditorTemporalContinuityState,
  editorTemporalContinuityMode,
  readEditorTemporalContinuityBucket,
  type EditorTemporalContinuityMode,
} from './editorTemporalCanvasContinuity';
import {
  abortFlaStructureNodeTransformGesture,
  disposeFlaStructureNodeTransformGesture,
} from './FlaGraphicStructureProjection';
import {
  collectFlaGraphicStructureAssetIds,
  clearFlaGraphicEditDraft,
  clearFlaGraphicEditTargetDrafts,
  createFlaGraphicEditGestureSession,
  flaGraphicNodeCanTransform,
  flaGraphicNodeHasReadyVisual,
  flaGraphicNodePathKey,
  getFlaGraphicNodeAtPath,
  isFlaGraphicGestureEventOwner,
  isFlaGraphicNodeEnterable,
  recordFlaGraphicEditDraft,
  resolveFlaGraphicEditActive,
  recoverFlaGraphicEditScope,
  revalidateFlaGraphicNodePathWithParentFallback,
  resolveFlaGraphicExitScopeTransition,
  resolveFlaGraphicGestureCommit,
  resolveFlaGraphicGestureOwnership,
  retainValidFlaGraphicEditDrafts,
  resolveFlaGraphicEditTarget,
  type FlaGraphicEditGestureSession,
} from './flaGraphicEditScope';
import { resolveFlaGraphicInternalTimelineContext } from './flaGraphicInternalTimelineScope';
import {
  resolveFlaShapeTweenHintDraftPair,
  withFlaShapeTweenHintDraftPick,
  type FlaShapeTweenHintDraft,
  type FlaShapeTweenHintSide,
} from './flaShapeTweenHintAuthoring';
import {
  commitFlaShapeTweenHintDrag,
  createFlaShapeTweenHintDragSession,
  flaShapeTweenHintGestureIdentity,
  type FlaShapeTweenHintDragSession,
  type FlaShapeTweenHintDragSource,
} from './flaShapeTweenHintDragSession';

// Keep the editor backing store sharp on Windows 125%/150% scaling without
// allowing an unbounded DPR to multiply canvas memory.
const editorDevicePixelRatio =
  typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1;
const editorCanvasPixelRatio = resolveEditorCanvasPixelRatio(
  editorDevicePixelRatio,
);

/**
 * Active direct Shape Tween hint authoring target (#1489): one tween region at
 * one directly editable endpoint pose. Pure session state; the draft never
 * enters Project or History until a completed gesture commits one track edit.
 */
interface FlaShapeTweenHintAuthoring {
  readonly targetKey: string;
  readonly layerId: string;
  readonly tweenId: string;
  readonly track: FlaShapeTweenTrack;
  readonly pose: FlaShapeTweenHintSide;
  readonly region: FlaEditableShapeRegion;
  readonly nodePath: readonly string[];
}

interface FlaShapeTweenHintDraftState {
  readonly targetKey: string;
  readonly tweenId: string;
  readonly draft: FlaShapeTweenHintDraft;
}

function CanvasEmptyState(): React.JSX.Element {
  return (
    <div
      className="canvas-empty-state-overlay"
      data-testid="canvas-empty-guidance"
    >
      <img
        alt=""
        aria-hidden="true"
        className="canvas-empty-state-art"
        data-testid="canvas-empty-state-art"
        draggable={false}
        src={canvasEmptyStateArt}
      />
      <span className="canvas-empty-state-copy">
        先往画布里放点东西吧。
      </span>
    </div>
  );
}

function useCanvasImages(
  snapshot: EditorProjectSnapshot | null,
  shot: Shot | null,
  retainedAssets: readonly CanvasImageAssetSource[],
  timeMs: number,
): CanvasImageState {
  const initialAssets = useMemo(
    () =>
      snapshot && shot
        ? listShotRuntimeImageAssets(snapshot.project, shot)
        : [],
    [shot, snapshot],
  );
  const assets = useMemo(() => {
    if (!snapshot || !shot || timeMs === 0) return initialAssets;
    const requested = listShotGraphicImageAssetsAtTime(snapshot.project, shot, timeMs);
    if (!requested.length) return initialAssets;
    const byId = new Map(initialAssets.map((asset) => [asset.id, asset]));
    for (const asset of requested) byId.set(asset.id, asset);
    return [...byId.values()];
  }, [initialAssets, shot, snapshot, timeMs]);
  const sourceKey = assets
    .map((asset) => `${asset.id}:${asset.sha256 ?? 'missing'}`)
    .sort()
    .join('|');
  const retainedSourceKey = retainedAssets
    .map((asset) => `${asset.id}:${asset.sha256 ?? 'missing'}`)
    .sort()
    .join('|');
  const projectId = snapshot?.project.id ?? null;
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const projectRoot = snapshot?.projectRoot ?? null;
  const shotId = shot?.id ?? null;
  const projectContextKey =
    projectId && projectRoot && projectInstanceId !== null
      ? `${projectId}:${projectRoot}:${projectInstanceId}`
      : null;
  const [state, setState] = useState<CanvasImageState>(
    EMPTY_CANVAS_IMAGE_STATE,
  );
  const sessionRef = useRef<CanvasImageResourceSession | null>(null);

  useEffect(() => {
    const session = new CanvasImageResourceSession();
    sessionRef.current = session;
    const unsubscribe = window.pandaStage?.assets?.onCanvasImageSourceChanges?.(
      changes => session.invalidateSourceChanges(changes),
    );
    return () => {
      unsubscribe?.();
      session.dispose();
      if (sessionRef.current === session) sessionRef.current = null;
    };
  }, []);

  useEffect(() => {
    sessionRef.current?.reconcile(
      {
        contextKey: projectContextKey,
        projectId: projectId ?? undefined,
        projectRoot,
        assets: shotId ? assets : [],
        retainedAssets: shotId ? retainedAssets : [],
      },
      setState,
    );
  }, [
    assets,
    projectContextKey,
    projectId,
    projectRoot,
    retainedAssets,
    retainedSourceKey,
    shotId,
    sourceKey,
  ]);

  useEffect(() => {
    if (!snapshot || !shot || !projectContextKey || !projectRoot) return;
    const characterIds = new Set(shot.layers.flatMap(({ source }) =>
      source.kind === 'character' ? [source.characterId] : [],
    ));
    const expressionAssetIds = new Set(snapshot.project.characters.flatMap((character) =>
      character.mode === 'adaptive-parts' && characterIds.has(character.id)
        ? (character.expressions ?? []).flatMap(({ assetId }) => assetId ? [assetId] : [])
        : [],
    ));
    if (expressionAssetIds.size === 0) return;
    const retryExpressions = () => sessionRef.current?.retryMissing(
      projectContextKey, projectRoot, expressionAssetIds,
    );
    window.addEventListener('focus', retryExpressions);
    return () => window.removeEventListener('focus', retryExpressions);
  }, [projectContextKey, projectRoot, shot, snapshot]);

  return state;
}

function isCurrentCanvasAssetReady(
  project: EditorProjectSnapshot['project'],
  assetId: string,
  imageState: CanvasImageState,
): boolean {
  if (!imageState.images.has(assetId)) return false;
  const asset = resolveRuntimeImageAsset(project, assetId);
  if (!asset) return false;
  return (
    !asset.sha256 || imageState.sourceKeys.get(assetId) === asset.sha256
  );
}

const skipSubscription = () => () => undefined;

export interface CanvasStageProps {
  panelVisible?: boolean;
  objectToolbarSuspended?: boolean;
  /** Suspend only Rig/deformation tools when their workbench surfaces are hidden. */
  rigToolsSuspended?: boolean;
  playbackActive?: boolean;
  autoCameraEnabled?: boolean;
  curveDraft?: AnimationCurveDraft | null;
  curveMotionDraft?: CurveMotionStageDraft | null;
  staticArrayDraft?: StaticArrayStageDraft | null;
  dynamicToolGuide?: DynamicToolGuide;
  dialogueSilence?: DialogueSilence;
  showHeading?: boolean;
  showToolbar?: boolean;
  onCharacterPartSelected?: () => void;
  onPreviewDraft?: (draft: Project, startMs?: number, fullProject?: boolean, paused?: boolean) => void;
}

/** Batch pointer deltas are in the owner plane. Refuse the entire group if any Part leaves that plane. */
export function characterPartGroupPointerIssue(
  project: Project,
  address: CharacterInstanceBatchAddress,
  layer: Layer,
  evaluated: EvaluatedLayer,
): string | null {
  if (layer.source.kind !== 'character') return '所选部件不能一起拖动。';
  const characterId = layer.source.characterId;
  const character = project.characters.find(({ id }) => id === characterId);
  if (character?.mode !== 'adaptive-parts') return '所选部件不能一起拖动。';
  const parts = projectCharacterInstanceBatchTargets(project, address);
  const genericIssue = '选区含不支持共同拖动的部件；可在属性面板调整适用项。';
  if (parts.length !== address.selection.ids.length || parts.some(({ values }) =>
      values['transform.offsetX'] === undefined || values['transform.offsetY'] === undefined)) return genericIssue;
  const protectedIds = characterBoneProtectedPartIds(character);
  const boundIds = new Set(character.bones?.flatMap((bone) => bone.partId ? [bone.partId] : []));
  for (const { partId } of character.vectorSkins ?? []) boundIds.add(partId);
  const identityAxes = (matrix: AffineMatrix2D): boolean =>
    Math.abs(matrix.a - 1) < 1e-6 && Math.abs(matrix.d - 1) < 1e-6 &&
    Math.abs(matrix.b) < 1e-6 && Math.abs(matrix.c) < 1e-6;
  const attachments = new Map(resolveLayerAttachmentTargets(project, layer, evaluated).flatMap(({ target, transform }) =>
    target.kind === 'character-part' ? [[target.partId, transform] as const] : []));
  return evaluated.characterAction || address.selection.ids.some((id) => {
    const mechanical = attachments.get(id);
    const base = layer.shotMotion?.adaptiveBasis?.parts.find(({ target }) => target.partId === id)?.baseTransform
      ?? character.parts.find(({ partId }) => partId === id)?.restTransform;
    return protectedIds.has(id) || boundIds.has(id) || !mechanical || !base ||
      !identityAxes(base) || !identityAxes(mechanical);
  }) ? genericIssue : null;
}

export function CanvasStage({
  panelVisible = true,
  objectToolbarSuspended = false,
  rigToolsSuspended = false,
  playbackActive = false,
  autoCameraEnabled = false,
  curveDraft,
  curveMotionDraft,
  staticArrayDraft,
  dynamicToolGuide,
  dialogueSilence,
  showHeading = true,
  showToolbar = true,
  onCharacterPartSelected,
  onPreviewDraft,
}: CanvasStageProps = {}): React.JSX.Element {
  const [compositionError, setCompositionError] = useState('');
  const [reviewScope, setReviewScope] = useState<string | null>(null);
  const stagePickCycleRef = useRef<{ key: string; point: { x: number; y: number }; stackIds: string[] } | null>(null);
  const reportCompositionError = (error: unknown) => setCompositionError(error instanceof Error ? error.message : String(error));
  const compositionStage = editorProjectStore.getCompositionDefinition();
  const stageWidth = compositionStage?.width ?? PROJECT_WIDTH;
  const stageHeight = compositionStage?.height ?? PROJECT_HEIGHT;
  const compositionViewportSize = useMemo(() => ({ width: stageWidth, height: stageHeight }), [stageWidth, stageHeight]);
  const konvaArtworkCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const editorArtwork = useRef<ReturnType<typeof attachAdaptiveEditorCanvas> | null>(null);
  const directCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const directPainterRef = useRef<DirectStagePainter | null>(null);
  const prevDirectPlaybackActiveRef = useRef(false);
  const directCanvasSupportedRef = useRef<boolean | null>(null);
  if (directCanvasSupportedRef.current === null) {
    try {
      directCanvasSupportedRef.current =
        typeof document !== 'undefined' && Boolean(document.createElement('canvas').getContext('2d'));
    } catch {
      directCanvasSupportedRef.current = false;
    }
  }
  const configureEditorLayer = useCallback((layer: Konva.Layer | null) => {
    if (!layer) return;
    configureKonvaScenePixelRatio(layer, editorCanvasPixelRatio);
    // Both layers share the editor ratio. Only a native artwork layer
    // owns the scene pixels and its matching ref cleanup.
    if (!layer.hasName?.('project-artwork') || !layer.getNativeCanvasElement) return;
    const nativeCanvas = layer.getNativeCanvasElement();
    konvaArtworkCanvasRef.current = nativeCanvas;
    nativeCanvas.dataset.stageContent = 'true';
    const artwork = attachAdaptiveEditorCanvas(layer, editorCanvasPixelRatio, editorProjectStore.isPresentingBatch);
    editorArtwork.current = artwork;
    return () => {
      artwork.detach();
      editorArtwork.current = null;
      konvaArtworkCanvasRef.current = null;
    };
  }, []);
  const snapshot = useSyncExternalStore(
    panelVisible ? editorProjectStore.subscribePresentation : skipSubscription,
    editorProjectStore.getEditingSnapshot,
  );
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const currentShotId = useSyncExternalStore(
    panelVisible ? shotStore.subscribe : skipSubscription,
    shotStore.getCurrentShotId,
  );
  const viewport = useSyncExternalStore(
    panelVisible ? canvasViewportStore.subscribe : skipSubscription,
    canvasViewportStore.getSnapshot,
  );
  const timelineUi = useSyncExternalStore(
    panelVisible ? timelineUiStore.subscribe : skipSubscription, timelineUiStore.getSnapshot,
  );
  const subscribeSelection = panelVisible ? selectionStore.subscribe : skipSubscription;
  const positionAuthoringSnapshot = usePositionAuthoringSession();
  const positionAuthoringSession =
    positionAuthoringSessionStore.getActiveSessionHandle();
  const [fixedControls, setFixedControls] = useState<readonly VisualLocalRect[]>([]);
  const [toolbarTransform, setToolbarTransform] =
    useState<ViewportTransform>(() =>
      calculateViewportTransform({ width: 0, height: 0 }, 'fit'),
    );
  const [dropPreview, setDropPreview] =
    useState<CanvasDropPreview | null>(null);
  const storedFlaGraphicEditScope = useSyncExternalStore(
    subscribeSelection, selectionStore.getStructuredEditScope,
  );
  const selectedFlaGraphicNodePath = useSyncExternalStore(
    subscribeSelection, selectionStore.getSelectedStructuredNodePath,
  );
  const selectedFlaGraphicRegionRef = useSyncExternalStore(
    subscribeSelection, selectionStore.getSelectedStructuredRegionRef,
  );
  const flaShapeVertexEditActive = useSyncExternalStore(
    subscribeSelection, selectionStore.isFlaShapeVertexEditActive,
  );
  const selectedFlaShapeVertex = useSyncExternalStore(
    subscribeSelection, selectionStore.getSelectedFlaShapeVertex,
  );
  const flaShapeTweenHintEditActive = useSyncExternalStore(
    subscribeSelection, selectionStore.isFlaShapeTweenHintEditActive,
  );
  const [flaShapeTweenHintDraftState, setFlaShapeTweenHintDraftState] =
    useState<FlaShapeTweenHintDraftState | null>(null);
  const setFlaGraphicEditScope = selectionStore.setStructuredEditScope;
  const setSelectedFlaGraphicNodePath = selectionStore.setSelectedStructuredNodePath;
  const [flaGraphicEditDrafts, setFlaGraphicEditDrafts] = useState<
    Readonly<Record<string, Readonly<Record<string, AffineMatrix2D>>>>
  >({});
  const flaGraphicGestureSessionRef = useRef<FlaGraphicEditGestureSession | null>(null);
  const flaGraphicGestureIdRef = useRef(0);
  const flaShapeTweenHintGestureRef = useRef<FlaShapeTweenHintDragSession | null>(null);
  const flaShapeTweenHintGestureIdRef = useRef(0);
  const flaGraphicEditParentNodeRef = useRef<Konva.Group | null>(null);
  const flaGraphicEditSelectedNodeRef = useRef<Konva.Group | null>(null);
  const flaGraphicEditTransformerRef = useRef<Konva.Transformer | null>(null);
  /** Stable key for the projection's live transform-gesture cancellation state. */
  const flaGraphicGestureStateKeyRef = useRef<object>({});
  const canvasStageElementRef = useRef<HTMLDivElement>(null);
  const [interactionStatus, setInteractionStatus] = useState(
    '从素材库拖入图片或动画，或点击普通图层进行选择。',
  );
  const selectedLayerId = useSyncExternalStore(
    subscribeSelection,
    selectionStore.getSelectedLayerId,
  );
  const selectedLayerIds = useSyncExternalStore(subscribeSelection, selectionStore.getSelectedLayerIds);
  const characterInstanceScope = useSyncExternalStore(subscribeSelection, selectionStore.getCharacterInstanceEditScope);
  const characterInstanceSelection = useSyncExternalStore(subscribeSelection, selectionStore.getCharacterInstanceSelection);
  const characterInstanceTool = useSyncExternalStore(subscribeSelection, selectionStore.getCharacterInstanceTool);
  const [boneGuideHiddenScope, setBoneGuideHiddenScope] = useState<typeof characterInstanceScope>(null);
  const showScopedBoneGuides = !characterInstanceScope || boneGuideHiddenScope !== characterInstanceScope;
  const konvaStageRef = useRef<Konva.Stage>(null);
  const selectedCharacterNodeId = useSyncExternalStore(subscribeSelection, selectionStore.getSelectedCharacterNodeId);
  const selectedCharacterActionTarget = useSyncExternalStore(subscribeSelection, selectionStore.getCharacterPartActionTarget);
  const selectedBoneId = useSyncExternalStore(subscribeSelection, selectionStore.getSelectedBoneId);
  const characterNodeSelected = selectedCharacterNodeId !== null && selectedCharacterNodeId !== 'root';
  const armDraft = useCharacterArmAssembly();
  const { setAssembly, readAssemblyParts, chainId: armChainId } = useCharacterArmTool({
    projectInstanceId, shotId: currentShotId ?? '', layerId: selectedLayerId ?? '',
  });
  const armShot = armDraft && snapshot?.project.shots.find(({ id }) => id === currentShotId);
  const armAssembly = armDraft && armDraft.target.projectInstanceId === projectInstanceId &&
    armDraft.target.shotId === currentShotId && armDraft.target.layerId === selectedLayerId &&
    armDraft.target.chainId === armChainId &&
    armDraft.revision === snapshot?.revision && armShot &&
    armDraft.timeMs === resolveTimelineFrameTime(timelineUi.currentTimeMs, armShot.durationMs) &&
    !selectedBoneId && !characterNodeSelected &&
    !positionAuthoringSession && !storedFlaGraphicEditScope && !characterInstanceScope ? armDraft : undefined;
  useLayoutEffect(() => {
    if (armDraft && !armAssembly) setAssembly?.(current => current === armDraft ? undefined : current);
  }, [armAssembly, armDraft, setAssembly]);
  const assemblingArm = Boolean(armAssembly);
  useEffect(() => {
    if (!assemblingArm) return;
    function onKey(event: KeyboardEvent): void {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        hasVisibleModal() ||
        isEditableKeyboardTarget(event.target) ||
        isMenuOrModalKeyboardTarget(event.target)
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setAssembly?.(undefined);
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [assemblingArm, setAssembly]);

  const effectsPreview = useContext(LayerEffectPreviewContext);
  const activeEffects = !playbackActive && !armAssembly && effectsPreview?.projectInstanceId === projectInstanceId &&
    effectsPreview?.revision === snapshot?.revision && effectsPreview?.shotId === currentShotId &&
    effectsPreview?.layerId === selectedLayerId ? effectsPreview : null;
  const pinWarpEditActive = useSyncExternalStore(subscribeSelection, selectionStore.isPinWarpEditActive);
  const selectedMotionPartId = adaptivePartIdForNodeId(selectedCharacterNodeId);
  const [motionError, setMotionError] = useState('');
  const opacityPreview = useOpacityPreview();
  const depthPreview = useDepthPreview();
  const propertyPreview = useContext(CanvasPropertyPreviewContext);
  const setPropertyPreview = useContext(SetCanvasPropertyPreviewContext);
  const ownedPartPreview = useRef<CanvasPropertyPreview | null>(null);
  const layoutPreview = useLayoutPreview();
  const scenePreview = useScenePreview();
  const layerNodeRefs = useRef(
    new Map<string, React.RefObject<Konva.Group | null>>(),
  );
  const getLayerNodeRef = (
    layerId: string,
  ): React.RefObject<Konva.Group | null> => {
    const existing = layerNodeRefs.current.get(layerId);
    if (existing) return existing;
    const created = createRef<Konva.Group>();
    layerNodeRefs.current.set(layerId, created);
    return created;
  };
  const shot =
    snapshot?.project.shots.find(
      (candidate) => candidate.id === currentShotId,
    ) ?? null;
  const [showCameraView, setShowCameraView] = useState(true);
  const [cameraToolShotId, setCameraToolShotId] = useState<string | null>(null);
  const [marqueeDraft, setMarqueeDraft] = useState<{
    readonly startX: number;
    readonly startY: number;
    readonly currentX: number;
    readonly currentY: number;
    readonly mode: 'replace' | 'add' | 'toggle';
  } | null>(null);
  const marqueeCommittedRef = useRef(false);
  const [cameraCurveDraft, setCameraCurveDraft] = useState<ShotCameraCurveDraft | null>(null);
  // #1490: a direct Bone gesture previews a formal evaluation candidate without
  // creating a revision, dirty state or History entry. Identity guards below
  // drop the draft on any context change.
  const [characterBonePreview, setCharacterBonePreview] = useState<{
    readonly project: Project;
    readonly projectInstanceId: number;
    readonly projectId: string;
    readonly projectRoot: string;
    readonly revision: number;
    readonly shotId: string;
    readonly layerId: string;
  } | null>(null);
  const validCameraCurveDraft = resolveActiveShotCameraCurveDraft(cameraCurveDraft, {
    projectInstanceId,
    revision: snapshot?.revision,
    shotId: currentShotId,
    blocked: Boolean(armAssembly),
  });
  // Playback keeps the draft alive but keeps it out of the frame: stopping
  // restores it when it is still valid for the current project revision.
  const activeCameraCurveDraft = playbackActive ? null : validCameraCurveDraft;
  useLayoutEffect(() => {
    if (cameraCurveDraft && !validCameraCurveDraft) {
      setCameraCurveDraft((current) => (current === cameraCurveDraft ? null : current));
    }
  }, [validCameraCurveDraft, cameraCurveDraft]);
  const activeDepthPreview = !playbackActive && !armAssembly && depthPreview &&
    depthPreview.projectInstanceId === projectInstanceId &&
    depthPreview.projectId === snapshot?.project.id &&
    depthPreview.projectRoot === snapshot?.projectRoot &&
    depthPreview.revision === snapshot?.revision &&
    depthPreview.shotId === currentShotId &&
    depthPreview.layerId === selectedLayerId &&
    depthPreview.timeMs === timelineUi.currentTimeMs
    ? depthPreview
    : null;
  const activePropertyPreview = !playbackActive && !armAssembly && propertyPreview &&
    propertyPreview.instance === projectInstanceId && propertyPreview.revision === snapshot?.revision &&
    propertyPreview.shotId === currentShotId && propertyPreview.layerId === selectedLayerId &&
    propertyPreview.timeMs === timelineUi.currentTimeMs &&
    (!propertyPreview.batchScope || (
      propertyPreview.batchScope.ids === selectedLayerIds &&
      propertyPreview.batchScope.autoKey === timelineUi.layerMotionAutoKey
    )) &&
    (!propertyPreview.characterPartScope || (
      !rigToolsSuspended &&
      propertyPreview.characterPartScope.instanceEdit === characterInstanceScope &&
      (propertyPreview.characterPartScope.selection !== undefined
        ? propertyPreview.characterPartScope.selection === characterInstanceSelection
        : propertyPreview.characterPartScope.partId === selectedMotionPartId) &&
      propertyPreview.characterPartScope.autoKey === timelineUi.characterMotionAutoKey
    )) &&
    (!propertyPreview.characterActionScope || (
      !rigToolsSuspended &&
      propertyPreview.characterActionScope.instanceEdit === characterInstanceScope &&
      propertyPreview.characterActionScope.selection === characterInstanceSelection
    )) ? propertyPreview.project : null;
  const activeCharacterActionPreview = propertyPreview?.characterActionScope ? activePropertyPreview : null;
  const actionPreviewTimeMs = activeCharacterActionPreview ? propertyPreview?.previewTimeMs : undefined;
  const activeDirectPropertyPreview = propertyPreview?.batchScope || propertyPreview?.characterPartScope ||
    propertyPreview?.characterActionScope ? activePropertyPreview : null;
  const activeLayoutPreview = !playbackActive && !armAssembly && layoutPreview &&
    layoutPreview.projectInstanceId === projectInstanceId &&
    layoutPreview.projectId === snapshot?.project.id &&
    layoutPreview.projectRoot === snapshot?.projectRoot &&
    layoutPreview.revision === snapshot?.revision &&
    layoutPreview.shotId === currentShotId &&
    layoutPreview.timeMs === timelineUi.currentTimeMs
    ? layoutPreview
    : null;
  const activeScenePreview = !playbackActive && !armAssembly && !activeDirectPropertyPreview && scenePreview &&
    scenePreview.projectInstanceId === projectInstanceId &&
    scenePreview.projectId === snapshot?.project.id &&
    scenePreview.projectRoot === snapshot?.projectRoot &&
    scenePreview.revision === snapshot?.revision
    ? scenePreview
    : null;
  const activeCharacterBonePreview =
    !playbackActive &&
    !armAssembly &&
    characterBonePreview &&
    projectInstanceId !== null &&
    snapshot !== null &&
    characterBonePreview.projectInstanceId === projectInstanceId &&
    characterBonePreview.projectId === snapshot.project.id &&
    characterBonePreview.projectRoot === snapshot.projectRoot &&
    characterBonePreview.revision === snapshot.revision &&
    characterBonePreview.shotId === currentShotId &&
    characterBonePreview.layerId === selectedLayerId
      ? characterBonePreview.project
      : null;
  useLayoutEffect(() => {
    if (characterBonePreview && !activeCharacterBonePreview) {
      setCharacterBonePreview(null);
    }
  }, [activeCharacterBonePreview, characterBonePreview]);
  const effectiveCameraProject =
    activeDirectPropertyPreview ??
    activeCameraCurveDraft?.project ??
    activeDepthPreview?.previewProject ??
    activePropertyPreview ??
    activeLayoutPreview?.previewProject ??
    snapshot?.project ??
    null;
  const effectiveCameraShot =
    effectiveCameraProject?.shots.find(({ id }) => id === currentShotId) ?? shot;
  const propertyCameraTime = activePropertyPreview && propertyPreview?.layerId === null ? propertyPreview.previewTimeMs : undefined;
  const effectiveCameraTimeMs = activeDirectPropertyPreview ? actionPreviewTimeMs ?? timelineUi.currentTimeMs
    : activeCameraCurveDraft?.timeMs ?? propertyCameraTime ?? timelineUi.currentTimeMs;
  const hasManualCameraTrack = shot?.camera?.mode === 'manual' || shot?.camera?.mode === 'hybrid';
  const cameraTool = !playbackActive && !showCameraView && !armAssembly && hasManualCameraTrack && cameraToolShotId === shot.id;
  const shotCameraPlan = useMemo(
    () => !playbackActive && effectiveCameraProject && effectiveCameraShot &&
      (effectiveCameraShot.camera?.mode === 'manual' || effectiveCameraShot.camera?.mode === 'hybrid')
      ? prepareShotCamera(effectiveCameraProject, effectiveCameraShot, 'speaker-focus')
      : null,
    [effectiveCameraProject, effectiveCameraShot, playbackActive],
  );
  // In-place playback evaluates the same formal plan as the standalone preview:
  // every shot mode, the project camera default, and the formal project only.
  const playbackCameraPlan = useMemo(
    () => playbackActive && snapshot?.project && shot
      ? prepareShotCamera(snapshot.project, shot, autoCameraEnabled ? 'speaker-focus' : 'static')
      : null,
    [autoCameraEnabled, playbackActive, shot, snapshot?.project],
  );
  const displayCamera = armAssembly ? undefined : playbackActive
    ? playbackCameraPlan?.(timelineUi.currentTimeMs)
    : showCameraView ? shotCameraPlan?.(effectiveCameraTimeMs) : undefined;
  const cameraViewActive = Boolean(displayCamera);
  const [parentPick, setParentPick] = useState<{ shotId: string; childId: string; instance: number | null } | null>(null);
  const pickingParent = !cameraTool && !cameraViewActive && !armAssembly &&
    parentPick?.shotId === shot?.id && parentPick?.instance === projectInstanceId &&
    parentPick?.childId === selectedLayerId ? parentPick : null;
  const activeCurveDraft = !playbackActive && !cameraViewActive && !armAssembly && curveDraft?.projectInstanceId === projectInstanceId &&
    curveDraft?.revision === snapshot?.revision && curveDraft?.shotId === currentShotId &&
    curveDraft?.layerId === selectedLayerId ? curveDraft : null;
  const effectivePreviewTimeMs = activeDirectPropertyPreview ? actionPreviewTimeMs ?? timelineUi.currentTimeMs
    : activeScenePreview ? (activeScenePreview.followPlayhead ? timelineUi.currentTimeMs : 0)
    : activeCurveDraft?.timeMs ??
      activeCameraCurveDraft?.timeMs ??
      timelineUi.currentTimeMs;
  const effectivePreviewProject =
    // The active numeric gesture temporarily owns the canvas; a separate P3
    // layout draft can resume after cancel without being merged into this edit.
    activeDirectPropertyPreview ??
    activeScenePreview?.previewProject ??
    activeLayoutPreview?.previewProject ??
    activeDepthPreview?.previewProject ??
    activeCharacterBonePreview ??
    activeCameraCurveDraft?.project ??
    activeCurveDraft?.project ??
    activePropertyPreview ??
    snapshot?.project ??
    null;
  const effectivePreviewShot = activeScenePreview
    ? activeScenePreview.previewProject.shots.find(
        ({ id }) => id === activeScenePreview.previewShotId,
      ) ?? shot
    : effectivePreviewProject?.shots.find(({ id }) => id === currentShotId) ??
      shot;
  const effectiveImageSnapshot = useMemo(
    () =>
      snapshot && activeScenePreview
        ? { ...snapshot, project: activeScenePreview.previewProject }
        : snapshot,
    [activeScenePreview, snapshot],
  );
  const editContextKey = snapshot && shot && projectInstanceId !== null
    ? JSON.stringify([projectInstanceId, snapshot.project.id, snapshot.projectRoot, shot.id])
    : null;
  // The played/exposure cell comes from the shared internal-timeline session.
  // Searching the internal clock never retargets editing; only the played cell
  // (and the layer/animation identity) can.
  const flaGraphicInternalContextLayerId =
    timelineUi.flaGraphicInternalContext?.layerId;
  const flaGraphicInternalContextAnimationId =
    timelineUi.flaGraphicInternalContext?.animationId;
  const flaGraphicInternalSessionKey =
    timelineUi.flaGraphicInternalContext?.sessionKey;
  const flaGraphicInternalExposureOrdinal =
    timelineUi.flaGraphicInternalContext?.exposureFrameOrdinal;
  const flaGraphicExposureSelection = useMemo(
    () =>
      flaGraphicExposureSelectionFromContext(
        timelineUi.flaGraphicInternalContext,
        selectedLayerId,
      ),
    // The internal millisecond clock and authoring toggle are intentionally not
    // dependencies: they render poses, they do not select another exposure.
    [
      flaGraphicInternalContextLayerId,
      flaGraphicInternalContextAnimationId,
      flaGraphicInternalSessionKey,
      flaGraphicInternalExposureOrdinal,
      selectedLayerId,
    ],
  );
  const nestedPartId = characterInstanceScope?.layerId === selectedLayerId &&
    characterInstanceSelection?.kind === 'part' && characterInstanceSelection.ids.length === 1
    ? characterInstanceSelection.primaryId : null;
  const nestedGraphicShotTime = nestedPartId ? timelineUi.currentTimeMs : undefined;
  const storedPartOccurrence = storedFlaGraphicEditScope?.partOccurrence;
  const selectedFlaGraphicTarget = useMemo(
    () => resolveFlaGraphicEditTarget({
      project: snapshot?.project ?? null,
      projectRoot: snapshot?.projectRoot ?? null,
      projectInstanceId,
      shot,
      layerId: selectedLayerId,
      exposure: flaGraphicExposureSelection,
      partOccurrence: nestedPartId
        ? (storedPartOccurrence?.partId === nestedPartId ? storedPartOccurrence : { partId: nestedPartId })
        : null,
      shotTimeMs: nestedGraphicShotTime,
    }),
    [
      flaGraphicExposureSelection,
      nestedPartId,
      storedPartOccurrence,
      nestedGraphicShotTime,
      projectInstanceId,
      selectedLayerId,
      shot,
      snapshot?.project,
      snapshot?.projectRoot,
    ],
  );
  const validFlaGraphicTargetKeys = useMemo(() => {
    if (!snapshot || !shot) return new Set<string>();
    const keys = new Set(shot.layers.flatMap((layer) => {
      const target = resolveFlaGraphicEditTarget({
        project: snapshot.project,
        projectRoot: snapshot.projectRoot,
        projectInstanceId,
        shot,
        layerId: layer.id,
      });
      return target ? [target.key] : [];
    }));
    if (selectedFlaGraphicTarget?.partOccurrence) keys.add(selectedFlaGraphicTarget.key);
    return keys;
  }, [projectInstanceId, shot, snapshot, selectedFlaGraphicTarget?.partOccurrence ? selectedFlaGraphicTarget.key : null]);
  /**
   * Live edit scope (#1507 G2). A Definition-content operation (copy frame,
   * blank keyframe, exposure extend/shorten) changes the transient `targetKey`
   * built from the mutable Structure but keeps the stable `sessionKey`. Rebind
   * the scope synchronously here so the render that follows the operation still
   * sees an active internal edit; the reconciliation effect below writes the
   * rebinding back into the one existing selectionStore scope. This does not add
   * a second state owner.
   */
  const flaGraphicEditScope = useMemo(() => {
    if (!storedFlaGraphicEditScope) return null;
    // Exposure changes can invalidate a nested path without changing targetKey.
    // Normalize before any consumer effect can publish a null timeline context.
    const recoveredScope = recoverFlaGraphicEditScope({
      scope: storedFlaGraphicEditScope,
      target: selectedFlaGraphicTarget,
      validTargetKeys: validFlaGraphicTargetKeys,
    }).scope;
    // Recovery returns a fresh value for a continuing session. Keep the stored
    // reference when unchanged so reconciliation does not republish it forever.
    return recoveredScope &&
      recoveredScope.targetKey === storedFlaGraphicEditScope.targetKey &&
      recoveredScope.frameOrdinal === storedFlaGraphicEditScope.frameOrdinal &&
      flaGraphicNodePathKey(recoveredScope.path) ===
        flaGraphicNodePathKey(storedFlaGraphicEditScope.path)
      ? storedFlaGraphicEditScope
      : recoveredScope;
  }, [
    selectedFlaGraphicTarget,
    storedFlaGraphicEditScope,
    validFlaGraphicTargetKeys,
  ]);
  const flaGraphicEditActive = resolveFlaGraphicEditActive({
    cameraViewActive,
    cameraTool,
    playbackActive,
    targetKey: rigToolsSuspended && selectedFlaGraphicTarget?.partOccurrence ? null : selectedFlaGraphicTarget?.key ?? null,
    scopeTargetKey: flaGraphicEditScope?.targetKey,
  });
  const flaGraphicEditMode = flaGraphicEditActive
    ? flaGraphicEditScope?.editMode ?? 'instance'
    : 'instance';
  const sharedTimelineAuthoringActive = Boolean(
    flaGraphicEditActive &&
      flaGraphicEditMode === 'definition' &&
      timelineUi.flaGraphicInternalContext?.timelineAuthoringActive,
  );
  const sharedInternalTimeMs =
    flaGraphicEditActive &&
    flaGraphicEditMode === 'definition' &&
    sharedTimelineAuthoringActive
      ? (timelineUi.flaGraphicInternalContext?.internalTimeMs ?? 0)
      : undefined;
  const flaGraphicEditPath = flaGraphicEditActive
    ? flaGraphicEditScope?.path ?? []
    : [];
  // Stable value form of the path so effects do not depend on array identity
  // (#1508 H3).
  const flaGraphicEditPathKey = flaGraphicNodePathKey(flaGraphicEditPath);
  const selectedFlaGraphicNodePathKey = selectedFlaGraphicNodePath
    ? flaGraphicNodePathKey(selectedFlaGraphicNodePath)
    : null;
  const selectedFlaGraphicNode = flaGraphicEditActive && selectedFlaGraphicTarget &&
      selectedFlaGraphicNodePath &&
      selectedFlaGraphicNodePath.length > 0
    ? getFlaGraphicNodeAtPath(
        selectedFlaGraphicTarget.frame,
        selectedFlaGraphicNodePath,
        selectedFlaGraphicTarget.animation.structure,
        {
          shared: selectedFlaGraphicTarget.animation.flaGraphicSharedShapeOverrides,
          instance:
            flaGraphicEditMode === 'definition'
              ? undefined
              : selectedFlaGraphicTarget.layer.flaGraphicInstanceShapeOverrides,
        },
      )
    : null;
  /**
   * Direct Shape Tween hint authoring is available only inside a shared
   * definition at an authored endpoint pose of the selected region's tween. A
   * mid-tween internal time resolves to null so an intermediate frame can never
   * rewrite an endpoint.
   */
  const flaShapeTweenHintAuthoring = useMemo<FlaShapeTweenHintAuthoring | null>(() => {
    if (
      !flaGraphicEditActive ||
      flaGraphicEditMode !== 'definition' ||
      !flaShapeTweenHintEditActive ||
      !selectedFlaGraphicTarget ||
      !selectedFlaGraphicNodePath ||
      selectedFlaGraphicNodePath.length === 0 ||
      sharedInternalTimeMs === undefined
    ) {
      return null;
    }
    const structure = selectedFlaGraphicTarget.animation.structure;
    const tracks = structure?.shapeTweenTracks;
    if (!structure || !tracks || tracks.length === 0) return null;
    const timelineTarget = resolveFlaGraphicTimelineTarget(
      structure,
      selectedFlaGraphicTarget.frameOrdinal,
      selectedFlaGraphicNodePath,
    );
    if (!timelineTarget?.trackId) return null;
    const track = selectedFlaGraphicRegionRef
      ? findFlaShapeTweenTrackForTarget(tracks, {
          nodeTrackId: timelineTarget.trackId,
          ownerKind: timelineTarget.ownerKind,
          ...(timelineTarget.ownerSymbolDefId
            ? { ownerSymbolDefId: timelineTarget.ownerSymbolDefId }
            : {}),
          regionRef: selectedFlaGraphicRegionRef,
          sourceFrameOrdinal: selectedFlaGraphicTarget.frameOrdinal,
          sourceNodePath: [...selectedFlaGraphicNodePath],
        })
      : (() => {
          const candidates = tracks.filter(
            (candidate) =>
              candidate.target.nodeTrackId === timelineTarget.trackId &&
              candidate.target.ownerKind === timelineTarget.ownerKind &&
              (candidate.target.ownerSymbolDefId ?? null) ===
                (timelineTarget.ownerSymbolDefId ?? null),
          );
          return candidates.length === 1 ? candidates[0]! : null;
        })();
    if (!track) return null;
    const pose = resolveFlaShapeTweenPoseEdit(track, sharedInternalTimeMs);
    if (pose === 'interpolated') return null;
    return {
      targetKey: selectedFlaGraphicTarget.key,
      layerId: selectedFlaGraphicTarget.layerId,
      tweenId: track.tweenId,
      track,
      pose,
      region: track[pose],
      nodePath: [...selectedFlaGraphicNodePath],
    };
  }, [
    flaGraphicEditActive,
    flaGraphicEditMode,
    flaShapeTweenHintEditActive,
    selectedFlaGraphicNodePath,
    selectedFlaGraphicRegionRef,
    selectedFlaGraphicTarget,
    sharedInternalTimeMs,
  ]);
  useEffect(() => {
    if (!flaShapeTweenHintEditActive) return;
    if (!flaGraphicEditActive || flaGraphicEditMode !== 'definition') return;
    const tracks = selectedFlaGraphicTarget?.animation.structure?.shapeTweenTracks;
    if (tracks && tracks.length > 0) return;
    // The last tween disappeared (deleted / definition changed): drop the
    // transient authoring mode instead of resurrecting it for a later tween.
    selectionStore.setFlaShapeTweenHintEditActive(false);
  }, [
    flaGraphicEditActive,
    flaGraphicEditMode,
    flaShapeTweenHintEditActive,
    selectedFlaGraphicTarget,
  ]);
  const flaShapeTweenHintDraft =
    flaShapeTweenHintDraftState &&
    flaShapeTweenHintAuthoring &&
    flaShapeTweenHintDraftState.targetKey === flaShapeTweenHintAuthoring.targetKey &&
    flaShapeTweenHintDraftState.tweenId === flaShapeTweenHintAuthoring.tweenId
      ? flaShapeTweenHintDraftState.draft
      : null;
  useEffect(() => {
    if (!flaShapeTweenHintDraftState) return;
    if (
      flaShapeTweenHintAuthoring &&
      flaShapeTweenHintDraftState.targetKey === flaShapeTweenHintAuthoring.targetKey &&
      flaShapeTweenHintDraftState.tweenId === flaShapeTweenHintAuthoring.tweenId
    ) {
      return;
    }
    // Frame / object / tween switch: drop the uncommitted draft; nothing was
    // written, so the project stays exactly at its last legal state.
    setFlaShapeTweenHintDraftState(null);
  }, [flaShapeTweenHintAuthoring, flaShapeTweenHintDraftState]);
  /**
   * The live hint-drag ownership source: tween, endpoint pose, authored frame,
   * internal Graphic time and stable node identity of the current candidate.
   * Marker drags pin this at real `dragStart`; a switch restores the marker and
   * never writes (#1506 F4).
   */
  const flaShapeTweenHintDragSource = useMemo<FlaShapeTweenHintDragSource | null>(() => {
    if (!flaShapeTweenHintAuthoring || sharedInternalTimeMs === undefined) return null;
    const frameOrdinal =
      selectedFlaGraphicTarget?.frameOrdinal ??
      flaShapeTweenHintAuthoring.track.target.sourceFrameOrdinal;
    return {
      targetKey: flaShapeTweenHintAuthoring.targetKey,
      layerId: flaShapeTweenHintAuthoring.layerId,
      tweenId: flaShapeTweenHintAuthoring.tweenId,
      pose: flaShapeTweenHintAuthoring.pose,
      frameOrdinal,
      internalTimeMs: sharedInternalTimeMs,
      nodePathKey: flaGraphicNodePathKey(flaShapeTweenHintAuthoring.nodePath),
    };
  }, [flaShapeTweenHintAuthoring, selectedFlaGraphicTarget, sharedInternalTimeMs]);
  const flaShapeTweenHintGestureKey = useMemo(
    () => flaShapeTweenHintGestureIdentity(flaShapeTweenHintDragSource),
    [flaShapeTweenHintDragSource],
  );
  useEffect(() => {
    // Leaving the endpoint / switching tween / frame invalidates the gesture
    // immediately, before a late `dragEnd` from the old marker can arrive.
    flaShapeTweenHintGestureRef.current = null;
  }, [flaShapeTweenHintGestureKey]);
  const activeFlaGraphicEditDraftMatrices = selectedFlaGraphicTarget
    ? flaGraphicEditDrafts[selectedFlaGraphicTarget.key] ?? {}
    : {};
  const selectedStructuredNodeScales =
    selectedFlaGraphicNode && selectedFlaGraphicTarget && selectedFlaGraphicNodePath
      ? structuredChildTransformerScales(
          selectedFlaGraphicNode.localTransform,
          flaGraphicEditMode === 'definition'
            ? undefined
            : getFlaGraphicInstanceTransformOverride(
                selectedFlaGraphicTarget.layer.flaGraphicInstanceTransformOverrides,
                selectedFlaGraphicTarget.frameOrdinal,
                selectedFlaGraphicNodePath,
              ),
          activeFlaGraphicEditDraftMatrices[
            flaGraphicNodePathKey(selectedFlaGraphicNodePath)
          ],
        )
      : null;
  const structuredEditAssets = useMemo<CanvasImageAssetSource[]>(() => {
    if (!flaGraphicEditActive || !selectedFlaGraphicTarget || !snapshot) return [];
    return collectFlaGraphicStructureAssetIds(
      selectedFlaGraphicTarget.frame,
      selectedFlaGraphicTarget.animation.structure,
    )
      .flatMap((assetId) => {
        const asset = resolveImageAsset(snapshot.project, assetId);
        return asset?.sha256 ? [{ id: asset.id, sha256: asset.sha256 }] : [];
      });
  }, [flaGraphicEditActive, selectedFlaGraphicTarget, snapshot]);
  const projectImageDimensions = useMemo(() => {
    const dimensions = new Map<string, Pick<ImageAsset, 'width' | 'height'>>();
    for (const asset of snapshot?.project.assets ?? []) {
      if (asset.kind === 'image') dimensions.set(asset.id, asset);
    }
    return dimensions;
  }, [snapshot?.project.assets]);
  useEffect(() => {
    setFlaGraphicEditScope(null);
    setSelectedFlaGraphicNodePath(null);
    setFlaGraphicEditDrafts({});
  }, [editContextKey]);
  /**
   * Single scope/context reconciliation (#1507 G2). The live `flaGraphicEditScope`
   * above already re-keyed a Definition-content change to the stable session, so
   * this effect only writes that rebinding into the existing selectionStore
   * scope (or ends a real project/shot/instance/Definition switch). It runs
   * before the internal-timeline context effect, so a legal in-flight internal
   * edit is never observed as "ended" and its internal time is never dropped.
   */
  useEffect(() => {
    if (!storedFlaGraphicEditScope) {
      setFlaGraphicEditDrafts((current) =>
        retainValidFlaGraphicEditDrafts(current, validFlaGraphicTargetKeys),
      );
      return;
    }
    const sessionContinues = Boolean(
      selectedFlaGraphicTarget &&
        (storedFlaGraphicEditScope.targetKey === selectedFlaGraphicTarget.key ||
          storedFlaGraphicEditScope.sessionKey ===
            selectedFlaGraphicTarget.sessionKey),
    );
    if (!sessionContinues) {
      // A real project / shot / instance / Definition / layer switch ends the
      // session; only the transient draft of the old target is dropped.
      setFlaGraphicEditDrafts((current) =>
        clearFlaGraphicEditTargetDrafts(
          current,
          storedFlaGraphicEditScope.targetKey,
        ),
      );
      setFlaGraphicEditScope(null);
      setSelectedFlaGraphicNodePath(null);
      return;
    }
    if (flaGraphicEditScope && flaGraphicEditScope !== storedFlaGraphicEditScope) {
      setFlaGraphicEditScope(flaGraphicEditScope);
    }
    setFlaGraphicEditDrafts((current) =>
      retainValidFlaGraphicEditDrafts(current, validFlaGraphicTargetKeys),
    );
  }, [
    flaGraphicEditScope,
    selectedFlaGraphicTarget,
    setFlaGraphicEditScope,
    setSelectedFlaGraphicNodePath,
    storedFlaGraphicEditScope,
    validFlaGraphicTargetKeys,
  ]);
  // Switching the played/exposure cell changes the authoritative authored frame
  // (or its exposure segment). Re-validate the scope and selected node by their
  // persisted identity/path, drop in-flight gesture drafts, and reject a late
  // pointer-up that still belongs to the previous frame.
  const flaGraphicTargetKey = selectedFlaGraphicTarget?.key ?? null;
  const flaGraphicAuthoredFrameOrdinal = selectedFlaGraphicTarget?.frameOrdinal ?? null;
  const flaGraphicExposureFrameOrdinal = selectedFlaGraphicTarget?.exposureFrameOrdinal ?? null;
  useEffect(() => {
    flaGraphicGestureSessionRef.current = null;
    if (!selectedFlaGraphicTarget) return;
    setFlaGraphicEditDrafts((current) =>
      clearFlaGraphicEditTargetDrafts(current, selectedFlaGraphicTarget.key),
    );
    const structure = selectedFlaGraphicTarget.animation.structure;
    const shapeOverrides = {
      shared: selectedFlaGraphicTarget.animation.flaGraphicSharedShapeOverrides,
      instance:
        flaGraphicEditMode === 'definition'
          ? undefined
          : selectedFlaGraphicTarget.layer.flaGraphicInstanceShapeOverrides,
    };
    const currentScope = selectionStore.getStructuredEditScope();
    if (currentScope) {
      // Keep the persisted scope path when it still resolves; only a node that
      // no longer exists in the new authored frame falls back to its nearest
      // valid parent (the root for a lost first segment).
      const revalidatedPath =
        revalidateFlaGraphicNodePathWithParentFallback(
          selectedFlaGraphicTarget.frame,
          currentScope.path,
          structure,
        ).path ?? [];
      const nextScope = {
        ...currentScope,
        targetKey: selectedFlaGraphicTarget.key,
        frameOrdinal: selectedFlaGraphicTarget.frameOrdinal,
        path: revalidatedPath,
      };
      const unchanged =
        currentScope.targetKey === nextScope.targetKey &&
        currentScope.frameOrdinal === nextScope.frameOrdinal &&
        JSON.stringify(currentScope.path) === JSON.stringify(nextScope.path);
      if (!unchanged) selectionStore.setStructuredEditScope(nextScope);
    }
    const currentSelection = selectionStore.getSelectedStructuredNodePath();
    if (currentSelection) {
      const revalidatedSelection = revalidateFlaGraphicNodePathWithParentFallback(
        selectedFlaGraphicTarget.frame,
        currentSelection,
        structure,
        shapeOverrides,
      ).path;
      if (
        !revalidatedSelection ||
        JSON.stringify(revalidatedSelection) !== JSON.stringify(currentSelection)
      ) {
        setSelectedFlaGraphicNodePath(revalidatedSelection);
      }
    }
    // Only the frame identity (played cell or authored frame) retargets here.
  }, [
    flaGraphicAuthoredFrameOrdinal,
    flaGraphicExposureFrameOrdinal,
    flaGraphicEditMode,
    flaGraphicTargetKey,
    selectedFlaGraphicTarget,
  ]);
  /**
   * The live gesture ownership axes that a transform gesture pins at
   * `dragStart`/`transformStart` and the commit must still match: edit mode,
   * internal Graphic time, and the Project snapshot identity. A frame, scope,
   * internal-time or snapshot change invalidates the gesture instead of
   * retargeting its late preview/commit (#1506 F2).
   */
  const currentFlaGraphicGestureState = useCallback(
    () => ({
      editMode: flaGraphicEditMode,
      internalTimeMs: selectedFlaGraphicTarget?.partOccurrence?.internalTimeMs ?? sharedInternalTimeMs ?? null,
      snapshotKey: String(editorProjectStore.getSnapshot()?.revision ?? 0),
    }),
    [flaGraphicEditMode, sharedInternalTimeMs, selectedFlaGraphicTarget?.partOccurrence?.internalTimeMs],
  );
  const beginFlaGraphicChildTransformGesture = useCallback((
    nodePath: readonly string[],
  ): number | null => {
    if (!selectedFlaGraphicTarget) return null;
    // Pin the authoritative target/frame/node/mode/internal time/snapshot at
    // the real gesture start. Previews never create ownership afterwards, so a
    // late preview from an already-cancelled gesture cannot reclaim it.
    flaGraphicGestureIdRef.current += 1;
    const gestureId = flaGraphicGestureIdRef.current;
    flaGraphicGestureSessionRef.current = createFlaGraphicEditGestureSession(
      selectedFlaGraphicTarget,
      nodePath,
      currentFlaGraphicGestureState(),
      gestureId,
    );
    setFlaGraphicEditDrafts((current) =>
      clearFlaGraphicEditTargetDrafts(current, selectedFlaGraphicTarget.key),
    );
    return gestureId;
  }, [currentFlaGraphicGestureState, selectedFlaGraphicTarget]);
  const updateFlaGraphicChildTransform = useCallback((
    nodePath: readonly string[],
    matrix: AffineMatrix2D,
    gestureId?: number,
  ) => {
    if (!selectedFlaGraphicTarget) return;
    const ownership = resolveFlaGraphicGestureOwnership({
      session: flaGraphicGestureSessionRef.current,
      target: selectedFlaGraphicTarget,
      nodePath,
      state: currentFlaGraphicGestureState(),
      ...(gestureId === undefined ? {} : { gestureId }),
    });
    // No pinned session -> a cancelled/never-started gesture: drop the preview
    // instead of silently claiming the current target.
    if (ownership === 'ignore') return;
    if (ownership === 'cancel') {
      flaGraphicGestureSessionRef.current = null;
      setFlaGraphicEditDrafts((current) =>
        clearFlaGraphicEditTargetDrafts(current, selectedFlaGraphicTarget.key),
      );
      return;
    }
    setFlaGraphicEditDrafts((current) =>
      recordFlaGraphicEditDraft(
        current,
        selectedFlaGraphicTarget.key,
        nodePath,
        matrix,
      ),
    );
  }, [currentFlaGraphicGestureState, selectedFlaGraphicTarget]);
  /**
   * Cancellation owned by the Canvas (#1507 G4). The projection calls this at
   * the real start of its cancel path (native `pointercancel`/`touchcancel`, a
   * live context switch, or unmount). Ownership is cleared FIRST: the
   * subsequent `stopTransform()`/`stopDrag()` synchronously fire
   * `transformend`/`dragend`, and those late ends must never commit. Only then
   * is the attached Transformer stopped; the projection stops the node drag and
   * restores the authored matrix immediately after this call returns.
   */
  const cancelFlaGraphicChildTransformGesture = useCallback((
    _path: readonly string[],
    gestureId?: number,
  ) => {
    const session = flaGraphicGestureSessionRef.current;
    if (!session) return;
    if (!isFlaGraphicGestureEventOwner(session, gestureId)) return;
    flaGraphicGestureSessionRef.current = null;
    if (selectedFlaGraphicTarget) {
      setFlaGraphicEditDrafts((current) =>
        clearFlaGraphicEditTargetDrafts(current, selectedFlaGraphicTarget.key),
      );
    }
    try {
      flaGraphicEditTransformerRef.current?.stopTransform();
    } catch {
      // A detached transformer has nothing left to stop.
    }
  }, [selectedFlaGraphicTarget]);
  /**
   * Live axes a transform gesture pinned at start plus the transient target key.
   * When any of them changes the real Konva drag/transform is stopped before a
   * late move/end can be mistaken for the new context.
   */
  const flaGraphicTransformGestureIdentity = useMemo(
    () =>
      selectedFlaGraphicTarget
        ? JSON.stringify([
            selectedFlaGraphicTarget.key,
            selectedFlaGraphicTarget.frameOrdinal,
            flaGraphicEditMode,
            // Leaving edit or relocating the nested scope keeps the target
            // key/frame/mode/internal time/revision above unchanged, yet a
            // gesture pinned in the old edit window is already invalid and must
            // run the same full cancel chain (#1508 H3).
            flaGraphicEditActive,
            // The serialized key keeps the dependency stable: `flaGraphicEditPath`
            // is `[]` while edit is inactive, so depending on the array itself
            // would re-run the cancel effect on every render.
            flaGraphicEditPathKey,
            sharedInternalTimeMs ?? null,
            snapshot?.revision ?? 0,
          ])
        : null,
    [
      flaGraphicEditActive,
      flaGraphicEditMode,
      flaGraphicEditPathKey,
      selectedFlaGraphicTarget,
      sharedInternalTimeMs,
      snapshot?.revision,
    ],
  );
  useEffect(() => {
    // A live gesture only exists for one pinned context. On any change: clear
    // Canvas ownership FIRST (#1507 G4), then stop the real Konva gesture and
    // restore the authored matrix. The synchronous dragend/transformend fired
    // by the stop can therefore never commit.
    const session = flaGraphicGestureSessionRef.current;
    if (session) {
      flaGraphicGestureSessionRef.current = null;
      if (selectedFlaGraphicTarget) {
        setFlaGraphicEditDrafts((current) =>
          clearFlaGraphicEditTargetDrafts(
            current,
            selectedFlaGraphicTarget.key,
          ),
        );
      }
    }
    abortFlaStructureNodeTransformGesture(
      flaGraphicGestureStateKeyRef.current,
      () => {
        flaGraphicEditTransformerRef.current?.stopTransform();
      },
    );
    flaGraphicGestureSessionRef.current = null;
    setFlaGraphicEditDrafts((current) => {
      const retained = retainValidFlaGraphicEditDrafts(
        current,
        validFlaGraphicTargetKeys,
      );
      return selectedFlaGraphicTarget
        ? clearFlaGraphicEditTargetDrafts(
            retained,
            selectedFlaGraphicTarget.key,
          )
        : retained;
    });
  }, [
    flaGraphicTransformGestureIdentity,
    selectedFlaGraphicTarget,
    validFlaGraphicTargetKeys,
  ]);
  useEffect(
    () => () => {
      // Unmount: remove any live native cancel listeners without committing.
      disposeFlaStructureNodeTransformGesture(
        flaGraphicGestureStateKeyRef.current,
      );
    },
    [],
  );
  useEffect(() => {
    // Playback only suspends the interactive internal-timeline view: the
    // resolved context keeps its internal time / authoring state while the
    // formal shot evaluation owns the frame, and resumes on pause when the
    // target is still the same valid Graphic definition scope.
    timelineUiStore.setFlaGraphicInternalContext(
      selectedFlaGraphicTarget?.partOccurrence ? null : resolveFlaGraphicInternalTimelineContext({
        target: selectedFlaGraphicTarget,
        scope: flaGraphicEditScope,
        cameraViewActive,
        cameraTool,
        playbackActive,
        selectedNodePath: selectedFlaGraphicNodePath,
        existingContext: timelineUiStore.getSnapshot().flaGraphicInternalContext,
      }),
    );
  }, [
    cameraTool,
    cameraViewActive,
    flaGraphicEditScope,
    playbackActive,
    selectedFlaGraphicNodePath,
    selectedFlaGraphicTarget,
  ]);
  const commitFlaGraphicChildTransform = useCallback((
    nodePath: readonly string[],
    matrix: AffineMatrix2D,
    gestureId?: number,
  ) => {
    if (!selectedFlaGraphicTarget) return;
    const pinnedSession = flaGraphicGestureSessionRef.current;
    // A late end from an older/cancelled gesture never touches the current
    // session or its transient preview; the current gesture still owns it.
    if (!isFlaGraphicGestureEventOwner(pinnedSession, gestureId)) return;
    const decision = resolveFlaGraphicGestureCommit({
      session: pinnedSession,
      target: selectedFlaGraphicTarget,
      nodePath,
      state: currentFlaGraphicGestureState(),
    });
    const gestureSession = pinnedSession;
    flaGraphicGestureSessionRef.current = null;
    // A cancelled gesture or a late pointer-up after a frame/scope/internal-time
    // switch must not write into the new authoritative target. Revert the
    // transient preview and write nothing (no revision/dirty/History change).
    if (decision.status === 'missing-session') {
      setFlaGraphicEditDrafts((current) =>
        clearFlaGraphicEditTargetDrafts(current, selectedFlaGraphicTarget.key),
      );
      return;
    }
    if (decision.status === 'stale') {
      setFlaGraphicEditDrafts((current) =>
        clearFlaGraphicEditTargetDrafts(current, selectedFlaGraphicTarget.key),
      );
      setInteractionStatus('帧或作用域已切换，本次操作未写入。');
      return;
    }
    const commitTarget = decision.target;
    // Write with the axes pinned at gesture start, never with whatever the
    // canvas happens to show at pointer-up time.
    const gestureMode = gestureSession?.editMode ?? flaGraphicEditMode;
    const gestureInternalTimeMs = gestureSession?.internalTimeMs ?? null;
    try {
      if (commitTarget.partOccurrence) {
        if (rigToolsSuspended || !commitNestedCharacterPartGraphicTransform(commitTarget, nodePath, matrix)) {
          setInteractionStatus('元件部件或时间已切换，本次操作未写入。');
        }
      } else if (gestureMode === 'definition') {
        if (gestureInternalTimeMs !== null) {
          const internalTime = gestureInternalTimeMs;
          const authoringState = resolveFlaGraphicInternalAuthoringState({
            structure: commitTarget.animation.structure,
            frameOrdinal: commitTarget.frameOrdinal,
            nodePath,
            internalTimeMs: internalTime,
            timelineAuthoringActive: true,
          });
          if (!authoringState.canEditTransform) {
            setInteractionStatus(
              authoringState.reason === 'trs-unsafe-readonly'
                ? '当前节点变换含退化或无法无损分解的分量，内部时间轴暂不支持编辑。'
                : authoringState.reason === 'affine-unsafe-readonly'
                  ? '相邻关键帧缩放方向相反，补间会经过退化帧，暂不支持编辑。'
                  : authoringState.reason === 'identity-readonly'
                    ? '当前节点无稳定身份，请先在元件内部时间轴建立节点关联。'
                    : '当前时间点没有关键帧，请先添加关键帧后再编辑。',
            );
            return;
          }
          layerStore.updateFlaGraphicTimelineKeyframeTransform(
            commitTarget.layerId,
            commitTarget.frameOrdinal,
            nodePath,
            internalTime,
            matrix,
          );
        } else {
          layerStore.updateFlaGraphicSharedDefinitionTransform(
            commitTarget.layerId,
            commitTarget.frameOrdinal,
            nodePath,
            matrix,
          );
        }
      } else {
        layerStore.updateFlaGraphicInstanceTransform(
          commitTarget.layerId,
          commitTarget.frameOrdinal,
          nodePath,
          matrix,
        );
      }
    } catch (error) {
      setInteractionStatus(
        error instanceof Error ? error.message : 'Graphic instance transform could not be saved.',
      );
    } finally {
      setFlaGraphicEditDrafts((current) =>
        clearFlaGraphicEditDraft(
          current,
          selectedFlaGraphicTarget.key,
          nodePath,
        ),
      );
    }
  }, [
    currentFlaGraphicGestureState,
    flaGraphicEditMode,
    rigToolsSuspended,
    selectedFlaGraphicTarget,
  ]);
  const exitOrPopFlaGraphicScope = useCallback(() => {
    if (!selectedFlaGraphicTarget || !flaGraphicEditActive || !flaGraphicEditScope) return;
    flaGraphicGestureSessionRef.current = null;
    setFlaGraphicEditDrafts((current) =>
      clearFlaGraphicEditTargetDrafts(current, selectedFlaGraphicTarget.key),
    );
    const part = selectedFlaGraphicTarget.partOccurrence;
    if (part && flaGraphicEditScope.path.length <= part.rootPath.length) {
      setFlaGraphicEditScope(null);
      setSelectedFlaGraphicNodePath(null);
      canvasStageElementRef.current?.focus({ preventScroll: true });
      return;
    }
    const transition = resolveFlaGraphicExitScopeTransition(
      selectedFlaGraphicTarget.frame,
      flaGraphicEditScope.path,
      selectedFlaGraphicTarget.animation.structure,
    );
    setSelectedFlaGraphicNodePath(
      transition.nextSelectedNodePath ? [...transition.nextSelectedNodePath] : null,
    );
    if (transition.nextScopePath) {
      setFlaGraphicEditScope({
        targetKey: selectedFlaGraphicTarget.key,
        sessionKey: flaGraphicEditScope.sessionKey ?? selectedFlaGraphicTarget.sessionKey,
        editMode: flaGraphicEditScope.editMode,
        partOccurrence: flaGraphicEditScope.partOccurrence,
        frameOrdinal: selectedFlaGraphicTarget.frameOrdinal,
        path: transition.nextScopePath,
      });
    } else {
      setFlaGraphicEditScope(null);
      selectionStore.selectExplicit(selectedFlaGraphicTarget.layerId);
    }
    canvasStageElementRef.current?.focus({ preventScroll: true });
  }, [flaGraphicEditActive, flaGraphicEditScope, selectedFlaGraphicTarget]);
  const enterFlaGraphicScope = useCallback((path: readonly string[]) => {
    if (!selectedFlaGraphicTarget || !flaGraphicEditActive) return;
    flaGraphicGestureSessionRef.current = null;
    setFlaGraphicEditScope({
      targetKey: selectedFlaGraphicTarget.key,
      sessionKey: flaGraphicEditScope?.sessionKey ?? selectedFlaGraphicTarget.sessionKey,
      editMode: flaGraphicEditScope?.editMode ?? 'instance',
      partOccurrence: flaGraphicEditScope?.partOccurrence,
      frameOrdinal: selectedFlaGraphicTarget.frameOrdinal,
      path: [...path],
    });
    setSelectedFlaGraphicNodePath(null);
    canvasStageElementRef.current?.focus({ preventScroll: true });
  }, [flaGraphicEditActive, flaGraphicEditScope?.editMode, flaGraphicEditScope?.partOccurrence, flaGraphicEditScope?.sessionKey, selectedFlaGraphicTarget]);
  const enterSelectedFlaGraphicNode = useCallback(() => {
    if (
      !selectedFlaGraphicNode ||
      !isFlaGraphicNodeEnterable(selectedFlaGraphicNode, selectedFlaGraphicTarget?.animation.structure)
    ) return;
    enterFlaGraphicScope(selectedFlaGraphicNodePath ?? []);
  }, [enterFlaGraphicScope, selectedFlaGraphicNode, selectedFlaGraphicNodePath]);
  const enterFlaGraphicMode = useCallback((mode: 'instance' | 'definition') => {
    if (!selectedFlaGraphicTarget || selectedLayerId !== selectedFlaGraphicTarget.layerId) return;
    const part = selectedFlaGraphicTarget.partOccurrence;
    if (part && (mode !== 'instance' || rigToolsSuspended || playbackActive)) return;
    if (flaGraphicEditActive) {
      exitOrPopFlaGraphicScope();
      return;
    }
    setSelectedFlaGraphicNodePath(null);
    if (!part) selectionStore.selectExplicit(selectedFlaGraphicTarget.layerId);
    setFlaGraphicEditScope({
      targetKey: selectedFlaGraphicTarget.key,
      sessionKey: selectedFlaGraphicTarget.sessionKey,
      editMode: mode,
      partOccurrence: part ? { partId: part.partId, sourceIdentity: part.sourceIdentity } : undefined,
      frameOrdinal: selectedFlaGraphicTarget.frameOrdinal,
      path: part?.rootPath ?? [],
    });
    canvasStageElementRef.current?.focus({ preventScroll: true });
  }, [
    exitOrPopFlaGraphicScope,
    flaGraphicEditActive,
    selectedFlaGraphicTarget,
    selectedLayerId,
    playbackActive,
    rigToolsSuspended,
  ]);
  const toggleFlaGraphicEditScope = useCallback(() => {
    enterFlaGraphicMode('instance');
  }, [enterFlaGraphicMode]);
  const toggleFlaGraphicSharedEditScope = useCallback(() => {
    enterFlaGraphicMode('definition');
  }, [enterFlaGraphicMode]);
  const handleFlaGraphicEditKeyDownCapture = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || !flaGraphicEditActive) return;
    event.preventDefault();
    event.stopPropagation();
    // Only nested Character-Part editing stays in scope after the first
    // Escape. Ordinary Graphics keep their established exit/pop-and-cancel.
    if (selectedFlaGraphicTarget?.partOccurrence && flaGraphicGestureSessionRef.current) {
      flaGraphicGestureSessionRef.current = null;
      abortFlaStructureNodeTransformGesture(flaGraphicGestureStateKeyRef.current,
        () => flaGraphicEditTransformerRef.current?.stopTransform());
      if (selectedFlaGraphicTarget) setFlaGraphicEditDrafts((current) =>
        clearFlaGraphicEditTargetDrafts(current, selectedFlaGraphicTarget.key));
      return;
    }
    // Cancel the uncommitted hint draft first, then leave hint mode; exiting the
    // definition scope only happens once there is nothing transient left.
    if (flaShapeTweenHintDraftState) {
      setFlaShapeTweenHintDraftState(null);
      setInteractionStatus('已取消提示点草稿。');
      return;
    }
    if (flaShapeTweenHintEditActive) {
      selectionStore.setFlaShapeTweenHintEditActive(false);
      return;
    }
    exitOrPopFlaGraphicScope();
  }, [
    exitOrPopFlaGraphicScope,
    flaGraphicEditActive,
    flaShapeTweenHintDraftState,
    flaShapeTweenHintEditActive,
    selectedFlaGraphicTarget,
  ]);
  const activeOpacityPreview =
    !playbackActive && !armAssembly && opacityPreview &&
    snapshot &&
    shot &&
    opacityPreview.projectInstanceId ===
      editorProjectStore.getProjectInstanceId() &&
    opacityPreview.projectId === snapshot.project.id &&
    opacityPreview.projectRoot === snapshot.projectRoot &&
    opacityPreview.revision === snapshot.revision &&
    opacityPreview.shotId === shot.id &&
    opacityPreview.layerId === selectedLayerId &&
    timelineUi.currentTimeMs === 0
      ? opacityPreview
      : null;
  const captionShot = useMemo(() => shot && snapshot ? { ...shot, dialogues: resolveCompositionDialogues(snapshot.project, shot) } : shot,
    [shot, snapshot]);
  const subtitleCues = useMemo(
    () => (captionShot ? buildDialogueSubtitleCues(captionShot.dialogues) : []),
    [captionShot],
  );
  const activeCue = useMemo(
    () => evaluateSubtitleAtTime(subtitleCues, effectivePreviewTimeMs),
    [subtitleCues, effectivePreviewTimeMs],
  );
  const temporalContextKey =
    snapshot && shot && editorProjectStore.getProjectInstanceId() !== null
      ? `${snapshot.project.id}:${snapshot.projectRoot}:${editorProjectStore.getProjectInstanceId()}:${shot.id}`
      : null;
  const continuityMode: EditorTemporalContinuityMode =
    cameraViewActive ? 'temporal' : editorTemporalContinuityMode(effectivePreviewTimeMs);
  const temporalContinuityRef = useRef(
    createEditorTemporalContinuityState(),
  );
  const previousTemporalVisuals = readEditorTemporalContinuityBucket(
    temporalContinuityRef.current,
    temporalContextKey,
    continuityMode,
  );
  const retainedAssets = useMemo<CanvasImageAssetSource[]>(() => {
    const assets = new Map<string, CanvasImageAssetSource>();
    for (const visual of previousTemporalVisuals.values()) {
      for (const [assetId, sha256] of visual.assetSourceKeys ?? []) {
        assets.set(`${assetId}:${sha256}`, { id: assetId, sha256 });
      }
    }
    for (const asset of structuredEditAssets) {
      assets.set(`${asset.id}:${asset.sha256}`, asset);
    }
    return [...assets.values()];
  }, [previousTemporalVisuals, structuredEditAssets]);
  const imageState = useCanvasImages(
    effectiveImageSnapshot,
    activeScenePreview ? effectivePreviewShot : shot,
    retainedAssets,
    effectivePreviewTimeMs,
  );
  const handleMoveFlaShapeVertex = useCallback((
    nodePath: readonly string[],
    regionRef: string,
    target: FlaShapeVertexTarget,
    x: number,
    y: number,
  ) => {
    if (!selectedFlaGraphicTarget) return;
    try {
      const node = getFlaGraphicNodeAtPath(
        selectedFlaGraphicTarget.frame,
        nodePath,
        selectedFlaGraphicTarget.animation.structure,
        {
          shared: selectedFlaGraphicTarget.animation.flaGraphicSharedShapeOverrides,
          instance:
            flaGraphicEditScope?.editMode === 'definition'
              ? undefined
              : selectedFlaGraphicTarget.layer.flaGraphicInstanceShapeOverrides,
        },
      );
      const fallbackAssetId = node?.type === 'opaque' ? node.fallbackAssetId : undefined;
      const svgText = fallbackAssetId
        ? imageState.svgTexts?.get(fallbackAssetId) ??
          getCachedFlaSvgAssetText(fallbackAssetId)
        : undefined;
      layerStore.moveFlaGraphicShapeRegionVertex({
        layerId: selectedFlaGraphicTarget.layerId,
        frameOrdinal: selectedFlaGraphicTarget.frameOrdinal,
        nodePath,
        regionRef,
        mode: flaGraphicEditScope?.editMode === 'definition' ? 'definition' : 'instance',
        target,
        x,
        y,
        svgText,
        ...(sharedInternalTimeMs !== undefined ? { internalTimeMs: sharedInternalTimeMs } : {}),
      });
    } catch (error) {
      setInteractionStatus(
        error instanceof Error ? error.message : '路径顶点更新失败。',
      );
    }
  }, [flaGraphicEditScope?.editMode, imageState.svgTexts, selectedFlaGraphicTarget]);
  /**
   * One completed canvas gesture = one formal write. A draft that only has one
   * side stays in renderer session state; the pair commits through the existing
   * single hint service, which validates crossing / out-of-range pairs before
   * touching the Project.
   */
  const handlePickFlaShapeTweenHint = useCallback((
    pose: FlaShapeTweenHintSide,
    location: FlaShapeTweenHintLocation,
  ) => {
    const authoring = flaShapeTweenHintAuthoring;
    if (!authoring) return;
    const currentDraft =
      flaShapeTweenHintDraftState &&
      flaShapeTweenHintDraftState.targetKey === authoring.targetKey &&
      flaShapeTweenHintDraftState.tweenId === authoring.tweenId
        ? flaShapeTweenHintDraftState.draft
        : null;
    const nextDraft = withFlaShapeTweenHintDraftPick(currentDraft, pose, location);
    const pair = resolveFlaShapeTweenHintDraftPair(nextDraft);
    if (!pair) {
      setFlaShapeTweenHintDraftState({
        targetKey: authoring.targetKey,
        tweenId: authoring.tweenId,
        draft: nextDraft,
      });
      setInteractionStatus('提示点已选一端，请切到补间另一端点再点选对应顶点。');
      return;
    }
    try {
      layerStore.addFlaGraphicShapeTweenHint({
        layerId: authoring.layerId,
        tweenId: authoring.tweenId,
        from: pair.from,
        to: pair.to,
      });
      setFlaShapeTweenHintDraftState(null);
      setInteractionStatus('提示点已添加。');
    } catch (error) {
      // Keep the draft and the last legal persisted track: an invalid pair must
      // never replace the previously valid hint set.
      setInteractionStatus(
        error instanceof Error ? error.message : '提示点添加失败。',
      );
    }
  }, [flaShapeTweenHintAuthoring, flaShapeTweenHintDraftState]);

  /**
   * Shape Tween hint marker drag (#1506 F4): the real `dragStart` owns the
   * gesture, a real cancel drops it, and only the still-current gesture may
   * commit one formal track edit. A late end from a cancelled/older gesture
   * writes nothing and keeps the previously valid track.
   */
  const handleStartFlaShapeTweenHintGesture = useCallback((
    hintId: string,
    pose: FlaShapeTweenHintSide,
  ): number | null => {
    const source = flaShapeTweenHintDragSource;
    if (!source || source.pose !== pose) return null;
    flaShapeTweenHintGestureIdRef.current += 1;
    const session = createFlaShapeTweenHintDragSession({
      gestureId: flaShapeTweenHintGestureIdRef.current,
      source,
      hintId,
    });
    flaShapeTweenHintGestureRef.current = session;
    return session?.gestureId ?? null;
  }, [flaShapeTweenHintDragSource]);
  const handleCancelFlaShapeTweenHintGesture = useCallback((gestureId?: number): void => {
    const session = flaShapeTweenHintGestureRef.current;
    if (!session) return;
    if (gestureId !== undefined && session.gestureId !== gestureId) return;
    flaShapeTweenHintGestureRef.current = null;
  }, []);
  const handleMoveFlaShapeTweenHint = useCallback((
    hintId: string,
    pose: FlaShapeTweenHintSide,
    location: FlaShapeTweenHintLocation,
    gestureId?: number,
  ): boolean => {
    const outcome = commitFlaShapeTweenHintDrag({
      session: flaShapeTweenHintGestureRef.current,
      source: flaShapeTweenHintDragSource,
      hintId,
      pose,
      location,
      ...(gestureId === undefined ? {} : { gestureId }),
    });
    if (outcome.status === 'stale') {
      flaShapeTweenHintGestureRef.current = null;
      setInteractionStatus('提示点或作者帧已切换，本次移动未写入。');
      return false;
    }
    flaShapeTweenHintGestureRef.current = null;
    if (outcome.status === 'failed') {
      setInteractionStatus(
        outcome.error instanceof Error ? outcome.error.message : '提示点移动失败。',
      );
      return false;
    }
    setInteractionStatus('提示点已移动。');
    return true;
  }, [flaShapeTweenHintDragSource]);
  useLayoutEffect(() => {
    if (!readAssemblyParts || !snapshot || !shot || positionAuthoringSession || flaGraphicEditScope) return;
    readAssemblyParts.current = (sourceSnapshot, address) => {
      if (sourceSnapshot !== snapshot || address.shotId !== shot.id || address.layerId !== selectedLayerId) return new Map();
      const displayed = evaluateEditorCanvasShot(snapshot.project, shot, timelineUi.currentTimeMs, undefined, dialogueSilence)
        .layers.find(({ id }) => id === address.layerId);
      return displayed ? resolveCharacterArmAssemblyParts(snapshot.project, address, displayed) : new Map();
    };
    return () => { readAssemblyParts.current = undefined; };
  }, [dialogueSilence, flaGraphicEditScope, positionAuthoringSession, readAssemblyParts, selectedLayerId, shot, snapshot, timelineUi.currentTimeMs]);

  const temporalCanvasModel = useMemo(
    () =>
      snapshot && shot && effectivePreviewProject && effectivePreviewShot
        ? buildEditorTemporalCanvasModel({
            playbackActive,
            cameraViewActive,
            dialogueSilence,
            currentTimeMs: effectivePreviewTimeMs,
            previousVisuals: previousTemporalVisuals,
            project: effectivePreviewProject,
            readyAssetIds: new Set(imageState.images.keys()),
            readyAssetSourceKeys: imageState.sourceKeys,
            readyResourceKeys: imageState.readyResourceKeys,
            missingAssetIds: imageState.missing,
            shot: effectivePreviewShot,
            positionDraft: !playbackActive && !cameraViewActive && positionAuthoringSnapshot
              ? {
                  layerId: positionAuthoringSnapshot.layerId,
                  position: positionAuthoringSnapshot.draft,
                }
              : undefined,
          })
        : null,
    [
      cameraViewActive,
      dialogueSilence,
      effectivePreviewProject,
      effectivePreviewShot,
      effectivePreviewTimeMs,
      imageState.images,
      imageState.missing,
      imageState.readyResourceKeys,
      imageState.sourceKeys,
      playbackActive,
      previousTemporalVisuals,
      positionAuthoringSnapshot,
      shot,
      snapshot,
      temporalContextKey,
    ],
  );
  useEffect(() => {
    if (!temporalCanvasModel) {
      temporalContinuityRef.current = createEditorTemporalContinuityState(
        temporalContextKey,
      );
      return;
    }
    temporalContinuityRef.current = commitEditorTemporalContinuityBucket(
      temporalContinuityRef.current,
      temporalContextKey,
      continuityMode,
      temporalCanvasModel.lastValidVisuals,
    );
  }, [continuityMode, temporalCanvasModel, temporalContextKey]);
  const stageModel = temporalCanvasModel?.stageModel ?? null;
  // #1479 G2: a pin drag is bound to this frame's authoring time, normalised
  // with the same rule the Layer service applies on commit.
  const pinWarpEditingTimeMs = shot
    ? resolvePinWarpAuthoringTimeMs(timelineUi.currentTimeMs, shot.durationMs)
    : null;
  // Author-level coverage masks are resolved once per frame; the same geometry
  // clips every target Layer and mirrors Preview/Export (#1454).
  const coverageMaskClips = useMemo<CoverageMaskClipMap>(() => {
    if (!stageModel) {
      return { clips: new Map(), unresolvedMaskLayerIds: new Set<string>(), emptyMaskLayerIds: new Set<string>(), issues: [] };
    }
    const imageSizes = new Map<string, { width: number; height: number }>();
    for (const [assetId, asset] of projectImageDimensions) {
      if (typeof asset.width === 'number' && typeof asset.height === 'number') {
        imageSizes.set(assetId, { width: asset.width, height: asset.height });
      }
    }
    return buildCoverageMaskClips(stageModel, displayCamera, imageSizes);
  }, [displayCamera, projectImageDimensions, stageModel]);
  const armVisualStatus = armAssembly && temporalCanvasModel?.visualStatusByLayer.get(armAssembly.target.layerId);
  // Continuity may display the previous pose while this frame's art loads.
  const waitingForArmVisual = armVisualStatus === 'previous-complete' || armVisualStatus === 'pending';
  const armVisualUnavailable = armVisualStatus === 'required-failed';

  function pickArmPart(layerId: string, partId: string | null): void {
    if (!armAssembly || waitingForArmVisual || armVisualUnavailable || layerId !== armAssembly.target.layerId || !partId) return;
    const index = armAssembly.chain.segments.findIndex(segment => !segment.partId);
    if (index >= 0) setAssembly?.(current => current === armAssembly
      ? updateArmAssemblyPart(current, index, partId) : current);
  }
  const currentReadyImages = useMemo(() => {
    if (!snapshot) return new Map<string, HTMLImageElement>();
    return new Map(
      [...imageState.images.entries()].filter(([assetId]) =>
        isCurrentCanvasAssetReady(snapshot.project, assetId, imageState),
      ),
    );
  }, [imageState, snapshot]);
  const isStageLayerVisualReady = useCallback(
    (stageLayer: NonNullable<typeof stageModel>['layers'][number]): boolean => {
      if (stageLayer.layer.source.kind === 'control') return true;
      if (!stageLayer.visual.parts.length) return false;
      const assetIds = visualAssetIds(stageLayer.visual, stageLayer.evaluated);
      const sourceKeys = temporalCanvasModel?.visualSourceKeysByLayer.get(
        stageLayer.layer.id,
      );
      if (sourceKeys && sourceKeys.size > 0) {
        return assetIds.every((assetId) => {
          const sourceKey = sourceKeys.get(assetId);
          return sourceKey
            ? imageState.readyResourceKeys.has(
                canvasImageResourceKey(assetId, sourceKey),
              )
            : Boolean(
                snapshot &&
                  isCurrentCanvasAssetReady(
                    snapshot.project,
                    assetId,
                    imageState,
                  ),
              );
        });
      }
      return Boolean(
        snapshot &&
          assetIds.every((assetId) =>
            isCurrentCanvasAssetReady(snapshot.project, assetId, imageState),
          ),
      );
    },
    [imageState, snapshot, temporalCanvasModel],
  );
  const directEditingEnabled =
    temporalCanvasModel?.directEditingEnabled ??
    timelineUi.currentTimeMs === 0;
  const temporalInspection =
    temporalCanvasModel?.temporalInspection ?? !directEditingEnabled;
  const rejectTemporalCanvasEdit = (animationLayer = false): string => {
    const message =
      animationLayer
        ? '动画基础变换仅能在当前可见且素材就绪的帧编辑。'
        : '时间轴预览中 · 回到 0:00 可调整图层';
    setInteractionStatus(message);
    return message;
  };
  const canCommitCanvasEdit = (
    stageLayer: NonNullable<typeof stageModel>['layers'][number],
  ): boolean => {
    const currentTimeMs = timelineUiStore.getSnapshot().currentTimeMs;
    if (playbackActive || activeScenePreview || activeLayoutPreview || selectedBoneId || cameraTool || pickingParent || stageLayer.evaluated.parentSpaceUnavailable) return false;
    const current = editorProjectStore.getSnapshot();
    if (!snapshot || !shot || !current || current.revision !== snapshot.revision ||
      editorProjectStore.getProjectInstanceId() !== projectInstanceId || shotStore.getCurrentShotId() !== shot.id ||
      selectionStore.getSelectedLayerId() !== stageLayer.layer.id) return false;
    if (stageLayer.layer.source.kind !== 'animation' && !isSupportedLayerMotionLayer(snapshot.project, shot, stageLayer.layer)) {
      return currentTimeMs === 0 && (!cameraViewActive ||
        (timelineUi.currentTimeMs === currentTimeMs && directEditingEnabledForStageLayer(stageLayer)));
    }
    const currentShot = current.project.shots.find(
      (candidate) => candidate.id === shot.id,
    );
    const currentLayer = currentShot?.layers.find(
      (candidate) => candidate.id === stageLayer.layer.id,
    );
    const evaluated = currentShot && current
      ? evaluateShotAtTime(currentShot, currentTimeMs, current.project).layers.find(
          (candidate) => candidate.id === stageLayer.layer.id,
        )
      : undefined;
    const currentFrameAssetId = stageLayer.visual.parts[0]?.assetId;
    return Boolean(
      currentLayer &&
        !currentLayer.locked &&
        (isSupportedLayerMotionLayer(current.project, currentShot, currentLayer)
          ? isLayerMotionTransformEditableAtTime(
              current.project,
              shot.id,
              stageLayer.layer.id,
              currentTimeMs,
            )
          : isAnimationBaseTransformEditableAtTime(
              current.project,
              shot.id,
              stageLayer.layer.id,
              currentTimeMs,
            )) &&
        evaluated?.visible &&
        (currentLayer.source.kind !== 'animation' || evaluated.assetId === currentFrameAssetId) &&
        stageLayer.render.visible &&
        isStageLayerVisualReady(stageLayer),
    );
  };
  const directEditingEnabledForStageLayer = (
    stageLayer: NonNullable<typeof stageModel>['layers'][number],
  ): boolean => {
    if (playbackActive || activeScenePreview || activeLayoutPreview || selectedBoneId || stageLayer.evaluated.parentSpaceUnavailable) return false;
    if (stageLayer.layer.source.kind !== 'animation' && !isSupportedLayerMotionLayer(snapshot?.project, shot, stageLayer.layer)) {
      if (!cameraViewActive) return directEditingEnabled;
      return timelineUi.currentTimeMs === 0 && !stageLayer.layer.locked &&
        !stageLayer.evaluated.characterAction && stageLayer.render.visible && isStageLayerVisualReady(stageLayer) &&
        !shot?.timelineEvents.some((event) => event.layerId === stageLayer.layer.id &&
          (event.type === 'move' || event.type === 'scale' || event.type === 'shake'));
    }
    const evaluated =
      temporalCanvasModel?.evaluatedShot.timeMs === timelineUi.currentTimeMs
        ? stageLayer.evaluated
        : shot && snapshot
          ? evaluateShotAtTime(
              shot,
              timelineUi.currentTimeMs,
              snapshot.project,
            ).layers.find((candidate) => candidate.id === stageLayer.layer.id)
          : undefined;
    return Boolean(
      snapshot &&
        shot &&
        evaluated?.visible &&
        (stageLayer.layer.source.kind !== 'animation' || evaluated.assetId === stageLayer.visual.parts[0]?.assetId) &&
        (isSupportedLayerMotionLayer(snapshot.project, shot, stageLayer.layer)
          ? isLayerMotionTransformEditableAtTime(
              snapshot.project,
              shot.id,
              stageLayer.layer.id,
              timelineUi.currentTimeMs,
            )
          : isAnimationBaseTransformEditableAtTime(
              snapshot.project,
              shot.id,
              stageLayer.layer.id,
              timelineUi.currentTimeMs,
            )) &&
        isStageLayerVisualReady(stageLayer),
    );
  };
  const activeCaptions = useMemo(() => resolveActiveSubtitleCaptions(
    snapshot?.project.subtitleStyles ?? [], subtitleCues, effectivePreviewTimeMs, captionShot ?? undefined, snapshot?.project.characters,
  ), [snapshot?.project.subtitleStyles, snapshot?.project.characters, subtitleCues, effectivePreviewTimeMs, captionShot]);
  const imageForAsset = (asset: {
    id: string;
  }): HTMLImageElement | undefined =>
    currentReadyImages.get(asset.id);
  const imageForStageLayer = (
    stageLayer: NonNullable<typeof stageModel>['layers'][number],
  ): HTMLImageElement | undefined => {
    const sourceKeys = temporalCanvasModel?.visualSourceKeysByLayer.get(
      stageLayer.layer.id,
    );
    const firstPart = stageLayer.visual.parts[0];
    const sourceKey = firstPart?.assetId
      ? sourceKeys?.get(firstPart.assetId)
      : undefined;
    if (!firstPart?.assetId || !sourceKey) return imageForAsset(stageLayer.asset);
    return imageState.imagesByResourceKey.get(
      canvasImageResourceKey(firstPart.assetId, sourceKey),
    );
  };
  const backgroundLayer =
    stageModel?.layers.find((layer) => layer.render.isBackground) ?? null;
  const backgroundAsset = backgroundLayer?.asset ?? null;
  const backgroundImage = backgroundLayer && isStageLayerVisualReady(backgroundLayer) && backgroundAsset
    ? imageForStageLayer(backgroundLayer)
    : undefined;
  const empty = Boolean(stageModel && stageModel.layers.length === 0);
  const incompleteVisualLayers = stageModel?.layers.filter(
    (stageLayer) => !isStageLayerVisualReady(stageLayer),
  ) ?? [];
  const backgroundUsesStructuredVisual = Boolean(
    backgroundLayer?.visual?.kind === 'fla-graphic' &&
      backgroundLayer.visual.flaGraphic?.structureFrame,
  );
  const backgroundVisualReady = backgroundLayer
    ? backgroundUsesStructuredVisual
      ? isStageLayerVisualReady(backgroundLayer)
      : Boolean(backgroundAsset && backgroundImage)
    : false;
  const missingBackground = Boolean(shot) && Boolean(
    backgroundLayer?.render.visible && !backgroundVisualReady &&
    (temporalCanvasModel?.visualStatusByLayer.get(backgroundLayer.layer.id) === 'required-failed' ||
      backgroundLayer.visual.resources.required.some(({ assetId }) => imageState.missing.has(assetId))),
  );
  const missingNonBackgroundVisual = incompleteVisualLayers.some(
    (stageLayer) => !stageLayer.render.isBackground,
  );
  const nonBackgroundStatuses = stageModel?.layers
    .filter(({ render }) => !render.isBackground)
    .map(({ layer }) =>
      temporalCanvasModel?.visualStatusByLayer.get(layer.id),
    )
    .filter((status): status is NonNullable<typeof status> => Boolean(status));
  const compositeCharacterStatuses = stageModel?.layers
    .filter(
      ({ render, visual }) =>
        !render.isBackground && visual.kind === 'composite-character',
    )
    .map(({ layer }) =>
      temporalCanvasModel?.visualStatusByLayer.get(layer.id),
    )
    .filter((status): status is NonNullable<typeof status> => Boolean(status));
  const failedRequiredVisualLayers = failedRequiredCanvasLayers(
    stageModel?.layers ?? [],
    imageState.missing,
  );
  const hasRequiredCharacterFailure =
    failedRequiredVisualLayers.some(
      ({ visual }) => visual.kind === 'composite-character',
    ) || (compositeCharacterStatuses?.includes('required-failed') ?? false);
  const hasRequiredVisualFailure =
    failedRequiredVisualLayers.length > 0 || hasRequiredCharacterFailure;
  const hasExpressionOriginalFallback =
    nonBackgroundStatuses?.includes('expression-original-fallback') ?? false;
  const hasMouthVisualDegradation = compositeCharacterStatuses?.some(
    (status) =>
      status === 'mouth-expression-fallback' ||
      status === 'mouth-fallback-pending',
  ) ?? false;
  const hasMouthExpressionFallback = compositeCharacterStatuses?.some(
    (status) => status === 'mouth-expression-fallback',
  ) ?? false;
  const hasPendingVisual = nonBackgroundStatuses?.some(
    (status) => status === 'pending' || status === 'previous-complete',
  ) ?? false;
  const hasNonBackgroundVisualIssue =
    missingNonBackgroundVisual ||
    hasRequiredVisualFailure ||
    hasExpressionOriginalFallback ||
    hasMouthVisualDegradation ||
    hasPendingVisual;
  const routineVisualPending =
    !missingBackground &&
    hasNonBackgroundVisualIssue &&
    !hasRequiredVisualFailure &&
    !hasExpressionOriginalFallback &&
    !hasMouthVisualDegradation;
  const pendingFeedbackKey = `${temporalContextKey}:${snapshot?.revision}:${timelineUi.currentTimeMs}`;
  const [visiblePendingKey, setVisiblePendingKey] = useState<string | null>(null);
  useLayoutEffect(() => {
    setVisiblePendingKey(null);
    if (!routineVisualPending) return undefined;
    return scheduleCanvasPendingFeedback(() => {
      setVisiblePendingKey(pendingFeedbackKey);
    });
  }, [pendingFeedbackKey, routineVisualPending]);
  const showRoutineVisualPending =
    routineVisualPending && visiblePendingKey === pendingFeedbackKey;
  const selectedStageLayer =
    stageModel?.layers.find(
      ({ layer }) => layer.id === selectedLayerId,
    ) ?? null;
  const selectedArmLayerSource = selectedStageLayer?.layer.source;
  const selectedBoneCharacter =
    snapshot && selectedArmLayerSource?.kind === 'character'
      ? snapshot.project.characters.find(
          (candidate) => candidate.id === selectedArmLayerSource.characterId,
        )
      : undefined;
  const editableBoneCharacter =
    selectedBoneCharacter?.mode === 'adaptive-parts'
      ? selectedStageLayer?.layer.characterAppearance?.rig && selectedStageLayer.layer.characterAppearance.rig.supplementVisibility
        ? resolveEffectiveRig(selectedBoneCharacter, selectedStageLayer.layer) : selectedBoneCharacter
      : undefined;
  let availableArmChains: readonly CharacterArmChainEntry[] = [];
  if (snapshot && selectedArmLayerSource?.kind === 'character') {
    const character = snapshot.project.characters.find(({ id }) => id === selectedArmLayerSource.characterId);
    if (character?.mode === 'adaptive-parts') availableArmChains = resolveCharacterArmChains(character);
  }
  const selectedArmChain = availableArmChains.find(({ id }) => id === armChainId);
  const scopedArmChain = selectedArmChain ?? availableArmChains[0];
  const scopedArmTool = useCharacterArmTool({
    projectInstanceId, shotId: currentShotId ?? '', layerId: selectedLayerId ?? '', chainId: scopedArmChain?.id,
  });
  const activeStaticArray = !playbackActive && !armAssembly &&
    staticArrayDraft?.projectInstanceId === projectInstanceId && staticArrayDraft?.revision === snapshot?.revision &&
    staticArrayDraft?.shotId === currentShotId && shot?.layers.some(({ id }) => id === staticArrayDraft?.layerId)
    ? staticArrayDraft : null;
  const arrayStageLayer = activeStaticArray
    ? stageModel?.layers.find(({ layer }) => layer.id === activeStaticArray.layerId) : undefined;
  const arrayProjection = arrayStageLayer
    ? resolveLayerCameraTransform(arrayStageLayer.evaluated, displayCamera, stageWidth, stageHeight)
    : null;
  const activeCurveMotion = !playbackActive && !armAssembly && curveMotionDraft?.projectInstanceId === projectInstanceId &&
    curveMotionDraft?.revision === snapshot?.revision && curveMotionDraft?.shotId === currentShotId &&
    shot?.layers.some(({ id }) => id === curveMotionDraft?.layerId) ? curveMotionDraft : null;
  const curveStageLayer = activeCurveMotion
    ? stageModel?.layers.find(({ layer }) => layer.id === activeCurveMotion.layerId) : undefined;
  const curveMotionProjection = curveStageLayer
    ? resolveLayerCameraTransform(curveStageLayer.evaluated, displayCamera, stageWidth, stageHeight) : null;
  const selectedLayerProjection = selectedStageLayer
    ? resolveLayerCameraTransform(selectedStageLayer.evaluated, displayCamera, stageWidth, stageHeight)
    : null;
  const characterInstanceToolAvailable = !activeCharacterActionPreview && !playbackActive && !rigToolsSuspended && !cameraTool && !displayCamera &&
    !armAssembly && !pickingParent && !flaGraphicEditActive && !positionAuthoringSession &&
    !activeScenePreview && !activeLayoutPreview && !activeDepthPreview;
  const activeCharacterInstanceScope = characterInstanceToolAvailable ? characterInstanceScope : null;
  // Stage-space drops may decode images asynchronously. A tool/playback change
  // invalidates that edit even if the same instance is later visible again.
  const instanceDropSession = useMemo(() => ({}), [activeCharacterInstanceScope]);
  const latestInstanceDropSession = useRef<object | null>(instanceDropSession);
  useLayoutEffect(() => {
    latestInstanceDropSession.current = instanceDropSession;
    return () => { latestInstanceDropSession.current = null; };
  }, [instanceDropSession]);
  const canPickParent = shot && selectedStageLayer && !selectedStageLayer.layer.locked &&
    shot.backgroundLayerId !== selectedLayerId && !cameraViewActive && !cameraTool && !armAssembly &&
    !flaGraphicEditActive && !activeCharacterInstanceScope && validLayerParentTargets(shot, selectedStageLayer.layer.id).length > 0;
  const motionContextKey = JSON.stringify([projectInstanceId, snapshot?.revision, currentShotId, selectedLayerId, selectedCharacterNodeId, selectedCharacterActionTarget === undefined ? false : selectedCharacterActionTarget, Boolean(activeCharacterInstanceScope), characterInstanceSelection?.ids, timelineUi.currentTimeMs, timelineUi.characterMotionAutoKey]);
  const groupPartDragSelection = characterInstanceSelection?.kind === 'part' && characterInstanceSelection.ids.length > 1
    ? characterInstanceSelection : null;
  const scopedBatchPartCanvasIssue = snapshot && shot && selectedStageLayer && activeCharacterInstanceScope && groupPartDragSelection
    ? characterPartGroupPointerIssue(snapshot.project, {
        shotId: shot.id, layerId: activeCharacterInstanceScope.layerId, selection: groupPartDragSelection,
        timeMs: timelineUi.currentTimeMs, autoKey: timelineUi.characterMotionAutoKey,
      }, selectedStageLayer.layer, selectedStageLayer.evaluated)
    : null;
  const motionCanvasForLayer = (
    motionLayer: Layer, view: CharacterView | null, evaluated: EvaluatedLayer,
  ): CharacterMotionCanvas | undefined => {
    if (playbackActive || activeScenePreview || activeLayoutPreview || selectedBoneId || !snapshot || !shot || !view?.nodes.some(isCharacterNodeMotionEditable) || positionAuthoringSession) {
      return undefined;
    }
    const adaptiveParts = view.nodes.some((node) => node.role === 'part');
    const scopedPartEdit = activeCharacterInstanceScope?.layerId === motionLayer.id;
    const keyedActor = scopedPartEdit && timelineUi.characterMotionAutoKey
      ? snapshot.project.characters.find(character => character.id === view.characterId) : undefined;
    if (scopedPartEdit && characterInstanceTool === 'bones') return undefined;
    const activeParts = scopedPartEdit && characterInstanceSelection?.kind === 'part' ? characterInstanceSelection : null;
    if (adaptiveParts && !scopedPartEdit && armAssembly?.target.layerId !== motionLayer.id) return undefined;
    const selectedOnLayer = selectedLayerId === motionLayer.id;
    const activeNode = selectedOnLayer
      ? view.nodes.find((node) => node.id === selectedCharacterNodeId)
      : undefined;
    const activeTargetId =
      activeNode?.motion === 'character-clip-v1'
        ? activeNode.partId
        : activeNode?.motion === 'character-clip-v3'
          ? activeNode.id
          : null;
    const nodeForTarget = (targetId: string) =>
      view.nodes.find((node) =>
        node.motion === 'character-clip-v1' ? node.partId === targetId : node.id === targetId,
      );
    // Resolve one mechanical pose per instance; the alignment for replacement
    // pixels must not move this pivot or cause a second Part/Bone solve.
    const clip = adaptiveParts ? createCharacterPartAnimationClip(snapshot.project, shot.id, motionLayer.id) : undefined;
    const posedPartTargets = adaptiveParts ? resolveLayerAttachmentTargets(snapshot.project, motionLayer, evaluated) : [];
    return {
      selectedPartId: selectedOnLayer && !armAssembly ? selectedMotionPartId : null,
      selectedTargetId: armAssembly ? null : activeTargetId,
      selectedPartIds: activeParts?.ids,
      contextKey: motionContextKey,
      enabled: !armAssembly && !motionLayer.locked && isValidFrameTime(timelineUi.currentTimeMs),
      capabilities: (targetId) => {
        const base = nodeForTarget(targetId)?.capabilities;
        if (base && keyedActor?.mode === 'adaptive-parts' && isIndependentMouthPart(keyedActor, targetId)) {
          return { ...base, position: false, rotation: false, uniformScale: false };
        }
        return base ? activeParts && activeParts.ids.length > 1
          ? { ...base, position: base.position && !scopedBatchPartCanvasIssue, rotation: false, uniformScale: false } : base
          : { position: false, rotation: false, uniformScale: false };
      },
      scaleBounds: (targetId) => {
        const node = nodeForTarget(targetId);
        if (node?.motion === 'character-clip-v3') {
          return characterNodeMotionScaleBounds(snapshot.project, {
            shotId: shot.id,
            layerId: motionLayer.id,
            nodeId: node.id,
            autoKey: timelineUi.characterMotionAutoKey,
          });
        }
        return { min: CHARACTER_PART_MIN_SCALE, max: CHARACTER_PART_MAX_SCALE };
      },
      pivot: (targetId) => {
        const node = nodeForTarget(targetId);
        if (node?.motion === 'character-clip-v3') {
          const pose = evaluateCompositeFacePoseAtTime(
            snapshot.project,
            motionLayer,
            timelineUi.currentTimeMs,
          );
          return pose ? { x: pose.offsetX, y: pose.offsetY } : { x: 0, y: 0 };
        }
        const basis = clip?.adaptiveBasis.parts.find((entry) => entry.target.partId === targetId);
        const matrix = posedPartTargets.find(({ target }) => target.kind === 'character-part' &&
          target.partId === targetId)?.transform;
        if (!basis || !matrix) return { x: 0, y: 0 };
        return {
          x: matrix.a * basis.pivot.x + matrix.c * basis.pivot.y + matrix.tx,
          y: matrix.b * basis.pivot.x + matrix.d * basis.pivot.y + matrix.ty,
        };
      },
      select: (targetId, modifiers) => {
        const node = nodeForTarget(targetId);
        if (armAssembly?.target.layerId === motionLayer.id) {
          if (node?.motion === 'character-clip-v1') pickArmPart(motionLayer.id, node.partId);
          return;
        }
        if (scopedPartEdit && node?.motion === 'character-clip-v1') {
          selectionStore.selectCharacterInstanceItem('part', node.partId, modifiers);
        } else if (node?.motion === 'character-clip-v3') {
          selectionStore.select(motionLayer.id);
          selectionStore.selectCharacterNode(node.id);
        } else {
          selectionStore.select(motionLayer.id);
          selectionStore.selectCharacterPart(targetId);
        }
        timelineUiStore.revealCharacterMotionPart();
        onCharacterPartSelected?.();
      },
      error: setMotionError,
      ...(scopedPartEdit && activeCharacterInstanceScope && setPropertyPreview ? {
        preview: (partId: string, project: Project | null) => {
          if (!project) {
            const previous = ownedPartPreview.current;
            if (previous?.characterPartScope?.instanceEdit === activeCharacterInstanceScope &&
                previous.characterPartScope.partId === partId &&
                previous.characterPartScope.autoKey === timelineUi.characterMotionAutoKey &&
                previous.revision === snapshot.revision && previous.timeMs === timelineUi.currentTimeMs) {
              ownedPartPreview.current = null;
              setPropertyPreview(current => current === previous ? null : current);
            }
            return;
          }
          const candidate: CanvasPropertyPreview = {
            project, instance: projectInstanceId, revision: snapshot.revision,
            shotId: shot.id, layerId: motionLayer.id, timeMs: timelineUi.currentTimeMs,
            characterPartScope: {
              instanceEdit: activeCharacterInstanceScope, partId, autoKey: timelineUi.characterMotionAutoKey,
              ...(activeParts && activeParts.ids.length > 1 ? { selection: activeParts } : {}),
            },
          };
          ownedPartPreview.current = candidate;
          setPropertyPreview(candidate);
        },
      } : {}),
      begin: (targetId) => {
        setMotionError('');
        const node = nodeForTarget(targetId);
        if (activeParts && activeParts.ids.length > 1 && activeCharacterInstanceScope) {
          if (scopedBatchPartCanvasIssue) throw new Error(scopedBatchPartCanvasIssue);
          if (timelineUi.characterMotionAutoKey && selectedPartActionTarget(motionLayer.id) !== undefined) {
            throw new Error('已指定动作段或基础轨，请逐个编辑部件。');
          }
          const selectedAction = selectedPartActionTarget(motionLayer.id);
          const selected = activeParts;
          const scope = activeCharacterInstanceScope;
          const address = {
            shotId: shot.id, layerId: motionLayer.id, selection: selected,
            timeMs: timelineUi.currentTimeMs, autoKey: timelineUi.characterMotionAutoKey,
          };
          const primary = new CharacterMotionGesture(editorProjectStore, {
            ...address, partId: targetId, editScope: 'instance',
          }, () => true).values;
          const isCurrent = () => editorProjectStore.getEditingSnapshot() === snapshot &&
            editorProjectStore.getProjectInstanceId() === projectInstanceId &&
            selectionStore.getCharacterInstanceEditScope() === scope &&
            selectionStore.getCharacterInstanceSelection() === selected &&
            selectedPartActionTarget(motionLayer.id) === selectedAction &&
            latestInstanceDropSession.current === instanceDropSession &&
            shotStore.getCurrentShotId() === address.shotId &&
            timelineUiStore.getSnapshot().currentTimeMs === address.timeMs &&
            timelineUiStore.getSnapshot().characterMotionAutoKey === address.autoKey;
          const preview = (changes: Partial<typeof primary>) => {
            if (!isCurrent()) throw new Error('工程、镜头、部件或时间已变化，操作已取消。');
            return applyCharacterInstanceBatchMove(snapshot.project, address,
              (changes['transform.offsetX'] ?? primary['transform.offsetX']) - primary['transform.offsetX'],
              (changes['transform.offsetY'] ?? primary['transform.offsetY']) - primary['transform.offsetY']);
          };
          return {
            values: primary,
            preview,
            commit: (changes) => {
              const candidate = preview(changes);
              if (candidate !== snapshot.project) editorProjectStore.updateProject(candidate, '一起移动实例部件');
            },
          };
        }
        if (node?.motion === 'character-clip-v3') {
          const nodeId = node.id;
          return new CharacterMotionGesture(
            editorProjectStore,
            {
              shotId: shot.id,
              layerId: motionLayer.id,
              nodeId,
              timeMs: timelineUi.currentTimeMs,
              autoKey: timelineUi.characterMotionAutoKey,
            },
            () =>
              shotStore.getCurrentShotId() === shot.id &&
              selectionStore.getSelectedLayerId() === motionLayer.id &&
              selectionStore.getSelectedCharacterNodeId() === nodeId &&
              timelineUiStore.getSnapshot().currentTimeMs === timelineUi.currentTimeMs &&
              timelineUiStore.getSnapshot().characterMotionAutoKey === timelineUi.characterMotionAutoKey,
          );
        }
        return new CharacterMotionGesture(
          editorProjectStore,
          {
            shotId: shot.id,
            layerId: motionLayer.id,
            partId: targetId,
            editScope: scopedPartEdit ? 'instance' : 'definition',
            timeMs: timelineUi.currentTimeMs,
            autoKey: timelineUi.characterMotionAutoKey,
          },
          () =>
            shotStore.getCurrentShotId() === shot.id &&
            selectionStore.getSelectedLayerId() === motionLayer.id &&
            (!scopedPartEdit || (selectionStore.getCharacterInstanceEditScope() === activeCharacterInstanceScope &&
              latestInstanceDropSession.current === instanceDropSession)) &&
            selectionStore.getSelectedCharacterPartId() === targetId &&
            timelineUiStore.getSnapshot().currentTimeMs === timelineUi.currentTimeMs &&
            timelineUiStore.getSnapshot().characterMotionAutoKey === timelineUi.characterMotionAutoKey,
        );
      },
    };
  };
  const selectedStructuredNodeReady = Boolean(
    selectedFlaGraphicTarget &&
      selectedFlaGraphicNode &&
      flaGraphicNodeHasReadyVisual(
        selectedFlaGraphicNode,
        currentReadyImages,
        projectImageDimensions,
        selectedFlaGraphicTarget.animation.structure,
      ),
  );
  const selectedStructuredAuthoringState =
    flaGraphicEditActive &&
    flaGraphicEditMode === 'definition' &&
    selectedFlaGraphicTarget &&
    selectedFlaGraphicNodePath
      ? resolveFlaGraphicInternalAuthoringState({
          structure: selectedFlaGraphicTarget.animation.structure,
          frameOrdinal: selectedFlaGraphicTarget.frameOrdinal,
          nodePath: selectedFlaGraphicNodePath,
          internalTimeMs: sharedInternalTimeMs ?? 0,
          timelineAuthoringActive: sharedTimelineAuthoringActive,
        })
      : null;
  const selectedStructuredNodeCanTransform = Boolean(
    selectedStructuredNodeReady &&
      selectedStageLayer?.layer.locked === false &&
      selectedFlaGraphicNode &&
      flaGraphicNodeCanTransform(selectedFlaGraphicNode) &&
      (!sharedTimelineAuthoringActive ||
        Boolean(selectedStructuredAuthoringState?.canEditTransform)),
  );
  const structuredTransformerVisible = Boolean(
    flaGraphicEditActive &&
      selectedStructuredNodeCanTransform &&
      !flaShapeVertexEditActive &&
      !flaShapeTweenHintEditActive,
  );
  const layerTransformerVisible = !activeCharacterInstanceScope && !characterNodeSelected && !flaGraphicEditActive && isTransformerOverlayVisible({
    selected: Boolean(
      selectedStageLayer &&
        selectedStageLayer.render.visible &&
        directEditingEnabledForStageLayer(selectedStageLayer),
    ),
    isBackground: selectedStageLayer?.render.isBackground ?? false,
    locked: selectedStageLayer?.layer.locked ?? false,
    imageReady: selectedStageLayer
      ? isStageLayerVisualReady(selectedStageLayer)
      : false,
  });
  // The generic Transformer sits above content. Its edge/corner anchors would
  // otherwise cover the bitmap's six Pin Warp handles at those same positions.
  const pinWarpToolActive = Boolean(pinWarpEditActive && !playbackActive && !rigToolsSuspended &&
    (selectedStageLayer?.layer.source.kind === 'asset' || selectedStageLayer?.visual?.kind === 'fla-graphic') && selectedStageLayer.render.visible &&
    !selectedStageLayer.render.isBackground && isStageLayerVisualReady(selectedStageLayer) &&
    (selectedStageLayer.visual?.kind === 'fla-graphic' || imageForStageLayer(selectedStageLayer)) &&
    resolvePinWarpMesh(selectedStageLayer.evaluated, selectedStageLayer.visual, { isBackground: false }) &&
    selectedStageLayer.evaluated.pinWarp?.status === 'valid' && !selectedStageLayer.layer.locked &&
    !displayCamera && !cameraTool && !pickingParent && !armAssembly && !selectedBoneId &&
    !activeCurveMotion && !activeEffects && !activeDepthPreview && !activeCameraCurveDraft && !activeCurveDraft &&
    !positionAuthoringSession && !flaGraphicEditActive &&
    !activeScenePreview && !activeLayoutPreview);
  const timelineScrubbing = timelineUi.scrubbing;
  const transformerVisible = !pinWarpToolActive && !playbackActive && !timelineScrubbing && !armAssembly && !activeCurveMotion && !activeStaticArray && !selectedBoneId && (structuredTransformerVisible || layerTransformerVisible);
  const selectionGeometryTarget = !activeCharacterInstanceScope && !pinWarpToolActive && !armAssembly && !cameraTool && !pickingParent && !flaGraphicEditActive &&
    !playbackActive && !timelineScrubbing && !selectedBoneId && !activeScenePreview && !activeLayoutPreview &&
    !characterNodeSelected && !activeCurveMotion && !activeStaticArray && selectedStageLayer?.render.visible &&
    !selectedStageLayer.render.isBackground && isStageLayerVisualReady(selectedStageLayer)
    ? selectedStageLayer.layer.id : null;
  const gestureContext = JSON.stringify([projectInstanceId, currentShotId, selectedLayerId, selectedCharacterNodeId, selectedBoneId, pinWarpToolActive, snapshot?.revision, timelineUi.currentTimeMs, playbackActive, cameraTool, cameraViewActive, pickingParent, armAssembly !== null, Boolean(activeScenePreview), Boolean(activeLayoutPreview)]);
  const [selectionManipulating, setSelectionManipulating] = useState(false);
  // #1490: direct Bone posing is an editor-only overlay; it never enters the
  // Stage render model, Preview/Export, effects caches or the output path.
  const scopedArmAdjustment = scopedArmChain?.chain.segments.some(({ partId }) =>
    Boolean(selectedStageLayer?.layer.characterPartOverrides?.[partId]?.adjustment));
  const scopedArmUnavailable = !timelineUi.characterMotionAutoKey ? '骨链 IK 需要开启自动关键帧'
    : selectedStageLayer?.evaluated.parentSpace ? '具有图层父级的角色暂不支持此骨链 IK'
    : scopedArmAdjustment ? '骨链部件已有实例基础偏移，请用部件或骨骼工具调整当前位置'
    : '';
  const toggleScopedArm = () => {
    if (!snapshot || !shot || !selectedLayerId || !scopedArmChain || scopedArmUnavailable) return;
    try {
      if (!scopedArmTool.active) characterArmTipOnStage(snapshot.project, {
        shotId: shot.id, layerId: selectedLayerId, timeMs: resolveTimelineFrameTime(timelineUi.currentTimeMs, shot.durationMs),
      }, scopedArmChain.id);
      scopedArmTool.toggle();
    } catch (error) {
      setInteractionStatus(error instanceof Error ? error.message : '当前角色无法启用骨链 IK。');
    }
  };
  const characterBonePoseVisible = Boolean(
    !playbackActive &&
    !rigToolsSuspended &&
    (!characterInstanceScope || Boolean(activeCharacterInstanceScope)) &&
    snapshot &&
      shot &&
      selectedLayerId &&
      (selectedBoneId || (activeCharacterInstanceScope && characterInstanceTool === 'bones')) &&
      editableBoneCharacter &&
      selectedStageLayer &&
      selectedStageLayer.layer.source.kind === 'character' &&
      !selectedStageLayer.layer.locked &&
      !armAssembly &&
      !cameraTool &&
      !pickingParent &&
      !activeScenePreview &&
      !activeLayoutPreview &&
      !activeDepthPreview &&
      !activeCameraCurveDraft &&
      !activeCurveDraft &&
      !activeEffects &&
      !activeCurveMotion &&
      !flaGraphicEditActive &&
      (editableBoneCharacter.bones?.length ?? 0) > 0 &&
      (!selectedStageLayer.layer.shotMotion?.adaptiveBasis ||
        Boolean(selectedStageLayer.evaluated.characterBonePose?.length)),
  );
  const setCharacterBonePreviewProject = (project: Project | null): void => {
    if (
      !project ||
      projectInstanceId === null ||
      !snapshot ||
      !shot ||
      !selectedLayerId
    ) {
      setCharacterBonePreview(null);
      return;
    }
    setCharacterBonePreview({
      project,
      projectInstanceId,
      projectId: snapshot.project.id,
      projectRoot: snapshot.projectRoot,
      revision: snapshot.revision,
      shotId: shot.id,
      layerId: selectedLayerId,
    });
  };
  // A preview must never outlive the overlay that owns it (for example when
  // the selection or the active tool changes mid-gesture).
  useLayoutEffect(() => {
    if (!characterBonePoseVisible && characterBonePreview) {
      setCharacterBonePreview(null);
    }
  }, [characterBonePoseVisible, characterBonePreview]);
  const selectBoneForPose = (boneId: string, modifiers?: { toggle?: boolean; extend?: boolean }): void => {
    try {
      if (activeCharacterInstanceScope) selectionStore.selectCharacterInstanceItem('bone', boneId, modifiers);
      else selectionStore.selectBone(boneId);
    } catch (error) {
      setInteractionStatus(
        error instanceof Error ? error.message : '无法选择骨骼。',
      );
    }
  };
  const backgroundSelected =
    Boolean(backgroundLayer && selectedLayerId === backgroundLayer.render.id);
  useEffect(() => {
    if (!characterInstanceScope) return;
    const escape = (event: KeyboardEvent) => {
      // The active Part/NumericField gesture gets first refusal in capture.
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat ||
          isImeComposingEvent(event) || hasVisibleModal() || isEditableKeyboardTarget(event.target) ||
          isMenuOrModalKeyboardTarget(event.target)) return;
      if (flaGraphicEditActive && selectedFlaGraphicTarget?.partOccurrence) {
        if (flaGraphicGestureSessionRef.current) {
          flaGraphicGestureSessionRef.current = null;
          abortFlaStructureNodeTransformGesture(flaGraphicGestureStateKeyRef.current,
            () => flaGraphicEditTransformerRef.current?.stopTransform());
          setFlaGraphicEditDrafts((current) => clearFlaGraphicEditTargetDrafts(current, selectedFlaGraphicTarget.key));
        } else exitOrPopFlaGraphicScope();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (selectionStore.exitCharacterInstanceEdit()) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [characterInstanceScope, exitOrPopFlaGraphicScope, flaGraphicEditActive, selectedFlaGraphicTarget]);

  const clearCanvasSelection = () => {
    if (armAssembly) return;
    if (activeScenePreview) return;
    stagePickCycleRef.current = null;
    if (activeCharacterInstanceScope) selectionStore.selectCharacterPart(null);
    else selectionStore.clear();
  };

  const enterCharacterInstance = (layerId: string, partId: string | null) => {
    if (!characterInstanceToolAvailable || !selectionStore.enterCharacterInstanceEdit(layerId)) return;
    if (partId) {
      selectionStore.selectCharacterPart(partId);
      onCharacterPartSelected?.();
    }
  };

  const replaceCanvasPart = async (payload: AssetDropPayload, partId: string) => {
    if (!snapshot || !activeCharacterInstanceScope) return;
    const reportDropError = (message: string) => {
      setMotionError(message);
      setInteractionStatus(message);
    };
    if (payload.type !== 'asset-image' && payload.type !== 'animation') {
      reportDropError('只能给部件换图片或 Graphic。');
      return;
    }
    const asset = payload.type === 'asset-image'
      ? snapshot.project.assets.find((entry) => entry.id === payload.assetId) : undefined;
    const source = payload.type === 'animation'
      ? { kind: 'fla-graphic' as const, animationId: payload.animationId }
      : asset?.kind === 'image' ? characterPartInstanceImageSource(asset) : null;
    if (!source) {
      reportDropError('找不到可替换的图片。');
      return;
    }
    selectionStore.selectCharacterPart(partId);
    onCharacterPartSelected?.();
    const target = captureCharacterPartInstanceEditTarget(partId);
    if (!target) return;
    const targetInstance = editorProjectStore.getProjectInstanceId();
    const targetShot = shotStore.getCurrentShotId();
    const isCurrent = () => latestInstanceDropSession.current === instanceDropSession &&
      editorProjectStore.getProjectInstanceId() === targetInstance &&
      shotStore.getCurrentShotId() === targetShot;
    reportDropError('');
    try {
      await replaceCharacterPartInstanceSource({ target, source, isCurrent });
    } catch (error) {
      if (!isCurrent()) return;
      if (error instanceof CharacterPartRigidFallbackRequired) {
        const confirmed = await requestConfirm({
          title: '替换角色部件',
          description: `${error.message} 要继续吗？`,
          confirmLabel: '继续替换',
          danger: true,
        });
        if (confirmed && isCurrent()) {
          try {
            await replaceCharacterPartInstanceSource({ target, source, allowRigidFallback: true, isCurrent });
          } catch (retryError) {
            reportDropError(retryError instanceof Error ? retryError.message : '无法替换部件。');
          }
        }
        return;
      }
      reportDropError(error instanceof Error ? error.message : '无法替换部件。');
    }
  };
  const selectedWardrobeSource = activeCharacterInstanceScope && selectedMotionPartId
    ? selectedStageLayer?.layer.characterPartOverrides?.[selectedMotionPartId]?.visual?.source
    : undefined;
  const selectedWardrobePart = selectedWardrobeSource?.kind === 'fla-graphic'
    ? selectedStageLayer?.visual.parts.find(({ source }) => source.kind === 'adaptive-part-fla-graphic' &&
      source.characterPartId === selectedMotionPartId)
    : undefined;
  const wardrobeIssue = selectedWardrobeSource?.kind === 'image' && imageState.missing.has(selectedWardrobeSource.assetId)
    ? '部件替换素材缺失，已显示基础素材。'
    : selectedWardrobePart?.flaGraphic?.resourceAssetIds.some((id) => imageState.missing.has(id))
      ? '这个部件的 Graphic 有素材缺失，可能无法完整显示。'
      : '';
  const backgroundListening =
    backgroundSelected && backgroundLayer?.layer.locked === false;

  const creativeWorkbench = useActionWorkbench();
  const creativePick = !playbackActive && !objectToolbarSuspended && !displayCamera ? creativeWorkbench?.stagePick : null;
  const canReview = Boolean(editContextKey && !compositionStage && !playbackActive && !objectToolbarSuspended &&
    !cameraTool && !creativePick && !activeScenePreview && !activeCharacterInstanceScope &&
    !pickingParent && !flaGraphicEditActive && !armAssembly && !pinWarpToolActive);
  const reviewOpen = canReview && reviewScope === editContextKey;
  const stagePickContextKey = JSON.stringify([
    projectInstanceId,
    snapshot?.project.id ?? '',
    snapshot?.revision ?? -1,
    shot?.id ?? '',
    timelineUi.currentTimeMs,
    cameraViewActive,
    snapshot?.project.activeEditorialSequenceId ?? '',
  ]);
  useLayoutEffect(() => {
    stagePickCycleRef.current = null;
  }, [stagePickContextKey]);
  const visibleHits = (point: { x: number; y: number }) => {
    if (!stageModel || hasOcclusionSplits || hasVisiblePlaceholderCharacter ||
        activeScenePreview || activeLayoutPreview || pinWarpToolActive || activeDirectPropertyPreview) return null;
    return visibleStageHits(sortedStageLayers, point, { camera: displayCamera, width: stageWidth, height: stageHeight }, (part, uv) => visiblePixel(
      canvasImageForSource(part.assetId!, temporalCanvasModel?.visualSourceKeysByLayer.get(part.ownerLayerId)?.get(part.assetId!),
        currentReadyImages, imageState.imagesByResourceKey), uv));
  };
  const stageHitLayerStack = (point: { x: number; y: number }, hits = visibleHits(point)): string[] => {
    if (hits) return hits.map(hit => hit.layerId);
    const rawHits = konvaStageRef.current?.getAllIntersections(point) ?? [];
    const seen = new Set<string>();
    const foreground: string[] = [];
    const backgrounds: string[] = [];
    for (let index = rawHits.length - 1; index >= 0; index -= 1) {
      const visual = rawHits[index]?.findAncestor('.selectable-canvas-layer', true)?.id();
      if (!visual?.startsWith('canvas-layer-')) continue;
      const id = visual.slice('canvas-layer-'.length);
      if (seen.has(id)) continue;
      seen.add(id);
      if (id === shot?.backgroundLayerId) backgrounds.push(id);
      else foreground.push(id);
    }
    if (snapshot && shot) {
      try {
        const domainStack = resolveStagePickStack({
          project: snapshot.project,
          shotId: shot.id,
          timeMs: timelineUi.currentTimeMs,
          point,
          throughCamera: cameraViewActive,
        });
        const domainIds = domainStack.items.map((item) => item.layerId);
        // Merge domain-resolved hits (including missing-asset or transparent occluded props)
        // without losing Konva's pixel-accurate order for already-hit layers.
        const merged = [...foreground];
        for (const id of domainIds) {
          if (!merged.includes(id)) merged.push(id);
        }
        if (merged.length > 0) return merged;
      } catch {
        // Fall through to Konva hits when domain evaluation cannot resolve this frame.
      }
    }
    return foreground.length > 0 ? foreground : backgrounds;
  };
  const stageHitLayerId = (point: { x: number; y: number }): string | undefined =>
    stageHitLayerStack(point)[0];
  const describePickedStatus = (targetLayerId: string, stackIds: readonly string[], prefix: string): string => {
    if (!snapshot || !shot) return prefix;
    try {
      const info = describeStageLayerTarget({
        project: snapshot.project,
        shotId: shot.id,
        layerId: targetLayerId,
        timeMs: timelineUi.currentTimeMs,
        throughCamera: cameraViewActive,
      }).description;
      const index = stackIds.indexOf(targetLayerId);
      const label = index >= 0 && stackIds.length > 1
        ? `第 ${index + 1}/${stackIds.length} 层：${info.name}`
        : info.name;
      if (info.editable) return `${prefix}${label}。`;
      const alternatives = info.editableAlternatives
        .filter((alt) => stackIds.includes(alt.layerId) || alt.relation === 'parent')
        .slice(0, 3)
        .map((alt) => alt.name);
      const altText = alternatives.length > 0 ? `，可改：${alternatives.join('、')}` : '';
      return `${label}（${formatStagePickBlockedLabel(info.blockedReasons)}${altText}）。`;
    } catch {
      return prefix;
    }
  };
  const selectionLocation = snapshot && shot && selectedLayerIds.length > 1 && !activeScenePreview
    ? stagePickSelectionLocation(snapshot.project, shot.id, timelineUi.currentTimeMs) : null;
  const selectionSequence = snapshot?.project.editorialSequences?.find(row => row.id === selectionLocation?.represented?.sequenceId);
  const selectionOccurrenceIndex = selectionSequence?.occurrences.findIndex(row => row.id === selectionLocation?.represented?.occurrenceId) ?? -1;
  const selectionLocationLabel = !selectionLocation ? undefined : selectionLocation.occurrenceStatus === 'ambiguous'
    ? '重复出场 · 仅源图层' : selectionSequence && selectionOccurrenceIndex >= 0
      ? `${selectionSequence.name} · 出场 ${selectionOccurrenceIndex + 1}` : '仅源图层';
  const suppressDebugSerialization = (playbackActive || timelineScrubbing) && !hasPreviewDiagnostics();
  const lastLayerJsonRef = useRef('[]');
  const layerJson = useMemo(() => {
    if (suppressDebugSerialization) return lastLayerJsonRef.current;
    const next = JSON.stringify(shot?.layers ?? []);
    lastLayerJsonRef.current = next;
    return next;
  }, [shot?.layers, suppressDebugSerialization]);
  const lastRenderedAssetDebugRef = useRef({ intrinsicSizes: '[]', assetIds: '[]' });
  const renderedAssetDebug = useMemo(() => {
    if (suppressDebugSerialization) return lastRenderedAssetDebugRef.current;
    const next = {
      intrinsicSizes: JSON.stringify(
        [...currentReadyImages.entries()].map(([assetId, image]) => ({
          assetId,
          width: image.naturalWidth,
          height: image.naturalHeight,
        })),
      ),
      assetIds: JSON.stringify([...currentReadyImages.keys()]),
    };
    lastRenderedAssetDebugRef.current = next;
    return next;
  }, [currentReadyImages, suppressDebugSerialization]);
  const lastLiveStageDebugRef = useRef({
    coverageMaskLayerIds: '[]',
    coverageMaskTargetJson: '[]',
    pinWarpLayerIds: '[]',
    pinWarpInvalidLayerIds: '[]',
    coverageMaskUnresolvedLayerIds: '[]',
    evaluatedLayerJson: '[]',
    compositeLayerIds: '[]',
    incompleteVisualLayerIds: '[]',
    visualStatusJson: '[]',
    targetReadyLayerIds: '[]',
    cameraView: '',
  });
  const liveStageDebug = useMemo(() => {
    if (suppressDebugSerialization) return lastLiveStageDebugRef.current;
    const next = {
      coverageMaskLayerIds: JSON.stringify(
        (stageModel?.layers ?? [])
          .filter((stageLayer) => stageLayer.evaluated.coverageMask?.role === 'mask-layer')
          .map((stageLayer) => stageLayer.layer.id),
      ),
      coverageMaskTargetJson: JSON.stringify(
        [...coverageMaskClips.clips].map(([targetLayerId, clip]) => ({
          targetLayerId,
          maskLayerId: clip.maskLayerId,
        })),
      ),
      pinWarpLayerIds: JSON.stringify(
        (stageModel?.layers ?? [])
          .filter((stageLayer) => stageLayer.evaluated.pinWarp?.status === 'valid')
          .map((stageLayer) => stageLayer.layer.id),
      ),
      pinWarpInvalidLayerIds: JSON.stringify(
        (stageModel?.layers ?? [])
          .filter((stageLayer) => stageLayer.evaluated.pinWarp?.status === 'invalid')
          .map((stageLayer) => stageLayer.layer.id),
      ),
      coverageMaskUnresolvedLayerIds: JSON.stringify([
        ...coverageMaskClips.unresolvedMaskLayerIds,
      ]),
      evaluatedLayerJson: JSON.stringify(
        temporalCanvasModel?.evaluatedShot.layers ?? [],
      ),
      compositeLayerIds: JSON.stringify(
        stageModel?.layers
          .filter(({ visual }) => visual.kind === 'composite-character')
          .map(({ layer }) => layer.id) ?? [],
      ),
      incompleteVisualLayerIds: JSON.stringify(
        incompleteVisualLayers.map(({ layer }) => layer.id),
      ),
      visualStatusJson: JSON.stringify(
        [...(temporalCanvasModel?.visualStatusByLayer.entries() ?? [])],
      ),
      targetReadyLayerIds: JSON.stringify([
        ...(temporalCanvasModel?.targetReadyLayerIds ?? []),
      ]),
      cameraView: displayCamera ? JSON.stringify(displayCamera) : '',
    };
    lastLiveStageDebugRef.current = next;
    return next;
  }, [
    coverageMaskClips,
    displayCamera,
    incompleteVisualLayers,
    stageModel,
    suppressDebugSerialization,
    temporalCanvasModel,
  ]);
  const sortedStageLayers = useMemo(
    () =>
      stageModel
        ? [...stageModel.layers].sort((a, b) => compareCameraDrawingLayers(a.evaluated, b.evaluated))
        : [],
    [stageModel],
  );
  const occlusionSplit = useMemo(() => {
    if (!snapshot || !shot || !temporalCanvasModel || sortedStageLayers.length === 0) return null;
    return resolveCharacterPropOcclusionSplits({
      project: snapshot.project,
      shot,
      timeMs: temporalCanvasModel.evaluatedShot.timeMs,
      layers: sortedStageLayers.map((item) => ({
        id: item.layer.id,
        layer: item.layer,
        effectiveDepth: item.evaluated.effectiveDepth,
        visible: item.render.visible,
        opacity: item.render.opacity,
        control: item.evaluated.control,
        parts: (item.visual?.parts ?? []).map((part) => ({
          characterPartId: 'characterPartId' in part.source ? part.source.characterPartId : undefined,
          drawOrder: part.drawOrder,
        })),
      })),
    });
  }, [shot, snapshot, sortedStageLayers, temporalCanvasModel]);
  const hasOcclusionSplits = Boolean(
    occlusionSplit &&
      (occlusionSplit.hiddenPartIdsByCharacterId.size > 0 ||
        occlusionSplit.frontOverlaysAfterPropId.size > 0),
  );
  const hasVisiblePlaceholderCharacter = Boolean(
    !playbackActive &&
      !displayCamera &&
      snapshot &&
      stageModel?.layers.some(({ layer, render, visual }) => {
        if (!visual || render.opacity <= 0 || layer.source.kind !== 'character') return false;
        const characterId = layer.source.characterId;
        return snapshot.project.characters.some(
          (candidate) => candidate.id === characterId && candidate.appearanceStatus === 'placeholder',
        );
      }),
  );
  const hasVisibleContactMarks = Boolean(
    !playbackActive &&
      !displayCamera &&
      !cameraTool &&
      !activeScenePreview &&
      selectedStageLayer?.layer.contactMarks &&
      selectedStageLayer.layer.contactMarks.length > 0,
  );
  const { paint, failed } = useInteractivePaint(`${projectInstanceId}:${currentShotId}`);
  const lastPlayback = useRef<{
    canvas: HTMLCanvasElement;
    paint: typeof paint;
    frame: ReturnType<typeof editorPlaybackFrame>;
  } | null>(null);
  const directPlaybackEligible = Boolean(
    (playbackActive || timelineScrubbing) &&
      !failed && directCanvasSupportedRef.current &&
      snapshot &&
      shot &&
      stageModel &&
      temporalCanvasModel &&
      !cameraTool &&
      !armAssembly &&
      !pinWarpToolActive &&
      !flaGraphicEditActive &&
      !activeCharacterInstanceScope &&
      !activeEffects &&
      !activeOpacityPreview &&
      !activeDepthPreview &&
      !activePropertyPreview &&
      !activeLayoutPreview &&
      !activeScenePreview &&
      !activeCharacterBonePreview &&
      !activeCurveDraft &&
      !activeCurveMotion &&
      !activeStaticArray &&
      !marqueeDraft &&
      !pickingParent &&
      !creativePick &&
      !positionAuthoringSession &&
      !dynamicToolGuide &&
      !characterBonePoseVisible &&
      !hasVisiblePlaceholderCharacter &&
      !hasVisibleContactMarks &&
      coverageMaskClips.clips.size === 0,
  );
  const directStagePlan = useMemo(() => {
    if (!directPlaybackEligible || !snapshot || !stageModel || !temporalCanvasModel) {
      return null;
    }
    const plan = buildEditorDirectStagePlan({
      project: snapshot.project,
      stageModel,
      evaluatedShot: temporalCanvasModel.evaluatedShot,
      stageWidth,
      stageHeight,
      displayCamera,
      currentReadyImages,
      imagesByResourceKey: imageState.imagesByResourceKey,
      visualSourceKeysByLayer: temporalCanvasModel.visualSourceKeysByLayer,
      hasCoverageMasks: false,
      hasOcclusionSplits,
    });
    return plan.supported ? plan : null;
  }, [
    currentReadyImages,
    directPlaybackEligible,
    displayCamera,
    hasOcclusionSplits,
    imageState.imagesByResourceKey,
    snapshot,
    stageHeight,
    stageModel,
    stageWidth,
    temporalCanvasModel,
  ]);
  const directPlaybackActive = directStagePlan !== null;
  const displaySized = directPlaybackActive && !dropPreview && !hasNonBackgroundVisualIssue && !missingBackground &&
    (playbackActive || !scopedArmChain || rigToolsSuspended);
  const adaptivePreviewQualityRef = useRef<AdaptivePreviewQualityController | null>(null);
  if (!adaptivePreviewQualityRef.current) {
    adaptivePreviewQualityRef.current = new AdaptivePreviewQualityController();
  }
  useEffect(() => {
    directPainterRef.current?.clearCaches(false);
    adaptivePreviewQualityRef.current?.reset();
  }, [projectInstanceId, currentShotId]);
  useEffect(() => () => {
    directPainterRef.current?.dispose();
    directPainterRef.current = null;
  }, []);
  const fullPixelRatio =
    toolbarTransform.scale > 0
      ? Math.min(editorCanvasPixelRatio, Math.max(0.25, toolbarTransform.scale * editorCanvasPixelRatio))
      : editorCanvasPixelRatio;
  const activeMotion = playbackActive || timelineScrubbing;
  const editing = panelVisible && !activeMotion && Boolean(selectionManipulating ||
    activePropertyPreview || activeOpacityPreview || activeDepthPreview || activeCharacterBonePreview);
  useLayoutEffect(() => {
    editorArtwork.current?.setEditing(editing);
  }, [editing, projectInstanceId, currentShotId]);
  if (!activeMotion) {
    adaptivePreviewQualityRef.current.settle();
  }
  const adaptiveContext = { activeMotion, lightPlayback: Boolean(viewport.lightPlayback) };
  useLayoutEffect(() => {
    const canvas = directCanvasRef.current;
    if (!activeMotion || !directPlaybackActive || !canvas) return;
    const invalidate = () => { lastPlayback.current = null; };
    canvas.addEventListener('contextrestored', invalidate);
    return () => {
      canvas.removeEventListener('contextrestored', invalidate);
      invalidate();
    };
  }, [activeMotion, directPlaybackActive, projectInstanceId, currentShotId]);
  useLayoutEffect(() => {
    const konvaCanvas = konvaArtworkCanvasRef.current;
    const directCanvas = directCanvasRef.current;
    if (directPlaybackActive && directCanvas && directStagePlan) {
      if (konvaCanvas) delete konvaCanvas.dataset.stageContent;
      directCanvas.dataset.stageContent = 'true';
      const painter = directPainterRef.current ?? (directPainterRef.current = new DirectStagePainter(true));
      const controller = adaptivePreviewQualityRef.current!;
      const directPixelRatio = controller.resolvePixelRatio(fullPixelRatio, adaptiveContext);
      const previewRasterScale = controller.resolveRasterScale(adaptiveContext);
      const options = {
        camera: displayCamera ?? null,
        backgroundColor: displayCamera ? 'black' : '#111914',
        cacheBackground: true,
        pixelRatio: directPixelRatio,
        ...(previewRasterScale < 1 ? { previewRasterScale } : {}),
        captions: activeCaptions,
        occlusionSplit: occlusionSplit ?? null,
      };
      const frame = activeMotion ? editorPlaybackFrame(directStagePlan, options) : undefined;
      const previous = lastPlayback.current;
      // A new paint callback also invalidates the old picture when fonts arrive.
      if (previous?.canvas !== directCanvas || previous.paint !== paint ||
          !sameEditorPlaybackFrame(previous.frame, frame)) {
        painter.syncBorrowedAssets(directStagePlan.borrowedImages);
        const paintStartMs = performance.now();
        paint(painter, directCanvas, directStagePlan.model, options);
        const paintDurationMs = performance.now() - paintStartMs;
        // Record into the ref for subsequent frames without triggering a synchronous double-paint.
        controller.recordFrameDuration(paintDurationMs, adaptiveContext);
      }
      lastPlayback.current = frame ? { canvas: directCanvas, paint, frame } : null;
    } else {
      lastPlayback.current = null;
      if (directCanvas) delete directCanvas.dataset.stageContent;
      if (konvaCanvas) konvaCanvas.dataset.stageContent = 'true';
      if (prevDirectPlaybackActiveRef.current) {
        konvaStageRef.current?.batchDraw();
      }
    }
    prevDirectPlaybackActiveRef.current = directPlaybackActive;
  }, [activeCaptions, activeMotion, directPlaybackActive, directStagePlan, displayCamera, fullPixelRatio, occlusionSplit, paint, viewport.lightPlayback]);
  return (
    <section
      aria-label={showHeading ? undefined : '画布'}
      aria-labelledby={showHeading ? 'canvas-heading' : undefined}
      className="project-canvas"
      data-with-heading={showHeading ? 'true' : 'false'}
    >
      {showHeading ? (
        <div className="project-canvas-heading">
          <div>
            <p className="eyebrow">画布</p>
            <h2 id="canvas-heading">镜头画布</h2>
          </div>
          <span>{shot ? shot.name : '未选择镜头'}</span>
        </div>
      ) : null}
      {motionError || wardrobeIssue ? <div role="alert">{motionError || wardrobeIssue}</div> : null}
      {scopedBatchPartCanvasIssue ? <div role="status" data-testid="character-instance-group-drag-unavailable">
        {scopedBatchPartCanvasIssue}
      </div> : null}
      {armAssembly && !armVisualUnavailable ? <div className="character-arm-assembly-prompt" role="status" data-testid="character-arm-assembly-prompt">
        {waitingForArmVisual ? '等待角色画面更新…' : characterArmAssemblyPrompt(armAssembly)}
      </div> : null}
      <CanvasViewport
        stageSize={compositionViewportSize}
        displaySized={displaySized}
        onActionDrop={creativeWorkbench && !objectToolbarSuspended && !displayCamera ? (presetId, point) => {
          const layerId = stageHitLayerId(point);
          if (!layerId || !creativeWorkbench.openPreset(presetId, layerId)) {
            setInteractionStatus('请把动作拖到一个适用的舞台对象上。');
          }
        } : undefined}
        replacementSession={characterInstanceScope ? instanceDropSession : null}
        resolveTrialDestination={point => {
          if (characterInstanceScope && !activeCharacterInstanceScope) return null;
          if (!snapshot || !shot || playbackActive || assemblingArm || cameraTool || pickingParent) return null;
          // Konva already projects character parts through the active
          // camera. Their IDs and hit bounds remain in the displayed shot.
          const direct = activeCharacterInstanceScope ? visibleHits(point) : null;
          if (direct || konvaStageRef.current) {
            const hit = direct ? null : konvaStageRef.current?.getIntersection(point) ?? null;
            const layerNode = hit?.findAncestor('.selectable-canvas-layer', true);
            const partId = direct ? direct[0]?.partId : characterInstancePartIdForHit(hit);
            const layer = shot.layers.find(row => direct ? row.id === direct[0]?.layerId : layerNode?.id() === `canvas-layer-${row.id}`);
            const bounds = (partId ? hit : layerNode)?.getClientRect({ relativeTo: konvaStageRef.current ?? undefined });
            const box = bounds && bounds.width > 0 && bounds.height > 0 ? {
              point: { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
              fit: { width: bounds.width, height: bounds.height },
            } : undefined;
            if (!displayCamera && box && layer && shot.backgroundLayerId !== layer.id && (layer.source.kind === 'asset' || layer.source.kind === 'animation')) {
              if (layer.locked || activeCharacterInstanceScope) return null;
              return { kind: 'canvas', point: box.point, prop: { layerId: layer.id, label: layer.name, fit: box.fit } };
            }
            if (partId && layer?.source.kind === 'character') {
              if (layer.locked || activeCharacterInstanceScope && activeCharacterInstanceScope.layerId !== layer.id) return null;
              const characterId = layer.source.characterId;
              const character = snapshot.project.characters.find(row => row.id === characterId);
              const actual = character?.mode === 'adaptive-parts' ? resolveEffectiveRig(character, layer) : undefined;
              const part = actual?.parts.find(row => row.partId === partId);
              if (!part || !actual || characterBoneProtectedPartIds(actual).has(partId)) return null;
              const ui = timelineUiStore.getSnapshot();
              if (ui.characterMotionAutoKey && ui.currentTimeMs >= shot.durationMs) return null;
              return { kind: 'part', point, ...box, layerId: layer.id, partId,
                label: layer.name + ' · ' + (part.displayName ?? ('部件 ' + (actual.parts.indexOf(part) + 1))),
                timeMs: ui.characterMotionAutoKey
                  ? Math.min(resolveTimelineFrameTime(ui.currentTimeMs, shot.durationMs), lastValidFrameTime(shot.durationMs - 1))
                  : ui.currentTimeMs,
                playheadMs: ui.currentTimeMs, autoKey: ui.characterMotionAutoKey,
                selection: captureTrialPartSelection() };
            }
          }
          return activeCharacterInstanceScope ? null : { kind: 'canvas', point };
        }}
        dropDisabled={!snapshot || !shot}
        dropInteractionDisabled={(temporalInspection && !activeCharacterInstanceScope) ||
          playbackActive || assemblingArm || Boolean(displayCamera) || cameraTool || Boolean(pickingParent)}
        animationDropTarget={
          snapshot && shot && projectInstanceId !== null
            ? {
                projectId: snapshot.project.id,
                projectInstanceId,
                projectRevision: snapshot.revision,
                shotId: shot.id,
              }
            : null
        }
        mode={viewport.mode}
        navigation={viewport.navigation}
        onCharacterDrop={!playbackActive && !activeCharacterInstanceScope ? (characterId, dropPoint) => {
          placeCharacterInCurrentShot({ characterId, dropPoint, getCurrentCharacterId: () => characterId,
            defaultTransformPending: false, leaveAssembly: () => true, reportStatus: setInteractionStatus });
        } : undefined}
        onAssetDrop={(payload, point, partId) => {
          if (playbackActive) return;
          if (characterInstanceScope || partId) {
            if (partId && activeCharacterInstanceScope) void replaceCanvasPart(payload, partId);
            return;
          }
          if (
            payload.type !== 'animation' &&
            timelineUiStore.getSnapshot().currentTimeMs !== 0
          ) {
            rejectTemporalCanvasEdit();
            return;
          }
          try {
            const layer = layerStore.createFromAsset({
              ...payload,
              position: point,
              ...(payload.type === 'animation'
                ? { startTimeMs: timelineUiStore.getSnapshot().currentTimeMs }
                : {}),
            });
            selectionStore.select(layer.id);
            setInteractionStatus(
              `已在 (${layer.x.toFixed(1)}, ${layer.y.toFixed(1)}) 创建并选择“${layer.name}”。`,
            );
          } catch (error) {
            setInteractionStatus(
              error instanceof Error
                ? error.message
                : '图层创建失败。',
            );
          }
        }}
        onDropError={setInteractionStatus}
        onDropPreview={setDropPreview}
        onStagePoint={(point) =>
          canvasViewportStore.recordStagePoint(point)
        }
        onTransform={setToolbarTransform}
        onViewportChromePointerDown={clearCanvasSelection}
        viewportOverlay={empty ? <CanvasEmptyState /> : (
          <CanvasSelectionGeometryOverlay
            target={selectionGeometryTarget}
            nodeRef={selectionGeometryTarget ? getLayerNodeRef(selectionGeometryTarget) : null}
            transform={toolbarTransform}
            context={gestureContext}
            showObjectToolbar={!objectToolbarSuspended && !reviewOpen && !dropPreview}
            fixedControls={fixedControls}
            snapshot={snapshot}
            projectInstanceId={projectInstanceId}
            shot={shot ?? null}
            layer={selectedStageLayer?.layer ?? null}
            currentTimeMs={timelineUi.currentTimeMs}
            onManipulatingChange={setSelectionManipulating}
          />
        )}
        viewportChrome={(
          <>
            {creativePick && <div className="canvas-stage-pick-hint" role="status">
              {creativePick.kind === 'point' ? '点选舞台位置，Esc 取消。' : '点选舞台上的参考图层，Esc 取消。'}
            </div>}
            {activeScenePreview ? (
              <div
                className="canvas-scene-preview-badge"
                data-testid="canvas-scene-preview-badge"
                style={{
                  position: 'absolute',
                  top: 12,
                  left: 12,
                  zIndex: 12,
                  padding: '4px 10px',
                  borderRadius: 999,
                  background: 'rgba(18, 22, 30, 0.84)',
                  color: '#f5f7fa',
                  fontSize: 12,
                  lineHeight: 1.4,
                  pointerEvents: 'none',
                }}
              >
                {activeScenePreview.followPlayhead ? activeScenePreview.previewShotName :
                  <>{activeScenePreview.placeLayer ? '草稿布景' : '自动布景只读预览'} · {activeScenePreview.previewShotName}（
                    {activeScenePreview.shotIndex + 1}/{activeScenePreview.shotCount}）</>}
              </div>
            ) : null}
            {compositionError ? <p role="alert">{compositionError}</p> : null}
            {reviewOpen && snapshot && projectInstanceId !== null && shot && <ReviewInk key={editContextKey}
              snapshot={snapshot} instanceId={projectInstanceId} shot={shot} timeMs={timelineUi.currentTimeMs}
              transform={toolbarTransform} camera={cameraViewActive} hit={stageHitLayerId}
              hitStack={stageHitLayerStack}
              imageForAsset={imageForAssetId => currentReadyImages.get(imageForAssetId)} dialogueSilence={dialogueSilence}
              onionAvailable={effectivePreviewProject === snapshot.project && effectivePreviewTimeMs === timelineUi.currentTimeMs && !positionAuthoringSession}
              onPreviewRework={(draft, startMs, fullProject) => onPreviewDraft?.(draft, startMs, fullProject)}
              onCamera={setShowCameraView} onClose={() => setReviewScope(null)} />}
            {showToolbar || shot || selectedFlaGraphicTarget ? (
            <CanvasToolbar
              review={canReview ? { open: reviewOpen, count: shot?.reviewMarks?.length ?? 0,
                toggle: () => setReviewScope(reviewOpen ? null : editContextKey) } : undefined}
              parentControl={activeCharacterInstanceScope ? (
                <div role="group" aria-label="角色实例舞台工具" data-testid="character-instance-stage-tools"
                  data-canvas-interactive-chrome="true" className="canvas-viewport-navigation">
                  <button type="button" data-ui-button data-ui-variant="secondary" aria-pressed={characterInstanceTool === 'parts'}
                    onClick={() => selectionStore.setCharacterInstanceTool('parts')}>部件</button>
                  <button type="button" data-ui-button data-ui-variant="secondary" aria-pressed={characterInstanceTool === 'bones'}
                    disabled={!editableBoneCharacter?.bones?.length && !scopedArmChain}
                    onClick={() => selectionStore.setCharacterInstanceTool('bones')}>骨骼</button>
                  {characterInstanceTool === 'bones' && editableBoneCharacter?.bones?.length ? (
                    <button type="button" data-ui-button data-ui-variant="secondary" aria-pressed={showScopedBoneGuides}
                      onClick={() => setBoneGuideHiddenScope(showScopedBoneGuides ? activeCharacterInstanceScope : null)}>骨骼辅助线</button>
                  ) : null}
                  {characterInstanceTool === 'bones' && scopedArmChain ? <>
                    {availableArmChains.length > 1 ? <select aria-label="舞台骨链" value={scopedArmChain.id}
                      onChange={(event) => scopedArmTool.selectChain?.(event.target.value)}>
                      {availableArmChains.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                    </select> : null}
                    <button type="button" data-ui-button data-ui-variant="secondary" aria-pressed={scopedArmTool.active && timelineUi.characterMotionAutoKey}
                      disabled={Boolean(scopedArmUnavailable)}
                      title={scopedArmUnavailable || '拖动已装配的适用骨链'}
                      onClick={toggleScopedArm}>骨链 IK</button>
                  </> : null}
                </div>
              ) : canPickParent && shot && selectedLayerId ? (
                <button type="button" data-ui-button data-ui-variant="secondary" data-canvas-interactive-chrome="true"
                  style={{ pointerEvents: 'auto' }} aria-pressed={!!pickingParent}
                  onKeyDown={(event) => { if (event.key === 'Escape') setParentPick(null); }}
                  onClick={() => setParentPick(pickingParent ? null : { shotId: shot.id, childId: selectedLayerId, instance: projectInstanceId })}>
                  在舞台选父级
                </button>
              ) : null}
              cameraControl={shot && !armAssembly ? <ShotCameraControls
                key={editContextKey}
                shot={shot}
                timeMs={timelineUi.currentTimeMs}
                throughCamera={showCameraView}
                legacyCameraMode={autoCameraEnabled ? 'speaker-focus' : 'static'}
                cameraTool={cameraTool}
                readOnly={playbackActive}
                onCurveDraft={setCameraCurveDraft}
                onViewChange={(enabled) => { setCameraToolShotId(null); setShowCameraView(enabled); }}
                onToolChange={(enabled) => {
                  setCameraToolShotId(enabled ? shot.id : null);
                  if (enabled) setShowCameraView(false);
                }}
              /> : null}
              canEnterSelected={Boolean(
                flaGraphicEditActive &&
                  selectedStructuredNodeReady &&
                  selectedFlaGraphicNode &&
                  isFlaGraphicNodeEnterable(
                    selectedFlaGraphicNode,
                    selectedFlaGraphicTarget?.animation.structure,
                  ),
              )}
              flaGraphicEditActive={flaGraphicEditActive}
              flaGraphicEditAvailable={Boolean(selectedFlaGraphicTarget) && !playbackActive &&
                !(rigToolsSuspended && selectedFlaGraphicTarget?.partOccurrence)}
              flaGraphicSharedEditAvailable={!selectedFlaGraphicTarget?.partOccurrence}
              flaGraphicEditMode={flaGraphicEditMode}
              readOnlySelected={Boolean(
                flaGraphicEditActive &&
                  ((selectedFlaGraphicNode &&
                    !flaGraphicNodeCanTransform(selectedFlaGraphicNode) &&
                    selectedStructuredNodeReady) ||
                    (sharedTimelineAuthoringActive &&
                      selectedFlaGraphicNode &&
                      !selectedStructuredAuthoringState?.canEditTransform)),
              )}
              mode={viewport.mode}
              onViewModeChange={canvasViewportStore.setMode}
              navigationCustomized={viewport.navigation.zoom !== 1 || viewport.navigation.pan.x !== 0 || viewport.navigation.pan.y !== 0}
              onEnterSelected={enterSelectedFlaGraphicNode}
              onFlaGraphicEditKeyDownCapture={handleFlaGraphicEditKeyDownCapture}
              onReturn={exitOrPopFlaGraphicScope}
              onToggleFlaGraphicEdit={toggleFlaGraphicEditScope}
              onToggleFlaGraphicSharedEdit={toggleFlaGraphicSharedEditScope}
              point={viewport.lastStagePoint}
              showStatus={showToolbar}
              selectionLocationLabel={selectionLocationLabel}
              transform={toolbarTransform}
              onControlBoundsChange={setFixedControls}
            />
          ) : null}
          </>
        )}
      >
        {(transform) => (
          <>
            <div
              data-background-listening={String(backgroundListening)}
              data-background-editing={String(backgroundSelected)}
              data-background-locked={String(
                backgroundLayer?.layer.locked ?? false,
              )}
              data-background-layer-id={
                backgroundLayer?.render.id ?? ''
              }
              data-background-opacity={
                backgroundLayer &&
                activeOpacityPreview?.layerId === backgroundLayer.layer.id
                  ? activeOpacityPreview.opacity
                  : backgroundLayer?.render.opacity ?? ''
              }
              data-background-policy="cover-centered-no-stretch"
              data-background-ready={String(Boolean(backgroundImage))}
              data-background-scale-x={
                backgroundLayer?.render.coverScale ?? ''
              }
              data-background-scale-y={
                backgroundLayer?.render.coverScale ?? ''
              }
              data-interaction-status={interactionStatus}
              data-current-time-ms={timelineUi.currentTimeMs}
              data-active-subtitle-id={activeCue?.id ?? ''}
              data-temporal-inspection={String(temporalInspection)}
              data-direct-canvas-editing={String(directEditingEnabled && !activeScenePreview)}
              data-scene-preview-active={String(Boolean(activeScenePreview))}
              data-scene-preview-shot-id={activeScenePreview?.previewShotId ?? ''}
              data-layer-json={layerJson}
              data-coverage-mask-layer-ids={liveStageDebug.coverageMaskLayerIds}
              data-coverage-mask-target-json={liveStageDebug.coverageMaskTargetJson}
              data-pin-warp-layer-ids={liveStageDebug.pinWarpLayerIds}
              data-pin-warp-invalid-layer-ids={liveStageDebug.pinWarpInvalidLayerIds}
              data-coverage-mask-unresolved-layer-ids={liveStageDebug.coverageMaskUnresolvedLayerIds}
              data-evaluated-layer-json={liveStageDebug.evaluatedLayerJson}
              data-project-revision={snapshot?.revision ?? -1}
              data-render-source="project-assets-original"
              data-rendered-asset-intrinsic-sizes={renderedAssetDebug.intrinsicSizes}
              data-rendered-asset-ids={renderedAssetDebug.assetIds}
              data-composite-layer-ids={liveStageDebug.compositeLayerIds}
              data-incomplete-visual-layer-ids={liveStageDebug.incompleteVisualLayerIds}
              data-visual-status-json={liveStageDebug.visualStatusJson}
              data-target-ready-layer-ids={liveStageDebug.targetReadyLayerIds}
              data-render-contract="shared-stage-layer-v1"
              data-selected-layer-id={selectedLayerId ?? ''}
              data-stage-center="960,540"
              data-transformer-overlay="separate-konva-layer-after-content"
              data-transformer-visible={String(
                transformerVisible,
              )}
              data-testid="project-canvas-stage"
              data-camera-view={liveStageDebug.cameraView}
              data-camera-tool={cameraTool ? 'active' : undefined}
              id="project-canvas-stage"
              ref={canvasStageElementRef}
              style={{ position: 'relative', height: displaySized ? '100%' : undefined }}
              onKeyDownCapture={(event) => {
                if (event.key === 'Escape' && pickingParent) {
                  setParentPick(null);
                  return;
                }
                if (
                  (event.ctrlKey || event.metaKey) &&
                  event.key.toLowerCase() === 'a' &&
                  !isEditableKeyboardTarget(event.target) &&
                  !isMenuOrModalKeyboardTarget(event.target) &&
                  !hasVisibleModal() &&
                  !activeCharacterInstanceScope &&
                  !flaGraphicEditActive &&
                  shot
                ) {
                  event.preventDefault();
                  const visibleIds = shot.layers
                    .filter((candidate) => candidate.visible && candidate.id !== shot.backgroundLayerId)
                    .map((candidate) => candidate.id);
                  selectionStore.selectAllVisibleLayers(visibleIds);
                  return;
                }
                handleFlaGraphicEditKeyDownCapture(event);
              }}
              onPointerDownCapture={creativePick ? (event) => {
                if (event.button !== 0) return;
                const rect = event.currentTarget.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return;
                const point = { x: (event.clientX - rect.left) * stageWidth / rect.width,
                  y: (event.clientY - rect.top) * stageHeight / rect.height };
                event.preventDefault();
                event.stopPropagation();
                creativePick.accept({ point, layerId: stageHitLayerId(point) });
              } : undefined}
              onMouseDownCapture={(event) =>
                event.currentTarget.focus({ preventScroll: true })
              }
              tabIndex={-1}
            >
              <Stage
                height={stageHeight}
                listening={!playbackActive}
                style={directPlaybackActive ? { visibility: 'hidden', pointerEvents: 'none' } : undefined}
                onMouseMove={(event) => {
                  if (!marqueeDraft) return;
                  const point = event.target.getStage()?.getPointerPosition();
                  if (!point) return;
                  setMarqueeDraft((current) =>
                    current ? { ...current, currentX: point.x, currentY: point.y } : null,
                  );
                }}
                onMouseUp={() => {
                  if (!marqueeDraft) return;
                  const draft = marqueeDraft;
                  setMarqueeDraft(null);
                  const dx = Math.abs(draft.currentX - draft.startX);
                  const dy = Math.abs(draft.currentY - draft.startY);
                  if (dx < 4 && dy < 4) return;
                  marqueeCommittedRef.current = true;
                  const rect = {
                    x: Math.min(draft.startX, draft.currentX),
                    y: Math.min(draft.startY, draft.currentY),
                    width: dx,
                    height: dy,
                  };
                  const candidates = (stageModel?.layers ?? []).map((stageLayer) => {
                    const local = stageLayer.visual.combinedLocalBounds;
                    const width = Math.max(24, local.width * Math.abs(stageLayer.render.scaleX));
                    const height = Math.max(24, local.height * Math.abs(stageLayer.render.scaleY));
                    return {
                      layerId: stageLayer.layer.id,
                      isBackground: stageLayer.render.isBackground,
                      visible: stageLayer.layer.visible && stageLayer.render.opacity > 0,
                      bounds: {
                        x: stageLayer.render.x - width / 2,
                        y: stageLayer.render.y - height / 2,
                        width,
                        height,
                      },
                    };
                  });
                  const hitIds = computeMarqueeIntersectingLayerIds(candidates, rect);
                  selectionStore.selectMarqueeLayers(hitIds, draft.mode);
                  setInteractionStatus(
                    hitIds.length > 0 ? `框选了 ${hitIds.length} 个图层。` : '框选范围内无可选图层。',
                  );
                }}
                ref={konvaStageRef}
                width={stageWidth}
              >
                <KonvaLayer listening name="project-artwork" ref={configureEditorLayer}>
                  {directPlaybackActive ? null : (
                  <>
                  <Rect
                    fill={displayCamera ? 'black' : '#111914'}
                    height={stageHeight}
                    listening
                    onClick={() => {
                      if (marqueeCommittedRef.current) {
                        marqueeCommittedRef.current = false;
                        return;
                      }
                      clearCanvasSelection();
                    }}
                    onMouseDown={(event) => {
                      if (
                        event.evt.button !== 0 ||
                        playbackActive ||
                        cameraTool ||
                        creativePick ||
                        activeCharacterInstanceScope ||
                        flaGraphicEditActive ||
                        armAssembly ||
                        pinWarpToolActive ||
                        pickingParent
                      ) {
                        return;
                      }
                      const point = event.target.getStage()?.getPointerPosition();
                      if (!point) return;
                      marqueeCommittedRef.current = false;
                      const mode: 'replace' | 'add' | 'toggle' =
                        event.evt.ctrlKey || event.evt.metaKey
                          ? 'toggle'
                          : event.evt.shiftKey
                            ? 'add'
                            : 'replace';
                      setMarqueeDraft({
                        startX: point.x,
                        startY: point.y,
                        currentX: point.x,
                        currentY: point.y,
                        mode,
                      });
                    }}
                    onTap={clearCanvasSelection}
                    width={stageWidth}
                  />
                  <Group name="camera-world" listening={!cameraTool && (!activeScenePreview || Boolean(activeScenePreview.placeLayer && !displayCamera))}>
                  {stageModel
                    ? (() => {
                        const stageLayerById = new Map(sortedStageLayers.map(item => [item.layer.id, item]));
                        const warpFor = (stageLayer: typeof sortedStageLayers[number]): SelectableLayerPinWarp | null => {
                          const { layer, render, visual } = stageLayer;
                          // #1460: one shared decision + evaluated mesh for the
                          // bitmap pin-warp path, matching Stage/Preview/Export.
                          // #1471 R1: authoring uses the mesh directly (the pin
                          // handles must stay visible) while `resolvePinWarpDrawPlan`
                          // routes a strict rest mesh to the plain bitmap path.
                          const pinWarpMesh = resolvePinWarpMesh(
                            stageLayer.evaluated,
                            visual,
                            { isBackground: render.isBackground },
                          );
                          const evaluatedPinWarp = stageLayer.evaluated.pinWarp;
                          return (
                            pinWarpMesh &&
                            layer.pinWarp &&
                            evaluatedPinWarp?.status === 'valid'
                              ? {
                                  mesh: layer.pinWarp.mesh,
                                  authoredWarp: layer.pinWarp,
                                  sampleTimeMs: pinWarpEditingTimeMs ?? undefined,
                                  restPins: layer.pinWarp.restPins,
                                  pins: evaluatedPinWarp.pins,
                                  rect: pinWarpMesh.rect,
                                  committed: pinWarpMesh,
                                }
                              : null);
                        };
                        return sortedStageLayers.map((stageLayer) => {
                        const { layer, render, visual } = stageLayer;
                        const projection = resolveLayerCameraTransform(stageLayer.evaluated, displayCamera, stageWidth, stageHeight);
                        if (!projection) return null;
                        const hiddenCharacterPartIds = occlusionSplit?.hiddenPartIdsByCharacterId.get(layer.id);
                        const frontOverlays = occlusionSplit?.frontOverlaysAfterPropId.get(layer.id);
                        const renderCanvasFrontOverlays = () => frontOverlays?.map(overlay => {
                          const charStageLayer = stageLayerById.get(overlay.characterLayerId);
                          if (!charStageLayer || !charStageLayer.render.visible) return null;
                          const charProjection = resolveLayerCameraTransform(charStageLayer.evaluated, displayCamera, stageWidth, stageHeight);
                          if (!charProjection) return null;
                          const charClip = coverageMaskClips.clips.get(charStageLayer.layer.id) ?? null;
                          return (
                            <CoverageMaskClipGroup clip={charClip} key={`${charStageLayer.layer.id}:thumb-front:${layer.id}`}>
                              <Group listening={false} name="canvas-prop-front-thumb">
                                <StageLayerSpace space={charStageLayer.evaluated.parentSpace} projection={displayCamera ? charProjection : undefined}>
                                  <InteractiveSelectableLayer
                                    directEditingEnabled={false}
                                    images={currentReadyImages}
                                    imagesByResourceKey={imageState.imagesByResourceKey}
                                    interactionDisabled
                                    layer={charStageLayer.layer}
                                    nodeRef={{ current: null }}
                                    onCommitPosition={() => {}}
                                    onCommitTransform={() => {}}
                                    onError={() => {}}
                                    onSelect={() => {}}
                                    onlyCharacterPartIds={overlay.characterPartIds}
                                    effectStack={charStageLayer.visual?.adjustedEffects ?? charStageLayer.evaluated.effectStack}
                                    historyAssets={snapshot?.project.assets}
                                    effects={activeEffects?.layerId === charStageLayer.layer.id ? activeEffects.effects : charStageLayer.layer.visualEffects}
                                    pinWarp={warpFor(charStageLayer)}
                                    render={charStageLayer.render}
                                    selected={false}
                                    transformerVisible={false}
                                    visual={charStageLayer.visual}
                                    visualSourceKeys={temporalCanvasModel?.visualSourceKeysByLayer.get(charStageLayer.layer.id)}
                                  />
                                </StageLayerSpace>
                              </Group>
                            </CoverageMaskClipGroup>
                          );
                        });
                        const coverageClip = coverageMaskClips.clips.get(layer.id) ?? null;
                        const maskLayerEditing =
                          stageLayer.evaluated.coverageMask?.role === 'mask-layer';
                        const characterView = snapshot && !positionAuthoringSession && !render.isBackground
                          ? resolveCharacterView(snapshot.project, layer, visual)
                          : null;
                        const image = imageForStageLayer(stageLayer);
                        const instanceHasParts = characterView?.nodes.some((node) => node.role === 'part') === true;
                        const scopedLayer = activeCharacterInstanceScope?.layerId === layer.id;
                        const outsideInstance = Boolean(activeCharacterInstanceScope) && !scopedLayer;
                        const pinWarp = warpFor(stageLayer);
                        const pinWarpEditing: SelectableLayerPinWarpEditing | null =
                          pinWarp && pinWarpToolActive && selectedLayerId === layer.id &&
                          shot && pinWarpEditingTimeMs !== null
                            ? {
                                enabled: true,
                                pinRadius: Math.max(
                                  6,
                                  Math.min(
                                    48,
                                    16 /
                                      Math.max(
                                        0.1,
                                        transform.scale *
                                          Math.abs(stageLayer.render.scaleX),
                                      ),
                                  ),
                                ),
                                shotId: shot.id,
                                projectInstanceId,
                                timeMs: pinWarpEditingTimeMs,
                                onAddPin: (rest) => {
                                  try { layerStore.addPinWarpControl(layer.id, rest); setInteractionStatus('已在旧姿态中添加中性控制点。'); }
                                  catch (error) { setInteractionStatus(error instanceof Error ? error.message : '无法添加控制点。'); }
                                },
                                // One owned gesture = at most one write: the
                                // session descriptor captured at drag start must
                                // still match the live shot/layer/frame (#1479 G2).
                                onCommitPin: (pinIndex, point, session) => {
                                  const outcome = commitPinWarpEditorSession({
                                    session,
                                    pinIndex,
                                    point,
                                  });
                                  if (outcome.status === 'stale') return;
                                  if (outcome.status === 'failed') {
                                    setInteractionStatus(
                                      outcome.error instanceof Error
                                        ? outcome.error.message
                                        : '无法记录控制点姿态。',
                                    );
                                    return;
                                  }
                                  setInteractionStatus('控制点姿态已记录。');
                                },
                              }
                            : null;
                        const editProjection =
                          flaGraphicEditActive &&
                          flaGraphicEditScope &&
                          selectedFlaGraphicTarget?.layerId === layer.id
                            ? {
                                definition: selectedFlaGraphicTarget.animation,
                                frame: selectedFlaGraphicTarget.frame,
                                exposureFrameOrdinal: selectedFlaGraphicTarget.exposureFrameOrdinal,
                                occurrenceRootPath: selectedFlaGraphicTarget.partOccurrence?.rootPath,
                                images: currentReadyImages,
                                svgTexts: imageState.svgTexts,
                                assets: projectImageDimensions,
                                scopePath: flaGraphicEditPath,
                                editMode: flaGraphicEditMode,
                                timelineAuthoringActive: sharedTimelineAuthoringActive,
                                internalTimeMs: selectedFlaGraphicTarget.partOccurrence?.internalTimeMs ?? sharedInternalTimeMs,
                                selectedNodePathKey: selectedFlaGraphicNodePathKey,
                                selectedRegionRef: selectedFlaGraphicRegionRef,
                                vertexEditActive: !selectedFlaGraphicTarget.partOccurrence && flaShapeVertexEditActive,
                                selectedVertexTarget: selectedFlaShapeVertex,
                                instanceTransformOverrides:
                                  flaGraphicEditMode === 'definition'
                                    ? undefined
                                    : selectedFlaGraphicTarget.layer.flaGraphicInstanceTransformOverrides,
                                instanceShapeOverrides:
                                  flaGraphicEditMode === 'definition'
                                    ? undefined
                                    : selectedFlaGraphicTarget.layer.flaGraphicInstanceShapeOverrides,
                                instanceColor: visual?.flaGraphic?.instanceColor,
                                hiddenLayers: selectedFlaGraphicTarget.layer.flaGraphicHiddenLayers,
                                instanceTextOverrides: selectedFlaGraphicTarget.layer.flaGraphicInstanceTextOverrides,
                                draftMatrices: activeFlaGraphicEditDraftMatrices,
                                layerLocked: layer.locked,
                                scopeParentNodeRef: flaGraphicEditParentNodeRef,
                                selectedNodeRef: flaGraphicEditSelectedNodeRef,
                                onSelect: setSelectedFlaGraphicNodePath,
                                onSelectRegion: selectionStore.setSelectedStructuredNodeSelection,
                                onSelectVertex: selectionStore.setSelectedFlaShapeVertex,
                                onMoveVertex: handleMoveFlaShapeVertex,
                                showShapeTweenGuides: flaShapeTweenHintEditActive && !selectedFlaGraphicTarget.partOccurrence,
                                shapeTweenGuideRevision: snapshot?.revision,
                                onMoveShapeTweenTrajectory: (tweenId: string, startRevision: number, trajectory: import('../../../domain/models/flaShapeTween').FlaShapeTweenTrajectory) => {
                                  if (!flaShapeTweenHintEditActive || editorProjectStore.getSnapshot()?.revision !== startRevision) return false;
                                  try {
                                    layerStore.updateFlaGraphicShapeTween({ layerId: layer.id, tweenId, trajectory });
                                    setInteractionStatus('形状补间轨迹已更新。');
                                    return true;
                                  } catch (error) {
                                    setInteractionStatus(error instanceof Error ? error.message : '未能更新形状补间轨迹。');
                                    return false;
                                  }
                                },
                                shapeTweenHintEdit: flaShapeTweenHintAuthoring,
                                shapeTweenHintDraft: flaShapeTweenHintDraft,
                                shapeTweenHintGestureIdentity: flaShapeTweenHintGestureKey,
                                onPickShapeTweenHint: handlePickFlaShapeTweenHint,
                                onStartShapeTweenHintGesture: handleStartFlaShapeTweenHintGesture,
                                onCancelShapeTweenHintGesture: handleCancelFlaShapeTweenHintGesture,
                                onMoveShapeTweenHint: handleMoveFlaShapeTweenHint,
                                onEnter: enterFlaGraphicScope,
                                onTransformStart: beginFlaGraphicChildTransformGesture,
                                onTransformPreview: updateFlaGraphicChildTransform,
                                onCommitTransform: commitFlaGraphicChildTransform,
                                onCancelTransform: cancelFlaGraphicChildTransformGesture,
                                gestureStateKey: flaGraphicGestureStateKeyRef.current,
                                onError: setInteractionStatus,
                              }
                            : undefined;
                        const canPlaceDraft = Boolean(activeScenePreview?.placeLayer && !displayCamera &&
                          !layer.locked && !render.isBackground && !stageLayer.evaluated.parentSpace);
                        const content = (
                          <StageLayerSpace key={render.id} space={stageLayer.evaluated.parentSpace} projection={displayCamera ? projection : undefined}>
                          <InteractiveSelectableLayer
                            characterMotion={displayCamera || cameraTool || pickingParent ? undefined : motionCanvasForLayer(layer, characterView, stageLayer.evaluated)}
                            characterView={characterView}
                            transformerVisible={selectedLayerIds.length <= 1 && selectedLayerId === layer.id && layerTransformerVisible && transformerVisible && !cameraTool && !pickingParent}
                            gestureContext={gestureContext}
                            viewportScale={transform.scale}
                            selectedCharacterNodeId={selectedLayerId === layer.id ? selectedCharacterNodeId : null}
                            directEditingEnabled={!(pinWarpToolActive && selectedLayerId === layer.id) && !armAssembly && !cameraTool && !pickingParent && directEditingEnabledForStageLayer(stageLayer)}
                            inheritedSpace={Boolean(stageLayer.evaluated.parentSpace)}
                            interactionDisabled={outsideInstance || Boolean(activeScenePreview && !canPlaceDraft)}
                            onEnterCharacterInstance={!activeScenePreview && !layer.locked
                              ? layer.source.kind === 'composition' ? (layerId) => {
                                if (layer.source.kind !== 'composition') return;
                                try { enterCompositionEditor(layer.source.compositionId, layerId); }
                                catch (error) { reportCompositionError(error); }
                              } : instanceHasParts ? enterCharacterInstance : undefined : undefined}
                            image={image}
                            images={currentReadyImages}
                            imagesByResourceKey={imageState.imagesByResourceKey}
                            layer={layer}
                            nodeRef={getLayerNodeRef(layer.id)}
                            flaGraphicEditProjection={editProjection}
                            flaGraphicEditPartId={editProjection ? selectedFlaGraphicTarget?.partOccurrence?.partId : undefined}
                            onCommitPosition={(layerId, position) => {
                              if (!canCommitCanvasEdit(stageLayer)) {
                                throw new Error(
                                  rejectTemporalCanvasEdit(
                                    layer.source.kind === 'animation',
                                  ),
                                );
                              }
                              const current = editorProjectStore.getSnapshot();
                              const currentShot = current?.project.shots.find(
                                (candidate) => candidate.id === shot?.id,
                              );
                              const currentLayer = currentShot?.layers.find(
                                (candidate) => candidate.id === layerId,
                              );
                              if (
                                current &&
                                currentShot &&
                                currentLayer &&
                                isSupportedLayerMotionLayer(
                                  current.project,
                                  currentShot,
                                  currentLayer,
                                )
                              ) {
                                const liveUi = timelineUiStore.getSnapshot();
                                const currentEvaluated = evaluateShotAtTime(
                                  currentShot,
                                  liveUi.currentTimeMs,
                                  current.project,
                                ).layers.find((candidate) => candidate.id === layerId);
                                const rootPosition = currentEvaluated && (currentEvaluated.parentSpace || cameraViewActive)
                                  ? resolveCharacterActionRootPatch(currentEvaluated, position)
                                  : position;
                                const patch: { x?: number; y?: number } = {};
                                if (
                                  rootPosition.x !== undefined &&
                                  (!currentEvaluated || Math.abs(rootPosition.x - currentEvaluated.x) > 1e-6)
                                ) {
                                  patch.x = rootPosition.x;
                                }
                                if (
                                  rootPosition.y !== undefined &&
                                  (!currentEvaluated || Math.abs(rootPosition.y - currentEvaluated.y) > 1e-6)
                                ) {
                                  patch.y = rootPosition.y;
                                }
                                if (Object.keys(patch).length > 0) {
                                  layerStore.applyMotionTransform(
                                    layerId,
                                    liveUi.currentTimeMs,
                                    reviewOpen || liveUi.layerMotionAutoKey,
                                    patch,
                                  );
                                }
                              } else {
                                layerStore.updatePosition(layerId, position);
                              }
                              setInteractionStatus(
                                `图层位置已提交为 (${position.x.toFixed(1)}, ${position.y.toFixed(1)})。`,
                               );
                             }}
                            onPositionAuthoringCommit={(result) => {
                               setInteractionStatus(
                                 result.status === 'committed'
                                   ? '位置已更新。'
                                   : result.status === 'no-op'
                                     ? '位置未变化。'
                                     : result.error.message,
                               );
                             }}
                            onCommitAxisTransform={
                              isSupportedLayerMotionLayer(
                                snapshot?.project,
                                shot,
                                layer,
                              )
                                ? (layerId, transform) => {
                                    if (!canCommitCanvasEdit(stageLayer)) {
                                      throw new Error(
                                        rejectTemporalCanvasEdit(
                                          layer.source.kind === 'animation',
                                        ),
                                      );
                                    }
                                    const current = editorProjectStore.getSnapshot();
                                    const currentShot = current?.project.shots.find(
                                      (candidate) => candidate.id === shot?.id,
                                    );
                                    const currentLayer = currentShot?.layers.find(
                                      (candidate) => candidate.id === layerId,
                                    );
                                    if (
                                      !current ||
                                      !currentShot ||
                                      !currentLayer ||
                                      !isSupportedLayerMotionLayer(
                                        current.project,
                                        currentShot,
                                        currentLayer,
                                      )
                                    ) {
                                      throw new Error(
                                        rejectTemporalCanvasEdit(
                                          layer.source.kind === 'animation',
                                        ),
                                      );
                                    }
                                    const liveUi = timelineUiStore.getSnapshot();
                                    const currentEvaluated = evaluateShotAtTime(
                                      currentShot,
                                      liveUi.currentTimeMs,
                                      current.project,
                                    ).layers.find((candidate) => candidate.id === layerId);
                                    const root = currentEvaluated && cameraViewActive
                                      ? resolveCharacterActionRootPatch(currentEvaluated, transform)
                                      : transform;
                                    const patch: {
                                      x?: number;
                                      y?: number;
                                      scaleX?: number;
                                      scaleY?: number;
                                      rotationDeg?: number;
                                    } = {};
                                    if (
                                      root.x !== undefined &&
                                      (!currentEvaluated || Math.abs(root.x - currentEvaluated.x) > 1e-5)
                                    ) {
                                      patch.x = root.x;
                                    }
                                    if (
                                      root.y !== undefined &&
                                      (!currentEvaluated || Math.abs(root.y - currentEvaluated.y) > 1e-5)
                                    ) {
                                      patch.y = root.y;
                                    }
                                    if (
                                      root.scaleX !== undefined &&
                                      (!currentEvaluated || Math.abs(root.scaleX - currentEvaluated.scaleX) > 1e-5)
                                    ) {
                                      patch.scaleX = root.scaleX;
                                    }
                                    if (
                                      root.scaleY !== undefined &&
                                      (!currentEvaluated || Math.abs(root.scaleY - currentEvaluated.scaleY) > 1e-5)
                                    ) {
                                      patch.scaleY = root.scaleY;
                                    }
                                    if (
                                      !currentEvaluated ||
                                      Math.abs(
                                        transform.rotationDeg - currentEvaluated.rotationDeg,
                                      ) > 1e-5
                                    ) {
                                      patch.rotationDeg = transform.rotationDeg;
                                    }
                                    if (Object.keys(patch).length > 0) {
                                      layerStore.applyMotionTransform(
                                        layerId,
                                        liveUi.currentTimeMs,
                                        reviewOpen || liveUi.layerMotionAutoKey,
                                        patch,
                                      );
                                    }
                                    setInteractionStatus(
                                      `图层变换已提交：缩放 ${transform.scaleX.toFixed(3)}×${transform.scaleY.toFixed(3)}，旋转 ${transform.rotationDeg.toFixed(1)}°。`,
                                    );
                                  }
                                : undefined
                            }
                            onCommitTransform={(layerId, transform) => {
                              if (!canCommitCanvasEdit(stageLayer)) {
                                throw new Error(
                                  rejectTemporalCanvasEdit(
                                    layer.source.kind === 'animation',
                                  ),
                                );
                              }
                              layerStore.updateTransform(layerId, transform);
                              setInteractionStatus(
                                `图层变换已提交：缩放 ${transform.scale.toFixed(3)}，旋转 ${transform.rotationDeg.toFixed(1)}°。`,
                              );
                            }}
                            onError={setInteractionStatus}
                            onSelect={(layerId, nodeId, modifiers) => {
                              if (activeScenePreview) return;
                              if (pickingParent) {
                                try {
                                  layerStore.setParent(pickingParent.childId, layerId, timelineUiStore.getSnapshot().currentTimeMs);
                                  setParentPick(null);
                                } catch (error) {
                                  setInteractionStatus(error instanceof Error ? error.message : '无法设置父级图层。');
                                }
                                return;
                              }
                              if (armAssembly?.target.layerId === layerId) {
                                pickArmPart(layerId, adaptivePartIdForNodeId(nodeId ?? null));
                                return;
                              }
                              if (flaGraphicEditScope && selectedFlaGraphicTarget?.layerId !== layerId) {
                                setFlaGraphicEditScope(null);
                                setSelectedFlaGraphicNodePath(null);
                              }
                              if (!render.isBackground && (modifiers?.ctrlKey || modifiers?.metaKey || modifiers?.shiftKey)) {
                                selectionStore.toggleLayerSelection(layerId);
                                const count = selectionStore.getSelectedLayerIds().length;
                                setInteractionStatus(count > 1 ? `已选 ${count} 个图层。` : '已更新选区。');
                                return;
                              }
                              if (!render.isBackground && modifiers?.source !== 'drag-start' &&
                                  !modifiers?.ctrlKey && !modifiers?.metaKey && !modifiers?.shiftKey &&
                                  !activeCharacterInstanceScope && !flaGraphicEditScope && shot) {
                                const pointer = konvaStageRef.current?.getPointerPosition();
                                if (pointer) {
                                  const previous = stagePickCycleRef.current;
                                  const sameSpot = previous?.key === stagePickContextKey &&
                                    Math.hypot(pointer.x - previous.point.x, pointer.y - previous.point.y) <= 6;
                                  const directHits = visibleHits(pointer);
                                  const stackIds = sameSpot && previous.stackIds.length > 0
                                    ? previous.stackIds
                                    : stageHitLayerStack(pointer, directHits);
                                  const currentInStack = sameSpot && selectedLayerId !== null && stackIds.includes(selectedLayerId);
                                  if ((currentInStack || modifiers?.altKey) && stackIds.length > 1) {
                                    const nextLayerId = pickNextLayerInStack(
                                      stackIds,
                                      currentInStack ? selectedLayerId : layerId,
                                    ) ?? layerId;
                                    stagePickCycleRef.current = { key: stagePickContextKey, point: pointer, stackIds };
                                    selectionStore.select(nextLayerId);
                                    selectionStore.selectCharacterNode(null);
                                    setInteractionStatus(describePickedStatus(nextLayerId, stackIds, '已切到'));
                                    return;
                                  }
                                  stagePickCycleRef.current = { key: stagePickContextKey, point: pointer, stackIds };
                                  if (stackIds[0] !== layerId && directHits !== null) {
                                    if (!stackIds[0]) clearCanvasSelection();
                                    else {
                                      selectionStore.select(stackIds[0]);
                                      selectionStore.selectCharacterNode(null);
                                      setInteractionStatus(describePickedStatus(stackIds[0], stackIds, '已选择'));
                                    }
                                    return;
                                  }
                                }
                              }
                              if (render.isBackground) {
                                selectionStore.selectExplicit(layerId);
                              } else {
                                selectionStore.select(layerId);
                              }
                              if (instanceHasParts && !scopedLayer) {
                                // The ordinary click belongs to the whole Character Layer.
                                selectionStore.selectCharacterNode(null);
                              } else {
                                const target = nodeId ?? characterView?.nodes.find((node) => node.id === 'root')?.id;
                                if (target) selectionStore.selectCharacterNode(target);
                                if (nodeId) {
                                  timelineUiStore.revealCharacterMotionPart();
                                  onCharacterPartSelected?.();
                                }
                              }
                              const activeStack = stagePickCycleRef.current?.key === stagePickContextKey
                                ? stagePickCycleRef.current.stackIds
                                : [];
                              setInteractionStatus(describePickedStatus(layerId, activeStack, '已选择'));
                            }}
                            render={
                               outsideInstance || activeOpacityPreview?.layerId === layer.id
                                 ? {
                                     ...render,
                                     opacity: (activeOpacityPreview?.layerId === layer.id
                                       ? activeOpacityPreview.opacity : render.opacity) * (outsideInstance ? 0.42 : 1),
                                   }
                                 : render
                             }
                            positionAuthoringSession={
                               !playbackActive && !displayCamera && !cameraTool && !stageLayer.evaluated.parentSpace &&
                               positionAuthoringSnapshot?.layerId === layer.id &&
                               selectedLayerId === layer.id
                                 ? positionAuthoringSession
                                 : null
                             }
                            positionAuthoringShakeOffset={
                               positionAuthoringSnapshot?.layerId === layer.id &&
                               selectedLayerId === layer.id
                                 ? temporalCanvasModel?.positionAuthoringShakeOffset
                                 : null
                             }
                            effectStack={stageLayer.visual?.adjustedEffects ?? stageLayer.evaluated.effectStack}
                            historyAssets={snapshot?.project.assets}
                            effects={activeEffects?.layerId === layer.id ? activeEffects.effects : layer.visualEffects}
                            pinWarp={pinWarp}
                            pinWarpEditing={pinWarpEditing}
                            selected={!activeScenePreview?.followPlayhead && selectedLayerIds.includes(layer.id)}
                            visualSourceKeys={
                              temporalCanvasModel?.visualSourceKeysByLayer.get(
                                layer.id,
                              )
                            }
                            hiddenCharacterPartIds={hiddenCharacterPartIds}
                            visual={visual}
                          />
                          </StageLayerSpace>
                        );
                        if (canPlaceDraft && activeScenePreview) {
                          return <Group key={render.id} draggable onDragEnd={event => {
                            if (event.target !== event.currentTarget) return;
                            const delta = event.currentTarget.position();
                            event.currentTarget.position({ x: 0, y: 0 });
                            if (scenePreviewStore.getSnapshot() !== activeScenePreview) return;
                            activeScenePreview.placeLayer?.(layer.id, layer.x + delta.x, layer.y + delta.y);
                          }}>{content}</Group>;
                        }
                        if (maskLayerEditing) {
                          // The mask Layer is authoring-only output, but stays
                          // selectable/editable on the Canvas as a dimmed aid.
                          return (
                            <Group key={render.id} opacity={0.35}>
                              {content}
                            </Group>
                          );
                        }
                        return (
                          <Fragment key={render.id}>
                          <CoverageMaskClipGroup clip={coverageClip}>
                            {content}
                          </CoverageMaskClipGroup>
                          {renderCanvasFrontOverlays()}
                          </Fragment>
                        );
                      });
                    })()
                    : null}
                  </Group>
                  {!playbackActive && !displayCamera && !activeScenePreview && snapshot
                    ? stageModel?.layers.map(({ layer, render, visual }) => {
                      const source = layer.source;
                      const actor = source.kind === 'character'
                        ? snapshot.project.characters.find(c => c.id === source.characterId && c.appearanceStatus === 'placeholder')
                        : undefined;
                      if (!actor || !visual || render.opacity <= 0) return null;
                      const bounds = visual.combinedLocalBounds;
                      return <Text key={layer.id} name="editor-placeholder-name" listening={false} text={actor.name}
                        x={render.x - 100} y={render.y + (bounds.y + bounds.height) * Math.abs(render.scaleY) + 8}
                        width={200} ellipsis wrap="none" align="center" fontSize={18} fill="#efe9df"
                        shadowColor="#080a10" shadowBlur={3} />;
                    })
                    : null}
                  <SubtitleStack captions={activeCaptions} />
                  </>
                  )}
                </KonvaLayer>
                <KonvaLayer
                  listening
                  name="transformer-overlay-layer"
                  ref={configureEditorLayer}
                >
                  {!playbackActive && !displayCamera && !cameraTool && !activeScenePreview &&
                    selectedStageLayer?.layer.contactMarks?.map(mark => {
                      const matrix = characterEndEffectorLayerStageMatrix(selectedStageLayer.evaluated, { x: 0, y: 0 });
                      const start = pointThroughContactMatrix(matrix, mark.start);
                      const end = mark.end && pointThroughContactMatrix(matrix, mark.end);
                      const stroke = readCanvasControlColor('action-primary');
                      const unit = 1 / Math.max(0.05, transform.scale);
                      return <Group key={mark.id} listening={false} name="scene-contact-mark">
                        {end && <Line points={[start.x, start.y, end.x, end.y]} stroke={stroke} strokeWidth={2 * unit} />}
                        <Circle x={start.x} y={start.y} radius={3 * unit} fill={stroke} />
                        {end && <Circle x={end.x} y={end.y} radius={3 * unit} fill={stroke} />}
                      </Group>;
                    })}
                  {dynamicToolGuide && !playbackActive && !displayCamera && !cameraTool && !creativePick &&
                    <DynamicToolStageGuide guide={dynamicToolGuide} scale={transform.scale} />}
                  {activeStaticArray && !cameraTool && (!displayCamera || arrayProjection) && (
                    <StageLayerSpace projection={displayCamera ? arrayProjection ?? undefined : undefined}>
                      <StaticArrayStageOverlay draft={activeStaticArray} scale={transform.scale *
                        (displayCamera && arrayProjection ? Math.abs(arrayProjection.scaleX) : 1)} />
                    </StageLayerSpace>
                  )}
                  {activeCurveMotion && !cameraTool && (!displayCamera || curveMotionProjection) ? (
                    <StageLayerSpace projection={displayCamera ? curveMotionProjection ?? undefined : undefined}>
                      <CurveMotionStageOverlay draft={activeCurveMotion} scale={transform.scale *
                        (displayCamera && curveMotionProjection ? Math.abs(curveMotionProjection.scaleX) : 1)} />
                    </StageLayerSpace>
                  ) : null}
                  {marqueeDraft &&
                  (Math.abs(marqueeDraft.currentX - marqueeDraft.startX) >= 4 ||
                    Math.abs(marqueeDraft.currentY - marqueeDraft.startY) >= 4) ? (
                    <Rect
                      dash={[8, 6]}
                      fill="rgba(84, 205, 243, 0.14)"
                      height={Math.abs(marqueeDraft.currentY - marqueeDraft.startY)}
                      listening={false}
                      name="canvas-marquee-rect"
                      stroke="#54cdf3"
                      strokeWidth={2 / Math.max(0.1, transform.scale)}
                      width={Math.abs(marqueeDraft.currentX - marqueeDraft.startX)}
                      x={Math.min(marqueeDraft.startX, marqueeDraft.currentX)}
                      y={Math.min(marqueeDraft.startY, marqueeDraft.currentY)}
                    />
                  ) : null}
                  {!activeScenePreview && !cameraTool && !pickingParent && selectedLayerIds.length <= 1 && transformerVisible && selectedStageLayer && selectedLayerProjection ? (
                    selectedStageLayer.evaluated.parentSpace && !structuredTransformerVisible ? (
                      <StageLayerSpace space={selectedStageLayer.evaluated.parentSpace} projection={displayCamera ? selectedLayerProjection : undefined}>
                        <ParentLayerTransformer
                          key={`${projectInstanceId}:${selectedStageLayer.layer.id}:${snapshot?.revision}:${timelineUi.currentTimeMs}`}
                          nodeRef={getLayerNodeRef(selectedStageLayer.layer.id)}
                          render={selectedStageLayer.render}
                          rootScale={selectedStageLayer.evaluated}
                          viewportScale={transform.scale}
                          bounds={selectedStageLayer.visual.combinedLocalBounds}
                          onCommit={(patch) => {
                            if (!canCommitCanvasEdit(selectedStageLayer)) return;
                            try {
                              const live = timelineUiStore.getSnapshot();
                              layerStore.applyMotionTransform(
                                selectedStageLayer.layer.id,
                                live.currentTimeMs,
                                reviewOpen || live.layerMotionAutoKey,
                                resolveCharacterActionRootPatch(selectedStageLayer.evaluated, patch),
                              );
                            } catch (error) {
                              setInteractionStatus(error instanceof Error ? error.message : '无法修改图层变换。');
                            }
                          }}
                        />
                      </StageLayerSpace>
                    ) : <LayerTransformer
                      locked={
                        selectedStageLayer.layer.locked ||
                        (structuredTransformerVisible && !selectedStructuredNodeCanTransform)
                      }
                      nodeBindingKey={structuredTransformerVisible
                        ? selectedFlaGraphicNodePathKey ?? ''
                        : selectedStageLayer.layer.id}
                      nodeRef={structuredTransformerVisible
                        ? flaGraphicEditSelectedNodeRef
                        : getLayerNodeRef(selectedStageLayer.layer.id)}
                      transformerRef={structuredTransformerVisible
                        ? flaGraphicEditTransformerRef
                        : undefined}
                      scale={structuredTransformerVisible
                        ? selectedStructuredNodeScales?.scaleX ?? selectedStageLayer.render.scaleX
                        : selectedStageLayer.render.scaleX}
                      scaleY={structuredTransformerVisible
                        ? selectedStructuredNodeScales?.scaleY
                        : Math.abs(selectedStageLayer.render.scaleY)}
                      viewportScale={transform.scale}
                      selected
                    />
                  ) : null}
                </KonvaLayer>
                {cameraTool && snapshot && shot ? (
                  <KonvaLayer>
                    <ShotCameraFrame
                      key={`${projectInstanceId}:${shot.id}:${snapshot.revision}:${timelineUi.currentTimeMs}`}
                      pose={evaluateManualCamera(effectiveCameraShot ?? shot, effectiveCameraTimeMs)}
                      onCommit={(pose) => {
                        try {
                          commitCameraFrame(snapshot, shot.id, timelineUi.currentTimeMs, pose);
                        } catch {
                          setInteractionStatus('无法修改相机。请重试。');
                        }
                      }}
                    />
                  </KonvaLayer>
                ) : null}
              </Stage>
              <canvas
                ref={directCanvasRef}
                data-editor-direct-canvas="true"
                style={{
                  position: 'absolute',
                  inset: 0,
                  display: directPlaybackActive ? 'block' : 'none',
                  width: displaySized ? '100%' : stageWidth,
                  height: displaySized ? '100%' : stageHeight,
                  pointerEvents: 'none',
                }}
              />
              {armAssembly && !waitingForArmVisual && !armVisualUnavailable ? <CharacterArmAssemblyOverlay assembly={armAssembly} scale={transform.scale}
                update={next => setAssembly?.(current => current === armAssembly ? next : current)} /> : null}
              {characterBonePoseVisible && snapshot && shot && selectedStageLayer && editableBoneCharacter ? (
                <CharacterBonePoseOverlay
                  key={JSON.stringify([projectInstanceId, shot.id, selectedStageLayer.layer.id])}
                  camera={displayCamera}
                  character={editableBoneCharacter}
                  disabled={selectedStageLayer.layer.locked}
                  evaluated={selectedStageLayer.evaluated}
                  layer={selectedStageLayer.layer}
                  scale={transform.scale}
                  selectedBoneId={selectedBoneId}
                  selectedBoneIds={characterInstanceSelection?.kind === 'bone' ? characterInstanceSelection.ids : undefined}
                  scopedSelection={Boolean(activeCharacterInstanceScope)}
                  scopedAutoKey={timelineUi.characterMotionAutoKey}
                  showGuides={showScopedBoneGuides}
                  shot={shot}
                  snapshot={snapshot}
                  timeMs={resolveTimelineFrameTime(timelineUi.currentTimeMs, shot.durationMs)}
                  onError={setInteractionStatus}
                  onPreviewProject={setCharacterBonePreviewProject}
                  onSelectBone={selectBoneForPose}
                  onStatus={setInteractionStatus}
                />
              ) : null}
              {!activeScenePreview && snapshot && shot && selectedStageLayer &&
                  selectedStageLayer.layer.source.kind === 'character' &&
                  (shot.timelineMarkers ?? []).some(marker => marker.footContact?.layerId === selectedStageLayer.layer.id) ? (
                <FootSupportCanvasOverlay
                  camera={displayCamera}
                  character={snapshot.project.characters.find(c =>
                    selectedStageLayer.layer.source.kind === 'character' && c.id === selectedStageLayer.layer.source.characterId)}
                  evaluated={selectedStageLayer.evaluated}
                  fps={snapshot.project.fps}
                  frame={frameIndexForTimeMs(
                    resolveTimelineFrameTime(timelineUi.currentTimeMs, shot.durationMs, snapshot.project.fps),
                    snapshot.project.fps,
                  )}
                  layer={selectedStageLayer.layer}
                  scale={transform.scale}
                  shot={shot}
                />
              ) : null}
              {snapshot && shot && selectedLayerId && activeCharacterInstanceScope && characterInstanceTool === 'bones' &&
                  scopedArmChain && scopedArmTool.active && !scopedArmUnavailable && !selectedStageLayer?.evaluated.parentSpace ? (
                <CharacterArmHandle
                  key={JSON.stringify(['instance', projectInstanceId, shot.id, selectedLayerId, scopedArmChain.id, timelineUi.currentTimeMs, snapshot.revision])}
                  snapshot={snapshot} chainId={scopedArmChain.id} tipLabel={characterArmChainLabels(scopedArmChain.kind).handle}
                  address={{ shotId: shot.id, layerId: selectedLayerId,
                    timeMs: resolveTimelineFrameTime(timelineUi.currentTimeMs, shot.durationMs) }}
                  isCurrent={() => editorProjectStore.getEditingSnapshot() === snapshot &&
                    shotStore.getCurrentShotId() === shot.id &&
                    latestInstanceDropSession.current === instanceDropSession &&
                    selectionStore.getCharacterInstanceEditScope() === activeCharacterInstanceScope &&
                    selectionStore.getCharacterInstanceTool() === 'bones' &&
                    scopedArmTool.isActiveCurrent() && scopedArmTool.getLiveChainId?.() === armChainId &&
                    timelineUiStore.getSnapshot().characterMotionAutoKey &&
                    timelineUiStore.getSnapshot().currentTimeMs === timelineUi.currentTimeMs}
                />
              ) : null}
              {snapshot && shot && selectedLayerId && !playbackActive && !rigToolsSuspended && !armAssembly && !activeCharacterInstanceScope && !selectedBoneId && !displayCamera && !cameraTool && !selectedStageLayer?.evaluated.parentSpace ? <CharacterArmHandle
                key={JSON.stringify([projectInstanceId, shot.id, selectedLayerId, armChainId, timelineUi.currentTimeMs, snapshot.revision])}
                snapshot={snapshot}
                chainId={armChainId}
                tipLabel={characterArmChainLabels(selectedArmChain?.kind).handle}
                address={{ shotId: shot.id, layerId: selectedLayerId,
                  timeMs: resolveTimelineFrameTime(timelineUi.currentTimeMs, shot.durationMs) }}
              /> : null}
            </div>
            {dropPreview ? (
              <div
                className="canvas-drop-ghost"
                data-testid="canvas-drop-ghost"
                style={{
                  left: dropPreview.point.x,
                  top: dropPreview.point.y,
                }}
              >
                <strong>{dropPreview.trial ? (dropPreview.trialLabel ?? '镜头试摆') + '（不写入）' : dropPreview.replacementLabel ?? '放置图层'}</strong>
                <span>
                  x {dropPreview.point.x.toFixed(1)} · y{' '}
                  {dropPreview.point.y.toFixed(1)}
                </span>
              </div>
            ) : null}
            {missingBackground ? (
              <div
                className="canvas-stage-message canvas-stage-warning canvas-stage-pending"
                data-testid="canvas-background-warning"
                role="alert"
              >
                <strong>背景预览不可用</strong>
                <span>
                  请在素材库检查或替换背景素材。
                </span>
              </div>
            ) : null}
            {(hasRequiredVisualFailure || hasMouthVisualDegradation || hasExpressionOriginalFallback) ? (
              <div
                className="canvas-stage-message canvas-stage-warning"
                data-testid="canvas-visual-failure-warning"
                data-visual-warning-kind={
                  hasRequiredVisualFailure ? 'failed' : 'degraded'
                }
              >
                <strong>
                  {hasRequiredVisualFailure
                    ? hasRequiredCharacterFailure
                      ? '角色素材读取失败'
                      : '素材读取失败'
                    : hasExpressionOriginalFallback
                      ? '表情素材不可用，已显示原脸。'
                    : hasMouthExpressionFallback
                      ? '张嘴表情不可用，已暂时显示当前表情'
                      : '张嘴表情不可用，正在准备当前表情'}
                </strong>
                {hasRequiredVisualFailure || !hasExpressionOriginalFallback ? <span>
                  {hasRequiredVisualFailure
                    ? hasRequiredCharacterFailure
                      ? '当前角色画面不可用，请检查素材后重试。'
                      : '当前画面素材不可用，请检查素材后重试。'
                    : hasMouthExpressionFallback
                      ? '素材恢复后会自动更新。'
                      : '当前表情准备完成后会自动更新。'}
                </span> : null}
              </div>
            ) : null}
            {showRoutineVisualPending ? (
              <div
                className="canvas-stage-message canvas-stage-pending"
                data-testid="canvas-visual-warning"
                data-visual-warning-kind="pending"
                role="status"
              >
                <span>正在准备素材…</span>
              </div>
            ) : null}
            <span
              hidden
              data-transform-mode={transform.mode}
              data-testid="canvas-transform-contract"
            />
          </>
        )}
      </CanvasViewport>
      <output
        className="canvas-interaction-status"
        data-testid="canvas-interaction-status"
        hidden
      >
        {interactionStatus}
      </output>
      {subtitleStackNeedsRoom(activeCaptions, stageHeight) && (
        <span className="p63-subtitle-room-warning" role="status">字幕空间不足，请调整位置、字号或显示时间。</span>
      )}
      {confirmDialog}
    </section>
  );
}
