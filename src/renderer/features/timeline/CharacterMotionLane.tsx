import { CharacterActionSourceAmplitudeControls } from './CharacterActionSourceAmplitudeControls';
import { CharacterActionSourceGroupControls } from './CharacterActionSourceGroupControls';
import { canPasteMotionKeyAt, editMotionKeys, isCurrentMotionLane, toggleMotionKeyTime } from './editMotionKeys';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Button } from '../../ui/Button';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  characterActionInstanceCompositeKeyEasingAtShotTime,
  characterActionInstanceHasOutgoingIntervalAtShotTime,
  characterActionInstanceKeyRefs,
  characterActionSourceFrameShotTime,
  characterActionSourceFrameIndexForTimeMs,
  deleteCharacterActionInstanceKeyAtSourceFrame,
  deleteMouthCueEvent,
  previewCharacterActionSourceKeyGroupShift,
  retimeCharacterActionInstanceSourceKeys,
  setCharacterActionInstanceKeyEasingAtSourceFrame,
  characterBoneCompositeKeyEasing,
  characterBoneCompositeKeyTimes,
  characterBoneProtectedPartIds,
  characterBonePoseValues,
  characterCompositeKeyEasing,
  characterCompositeKeyTimes,
  CharacterBoneService,
  CharacterMotionService,
  characterMotionValues,
  characterActionInstanceTargetValues,
  pasteCharacterActionInstancePose,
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
  resolveCharacterActionInstanceEditForInput,
  refreshCharacterActionPlayheadEdit,
  resolveCharacterEndEffectorBoneCoverage,
  TIMELINE_FPS,
  type AnimationInterpolation,
  type CharacterActionEvent,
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
import { timelineUiStore, type MotionSourceKeyJump } from './timelineUiStore';

export interface CharacterMotionLaneProps {
  project: Project;
  shot: Shot;
  layerId: string | null;
  pixelsPerMs: number;
  currentTimeMs: number;
  trackWidth?: number;
  toolbarHost?: HTMLElement | null;
  productPreviewOpen?: boolean;
  playbackActive?: boolean;
  authoringSuspended?: boolean;
}

