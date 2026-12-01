import { ChevronDown, ChevronRight } from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  characterActionInstanceBoneCompositeKeyEasingAtShotTime,
  characterActionInstanceBoneHasOutgoingIntervalAtShotTime,
  characterActionInstanceBoneKeyRefs,
  characterActionInstanceCompositeKeyEasingAtShotTime,
  characterActionInstanceHasOutgoingIntervalAtShotTime,
  characterActionInstanceKeyRefs,
  characterActionSourceFrameShotTime,
  deleteCharacterActionInstanceBoneKeyAtSourceFrame,
  deleteCharacterActionInstanceKeyAtSourceFrame,
  deleteMouthCueEvent,
  previewCharacterActionSourceKeyGroupShift,
  retimeCharacterActionInstanceSourceBoneKeys,
  retimeCharacterActionInstanceSourceKeys,
  setCharacterActionInstanceBoneKeyEasingAtSourceFrame,
  setCharacterActionInstanceKeyEasingAtSourceFrame,
  characterBoneCompositeKeyEasing,
  characterBoneCompositeKeyTimes,
  characterBoneProtectedPartIds,
  characterBoneMotionValues,
  characterCompositeKeyEasing,
  characterCompositeKeyTimes,
  CharacterBoneService,
  CharacterMotionService,
  characterMotionValues,
  characterNodeCompositeKeyEasing,
  characterNodeCompositeKeyTimes,
  CharacterNodeMotionService,
  characterNodeMotionValues,
  frameTimeMs,
  hasAuthoredCharacterBoneMotion,
  hasAuthoredCharacterPartMotion,
  hasCharacterBoneCompositeKeyOutgoingInterval,
  hasCharacterNodeCompositeKeyOutgoingInterval,
  hasCompositeKeyOutgoingInterval,
  isValidFrameTime,
  lastValidFrameTime,
  resolveCharacterActionInstanceEditForInput,
  resolveCharacterEndEffectorBoneCoverage,
  TIMELINE_FPS,
  type AnimationInterpolation,
  type CharacterActionEvent,
  type CharacterActionInstanceEdit,
  type CharacterActionInstanceKeyRef,
  type CharacterBone,
  type CharacterMotionValues,
  type CharacterNodeId,
  type Layer,
  type MouthCueEvent,
  type Project,
  type ResolvedCharacterActionInstanceEdit,
  type Shot,
} from '../../../domain';
import {
  editorProjectStore,
  type EditorProjectSnapshot,
} from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { characterMotionParts } from '../canvas/characterMotionContext';
import {
  adaptivePartIdForNodeId,
  characterBoneDisplayName,
  resolveCharacterBoneList,
  resolveCharacterView,
  type CharacterNode,
} from '../characters/characterView';
import { resolveNearestCharacterMotionKey } from './characterMotionKeyGesture';
import {
  MotionKeyToolbar,
  MotionKeyTrackStrip,
  type MotionKeyDragPreview,
  type MotionKeyDragSourceIdentity,
  type MotionKeyDragStrategy,
  type MotionKeyLockSegment,
  type MotionKeyRetimeDetail,
} from './MotionKeyLaneControl';
import { PositionLaneErrorNotice } from './PositionLane';
import { timelineUiStore, type TimelineUiState } from './timelineUiStore';

export interface CharacterMotionLaneProps {
  project: Project;
  shot: Shot;
  layerId: string | null;
  pixelsPerMs: number;
  currentTimeMs: number;
  trackWidth?: number;
  toolbarHost?: HTMLElement | null;
  productPreviewOpen?: boolean;
}

interface PoseClipboard {
  scope: string;
  sourceTimeMs: number;
  pose: CharacterMotionValues;
}

/**
 * #1530 F01: what the explicitly selected action segment means for this lane.
 * A selection is only ever an editable private copy of this layer; anything that
 * no longer resolves (`invalid`/`inactive`, including a segment reverted to a
 * shared action) cancels writes instead of letting the lane fall back to another
 * segment, the base Layer Clip, or another action. Only the absence of a
 * selection (`none`) keeps the historical playhead-first default.
 */
type LaneSelectionState = 'none' | 'active' | 'inactive' | 'invalid';

function resolveLaneSelectionState(
  project: Project,
  shot: Shot,
  layerId: string | undefined,
  selection: TimelineUiState['characterActionSegment'],
  timeMs: number,
): LaneSelectionState {
  if (!selection || !layerId || selection.layerId !== layerId) return 'none';
  const layer = shot.layers.find((candidate) => candidate.id === layerId);
  const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = project.characters.find((candidate) => candidate.id === characterId);
  const event = shot.timelineEvents.find((candidate): candidate is CharacterActionEvent =>
    candidate.type === 'character-action' &&
    candidate.id === selection.eventId &&
    candidate.layerId === layerId);
  // A missing segment, or the same segment re-pointed to another copy, no
  // longer names an editable private target.
  if (!event || event.actionId !== selection.actionId) return 'invalid';
  const action = character?.mode === 'adaptive-parts'
    ? (character.actions ?? []).find((candidate) => candidate.id === event.actionId)
    : undefined;
  const isPrivateCopy = Boolean(action && 'kind' in action && action.instanceScope?.layerId === layerId);
  // Reverted to a shared action: there are no private source keys to edit, so
  // the stored explicit target is stale and must cancel rather than fall back.
  if (!isPrivateCopy) return 'invalid';
  return event.startMs <= timeMs && timeMs < event.endMs ? 'active' : 'inactive';
}

/**
 * #1507 G1: the full source-key identity behind an instance-copy selection.
 * A Shot time (or even a part + Shot time pair) is only a projection; the
 * event/action/layer plus the persisted source frame is what edits address.
 */
interface CharacterActionInstanceSelection {
  readonly shotId: string;
  readonly layerId: string;
  readonly eventId: string;
  readonly actionId: string;
  /** Displayed loop cycle at selection time; edits always target the source key. */
  readonly loopIndex: number;
  /** Persisted source frame times (24fps grid), sorted ascending. */
  readonly sourceFrameTimesMs: readonly number[];
}

interface MotionKeySelection {
  targetId: string;
  timesMs: number[];
  /** #1506 F7 / #1507 G1: set only for projected instance-copy source keys. */
  instance?: CharacterActionInstanceSelection;
}

type MotionLaneKind = 'v1' | 'v3' | 'bone';

const BONE_TARGET_PREFIX = 'bone:';

/** Bone rows reuse the Composite Key UI with a namespaced target identity. */
function boneTargetKey(boneId: string): string {
  return `${BONE_TARGET_PREFIX}${boneId}`;
}

function boneIdFromTargetKey(targetKey: string): string {
  return targetKey.startsWith(BONE_TARGET_PREFIX)
    ? targetKey.slice(BONE_TARGET_PREFIX.length)
    : targetKey;
}

interface MotionTargetAdapter {
  readonly kind: MotionLaneKind;
  readonly undoLabels: {
    readonly paste: string;
    readonly delete: string;
    readonly retimeSingle: string;
    readonly retimeBatch: string;
    readonly easing: string;
  };
  keyTimes(layer: Layer, targetId: string): number[];
  hasOutgoingInterval(layer: Layer, targetId: string, timeMs: number): boolean;
  easing(layer: Layer, targetId: string, timeMs: number): AnimationInterpolation | null;
  /**
   * `actionEdit` applies to the `v1` Part lane and to the Bone lane, because both
   * can be displayed inside an instance copy (#1539 R03); the `v3` adapter
   * accepts and ignores it because a semantic Clip has no instance copies.
   */
  readPose(project: Project, shotId: string, layerId: string, targetId: string, timeMs: number, actionEdit?: CharacterActionInstanceEdit): CharacterMotionValues;
  deleteKey(project: Project, input: { shotId: string; layerId: string; targetId: string; timeMs: number; actionEdit?: CharacterActionInstanceEdit }): Project;
  retimeKey(project: Project, input: { shotId: string; layerId: string; targetId: string; fromTimeMs: number; toTimeMs: number; actionEdit?: CharacterActionInstanceEdit }): Project;
  retimeKeys(project: Project, input: { shotId: string; layerId: string; targetId: string; fromTimesMs: readonly number[]; deltaFrames: number; actionEdit?: CharacterActionInstanceEdit }): Project;
  pastePose(project: Project, input: { shotId: string; layerId: string; targetId: string; targetTimeMs: number; pose: CharacterMotionValues; actionEdit?: CharacterActionInstanceEdit }): Project;
  setEasing(project: Project, input: { shotId: string; layerId: string; targetId: string; timeMs: number; interpolationToNext: AnimationInterpolation; actionEdit?: CharacterActionInstanceEdit }): Project;
  hasTarget(project: Project, layer: Layer, targetId: string): boolean;
  isSelected(targetId: string): boolean;
  select(targetId: string): void;
  /**
   * #1492/#1506: when the playhead is inside an instance-scoped action copy,
   * the lane renders that copy's SOURCE key identities projected onto the
   * current loop cycle instead of the Layer clip keys. Returning `null`/
   * omitting keeps the historical clip marker behaviour.
   */
  instanceKeyRefs?(
    edit: ResolvedCharacterActionInstanceEdit,
    targetId: string,
  ): CharacterActionInstanceKeyMarker[];
  instanceHasOutgoingInterval?(
    edit: ResolvedCharacterActionInstanceEdit,
    partId: string,
    shotTimeMs: number,
  ): boolean;
  instanceEasing?(
    edit: ResolvedCharacterActionInstanceEdit,
    partId: string,
    shotTimeMs: number,
  ): AnimationInterpolation | null;
  /** #1506 F7: source-identity key edits (never the Shot projection). */
  instanceDeleteKey?(
    project: Project,
    edit: ResolvedCharacterActionInstanceEdit,
    partId: string,
    sourceFrameTimeMs: number,
  ): Project;
  instanceRetimeKeys?(
    project: Project,
    edit: ResolvedCharacterActionInstanceEdit,
    partId: string,
    fromSourceFrameTimesMs: readonly number[],
    sourceDeltaFrames: number,
  ): Project;
  instanceSetEasing?(
    project: Project,
    edit: ResolvedCharacterActionInstanceEdit,
    partId: string,
    sourceFrameTimeMs: number,
    interpolationToNext: AnimationInterpolation,
  ): Project;
}

/**
 * #1534 marker projection shared by Part and Bone source identities. The lane
 * only needs the source frame plus its Shot projection, so one marker type
 * keeps both target kinds on the same rendering and edit path.
 */
type CharacterActionInstanceKeyMarker = Pick<
  CharacterActionInstanceKeyRef,
  'shotTimeMs' | 'sourceFrameTimeMs' | 'sourceFrameIndex' | 'loopIndex' | 'actionId' | 'eventId'
> & { readonly layerId: string };

