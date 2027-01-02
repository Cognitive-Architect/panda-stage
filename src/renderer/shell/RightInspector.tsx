import { resolveEffectiveRig } from '../../domain/selectors/layerCharacterAppearance';
import { isIndependentMouthPart } from '../../domain/character-bone-pose';
import { PropGroupControl } from '../features/properties/PropGroupControl';
import { PathGlowControl } from '../features/properties/PathGlowControl';
import { AppearanceTurnControl } from '../features/properties/AppearanceTurnControl';
import { GazeFollowControl } from '../features/properties/GazeFollowControl';
import { CameraBorrowControl } from '../features/canvas/CameraBorrowControl';
import { KneeAuditionControl, type KneePoseHandoff } from '../features/properties/KneeAuditionControl';
import { PartSourceEvidenceDetails } from '../features/assets/PartSourceEvidenceDetails';
import { DoorGripControl } from '../features/properties/DoorGripControl';
import { FacePlacementCopyControl } from '../features/properties/FacePlacementCopyControl';
import { PropHandoffControl } from '../features/properties/PropHandoffControl';
import { PropReboundControl } from '../features/properties/PropReboundControl';
import type { Project } from '../../domain/models/project';
import { SeatSupportControl } from '../features/properties/SeatSupportControl';
import { CharacterReachControl } from '../features/properties/CharacterReachControl';
import { PerformanceRangeBakeControl } from '../features/properties/PerformanceRangeBakeControl';
import { LayerProceduralMotionControl } from '../features/properties/LayerProceduralMotionControl';
import { LayerEffectStackControl } from '../features/properties/LayerEffectStackControl';
import { GenesisVisualControls } from '../features/properties/GenesisVisualControls';
import { characterPartInstanceBaseVisualSource } from '../../domain/services/CharacterPartInstanceService';
import { hasAdaptiveBasis } from '../../domain/models/animationCore';
import { ShotCameraControls } from '../features/canvas/ShotCameraControls';
import { InspectorNumericFields } from '../ui/NumericField';
import type { ShotCameraCurveDraft } from '../features/canvas/ShotCameraCurveDraft';
import { SetCanvasPropertyPreviewContext } from '../features/properties/CanvasPropertyPreview';
import { StandaloneAudioInspector } from '../features/properties/StandaloneAudioInspector';
import { audioClipSelectionStore } from '../stores/audioClipSelectionStore';
import {
  useEffect,
  useLayoutEffect,
  useContext,
  useCallback,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  characterBoneProtectedPartIds,
  isFlaGraphicDefinition,
  supportsAnimationFrameSwitch,
  isLegacyCharacterImageLayer,
  resolveCharacterPartVisualSource,
  resolveCharacterPartInstanceVisualSelection,
  resolveCharacterPartAttachmentAtTime,
  resolveTimelineFrameTime,
  type Asset,
  type CharacterFaceGraphicSource,
  type CharacterPartVisualSource,
  type Layer,
} from '../../domain';
import type { EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { selectionStore } from '../stores/selectionStore';
import { shotStore } from '../stores/shotStore';
import { dialogueSelectionStore } from '../stores/dialogueSelectionStore';
import {
  thumbnailStateFromResponse,
  type ThumbnailState,
} from '../features/assets/AssetCard';
import { ShotLayerListPanel } from '../features/properties/ShotLayerListPanel';
import {
  analyzeLayerDeleteImpact,
  sameLayerDeleteImpact,
  type LayerDeleteImpact,
} from '../features/properties/layerDeleteSafety';
import { layerStore } from '../stores/layerStore';
import { LayerDepthControl } from '../features/properties/LayerDepthControl';
import { LayerParentControl } from '../features/properties/LayerParentControl';
import { ImageTransformKeyControl } from '../features/properties/ImageTransformKeyControl';
import { CharacterInstanceBatchProperties } from '../features/properties/CharacterInstanceBatchProperties';
import { CharacterProfessionalAssemblyEntry } from '../features/characters/CharacterProfessionalAssemblyEntry';
import { CharacterPartGraphicEntry } from '../features/characters/CharacterPartGraphicEntry';
import { CharacterPartInstanceSourceControl } from '../features/properties/CharacterPartInstanceSourceControl';
import { CharacterPartTransformPanel } from '../features/properties/CharacterPartTransformPanel';
import { CharacterMotionInspectorSection } from '../features/properties/CharacterMotionInspectorSection';
import { CharacterControllerInspectorSection } from '../features/properties/CharacterControllerInspectorSection';
import { CharacterSkinInspectorSection } from '../features/properties/CharacterSkinInspectorSection';
import {
  adaptivePartIdForNodeId,
  characterBoneDisplayName,
  resolveCharacterBoneList,
  isCharacterNodeMotionEditable,
  resolveCharacterView,
  type CharacterNodeId,
} from '../features/characters/characterView';
import { VisibleBoundsThumbnail } from '../features/characters/VisibleBoundsThumbnail';
import { timelineUiStore } from '../features/timeline/timelineUiStore';
import { GraphicPaletteButton } from '../features/properties/GraphicPaletteDialog';
import { GraphicWorkshopButton } from '../features/properties/GraphicWorkshopDialog';
import { FlaGraphicInspectorPreview } from '../features/properties/FlaGraphicInspectorPreview';
import { GraphicFrameAtTimeControl, useGraphicFrameTarget } from '../features/properties/GraphicFrameAtTimeControl';
import { FlaGraphicStructureTree } from '../features/properties/FlaGraphicStructureTree';
import { useStructuredGraphicSelection } from '../features/properties/useStructuredGraphicSelection';
import { AnimationPlaybackControls } from '../features/properties/AnimationPlaybackControls';
import { ExpressionAtTimeControl } from '../features/properties/ExpressionAtTimeControl';
import { CharacterActionAtTimeControl } from '../features/properties/CharacterActionAtTimeControl';
import { BatchLayerControls } from '../features/properties/BatchLayerControls';
import { BatchPropertyControls } from '../features/properties/BatchPropertyControls';
import { LayerEffectsPreviewControl } from '../features/properties/LayerEffectsPreviewControl';
import { OrdinaryPositionCompositionControl } from '../features/properties/OrdinaryPositionCompositionControl';
import { OrdinaryPopShakeControl } from '../features/properties/OrdinaryPopShakeControl';
import { LayerCoverageMaskControl } from '../features/properties/LayerCoverageMaskControl';
import { PinWarpControl } from '../features/properties/PinWarpControl';
import { ActorPerformanceOptions } from '../features/properties/ActorPerformanceOptions';
import { CharacterProfessionalTools } from '../features/properties/CharacterProfessionalTools';
import { CharacterBoneControl } from '../features/properties/CharacterBoneControl';
import { GraphicFacePreview } from '../features/characters/GraphicFacePicker';
import { DialogueInspector } from '../features/dialogue/DialogueInspector';
import { TimelineKeyframeInspector } from '../features/properties/TimelineKeyframeInspector';
import { SharedSceneInspectorSection } from '../features/shots/SharedSceneInspectorSection';
import { Button, DecorativeIcon, IconButton } from '../ui';
import { PortraitPropertiesSections, type InspectorPropertyGroups } from './PortraitPropertiesSections';
import * as Menu from '@radix-ui/react-dropdown-menu';
import {
  ArrowLeft,
  Bone,
  ImageIcon,
  Layers3,
  MoreHorizontal,
  PinOff,
  SlidersHorizontal,
  UserRound,
  X,
} from 'lucide-react';

// Issue 109's existing Electron receipt measures the right column by this
// stable selector. Keep the selector as a non-visual alias on the real
// inspector so the receipt can migrate without introducing a second surface.

export type RightInspectorSelectionState =
  | 'empty'
  | 'invalid'
  | 'background'
  | 'selected'
  | 'locked';

export interface RightInspectorSelection {
  state: RightInspectorSelectionState;
  layer: Layer | null;
  message: string;
}

export interface RightInspectorLayerSummary {
  asset: Asset | null;
  typeLabel: string;
  graphicSource?: CharacterFaceGraphicSource;
  partVisualKind?: 'image' | 'fla-graphic';
}

function getInspectorLayerTypeLabel(typeLabel: string): string {
  switch (typeLabel) {
    case '角色图层':
      return '角色';
    case '图片素材图层':
      return '图片';
    case '音频素材图层':
      return '音频';
    default:
      return typeLabel;
  }
}

/**
 * Resolve the existing layer source into the small identity summary shown by
 * the portrait inspector. This is deliberately a pure projection over the
 * formal project snapshot; it does not introduce a second selection owner.
 */
export function getRightInspectorLayerSummary(
  snapshot: EditorProjectSnapshot | null,
  layer: Layer | null,
  partId?: string | null,
  nodeId?: CharacterNodeId | null,
  effectivePartSource?: CharacterPartVisualSource,
): RightInspectorLayerSummary {
  if (!layer || !snapshot) {
    return { asset: null, typeLabel: '图层' };
  }

  const source = layer.source;
  if (source.kind === 'composition') return { asset: null, typeLabel: '合成' };
  if (source.kind === 'control') return { asset: null, typeLabel: '控制层' };
  if (source.kind === 'asset') {
    const asset =
      snapshot.project.assets.find(
        (candidate) => candidate.id === source.assetId,
      ) ?? null;
    return {
      asset,
      typeLabel:
        asset?.kind === 'audio' ? '音频素材图层' : '图片素材图层',
    };
  }

  if (source.kind === 'animation') {
    const animation = snapshot.project.animations.find(
      (candidate) => candidate.id === source.animationId,
    );
    const firstFrameAssetId = animation?.frames[0]?.assetId;
    const asset =
      snapshot.project.assets.find(
        (candidate) => candidate.id === firstFrameAssetId,
      ) ?? null;
    return { asset, typeLabel: animation && 'kind' in animation && animation.kind === 'fla-graphic' && animation.structure ? '元件' : '正式动画图层' };
  }

  if (source.kind === 'video') {
    const asset =
      snapshot.project.assets.find(
        (candidate) => candidate.id === source.assetId,
      ) ?? null;
    return { asset, typeLabel: '内嵌视频图层' };
  }
  if (source.kind === 'particle') return { asset: null, typeLabel: '几何粒子发射器' };

  const character =
    snapshot.project.characters?.find(
      (candidate) => candidate.id === source.characterId,
    ) ?? null;
  const expressionCharacter =
    character && character.mode !== 'adaptive-parts' ? character : null;
  if (character?.mode === 'adaptive-parts' && partId) {
    const part = character.parts.find(candidate => candidate.partId === partId);
    const clip = hasAdaptiveBasis(layer.shotMotion) ? layer.shotMotion : undefined;
    const visualSource = effectivePartSource ?? layer.characterPartOverrides?.[partId]?.visual?.source
      ?? clip?.adaptiveBasis.parts.find(basis => basis.target.partId === partId)?.visualSource
      ?? (part ? resolveCharacterPartVisualSource(part) : undefined);
    const assetId = visualSource?.kind === 'image' ? visualSource.assetId
      : visualSource?.kind === 'fla-graphic' ? snapshot.project.animations.find(animation => animation.id === visualSource.animationId)?.frames[0]?.assetId
        : undefined;
    return {
      asset: snapshot.project.assets.find(candidate => candidate.id === assetId) ?? null,
      typeLabel: '角色图层',
      partVisualKind: visualSource?.kind,
      ...(visualSource?.kind === 'fla-graphic' && (effectivePartSource || layer.characterPartOverrides?.[partId]?.visual) ? {
        graphicSource: { kind: 'fla-graphic', animationId: visualSource.animationId, firstFrame: visualSource.poseFrameOrdinal ?? 0 },
      } : {}),
    };
  }
  const expression = expressionCharacter?.expressions.find(
    (candidate) => candidate.id === source.expressionId,
  );
  const assetId = expression?.assetId ?? expressionCharacter?.baseAssetId;
  const asset =
    snapshot.project.assets.find((candidate) => candidate.id === assetId) ??
    null;
  if (expression?.visualSource) {
    return {
      asset,
      typeLabel: '角色图层',
      graphicSource: expression.visualSource,
    };
  }
  if (character?.mode === 'composite' && nodeId === 'face') {
    return {
      asset,
      typeLabel: '角色图层',
      partVisualKind: 'image' as const,
    };
  }
  return { asset, typeLabel: '角色图层' };
}

function useRightInspectorThumbnail(
  snapshot: EditorProjectSnapshot | null,
  asset: Asset | null,
): ThumbnailState | null {
  const [thumbnail, setThumbnail] = useState<ThumbnailState | null>(null);

  useEffect(() => {
    if (!snapshot || !asset || asset.kind !== 'image') {
      setThumbnail(null);
      return undefined;
    }
    if (typeof window === 'undefined' || !window.pandaStage?.assets) {
      setThumbnail({ status: 'missing', reason: 'error' });
      return undefined;
    }

    let active = true;
    setThumbnail({ status: 'loading' });
    void window.pandaStage.assets
      .readThumbnail({
        projectRoot: snapshot.projectRoot,
        assetId: asset.id,
        sha256: asset.sha256,
      })
      .then((response) => {
        if (active) setThumbnail(thumbnailStateFromResponse(response));
      })
      .catch(() => {
        if (active) {
          setThumbnail({ status: 'missing', reason: 'error' });
        }
      });

    return () => {
      active = false;
    };
  }, [asset?.id, asset?.sha256, snapshot?.projectRoot]);

  return thumbnail;
}

export function getRightInspectorSelection(
  snapshot: EditorProjectSnapshot | null,
  currentShotId: string | null,
  selectedLayerId: string | null,
): RightInspectorSelection {
  if (!selectedLayerId) {
    return {
      state: 'empty',
      layer: null,
      message: '请在画布中选择一个对象。',
    };
  }

  const shot = snapshot?.project.shots.find(
    (candidate) => candidate.id === currentShotId,
  );
  const layer =
    shot?.layers.find((candidate) => candidate.id === selectedLayerId) ?? null;

  if (!shot || !layer) {
    return {
      state: 'invalid',
      layer: null,
      message: '当前图层选择已失效，请重新选择图层。',
    };
  }

  if (shot.backgroundLayerId === layer.id) {
    return {
      state: 'background',
      layer,
      message: layer.locked
        ? '背景已锁定。'
        : '',
    };
  }

  if (layer.locked) {
    return {
      state: 'locked',
      layer,
      message: '该图层已锁定，请先解锁再修改、排序或删除。',
    };
  }

  return {
    state: 'selected',
    layer,
    message: `已选择图层：${layer.name}`,
  };
}

export function focusLayerParentBinding(): void {
  const target = document.getElementById('layer-parent-control-anchor');
  const control = target?.querySelector<HTMLSelectElement>('select[aria-label="父级图层"]:enabled');
  if (!control || control.closest('[inert], [hidden]')) return;
  for (let section = control.closest<HTMLDetailsElement>('details:not([open])'); section;
    section = section.parentElement?.closest<HTMLDetailsElement>('details:not([open])') ?? null) {
    section.open = true;
  }
  control.scrollIntoView({ block: 'nearest' });
  control.focus();
}

export interface RightInspectorProps {
  layerListDocked?: boolean;
  editingSuspended?: boolean;
  autoCameraEnabled?: boolean;
  onClose?(): void;
  onPreviewDraft?(project: Project, startMs: number, fullProject?: boolean): void;
  onPreviewShot?(project: Project, shotId: string): void;
}

export function RightInspector({
  onClose,
  onPreviewDraft,
  onPreviewShot,
  layerListDocked = false,
  editingSuspended = false,
  autoCameraEnabled = false,
}: RightInspectorProps): React.JSX.Element {
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribePresentation,
    editorProjectStore.getEditingSnapshot,
  );
  const currentShotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
  );
  const selectedLayerId = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedLayerId,
  );
  const selectedLayerIds = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedLayerIds);
  const selectedDialogueId = useSyncExternalStore(
    dialogueSelectionStore.subscribe,
    dialogueSelectionStore.getSelectedDialogueId,
  );
  const selectedAudioClipId = useSyncExternalStore(audioClipSelectionStore.subscribe, audioClipSelectionStore.getSelectedAudioClipId);
  const selectedCameraOverrideId = useSyncExternalStore(shotStore.subscribe, shotStore.getSelectedCameraOverrideId);
  const selectedCameraKeyTime = useSyncExternalStore(shotStore.subscribe, shotStore.getSelectedCameraKeyTimeMs);
  const setCanvasPreview = useContext(SetCanvasPropertyPreviewContext);
  const previewCamera = useCallback((draft: ShotCameraCurveDraft | null) => {
    setCanvasPreview?.(draft ? { project: draft.project, instance: draft.projectInstanceId,
      revision: draft.revision, shotId: draft.shotId, layerId: null,
      timeMs: timelineUiStore.getSnapshot().currentTimeMs, previewTimeMs: draft.timeMs } : null);
  }, [setCanvasPreview]);
  useEffect(() => {
    if (selectedLayerId || selectedDialogueId || selectedAudioClipId) shotStore.selectCameraKey(null);
  }, [selectedLayerId, selectedDialogueId, selectedAudioClipId]);
  const selectedNodeId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedCharacterNodeId);
  const selectedPartId = adaptivePartIdForNodeId(selectedNodeId);
  const instanceEditScope = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterInstanceEditScope);
  const instanceSelection = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterInstanceSelection);
  const selectedBoneId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedBoneId);
  const selectedActionId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedCharacterActionId);
  const partActionTarget = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterPartActionTarget);
  const motionUi = useSyncExternalStore(
    editingSuspended ? timelineUiStore.subscribeSettings : timelineUiStore.subscribeCommittedUi,
    timelineUiStore.getCommittedSnapshot,
  );
  const dialogueMode = Boolean(selectedDialogueId);
  const selection = getRightInspectorSelection(
    snapshot,
    currentShotId,
    selectedLayerId,
  );
  const legacyCharacterLayerSelected =
    snapshot !== null &&
    currentShotId !== null &&
    selection.layer !== null &&
    isLegacyCharacterImageLayer(
      snapshot.project,
      currentShotId,
      selection.layer.id,
    );
  const landscapeEmptyState =
    !dialogueMode && selection.state === 'empty';
  const backgroundLayerId =
    snapshot?.project.shots.find((candidate) => candidate.id === currentShotId)
      ?.backgroundLayerId ?? '';
  const currentShot = snapshot?.project.shots.find(
    (candidate) => candidate.id === currentShotId,
  );
  const characterView = snapshot ? resolveCharacterView(snapshot.project, selection.layer ?? undefined) : null;
  const selectedNode = characterView?.nodes.find(node => node.id === selectedNodeId);
  const canEditCharacterInstance = characterView?.nodes.some(node => node.role === 'part') === true;
  const editingCharacterInstance = Boolean(instanceEditScope && instanceEditScope.layerId === selection.layer?.id &&
    instanceEditScope.shotId === currentShot?.id);
  const instancePartBaseSource = selectedPartId && snapshot && currentShot && selection.layer && editingCharacterInstance
    ? characterPartInstanceBaseVisualSource(snapshot.project, { shotId: currentShot.id, layerId: selection.layer.id, partId: selectedPartId })
    : undefined;
  const instancePartOverride = selectedPartId && editingCharacterInstance
    ? selection.layer?.characterPartOverrides?.[selectedPartId]?.visual : undefined;
  const declaredInstanceCharacter = snapshot && instanceEditScope
    ? snapshot.project.characters.find(character => character.id === instanceEditScope.characterId)
    : undefined;
  const instanceCharacter = declaredInstanceCharacter?.mode === 'adaptive-parts' && selection.layer?.characterAppearance?.rig &&
    selection.layer.characterAppearance.rig.supplementVisibility ? resolveEffectiveRig(declaredInstanceCharacter, selection.layer) : declaredInstanceCharacter;
  const protectedInstancePart = Boolean(selectedPartId && instanceCharacter?.mode === 'adaptive-parts' &&
    characterBoneProtectedPartIds(instanceCharacter).has(selectedPartId));
  const independentMouth = Boolean(selectedPartId && instanceCharacter?.mode === 'adaptive-parts' &&
    isIndependentMouthPart(instanceCharacter, selectedPartId));
  const editableInstanceAppearance = !protectedInstancePart || (independentMouth && !motionUi.characterMotionAutoKey);

  const attachment = selectedPartId && editingCharacterInstance && currentShot && selection.layer && !protectedInstancePart
    ? resolveCharacterPartAttachmentAtTime(currentShot.timelineEvents, selection.layer.id, selectedPartId, motionUi.currentTimeMs)
    : undefined;
  const selectPartVisual = (active?: typeof attachment) =>
    !protectedInstancePart && snapshot && selection.layer && selectedPartId && instanceCharacter?.mode === 'adaptive-parts'
      ? resolveCharacterPartInstanceVisualSelection(snapshot.project, selection.layer, instanceCharacter, selectedPartId, active)
      : undefined;
  const effectivePartVisual = selectPartVisual(attachment);
  const instanceBaseSource = (attachment?.attachment.kind === 'source'
    ? selectPartVisual()?.visual : effectivePartVisual?.visual)?.source ?? instancePartBaseSource;
  const instancePartSource = effectivePartVisual?.visual?.source ?? instancePartBaseSource;
  const deformationIssue = effectivePartVisual?.deformationIssue;
  const snappedAttachmentTime = currentShot && motionUi.currentTimeMs < currentShot.durationMs
    ? resolveTimelineFrameTime(motionUi.currentTimeMs, currentShot.durationMs) : undefined;
  const legalAttachmentKeyFrame = currentShot !== undefined && snappedAttachmentTime !== undefined &&
    snappedAttachmentTime < currentShot.durationMs;
  const currentAttachmentPoint = legalAttachmentKeyFrame && editingCharacterInstance && selectedPartId && selection.layer && currentShot
    ? currentShot.timelineEvents.find(event => event.type === 'character-part-attachment' &&
      event.layerId === selection.layer!.id && event.partId === selectedPartId && event.startMs === snappedAttachmentTime)
    : undefined;
  const motionNode = isCharacterNodeMotionEditable(selectedNode) ? selectedNode : undefined;
  const layerSummary = getRightInspectorLayerSummary(
    snapshot,
    selection.layer,
    selectedPartId,
    selectedNodeId,
    editingCharacterInstance ? instancePartSource : undefined,
  );
  const structuredSelection = useStructuredGraphicSelection();
  const nestedPartGraphicActive = Boolean(structuredSelection.scope && structuredSelection.target?.partOccurrence);
  const ordinaryImage = selection.state !== 'background' &&
    selection.layer?.source.kind === 'asset' && layerSummary.asset?.kind === 'image';
  const source = selection.layer?.source;
  const graphicDefinition = source?.kind === 'animation'
    ? snapshot?.project.animations.find(animation => animation.id === source.animationId)
    : undefined;
  const graphicSelected = Boolean(graphicDefinition && isFlaGraphicDefinition(graphicDefinition));
  const graphicInstance = Boolean(!structuredSelection.scope && graphicSelected);
  const characterSelected = selection.layer?.source.kind === 'character';
  const dockedCharacter = characterSelected;
  const dockedPart = dockedCharacter && selectedNode?.role !== 'root' ? selectedNode : undefined;
  type DockedGroupTarget = 'image' | 'graphic' | 'animation' | 'character' | 'background';
  const dockedGroupTarget: DockedGroupTarget | null =
    ordinaryImage ? 'image'
    : graphicSelected ? 'graphic'
    : source?.kind === 'animation' ? 'animation'
    : selection.state === 'background' ? 'background'
    : dockedCharacter && !selectedBoneId && !dockedPart ? 'character'
    : null;
  const compactTarget = ordinaryImage ? 'image' : graphicInstance ? 'graphic' : null;
  const [groupsByTarget, setGroupsByTarget] = useState<
    Record<DockedGroupTarget, InspectorPropertyGroups>
  >({
    image: { transform: true, appearance: false, parent: false, effects: false, layers: false, playback: false },
    graphic: { transform: true, appearance: false, parent: false, effects: false, layers: false, playback: true },
    animation: { transform: true, appearance: false, parent: false, effects: false, layers: false, playback: true },
    character: { transform: true, appearance: false, parent: false, effects: false, layers: false, playback: false },
    background: { transform: false, appearance: false, parent: false, effects: false, layers: false, playback: false },
  });
  const rememberGroup = (group: keyof InspectorPropertyGroups, open: boolean, target = dockedGroupTarget) => {
    if (!target) return;
    setGroupsByTarget(previous => {
      const groups = previous[target];
      return groups[group] === open ? previous : { ...previous, [target]: { ...groups, [group]: open } };
    });
  };
  const selectionTypeLabel = selection.state === 'background'
    ? '背景'
    : getInspectorLayerTypeLabel(layerSummary.typeLabel);
  const selectionThumbnail = useRightInspectorThumbnail(
    snapshot,
    layerSummary.asset,
  );

  const audioClip = currentShot?.audioClips.find(clip => clip.id === selectedAudioClipId && (clip.role === 'bgm' || clip.role === 'sfx'));
  const cameraMode = Boolean(currentShot && !selectedLayerId && (selectedCameraKeyTime !== null || selectedCameraOverrideId));
  type DockedScrollContext = 'image' | 'graphic' | 'animation' | 'character' | 'background' | 'part' | 'bone' | 'dialogue' | 'audio' | 'camera';
  const scrollContext: DockedScrollContext | null = dialogueMode ? 'dialogue'
    : audioClip ? 'audio'
    : cameraMode ? 'camera'
    : dockedCharacter && selectedBoneId ? 'bone'
    : dockedPart ? 'part'
    : dockedGroupTarget;
  const drawerRef = useRef<HTMLDivElement>(null);
  const propertiesScrollTop = useRef<Record<DockedScrollContext, number>>({
    image: 0, graphic: 0, animation: 0, character: 0, background: 0, part: 0, bone: 0, dialogue: 0, audio: 0, camera: 0,
  });
  useLayoutEffect(() => {
    if (scrollContext && drawerRef.current) drawerRef.current.scrollTop = propertiesScrollTop.current[scrollContext];
  }, [scrollContext]);
  const [kneePoseHandoff, setKneePoseHandoff] = useState<KneePoseHandoff>();
  const consumeKneePoseHandoff = useCallback(() => setKneePoseHandoff(undefined), []);
  const [createControlError, setCreateControlError] = useState('');
  const [graphicPreviewOpen, setGraphicPreviewOpen] = useState(false);
  const [graphicStructureOpen, setGraphicStructureOpen] = useState(false);
  const [objectMenuError, setObjectMenuError] = useState<{ scope: string; message: string } | null>(null);
  const [pendingObjectDelete, setPendingObjectDelete] = useState<{
    projectInstanceId: number | null;
    shotId: string;
    layerId: string;
    impact: LayerDeleteImpact;
  } | null>(null);
  const openedObjectMenuScope = useRef<string | null>(null);
  const objectMenuScope = selection.layer && currentShot
    ? JSON.stringify([editorProjectStore.getProjectInstanceId(), snapshot?.revision, currentShot.id, selection.layer.id])
    : '';

  useEffect(() => {
    if (!pendingObjectDelete) return;
    const liveInstanceId = editorProjectStore.getProjectInstanceId();
    const targetLayer = currentShot?.layers.find(
      (candidate) => candidate.id === pendingObjectDelete.layerId,
    );
    if (
      editingSuspended ||
      !currentShot ||
      liveInstanceId !== pendingObjectDelete.projectInstanceId ||
      currentShot.id !== pendingObjectDelete.shotId ||
      selection.layer?.id !== pendingObjectDelete.layerId ||
      !targetLayer ||
      currentShot.backgroundLayerId === targetLayer.id ||
      targetLayer.locked
    ) {
      setPendingObjectDelete(null);
    }
  }, [currentShot, editingSuspended, pendingObjectDelete, selection.layer?.id, snapshot?.revision]);

  const activePendingObjectDelete =
    pendingObjectDelete &&
    !editingSuspended &&
    currentShot &&
    selection.layer &&
    pendingObjectDelete.projectInstanceId === editorProjectStore.getProjectInstanceId() &&
    pendingObjectDelete.shotId === currentShot.id &&
    pendingObjectDelete.layerId === selection.layer.id &&
    currentShot.backgroundLayerId !== selection.layer.id &&
    !selection.layer.locked
      ? pendingObjectDelete
      : null;

  const runObjectMenuAction = (action: (liveLayer: Layer, liveShot: NonNullable<typeof currentShot>) => void): void => {
    const liveSnapshot = editorProjectStore.getSnapshot();
    const liveShot = liveSnapshot?.project.shots.find(candidate => candidate.id === currentShot?.id);
    const liveLayer = liveShot?.layers.find(candidate => candidate.id === selection.layer?.id);
    if (
      editingSuspended ||
      !liveSnapshot ||
      !liveShot ||
      !liveLayer ||
      openedObjectMenuScope.current !== objectMenuScope ||
      liveSnapshot !== snapshot ||
      shotStore.getCurrentShotId() !== liveShot.id ||
      selectionStore.getSelectedLayerId() !== liveLayer.id
    ) return;
    try {
      action(liveLayer, liveShot);
      setObjectMenuError(null);
    } catch (cause) {
      setObjectMenuError({
        scope: objectMenuScope,
        message: cause instanceof Error ? cause.message : '对象操作失败。',
      });
    }
  };

  const confirmPendingObjectDelete = (): void => {
    if (!activePendingObjectDelete) return;
    const liveInstanceId = editorProjectStore.getProjectInstanceId();
    const liveSnapshot = editorProjectStore.getSnapshot();
    const liveShot = liveSnapshot?.project.shots.find(
      (candidate) => candidate.id === activePendingObjectDelete.shotId,
    );
    if (
      editingSuspended ||
      !liveSnapshot ||
      !liveShot ||
      liveInstanceId !== activePendingObjectDelete.projectInstanceId ||
      shotStore.getCurrentShotId() !== activePendingObjectDelete.shotId
    ) {
      setPendingObjectDelete(null);
      return;
    }
    const liveImpact = analyzeLayerDeleteImpact(liveShot, activePendingObjectDelete.layerId);
    if (!liveImpact || !liveImpact.canDelete) {
      setPendingObjectDelete(null);
      if (liveImpact?.blockedReason) {
        setObjectMenuError({ scope: objectMenuScope, message: liveImpact.blockedReason });
      }
      return;
    }
    if (liveImpact.requiresConfirmation && !sameLayerDeleteImpact(activePendingObjectDelete.impact, liveImpact)) {
      setPendingObjectDelete({ ...activePendingObjectDelete, impact: liveImpact });
      return;
    }
    try {
      layerStore.deleteLayer(
        activePendingObjectDelete.layerId,
        timelineUiStore.getSnapshot().currentTimeMs,
      );
      setPendingObjectDelete(null);
      setObjectMenuError(null);
    } catch (cause) {
      setPendingObjectDelete(null);
      setObjectMenuError({
        scope: objectMenuScope,
        message: cause instanceof Error ? cause.message : '删除图层失败。',
      });
    }
  };
  // The workbench Properties tab already names this panel. Leave the heading
  // available to the inspector landmark and its focus routing.
  const dockTitleVisible = layerListDocked && !dialogueMode;
  const inspectorHeading = (
    <div className={`right-inspector-heading${dockTitleVisible ? ' right-inspector-heading-has-dock-title' : ''}`}>
      <h2 className={dockTitleVisible ? 'sr-only' : undefined} id="right-inspector-heading" tabIndex={-1}>
        {dialogueMode ? '编辑字幕' : '属性'}
      </h2>
      {currentShot && !dialogueMode ? (
        <button type="button" data-ui-button data-ui-variant="secondary"
          onClick={() => {
            try {
              layerStore.createControl();
              setCreateControlError('');
            } catch (cause) {
              setCreateControlError(cause instanceof Error ? cause.message : '无法新建控制层。');
            }
          }}>新建控制层</button>
      ) : null}
      {createControlError ? <span role="alert">{createControlError}</span> : null}
      {onClose ? (
        <button
          aria-label="关闭属性"
          className="right-inspector-heading-close"
          data-testid="inspector-inline-close"
          onClick={onClose}
          title="关闭属性"
          type="button"
        >
          <DecorativeIcon
            className="right-inspector-heading-close-icon"
            icon={X}
            size={20}
          />
        </button>
      ) : null}
    </div>
  );

  const inspectorSelection = selection.state === 'empty' ? (
    <p className="right-inspector-docked-empty" data-testid="right-inspector-empty-state">
      在画布或图层列表中选择对象。
    </p>
  ) : (
    <section
      aria-live="polite"
      className="right-inspector-selection"
      data-selection-state={selection.state}
      data-testid="right-inspector-selection"
    >
      {selection.layer ? (
        <div
          className="right-inspector-selection-summary"
          data-testid="right-inspector-selection-summary"
        >
          <div className="right-inspector-selection-thumbnail">
            {layerSummary.graphicSource ? (
              <GraphicFacePreview source={layerSummary.graphicSource} label={selection.layer.name} />
            ) : selectionThumbnail?.status === 'ready' ? (
              <img alt="" src={selectionThumbnail.dataUrl} />
            ) : <DecorativeIcon size={16} icon={graphicInstance ? Layers3
                : selection.layer.source.kind === 'character' ? UserRound
                : selection.layer.source.kind === 'control' ? SlidersHorizontal
                : ImageIcon} />}
          </div>
          <div className="right-inspector-selection-copy" title={selection.layer.name}>
            <strong>{selection.layer.name}</strong>
            <span>{selectionTypeLabel}</span>
          </div>
          {graphicInstance && structuredSelection.target && structuredSelection.snapshot &&
            <GraphicPaletteButton key={structuredSelection.target.sessionKey} target={structuredSelection.target}
              snapshot={structuredSelection.snapshot} disabled={editingSuspended || selection.layer.locked} />}
          {!structuredSelection.scope && selection.state !== 'background' ? (
            <div className="right-inspector-selection-menu">
              <Menu.Root onOpenChange={open => { if (open) openedObjectMenuScope.current = objectMenuScope; }}>
                <Menu.Trigger asChild>
                  <IconButton
                    aria-label="对象操作"
                    title="对象操作"
                    data-testid="right-inspector-object-menu-trigger"
                    disabled={editingSuspended}
                    icon={<DecorativeIcon icon={MoreHorizontal} size={14} />}
                    type="button"
                    variant="secondary"
                  />
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Content className="workbench-menu asset-object-menu" align="end" collisionPadding={8}>
                    <Menu.Item
                      disabled={editingSuspended}
                      onSelect={() => runObjectMenuAction(liveLayer => layerStore.setLocked(liveLayer.id, !liveLayer.locked))}
                    >
                      {selection.layer.locked ? '解锁图层' : '锁定图层'}
                    </Menu.Item>
                    <Menu.Separator />
                    <Menu.Item
                      data-danger="true"
                      disabled={editingSuspended || selection.layer.locked}
                      onSelect={() => runObjectMenuAction((liveLayer, liveShot) => {
                        const impact = analyzeLayerDeleteImpact(liveShot, liveLayer.id);
                        if (!impact) return;
                        if (!impact.canDelete) {
                          throw new Error(impact.blockedReason ?? '图层当前无法删除。');
                        }
                        if (impact.requiresConfirmation) {
                          setPendingObjectDelete({
                            projectInstanceId: editorProjectStore.getProjectInstanceId(),
                            shotId: liveShot.id,
                            layerId: liveLayer.id,
                            impact,
                          });
                          return;
                        }
                        layerStore.deleteLayer(liveLayer.id, timelineUiStore.getSnapshot().currentTimeMs);
                      })}
                    >
                      删除图层
                    </Menu.Item>
                  </Menu.Content>
                </Menu.Portal>
              </Menu.Root>
            </div>
          ) : null}
        </div>
      ) : (
        <span
          className="right-inspector-selection-message"
          data-testid="right-inspector-selection-message"
        >
          {selection.message}
        </span>
      )}
      {selection.layer && !structuredSelection.target && selection.message && (selection.state !== 'selected') ? (
        <span
          className="right-inspector-selection-message"
          data-testid="right-inspector-selection-message"
        >
          {selection.message}
        </span>
      ) : null}
      {activePendingObjectDelete ? (
        <div
          className="right-inspector-delete-confirm"
          data-testid="right-inspector-delete-confirm"
          role="alert"
        >
          <p>{activePendingObjectDelete.impact.summary}</p>
          <div className="layer-order-actions">
            <button
              type="button"
              data-testid="right-inspector-delete-confirm-apply"
              data-ui-button
              data-ui-variant="danger"
              onClick={confirmPendingObjectDelete}
            >
              确认删除
            </button>
            <button
              type="button"
              data-testid="right-inspector-delete-confirm-cancel"
              data-ui-button
              data-ui-variant="secondary"
              onClick={() => setPendingObjectDelete(null)}
            >
              取消
            </button>
          </div>
        </div>
      ) : null}
      {objectMenuError?.scope === objectMenuScope ? (
        <p className="right-inspector-selection-error" role="alert">{objectMenuError.message}</p>
      ) : null}
      {snapshot && currentShot && selection.layer && <GraphicWorkshopButton key={selection.layer.id}
        snapshot={snapshot} shotId={currentShot.id} layer={selection.layer}
        partId={editingCharacterInstance ? selectedPartId ?? undefined : undefined} />}
      {snapshot && currentShot && selection.layer?.source.kind === 'asset' &&
        <GenesisVisualControls key={`${snapshot.projectRoot}:${currentShot.id}:${selection.layer.id}`} layer={selection.layer} />}
      {legacyCharacterLayerSelected ? (
        <aside
          aria-label="角色表情提示"
          className="right-inspector-character-layer-reminder"
          data-testid="right-inspector-character-layer-reminder"
          role="note"
        >
          <strong>仍是普通图片</strong>
          <span>已用于角色表情；要按角色使用，请从角色栏重新拖入。</span>
        </aside>
      ) : null}
    </section>
  );

  const effectsControl = snapshot && currentShot && selection.layer && selection.layer.id !== currentShot.backgroundLayerId ?
        <div key={String(editorProjectStore.getProjectInstanceId()) + currentShot.id + selection.layer.id}>
          <LayerEffectsPreviewControl snapshot={snapshot} shotId={currentShot.id} layer={selection.layer} />
          <PathGlowControl snapshot={snapshot} shot={currentShot} layer={selection.layer}
            timeMs={motionUi.currentTimeMs} suspended={editingSuspended} />
          {(selection.layer.source.kind !== 'control' || selection.layer.adjustment) && <LayerEffectStackControl shotId={currentShot.id} layer={selection.layer} />}
        </div> : null;
  const parentControl = snapshot && currentShot && selection.layer ? (
    <div id="layer-parent-control-anchor">
      <LayerParentControl
        key={`${currentShot.id}:${selection.layer.id}`}
        layer={selection.layer}
        shot={currentShot}
        project={snapshot.project}
      />
    </div>
  ) : null;
  const motionSection = snapshot && currentShot ? (
    <>
      <CharacterMotionInspectorSection project={snapshot.project} shot={currentShot} layerId={selectedLayerId} />
      <CharacterControllerInspectorSection
        project={snapshot.project}
        shot={currentShot}
        layerId={selectedLayerId}
        currentTimeMs={motionUi.currentTimeMs}
        disabled={editingSuspended}
      />
      <CharacterSkinInspectorSection
        project={snapshot.project}
        shot={currentShot}
        layerId={selectedLayerId}
        currentTimeMs={motionUi.currentTimeMs}
        disabled={editingSuspended}
      />
    </>
  ) : null;
  const motionPanelInput = motionNode && currentShot && selection.layer
    ? motionNode.motion === 'character-clip-v1'
      ? {
          shotId: currentShot.id,
          layerId: selection.layer.id,
          partId: motionNode.partId,
          ...(editingCharacterInstance ? { editScope: 'instance' as const } : {}),
          timeMs: motionUi.currentTimeMs,
          autoKey: motionUi.characterMotionAutoKey,
        }
      : {
          shotId: currentShot.id,
          layerId: selection.layer.id,
          nodeId: motionNode.id,
          timeMs: motionUi.currentTimeMs,
          autoKey: motionUi.characterMotionAutoKey,
        }
    : null;
  const motionTargetKey = motionNode
    ? motionNode.motion === 'character-clip-v1'
      ? motionNode.partId
      : motionNode.id
    : null;
  const showMotionInspector = Boolean(
    motionNode && motionPanelInput && motionTargetKey && currentShot && selection.layer && snapshot,
  );
  const bones = dockedCharacter && selectedBoneId && snapshot
    ? resolveCharacterBoneList(snapshot.project, selection.layer ?? undefined)
    : [];
  const selectedBoneIndex = bones.findIndex(bone => bone.id === selectedBoneId);
  const selectedBone = bones[selectedBoneIndex];
  const boneParentIndex = bones.findIndex(bone => bone.id === selectedBone?.parentBoneId);
  const boneParent = bones[boneParentIndex];
  const bonePath = boneParent
    ? [selection.layer?.name, characterBoneDisplayName(boneParent, boneParentIndex)].join(' / ')
    : selection.layer?.name;
  const partIdentity = dockedPart ?? (showMotionInspector ? motionNode : undefined);
  const projectInstance = editorProjectStore.getProjectInstanceId();
  const batchLayerControls = snapshot && currentShot && selectedLayerIds.some(id => id !== currentShot.backgroundLayerId) ? (
    <BatchLayerControls key={String(projectInstance) + currentShot.id}
      snapshot={snapshot} shotId={currentShot.id} organizationAvailable={selectedLayerIds.length > 1}
      layers={currentShot.layers
        .filter(({ id }) => id !== currentShot.backgroundLayerId).sort((left, right) => left.zIndex - right.zIndex)} />
  ) : null;

  const boneControl = snapshot && currentShot && characterSelected && selection.layer ? (
    <CharacterBoneControl key={JSON.stringify(['bone', projectInstance, currentShot.id, selection.layer.id])}
      snapshot={snapshot} shot={currentShot} layer={selection.layer} revealSelectedBone={dockedCharacter} suspended={editingSuspended}
      hideDefinitionControls={editingCharacterInstance} />
  ) : null;
  const layerToolControls = !showMotionInspector && !selectedBone && currentShot && selection.layer ? (
    <>
      <LayerCoverageMaskControl
        key={`mask:${projectInstance}:${currentShot.id}:${selection.layer.id}`}
        layer={selection.layer}
        shot={currentShot}
      />
      {snapshot && ordinaryImage && <OrdinaryPopShakeControl key={`pop-shake:${projectInstance}:${currentShot.id}:${selection.layer.id}`}
        snapshot={snapshot} layer={selection.layer} shot={currentShot} suspended={editingSuspended} onPreview={onPreviewDraft} />}
      {snapshot && ordinaryImage && <OrdinaryPositionCompositionControl key={`position-composition:${projectInstance}:${currentShot.id}:${selection.layer.id}`}
        snapshot={snapshot} layer={selection.layer} shot={currentShot} suspended={editingSuspended} onPreview={onPreviewDraft} />}
      {snapshot && <DoorGripControl key={`door:${projectInstance}:${currentShot.id}:${selection.layer.id}`}
        snapshot={snapshot} layer={selection.layer} shot={currentShot} suspended={editingSuspended} onPreview={onPreviewDraft} />}
      {snapshot && characterSelected && <FacePlacementCopyControl key={`face-copy:${projectInstance}:${currentShot.id}:${selection.layer.id}`}
        snapshot={snapshot} layer={selection.layer} shot={currentShot} suspended={editingSuspended} onPreview={onPreviewShot} />}
      {snapshot && <PropHandoffControl key={"handoff:" + projectInstance + ":" + currentShot.id + ":" + selection.layer.id}
        snapshot={snapshot} layer={selection.layer} shot={currentShot} suspended={editingSuspended} onPreview={onPreviewDraft} />}
      {snapshot && <PropReboundControl key={`rebound:${projectInstance}:${currentShot.id}:${selection.layer.id}`}
        snapshot={snapshot} layer={selection.layer} shot={currentShot} suspended={editingSuspended} onPreview={onPreviewDraft} />}
      {snapshot && characterSelected && <GazeFollowControl key={`gaze:${projectInstance}:${currentShot.id}:${selection.layer.id}`} autoCameraEnabled={autoCameraEnabled}
        snapshot={snapshot} layer={selection.layer} shot={currentShot} suspended={editingSuspended} onPreview={onPreviewDraft} />}
      {snapshot && characterSelected && <AppearanceTurnControl key={"turn:" + projectInstance + ":" + currentShot.id + ":" + selection.layer.id}
        snapshot={snapshot} layer={selection.layer} shot={currentShot} suspended={editingSuspended} onPreview={onPreviewDraft} />}
      {snapshot && characterSelected && <KneeAuditionControl key={"knee:" + projectInstance + ":" + currentShot.id + ":" + selection.layer.id}
        snapshot={snapshot} layer={selection.layer} shot={currentShot} suspended={editingSuspended} onPreview={onPreviewDraft}
        onOpenAlternatePose={setKneePoseHandoff} />}
      {snapshot && characterSelected && <SeatSupportControl key={`seating:${projectInstance}:${currentShot.id}:${selection.layer.id}`}
        snapshot={snapshot} layer={selection.layer} shot={currentShot} suspended={editingSuspended} onPreview={onPreviewDraft} />}
      {snapshot && characterSelected && <CharacterReachControl key={`reach:${projectInstance}:${currentShot.id}:${selection.layer.id}`}
        snapshot={snapshot} layer={selection.layer} shot={currentShot} suspended={editingSuspended} onPreview={onPreviewDraft} />}
      <LayerProceduralMotionControl key={`procedural:${projectInstance}:${currentShot.id}:${selection.layer.id}`} layer={selection.layer} shot={currentShot} />
      <PerformanceRangeBakeControl key={`range-bake:${projectInstance}:${currentShot.id}:${selection.layer.id}`} layer={selection.layer} shot={currentShot} />
      <PinWarpControl
        key={`pin-warp:${projectInstance}:${currentShot.id}:${selection.layer.id}`}
        layer={selection.layer}
        shot={currentShot}
      />
    </>
  ) : null;

  const layerContextActive = !dialogueMode && !(audioClip && snapshot && currentShot) && !(cameraMode && currentShot);
  const batchMode = Boolean(layerContextActive && snapshot && currentShot && selectedLayerIds.length > 1);
  const instanceBatchMode = Boolean(layerContextActive && editingCharacterInstance && instanceSelection && instanceSelection.ids.length > 1);
  const layerInspectorActive = layerContextActive && !batchMode && !instanceBatchMode;
  const { fixed, setFixed } = useGraphicFrameTarget();
  const fixedLayer = fixed ? currentShot?.layers.find((layer) => layer.id === fixed.layerId) : undefined;
  const playbackAvailable = layerInspectorActive && source?.kind === 'animation' && !!selection.layer?.animationPlayback;
  const graphicPickerAvailable = layerInspectorActive && !!graphicDefinition && supportsAnimationFrameSwitch(graphicDefinition);
  const animationGroupTarget = fixedLayer || graphicSelected ? 'graphic' : 'animation';
  const animationOpen = groupsByTarget[animationGroupTarget].playback;
  const animationSectionRef = useRef<HTMLDetailsElement>(null);
  const returnPinFocus = useRef(false);
  useLayoutEffect(() => {
    if (fixed || !returnPinFocus.current) return;
    returnPinFocus.current = false;
    const section = animationSectionRef.current;
    const picker = section?.open ? section.querySelector<HTMLButtonElement>('[data-testid="graphic-frame-picker-toggle"]:not(:disabled)') : null;
    const fallback = drawerRef.current ?? document.getElementById('right-inspector-drawer');
    const target = picker ?? section?.querySelector('summary') ??
      fallback?.querySelector<HTMLElement>('[data-testid="right-inspector-transform-section"] > summary') ??
      document.getElementById('right-inspector-heading');
    target?.focus();
  }, [fixed]);

  const animationGroup = playbackAvailable || graphicPickerAvailable || fixedLayer ? (
    <>
      <details className="right-inspector-section right-inspector-animation-group" data-testid="right-inspector-playback-section"
        ref={animationSectionRef} open={animationOpen}
        onToggle={event => rememberGroup('playback', event.currentTarget.open, animationGroupTarget)}>
        <summary>动画</summary>
        {playbackAvailable && <AnimationPlaybackControls suspended={editingSuspended} />}
        {currentShot && snapshot ? (
          <GraphicFrameAtTimeControl key={JSON.stringify([projectInstance, currentShot.id])}
            project={snapshot.project} shot={currentShot} selection={graphicPickerAvailable ? selection.layer : null}
            suspended={editingSuspended || batchMode} onUnpin={() => { returnPinFocus.current = true; }} />
        ) : null}
      </details>
      {fixedLayer && !animationOpen ? (
        <div className="inspector-graphic-pin-rail">
          <span className="inspector-graphic-fixed-name" title={fixedLayer.name}>{fixedLayer.name}</span>
          <IconButton variant="secondary" aria-label={`取消固定 · ${fixedLayer.name}`} title="取消固定" disabled={editingSuspended}
            icon={<DecorativeIcon icon={PinOff} size={15} />} onClick={() => {
              returnPinFocus.current = true;
              setFixed();
            }} />
        </div>
      ) : null}
    </>
  ) : null;

  const professionalAssemblyEntry = !nestedPartGraphicActive && selection.layer?.source.kind === 'character'
    ? <CharacterProfessionalAssemblyEntry characterId={selection.layer.source.characterId} suspended={editingSuspended} />
    : null;
  const characterPerformanceTools = snapshot && currentShot && selection.layer?.source.kind === 'character' ? (
    <>
      <ActorPerformanceOptions key={`performance:${projectInstance}:${currentShot.id}:${selection.layer.id}`}
        snapshot={snapshot} shot={currentShot} layer={selection.layer} suspended={editingSuspended} onPreview={onPreviewDraft} />
      <CharacterActionAtTimeControl
        key={`action:${projectInstance}:${currentShot.id}:${selection.layer.id}`}
        project={snapshot.project} shot={currentShot} layer={selection.layer} docked={dockedCharacter}
        enableStageAudition={editingCharacterInstance && !nestedPartGraphicActive} suspended={editingSuspended} />
      {!editingCharacterInstance && !dockedCharacter && boneControl}
      {((editingCharacterInstance && !nestedPartGraphicActive) || (!selectedBone && !dockedPart)) &&
        <CharacterProfessionalTools key={JSON.stringify([projectInstance, currentShot.id, selection.layer.id])}
          snapshot={snapshot} shot={currentShot} layer={selection.layer}
          docked={dockedCharacter || editingCharacterInstance} scopedInstance={editingCharacterInstance} suspended={editingSuspended}
          kneePoseHandoff={kneePoseHandoff} onConsumeKneePoseHandoff={consumeKneePoseHandoff} />}
    </>
  ) : null;

  const inspectorBody = (
    <>
      {layerInspectorActive && inspectorHeading}
      {layerInspectorActive && canEditCharacterInstance && selection.layer && !editingCharacterInstance && (
        <Button type="button" variant="secondary" data-testid="character-instance-edit-enter"
          disabled={editingSuspended || selection.layer.locked || !selection.layer.visible}
          onClick={() => selectionStore.enterCharacterInstanceEdit(selection.layer!.id)}>编辑当前角色实例</Button>
      )}
      {layerInspectorActive && editingCharacterInstance && selection.layer && (
        <div className="fla-subtree-action-row" data-testid="character-instance-edit-path">
          <IconButton type="button" variant="secondary" aria-label="退出角色实例编辑" title="退出角色实例编辑"
            icon={<DecorativeIcon icon={ArrowLeft} size={14} />} onClick={() => selectionStore.exitCharacterInstanceEdit()} />
          <span title={selection.layer.name}>{selection.layer.name} / 实例编辑</span>
        </div>
      )}
      {layerInspectorActive && professionalAssemblyEntry}
      {layerInspectorActive && (selectedBone ? (
        <section className="character-part-identity" data-testid="right-inspector-bone-context">
          <div className="character-part-identity-thumbnail" aria-hidden="true">
            <DecorativeIcon icon={Bone} size={20} />
          </div>
          <div className="character-part-identity-copy">
            <strong>{characterBoneDisplayName(selectedBone, selectedBoneIndex)}</strong>
            <span title={bonePath}>{bonePath}</span>
            {selection.layer?.locked && <span>已锁定</span>}
          </div>
          <IconButton aria-label="返回角色属性" icon={<DecorativeIcon icon={ArrowLeft} size={14} />}
            variant="secondary" onClick={() => selectionStore.selectBone(null)} />
        </section>
      ) : partIdentity && selection.layer ? (
        <section className="character-part-identity" data-testid="right-inspector-part-context">
          <div className="character-part-identity-thumbnail" aria-hidden="true">
            {layerSummary.graphicSource ? (
              <GraphicFacePreview source={layerSummary.graphicSource} label={partIdentity.name} />
            ) : selectionThumbnail?.status === 'ready' ? (
              layerSummary.partVisualKind === 'image' ? (
                <VisibleBoundsThumbnail key={selectionThumbnail.dataUrl} cacheKey={selectionThumbnail.dataUrl} src={selectionThumbnail.dataUrl} alt="" />
              ) : <img alt="" src={selectionThumbnail.dataUrl} />
            ) : <DecorativeIcon icon={Layers3} size={24} />}
          </div>
          <div className="character-part-identity-copy">
            <strong title={partIdentity.name}>{partIdentity.name}</strong>
            <span title={selection.layer.name}>{selection.layer.name}</span>
            {selection.layer.locked && <span>已锁定</span>}
          </div>
          {dockedPart && <IconButton aria-label="返回角色属性" icon={<DecorativeIcon icon={ArrowLeft} size={14} />}
            variant="secondary" onClick={() => selectionStore.selectCharacterNode(null)} />}
        </section>
      ) : (
        <>
          {structuredSelection.target ? (
            <>
              {inspectorSelection}
              <details
                className="right-inspector-section right-inspector-graphic-preview"
                data-testid="right-inspector-graphic-preview-section"
                open={Boolean(structuredSelection.scope) || graphicPreviewOpen}
                onToggle={(event) => {
                  if (!structuredSelection.scope) setGraphicPreviewOpen(event.currentTarget.open);
                }}
              >
                <summary>元件预览</summary>
                <FlaGraphicInspectorPreview />
              </details>
            </>
          ) : (
            <>
              <FlaGraphicInspectorPreview />
              {inspectorSelection}
            </>
          )}
        </>
      ))}
      {(() => {
        const dockedGraphicLayout = Boolean(
          layerInspectorActive &&
            graphicDefinition &&
            isFlaGraphicDefinition(graphicDefinition) &&
            !landscapeEmptyState &&
            !selectedBone &&
            !(showMotionInspector && motionNode && motionPanelInput && motionTargetKey) &&
            selectedNode?.motion !== null,
        );
        const graphicPropertiesSections = (
          <PortraitPropertiesSections
            backgroundLayerSelected={selection.state === 'background'}
            effectsControl={compactTarget ? <>{effectsControl}{layerToolControls}</> : effectsControl}
            groups={dockedGroupTarget ? groupsByTarget[dockedGroupTarget] : undefined}
            preciseTransformDraft={dockedGroupTarget === 'animation'}
            imagePropertyMenu={ordinaryImage || graphicInstance || dockedGroupTarget === 'character'}
            imageKeyControl={(ordinaryImage || graphicInstance || dockedGroupTarget === 'character') && snapshot && currentShot && selection.layer ? (
              <ImageTransformKeyControl snapshot={snapshot} shot={currentShot} layer={selection.layer}
                timeMs={motionUi.currentTimeMs} suspended={editingSuspended} />
            ) : null}
            editingSuspended={editingSuspended}
            onGroupToggle={dockedGroupTarget ? rememberGroup : undefined}
            parentControl={parentControl && <>
              {parentControl}
              {snapshot && currentShot && selection.layer && <LayerDepthControl
                key={currentShot.id + ':' + selection.layer.id} layer={selection.layer} shot={currentShot} snapshot={snapshot} />}
            </>}
            layerListDocked={layerListDocked}
            presentation="landscape"
          />
        );
        return (
          <div
            className="right-inspector-graphic-body"
            data-graphic-layout={dockedGraphicLayout ? 'true' : undefined}
            data-graphic-editing-scope={dockedGraphicLayout ? (structuredSelection.scope ? 'internal' : 'instance') : undefined}
            data-testid={dockedGraphicLayout ? 'right-inspector-graphic-body' : undefined}
          >
            {layerInspectorActive && <div className="right-inspector-graphic-properties">
              {landscapeEmptyState ? null : (
                selectedBone ? null : (
                nestedPartGraphicActive ? null :
                showMotionInspector && motionNode && motionPanelInput && motionTargetKey && currentShot && selection.layer && snapshot ? (
                  <details className="right-inspector-section right-inspector-transform-section" data-testid="right-inspector-transform-section" open>
                    <summary>变换</summary>
                    <CharacterPartTransformPanel
                      key={JSON.stringify([editorProjectStore.getProjectInstanceId(), currentShot.id, selection.layer.id, motionTargetKey, motionUi.currentTimeMs, motionUi.characterMotionAutoKey, editingCharacterInstance, partActionTarget === undefined ? false : partActionTarget])}
                      revision={snapshot.revision}
                      input={motionPanelInput}
                      capabilities={motionNode.capabilities}
                      locked={selection.layer.locked}
                      suspended={editingSuspended || (independentMouth && motionUi.characterMotionAutoKey) || (motionNode.motion === 'character-clip-v1' &&
                        !motionUi.characterMotionAutoKey && !editingCharacterInstance)}
                    />
                  </details>
                ) : (
                selectedNode?.motion === null ? null : <>
                  {graphicPropertiesSections}
                </>
                )
                )
              )}
            </div>}
            {animationGroup && <div className="right-inspector-graphic-animation" hidden={batchMode} inert={batchMode || undefined}>{animationGroup}</div>}
            {layerInspectorActive && <div className="right-inspector-graphic-structure">
              {showMotionInspector && motionNode?.motion === 'character-clip-v1' ? null : (
                <FlaGraphicStructureTree
                  defaultOpen={dockedGraphicLayout ? graphicStructureOpen : true}
                  forceOpen={Boolean(structuredSelection.scope)}
                  onOpenChange={dockedGraphicLayout ? setGraphicStructureOpen : undefined}
                />
              )}
            </div>}
            {layerInspectorActive && <div className="right-inspector-graphic-extra">
              {!characterSelected && motionSection}
              {!characterSelected && batchLayerControls}
            </div>}
          </div>
        );
      })()}
      {layerInspectorActive && editingCharacterInstance && selectedPartId && <CharacterPartGraphicEntry suspended={editingSuspended} />}
      {layerInspectorActive && editingCharacterInstance && !nestedPartGraphicActive && snapshot && currentShot && selection.layer && selectedPartId &&
        <PartSourceEvidenceDetails key={JSON.stringify([projectInstance, currentShot.id, selection.layer.id, selectedPartId])}
          project={snapshot.project} projectRoot={snapshot.projectRoot} address={{ shotId: currentShot.id, layerId: selection.layer.id, partId: selectedPartId, timeMs: motionUi.currentTimeMs }} />}
      {layerInspectorActive && editingCharacterInstance && !nestedPartGraphicActive && !editableInstanceAppearance && (
        <p role="status">此部件由角色表情、口型或随头控制。</p>
      )}
      {layerInspectorActive && editingCharacterInstance && !nestedPartGraphicActive && deformationIssue && (
        <p role="status">{deformationIssue === 'missing-rigid-binding'
          ? '当前换件的刚性绑定已失效，暂时显示可用来源。请到专业装配恢复绑定，或重新选取素材。'
          : '当前换件无法沿用现有蒙皮，暂时显示可用来源。请重新选取素材，或到专业装配处理。'}</p>
      )}
      {layerInspectorActive && editingCharacterInstance && !nestedPartGraphicActive && !protectedInstancePart && instancePartSource && instanceBaseSource && snapshot && selectedPartId && selectedNode && (
        <CharacterPartInstanceSourceControl
          key={JSON.stringify([projectInstance, currentShotId, selectedLayerId, selectedPartId])}
          snapshot={snapshot} partId={selectedPartId} partName={selectedNode.name}
          source={instancePartSource} baseSource={instanceBaseSource} overridden={Boolean(instancePartOverride)}
          autoKey={motionUi.characterMotionAutoKey} activeKind={attachment?.attachment.kind}
          currentPointId={currentAttachmentPoint?.id} legalKeyFrame={legalAttachmentKeyFrame}
          disabled={editingSuspended || Boolean(selection.layer?.locked)} />
      )}
      {layerInspectorActive && editingCharacterInstance && !nestedPartGraphicActive && editableInstanceAppearance &&
        instanceEditScope && instanceSelection?.kind === 'part' && instanceSelection.ids.length === 1 && snapshot && (
          <CharacterInstanceBatchProperties snapshot={snapshot} instanceEdit={instanceEditScope} selection={instanceSelection}
            timeMs={motionUi.currentTimeMs} autoKey={motionUi.characterMotionAutoKey} suspended={editingSuspended} advancedOnly />
        )}
      {layerInspectorActive && <>
      {dockedCharacter && boneControl ? (
        <div hidden={Boolean(dockedPart && !selectedBone)}>{boneControl}</div>
      ) : null}
      {!compactTarget && layerToolControls}
      {characterSelected && !selectedBone && motionSection}
      {snapshot &&
      currentShot &&
      selection.layer?.source.kind === 'character' &&
      !selectedBone &&
      motionNode?.motion !== 'character-clip-v1' ? (
        <ExpressionAtTimeControl
          key={`expression:${currentShot.id}:${selection.layer.id}`}
          project={snapshot.project}
          projectRoot={snapshot.projectRoot}
          shot={currentShot}
          layer={selection.layer}
        />
      ) : null}
      {((editingCharacterInstance && !nestedPartGraphicActive) ||
        (!editingCharacterInstance && (!selectedBone || selectedActionId))) && characterPerformanceTools}
      {characterSelected && !selectedBone && !dockedPart && batchLayerControls}
      </>}
    </>
  );

  // A selected dialogue takes over the single inspector surface; the
  // layer/background body is shown otherwise. The Animation group remains a
  // stable mount below this switch while a Graphic target is pinned.
  const inspectorContent = dialogueMode ? (
    <>
      {inspectorHeading}
      <DialogueInspector
        key={JSON.stringify([projectInstance, currentShotId, selectedDialogueId])}
        dialogueId={selectedDialogueId!}
        docked
        readOnly={editingSuspended}
        presentation="landscape"
      />
    </>
  ) : audioClip && snapshot && currentShot ? (
    <>
      {inspectorHeading}
      <StandaloneAudioInspector key={currentShot.id + ':' + audioClip.id} clip={audioClip} snapshot={snapshot} shotId={currentShot.id} suspended={editingSuspended}
        title={snapshot.project.assets.find(asset => asset.id === audioClip.assetId)?.name ?? audioClip.name} />
    </>
  ) : cameraMode && currentShot ? (
    <>
      {inspectorHeading}
      <ShotCameraControls embedded readOnly={editingSuspended} legacyCameraMode={autoCameraEnabled ? 'speaker-focus' : 'static'} key={currentShot.id} shot={currentShot} timeMs={selectedCameraKeyTime ?? motionUi.currentTimeMs} onCurveDraft={previewCamera} />
      {snapshot && <CameraBorrowControl key={currentShot.id} snapshot={snapshot} shot={currentShot}
        timeMs={motionUi.currentTimeMs} suspended={editingSuspended} />}
      {snapshot ? (
        <SharedSceneInspectorSection
          snapshot={snapshot}
          shot={currentShot}
          selectedLayerId={selectedLayerId}
          disabled={editingSuspended}
        />
      ) : null}
    </>
  ) : instanceBatchMode && snapshot && instanceEditScope && instanceSelection ? (
    <>
      {inspectorHeading}
      <CharacterInstanceBatchProperties snapshot={snapshot} instanceEdit={instanceEditScope} selection={instanceSelection}
        timeMs={motionUi.currentTimeMs} autoKey={motionUi.characterMotionAutoKey} suspended={editingSuspended} />
      {professionalAssemblyEntry}
      {!nestedPartGraphicActive && characterPerformanceTools}
    </>
  ) : batchMode && snapshot && currentShot ? (
    <>
      {inspectorHeading}
      <BatchPropertyControls snapshot={snapshot} shotId={currentShot.id}
        ids={selectedLayerIds} primaryId={selectedLayerId} timeMs={motionUi.currentTimeMs}
        autoKey={motionUi.layerMotionAutoKey} suspended={editingSuspended} />
      {!layerListDocked && <ShotLayerListPanel onFocusParentBinding={focusLayerParentBinding} />}
      {batchLayerControls}
    </>
  ) : (
    <>
      {snapshot && currentShot ? (
        <>
          <SharedSceneInspectorSection
            snapshot={snapshot}
            shot={currentShot}
            selectedLayerId={selectedLayerId}
            disabled={editingSuspended}
          />
          <TimelineKeyframeInspector
            project={snapshot.project}
            shotId={currentShot.id}
            disabled={editingSuspended}
          />
        </>
      ) : null}
    </>
  );

  return (
    <aside
      aria-labelledby="right-inspector-heading"
      className="right-inspector right-inspector-compact right-inspector-drawer-open right-inspector-embedded"
      data-background-layer-id={backgroundLayerId}
      data-drawer-open="true"
      data-inspector-mode={dialogueMode ? 'subtitle' : 'properties'}
      data-presentation="embedded"
      data-selected-layer-id={selectedLayerId ?? ''}
      data-selection-state={batchMode ? 'multiple' : selection.state}
      data-testid="right-inspector"
    >
      <div
        className="right-inspector-drawer right-inspector-drawer-embedded"
        data-ordinary-image={ordinaryImage || undefined}
        data-graphic-instance={graphicInstance || undefined}
        data-compact-inspector={dockedGroupTarget || undefined}
        ref={drawerRef}
        onScroll={scrollContext ? event => { propertiesScrollTop.current[scrollContext] = event.currentTarget.scrollTop; } : undefined}
        data-testid="right-inspector-drawer"
        id="right-inspector-drawer"
      >
        <InspectorNumericFields.Provider value={true}>{inspectorContent}{inspectorBody}
          {snapshot && currentShot && layerInspectorActive && !editingCharacterInstance && !selectedBone &&
            <PropGroupControl key={JSON.stringify([projectInstance, currentShot.id, selection.layer?.parentLayerId ?? selection.layer?.id])}
              snapshot={snapshot} shot={currentShot} layer={selection.layer} timeMs={motionUi.currentTimeMs} suspended={editingSuspended} />}
        </InspectorNumericFields.Provider>
      </div>
    </aside>
  );
}