interface PoseClipboard {
  scope: string;
  pose: CharacterMotionValues;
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
  /** Shot playhead immediately after a single source marker was activated. */
  sourceMarkerFocus?: { shotTimeMs: number; mappingKey: string };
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
  readPose(project: Project, shotId: string, layerId: string, targetId: string, timeMs: number): CharacterMotionValues;
  deleteKey(project: Project, input: { shotId: string; layerId: string; targetId: string; timeMs: number }): Project;
  retimeKey(project: Project, input: { shotId: string; layerId: string; targetId: string; fromTimeMs: number; toTimeMs: number }): Project;
  retimeKeys(project: Project, input: { shotId: string; layerId: string; targetId: string; fromTimesMs: readonly number[]; deltaFrames: number }): Project;
  pastePose(project: Project, input: { shotId: string; layerId: string; targetId: string; targetTimeMs: number; pose: CharacterMotionValues }): Project;
  setEasing(project: Project, input: { shotId: string; layerId: string; targetId: string; timeMs: number; interpolationToNext: AnimationInterpolation }): Project;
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
    partId: string,
  ): CharacterActionInstanceKeyRef[];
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
    readPose: (project, shotId, layerId, targetId, timeMs) =>
      characterMotionValues(project, {
        shotId,
        layerId,
        partId: targetId,
        timeMs,
        autoKey: true,
        actionEdit: null,
      }),
    deleteKey: (project, { shotId, layerId, targetId, timeMs }) =>
      motionService.deleteCompositeKey(project, { shotId, layerId, partId: targetId, timeMs, actionEdit: null }),
    retimeKey: (project, { shotId, layerId, targetId, fromTimeMs, toTimeMs }) =>
      motionService.retimeCompositeKey(project, {
        shotId,
        layerId,
        partId: targetId,
        actionEdit: null,
        fromTimeMs,
        toTimeMs,
      }),
    retimeKeys: (project, { shotId, layerId, targetId, fromTimesMs, deltaFrames }) =>
      motionService.retimeCompositeKeys(project, {
        shotId,
        layerId,
        partId: targetId,
        actionEdit: null,
        fromTimesMs,
        deltaFrames,
      }),
    pastePose: (project, { shotId, layerId, targetId, targetTimeMs, pose }) =>
      motionService.pasteCompositePose(project, {
        shotId,
        layerId,
        partId: targetId,
        actionEdit: null,
        targetTimeMs,
        pose,
      }),
    setEasing: (project, { shotId, layerId, targetId, timeMs, interpolationToNext }) =>
      motionService.setCompositeKeyEasing(project, {
        shotId,
        layerId,
        partId: targetId,
        actionEdit: null,
        timeMs,
        interpolationToNext,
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
    readPose: (project, shotId, layerId, targetId, timeMs) =>
      characterBonePoseValues(project, {
        shotId,
        layerId,
        boneId: boneIdFromTargetKey(targetId),
        timeMs,
      }),
    deleteKey: (project, { shotId, layerId, targetId, timeMs }) =>
      boneService.deleteBoneKey(project, {
        shotId,
        layerId,
        boneId: boneIdFromTargetKey(targetId),
        timeMs,
      }),
    retimeKey: (project, { shotId, layerId, targetId, fromTimeMs, toTimeMs }) =>
      boneService.retimeBoneKey(project, {
        shotId,
        layerId,
        boneId: boneIdFromTargetKey(targetId),
        fromTimeMs,
        toTimeMs,
      }),
    retimeKeys: (project, { shotId, layerId, targetId, fromTimesMs, deltaFrames }) =>
      boneService.retimeBoneKeys(project, {
        shotId,
        layerId,
        boneId: boneIdFromTargetKey(targetId),
        fromTimesMs,
        deltaFrames,
      }),
    pastePose: (project, { shotId, layerId, targetId, targetTimeMs, pose }) =>
      boneService.pasteBonePose(project, {
        shotId,
        layerId,
        boneId: boneIdFromTargetKey(targetId),
        targetTimeMs,
        pose,
      }),
    setEasing: (project, { shotId, layerId, targetId, timeMs, interpolationToNext }) =>
      boneService.setBoneKeyEasing(project, {
        shotId,
        layerId,
        boneId: boneIdFromTargetKey(targetId),
        timeMs,
        interpolationToNext,
      }),
    hasTarget: (boneProject, boneLayer, targetId) =>
      resolveCharacterBoneList(boneProject, boneLayer).some(
        (bone) => bone.id === boneIdFromTargetKey(targetId),
      ),
    isSelected: (targetId) =>
      selectionStore.getSelectedBoneId() === boneIdFromTargetKey(targetId),
    select: (targetId) =>
      selectionStore.selectBone(boneIdFromTargetKey(targetId)),
    instanceKeyRefs: (edit, id) => characterActionInstanceKeyRefs(edit, sourceTarget(id)),
    instanceHasOutgoingInterval: (edit, id, t) => characterActionInstanceHasOutgoingIntervalAtShotTime(edit, sourceTarget(id), t),
    instanceEasing: (edit, id, t) => characterActionInstanceCompositeKeyEasingAtShotTime(edit, sourceTarget(id), t),
    instanceDeleteKey: (project, edit, id, t) => deleteCharacterActionInstanceKeyAtSourceFrame(project, edit, sourceTarget(id), t),
    instanceRetimeKeys: (project, edit, id, times, delta) => retimeCharacterActionInstanceSourceKeys(project, edit, sourceTarget(id), times, delta),
    instanceSetEasing: (project, edit, id, t, easing) => setCharacterActionInstanceKeyEasingAtSourceFrame(project, edit, sourceTarget(id), t, easing),

  },
};