const motionService = new CharacterMotionService();
const nodeMotionService = new CharacterNodeMotionService();
const boneService = new CharacterBoneService();

const ADAPTERS: Record<MotionLaneKind, MotionTargetAdapter> = {
  v1: {
    kind: 'v1',
    undoLabels: {
      paste: '粘贴部件姿势',
      delete: '删除动作关键帧',
      retimeSingle: '调整动作关键帧时间',
      retimeBatch: '批量调整动作关键帧时间',
      easing: '修改动作关键帧补间',
    },
    keyTimes: (layer, targetId) => characterCompositeKeyTimes(layer, targetId),
    hasOutgoingInterval: (layer, targetId, timeMs) =>
      hasCompositeKeyOutgoingInterval(layer, targetId, timeMs),
    easing: (layer, targetId, timeMs) =>
      characterCompositeKeyEasing(layer, targetId, timeMs),
    readPose: (project, shotId, layerId, targetId, timeMs, actionEdit) =>
      characterMotionValues(project, {
        shotId,
        layerId,
        partId: targetId,
        timeMs,
        autoKey: true,
        ...(actionEdit ? { actionEdit } : {}),
      }),
    deleteKey: (project, { shotId, layerId, targetId, timeMs, actionEdit }) =>
      motionService.deleteCompositeKey(project, {
        shotId, layerId, partId: targetId, timeMs,
        ...(actionEdit ? { actionEdit } : {}),
      }),
    retimeKey: (project, { shotId, layerId, targetId, fromTimeMs, toTimeMs, actionEdit }) =>
      motionService.retimeCompositeKey(project, {
        shotId,
        layerId,
        partId: targetId,
        fromTimeMs,
        toTimeMs,
        ...(actionEdit ? { actionEdit } : {}),
      }),
    retimeKeys: (project, { shotId, layerId, targetId, fromTimesMs, deltaFrames, actionEdit }) =>
      motionService.retimeCompositeKeys(project, {
        shotId,
        layerId,
        partId: targetId,
        fromTimesMs,
        deltaFrames,
        ...(actionEdit ? { actionEdit } : {}),
      }),
    pastePose: (project, { shotId, layerId, targetId, targetTimeMs, pose, actionEdit }) =>
      motionService.pasteCompositePose(project, {
        shotId,
        layerId,
        partId: targetId,
        targetTimeMs,
        pose,
        ...(actionEdit ? { actionEdit } : {}),
      }),
    setEasing: (project, { shotId, layerId, targetId, timeMs, interpolationToNext, actionEdit }) =>
      motionService.setCompositeKeyEasing(project, {
        shotId,
        layerId,
        partId: targetId,
        timeMs,
        interpolationToNext,
        ...(actionEdit ? { actionEdit } : {}),
      }),
    hasTarget: (project, layer, targetId) =>
      characterMotionParts(project, layer).some((part) => part.partId === targetId),
    isSelected: (targetId) => selectionStore.getSelectedCharacterPartId() === targetId,
    select: (targetId) => selectionStore.selectCharacterPart(targetId),
    instanceKeyRefs: (edit, partId) => characterActionInstanceKeyRefs(edit, partId),
    instanceHasOutgoingInterval: (edit, partId, shotTimeMs) =>
      characterActionInstanceHasOutgoingIntervalAtShotTime(edit, partId, shotTimeMs),
    instanceEasing: (edit, partId, shotTimeMs) =>
      characterActionInstanceCompositeKeyEasingAtShotTime(edit, partId, shotTimeMs),
    instanceDeleteKey: (instanceProject, edit, partId, sourceFrameTimeMs) =>
      deleteCharacterActionInstanceKeyAtSourceFrame(
        instanceProject,
        edit,
        partId,
        sourceFrameTimeMs,
      ),
    instanceRetimeKeys: (instanceProject, edit, partId, fromSourceFrameTimesMs, sourceDeltaFrames) =>
      retimeCharacterActionInstanceSourceKeys(
        instanceProject,
        edit,
        partId,
        fromSourceFrameTimesMs,
        sourceDeltaFrames,
      ),
    instanceSetEasing: (instanceProject, edit, partId, sourceFrameTimeMs, interpolationToNext) =>
      setCharacterActionInstanceKeyEasingAtSourceFrame(
        instanceProject,
        edit,
        partId,
        sourceFrameTimeMs,
        interpolationToNext,
      ),
  },
  v3: {
    kind: 'v3',
    undoLabels: {
      paste: '粘贴脸部姿势',
      delete: '删除脸部动作关键帧',
      retimeSingle: '调整脸部关键帧时间',
      retimeBatch: '批量调整脸部关键帧时间',
      easing: '修改脸部关键帧补间',
    },
    keyTimes: (layer, targetId) =>
      characterNodeCompositeKeyTimes(layer, targetId as CharacterNodeId),
    hasOutgoingInterval: (layer, targetId, timeMs) =>
      hasCharacterNodeCompositeKeyOutgoingInterval(layer, targetId as CharacterNodeId, timeMs),
    easing: (layer, targetId, timeMs) =>
      characterNodeCompositeKeyEasing(layer, targetId as CharacterNodeId, timeMs),
    readPose: (project, shotId, layerId, targetId, timeMs) =>
      characterNodeMotionValues(project, {
        shotId,
        layerId,
        nodeId: targetId as CharacterNodeId,
        timeMs,
        autoKey: true,
      }),
    deleteKey: (project, { shotId, layerId, targetId, timeMs }) =>
      nodeMotionService.deleteCompositeKey(project, {
        shotId,
        layerId,
        nodeId: targetId as CharacterNodeId,
        timeMs,
      }),
    retimeKey: (project, { shotId, layerId, targetId, fromTimeMs, toTimeMs }) =>
      nodeMotionService.retimeCompositeKey(project, {
        shotId,
        layerId,
        nodeId: targetId as CharacterNodeId,
        fromTimeMs,
        toTimeMs,
      }),
    retimeKeys: (project, { shotId, layerId, targetId, fromTimesMs, deltaFrames }) =>
      nodeMotionService.retimeCompositeKeys(project, {
        shotId,
        layerId,
        nodeId: targetId as CharacterNodeId,
        fromTimesMs,
        deltaFrames,
      }),
    pastePose: (project, { shotId, layerId, targetId, targetTimeMs, pose }) =>
      nodeMotionService.pasteCompositePose(project, {
        shotId,
        layerId,
        nodeId: targetId as CharacterNodeId,
        targetTimeMs,
        pose,
      }),
    setEasing: (project, { shotId, layerId, targetId, timeMs, interpolationToNext }) =>
      nodeMotionService.setCompositeKeyEasing(project, {
        shotId,
        layerId,
        nodeId: targetId as CharacterNodeId,
        timeMs,
        interpolationToNext,
      }),
    hasTarget: (project, layer, targetId) =>
      Boolean(
        resolveCharacterView(project, layer)?.nodes.some(
          (node) => node.id === targetId && node.motion === 'character-clip-v3',
        ),
      ),
    isSelected: (targetId) => selectionStore.getSelectedCharacterNodeId() === targetId,
    select: (targetId) => selectionStore.selectCharacterNode(targetId as CharacterNodeId),
  },
  bone: {
    kind: 'bone',
    undoLabels: {
      paste: '粘贴骨骼姿势',
      delete: '删除骨骼关键帧',
      retimeSingle: '调整骨骼关键帧时间',
      retimeBatch: '批量调整骨骼关键帧时间',
      easing: '修改骨骼关键帧补间',
    },
    keyTimes: (boneLayer, targetId) =>
      characterBoneCompositeKeyTimes(boneLayer, boneIdFromTargetKey(targetId)),
    hasOutgoingInterval: (boneLayer, targetId, timeMs) =>
      hasCharacterBoneCompositeKeyOutgoingInterval(
        boneLayer,
        boneIdFromTargetKey(targetId),
        timeMs,
      ),
    easing: (boneLayer, targetId, timeMs) =>
      characterBoneCompositeKeyEasing(
        boneLayer,
        boneIdFromTargetKey(targetId),
        timeMs,
      ),
    // #1534: a Bone lane inside an instance copy shows and edits that copy's
    // own source keys, exactly like the Part lane.
    instanceKeyRefs: (edit, targetId) =>
      characterActionInstanceBoneKeyRefs(edit, boneIdFromTargetKey(targetId)),
    instanceHasOutgoingInterval: (edit, targetId, shotTimeMs) =>
      characterActionInstanceBoneHasOutgoingIntervalAtShotTime(
        edit, boneIdFromTargetKey(targetId), shotTimeMs,
      ),
    instanceEasing: (edit, targetId, shotTimeMs) =>
      characterActionInstanceBoneCompositeKeyEasingAtShotTime(
        edit, boneIdFromTargetKey(targetId), shotTimeMs,
      ),
    instanceDeleteKey: (instanceProject, edit, targetId, sourceFrameTimeMs) =>
      deleteCharacterActionInstanceBoneKeyAtSourceFrame(
        instanceProject, edit, boneIdFromTargetKey(targetId), sourceFrameTimeMs,
      ),
    instanceRetimeKeys: (instanceProject, edit, targetId, fromSourceFrameTimesMs, sourceDeltaFrames) =>
      retimeCharacterActionInstanceSourceBoneKeys(
        instanceProject, edit, boneIdFromTargetKey(targetId), fromSourceFrameTimesMs, sourceDeltaFrames,
      ),
    instanceSetEasing: (instanceProject, edit, targetId, sourceFrameTimeMs, interpolationToNext) =>
      setCharacterActionInstanceBoneKeyEasingAtSourceFrame(
        instanceProject, edit, boneIdFromTargetKey(targetId), sourceFrameTimeMs, interpolationToNext,
      ),
    // #1539 R03: the copy identity reaches the Bone readers/writers too, so a
    // Bone row inside a displayed copy reads and writes that copy's source keys
    // instead of the base Layer Clip.
    readPose: (project, shotId, layerId, targetId, timeMs, actionEdit) =>
      characterBoneMotionValues(project, {
        shotId,
        layerId,
        boneId: boneIdFromTargetKey(targetId),
        timeMs,
        ...(actionEdit ? { actionEdit } : {}),
      }),
    deleteKey: (project, { shotId, layerId, targetId, timeMs, actionEdit }) =>
      boneService.deleteBoneKey(project, {
        shotId,
        layerId,
        boneId: boneIdFromTargetKey(targetId),
        timeMs,
        ...(actionEdit ? { actionEdit } : {}),
      }),
    retimeKey: (project, { shotId, layerId, targetId, fromTimeMs, toTimeMs, actionEdit }) =>
      boneService.retimeBoneKey(project, {
        shotId,
        layerId,
        boneId: boneIdFromTargetKey(targetId),
        fromTimeMs,
        toTimeMs,
        ...(actionEdit ? { actionEdit } : {}),
      }),
    retimeKeys: (project, { shotId, layerId, targetId, fromTimesMs, deltaFrames, actionEdit }) =>
      boneService.retimeBoneKeys(project, {
        shotId,
        layerId,
        boneId: boneIdFromTargetKey(targetId),
        fromTimesMs,
        deltaFrames,
        ...(actionEdit ? { actionEdit } : {}),
      }),
    pastePose: (project, { shotId, layerId, targetId, targetTimeMs, pose, actionEdit }) =>
      boneService.pasteBonePose(project, {
        shotId,
        layerId,
        boneId: boneIdFromTargetKey(targetId),
        targetTimeMs,
        pose,
        ...(actionEdit ? { actionEdit } : {}),
      }),
    setEasing: (project, { shotId, layerId, targetId, timeMs, interpolationToNext, actionEdit }) =>
      boneService.setBoneKeyEasing(project, {
        shotId,
        layerId,
        boneId: boneIdFromTargetKey(targetId),
        timeMs,
        interpolationToNext,
        ...(actionEdit ? { actionEdit } : {}),
      }),
    hasTarget: (boneProject, boneLayer, targetId) =>
      resolveCharacterBoneList(boneProject, boneLayer).some(
        (bone) => bone.id === boneIdFromTargetKey(targetId),
      ),
    isSelected: (targetId) =>
      selectionStore.getSelectedBoneId() === boneIdFromTargetKey(targetId),
    select: (targetId) =>
      selectionStore.selectBone(boneIdFromTargetKey(targetId)),
  },
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '动作关键帧操作失败，请重试。';
}

