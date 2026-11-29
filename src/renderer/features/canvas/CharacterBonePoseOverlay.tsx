import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  PROJECT_HEIGHT,
  PROJECT_WIDTH,
  clampCharacterBonePoseRotation,
  evaluateCharacterBonePose,
  resolveCharacterBoneTree,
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
  resolveCharacterBoneCanvasJoints,
  resolveCharacterBoneCanvasProjection,
  resolveCharacterBoneParentSpace,
  type CharacterBoneCanvasPoint,
  type CharacterBoneCanvasProjection,
  type CharacterBoneCanvasJoint,
  type CharacterBoneParentSpace,
} from './characterBoneCanvasOverlay';
import { CharacterBonePoseGesture } from './characterBonePoseGesture';
import { canvasStagePointer } from './canvasStagePointer';
import { characterBoneDisplayName } from '../characters/characterView';
import './character-bone-pose.css';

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
  /** Timeline frame time this overlay is bound to. */
  readonly timeMs: number;
  readonly disabled?: boolean;
  readonly onSelectBone: (boneId: string) => void;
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
  readonly gesture: CharacterBonePoseGesture;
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
  const clip = layer.animationClip?.version === 1 ? layer.animationClip : undefined;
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
      clip,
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

  useEffect(() => {
    if (contextKeyRef.current === contextKey) return;
    contextKeyRef.current = contextKey;
    if (!dragRef.current) return;
    cancelDrag('帧或选择已变化，骨骼手势已取消。');
  }, [contextKey]);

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
    return () => window.removeEventListener('keydown', onKey, true);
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
    let gesture: CharacterBonePoseGesture;
    try {
      gesture = new CharacterBonePoseGesture(
        editorProjectStore,
        {
          shotId: shot.id,
          layerId: layer.id,
          boneId: bone.id,
          timeMs,
        },
        () =>
          shotStore.getCurrentShotId() === shot.id &&
          selectionStore.getSelectedLayerId() === layer.id &&
          resolveTimelineFrameTime(
            timelineUiStore.getSnapshot().currentTimeMs,
            shot.durationMs,
          ) === timeMs,
      );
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
        'transform.rotationDeg': clampCharacterBonePoseRotation(
          drag.bone,
          drag.startValues['transform.rotationDeg'] +
            characterBoneAngleDeltaDeg(drag.startAngleDeg, currentAngle),
        ),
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
      onStatus('骨骼姿态已记录。');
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
    >
      <svg
        aria-hidden="true"
        height={PROJECT_HEIGHT}
        width={PROJECT_WIDTH}
      >
        {joints.map((joint) => {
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
        })}
      </svg>
      {joints.map((joint) => {
        const bone = bones.find((candidate) => candidate.id === joint.boneId);
        if (!bone) return null;
        const label = characterBoneDisplayName(
          bone,
          boneIndex.get(bone.id) ?? 0,
        );
        const selected = joint.boneId === selectedBoneId;
        return (
          <Fragment key={joint.boneId}>
            <button
              type="button"
              className="character-bone-joint"
              data-testid={`character-bone-joint-${joint.boneId}`}
              data-bone-id={joint.boneId}
              data-selected={selected ? 'true' : 'false'}
              data-canvas-interactive-chrome="true"
              aria-label={`${label}：拖动旋转骨骼`}
              title={`${label}：拖动旋转骨骼`}
              style={markerStyle(joint.head, scale)}
              onPointerDown={(event) => {
                onSelectBone(joint.boneId);
                startDrag(event, bone, 'rotate');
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
                data-selected={selected ? 'true' : 'false'}
                data-canvas-interactive-chrome="true"
                aria-label={`${label}：拖动平移骨骼`}
                title={`${label}：拖动平移骨骼`}
                style={markerStyle(
                  { x: joint.head.x, y: joint.head.y + translateOffset },
                  scale,
                )}
                onPointerDown={(event) => {
                  onSelectBone(joint.boneId);
                  startDrag(event, bone, 'translate');
                }}
                onPointerMove={(event) => moveDrag(event)}
                onPointerUp={(event) => finishDrag(event, true)}
                onPointerCancel={(event) => finishDrag(event, false)}
                onLostPointerCapture={(event) => finishDrag(event, false)}
              />
            ) : null}
          </Fragment>
        );
      })}
    </div>
  );
}