function sourceTarget(targetId: string) {
  return targetId.startsWith(BONE_TARGET_PREFIX) ? { boneId: boneIdFromTargetKey(targetId) } : targetId;
}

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
    !isCurrentMotionLane(snapshot, instanceId, shotId, layerId) ||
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
  playbackActive = false,
  authoringSuspended = false,
}: CharacterMotionLaneProps): React.JSX.Element | null {
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribePresentation,
    editorProjectStore.getSnapshot,
  );
  const instanceId = editorProjectStore.getProjectInstanceId();
  const nodeId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedCharacterNodeId);
  const selectedBoneId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedBoneId);
  const selectedActionTarget = useSyncExternalStore(selectionStore.subscribe, selectionStore.getCharacterPartActionTarget);
  const partId = adaptivePartIdForNodeId(nodeId);
  const revealNonce = useSyncExternalStore(
    timelineUiStore.subscribeSettings,
    () => timelineUiStore.getSnapshot().characterMotionRevealNonce,
  );
  const sourceJump = useSyncExternalStore(timelineUiStore.subscribeSettings, () => timelineUiStore.getSnapshot().motionSourceKeyJump);
  const applySourceJump = useRef<((request: MotionSourceKeyJump) => void) | undefined>(undefined);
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
  const actionSelection = () => selectionStore.getSelectedLayerId() === layerId
    ? selectionStore.getCharacterPartActionTarget() : undefined;
  const selectedTarget = selectionStore.getSelectedLayerId() === layerId ? selectedActionTarget : undefined;
  const explicitAction = typeof selectedTarget === 'string' ? selectedTarget : undefined;
  const baseSelected = selectedTarget === null;
  const actionEventId = explicitAction ?? selectedKey?.instance?.eventId;
  const instanceEdit = layer && laneMode === 'v1' && !baseSelected
    ? resolveCharacterActionInstanceEditForInput(project, {
        shotId: shot.id,
        layerId: layer.id,
        timeMs: currentTimeMs, eventId: actionEventId,
      })
    : undefined;
  const markerMappingKey = instanceEdit?.mapping
    ? JSON.stringify([instanceEdit.event.startMs, instanceEdit.event.endMs, instanceEdit.mapping]) : '';
  const explicitActionUnavailable = laneMode === 'v1' && Boolean(explicitAction && (!instanceEdit?.mapping || instanceEdit.holding));
  /** #1507 G1: track the displayed copy (and its loop cycle) or clear the selection. */
  useEffect(() => {
    setSelectedKey((current) => {
      const identity = current?.instance;
      if (!identity || !instanceEdit?.mapping) return current?.instance ? null : current;
      if (identity.layerId !== instanceEdit.layerId ||
          identity.eventId !== instanceEdit.event.id ||
          identity.actionId !== instanceEdit.actionId) {
        return null;
      }
      // Same source identity on another cycle: keep the key, re-label the occurrence.
      const focus = current.sourceMarkerFocus?.shotTimeMs === timelineUiStore.getSnapshot().currentTimeMs &&
        current.sourceMarkerFocus.mappingKey === markerMappingKey && identity.loopIndex === instanceEdit.loopIndex
        ? current.sourceMarkerFocus : undefined;
      if (identity.loopIndex === instanceEdit.loopIndex && focus === current.sourceMarkerFocus) return current;
      return { ...current, sourceMarkerFocus: focus, instance: { ...identity, loopIndex: instanceEdit.loopIndex } };
    });
  }, [instanceEdit, currentTimeMs, markerMappingKey]);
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
    selectedTarget === undefined ? false : selectedTarget,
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

  useLayoutEffect(() => {
    if (!sourceJump || !layer || !view?.nodes.length || sourceJump.layerId !== layer.id || sourceJump.shotId !== shot.id ||
      sourceJump.instanceId !== instanceId || sourceJump.projectId !== project.id) return;
    if (authoringSuspended || productPreviewOpen || playbackActive) return;
    if (snapshot?.revision === sourceJump.revision) applySourceJump.current?.(sourceJump);
    timelineUiStore.requestMotionSourceKeyJump(undefined);
  }, [sourceJump, layer, view?.nodes.length, shot.id, instanceId, project.id, snapshot?.revision,
    authoringSuspended, playbackActive, productPreviewOpen]);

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
      editMotionKeys(
        snapshot,
        instanceId,
        '删除角色嘴型',
        (project) => deleteMouthCueEvent(project, shot.id, layer.id, eventId),
      );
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
  const instanceKeyRefsFor = (targetId: string): CharacterActionInstanceKeyRef[] | null => {
    if (laneMode !== 'v1' || !instanceEdit) return null;
    const refs = (targetId.startsWith(BONE_TARGET_PREFIX) ? ADAPTERS.bone : adapter).instanceKeyRefs?.(instanceEdit, targetId);
    return refs && (!targetId.startsWith(BONE_TARGET_PREFIX) || instanceEdit.action.boneTracks?.some(track =>
      track.boneId === boneIdFromTargetKey(targetId))) ? refs : null;
  };
  const instanceKeyTimesFor = (targetId: string): number[] | null => {
    const refs = instanceKeyRefsFor(targetId);
    return refs
      ? [...new Set(refs.map((ref) => ref.shotTimeMs))].sort((left, right) => left - right)
      : null;
  };
  const instanceRefsAtShotTime = (
    targetId: string,
    shotTimeMs: number,
  ): CharacterActionInstanceKeyRef[] =>
    (instanceKeyRefsFor(targetId) ?? []).filter((ref) => ref.shotTimeMs === shotTimeMs);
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
  ): CharacterActionInstanceKeyRef | undefined => {
    const refs = instanceRefsAtShotTime(targetId, shotTimeMs);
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
  const keyTimesFor = (
    targetId: string,
    targetAdapter: MotionTargetAdapter = adapter,
  ): number[] =>
    instanceKeyTimesFor(targetId) ??
    (explicitAction && !targetId.startsWith(BONE_TARGET_PREFIX) && laneMode === 'v1' ? [] : targetAdapter.keyTimes(layer, targetId));
  const hasOutgoingIntervalFor = (
    targetId: string,
    shotTimeMs: number,
    targetAdapter: MotionTargetAdapter = adapter,
  ): boolean => {
    if (instanceKeyTimesFor(targetId) && instanceEdit && targetAdapter.instanceHasOutgoingInterval) {
      return targetAdapter.instanceHasOutgoingInterval(instanceEdit, targetId, shotTimeMs);
    }
    return targetAdapter.hasOutgoingInterval(layer, targetId, shotTimeMs);
  };
  const easingFor = (
    targetId: string,
    shotTimeMs: number,
    targetAdapter: MotionTargetAdapter = adapter,
  ): AnimationInterpolation | null => {
    if (instanceKeyTimesFor(targetId) && instanceEdit && targetAdapter.instanceEasing) {
      return targetAdapter.instanceEasing(instanceEdit, targetId, shotTimeMs);
    }
    return targetAdapter.easing(layer, targetId, shotTimeMs);
  };
  /** Instance-copy source keys are Shot times, so they validate late writes too. */
  const instanceKeyTimesForTarget = (targetId: string): readonly number[] | undefined =>
    instanceKeyTimesFor(targetId) ?? undefined;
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
      bones.some((bone) => hasAuthoredCharacterBoneMotion(layer, bone.id)));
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
    instanceEdit?.mapping &&
    selectedInstanceSelection.layerId === instanceEdit.layerId &&
    selectedInstanceSelection.eventId === instanceEdit.event.id &&
    selectedInstanceSelection.actionId === instanceEdit.actionId,
  );
  const currentInstanceSourceFrames = new Set(
    selectionMatchesDisplayedInstance && activeTarget
      ? (instanceKeyRefsFor(activeTarget) ?? []).map((ref) => ref.sourceFrameTimeMs)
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
    : !explicitActionUnavailable && activeTarget && selectedKey?.targetId === activeTarget && !selectedKey.instance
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
  const sourceClipboardEdit = activeTarget && instanceKeyRefsFor(activeTarget) ? instanceEdit : undefined;
  const clipboardScope = JSON.stringify([scopeKey, sourceClipboardEdit?.event.id, sourceClipboardEdit?.actionId]);
  const clipboardMatches = clipboard?.scope === clipboardScope;
  const pasteToSelectedSource = Boolean(sourceClipboardEdit?.mapping && selectedKey?.sourceMarkerFocus?.shotTimeMs === currentTimeMs &&
    selectedKey.sourceMarkerFocus.mappingKey === markerMappingKey &&
    selectedInstanceSelection?.loopIndex === sourceClipboardEdit.loopIndex && singleSelectedSourceFrameTimeMs !== null);
  const selectedHeldSource = sourceClipboardEdit?.holding &&
    (pasteToSelectedSource || singleSelectedSourceFrameTimeMs === sourceClipboardEdit.sourceFrameTimeMs);
  const validPasteTime = (!explicitActionUnavailable || selectedHeldSource) &&
    (!sourceClipboardEdit?.holding || selectedHeldSource) && canPasteMotionKeyAt(currentTimeMs, shot.durationMs);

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

  const activateKey = (targetKey: string, timeMs: number, shiftKey = false, preferredSource?: CharacterActionInstanceKeyRef): void => {
    setError(null);
    selectionStore.selectRootKeys([]);
    selectTarget(targetKey);
    const instanceRef = preferredSource ?? resolveInstanceRefAt(targetKey, timeMs);
    if (instanceRef) {
      if (explicitAction) selectionStore.selectCharacterAction(instanceRef.eventId);
      // #1507 G1: capture the complete source identity, not just a part + time.
      const identity = {
        layerId: instanceRef.layerId,
        eventId: instanceRef.eventId,
        actionId: instanceRef.actionId,
      };
      const sourceFrameTimeMs = instanceRef.sourceFrameTimeMs;
      // A display marker can fall between Shot frames. Prefer an exact
      // source hit in this cycle, then the nearest live frame for viewing.
      const ordinal = characterActionSourceFrameIndexForTimeMs(timeMs);
      const nearby = [ordinal, ordinal - 1, ordinal + 1].filter(index => index >= 0)
        .map(index => frameTimeMs(index)).filter(at => at <= shot.durationMs)
        .sort((a, b) => Math.abs(a - timeMs) - Math.abs(b - timeMs));
      const candidates = nearby.map(at => ({ at, edit: refreshCharacterActionPlayheadEdit(project,
        { shotId: shot.id, layerId: layer.id, timeMs: at }, instanceRef) })).filter(row => row.edit?.mapping);
      const focus = candidates.find(row => row.edit?.sourceFrameTimeMs === sourceFrameTimeMs) ??
        candidates.find(row => !row.edit?.holding);
      // Markers are rendered for the current cycle. If no nearby Shot
      // frame belongs to it, keep the viewer in that cycle instead of seeking
      // an approximate frame in another occurrence.
      timelineUiStore.seek(focus?.at ?? currentTimeMs, shot.durationMs);
      const sourceMarkerFocus = { shotTimeMs: timelineUiStore.getSnapshot().currentTimeMs, mappingKey: markerMappingKey };
      const instance = { shotId: shot.id, ...identity, loopIndex: instanceRef.loopIndex };
      setSelectedKey((current) => {
        const previous = current?.instance;
        if (!shiftKey || current?.targetId !== targetKey || !previous ||
            previous.layerId !== identity.layerId || previous.eventId !== identity.eventId ||
            previous.actionId !== identity.actionId) {
          return {
            targetId: targetKey, timesMs: [timeMs], sourceMarkerFocus,
            instance: { ...instance, sourceFrameTimesMs: [sourceFrameTimeMs] },
          };
        }
        const nextFrames = toggleMotionKeyTime(previous.sourceFrameTimesMs, sourceFrameTimeMs);
        if (!nextFrames.length) return null;
        return {
          targetId: targetKey,
          ...(nextFrames.length === 1 ? { sourceMarkerFocus } : {}),
          timesMs: nextFrames.map(instanceProjectSourceFrame).filter((time): time is number => time !== null),
          instance: { ...instance, sourceFrameTimesMs: nextFrames },
        };
      });
      return;
    }
    if (!baseSelected) selectionStore.selectCharacterAction(null);
    if (!shiftKey) {
      setSelectedKey({ targetId: targetKey, timesMs: [timeMs] });
      timelineUiStore.seek(timeMs, shot.durationMs);
      return;
    }
    setSelectedKey((current) => {
      if (!current || current.targetId !== targetKey || current.instance) {
        return { targetId: targetKey, timesMs: [timeMs] };
      }
      const nextTimes = toggleMotionKeyTime(current.timesMs, timeMs);
      return nextTimes.length > 0 ? { targetId: targetKey, timesMs: nextTimes } : null;
    });
  };
  applySourceJump.current = request => {
    const targetKey = 'partId' in request.target ? request.target.partId : boneTargetKey(request.target.boneId);
    const refs = instanceKeyRefsFor(targetKey);
    const source = refs?.find(ref => ref.eventId === request.eventId && ref.actionId === request.actionId &&
      ref.loopIndex === request.loopIndex && ref.sourceFrameTimeMs === request.sourceFrameTimeMs);
    if (source) {
      setGroupExpanded(true);
      activateKey(targetKey, source.shotTimeMs, false, source);
    }
  };


  const copySelectedPose = (): void => {
    if (!activeTarget || singleSelectedKeyTime === null) return;
    try {
      setError(null);
      const sourceEdit = instanceSelectionActive ? resolveSelectionInstanceEdit(project) : undefined;
      const pose = sourceEdit && activeTarget.startsWith(BONE_TARGET_PREFIX)
        ? characterActionInstanceTargetValues(sourceEdit, sourceTarget(activeTarget))
        : sourceEdit ? characterMotionValues(project, {
        shotId: shot.id, layerId: layer.id, partId: activeTarget, timeMs: currentTimeMs,
        autoKey: true, actionEdit: sourceEdit,
      }) : activeTargetAdapter.readPose(project, shot.id, layer.id, activeTarget, singleSelectedKeyTime);
      setClipboard({ scope: clipboardScope, pose });
    } catch (operationError) {
      setError(errorText(operationError));
    }
  };

  const pasteAtPlayhead = (): void => {
    if (!activeTarget || !clipboardMatches || !clipboard) return;
    if (!validPasteTime) {
      setError('请先将播放头移到镜头内的有效帧。');
      return;
    }
    if (
      !snapshot ||
      timelineUiStore.getSnapshot().currentTimeMs !== currentTimeMs ||
      actionSelection() !== selectedTarget ||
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
      const currentSource = pasteToSelectedSource ? resolveSelectionInstanceEdit(snapshot.project)
        : sourceClipboardEdit && refreshCharacterActionPlayheadEdit(snapshot.project, {
          shotId: shot.id, layerId: layer.id, timeMs: currentTimeMs,
        }, { ...sourceClipboardEdit, eventId: sourceClipboardEdit.event.id });
      if (sourceClipboardEdit && !currentSource?.mapping) {
        reportStale();
        return;
      }
      const next = editMotionKeys(
        snapshot,
        instanceId,
        activeTargetAdapter.undoLabels.paste,
        (project) => currentSource
          ? pasteCharacterActionInstancePose(project, currentSource, sourceTarget(activeTarget), clipboard.pose)
          : activeTargetAdapter.pastePose(project, {
          shotId: shot.id,
          layerId: layer.id,
          targetId: activeTarget,
          targetTimeMs: currentTimeMs,
          pose: clipboard.pose,
        }),
      );
      // #1506 F7 / #1507 G1: keep the selection identity-based inside an instance copy.
      const pastedEdit = instanceEdit
        ? resolveCharacterActionInstanceEditForInput(next, {
            shotId: shot.id,
            layerId: layer.id,
            timeMs: currentTimeMs, eventId: instanceEdit.event.id,
            ...(pasteToSelectedSource && currentSource ? { actionEdit: {
              actionId: currentSource.actionId, eventId: currentSource.event.id, loopIndex: currentSource.loopIndex,
              localTimeMs: currentSource.sourceFrameTimeMs,
            } } : {}),
          })
        : undefined;
      setSelectedKey(pastedEdit
        ? {
            targetId: activeTarget,
            timesMs: [currentTimeMs],
            ...(pasteToSelectedSource && selectedKey?.sourceMarkerFocus
              ? { sourceMarkerFocus: selectedKey.sourceMarkerFocus } : {}),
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
    if (!identity || sourceFrameTimeMs === undefined || actionSelection() !== selectedTarget) {
      throw new Error('动作关键帧或工程状态已变化，请重新选择后再操作。');
    }
    const resolved = resolveCharacterActionInstanceEditForInput(targetProject, {
      shotId: shot.id,
      layerId: layer.id,
      timeMs: timelineUiStore.getSnapshot().currentTimeMs,
      actionEdit: {
        eventId: identity.eventId,
        actionId: identity.actionId,
        loopIndex: identity.loopIndex,
        localTimeMs: sourceFrameTimeMs,
        sourceTimeMs: sourceFrameTimeMs,
      },
    });
    if (resolved?.mapping) return resolved;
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
        instanceKeyTimes: instanceKeyTimesForTarget(activeTarget),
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
        const { instanceDeleteKey } = activeTargetAdapter;
        if (!instanceDeleteKey) return;
        const selectionEdit = resolveSelectionInstanceEdit(snapshot.project);
        editMotionKeys(
          snapshot,
          instanceId,
          activeTargetAdapter.undoLabels.delete,
          (project) => instanceDeleteKey(
            project,
            selectionEdit,
            activeTarget,
            singleSelectedSourceFrameTimeMs,
          ),
        );
        setSelectedKey(null);
        return;
      }
      if (singleSelectedKeyTime === null) return;
      editMotionKeys(
        snapshot,
        instanceId,
        activeTargetAdapter.undoLabels.delete,
        (project) => activeTargetAdapter.deleteKey(project, {
          shotId: shot.id,
          layerId: layer.id,
          targetId: activeTarget,
          timeMs: singleSelectedKeyTime,
        }),
      );
      setSelectedKey(null);
    } catch (operationError) {
      setError(errorText(operationError));
    }
  };

  const setEasing = (interpolationToNext: AnimationInterpolation): void => {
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
        instanceKeyTimes: instanceKeyTimesForTarget(activeTarget),
      })
    ) {
      reportStale();
      return;
    }
    try {
      setError(null);
      if (instanceSelectionActive && singleSelectedSourceFrameTimeMs !== null) {
        const { instanceSetEasing } = activeTargetAdapter;
        if (!instanceSetEasing) return;
        const selectionEdit = resolveSelectionInstanceEdit(snapshot.project);
        editMotionKeys(
          snapshot,
          instanceId,
          activeTargetAdapter.undoLabels.easing,
          (project) => instanceSetEasing(
            project,
            selectionEdit,
            activeTarget,
            singleSelectedSourceFrameTimeMs,
            interpolationToNext,
          ),
        );
        return;
      }
      editMotionKeys(
        snapshot,
        instanceId,
        activeTargetAdapter.undoLabels.easing,
        (project) => activeTargetAdapter.setEasing(project, {
          shotId: shot.id,
          layerId: layer.id,
          targetId: activeTarget,
          timeMs: singleSelectedKeyTime,
          interpolationToNext,
        }),
      );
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
    const instanceRefs = instanceKeyRefsFor(targetKey);
    const instanceRow = Boolean(instanceRefs?.length && instanceEdit?.mapping);
    const markerData = (timeMs: number): Record<string, string | undefined> => {
      const base = { 'data-part-id': targetKey, ...extraMarkerAttributes };
      if (!instanceRefs) return base;
      const ref = resolveInstanceRefAt(targetKey, timeMs);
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
          const ref = resolveInstanceRefAt(targetKey, timeMs);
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
            reverse: mapping.reverse, loopCount: mapping.loopCount, sourceEndBehavior: mapping.sourceEndBehavior,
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
        editable={!layer.locked && !productPreviewOpen && !playbackActive && !authoringSuspended && !explicitActionUnavailable}
        {...(lockSegments ? { lockSegments } : {})}
        {...(dragStrategy ? { dragStrategy } : {})}
        isContextCurrent={(requiredTimesMs, sourceIdentity) => {
          if (productPreviewOpen || playbackActive || authoringSuspended || explicitActionUnavailable ||
            actionSelection() !== selectedTarget) return false;
          if (!isCurrentCharacterMotionContext({
            adapter: targetAdapter,
            snapshot,
            instanceId,
            shotId: shot.id,
            layerId: layer.id,
            targetId: targetKey,
            requireSelectedTarget: false,
            keyTimesMs: requiredTimesMs,
            instanceKeyTimes: instanceKeyTimesForTarget(targetKey),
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
              sourceIdentity.mapping.reverse !== mapping.reverse || sourceIdentity.mapping.loopCount !== mapping.loopCount ||
              sourceIdentity.mapping.sourceEndBehavior !== mapping.sourceEndBehavior) {
            return false;
          }
          const currentFrames = new Set(
            (instanceKeyRefsFor(targetKey) ?? []).map((ref) => ref.sourceFrameTimeMs),
          );
          return [...sourceIdentity.sourceFrameTimesByOrigin.values()]
            .every((sourceFrameTimeMs) => currentFrames.has(sourceFrameTimeMs));
        }}
        label={targetLabel}
        markerAriaLabel={(timeMs) => {
          if (!instanceRefs) return `${targetLabel} 动作关键帧 ${timeMs}ms`;
          const ref = resolveInstanceRefAt(targetKey, timeMs);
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
          if (!snapshot || explicitActionUnavailable || actionSelection() !== selectedTarget || (detail?.sourceIdentity && !instanceRow)) {
            reportStale();
            return;
          }
          try {
            setError(null);
            // #1506 F7: a projected source-key drag commits the exact source
            // frame delta and re-selects the real new source identities.
            if (instanceRow && instanceRefs && instanceEdit && detail?.sourceDeltaFrames !== undefined) {
              const { sourceDeltaFrames } = detail;
              if (sourceDeltaFrames === 0) return;
              if (!isCurrentCharacterMotionContext({
                adapter: targetAdapter,
                snapshot,
                instanceId,
                shotId: shot.id,
                layerId: layer.id,
                targetId: targetKey,
                requireSelectedTarget: false,
                keyTimesMs: fromTimesMs,
                instanceKeyTimes: instanceKeyTimesForTarget(targetKey),
              })) {
                reportStale();
                return;
              }
              const { instanceRetimeKeys } = targetAdapter;
              if (!instanceRetimeKeys) return;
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
                    loopIndex: capturedIdentity.loopIndex,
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
              editMotionKeys(
                snapshot,
                instanceId,
                fromTimesMs.length === 1
                  ? targetAdapter.undoLabels.retimeSingle
                  : targetAdapter.undoLabels.retimeBatch,
                (project) => instanceRetimeKeys(
                  project,
                  commitEdit,
                  targetKey,
                  fromFrames as number[],
                  sourceDeltaFrames,
                ),
              );
              const movedFrames = (fromFrames as number[])
                .map((sourceFrameTimeMs) =>
                  frameTimeMs(
                    Math.round((sourceFrameTimeMs * TIMELINE_FPS) / 1_000)
                      + sourceDeltaFrames,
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
              editMotionKeys(
                snapshot,
                instanceId,
                targetAdapter.undoLabels.retimeSingle,
                (project) => targetAdapter.retimeKey(project, {
                  shotId: shot.id,
                  layerId: layer.id,
                  targetId: targetKey,
                  fromTimeMs: fromTimesMs[0]!,
                  toTimeMs: anchorNext,
                }),
              );
              setSelectedKey({ targetId: targetKey, timesMs: [anchorNext] });
              timelineUiStore.seek(anchorNext, shot.durationMs);
              return;
            }
            editMotionKeys(
              snapshot,
              instanceId,
              targetAdapter.undoLabels.retimeBatch,
              (project) => targetAdapter.retimeKeys(project, {
                shotId: shot.id,
                layerId: layer.id,
                targetId: targetKey,
                fromTimesMs,
                deltaFrames,
              }),
            );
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
                    resolveInstanceRefAt(targetKey, shotTimeMs)?.sourceFrameTimeMs ?? shotTimeMs,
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
      {laneMode === 'v1' && selectionStore.getSelectedLayerId() === layer.id &&
        (baseSelected || Boolean(instanceEdit) || Boolean(explicitAction)) ? (
          <Button variant="secondary" aria-pressed={baseSelected} onClick={() => {
            setSelectedKey(null);
            selectionStore.selectCharacterBaseMotion(!baseSelected);
          }}>基础轨</Button>
        ) : null}
      {laneMode === 'v1' && snapshot && instanceEdit?.mapping && <CharacterActionSourceGroupControls
        key={'retime:' + snapshot.revision + ':' + instanceEdit.event.id + ':' + instanceEdit.actionId} snapshot={snapshot} instanceId={instanceId}
        shotId={shot.id} edit={instanceEdit} disabled={layer.locked || productPreviewOpen || playbackActive || authoringSuspended}/>}
      {laneMode === 'v1' && snapshot && instanceEdit?.mapping && <CharacterActionSourceAmplitudeControls
        key={'amplitude:' + snapshot.revision + ':' + instanceEdit.event.id + ':' + instanceEdit.actionId} snapshot={snapshot} instanceId={instanceId}
        shotId={shot.id} edit={instanceEdit} disabled={layer.locked || productPreviewOpen || playbackActive || authoringSuspended}/>}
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
        visible={Boolean(activeTarget && !layer.locked && !productPreviewOpen && !playbackActive && !authoringSuspended)}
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