function isCurrentCharacterMotionContext(input: {
  adapter: MotionTargetAdapter;
  snapshot: EditorProjectSnapshot | null;
  instanceId: number | null;
  shotId: string;
  layerId: string;
  targetId: string;
  requireSelectedTarget?: boolean;
  keyTimeMs?: number;
  keyTimesMs?: readonly number[];
  /** #1492: source keys of the active instance copy, when present. */
  instanceKeyTimes?: readonly number[];
}): input is typeof input & { snapshot: EditorProjectSnapshot } {
  const {
    adapter,
    snapshot,
    instanceId,
    shotId,
    layerId,
    targetId,
    requireSelectedTarget = true,
    keyTimeMs,
    keyTimesMs,
  } = input;
  if (
    !snapshot ||
    editorProjectStore.getSnapshot() !== snapshot ||
    editorProjectStore.getProjectInstanceId() !== instanceId ||
    shotStore.getCurrentShotId() !== shotId ||
    selectionStore.getSelectedLayerId() !== layerId ||
    (requireSelectedTarget && !adapter.isSelected(targetId))
  ) {
    return false;
  }
  const shot = snapshot.project.shots.find((candidate) => candidate.id === shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === layerId);
  if (!layer || layer.locked || layer.source.kind !== 'character') return false;
  if (!adapter.hasTarget(snapshot.project, layer, targetId)) {
    return false;
  }
  const timesToCheck = keyTimesMs ?? (keyTimeMs === undefined ? null : [keyTimeMs]);
  if (!timesToCheck) return true;
  const currentTimes = input.instanceKeyTimes ?? adapter.keyTimes(layer, targetId);
  return timesToCheck.every((candidate) => currentTimes.includes(candidate));
}

