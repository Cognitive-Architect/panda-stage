import { hasAdaptiveBasis } from '../../../domain/models/animationCore';
import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Lock, LockOpen } from 'lucide-react';
import {
  PROJECT_HEIGHT,
  PROJECT_WIDTH,
  CharacterEndEffectorLockService,
  clampCharacterBonePoseRotation,
  characterBoneProtectedPartIds,
  characterEndEffectorLockActiveAt,
  characterEndEffectorLayerStageMatrix,
  evaluateCharacterBonePose,
  resolveCharacterBoneTree,
  resolveCharacterEndEffectorLockChain,
  resolveCharacterEndEffectorLockDiagnostics,
  resolveTimelineFrameTime,
  type AdaptivePartsCharacter,
  type AnimationMotionValues,
  type CameraView,
  type CharacterBone,
  type EvaluatedLayer,
  type Layer,
  type Project,
  type Shot,
} from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import {
  characterBoneAngleDeltaDeg,
  characterBoneOffsetDelta,
  characterBonePointerAngleDeg,
  resolveCharacterBoneCameraDisplayMatrix,
  resolveCharacterBoneCanvasJoints,
  resolveCharacterBoneCanvasProjection,
  resolveCharacterBoneEndEffectorCanvasMarks,
  resolveCharacterBoneParentSpace,
  type CharacterBoneCanvasPoint,
  type CharacterBoneCanvasProjection,
  type CharacterBoneCanvasJoint,
  type CharacterBoneEndEffectorCanvasMark,
  type CharacterBoneParentSpace,
} from './characterBoneCanvasOverlay';
import { CharacterBonePoseGesture } from './characterBonePoseGesture';
import { canvasStagePointer } from './canvasStagePointer';
import {
  applyCharacterInstanceBatchEdit, applyCharacterInstanceBatchMove,
  projectCharacterInstanceBatchTargets,
} from '../characters/characterInstanceBatchEdit';
import { characterBoneDisplayName } from '../characters/characterView';
import './character-bone-pose.css';

const endEffectorLockService = new CharacterEndEffectorLockService();

export interface CharacterBonePoseOverlayProps {
  readonly snapshot: EditorProjectSnapshot;
  readonly shot: Shot;
  readonly layer: Layer;
  readonly character: AdaptivePartsCharacter;
  /** The evaluated display frame (`EvaluatedLayer.characterBonePose` is authoritative). */
  readonly evaluated: EvaluatedLayer;
  readonly camera?: CameraView;
  /** Current Canvas viewport scale, used to keep handles screen-sized. */
  readonly scale: number;
  readonly selectedBoneId: string | null;
  readonly selectedBoneIds?: readonly string[];
  readonly scopedSelection?: boolean;
  readonly scopedAutoKey?: boolean;
  readonly showGuides?: boolean;
  /** Timeline frame time this overlay is bound to. */
  readonly timeMs: number;
  readonly disabled?: boolean;
  readonly onSelectBone: (boneId: string, modifiers?: { toggle?: boolean; extend?: boolean }) => void;
  /** Ephemeral formal candidate for Canvas rendering; never writes to the store. */
  readonly onPreviewProject: (project: Project | null) => void;
  readonly onStatus: (message: string) => void;
  readonly onError: (message: string) => void;
}

interface ActiveBoneDrag {
  readonly pointerId: number;
  readonly bone: CharacterBone;
  readonly joint: CharacterBoneCanvasJoint;
  readonly mode: 'rotate' | 'translate';
  readonly startStage: CharacterBoneCanvasPoint;
  readonly startValues: AnimationMotionValues;
  readonly space: CharacterBoneParentSpace;
  readonly startAngleDeg: number | null;
  readonly gesture: Pick<CharacterBonePoseGesture, 'preview' | 'cancel' | 'commit' | 'isStale' | 'values'>;
  readonly grouped: boolean;
  readonly rotationBase: number;
}

const STALE_MESSAGE = '工程、镜头、骨骼或时间已变化，操作已取消。';

function markerStyle(point: CharacterBoneCanvasPoint, scale: number): {
  left: number;
  top: number;
  transform: string;
} {
  const inverseScale = scale > 0 ? 1 / scale : 1;
  return {
    left: point.x,
    top: point.y,
    transform: `translate(-50%, -50%) scale(${inverseScale})`,
  };
}

function stagePointOf(event: {
  readonly currentTarget: Element;
  readonly clientX: number;
  readonly clientY: number;
}): CharacterBoneCanvasPoint | undefined {
  const stage = event.currentTarget.closest(
    '[data-testid="project-canvas-stage"]',
  );
  return stage ? canvasStagePointer(stage, event) : undefined;
}

export function CharacterBonePoseOverlay({
  snapshot,
  shot,
  layer,
  character,
  evaluated,
  camera,
  scale,
  selectedBoneId,
  selectedBoneIds,
  scopedSelection,
  scopedAutoKey,
  showGuides = true,
  timeMs,
  disabled = false,
  onSelectBone,
  onPreviewProject,
  onStatus,
  onError,
}: CharacterBonePoseOverlayProps): React.JSX.Element | null {
  const dragRef = useRef<ActiveBoneDrag | null>(null);
  const [activeDrag, setActiveDrag] = useState<
    { readonly boneId: string; readonly mode: 'rotate' | 'translate' } | null
  >(null);
  const clip = hasAdaptiveBasis(layer.shotMotion) ? layer.shotMotion : undefined;
  const poses = useMemo(() => {
    if (evaluated.characterBonePose?.length) return evaluated.characterBonePose;
    // A Character Clip v1 is created by the first committed Pose key. Before
    // that, the formal rest FK is the current frame's bone tree.
    return clip
      ? []
      : [...evaluateCharacterBonePose({ character, values: [] }).values()];
  }, [character, clip, evaluated.characterBonePose]);
  const tree = useMemo(() => resolveCharacterBoneTree(character), [character]);
  const bones = useMemo(
    () => (tree.ok
      ? tree.order.flatMap((boneId) => {
          const bone = tree.byId.get(boneId);
          return bone ? [bone] : [];
        })
      : []),
    [tree],
  );
  const projection = useMemo<CharacterBoneCanvasProjection | null>(
    () => resolveCharacterBoneCanvasProjection({
      evaluated,
      clip: clip?.adaptiveBasis,
      ...(camera ? { camera } : {}),
      projectWidth: PROJECT_WIDTH,
      projectHeight: PROJECT_HEIGHT,
    }),
    [camera, clip, evaluated],
  );
  const joints = useMemo(
    () => (projection
      ? resolveCharacterBoneCanvasJoints({
          character,
          poses,
          projection,
        })
      : []),
    [character, poses, projection],
  );
  const jointByBone = useMemo(
    () => new Map(joints.map((joint) => [joint.boneId, joint])),
    [joints],
  );
  // #1491: end-effector feedback is projected from the same evaluated Layer the
  // formal evaluator returned, so the targets/actual/residual can never describe
  // a superseded preview. Stage targets use the Camera display matrix only.
  const endEffectorLocks = layer.endEffectorLocks ?? [];
  const endEffectorMarks = useMemo<CharacterBoneEndEffectorCanvasMark[]>(() => {
    if (!projection || !clip || endEffectorLocks.length === 0 || !evaluated.characterBonePose?.length) {
      return [];
    }
    const poseMap = new Map(evaluated.characterBonePose.map((pose) => [pose.boneId, pose]));
    const diagnostics = resolveCharacterEndEffectorLockDiagnostics({
      locks: endEffectorLocks,
      poses: poseMap,
      localToStage: characterEndEffectorLayerStageMatrix(evaluated, clip.adaptiveBasis.fixedCharacterCenter),
      ...(evaluated.endEffectorResiduals ? { residuals: evaluated.endEffectorResiduals } : {}),
      timeMs,
    });
    const cameraToStage = resolveCharacterBoneCameraDisplayMatrix({
      ...(camera ? { camera } : {}),
      projectWidth: PROJECT_WIDTH,
      projectHeight: PROJECT_HEIGHT,
      depth: evaluated.effectiveDepth ?? 0,
      space: evaluated.effectiveCameraSpace ?? 'world',
    });
    return resolveCharacterBoneEndEffectorCanvasMarks({
      diagnostics,
      characterToStage: projection.characterToStage,
      cameraToStage,
    }).filter((mark) => mark.active);
  }, [camera, clip, endEffectorLocks, evaluated, projection, timeMs]);
  const endEffectorMarksRef = useRef<CharacterBoneEndEffectorCanvasMark[]>([]);
  endEffectorMarksRef.current = endEffectorMarks;
  const lockByBoneId = useMemo(
    () => new Map(
      endEffectorLocks
        .filter((lock) => characterEndEffectorLockActiveAt(lock, timeMs))
        .map((lock) => [lock.boneId, lock]),
    ),
    [endEffectorLocks, timeMs],
  );
  // Direct Canvas foot pinning: only a solvable non-protected leaf Bone can hold
  // an end-effector lock (the domain short-chain rule is reused, never re-derived).
  const lockableLeafIds = useMemo(() => {
    if (!tree.ok || (!clip && !layer.characterBoneBasePose)) return new Set<string>();
    const protectedIds = characterBoneProtectedPartIds(character);
    const parentIds = new Set((character.bones ?? []).flatMap((bone) =>
      bone.parentBoneId === null ? [] : [bone.parentBoneId]));
    return new Set((character.bones ?? []).flatMap((bone) => {
      if (parentIds.has(bone.id)) return [];
      if (bone.partId !== undefined && protectedIds.has(bone.partId)) return [];
      return resolveCharacterEndEffectorLockChain(character, { boneId: bone.id }).ok
        ? [bone.id]
        : [];
    }));
  }, [character, clip, layer.characterBoneBasePose, tree]);
  const contextKey = `${snapshot.revision}:${shot.id}:${layer.id}:${timeMs}`;
  const contextKeyRef = useRef(contextKey);

  function cancelDrag(message?: string): void {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    drag.gesture.cancel();
    setActiveDrag(null);
    onPreviewProject(null);
    if (message) onError(message);
  }

  function residualCopy(mark: CharacterBoneEndEffectorCanvasMark): string {
    const residual = mark.residual;
    if (!residual) return '';
    if (residual.reason === 'shared-ancestor') return '共享祖先已占用';
    if (residual.reason === 'invalid-chain' || residual.reason === 'invalid-target') {
      return '锁定已忽略';
    }
    return `残差 ${residual.distance.toFixed(1)}`;
  }

  /** Direct Canvas pin/unpin of one solvable leaf Bone in Stage coordinates. */
  function toggleEndEffectorLock(boneId: string): void {
    if (disabled || dragRef.current) return;
    const state = editorProjectStore.getSnapshot();
    if (!state) return;
    const address = { shotId: shot.id, layerId: layer.id };
    try {
      const currentLayer = state.project.shots
        .find(({ id }) => id === shot.id)?.layers
        .find(({ id }) => id === layer.id);
      const boneLocks = (currentLayer?.endEffectorLocks ?? []).filter((lock) => lock.boneId === boneId);
      const existing = boneLocks.find((lock) => characterEndEffectorLockActiveAt(lock, timeMs));
      if (existing) {
        const next = endEffectorLockService.removeLock(state.project, address, existing.id);
        if (next !== state.project) {
          editorProjectStore.updateProject(next, '移除末端锁定');
        }
        onStatus('已解除末端锁定。');
        return;
      }
      if (boneLocks.length > 0) {
        onStatus('此骨骼已有分段锁定，请在属性栏调整区间。');
        return;
      }
      const result = endEffectorLockService.pinFromCurrentPose(
        state.project,
        { ...address, timeMs },
        { boneId, space: 'stage' },
      );
      editorProjectStore.updateProject(result.project, '固定末端');
      onStatus('已固定舞台位置。');
    } catch (error) {
      onError(error instanceof Error ? error.message : '无法修改末端锁定。');
    }
  }

  useEffect(() => {
    if (contextKeyRef.current === contextKey) return;
    contextKeyRef.current = contextKey;
    if (!dragRef.current) return;
    cancelDrag('帧或选择已变化，骨骼手势已取消。');
  }, [contextKey]);
  useEffect(() => {
    if (dragRef.current?.gesture.isStale()) cancelDrag(STALE_MESSAGE);
  }, [selectedBoneIds, selectedBoneId, scopedAutoKey]);

  useEffect(() => () => {
    dragRef.current?.gesture.cancel();
    dragRef.current = null;
  }, []);

  useEffect(() => {
    if (!activeDrag) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancelDrag('已取消骨骼手势。');
    };
    window.addEventListener('keydown', onKey, true);
    const onBlur = (): void => cancelDrag();
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onBlur);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onBlur);
    };
  }, [activeDrag]);

  if (!projection || poses.length === 0 || joints.length === 0) return null;

  function startDrag(
    event: ReactPointerEvent<HTMLElement>,
    bone: CharacterBone,
    mode: 'rotate' | 'translate',
  ): void {
    if (disabled || dragRef.current || !event.isPrimary || event.button !== 0) return;
    const joint = jointByBone.get(bone.id);
    const point = stagePointOf(event);
    if (!joint || !point || !projection) return;
    const space = resolveCharacterBoneParentSpace({
      bone,
      poses,
      projection,
    });
    if (!space) return;
    let gesture: ActiveBoneDrag['gesture'];
    const scope = scopedSelection ? selectionStore.getCharacterInstanceEditScope() : null;
    const selected = scope ? selectionStore.getCharacterInstanceSelection() : null;
    const group = selected?.kind === 'bone' && selected.ids.includes(bone.id) && selected.ids.length > 1
      ? selected : null;
    try {
      const ownsSelection = () => (!scope || (
        selectionStore.getCharacterInstanceEditScope() === scope &&
        selectionStore.getCharacterInstanceSelection() === selected &&
        timelineUiStore.getSnapshot().characterMotionAutoKey === scopedAutoKey)) &&
        shotStore.getCurrentShotId() === shot.id &&
        selectionStore.getSelectedLayerId() === layer.id &&
        resolveTimelineFrameTime(timelineUiStore.getSnapshot().currentTimeMs, shot.durationMs) === timeMs;
      const single = new CharacterBonePoseGesture(
        editorProjectStore,
        {
          shotId: shot.id,
          layerId: layer.id,
          boneId: bone.id,
          timeMs,
          ...(scope ? { autoKey: scopedAutoKey === true } : {}),
        },
        ownsSelection,
      );
      if (group) {
        const address = { shotId: shot.id, layerId: layer.id, timeMs, autoKey: scopedAutoKey === true, selection: group };
        const boneTargets = projectCharacterInstanceBatchTargets(snapshot.project, address);
        const property = mode === 'rotate' ? 'transform.rotationDeg' : 'transform.offsetX';
        if (boneTargets.length !== group.ids.length || boneTargets.some(({ values }) => values[property] === undefined)) {
          onStatus('选中的骨骼不能一起进行这项调整。');
          return;
        }
        if (address.autoKey && layer.endEffectorLocks?.length) {
          onStatus('含末端锁定的角色暂不支持舞台批量骨骼手势。');
          return;
        }
        const instanceId = editorProjectStore.getProjectInstanceId();
        let candidate: Project | null = null;
        const isStale = () => editorProjectStore.getSnapshot() !== snapshot ||
          editorProjectStore.getProjectInstanceId() !== instanceId || !ownsSelection();
        gesture = {
          values: single.values,
          isStale,
          cancel: () => { candidate = null; },
          preview: (changes) => {
            if (isStale()) throw new Error(STALE_MESSAGE);
            const delta = (name: Extract<keyof AnimationMotionValues, `transform.${string}`>) =>
              (changes[name] ?? single.values[name]) - single.values[name];
            const next = mode === 'rotate'
              ? applyCharacterInstanceBatchEdit(snapshot.project, address, 'transform.rotationDeg', 'relative', delta('transform.rotationDeg'))
              : applyCharacterInstanceBatchMove(snapshot.project, address, delta('transform.offsetX'), delta('transform.offsetY'));
            candidate = next === snapshot.project ? null : next;
            return candidate;
          },
          commit: () => {
            if (isStale()) return 'stale';
            if (!candidate) return 'noop';
            editorProjectStore.updateProject(candidate, mode === 'rotate' ? '一起旋转实例骨骼' : '一起移动实例骨骼');
            candidate = null;
            return 'committed';
          },
        };
      } else gesture = single;
    } catch (error) {
      onError(error instanceof Error ? error.message : '无法开始骨骼手势。');
      return;
    }
    event.stopPropagation();
    event.preventDefault();
    const startAngleDeg = mode === 'rotate'
      ? characterBonePointerAngleDeg(space, point) ??
        characterBonePointerAngleDeg(space, joint.rotationHandle)
      : null;
    if (mode === 'rotate' && startAngleDeg === null) return;
    dragRef.current = {
      pointerId: event.pointerId,
      bone,
      joint,
      mode,
      startStage: point,
      startValues: gesture.values,
      space,
      startAngleDeg,
      gesture,
      grouped: Boolean(group),
      rotationBase: scope && !scopedAutoKey ? 0 : layer.characterBoneBasePose?.[bone.id]?.rotationDeg ?? 0,
    };
    setActiveDrag({ boneId: bone.id, mode });
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function dragPoseChanges(
    drag: ActiveBoneDrag,
    point: CharacterBoneCanvasPoint,
  ): Partial<AnimationMotionValues> | null {
    if (drag.mode === 'rotate') {
      if (drag.startAngleDeg === null) return null;
      const currentAngle = characterBonePointerAngleDeg(drag.space, point);
      if (currentAngle === null) return null;
      return {
        'transform.rotationDeg': drag.grouped
          ? drag.startValues['transform.rotationDeg'] + characterBoneAngleDeltaDeg(drag.startAngleDeg, currentAngle)
          : clampCharacterBonePoseRotation(drag.bone, drag.rotationBase + drag.startValues['transform.rotationDeg'] +
              characterBoneAngleDeltaDeg(drag.startAngleDeg, currentAngle)) - drag.rotationBase,
      };
    }
    const delta = characterBoneOffsetDelta(drag.space, drag.startStage, point);
    if (!delta) return null;
    return {
      'transform.offsetX': drag.startValues['transform.offsetX'] + delta.x,
      'transform.offsetY': drag.startValues['transform.offsetY'] + delta.y,
    };
  }

  function moveDrag(event: ReactPointerEvent<HTMLElement>): void {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const point = stagePointOf(event);
    if (!point) return;
    if (drag.gesture.isStale()) {
      cancelDrag(STALE_MESSAGE);
      return;
    }
    const changes = dragPoseChanges(drag, point);
    if (!changes) return;
    try {
      onPreviewProject(drag.gesture.preview(changes));
    } catch (error) {
      cancelDrag(error instanceof Error ? error.message : STALE_MESSAGE);
    }
  }

  function finishDrag(
    event: ReactPointerEvent<HTMLElement>,
    commit: boolean,
  ): void {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setActiveDrag(null);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!commit) {
      drag.gesture.cancel();
      onPreviewProject(null);
      return;
    }
    const result = drag.gesture.commit();
    onPreviewProject(null);
    if (result === 'committed') {
      // #1491: a committed pose with an unreachable end effector is never
      // reported as a plain success; the formal residual stays visible.
      const problems = endEffectorMarksRef.current.filter((mark) => mark.residual);
      if (problems.length === 0) {
        onStatus(scopedSelection && !scopedAutoKey ? '角色实例基础骨骼姿势已更新。' : '骨骼姿态已记录。');
        return;
      }
      const degraded = problems.filter((mark) => mark.residual!.reason !== 'unreachable');
      if (degraded.length > 0) {
        onStatus(`骨骼姿态已记录；${degraded.length} 个末端锁定已局部降级。`);
        return;
      }
      const maxDistance = Math.max(...problems.map((mark) => mark.residual!.distance));
      onStatus(`骨骼姿态已记录；末端未完全到达目标（残差 ${maxDistance.toFixed(1)}）。`);
    } else if (result === 'stale') {
      onError(STALE_MESSAGE);
    }
  }

  const boneIndex = new Map(bones.map((bone, index) => [bone.id, index]));
  const translateOffset = scale > 0 ? 26 / scale : 26;

  return (
    <div
      className="character-bone-pose"
      data-testid="character-bone-pose"
      data-dragging={activeDrag ? activeDrag.mode : 'false'}
      data-layer-id={layer.id}
      data-bone-count={joints.length}
      data-end-effector-lock-count={endEffectorLocks.length}
    >
      <svg
        aria-hidden="true"
        height={PROJECT_HEIGHT}
        width={PROJECT_WIDTH}
      >
        {showGuides ? joints.map((joint) => {
          const segments = joint.tail
            ? [joint.tail]
            : joint.childHeads;
          return segments.map((end, index) => (
            <line
              key={`${joint.boneId}:${index}`}
              data-bone-segment={joint.boneId}
              vectorEffect="non-scaling-stroke"
              x1={joint.head.x}
              y1={joint.head.y}
              x2={end.x}
              y2={end.y}
            />
          ));
        }) : null}
        {endEffectorMarks.map((mark) => (
          <g
            key={mark.lockId}
            data-testid="character-end-effector-target"
            data-lock-id={mark.lockId}
            data-bone-id={mark.boneId}
            data-space={mark.space}
            data-distance={mark.distance === null ? undefined : Number(mark.distance.toFixed(3))}
            data-reason={mark.residual?.reason}
          >
            <circle
              className="character-end-effector-target-ring"
              cx={mark.target.x}
              cy={mark.target.y}
              r={8}
              vectorEffect="non-scaling-stroke"
            />
            <line
              className="character-end-effector-target-cross"
              x1={mark.target.x - 11}
              y1={mark.target.y}
              x2={mark.target.x + 11}
              y2={mark.target.y}
              vectorEffect="non-scaling-stroke"
            />
            <line
              className="character-end-effector-target-cross"
              x1={mark.target.x}
              y1={mark.target.y - 11}
              x2={mark.target.x}
              y2={mark.target.y + 11}
              vectorEffect="non-scaling-stroke"
            />
            {mark.actual && mark.distance !== null && mark.distance > 0.75 ? (
              <line
                className="character-end-effector-gap"
                data-testid="character-end-effector-gap"
                x1={mark.actual.x}
                y1={mark.actual.y}
                x2={mark.target.x}
                y2={mark.target.y}
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
            {mark.actual ? (
              <circle
                className="character-end-effector-actual"
                data-testid="character-end-effector-actual"
                data-lock-id={mark.lockId}
                cx={mark.actual.x}
                cy={mark.actual.y}
                r={4}
                vectorEffect="non-scaling-stroke"
              />
            ) : null}
          </g>
        ))}
      </svg>
      {endEffectorMarks.map((mark) => {
        const copy = residualCopy(mark);
        if (!copy) return null;
        const anchor = mark.actual ?? mark.target;
        return (
          <span
            key={mark.lockId}
            className="character-bone-end-effector-label-anchor"
            style={markerStyle(anchor, scale)}
            aria-hidden="true"
          >
            <span
              className="character-bone-end-effector-residual"
              data-testid={`character-end-effector-residual-${mark.lockId}`}
              data-reason={mark.residual?.reason}
            >
              {copy}
            </span>
          </span>
        );
      })}
      {joints.map((joint) => {
        const bone = bones.find((candidate) => candidate.id === joint.boneId);
        if (!bone) return null;
        const label = characterBoneDisplayName(
          bone,
          boneIndex.get(bone.id) ?? 0,
        );
        const selected = joint.boneId === selectedBoneId;
        const groupSelected = selected || selectedBoneIds?.includes(joint.boneId);
        const selectAndStart = (event: React.PointerEvent<HTMLButtonElement>, mode: 'rotate' | 'translate') => {
          if (scopedSelection) {
            const toggle = event.ctrlKey || event.metaKey;
            const extend = event.shiftKey;
            if (toggle || extend) { onSelectBone(joint.boneId, { toggle, extend }); return; }
            if (groupSelected && (selectedBoneIds?.length ?? 0) > 1) {
              startDrag(event, bone, mode);
              return;
            }
          }
          onSelectBone(joint.boneId);
          startDrag(event, bone, mode);
        };
        return (
          <Fragment key={joint.boneId}>
            <button
              type="button"
              className="character-bone-joint"
              data-testid={`character-bone-joint-${joint.boneId}`}
              data-bone-id={joint.boneId}
              data-selected={groupSelected ? 'true' : 'false'}
              data-canvas-interactive-chrome="true"
              aria-label={`${label}：拖动旋转骨骼`}
              title={`${label}：拖动旋转骨骼`}
              style={markerStyle(joint.head, scale)}
              onPointerDown={(event) => selectAndStart(event, 'rotate')}
              onClick={(event) => {
                if (scopedSelection && event.detail === 0) onSelectBone(joint.boneId, {
                  toggle: event.ctrlKey || event.metaKey, extend: event.shiftKey,
                });
              }}
              onPointerMove={(event) => moveDrag(event)}
              onPointerUp={(event) => finishDrag(event, true)}
              onPointerCancel={(event) => finishDrag(event, false)}
              onLostPointerCapture={(event) => finishDrag(event, false)}
            />
            {joint.allowsTranslation ? (
              <button
                type="button"
                className="character-bone-translate"
                data-testid={`character-bone-translate-${joint.boneId}`}
                data-bone-id={joint.boneId}
                data-selected={groupSelected ? 'true' : 'false'}
                data-canvas-interactive-chrome="true"
                aria-label={`${label}：拖动平移骨骼`}
                title={`${label}：拖动平移骨骼`}
                style={markerStyle(
                  { x: joint.head.x, y: joint.head.y + translateOffset },
                  scale,
                )}
                onPointerDown={(event) => selectAndStart(event, 'translate')}
                onPointerMove={(event) => moveDrag(event)}
                onPointerUp={(event) => finishDrag(event, true)}
                onPointerCancel={(event) => finishDrag(event, false)}
                onLostPointerCapture={(event) => finishDrag(event, false)}
              />
            ) : null}
            {selected && lockableLeafIds.has(joint.boneId) ? (() => {
              const lock = lockByBoneId.get(joint.boneId);
              const locked = Boolean(lock);
              return (
                <button
                  type="button"
                  className="character-bone-end-effector-toggle"
                  data-testid={`character-bone-lock-${joint.boneId}`}
                  data-bone-id={joint.boneId}
                  data-locked={locked ? 'true' : 'false'}
                  data-canvas-interactive-chrome="true"
                  aria-pressed={locked}
                  aria-label={locked
                    ? `${label}：解除末端锁定`
                    : `${label}：固定舞台位置`}
                  title={locked ? '解除末端锁定（舞台坐标）' : '固定舞台位置（末端锁定）'}
                  style={markerStyle(
                    { x: joint.head.x + translateOffset * 2, y: joint.head.y },
                    scale,
                  )}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleEndEffectorLock(joint.boneId);
                  }}
                >
                  {locked
                    ? <Lock aria-hidden="true" size={12} />
                    : <LockOpen aria-hidden="true" size={12} />}
                </button>
              );
            })() : null}
          </Fragment>
        );
      })}
    </div>
  );
}