/** Scroll only the enclosing vertical lane viewport so horizontal ruler scroll stays intact. */
function focusSelectedPartRow(row: HTMLDivElement | null): void {
  if (!row) return;
  const container = row.closest<HTMLElement>('.timeline-media-lanes');
  if (container && container.clientHeight > 0) {
    const rowTop = row.offsetTop - container.offsetTop;
    const rowBottom = rowTop + row.offsetHeight;
    if (rowTop < container.scrollTop) {
      container.scrollTop = rowTop;
    } else if (rowBottom > container.scrollTop + container.clientHeight) {
      container.scrollTop = rowBottom - container.clientHeight;
    }
    return;
  }
  row.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

export function CharacterMotionLane({
  project,
  shot,
  layerId,
  pixelsPerMs,
  currentTimeMs,
  trackWidth = shot.durationMs * pixelsPerMs,
  toolbarHost = null,
  productPreviewOpen = false,
}: CharacterMotionLaneProps): React.JSX.Element | null {
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribe,
    editorProjectStore.getSnapshot,
  );
  const instanceId = editorProjectStore.getProjectInstanceId();
  const nodeId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedCharacterNodeId);
  const selectedBoneId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedBoneId);
  const partId = adaptivePartIdForNodeId(nodeId);
  const revealNonce = useSyncExternalStore(
    timelineUiStore.subscribe,
    () => timelineUiStore.getSnapshot().characterMotionRevealNonce,
  );
  const [groupExpanded, setGroupExpanded] = useState(true);
  const [selectedKey, setSelectedKey] = useState<MotionKeySelection | null>(null);
  const [dragPreview, setDragPreview] = useState<MotionKeyDragPreview | null>(null);
  const [protectedCueTargetId, setProtectedCueTargetId] = useState<string | null>(null);
  const [clipboard, setClipboard] = useState<PoseClipboard | null>(null);
  const [selectedMouthCueId, setSelectedMouthCueId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selectedRowRef = useRef<HTMLDivElement>(null);
  const lastFocusedKeyRef = useRef<string | null>(null);
  const prevNodeIdRef = useRef<string | null>(nodeId);
  const prevRevealNonceRef = useRef(revealNonce);
  const overviewTouchSessionRef = useRef<{ pointerId: number; ownerTimeMs: number } | null>(null);
  const suppressOverviewClickRef = useRef(false);
  const layer = shot.layers.find((candidate) => candidate.id === layerId);
  const view = resolveCharacterView(project, layer);
  const allParts = view?.nodes.filter((node) => node.motion === 'character-clip-v1') ?? [];
  const motionSemanticNodes = view?.nodes.filter((node) => node.motion === 'character-clip-v3') ?? [];
  const laneMode: MotionLaneKind | null =
    allParts.length > 0 ? 'v1' : motionSemanticNodes.length > 0 ? 'v3' : null;
  const activeTargetId =
    allParts.length > 0
      ? partId
      : motionSemanticNodes.some((node) => node.id === nodeId)
        ? nodeId
        : null;
  /**
   * #1492/#1507 G1: the instance copy displayed at the playhead. Selections and
   * gestures store their own captured identity and are only valid while this
   * still resolves to the very same event/action/layer.
   */
  const selectedActionSegment = useSyncExternalStore(
    timelineUiStore.subscribe,
    () => timelineUiStore.getSnapshot().characterActionSegment,
  );
  /**
   * #1530 F01: what the explicit segment selection currently means.
   * - `none`/`shared`: no private source-key target, so the historical
   *   playhead-first default keeps working,
   * - `active`: the selected private segment contains the playhead; it is the
   *   only edit target,
   * - `inactive`/`invalid`: the explicit target cannot resolve right now. The
   *   lane then shows no instance keys and every write cancels with a message
   *   instead of silently retargeting another segment or the base Layer Clip.
   */
  const selectionState = resolveLaneSelectionState(project, shot, layer?.id, selectedActionSegment, currentTimeMs);
  const selectionWriteError = selectionState === 'inactive'
    ? '所选动作段不在当前播放头范围内，请在该段内编辑或重新选择动作段。'
    : selectionState === 'invalid'
      ? '所选动作段已变化，请重新选择后再操作。'
      : undefined;
  const selectedActionIdentity = selectionState === 'active' && selectedActionSegment
    ? { eventId: selectedActionSegment.eventId, actionId: selectedActionSegment.actionId }
    : undefined;
  const instanceEdit = layer && laneMode === 'v1' && selectionWriteError === undefined
    ? resolveCharacterActionInstanceEditForInput(project, {
        shotId: shot.id,
        layerId: layer.id,
        timeMs: currentTimeMs,
        // #1530 F01: an explicitly selected segment wins over the historical
        // playhead-first default so overlapping copies can be edited by identity.
        ...(selectedActionIdentity ? { actionEdit: selectedActionIdentity } : {}),
      })
    : undefined;
  /** #1530 F01: every lane write addresses the displayed segment by identity. */
  const displayedActionIdentity = instanceEdit
    ? { eventId: instanceEdit.event.id, actionId: instanceEdit.actionId }
    : undefined;
  /** Cancel a write while an explicit segment selection cannot resolve. */
  const blockWriteForSelection = (): boolean => {
    if (!selectionWriteError) return false;
    setError(selectionWriteError);
    return true;
  };
  /** #1507 G1: track the displayed copy (and its loop cycle) or clear the selection. */
  useEffect(() => {
    setSelectedKey((current) => {
      const identity = current?.instance;
      if (!identity || !instanceEdit) return current?.instance ? null : current;
      if (identity.layerId !== instanceEdit.layerId ||
          identity.eventId !== instanceEdit.event.id ||
          identity.actionId !== instanceEdit.actionId) {
        return null;
      }
      // Same source identity on another cycle: keep the key, re-label the occurrence.
      if (identity.loopIndex === instanceEdit.loopIndex) return current;
      return { ...current, instance: { ...identity, loopIndex: instanceEdit.loopIndex } };
    });
  }, [instanceEdit]);
  // #1491: Bone-track lock coverage comes from the pure formal solve planner, so
  // only Bones the end-effector solver really rotates inside the authored range
  // are marked. Rows without coverage (the root pelvis, Part rows) never show a
  // lock bar and their keys are not mislabelled.
  const lockCoverage = useMemo(() => {
    const segments = new Map<string, MotionKeyLockSegment[]>();
    const locks = layer?.endEffectorLocks;
    if (!layer || laneMode !== 'v1' || !locks?.length) return segments;
    const characterId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
    const character = characterId
      ? project.characters.find((candidate) => candidate.id === characterId)
      : undefined;
    if (character?.mode !== 'adaptive-parts') return segments;
    const lockById = new Map(locks.map((lock) => [lock.id, lock]));
    for (const entry of resolveCharacterEndEffectorBoneCoverage({
      character,
      locks,
      durationMs: shot.durationMs,
      protectedPartIds: characterBoneProtectedPartIds(character),
    })) {
      const lock = lockById.get(entry.lockId);
      const spaceLabel = lock?.space === 'character' ? '角色' : '舞台';
      const weightLabel = lock?.weight !== undefined && lock.weight !== 1
        ? ` · 权重 ${lock.weight}`
        : '';
      const label = `末端锁定（${spaceLabel}${weightLabel}）· ${entry.startMs}–${entry.endMs}ms`;
      const list = segments.get(entry.boneId) ?? [];
      list.push({ startMs: entry.startMs, endMs: entry.endMs, label });
      segments.set(entry.boneId, list);
    }
    return segments;
  }, [laneMode, layer, project.characters, shot.durationMs]);

  const scopeKey = JSON.stringify([
    instanceId,
    project.id,
    snapshot?.projectRoot ?? '',
    shot.id,
    layer?.id ?? '',
    activeTargetId ?? '',
    selectedBoneId ?? '',
  ]);

  useEffect(() => {
    setGroupExpanded(true);
    lastFocusedKeyRef.current = null;
  }, [shot.id, layer?.id]);

  useEffect(() => {
    setSelectedKey((current) => (current?.targetId === activeTargetId ? current : null));
    setDragPreview(null);
    setProtectedCueTargetId(null);
    overviewTouchSessionRef.current = null;
    suppressOverviewClickRef.current = false;
    setClipboard(null);
    setSelectedMouthCueId(null);
    setError(null);
  }, [instanceId, project.id, snapshot?.projectRoot, shot.id, layer?.id, activeTargetId]);

  useEffect(() => {
    if (!protectedCueTargetId) return undefined;
    const timer = window.setTimeout(() => setProtectedCueTargetId(null), 900);
    return () => window.clearTimeout(timer);
  }, [protectedCueTargetId]);

  useLayoutEffect(() => {
    const focusedTargetId = selectedBoneId ?? nodeId;
    const nodeChanged = focusedTargetId !== prevNodeIdRef.current;
    const revealed = revealNonce !== prevRevealNonceRef.current;
    prevNodeIdRef.current = focusedTargetId;
    prevRevealNonceRef.current = revealNonce;
    if (!focusedTargetId || !layer) {
      lastFocusedKeyRef.current = null;
      return;
    }
    if ((nodeChanged || revealed) && !groupExpanded) {
      lastFocusedKeyRef.current = null;
      setGroupExpanded(true);
      return;
    }
    if (!groupExpanded) {
      lastFocusedKeyRef.current = null;
      return;
    }
    const focusKey = `${shot.id}:${layer.id}:${focusedTargetId}`;
    if (!revealed && lastFocusedKeyRef.current === focusKey) return;
    lastFocusedKeyRef.current = focusKey;
    focusSelectedPartRow(selectedRowRef.current);
  }, [groupExpanded, layer, nodeId, revealNonce, selectedBoneId, shot.id]);

  if (!layer || !view?.nodes.length) return null;

  const mouthCueEvents = shot.timelineEvents
    .filter(
      (event): event is MouthCueEvent =>
        event.type === 'mouth-cue' &&
        event.layerId === layer.id &&
        event.startMs <= shot.durationMs,
    )
    .sort((left, right) => left.startMs - right.startMs || left.id.localeCompare(right.id));

  const reportStale = (): void => {
    setError('动作关键帧或工程状态已变化，请重新选择后再操作。');
  };

  const deleteMouthCue = (eventId: string): void => {
    if (!snapshot || editorProjectStore.getSnapshot() !== snapshot) {
      reportStale();
      return;
    }
    try {
      setError(null);
      const next = deleteMouthCueEvent(snapshot.project, shot.id, layer.id, eventId);
      if (next !== snapshot.project) {
        editorProjectStore.updateProject(next, '删除角色嘴型');
      }
      setSelectedMouthCueId((current) => (current === eventId ? null : current));
    } catch (operationError) {
      setError(errorText(operationError));
    }
  };

  const mouthCueLane =
    laneMode !== 'v1' && mouthCueEvents.length > 0 ? (
      <div
        aria-label="嘴型关键帧"
        className="timeline-lane character-motion-lane mouth-cue-lane"
        data-layer-id={layer.id}
        data-testid="mouth-cue-lane"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          setSelectedMouthCueId(null);
        }}
      >
        <span className="timeline-lane-label" title="嘴型">
          <span className="timeline-lane-label-text">嘴型</span>
        </span>
        <div
          className="timeline-lane-content mouth-cue-track"
          style={{ width: `${trackWidth}px` }}
        >
          {mouthCueEvents.map((cue) => {
            const cueSelected = selectedMouthCueId === cue.id;
            const stateLabel = cue.state === 'open' ? '张开' : '闭合';
            return (
              <div
                key={cue.id}
                className="mouth-cue-marker-group"
                style={{ left: `${cue.startMs * pixelsPerMs}px` }}
              >
                <button
                  type="button"
                  aria-current={cue.startMs === currentTimeMs ? 'true' : undefined}
                  aria-label={`嘴型 ${stateLabel} ${cue.startMs}ms`}
                  aria-pressed={cueSelected}
                  className="mouth-cue-timeline-marker"
                  data-mouth-cue-id={cue.id}
                  data-mouth-cue-state={cue.state}
                  data-selected={cueSelected ? 'true' : 'false'}
                  data-testid="mouth-cue-timeline-marker"
                  data-time-ms={cue.startMs}
                  title={`${cue.startMs}ms · 嘴型${stateLabel}`}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    setSelectedMouthCueId(cue.id);
                    timelineUiStore.seek(cue.startMs, shot.durationMs);
                  }}
                  onKeyDown={(event) => {
                    if (
                      !layer.locked &&
                      !productPreviewOpen &&
                      (event.key === 'Delete' || event.key === 'Backspace')
                    ) {
                      event.preventDefault();
                      event.stopPropagation();
                      deleteMouthCue(cue.id);
                    }
                  }}
                >
                  <span aria-hidden="true">{cue.state === 'open' ? '○' : '—'}</span>
                </button>
                {cueSelected && !layer.locked && !productPreviewOpen ? (
                  <button
                    type="button"
                    aria-label={`删除 ${cue.startMs}ms 嘴型${stateLabel}`}
                    className="mouth-cue-timeline-delete"
                    data-mouth-cue-id={cue.id}
                    data-testid="mouth-cue-timeline-delete"
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      deleteMouthCue(cue.id);
                    }}
                  >
                    ×
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    ) : null;

  if (!laneMode) {
    return (
      <>
        {view.nodes.map((node) => {
          const selected = node.id === nodeId;
          const select = () => selectionStore.selectCharacterNode(node.id);
          return (
            <div
              key={node.id}
              ref={selected ? selectedRowRef : undefined}
              className="timeline-lane character-motion-lane"
              data-testid="character-node-lane"
              data-character-node-id={node.id}
              data-selected-part={selected}
              onPointerDown={(event) => { event.stopPropagation(); select(); }}
              onClick={(event) => { event.stopPropagation(); select(); }}
            >
              <span className="timeline-lane-label">
                <button className="character-motion-part-select" type="button" aria-pressed={selected}>
                  <span className="timeline-lane-label-text">{node.name}</span>
                </button>
              </span>
              <div className="timeline-lane-content" style={{ width: `${trackWidth}px` }} />
            </div>
          );
        })}
        {mouthCueLane}
        {error ? (
          <PositionLaneErrorNotice message={error} onDismiss={() => setError(null)} />
        ) : null}
      </>
    );
  }

  const adapter = ADAPTERS[laneMode];
  /**
   * #1506 F7: the lane marker identity. Shot times are only the display
   * projection of an event/action/source-frame (+ displayed loop cycle).
   */
  /**
   * #1539 R03: instance capabilities belong to the row's OWN adapter. Comparing
   * the row adapter against the lane adapter sent every Bone row down the
   * base-Clip path, so a copy's Bone source keys were invisible and edits fell
   * back to the Part adapter or the Layer Clip.
   */
  const instanceKeyRefsForTarget = (
    targetId: string,
    targetAdapter: MotionTargetAdapter,
  ): CharacterActionInstanceKeyMarker[] | null =>
    instanceEdit && targetAdapter.instanceKeyRefs
      ? targetAdapter.instanceKeyRefs(instanceEdit, targetId)
      : null;
  const instanceKeyTimesFor = (
    targetId: string,
    targetAdapter: MotionTargetAdapter = adapter,
  ): number[] | null => {
    const refs = instanceKeyRefsForTarget(targetId, targetAdapter);
    return refs
      ? [...new Set(refs.map((ref) => ref.shotTimeMs))].sort((left, right) => left - right)
      : null;
  };
  const instanceRefsAtShotTime = (
    targetId: string,
    shotTimeMs: number,
    targetAdapter: MotionTargetAdapter = adapter,
  ): CharacterActionInstanceKeyMarker[] =>
    (instanceKeyRefsForTarget(targetId, targetAdapter) ?? []).filter(
      (ref) => ref.shotTimeMs === shotTimeMs,
    );
  /**
   * Projection collisions are not expected under the supported rate/grid range,
   * but if two source keys ever share one Shot projection the display picks the
   * key nearest the sampled source frame deterministically; every edit still
   * writes the chosen source identity.
   */
  const resolveInstanceRefAt = (
    targetId: string,
    shotTimeMs: number,
    sampleFrameIndex?: number,
    targetAdapter: MotionTargetAdapter = adapter,
  ): CharacterActionInstanceKeyMarker | undefined => {
    const refs = instanceRefsAtShotTime(targetId, shotTimeMs, targetAdapter);
    if (refs.length === 0) return undefined;
    const sample = sampleFrameIndex ?? instanceEdit?.sourceFrameIndex;
    if (sample === undefined) return refs[0];
    return refs.reduce((best, candidate) =>
      Math.abs(candidate.sourceFrameIndex - sample) < Math.abs(best.sourceFrameIndex - sample)
        ? candidate
        : best);
  };
  /** Project a persisted source frame through the active mapping (display only). */
  const instanceProjectSourceFrame = (sourceFrameTimeMs: number): number | null => {
    if (!instanceEdit?.mapping) return null;
    const sourceFrameIndex = Math.round((sourceFrameTimeMs * TIMELINE_FPS) / 1_000);
    return characterActionSourceFrameShotTime(
      instanceEdit.event,
      instanceEdit.mapping,
      sourceFrameIndex,
      instanceEdit.loopIndex,
    );
  };
  /**
   * #1490/#1492 composition: Part rows use the lane adapter (which can report
   * the active instance copy's source keys), while Bone rows route through the
   * bone adapter. The instance-copy mapping is only valid for the lane adapter,
   * so a namespaced `bone:` target never asks the action-copy resolver about a
   * bone id.
   */
  const keyTimesFor = (
    targetId: string,
    targetAdapter: MotionTargetAdapter = adapter,
  ): number[] =>
    instanceKeyTimesFor(targetId, targetAdapter) ??
    targetAdapter.keyTimes(layer, targetId);
  const hasOutgoingIntervalFor = (
    targetId: string,
    shotTimeMs: number,
    targetAdapter: MotionTargetAdapter = adapter,
  ): boolean => {
    if (instanceEdit && targetAdapter.instanceHasOutgoingInterval) {
      return targetAdapter.instanceHasOutgoingInterval(instanceEdit, targetId, shotTimeMs);
    }
    return targetAdapter.hasOutgoingInterval(layer, targetId, shotTimeMs);
  };
  const easingFor = (
    targetId: string,
    shotTimeMs: number,
    targetAdapter: MotionTargetAdapter = adapter,
  ): AnimationInterpolation | null => {
    if (instanceEdit && targetAdapter.instanceEasing) {
      return targetAdapter.instanceEasing(instanceEdit, targetId, shotTimeMs);
    }
    return targetAdapter.easing(layer, targetId, shotTimeMs);
  };
  /** Instance-copy source keys are Shot times, so they validate late writes too. */
  const instanceKeyTimesForTarget = (
    targetId: string,
    targetAdapter: MotionTargetAdapter,
  ): readonly number[] | undefined =>
    instanceKeyTimesFor(targetId, targetAdapter) ?? undefined;
  const authoredPartIds =
    laneMode === 'v1'
      ? new Set(
          allParts
            .filter((part) =>
              hasAuthoredCharacterPartMotion(layer, part.partId) ||
              (instanceKeyTimesFor(part.partId)?.length ?? 0) > 0)
            .map((part) => part.partId),
        )
      : new Set<string>();
  const visibleParts =
    laneMode === 'v1'
      ? allParts.filter((part) => part.partId === partId || authoredPartIds.has(part.partId))
      : [];
  // #1490: Bone rows reuse this lane's Composite Key UI. They are visible when
  // direct Bone posing is active, the Character already authored Bone keys, or a
  // formal end-effector lock covers the Bone (#1491).
  const bones = laneMode === 'v1' ? resolveCharacterBoneList(project, layer) : [];
  const lockedBoneIds = new Set(lockCoverage.keys());
  const boneLaneVisible =
    laneMode === 'v1' &&
    bones.length > 0 &&
    (selectedBoneId !== null ||
      lockedBoneIds.size > 0 ||
      bones.some((bone) => hasAuthoredCharacterBoneMotion(layer, bone.id)) ||
      // #1539 R03: a copy's own Bone source keys make the row visible even when
      // the base Layer Clip never authored that Bone.
      bones.some((bone) =>
        (instanceKeyRefsForTarget(boneTargetKey(bone.id), ADAPTERS.bone)?.length ?? 0) > 0));
  const boneRows = boneLaneVisible ? bones : [];
  const selectedBoneRowId =
    selectedBoneId && boneRows.some((bone) => bone.id === selectedBoneId)
      ? selectedBoneId
      : null;
  if (laneMode === 'v1' && visibleParts.length === 0 && boneRows.length === 0) return null;

  const partTargetActive =
    activeTargetId && visibleParts.some((part) => part.partId === activeTargetId)
      ? activeTargetId
      : null;
  const activeBoneTarget = selectedBoneRowId ? boneTargetKey(selectedBoneRowId) : null;
  const activeTarget =
    laneMode === 'v1'
      ? activeBoneTarget ?? partTargetActive
      : activeTargetId && motionSemanticNodes.some((node) => node.id === activeTargetId)
        ? activeTargetId
        : null;
  const activeTargetAdapter =
    activeTarget?.startsWith(BONE_TARGET_PREFIX) ? ADAPTERS.bone : adapter;

  const overviewTimes =
    laneMode === 'v1'
      ? [
          ...new Set(
            visibleParts
              .filter((part) => authoredPartIds.has(part.partId))
              .flatMap((part) =>
                keyTimesFor(part.partId).filter((time) => time <= shot.durationMs),
              ),
          ),
        ].sort((left, right) => left - right)
      : [];

  const activeTimes = activeTarget
    ? keyTimesFor(activeTarget, activeTargetAdapter).filter((time) => time <= shot.durationMs)
    : [];
  /**
   * #1507 G1: an instance selection is only active while the playhead still
   * displays the exact event/action/layer it was captured from, and while every
   * selected source key still exists on that copy's track.
   */
  const selectedInstanceSelection =
    activeTarget && selectedKey?.targetId === activeTarget
      ? selectedKey.instance
      : undefined;
  const selectionMatchesDisplayedInstance = Boolean(
    selectedInstanceSelection &&
    instanceEdit &&
    selectedInstanceSelection.layerId === instanceEdit.layerId &&
    selectedInstanceSelection.eventId === instanceEdit.event.id &&
    selectedInstanceSelection.actionId === instanceEdit.actionId,
  );
  const currentInstanceSourceFrames = new Set(
    selectionMatchesDisplayedInstance && activeTarget
      ? (instanceKeyRefsForTarget(activeTarget, activeTargetAdapter) ?? [])
          .map((ref) => ref.sourceFrameTimeMs)
      : [],
  );
  const selectedInstanceSourceFrames = selectionMatchesDisplayedInstance && selectedInstanceSelection
    ? selectedInstanceSelection.sourceFrameTimesMs
        .filter((sourceFrameTimeMs) => currentInstanceSourceFrames.has(sourceFrameTimeMs))
        .sort((left, right) => left - right)
    : [];
  const instanceSelectionActive = selectedInstanceSourceFrames.length > 0;
  const selectedKeyTimes = instanceSelectionActive
    ? selectedInstanceSourceFrames
        .map((sourceFrameTimeMs) => instanceProjectSourceFrame(sourceFrameTimeMs))
        .filter((time): time is number => time !== null && time <= shot.durationMs)
        .sort((left, right) => left - right)
    : activeTarget && selectedKey?.targetId === activeTarget
      ? selectedKey.timesMs
          .filter((time) => activeTimes.includes(time))
          .sort((left, right) => left - right)
      : [];
  const singleSelectedKeyTime =
    selectedKeyTimes.length === 1 ? selectedKeyTimes[0]! : null;
  const singleSelectedSourceFrameTimeMs =
    instanceSelectionActive && selectedInstanceSourceFrames.length === 1
      ? selectedInstanceSourceFrames[0]!
      : null;
  const previousAnchor = selectedKeyTimes[0];
  const followingAnchor = selectedKeyTimes[selectedKeyTimes.length - 1];
  const previousKeyTime =
    previousAnchor !== undefined
      ? [...activeTimes].reverse().find((time) => time < previousAnchor)
      : [...activeTimes].reverse().find((time) => time < currentTimeMs);
  const followingKeyTime =
    followingAnchor !== undefined
      ? activeTimes.find((time) => time > followingAnchor)
      : activeTimes.find((time) => time > currentTimeMs);
  const hasOutgoingInterval = Boolean(
    activeTarget &&
      singleSelectedKeyTime !== null &&
      hasOutgoingIntervalFor(activeTarget, singleSelectedKeyTime, activeTargetAdapter),
  );
  const selectedEasing =
    hasOutgoingInterval && activeTarget && singleSelectedKeyTime !== null
      ? easingFor(activeTarget, singleSelectedKeyTime, activeTargetAdapter)
      : null;
  const canDeleteSelectedKey = instanceSelectionActive
    ? singleSelectedSourceFrameTimeMs !== null && singleSelectedSourceFrameTimeMs !== 0
    : singleSelectedKeyTime !== null && singleSelectedKeyTime !== 0;
  const clipboardMatches = clipboard?.scope === scopeKey;
  const validPasteTime =
    shot.durationMs > 0 &&
    isValidFrameTime(currentTimeMs) &&
    currentTimeMs <= lastValidFrameTime(shot.durationMs);

  const adapterForTarget = (targetKey: string): MotionTargetAdapter =>
    targetKey.startsWith(BONE_TARGET_PREFIX) ? ADAPTERS.bone : adapter;

  const selectTarget = (targetKey: string): void => {
    if (selectionStore.getSelectedLayerId() !== layer.id) {
      selectionStore.select(layer.id);
    }
    // Selecting a Part row leaves direct Bone posing; a Bone row enters it.
    if (!targetKey.startsWith(BONE_TARGET_PREFIX)) selectionStore.selectBone(null);
    adapterForTarget(targetKey).select(targetKey);
  };

  const activateKey = (targetKey: string, timeMs: number, shiftKey = false): void => {
    setError(null);
    selectTarget(targetKey);
    // #1534 a Bone row selects the same source identity inside a copy.
    const instanceRef = resolveInstanceRefAt(targetKey, timeMs, undefined, adapterForTarget(targetKey));
    if (instanceRef) {
      // #1507 G1: capture the complete source identity, not just a part + time.
      const identity = {
        layerId: instanceRef.layerId,
        eventId: instanceRef.eventId,
        actionId: instanceRef.actionId,
      };
      const sourceFrameTimeMs = instanceRef.sourceFrameTimeMs;
      if (!shiftKey) {
        setSelectedKey({
          targetId: targetKey,
          timesMs: [timeMs],
          instance: {
            shotId: shot.id,
            ...identity,
            loopIndex: instanceRef.loopIndex,
            sourceFrameTimesMs: [sourceFrameTimeMs],
          },
        });
      } else {
        setSelectedKey((current) => {
          const sameInstance = Boolean(
            current?.instance &&
            current.instance.layerId === identity.layerId &&
            current.instance.eventId === identity.eventId &&
            current.instance.actionId === identity.actionId,
          );
          if (!current || current.targetId !== targetKey || !sameInstance) {
            return {
              targetId: targetKey,
              timesMs: [timeMs],
              instance: {
                shotId: shot.id,
                ...identity,
                loopIndex: instanceRef.loopIndex,
                sourceFrameTimesMs: [sourceFrameTimeMs],
              },
            };
          }
          const currentFrames = current.instance?.sourceFrameTimesMs ?? [];
          const nextFrames = currentFrames.includes(sourceFrameTimeMs)
            ? currentFrames.filter((candidate) => candidate !== sourceFrameTimeMs)
            : [...currentFrames, sourceFrameTimeMs].sort((left, right) => left - right);
          return nextFrames.length > 0
            ? {
                targetId: targetKey,
                timesMs: nextFrames
                  .map((frameTimeMsSource) => instanceProjectSourceFrame(frameTimeMsSource))
                  .filter((time): time is number => time !== null),
                instance: {
                  shotId: shot.id,
                  ...identity,
                  loopIndex: instanceRef.loopIndex,
                  sourceFrameTimesMs: nextFrames,
                },
              }
            : null;
        });
      }
      timelineUiStore.seek(timeMs, shot.durationMs);
      return;
    }
    if (!shiftKey) {
      setSelectedKey({ targetId: targetKey, timesMs: [timeMs] });
      timelineUiStore.seek(timeMs, shot.durationMs);
      return;
    }
    setSelectedKey((current) => {
      if (!current || current.targetId !== targetKey || current.instance) {
        return { targetId: targetKey, timesMs: [timeMs] };
      }
      const nextTimes = current.timesMs.includes(timeMs)
        ? current.timesMs.filter((candidate) => candidate !== timeMs)
        : [...current.timesMs, timeMs].sort((left, right) => left - right);
      return nextTimes.length > 0 ? { targetId: targetKey, timesMs: nextTimes } : null;
    });
  };

  const copySelectedPose = (): void => {
    if (blockWriteForSelection()) return;
    if (!activeTarget || singleSelectedKeyTime === null) return;
    try {
      setError(null);
      const pose = activeTargetAdapter.readPose(
        project,
        shot.id,
        layer.id,
        activeTarget,
        singleSelectedKeyTime,
        displayedActionIdentity,
      );
      setClipboard({ scope: scopeKey, sourceTimeMs: singleSelectedKeyTime, pose });
    } catch (operationError) {
      setError(errorText(operationError));
    }
  };

  const pasteAtPlayhead = (): void => {
    if (blockWriteForSelection()) return;
    if (!activeTarget || !clipboardMatches || !clipboard) return;
    if (!validPasteTime) {
      setError('请先将播放头移到镜头内的有效帧。');
      return;
    }
    if (
      !snapshot ||
      !isCurrentCharacterMotionContext({
        adapter: activeTargetAdapter,
        snapshot,
        instanceId,
        shotId: shot.id,
        layerId: layer.id,
        targetId: activeTarget,
      })
    ) {
      reportStale();
      return;
    }
    try {
      setError(null);
      const next = activeTargetAdapter.pastePose(snapshot.project, {
        shotId: shot.id,
        layerId: layer.id,
        targetId: activeTarget,
        targetTimeMs: currentTimeMs,
        pose: clipboard.pose,
        ...(displayedActionIdentity ? { actionEdit: displayedActionIdentity } : {}),
      });
      if (next !== snapshot.project) {
        editorProjectStore.updateProject(next, activeTargetAdapter.undoLabels.paste);
      }
      // #1506 F7 / #1507 G1: keep the selection identity-based inside an instance copy.
      const pastedEdit = instanceEdit && displayedActionIdentity
        ? resolveCharacterActionInstanceEditForInput(next, {
            shotId: shot.id,
            layerId: layer.id,
            timeMs: currentTimeMs,
            actionEdit: displayedActionIdentity,
          })
        : undefined;
      setSelectedKey(pastedEdit
        ? {
            targetId: activeTarget,
            timesMs: [currentTimeMs],
            instance: {
              shotId: shot.id,
              layerId: pastedEdit.layerId,
              eventId: pastedEdit.event.id,
              actionId: pastedEdit.actionId,
              loopIndex: pastedEdit.loopIndex,
              sourceFrameTimesMs: [pastedEdit.sourceFrameTimeMs],
            },
          }
        : { targetId: activeTarget, timesMs: [currentTimeMs] });
    } catch (operationError) {
      setError(errorText(operationError));
    }
  };

  /**
   * #1507 G1: re-resolve the stored selection identity against the live project
   * right before a write. A playhead inside another event/action, or an event
   * re-pointed to another private copy, deliberately resolves to `undefined`
   * instead of addressing the newly displayed copy.
   */
  const resolveSelectionInstanceEdit = (
    targetProject: Project,
  ): ResolvedCharacterActionInstanceEdit => {
    const identity = selectionMatchesDisplayedInstance ? selectedInstanceSelection : undefined;
    const sourceFrameTimeMs = selectedInstanceSourceFrames[0];
    if (!identity || sourceFrameTimeMs === undefined) {
      throw new Error('动作关键帧或工程状态已变化，请重新选择后再操作。');
    }
    const resolved = resolveCharacterActionInstanceEditForInput(targetProject, {
      shotId: shot.id,
      layerId: layer.id,
      timeMs: currentTimeMs,
      actionEdit: {
        eventId: identity.eventId,
        actionId: identity.actionId,
        localTimeMs: sourceFrameTimeMs,
        sourceTimeMs: sourceFrameTimeMs,
      },
    });
    if (resolved) return resolved;
    // Keep the precise stale-reference reason (the event was re-pointed or the
    // copy disappeared) instead of a generic message; nothing is written either way.
    const selectedShot = targetProject.shots.find((candidate) => candidate.id === shot.id);
    const selectedEvent = selectedShot?.timelineEvents.find(
      (event): event is CharacterActionEvent =>
        event.id === identity.eventId && event.type === 'character-action',
    );
    if (!selectedEvent) throw new Error('该角色动作段已不存在，请重新选择。');
    if (selectedEvent.actionId !== identity.actionId) {
      throw new Error('动作段引用已变化，请重新选择后再操作。');
    }
    throw new Error('当前动作段已不是独立副本，请重新选择。');
  };

  const deleteSelectedKey = (): void => {
    if (blockWriteForSelection()) return;
    if (!activeTarget || !canDeleteSelectedKey) return;
    if (
      !snapshot ||
      !isCurrentCharacterMotionContext({
        adapter: activeTargetAdapter,
        snapshot,
        instanceId,
        shotId: shot.id,
        layerId: layer.id,
        targetId: activeTarget,
        ...(instanceSelectionActive
          ? {}
          : { keyTimeMs: singleSelectedKeyTime ?? undefined }),
        instanceKeyTimes: instanceKeyTimesForTarget(activeTarget, activeTargetAdapter),
      })
    ) {
      reportStale();
      return;
    }
    try {
      setError(null);
      // #1506 F7: instance-copy deletes address the SOURCE frame identity, never
      // the (possibly off-grid or seek-snapped) Shot projection.
      if (instanceSelectionActive && singleSelectedSourceFrameTimeMs !== null) {
        if (!activeTargetAdapter.instanceDeleteKey) return;
        const selectionEdit = resolveSelectionInstanceEdit(snapshot.project);
        const next = activeTargetAdapter.instanceDeleteKey(
          snapshot.project,
          selectionEdit,
          activeTarget,
          singleSelectedSourceFrameTimeMs,
        );
        if (next !== snapshot.project) {
          editorProjectStore.updateProject(next, activeTargetAdapter.undoLabels.delete);
        }
        setSelectedKey(null);
        return;
      }
      if (singleSelectedKeyTime === null) return;
      const next = activeTargetAdapter.deleteKey(snapshot.project, {
        shotId: shot.id,
        layerId: layer.id,
        targetId: activeTarget,
        timeMs: singleSelectedKeyTime,
        ...(displayedActionIdentity ? { actionEdit: displayedActionIdentity } : {}),
      });
      editorProjectStore.updateProject(next, activeTargetAdapter.undoLabels.delete);
      setSelectedKey(null);
    } catch (operationError) {
      setError(errorText(operationError));
    }
  };

  const setEasing = (interpolationToNext: AnimationInterpolation): void => {
    if (blockWriteForSelection()) return;
    if (!activeTarget || singleSelectedKeyTime === null || !hasOutgoingInterval) return;
    if (
      !snapshot ||
      !isCurrentCharacterMotionContext({
        adapter: activeTargetAdapter,
        snapshot,
        instanceId,
        shotId: shot.id,
        layerId: layer.id,
        targetId: activeTarget,
        ...(instanceSelectionActive
          ? {}
          : { keyTimeMs: singleSelectedKeyTime }),
        instanceKeyTimes: instanceKeyTimesForTarget(activeTarget, activeTargetAdapter),
      })
    ) {
      reportStale();
      return;
    }
    try {
      setError(null);
      if (instanceSelectionActive && singleSelectedSourceFrameTimeMs !== null) {
        if (!activeTargetAdapter.instanceSetEasing) return;
        const selectionEdit = resolveSelectionInstanceEdit(snapshot.project);
        const next = activeTargetAdapter.instanceSetEasing(
          snapshot.project,
          selectionEdit,
          activeTarget,
          singleSelectedSourceFrameTimeMs,
          interpolationToNext,
        );
        if (next !== snapshot.project) {
          editorProjectStore.updateProject(next, activeTargetAdapter.undoLabels.easing);
        }
        return;
      }
      const next = activeTargetAdapter.setEasing(snapshot.project, {
        shotId: shot.id,
        layerId: layer.id,
        targetId: activeTarget,
        timeMs: singleSelectedKeyTime,
        interpolationToNext,
        ...(displayedActionIdentity ? { actionEdit: displayedActionIdentity } : {}),
      });
      if (next !== snapshot.project) {
        editorProjectStore.updateProject(next, activeTargetAdapter.undoLabels.easing);
      }
    } catch (operationError) {
      setError(errorText(operationError));
    }
  };

  const renderTrackStrip = (
    targetAdapter: MotionTargetAdapter,
    targetKey: string,
    targetLabel: string,
    selected: boolean,
    extraMarkerAttributes?: Record<string, string>,
    lockSegments?: readonly MotionKeyLockSegment[],
  ) => {
    const times = keyTimesFor(targetKey, targetAdapter).filter((time) => time <= shot.durationMs);
    const instanceRefs = instanceKeyRefsForTarget(targetKey, targetAdapter);
    const instanceRow = Boolean(instanceRefs?.length && instanceEdit?.mapping);
    const markerData = (timeMs: number): Record<string, string | undefined> => {
      const base = { 'data-part-id': targetKey, ...extraMarkerAttributes };
      if (!instanceRefs) return base;
      const ref = resolveInstanceRefAt(targetKey, timeMs, undefined, targetAdapter);
      if (!ref) return base;
      const collisions = instanceRefs.filter((candidate) => candidate.shotTimeMs === timeMs);
      return {
        ...base,
        'data-source-frame-index': String(ref.sourceFrameIndex),
        'data-source-frame-time-ms': String(ref.sourceFrameTimeMs),
        'data-action-id': ref.actionId,
        'data-event-id': ref.eventId,
        'data-loop-index': String(ref.loopIndex),
        ...(ref.sourceFrameIndex === 0 ? { 'data-source-protected': 'true' } : {}),
        ...(collisions.length > 1 ? { 'data-source-collision-count': String(collisions.length) } : {}),
      };
    };
    const dragStrategy: MotionKeyDragStrategy | undefined = instanceRow ? {
      captureIdentity: ({ fromTimesMs }) => {
        const mapping = instanceEdit?.mapping;
        if (!instanceEdit || !mapping) return null;
        const frames = new Map<number, number>();
        for (const timeMs of fromTimesMs) {
          const ref = resolveInstanceRefAt(targetKey, timeMs, undefined, targetAdapter);
          if (!ref) return null;
          frames.set(timeMs, ref.sourceFrameTimeMs);
        }
        return {
          shotId: shot.id,
          layerId: instanceEdit.layerId,
          partId: targetKey,
          eventId: instanceEdit.event.id,
          eventStartMs: instanceEdit.event.startMs,
          eventEndMs: instanceEdit.event.endMs,
          actionId: instanceEdit.actionId,
          loopIndex: instanceEdit.loopIndex,
          mapping: {
            sourceStartMs: mapping.sourceStartMs,
            sourceEndMs: mapping.sourceEndMs,
            playbackRate: mapping.playbackRate,
            loop: mapping.loop,
            reverse: mapping.reverse,
          },
          sourceFrameTimesByOrigin: frames,
        } satisfies MotionKeyDragSourceIdentity;
      },
      preview: ({ fromTimesMs, anchorTimeMs, unselectedTimesMs, deltaPx, pixelsPerMs: rowPixelsPerMs }) => {
        const frameByShot = new Map(instanceRefs!.map((ref) => [ref.shotTimeMs, ref.sourceFrameTimeMs]));
        const fromFrames = fromTimesMs.map((timeMs) => frameByShot.get(timeMs));
        const noop = {
          deltaFrames: 0,
          anchorPreviewTimeMs: anchorTimeMs,
          previewTimesByOrigin: new Map(fromTimesMs.map((timeMs) => [timeMs, timeMs])),
        };
        if (fromFrames.some((timeMs) => timeMs === undefined) || !instanceEdit?.mapping) return noop;
        const preview = previewCharacterActionSourceKeyGroupShift({
          event: instanceEdit.event,
          mapping: instanceEdit.mapping,
          loopIndex: instanceEdit.loopIndex,
          fromShotTimesMs: fromTimesMs,
          fromSourceFrameTimesMs: fromFrames as number[],
          anchorShotTimeMs: anchorTimeMs,
          unselectedSourceFrameTimesMs: unselectedTimesMs
            .map((timeMs) => frameByShot.get(timeMs))
            .filter((timeMs): timeMs is number => timeMs !== undefined),
          deltaPx,
          pixelsPerMs: rowPixelsPerMs,
        });
        return {
          deltaFrames: preview.sourceDeltaFrames,
          anchorPreviewTimeMs: preview.anchorSourceFrameTimeMs,
          previewTimesByOrigin: preview.previewShotTimesByOrigin,
          sourceDeltaFrames: preview.sourceDeltaFrames,
          sourceAnchorFrameTimeMs: preview.anchorSourceFrameTimeMs,
        };
      },
    } : undefined;
    return (
      <MotionKeyTrackStrip
        currentTimeMs={currentTimeMs}
        dragPreview={dragPreview}
        durationMs={shot.durationMs}
        editable={!layer.locked && !productPreviewOpen}
        {...(lockSegments ? { lockSegments } : {})}
        {...(dragStrategy ? { dragStrategy } : {})}
        isContextCurrent={(requiredTimesMs, sourceIdentity) => {
          if (!isCurrentCharacterMotionContext({
            adapter: targetAdapter,
            snapshot,
            instanceId,
            shotId: shot.id,
            layerId: layer.id,
            targetId: targetKey,
            requireSelectedTarget: false,
            keyTimesMs: requiredTimesMs,
            instanceKeyTimes: instanceKeyTimesForTarget(targetKey, targetAdapter),
          })) {
            return false;
          }
          // #1507 G1: a captured gesture/selection must still belong to the copy
          // displayed at the playhead, never to a re-pointed or sibling copy.
          if (!sourceIdentity) return true;
          // #1508 H1: the gesture also depends on the effective source mapping
          // (rate, source window, loop cycle) and the event's Shot range frozen
          // at pointer-down. A segment move/trim can invalidate the projection
          // even when its source mapping and both old keys still exist.
          const mapping = instanceEdit?.mapping;
          if (!instanceEdit ||
              !mapping ||
              sourceIdentity.shotId !== shot.id ||
              sourceIdentity.partId !== targetKey ||
              sourceIdentity.layerId !== instanceEdit.layerId ||
              sourceIdentity.eventId !== instanceEdit.event.id ||
              sourceIdentity.eventStartMs !== instanceEdit.event.startMs ||
              sourceIdentity.eventEndMs !== instanceEdit.event.endMs ||
              sourceIdentity.actionId !== instanceEdit.actionId ||
              sourceIdentity.loopIndex !== instanceEdit.loopIndex ||
              sourceIdentity.mapping.sourceStartMs !== mapping.sourceStartMs ||
              sourceIdentity.mapping.sourceEndMs !== mapping.sourceEndMs ||
              sourceIdentity.mapping.playbackRate !== mapping.playbackRate ||
              sourceIdentity.mapping.loop !== mapping.loop ||
              (sourceIdentity.mapping.reverse ?? false) !== mapping.reverse) {
            return false;
          }
          const currentFrames = new Set(
            (instanceKeyRefsForTarget(targetKey, targetAdapter) ?? []).map((ref) => ref.sourceFrameTimeMs),
          );
          return [...sourceIdentity.sourceFrameTimesByOrigin.values()]
            .every((sourceFrameTimeMs) => currentFrames.has(sourceFrameTimeMs));
        }}
        label={targetLabel}
        markerAriaLabel={(timeMs) => {
          if (!instanceRefs) return `${targetLabel} 动作关键帧 ${timeMs}ms`;
          const ref = resolveInstanceRefAt(targetKey, timeMs, undefined, targetAdapter);
          if (!ref) return `${targetLabel} 动作关键帧 ${timeMs}ms`;
          const cycle = instanceEdit?.mapping?.loop ? ` · 第 ${ref.loopIndex + 1} 圈` : '';
          return `${targetLabel} 源关键帧 ${ref.sourceFrameTimeMs}ms · 镜头 ${timeMs}ms${cycle}`;
        }}
        markerDataAttributes={markerData}
        pixelsPerMs={pixelsPerMs}
        protectedCue={protectedCueTargetId === targetKey}
        rowId={targetKey}
        selectedTimesMs={selected ? selectedKeyTimes : []}
        staleErrorMessage="动作关键帧已变化，请重新选择后再操作。"
        timesMs={times}
        trackWidth={trackWidth}
        onActivateKey={(timeMs, shiftKey) => activateKey(targetKey, timeMs, shiftKey)}
        onBlockedBaseDrag={() => {
          setError('基础姿势不能批量移动');
          setProtectedCueTargetId(targetKey);
        }}
        onCommitRetime={(fromTimesMs, deltaFrames, anchorNext, detail?: MotionKeyRetimeDetail) => {
          if (blockWriteForSelection()) return;
          if (!snapshot) {
            reportStale();
            return;
          }
          try {
            setError(null);
            // #1506 F7: a projected source-key drag commits the exact source
            // frame delta and re-selects the real new source identities.
            if (instanceRow && instanceRefs && instanceEdit && detail?.sourceDeltaFrames !== undefined) {
              if (detail.sourceDeltaFrames === 0) return;
              if (!isCurrentCharacterMotionContext({
                adapter: targetAdapter,
                snapshot,
                instanceId,
                shotId: shot.id,
                layerId: layer.id,
                targetId: targetKey,
                requireSelectedTarget: false,
                keyTimesMs: fromTimesMs,
                instanceKeyTimes: instanceKeyTimesForTarget(targetKey, targetAdapter),
              })) {
                reportStale();
                return;
              }
              if (!targetAdapter.instanceRetimeKeys) return;
              // #1507 G1: commit through the gesture's captured identity; a
              // re-rendered copy must not inherit an older gesture's drag.
              const capturedIdentity = detail.sourceIdentity;
              let commitEdit = instanceEdit;
              if (capturedIdentity) {
                if (capturedIdentity.layerId !== instanceEdit.layerId ||
                    capturedIdentity.eventId !== instanceEdit.event.id ||
                    capturedIdentity.actionId !== instanceEdit.actionId) {
                  reportStale();
                  return;
                }
                const anchorSourceFrameTimeMs = capturedIdentity.sourceFrameTimesByOrigin.values().next().value;
                const anchored = resolveCharacterActionInstanceEditForInput(snapshot.project, {
                  shotId: shot.id,
                  layerId: layer.id,
                  timeMs: currentTimeMs,
                  actionEdit: {
                    eventId: capturedIdentity.eventId,
                    actionId: capturedIdentity.actionId,
                    localTimeMs: anchorSourceFrameTimeMs ?? 0,
                    sourceTimeMs: anchorSourceFrameTimeMs,
                  },
                });
                if (!anchored) {
                  reportStale();
                  return;
                }
                commitEdit = anchored;
              }
              const frameByShot = new Map(instanceRefs.map((ref) => [ref.shotTimeMs, ref.sourceFrameTimeMs]));
              const fromFrames = fromTimesMs.map(
                (timeMs) => capturedIdentity?.sourceFrameTimesByOrigin.get(timeMs)
                  ?? frameByShot.get(timeMs),
              );
              if (fromFrames.some((timeMs) => timeMs === undefined)) {
                reportStale();
                return;
              }
              const next = targetAdapter.instanceRetimeKeys(
                snapshot.project,
                commitEdit,
                targetKey,
                fromFrames as number[],
                detail.sourceDeltaFrames,
              );
              if (next !== snapshot.project) {
                editorProjectStore.updateProject(
                  next,
                  fromTimesMs.length === 1
                    ? targetAdapter.undoLabels.retimeSingle
                    : targetAdapter.undoLabels.retimeBatch,
                );
              }
              const movedFrames = (fromFrames as number[])
                .map((sourceFrameTimeMs) =>
                  frameTimeMs(
                    Math.round((sourceFrameTimeMs * TIMELINE_FPS) / 1_000)
                      + detail.sourceDeltaFrames!,
                  ))
                .sort((left, right) => left - right);
              const movedShots = movedFrames
                .map((sourceFrameTimeMs) => instanceProjectSourceFrame(sourceFrameTimeMs))
                .filter((timeMs): timeMs is number => timeMs !== null);
              setSelectedKey({
                targetId: targetKey,
                timesMs: movedShots,
                instance: {
                  shotId: shot.id,
                  layerId: commitEdit.layerId,
                  eventId: commitEdit.event.id,
                  actionId: commitEdit.actionId,
                  loopIndex: commitEdit.loopIndex,
                  sourceFrameTimesMs: movedFrames,
                },
              });
              const anchorSourceTimeMs = detail.anchorSourceFrameTimeMs;
              const seekTimeMs = anchorSourceTimeMs !== undefined
                ? instanceProjectSourceFrame(anchorSourceTimeMs) ?? anchorNext
                : anchorNext;
              timelineUiStore.seek(seekTimeMs, shot.durationMs);
              return;
            }
            if (fromTimesMs.length === 1) {
              const next = targetAdapter.retimeKey(snapshot.project, {
                shotId: shot.id,
                layerId: layer.id,
                targetId: targetKey,
                fromTimeMs: fromTimesMs[0]!,
                toTimeMs: anchorNext,
                ...(displayedActionIdentity ? { actionEdit: displayedActionIdentity } : {}),
              });
              if (next !== snapshot.project) {
                editorProjectStore.updateProject(next, targetAdapter.undoLabels.retimeSingle);
              }
              setSelectedKey({ targetId: targetKey, timesMs: [anchorNext] });
              timelineUiStore.seek(anchorNext, shot.durationMs);
              return;
            }
            const next = targetAdapter.retimeKeys(snapshot.project, {
              shotId: shot.id,
              layerId: layer.id,
              targetId: targetKey,
              fromTimesMs,
              deltaFrames,
              ...(displayedActionIdentity ? { actionEdit: displayedActionIdentity } : {}),
            });
            if (next !== snapshot.project) {
              editorProjectStore.updateProject(next, targetAdapter.undoLabels.retimeBatch);
            }
            const movedTimes = fromTimesMs
              .map((origin) =>
                frameTimeMs(Math.round((origin * TIMELINE_FPS) / 1_000) + deltaFrames),
              )
              .sort((left, right) => left - right);
            setSelectedKey({ targetId: targetKey, timesMs: movedTimes });
            timelineUiStore.seek(anchorNext, shot.durationMs);
          } catch (operationError) {
            setError(errorText(operationError));
          }
        }}
        onDragPreview={(preview) => {
          // #1506 F7: the live preview keeps the exact source identity alongside
          // the Shot projection so it can never be mistaken for a Shot-grid key.
          setDragPreview(instanceRow && preview
            ? {
                ...preview,
                sourceFrameTimesByOrigin: new Map(
                  [...preview.previewTimesByOrigin.keys()].map((shotTimeMs) => [
                    shotTimeMs,
                    resolveInstanceRefAt(targetKey, shotTimeMs, undefined, targetAdapter)
                      ?.sourceFrameTimeMs ?? shotTimeMs,
                  ]),
                ),
              }
            : preview);
        }}
        onError={setError}
        onPointerDownKeyArea={() => selectTarget(targetKey)}
      />
    );
  };

  const renderBoneRow = (bone: CharacterBone, index: number) => {
    const targetKey = boneTargetKey(bone.id);
    const selected = bone.id === selectedBoneRowId;
    const label = characterBoneDisplayName(bone, index);
    const selectRow = () => {
      selectTarget(targetKey);
      if (selected) setSelectedKey(null);
    };
    return (
      <div
        key={targetKey}
        ref={selected ? selectedRowRef : undefined}
        className="timeline-lane character-motion-lane character-bone-lane"
        aria-label={`${label} 骨骼关键帧`}
        data-testid="character-bone-lane"
        data-bone-id={bone.id}
        data-selected-bone={selected ? 'true' : 'false'}
        onPointerDown={(event) => {
          event.stopPropagation();
          selectRow();
        }}
        onClick={(event) => {
          event.stopPropagation();
          selectRow();
        }}
      >
        <span className="timeline-lane-label" title={label}>
          <button
            type="button"
            className="character-motion-part-select"
            aria-pressed={selected}
            aria-label={label}
            onPointerDown={(event) => {
              event.stopPropagation();
              selectRow();
            }}
            onClick={(event) => {
              event.stopPropagation();
              selectRow();
            }}
          >
            <span className="timeline-lane-label-text">{label}</span>
          </button>
        </span>
        {renderTrackStrip(ADAPTERS.bone, targetKey, label, selected, {
          'data-bone-id': bone.id,
        }, lockCoverage.get(bone.id))}
      </div>
    );
  };

  const renderSemanticNodeRow = (node: CharacterNode) => {
    const selected = node.id === nodeId;
    const isMotionNode = node.motion === 'character-clip-v3';
    const onSelectRow = () => {
      selectionStore.selectCharacterNode(node.id);
      if (selected && isMotionNode) setSelectedKey(null);
    };
    return (
      <div
        key={node.id}
        ref={selected ? selectedRowRef : undefined}
        className="timeline-lane character-motion-lane"
        aria-label={isMotionNode ? `${node.name} 动作关键帧` : undefined}
        data-testid="character-node-lane"
        data-character-node-id={node.id}
        {...(isMotionNode ? { 'data-part-id': node.id } : {})}
        data-selected-part={selected ? 'true' : 'false'}
        onPointerDown={(event) => {
          event.stopPropagation();
          onSelectRow();
        }}
        onClick={(event) => {
          event.stopPropagation();
          onSelectRow();
        }}
      >
        <span className="timeline-lane-label" title={node.name}>
          <button
            className="character-motion-part-select"
            type="button"
            aria-pressed={selected}
            aria-label={isMotionNode ? node.name : undefined}
            onPointerDown={(event) => {
              if (!isMotionNode) return;
              event.stopPropagation();
              selectionStore.selectCharacterNode(node.id);
            }}
            onClick={(event) => {
              if (!isMotionNode) return;
              event.stopPropagation();
              selectionStore.selectCharacterNode(node.id);
            }}
          >
            <span className="timeline-lane-label-text">{node.name}</span>
          </button>
        </span>
        {isMotionNode
          ? renderTrackStrip(ADAPTERS.v3, node.id, node.name, selected, { 'data-character-node-id': node.id })
          : <div className="timeline-lane-content" style={{ width: `${trackWidth}px` }} />}
      </div>
    );
  };

  return (
    <>
      <MotionKeyToolbar
        ariaLabel="动作关键帧操作"
        canCopy={singleSelectedKeyTime !== null}
        canDelete={canDeleteSelectedKey}
        canPaste={Boolean(clipboardMatches && validPasteTime)}
        followingKeyTime={followingKeyTime}
        hasOutgoingInterval={hasOutgoingInterval}
        previousKeyTime={previousKeyTime}
        selectedCount={selectedKeyTimes.length}
        selectedEasing={selectedEasing}
        singleSelectedKeyTime={singleSelectedKeyTime}
        testIdPrefix="character-motion"
        toolbarHost={toolbarHost}
        toolbarTestId="character-motion-toolbar"
        visible={Boolean(activeTarget && !layer.locked && !productPreviewOpen)}
        onCopyPose={copySelectedPose}
        onDeleteKey={deleteSelectedKey}
        onPastePose={pasteAtPlayhead}
        onSeekKey={(timeMs) => {
          if (activeTarget) activateKey(activeTarget, timeMs);
        }}
        onSetEasing={setEasing}
      />

      {laneMode === 'v3' ? (
        <>
          {view.nodes.map(renderSemanticNodeRow)}
          {mouthCueLane}
        </>
      ) : (
        <>
          <div
            aria-label="人物动作总览"
            className="timeline-lane character-motion-overview-lane"
            data-expanded={groupExpanded ? 'true' : 'false'}
            data-testid="character-motion-overview-lane"
            role="group"
          >
            <span
              className="timeline-lane-label character-motion-overview-label"
              data-track-label="character-motion-overview"
              title="人物动作"
            >
              <button
                type="button"
                className="character-motion-group-toggle"
                data-testid="character-motion-group-toggle"
                aria-expanded={groupExpanded}
                aria-label={groupExpanded ? '收起人物动作轨道' : '展开人物动作轨道'}
                title={groupExpanded ? '收起人物动作轨道' : '展开人物动作轨道'}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  setGroupExpanded((expanded) => !expanded);
                }}
              >
                {groupExpanded ? (
                  <ChevronDown aria-hidden="true" size={13} />
                ) : (
                  <ChevronRight aria-hidden="true" size={13} />
                )}
              </button>
              <span className="timeline-lane-label-text">人物动作</span>
            </span>
            <div
              className="timeline-lane-content character-motion-overview-keys"
              style={{ width: `${trackWidth}px` }}
              onPointerDownCapture={(event) => {
                if (event.pointerType !== 'touch' || event.button !== 0) return;
                const nearestTime = resolveNearestCharacterMotionKey({
                  pointerX: event.clientX,
                  trackLeft: event.currentTarget.getBoundingClientRect().left,
                  pixelsPerMs,
                  timesMs: overviewTimes,
                });
                if (nearestTime === null) return;
                event.stopPropagation();
                if (overviewTouchSessionRef.current) return;
                overviewTouchSessionRef.current = {
                  pointerId: event.pointerId,
                  ownerTimeMs: nearestTime,
                };
                event.currentTarget.setPointerCapture?.(event.pointerId);
              }}
              onPointerUpCapture={(event) => {
                const session = overviewTouchSessionRef.current;
                if (!session || session.pointerId !== event.pointerId) return;
                event.stopPropagation();
                overviewTouchSessionRef.current = null;
                if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
                  event.currentTarget.releasePointerCapture(event.pointerId);
                }
                suppressOverviewClickRef.current = true;
                window.setTimeout(() => {
                  suppressOverviewClickRef.current = false;
                }, 0);
                timelineUiStore.seek(session.ownerTimeMs, shot.durationMs);
              }}
              onPointerCancelCapture={(event) => {
                if (overviewTouchSessionRef.current?.pointerId === event.pointerId) {
                  overviewTouchSessionRef.current = null;
                }
              }}
              onLostPointerCapture={(event) => {
                if (overviewTouchSessionRef.current?.pointerId === event.pointerId) {
                  overviewTouchSessionRef.current = null;
                }
              }}
              onClickCapture={(event) => {
                if (!suppressOverviewClickRef.current) return;
                event.stopPropagation();
                suppressOverviewClickRef.current = false;
              }}
            >
              {overviewTimes.map((time) => (
                <button
                  type="button"
                  key={time}
                  className="character-motion-overview-marker"
                  data-testid="character-motion-overview-marker"
                  data-time-ms={time}
                  aria-label={`人物动作总览关键帧 ${time}ms`}
                  aria-current={time === currentTimeMs ? 'true' : undefined}
                  style={{ left: time * pixelsPerMs }}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    timelineUiStore.seek(time, shot.durationMs);
                  }}
                >
                  <span aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>

          {groupExpanded ? (
            <>
              {visibleParts.map((part) => {
                const selected = part.partId === partId;
                return (
                  <div
                    key={part.partId}
                    ref={selected ? selectedRowRef : undefined}
                    className="timeline-lane character-motion-lane"
                    aria-label={`${part.name} 动作关键帧`}
                    data-part-id={part.partId}
                    data-selected-part={selected ? 'true' : 'false'}
                    data-testid="character-motion-part-lane"
                    onPointerDown={(event) => {
                      event.stopPropagation();
                      selectTarget(part.partId);
                      if (selected) setSelectedKey(null);
                    }}
                    onClick={(event) => {
                      event.stopPropagation();
                      selectTarget(part.partId);
                      if (selected) setSelectedKey(null);
                    }}
                  >
                    <span className="timeline-lane-label" title={part.name}>
                      <button
                        type="button"
                        className="character-motion-part-select"
                        aria-pressed={selected}
                        aria-label={part.name}
                        onPointerDown={(event) => {
                          event.stopPropagation();
                          selectTarget(part.partId);
                        }}
                        onClick={(event) => {
                          event.stopPropagation();
                          selectTarget(part.partId);
                        }}
                      >
                        <span className="timeline-lane-label-text">{part.name}</span>
                      </button>
                    </span>
                    {renderTrackStrip(adapter, part.partId, part.name, selected)}
                  </div>
                );
              })}
              {boneRows.map(renderBoneRow)}
            </>
          ) : null}
        </>
      )}
      {error ? (
        <PositionLaneErrorNotice message={error} onDismiss={() => setError(null)} />
      ) : null}
    </>
  );
}
