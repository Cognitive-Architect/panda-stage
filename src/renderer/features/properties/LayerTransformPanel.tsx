import './inspector-transform-animation.css';
import {
  useEffect,
  useLayoutEffect,
  useContext,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type RefObject,
  type ReactNode,
} from 'react';
import {
  evaluateShotAtTime,
  LAYER_MAX_SCALE,
  LAYER_MIN_SCALE,
  PROJECT_HEIGHT,
  PROJECT_WIDTH,
  type Layer,
  type LayerTransformInput,
  type Point,
} from '../../../domain';
import { Check, Diamond, FlipHorizontal2, Pencil, Plus, RotateCcw } from 'lucide-react';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import {
  opacityPreviewStore,
  type OpacityPreviewHandle,
} from '../../stores/opacityPreviewStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import {
  positionAuthoringSessionStore,
  usePositionAuthoringSession,
} from '../../stores/positionAuthoringSessionStore';
import { SetCanvasPropertyPreviewContext } from './CanvasPropertyPreview';
import { NumericField } from '../../ui/NumericField';
import { InspectorPropertyMenu } from './InspectorPropertyMenu';
import { imagePropertyAnimationStates, type ImagePropertyAnimationState, type ImageTransformProperty } from './imagePropertyAnimationStates';
import { Button, DecorativeIcon } from '../../ui';
import { timelineUiStore, useTimelineUi } from '../timeline/timelineUiStore';
import { FlaGraphicChildTransform } from './FlaGraphicChildTransform';
import {
  isLayerMotionTransformEditableAtTime,
  isLayerTransformEditableAtTime,
  isAnimationBaseTransformEditableAtTime,
  isSupportedLayerMotionLayer,
  runLayerTransformMutation,
  TEMPORAL_TRANSFORM_STATUS,
} from './layerTransformTemporalGuard';
import {
  formatPositionDisplay,
  getPositionAuthoringPresentation,
  POSITION_AUTHORING_GUIDANCE,
  resolvePositionDraftForCommit,
} from './positionAuthoringPresentation';

export { formatPositionDisplay } from './positionAuthoringPresentation';

export interface LayerTransformDraft {
  x: string;
  y: string;
  scale: string;
  rotationDeg: string;
  opacity: string;
}

export type CommitTransformDraftResult =
  | 'committed'
  | 'noop'
  | 'invalid'
  | 'locked'
  | 'temporal-preview';

export type CommitPositionDraftResult =
  | 'committed'
  | 'no-op'
  | 'invalid'
  | 'stale';

export interface LayerTransformPanelProps {
  /** The RightInspector owns this identity when the panel is mounted there. */
  backgroundLayerSelected?: boolean;
  /** Compact portrait presentation keeps the existing draft/commit contract. */
  compact?: boolean;
  /** Reuse one transform draft when Appearance renders opacity beside this panel. */
  controller?: LayerTransformController;
  directNumericEditing?: boolean;
  keyControls?: ReactNode;
  /** Optional boundary that includes the portrait Appearance controls. */
  commitBoundaryRef?: RefObject<HTMLElement | null>;
  /** Landscape contextual inspector exposes the real neutral-transform action. */
  showResetTransform?: boolean;
  /** Keep layer locking in the landscape 图层 section. */
  showLockControl?: boolean;
}

export interface LayerTransformController {
  preciseTransformDraft?: boolean;
  editingSuspended?: boolean;
  numericScope?: string;
  propertyAnimationStates?: Record<ImageTransformProperty, ImagePropertyAnimationState>;
  isCurrentNumericTarget?: () => boolean;
  numericScrubStartValue?: (key: keyof LayerTransformDraft) => number | undefined;
  numericCommittedValue?: (key: keyof LayerTransformDraft) => string;
  previewNumeric?: (key: keyof LayerTransformDraft, value: number) => void;
  commitNumeric?: (key: keyof LayerTransformDraft, value: number) => void;
  cancelNumeric?: () => void;
  layer: Layer | null;
  isBackgroundLayer: boolean;
  selectedLayerId: string | null;
  draft: LayerTransformDraft;
  scalePercentDraft: string;
  formRef: RefObject<HTMLFormElement | null>;
  status: string;
  temporalInspection: boolean;
  animationBaseTransformEditable?: boolean;
  supportedLayerMotion?: boolean;
  layerMotionAutoKey?: boolean;
  positionAuthoringActive?: boolean;
  positionAuthoringAvailable?: boolean;
  positionHoldAvailable?: boolean;
  positionMain?: Point | null;
  setStatus: (status: string) => void;
  updateDraft: (key: keyof LayerTransformDraft, value: string) => void;
  updateScalePercentDraft: (value: string) => void;
  updateOpacityPercentDraft: (value: string) => void;
  beginOpacityPreview: (kind: 'pointer' | 'keyboard') => void;
  finishOpacityPreview: () => void;
  cancelOpacityPreview: () => void;
  commitPendingDraft: (
    reason: 'action' | 'blur' | 'submit' | 'opacity',
    draftOverride?: LayerTransformDraft,
    scaleValue?: string,
  ) => CommitTransformDraftResult;
  startPositionAuthoring?: () => void;
  createPositionHold?: () => void;
  commitPositionDraft?: (
    reason: 'blur' | 'submit',
    draftOverride?: LayerTransformDraft,
  ) => CommitPositionDraftResult;
  resetTransform: () => void;
  toggleFlip: () => void;
}

export interface LayerTransformControllerOptions {
  preciseTransformDraft?: boolean;
  editingSuspended?: boolean;
  backgroundLayerSelected?: boolean;
  compact?: boolean;
  commitBoundaryRef?: RefObject<HTMLElement | null>;
}

/** Format the domain scale as an editable, user-facing percentage. */
export function formatScalePercent(scale: number): string {
  if (!Number.isFinite(scale)) return '';
  const percent = Number((scale * 100).toFixed(1));
  return String(Object.is(percent, -0) ? 0 : percent);
}

/** Convert a percentage draft back to the existing domain scale semantics. */
export function parseScalePercentDraft(percentDraft: string): string {
  if (!percentDraft.trim()) return '';
  const percent = Number(percentDraft);
  return Number.isFinite(percent) ? String(percent / 100) : 'NaN';
}

/** Step a percentage draft while respecting the existing domain scale bounds. */

export function canRunTransformAction(
  result: CommitTransformDraftResult,
): boolean {
  return result === 'committed' || result === 'noop';
}

export function parseLayerTransformDraft(
  draft: LayerTransformDraft,
  flipX: boolean,
): LayerTransformInput {
  const entries = Object.entries(draft);
  if (entries.some(([, value]) => !value.trim())) {
    throw new Error('变换数值不能为空。');
  }
  const values = Object.fromEntries(
    entries.map(([key, value]) => [key, Number(value)]),
  ) as Record<keyof LayerTransformDraft, number>;
  if (Object.values(values).some((value) => !Number.isFinite(value))) {
    throw new Error('变换数值必须是有限数字。');
  }
  if (
    values.scale < LAYER_MIN_SCALE ||
    values.scale > LAYER_MAX_SCALE
  ) {
    throw new Error(
      `缩放必须在 ${LAYER_MIN_SCALE}–${LAYER_MAX_SCALE} 之间。`,
    );
  }
  if (values.opacity < 0 || values.opacity > 1) {
    throw new Error('不透明度必须在 0–1 之间。');
  }
  return {
    x: values.x,
    y: values.y,
    scale: values.scale,
    rotationDeg: values.rotationDeg,
    opacity: values.opacity,
    flipX,
  };
}

export function shouldCommitTransformBlur(
  contains: (target: EventTarget) => boolean,
  relatedTarget: EventTarget | null,
): boolean {
  return relatedTarget === null || !contains(relatedTarget);
}

/** A completed pointer gesture has no active handle left for lost capture to cancel. */
export function cancelActiveOpacityPreview(
  sessionRef: { current: OpacityPreviewHandle | null },
  resetDraft: () => void,
): boolean {
  const session = sessionRef.current;
  if (!session) return false;
  sessionRef.current = null;
  session.cancel();
  resetDraft();
  return true;
}

const EMPTY_DRAFT: LayerTransformDraft = {
  x: '',
  y: '',
  scale: '',
  rotationDeg: '',
  opacity: '',
};

export function useLayerTransformController({
  backgroundLayerSelected,
  compact = false,
  commitBoundaryRef,
  editingSuspended = false,
  preciseTransformDraft = false,
}: LayerTransformControllerOptions = {}): LayerTransformController {
  const setCanvasPreview = useContext(SetCanvasPropertyPreviewContext);
  const positionPreviewStart = useRef<{ previous: Point; session: NonNullable<ReturnType<typeof positionAuthoringSessionStore.getActiveSessionHandle>> } | null>(null);
  const snapshot = useSyncExternalStore(
    editorProjectStore.subscribe,
    editorProjectStore.getSnapshot,
  );
  const shotId = useSyncExternalStore(
    shotStore.subscribe,
    shotStore.getCurrentShotId,
  );
  const selectedLayerId = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedLayerId,
  );
  const timelineUi = useTimelineUi();
  const positionAuthoringSnapshot = usePositionAuthoringSession();
  const positionEntry = positionAuthoringSessionStore.getEntryState();
  const temporalInspection = !isLayerTransformEditableAtTime(
    timelineUi.currentTimeMs,
  );
  const shot =
    snapshot?.project.shots.find((candidate) => candidate.id === shotId) ??
    null;
  const layer =
    shot?.layers.find((candidate) => candidate.id === selectedLayerId) ?? null;
  const animationLayer = layer?.source.kind === 'animation';
  const supportedLayerMotion = Boolean(
    snapshot &&
      shot &&
      layer &&
      isSupportedLayerMotionLayer(snapshot.project, shot, layer),
  );
  const motionEditableLayer = animationLayer || supportedLayerMotion;
  const layerMotionAutoKey = timelineUi.layerMotionAutoKey;
  const evaluatedMotionLayer =
    supportedLayerMotion && snapshot && shot && layer
      ? evaluateShotAtTime(shot, timelineUi.currentTimeMs, snapshot.project)
          .layers.find((candidate) => candidate.id === layer.id) ?? null
      : null;
  const displayLayerX = evaluatedMotionLayer ? evaluatedMotionLayer.x : layer?.x;
  const displayLayerY = evaluatedMotionLayer ? evaluatedMotionLayer.y : layer?.y;
  const displayLayerScale = evaluatedMotionLayer
    ? evaluatedMotionLayer.scaleX
    : layer?.scaleX;
  const displayLayerRotation = evaluatedMotionLayer
    ? evaluatedMotionLayer.rotationDeg
    : layer?.rotationDeg;
  const animationBaseTransformEditable = Boolean(
    motionEditableLayer &&
      snapshot &&
      shot &&
      layer &&
      (supportedLayerMotion
        ? isLayerMotionTransformEditableAtTime(
            snapshot.project,
            shot.id,
            layer.id,
            timelineUi.currentTimeMs,
          )
        : isAnimationBaseTransformEditableAtTime(
            snapshot.project,
            shot.id,
            layer.id,
            timelineUi.currentTimeMs,
          )),
  );
  const isBackgroundLayer =
    Boolean(backgroundLayerSelected) ||
    Boolean(shot && layer && shot.backgroundLayerId === layer.id);
  const positionAuthoringActive = Boolean(
    positionAuthoringSnapshot &&
      positionAuthoringSnapshot.layerId === selectedLayerId &&
      positionAuthoringSnapshot.shotId === shotId,
  );
  const positionAuthoringAvailable =
    !isBackgroundLayer &&
    !motionEditableLayer &&
    temporalInspection &&
    !positionAuthoringActive &&
    positionEntry.canBegin;
  const positionHoldAvailable =
    !isBackgroundLayer &&
    !motionEditableLayer &&
    temporalInspection &&
    !positionAuthoringActive &&
    positionEntry.canHold;
  const positionMain = motionEditableLayer && layer
    ? { x: displayLayerX ?? layer.x, y: displayLayerY ?? layer.y }
    : temporalInspection
    ? positionAuthoringActive
      ? positionAuthoringSnapshot?.draft ?? null
      : positionAuthoringSessionStore.getCurrentMainPosition()
    : layer
      ? { x: layer.x, y: layer.y }
      : null;
  const [draft, setDraft] = useState<LayerTransformDraft>(EMPTY_DRAFT);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const opacitySessionRef = useRef<OpacityPreviewHandle | null>(null);
  const opacityGestureKindRef = useRef<'pointer' | 'keyboard' | null>(null);
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const [scalePercentDraft, setScalePercentDraft] = useState('');
  const [status, setStatus] = useState(
    compact ? '' : '选择普通图层后可编辑中心位置与静态变换。',
  );
  const statusRef = useRef(status);
  statusRef.current = status;
  const formRef = useRef<HTMLFormElement | null>(null);
  const preserveCommitErrorRef = useRef(false);
  const scalePercentEditedRef = useRef(false);
  const draftVersionRef = useRef(0);
  const lastCommittedRef = useRef<{
    layerId: string;
    draftVersion: number;
  } | null>(null);
  const positionSessionRef = useRef(
    positionAuthoringSessionStore.getActiveSessionHandle(),
  );
  positionSessionRef.current =
    positionAuthoringSessionStore.getActiveSessionHandle();
  const positionX = positionMain?.x;
  const positionY = positionMain?.y;
  const formatPositionDraft = (value: number): string => preciseTransformDraft ? String(value) : formatPositionDisplay(value);
  const staticBasePositionDraft = layer
    ? {
        x: compact ? formatPositionDisplay(layer.x) : String(layer.x),
        y: compact ? formatPositionDisplay(layer.y) : String(layer.y),
      }
    : null;
  const basePositionDraft =
    evaluatedMotionLayer
      ? {
          x: compact
            ? formatPositionDisplay(evaluatedMotionLayer.x)
            : String(evaluatedMotionLayer.x),
          y: compact
            ? formatPositionDisplay(evaluatedMotionLayer.y)
            : String(evaluatedMotionLayer.y),
        }
      : staticBasePositionDraft;
  const basePositionX = preciseTransformDraft && displayLayerX !== undefined ? String(displayLayerX) : basePositionDraft?.x;
  const basePositionY = preciseTransformDraft && displayLayerY !== undefined ? String(displayLayerY) : basePositionDraft?.y;
  const formalPosition = positionAuthoringSnapshot?.mainPosition ?? (temporalInspection && !motionEditableLayer
    ? positionMain
    : displayLayerX !== undefined && displayLayerY !== undefined ? { x: displayLayerX, y: displayLayerY } : null);
  const numericScrubStartValue = (key: keyof LayerTransformDraft): number | undefined => {
    if (!layer) return undefined;
    switch (key) {
      case 'x':
      case 'y': return formalPosition?.[key];
      case 'scale': return (displayLayerScale ?? layer.scaleX) * 100;
      case 'rotationDeg': return displayLayerRotation ?? layer.rotationDeg;
      case 'opacity': return layer.opacity * 100;
    }
  };
  const numericCommittedValue = (key: keyof LayerTransformDraft): string => {
    if (!layer) return '';
    switch (key) {
      case 'x': case 'y': return formalPosition ? formatPositionDraft(formalPosition[key]) : '';
      case 'scale': return preciseTransformDraft
        ? String((displayLayerScale ?? layer.scaleX) * 100)
        : formatScalePercent(displayLayerScale ?? layer.scaleX);
      case 'rotationDeg': return String(displayLayerRotation ?? layer.rotationDeg);
      case 'opacity': return String(layer.opacity);
    }
  };

  useEffect(() => () => opacitySessionRef.current?.cancel(), []);

  useLayoutEffect(() => {
    opacitySessionRef.current?.cancel();
    opacitySessionRef.current = null;
    opacityGestureKindRef.current = null;
    setDraft(
      layer
        ? {
            x: (positionAuthoringActive || temporalInspection) && positionX !== undefined
              ? formatPositionDraft(positionX) : basePositionX ?? '',
            y: (positionAuthoringActive || temporalInspection) && positionY !== undefined
              ? formatPositionDraft(positionY) : basePositionY ?? '',
            scale: String(displayLayerScale ?? layer.scaleX),
            rotationDeg: String(displayLayerRotation ?? layer.rotationDeg),
            opacity: String(layer.opacity),
          }
        : EMPTY_DRAFT,
    );
    setScalePercentDraft(
      numericCommittedValue('scale'),
    );
    scalePercentEditedRef.current = false;
    if (temporalInspection || (motionEditableLayer && !animationBaseTransformEditable)) {
      const fallbackStatus = motionEditableLayer
        ? layer?.locked
          ? '动画图层已锁定；请先回到 0:00 解锁。'
          : animationBaseTransformEditable
            ? ''
            : '动画当前不可见或受镜头变换事件控制；请定位到可见且未被事件覆盖的帧。'
        : positionAuthoringActive
          ? POSITION_AUTHORING_GUIDANCE
          : positionAuthoringAvailable || positionHoldAvailable
            ? ''
            : TEMPORAL_TRANSFORM_STATUS;
      const currentStatus = motionEditableLayer
        ? preserveCommitErrorRef.current
          ? statusRef.current
          : fallbackStatus
        : statusRef.current || fallbackStatus;
      const nextStatus = getPositionAuthoringPresentation({
        temporalInspection,
        active: positionAuthoringActive,
        available: positionAuthoringAvailable,
        holdAvailable: positionHoldAvailable,
        status: currentStatus,
      }).status;
      if (nextStatus !== statusRef.current) setStatus(nextStatus);
      return;
    }
    if (layer) {
      preserveCommitErrorRef.current = false;
      setStatus(
        compact
          ? ''
          : layer.locked
            ? '图层已锁定；请先解锁再修改。'
            : 'X/Y 始终表示视觉中心；缩放保持等比。',
      );
      if (isBackgroundLayer) {
        setStatus(
          compact
            ? ''
            : layer.locked
              ? '背景已锁定。'
              : '',
        );
      }
    } else if (!preserveCommitErrorRef.current) {
      setStatus(compact ? '' : '选择普通图层后可编辑中心位置与静态变换。');
    }
  }, [
    compact,
    preciseTransformDraft,
    editingSuspended,
    isBackgroundLayer,
    animationBaseTransformEditable,
    motionEditableLayer,
    displayLayerRotation,
    displayLayerScale,
    displayLayerX,
    displayLayerY,
    layer,
    positionAuthoringActive,
    basePositionX,
    basePositionY,
    positionX,
    positionY,
    positionAuthoringAvailable,
    positionHoldAvailable,
    supportedLayerMotion,
    temporalInspection,
    snapshot?.revision,
  ]);

  const updateDraft = (
    key: keyof LayerTransformDraft,
    value: string,
  ): void => {
    draftVersionRef.current += 1;
    const nextDraft = { ...draftRef.current, [key]: value };
    draftRef.current = nextDraft;
    setDraft(nextDraft);
    if (positionAuthoringActive && (key === 'x' || key === 'y')) {
      const point = positionDraftPoint(nextDraft);
      if (point) {
        const restoredCoordinate = formalPosition && value === numericCommittedValue(key) ? formalPosition[key] : point[key];
        positionSessionRef.current?.setDraft({ ...point, [key]: restoredCoordinate });
      }
    }
  };

  const updateScalePercentDraft = (value: string): void => {
    draftVersionRef.current += 1;
    scalePercentEditedRef.current = value !== numericCommittedValue('scale');
    setScalePercentDraft(value);
    const scale = scalePercentEditedRef.current ? parseScalePercentDraft(value) : String(displayLayerScale ?? layer?.scaleX ?? '');
    const nextDraft = { ...draftRef.current, scale };
    draftRef.current = nextDraft;
    setDraft(nextDraft);
  };

  const updateOpacityPercentDraft = (value: string): void => {
    const opacity = Number(value) / 100;
    if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) return;
    if (!opacitySessionRef.current) beginOpacityPreview('keyboard');
    if (!opacitySessionRef.current?.setOpacity(opacity)) return;
    draftVersionRef.current += 1;
    const nextDraft = { ...draftRef.current, opacity: String(opacity) };
    draftRef.current = nextDraft;
    setDraft(nextDraft);
  };

  const isEditingSurfaceAvailable = (): boolean => !editingSuspended &&
    !commitBoundaryRef?.current?.closest('[inert], [hidden]');

  const isOpacityContextCurrent = (): boolean => {
    if (!isEditingSurfaceAvailable()) return false;
    const current = editorProjectStore.getSnapshot();
    return Boolean(
      layer &&
      snapshot &&
      current &&
      !layer.locked &&
      editorProjectStore.getProjectInstanceId() === projectInstanceId &&
      current.project.id === snapshot.project.id &&
      current.projectRoot === snapshot.projectRoot &&
      current.revision === snapshot.revision &&
      shotStore.getCurrentShotId() === shotId &&
      selectionStore.getSelectedLayerId() === layer.id &&
      timelineUiStore.getSnapshot().currentTimeMs === 0,
    );
  };

  const canCommitAnimationBaseTransformAtTime = (
    currentTimeMs: number,
  ): boolean => {
    const current = editorProjectStore.getSnapshot();
    const currentShot = current?.project.shots.find(
      (candidate) => candidate.id === shotId,
    );
    const currentLayer = currentShot?.layers.find(
      (candidate) => candidate.id === layer?.id,
    );
    return Boolean(
      motionEditableLayer &&
        layer &&
        shotId &&
        shot &&
        snapshot &&
        current &&
        currentLayer &&
        editorProjectStore.getProjectInstanceId() === projectInstanceId &&
        current.project.id === snapshot.project.id &&
        current.projectRoot === snapshot.projectRoot &&
        current.revision === snapshot.revision &&
        shotStore.getCurrentShotId() === shotId &&
        selectionStore.getSelectedLayerId() === layer.id &&
        (isSupportedLayerMotionLayer(current.project, currentShot, currentLayer)
          ? isLayerMotionTransformEditableAtTime(
              current.project,
              shot.id,
              layer.id,
              currentTimeMs,
            )
          : isAnimationBaseTransformEditableAtTime(
              current.project,
              shot.id,
              layer.id,
              currentTimeMs,
            )),
    );
  };

  const beginOpacityPreview = (kind: 'pointer' | 'keyboard'): void => {
    if (opacitySessionRef.current || !isOpacityContextCurrent()) return;
    const session = opacityPreviewStore.begin(layer!.id);
    if (!session) {
      setStatus('透明度预览暂不可用，请重新选择图层。');
      return;
    }
    opacitySessionRef.current = session;
    opacityGestureKindRef.current = kind;
  };

  const finishOpacityPreview = (): void => {
    const session = opacitySessionRef.current;
    if (!session) return;
    opacitySessionRef.current = null;
    opacityGestureKindRef.current = null;
    let accepted = false;
    const finished = session.finish((result) => {
      if (!isOpacityContextCurrent() || result.layerId !== layer?.id) return;
      accepted = true;
      const nextDraft = {
        ...draftRef.current,
        opacity: String(result.opacity),
      };
      draftRef.current = nextDraft;
      commitPendingDraft('opacity', nextDraft);
    });
    if (!finished || !accepted) {
      setStatus('透明度预览已失效，请重新操作。');
    }
  };

  const cancelOpacityPreview = (): void => {
    cancelActiveOpacityPreview(opacitySessionRef, () => {
      opacityGestureKindRef.current = null;
      if (!layer) return;
      draftVersionRef.current += 1;
      const nextDraft = { ...draftRef.current, opacity: String(layer.opacity) };
      draftRef.current = nextDraft;
      setDraft(nextDraft);
    });
  };

  const draftForCommit = (
    draftValue: LayerTransformDraft,
    scaleValue = scalePercentDraft,
    exactAxis?: keyof Point,
  ): LayerTransformDraft => {
    if (!compact) return draftValue;
    const position = preciseTransformDraft ? null : resolvePositionDraftForCommit(draftValue, formalPosition, exactAxis);
    return {
      ...draftValue,
      ...(position ? { x: String(position.x), y: String(position.y) } : {}),
      scale: scalePercentEditedRef.current ? parseScalePercentDraft(scaleValue) : draftValue.scale,
    };
  };

  const positionDraftPoint = (draftValue: LayerTransformDraft, exactAxis?: keyof Point): Point | null => {
    return resolvePositionDraftForCommit(
      draftValue,
      positionAuthoringActive ? positionMain : null,
      exactAxis,
    );
  };

  const rejectTemporalTransformWrite = (): void => {
    setStatus(TEMPORAL_TRANSFORM_STATUS);
  };

  const startPositionAuthoring = (): void => {
    const entry = positionAuthoringSessionStore.getEntryState();
    if (!entry.canBegin) {
      setStatus(entry.reason?.message ?? '当前位置暂不可调整。');
      return;
    }
    if (entry.requiresTimeSync && entry.shotDurationMs !== null) {
      timelineUiStore.syncToLegalFrame(entry.shotDurationMs);
    }
    const result = positionAuthoringSessionStore.begin();
    if (!result.ok) {
      setStatus(result.error.message);
      return;
    }
    positionSessionRef.current = result.session;
    setStatus('');
  };

  const createPositionHold = (): void => {
    const entry = positionAuthoringSessionStore.getEntryState();
    if (!entry.canHold) {
      setStatus(entry.reason?.message ?? '当前位置暂不可保持不动。');
      return;
    }
    if (entry.requiresTimeSync && entry.shotDurationMs !== null) {
      timelineUiStore.syncToLegalFrame(entry.shotDurationMs);
    }
    const result = positionAuthoringSessionStore.createHold();
    if (result.status === 'committed') {
      setStatus('位置已保持不动。');
      return;
    }
    setStatus(result.error.message);
  };

  const commitPositionDraft = (
    _reason: 'blur' | 'submit',
    draftOverride = draft,
    exactAxis?: keyof Point,
  ): CommitPositionDraftResult => {
    if (!positionAuthoringActive) return 'stale';
    const point = positionDraftPoint(draftOverride, exactAxis);
    if (!point) {
      setStatus('X 和 Y 坐标必须是有限数字。');
      return 'invalid';
    }
    const session = positionSessionRef.current;
    if (!session) {
      setStatus('位置调整已失效，请重新开始。');
      return 'stale';
    }
    const update = session.setDraft(point);
    if (!update.ok) {
      setStatus(update.error.message);
      return 'stale';
    }
    const result = session.commit(point);
    if (result.status === 'committed') {
      positionSessionRef.current = result.session;
      setStatus(compact ? '' : '位置已更新。');
      return 'committed';
    }
    if (result.status === 'no-op') {
      setStatus(compact ? '' : '位置未变化。');
      return 'no-op';
    }
    setStatus(result.error.message);
    return result.status === 'rejected' ? 'invalid' : 'stale';
  };

  const applyTransform = (transform: LayerTransformInput, reason: string, preview: boolean) => {
    if (!layer) return null;
    if (supportedLayerMotion && reason !== 'opacity') {
      const liveTimeMs = timelineUiStore.getSnapshot().currentTimeMs;
      const autoKey = timelineUiStore.getSnapshot().layerMotionAutoKey;
      const currentProject = editorProjectStore.getSnapshot()?.project;
      const currentShot = currentProject?.shots.find((candidate) => candidate.id === shotId);
      const currentEvaluated = currentProject && currentShot
        ? evaluateShotAtTime(currentShot, liveTimeMs, currentProject).layers.find(
            (candidate) => candidate.id === layer.id,
          )
        : undefined;
      const patch: {
        x?: number;
        y?: number;
        scaleX?: number;
        scaleY?: number;
        rotationDeg?: number;
      } = {};
      if (!currentEvaluated || Math.abs(transform.x - currentEvaluated.x) > 1e-6) {
        patch.x = transform.x;
      }
      if (!currentEvaluated || Math.abs(transform.y - currentEvaluated.y) > 1e-6) {
        patch.y = transform.y;
      }
      if (!currentEvaluated || Math.abs(transform.scale - currentEvaluated.scaleX) > 1e-6) {
        patch.scaleX = transform.scale;
        patch.scaleY = currentEvaluated?.parentSpace
          ? currentEvaluated.scaleY * (transform.scale / currentEvaluated.scaleX)
          : transform.scale;
      }
      if (
        !currentEvaluated ||
        Math.abs(transform.rotationDeg - currentEvaluated.rotationDeg) > 1e-6
      ) {
        patch.rotationDeg = transform.rotationDeg;
      }
      const appearance = liveTimeMs === 0 && transform.opacity !== layer.opacity ? { opacity: transform.opacity } : undefined;
      return preview
        ? layerStore.previewMotionTransform(layer.id, liveTimeMs, autoKey, patch, appearance)
        : layerStore.applyMotionTransform(layer.id, liveTimeMs, autoKey, patch, appearance);
    } else {
      return preview ? layerStore.previewTransform(layer.id, transform) : layerStore.updateTransform(layer.id, transform);
    }
  };

  const numericScope = JSON.stringify([projectInstanceId, snapshot?.revision, shotId, layer?.id, editingSuspended,
    timelineUi.currentTimeMs, timelineUi.layerMotionAutoKey, positionAuthoringSnapshot?.sessionId]);
  const currentNumericTarget = () => Boolean(isEditingSurfaceAvailable() && layer && !layer.locked && snapshot &&
    editorProjectStore.getProjectInstanceId() === projectInstanceId &&
    editorProjectStore.getSnapshot()?.revision === snapshot.revision &&
    shotStore.getCurrentShotId() === shotId && selectionStore.getSelectedLayerId() === layer.id &&
    timelineUiStore.getSnapshot().currentTimeMs === timelineUi.currentTimeMs &&
    timelineUiStore.getSnapshot().layerMotionAutoKey === timelineUi.layerMotionAutoKey &&
    positionAuthoringSessionStore.getActiveSessionHandle()?.sessionId === positionAuthoringSnapshot?.sessionId);
  const numericDraft = (key: keyof LayerTransformDraft, value: number): LayerTransformDraft => ({
    ...draftRef.current, [key]: String(key === 'scale' || key === 'opacity' ? value / 100 : value),
  });
  const previewNumeric = (key: keyof LayerTransformDraft, value: number) => {
    if (!currentNumericTarget() || !layer || !shotId || !snapshot || isBackgroundLayer) return;
    if (key === 'opacity') {
      beginOpacityPreview('pointer');
      opacitySessionRef.current?.setOpacity(value / 100);
      return;
    }
    const next = numericDraft(key, value);
    if (positionAuthoringActive && (key === 'x' || key === 'y')) {
      const session = positionSessionRef.current;
      const point = positionDraftPoint(next, key);
      if (session && point && positionMain) {
        positionPreviewStart.current ??= { previous: positionMain, session };
        session.setDraft(point);
      }
      return;
    }
    if (!(motionEditableLayer ? canCommitAnimationBaseTransformAtTime(timelineUi.currentTimeMs) : !temporalInspection)) return;
    try {
      const transactionDraft = draftForCommit(next, key === 'scale' ? String(value) : scalePercentDraft,
        key === 'x' || key === 'y' ? key : undefined);
      const project = applyTransform(parseLayerTransformDraft(transactionDraft, layer.flipX), 'action', true);
      if (project) setCanvasPreview?.({ project, instance: projectInstanceId, revision: snapshot.revision,
        shotId, layerId: layer.id, timeMs: timelineUi.currentTimeMs });
    } catch {
      setCanvasPreview?.(null);
    }
  };
  const cancelNumeric = () => {
    setCanvasPreview?.(null);
    const position = positionPreviewStart.current;
    positionPreviewStart.current = null;
    if (position && positionAuthoringSessionStore.getActiveSessionHandle() === position.session) {
      position.session.setDraft(position.previous);
    }
    if (opacitySessionRef.current) cancelOpacityPreview();
  };
  const commitNumeric = (key: keyof LayerTransformDraft, value: number) => {
    const current = currentNumericTarget();
    setCanvasPreview?.(null);
    if (!current) { cancelNumeric(); return; }
    positionPreviewStart.current = null;
    if (key === 'opacity') {
      updateOpacityPercentDraft(String(value));
      finishOpacityPreview();
      return;
    }
    const draft = numericDraft(key, value);
    const percent = key === 'scale' ? String(value) : scalePercentDraft;
    if (key === 'scale') scalePercentEditedRef.current = true;
    draftVersionRef.current += 1;
    const result = commitPendingDraft('action', draft, percent, key === 'x' || key === 'y' ? key : undefined);
    if (canRunTransformAction(result)) {
      draftRef.current = draft;
      setDraft(draft);
      if (key === 'scale') setScalePercentDraft(percent);
    }
  };

  const commitPendingDraft = (
    reason: 'action' | 'blur' | 'submit' | 'opacity',
    draftOverride = draft,
    scaleValue = scalePercentDraft,
    exactAxis?: keyof Point,
  ): CommitTransformDraftResult => {
    if (!layer) return 'invalid';
    if (compact && !layer.locked && !currentNumericTarget()) return 'temporal-preview';
    const currentTimeMs = timelineUiStore.getSnapshot().currentTimeMs;
    const animationBaseEdit =
      reason !== 'opacity' &&
      motionEditableLayer &&
      canCommitAnimationBaseTransformAtTime(currentTimeMs);
    if (temporalInspection && !animationBaseEdit) {
      if (positionAuthoringActive) {
        const result = commitPositionDraft(
          reason === 'blur' ? 'blur' : 'submit',
          draftOverride,
          exactAxis,
        );
        return result === 'committed'
          ? 'committed'
          : result === 'no-op'
            ? 'noop'
            : result === 'stale'
              ? 'temporal-preview'
              : 'invalid';
      }
      rejectTemporalTransformWrite();
      return 'temporal-preview';
    }
    if (
      motionEditableLayer &&
      reason !== 'opacity' &&
      !animationBaseEdit
    ) {
      setStatus(
        layer.locked
          ? '动画图层已锁定；请先回到 0:00 解锁。'
          : '动画当前不可见或已失效；请重新选择可见帧后编辑。',
      );
      return 'temporal-preview';
    }
    if (layer.locked) {
      setStatus('图层已锁定；属性草稿未提交。');
      return 'locked';
    }
    const nextDraft = draftForCommit(draftOverride, scaleValue, exactAxis);
    const commitIdentity = {
      layerId: layer.id,
      draftVersion: draftVersionRef.current,
    };
    if (
      lastCommittedRef.current?.layerId === commitIdentity.layerId &&
      lastCommittedRef.current.draftVersion === commitIdentity.draftVersion
    ) {
      return 'noop';
    }
    try {
      let revisionBefore: number | null = null;
      let revisionAfter: number | null = null;
      const didMutate = runLayerTransformMutation(
        () => timelineUiStore.getSnapshot().currentTimeMs,
        rejectTemporalTransformWrite,
        () => {
          const transform = parseLayerTransformDraft(nextDraft, layer.flipX);
          revisionBefore =
            editorProjectStore.getSnapshot()?.revision ?? null;
          applyTransform(transform, reason, false);
          revisionAfter =
            editorProjectStore.getSnapshot()?.revision ?? null;
        },
        (timeMs) =>
          motionEditableLayer && reason !== 'opacity'
            ? canCommitAnimationBaseTransformAtTime(timeMs)
            : isLayerTransformEditableAtTime(timeMs),
      );
      if (!didMutate) return 'temporal-preview';
      lastCommittedRef.current = commitIdentity;
      preserveCommitErrorRef.current = false;
      const result =
        revisionAfter === revisionBefore ? 'noop' : 'committed';
      setStatus(
        isBackgroundLayer || reason === 'opacity' || compact
          ? ''
          : result === 'noop'
          ? '属性值未变化，未新增历史。'
          : reason === 'blur'
            ? '图层变换已在离开属性表单时写入项目。'
            : reason === 'submit'
              ? '图层变换已通过表单提交写入项目。'
              : '图层变换已在执行图层动作前写入项目。',
      );
      return result;
    } catch (error) {
      preserveCommitErrorRef.current = true;
      setStatus(
        error instanceof Error ? error.message : '图层变换失败。',
      );
      return 'invalid';
    }
  };

  const resetTransform = (): void => {
    if (!layer || layer.locked || isBackgroundLayer) return;
    try {
      const didMutate = runLayerTransformMutation(
        () => timelineUiStore.getSnapshot().currentTimeMs,
        rejectTemporalTransformWrite,
        () => {
          if (supportedLayerMotion) {
            const liveTimeMs = timelineUiStore.getSnapshot().currentTimeMs;
            const autoKey = timelineUiStore.getSnapshot().layerMotionAutoKey;
            const appearance = liveTimeMs === 0 && (layer.opacity !== 1 || layer.flipX) ? { opacity: 1, flipX: false } : undefined;
            layerStore.applyMotionTransform(layer.id, liveTimeMs, autoKey, {
              x: PROJECT_WIDTH / 2,
              y: PROJECT_HEIGHT / 2,
              scaleX: 1,
              scaleY: 1,
              rotationDeg: 0,
            }, appearance);
          } else {
            layerStore.updateTransform(layer.id, {
              x: PROJECT_WIDTH / 2,
              y: PROJECT_HEIGHT / 2,
              scale: 1,
              rotationDeg: 0,
              opacity: 1,
              flipX: false,
            });
          }
        },
        (timeMs) =>
          supportedLayerMotion
            ? canCommitAnimationBaseTransformAtTime(timeMs)
            : isLayerTransformEditableAtTime(timeMs),
      );
      if (!didMutate) return;
      setStatus('变换已重置到画布中心与中性状态。');
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : '变换重置失败。',
      );
    }
  };

  const toggleFlip = (): void => {
    if (!layer || layer.locked) return;
    if (!canRunTransformAction(commitPendingDraft('action'))) return;
    try {
      const didMutate = runLayerTransformMutation(
        () => timelineUiStore.getSnapshot().currentTimeMs,
        rejectTemporalTransformWrite,
        () => {
          layerStore.toggleFlipX(layer.id);
        },
      );
      if (!didMutate) return;
      setStatus('水平翻转已切换，中心坐标保持不变。');
    } catch (error) {
      setStatus(
        error instanceof Error ? error.message : '水平翻转失败。',
      );
    }
  };

  const commitDraftRef = useRef(commitPendingDraft);
  commitDraftRef.current = commitPendingDraft;
  const finishOpacityRef = useRef(finishOpacityPreview);
  finishOpacityRef.current = finishOpacityPreview;
  const cancelOpacityRef = useRef(cancelOpacityPreview);
  cancelOpacityRef.current = cancelOpacityPreview;

  useEffect(() => {
    const isTransformEditorTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof Node)) return false;
      const form = formRef.current;
      return Boolean(
        form?.contains(target) ||
          (target instanceof Element &&
            target.closest('[data-testid="layer-opacity-control"]')),
      );
    };
    const boundary = commitBoundaryRef?.current ?? formRef.current;
    if (!boundary) return undefined;
    const onFocusOut = (event: FocusEvent): void => {
      if (!isTransformEditorTarget(event.target)) return;
      if (
        !shouldCommitTransformBlur(
          isTransformEditorTarget,
          event.relatedTarget,
        )
      ) {
        return;
      }
      if (opacityGestureKindRef.current === 'pointer') {
        cancelOpacityRef.current();
        return;
      }
      if (opacityGestureKindRef.current === 'keyboard') {
        finishOpacityRef.current();
        return;
      }
      commitDraftRef.current('blur');
    };
    const onMouseDown = (event: MouseEvent): void => {
      const activeElement = document.activeElement;
      const target = event.target;
      if (
        !(activeElement instanceof Node) ||
        !boundary.contains(activeElement) ||
        !isTransformEditorTarget(activeElement) ||
        isTransformEditorTarget(target)
      ) {
        return;
      }
      if (opacityGestureKindRef.current === 'pointer') {
        cancelOpacityRef.current();
        return;
      }
      if (opacityGestureKindRef.current === 'keyboard') {
        finishOpacityRef.current();
        return;
      }
      // Konva and the sibling Appearance section can clear selection during
      // this click, so commit while the focused draft still owns its layer.
      commitDraftRef.current('blur');
    };
    boundary.addEventListener('focusout', onFocusOut);
    document.addEventListener('mousedown', onMouseDown, true);
    return () => {
      boundary.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('mousedown', onMouseDown, true);
    };
  }, [commitBoundaryRef, layer?.id]);

  return {
    layer,
    preciseTransformDraft,
    isBackgroundLayer,
    selectedLayerId,
    draft,
    scalePercentDraft,
    formRef,
    status,
    temporalInspection,
    animationBaseTransformEditable,
    supportedLayerMotion,
    layerMotionAutoKey,
    positionAuthoringActive,
    positionAuthoringAvailable,
    positionHoldAvailable,
    positionMain,
    setStatus,
    numericScope,
    propertyAnimationStates: shot && layer && !isBackgroundLayer &&
      (layer.source.kind === 'asset' || layer.source.kind === 'animation' || layer.source.kind === 'character')
      ? imagePropertyAnimationStates(shot, layer, timelineUi.currentTimeMs, supportedLayerMotion,
          positionAuthoringActive ? positionAuthoringSnapshot ?? undefined : undefined)
      : undefined,
    isCurrentNumericTarget: currentNumericTarget,
    editingSuspended,
    numericScrubStartValue,
    numericCommittedValue,
    commitNumeric,
    previewNumeric,
    cancelNumeric,
    updateDraft,
    updateScalePercentDraft,
    updateOpacityPercentDraft,
    beginOpacityPreview,
    finishOpacityPreview,
    cancelOpacityPreview,
    commitPendingDraft,
    startPositionAuthoring,
    createPositionHold,
    commitPositionDraft,
    resetTransform,
    toggleFlip,
  };
}

interface LayerTransformPanelViewProps {
  directNumericEditing?: boolean;
  keyControls?: ReactNode;
  compact?: boolean;
  showResetTransform?: boolean;
  showLockControl?: boolean;
  controller: LayerTransformController;
}

function LayerTransformPanelView({
  compact = false,
  showResetTransform = compact,
  showLockControl = !compact,
  directNumericEditing = false,
  keyControls,
  controller,
}: LayerTransformPanelViewProps): React.JSX.Element {
  const {
    draft,
    formRef,
    isBackgroundLayer,
    layer,
    selectedLayerId,
    scalePercentDraft,
    status,
    temporalInspection,
    animationBaseTransformEditable = false,
    supportedLayerMotion = false,
    layerMotionAutoKey = false,
    positionAuthoringActive = false,
    positionAuthoringAvailable = false,
    positionHoldAvailable = false,
    commitPendingDraft,
    createPositionHold = () => undefined,
    startPositionAuthoring = () => undefined,
    resetTransform,
    setStatus,
    toggleFlip,
    updateDraft,
    updateScalePercentDraft,
  } = controller;
  const positionPresentation = getPositionAuthoringPresentation({
    temporalInspection,
    active: positionAuthoringActive,
    available: positionAuthoringAvailable,
    holdAvailable: positionHoldAvailable,
    status,
  });
  const transformControlsDisabled = Boolean(layer?.locked || temporalInspection);
  const baseTransformControlsDisabled = Boolean(
    layer?.locked ||
      (layer?.source.kind === 'animation' || supportedLayerMotion
        ? !animationBaseTransformEditable
        : temporalInspection),
  );
  const positionControlsDisabled = Boolean(
    layer?.locked ||
      (layer?.source.kind === 'animation' || supportedLayerMotion
        ? !animationBaseTransformEditable
        : temporalInspection && !positionAuthoringActive),
  );

  const propertyStatus = (label: string, property: ImageTransformProperty, disabled: boolean) => {
    const state = directNumericEditing ? controller.propertyAnimationStates?.[property] : undefined;
    if (!state || (state === 'static' && !supportedLayerMotion && property !== 'position')) return null;
    const target = disabled || controller.editingSuspended ? '只读'
      : property === 'position' && positionAuthoringActive ? '编辑位置关键帧'
      : supportedLayerMotion && layerMotionAutoKey ? '自动记录关键帧' : '修改基础值';
    const descriptions = {
      static: '静态值',
      evaluated: '动画求值',
      key: '当前有键',
      draft: '位置草稿',
    };
    const description = label + ' · ' + descriptions[state] + ' · ' + target;
    const Icon = state === 'draft' ? Pencil : Diamond;
    return (
      <span className="image-property-animation-status" data-animation-state={state} role="img" aria-label={description} title={description}>
        <DecorativeIcon icon={Icon} size={12} fill={state === 'key' ? 'currentColor' : 'none'} />
      </span>
    );
  };
  const propertyReset = {
    x: PROJECT_WIDTH / 2,
    y: PROJECT_HEIGHT / 2,
    scale: 100,
    rotationDeg: 0,
    opacity: 100,
  };
  const numericField = (key: keyof LayerTransformDraft, label: string, scrubLabel: string, value: string,
    step: number, disabled: boolean, testId?: string, min?: number, max?: number) => {
    const editable = !disabled && !isBackgroundLayer && !controller.editingSuspended;
    const position = key === 'x' || key === 'y';
    const hasLocalSpace = Boolean(layer?.parentLayerId || layer?.parentSpaceOffset || layer?.parentKeys?.length);
    const positionSpace = position
      ? [editorProjectStore.getProjectInstanceId(), shotStore.getCurrentShotId(),
        layer?.cameraSpace ?? 'world', hasLocalSpace ? layer?.id : null,
        layer?.parentLayerId, layer?.parentAttachment, layer?.parentSpaceOffset, layer?.parentKeys]
      : null;
    const showPropertyMenu = directNumericEditing && editable;
    const preciseValue = controller.numericScrubStartValue?.(key);
    const directPreciseValue = directNumericEditing && key !== 'opacity' ? preciseValue : undefined;
    const editValue = directPreciseValue === undefined ? value : String(directPreciseValue);
    const idleValue = key !== 'opacity' && (directPreciseValue !== undefined || controller.preciseTransformDraft)
      && editValue.trim() && Number.isFinite(Number(editValue)) ? String(Number(Number(editValue).toFixed(2))) : undefined;
    return <NumericField label={label} scrubLabel={scrubLabel} value={editValue} step={step}
      idleDisplayValue={idleValue}
      min={min} max={max} disabled={disabled || isBackgroundLayer || controller.editingSuspended} scope={controller.numericScope ?? ''} testId={testId}
      wrapScrubControl={showPropertyMenu ? control => (
        <InspectorPropertyMenu scope={controller.numericScope ?? ''} clipboardKey={JSON.stringify([key, positionSpace])}
          resetValue={position && hasLocalSpace ? undefined : propertyReset[key]} min={min} max={max}
          isCurrent={() => controller.isCurrentNumericTarget?.() === true}
          read={() => controller.numericScrubStartValue?.(key)}
          commit={next => controller.commitNumeric?.(key, next)}>
          {control}
        </InspectorPropertyMenu>
      ) : undefined}
      committedValue={directPreciseValue !== undefined ? editValue : controller.numericCommittedValue?.(key)}
      scrubStartValue={preciseValue}
      onTextChange={directNumericEditing ? undefined : text => key === 'scale' ? updateScalePercentDraft(text) : updateDraft(key, text)}
      onPreview={value => controller.previewNumeric?.(key, value)}
      onCommit={value => controller.commitNumeric?.(key, value)} onCancel={controller.cancelNumeric} />;
  };

  const resetButton = layer && showResetTransform ? (
    <button
      className="layer-transform-action layer-transform-secondary-action layer-transform-reset-action"
      data-testid="layer-transform-reset"
      disabled={
        transformControlsDisabled ||
        isBackgroundLayer ||
        (layer?.source.kind === 'animation' && !animationBaseTransformEditable)
      }
      onClick={resetTransform}
      type="button"
    >
      {compact ? (
        <span className="ui-icon-label">
          <DecorativeIcon icon={RotateCcw} size={16} />
          <span>重置变换</span>
        </span>
      ) : (
        '重置变换'
      )}
    </button>
  ) : null;

  const flipButton = layer ? (
    <button
      aria-pressed={compact ? layer.flipX : undefined}
      className="layer-transform-action layer-transform-secondary-action layer-transform-toggle-action"
      disabled={
        transformControlsDisabled ||
        (layer?.source.kind === 'animation' && !animationBaseTransformEditable)
      }
      onClick={toggleFlip}
      type="button"
    >
      {compact ? (
        <span className="ui-icon-label">
          <DecorativeIcon icon={FlipHorizontal2} size={16} />
          <span>{layer.flipX ? '取消水平翻转' : '水平翻转'}</span>
        </span>
      ) : (
        layer.flipX ? '取消水平翻转' : '水平翻转'
      )}
    </button>
  ) : null;

  const lockControl = layer && showLockControl ? (
    <label className="layer-lock-control">
      <input
        checked={layer.locked}
        onChange={(event) => {
          const shouldLock = event.target.checked;
          if (temporalInspection) {
            setStatus(TEMPORAL_TRANSFORM_STATUS);
            return;
          }
          if (
            shouldLock &&
            !canRunTransformAction(commitPendingDraft('action'))
          ) {
            return;
          }
          try {
            runLayerTransformMutation(
              () => timelineUiStore.getSnapshot().currentTimeMs,
              () => setStatus(TEMPORAL_TRANSFORM_STATUS),
              () => {
                layerStore.setLocked(layer.id, shouldLock);
              },
            );
          } catch (error) {
            setStatus(
              error instanceof Error
                ? error.message
                : '锁定状态更新失败。',
            );
          }
        }}
        disabled={temporalInspection}
        type="checkbox"
      />
      锁定图层
    </label>
  ) : null;

  const applyButton = layer && !positionAuthoringActive ? (
    <button
      className="layer-transform-action layer-transform-primary-action layer-transform-submit-action"
      disabled={baseTransformControlsDisabled}
      type="submit"
    >
      {compact ? (
        <span className="ui-icon-label">
          <DecorativeIcon icon={Check} size={16} />
          <span>应用变换</span>
        </span>
      ) : (
        '应用变换'
      )}
    </button>
  ) : null;

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    commitPendingDraft('submit');
  };

  const autoKeyControl =
    layer && supportedLayerMotion ? (
      <div
        className="layer-motion-autokey-row"
        data-testid="layer-motion-controls"
      >
        <Button
          aria-pressed={layerMotionAutoKey}
          data-testid="layer-motion-auto-key"
          disabled={layer.locked || controller.editingSuspended}
          onClick={() => timelineUiStore.setLayerMotionAutoKey(!layerMotionAutoKey)}
          title={
            layerMotionAutoKey
              ? '修改变换时记录当前时间关键帧'
              : '修改基础变换，不新增关键帧'
          }
          type="button"
          variant={layerMotionAutoKey ? 'primary' : 'secondary'}
        >
          <DecorativeIcon icon={Plus} size={16} />
          自动关键帧
        </Button>
      </div>
    ) : null;

  return (
    <section
      className="layer-transform-panel"
      data-background-protected={String(isBackgroundLayer)}
      data-compact={String(compact)}
      data-temporal-inspection={String(temporalInspection)}
      data-selected-layer-id={selectedLayerId ?? ''}
      data-testid="layer-transform-panel"
    >
      <div className="layer-transform-panel-heading">
        <p className="eyebrow">图层变换</p>
        <h3>图层变换</h3>
      </div>
      {layer ? (
        <form onSubmit={submit} ref={formRef}>
          {!compact ? <strong>{layer.name}</strong> : null}
          {compact ? (
            <>
              <div
                className="layer-transform-control-row layer-transform-position-row"
                data-testid="layer-transform-position"
              >
                <span className="layer-transform-control-label">位置</span>
                {numericField('x', 'X（中心）', 'X', draft.x, 1, positionControlsDisabled, 'layer-transform-x')}
                {numericField('y', 'Y（中心）', 'Y', draft.y, 1, positionControlsDisabled, 'layer-transform-y')}
                {propertyStatus('位置', 'position', positionControlsDisabled)}
              </div>
              <div
                className="position-authoring-entry"
                data-authoring-active={String(positionAuthoringActive)}
                data-testid="position-authoring-entry"
              >
                {positionPresentation.guidanceVisible ? (
                  <p
                    className="position-authoring-guidance"
                    data-testid="position-authoring-guidance"
                  >
                    {POSITION_AUTHORING_GUIDANCE}
                  </p>
                ) : positionPresentation.primaryVisible ? (
                  <Button
                    className="position-authoring-primary"
                    data-testid="position-authoring-start"
                    onClick={startPositionAuthoring}
                    variant="primary"
                  >
                    我要调整位置
                  </Button>
                ) : null}
                {positionPresentation.holdVisible ? (
                  <Button
                    className="position-authoring-hold"
                    data-testid="position-authoring-hold"
                    onClick={createPositionHold}
                    variant="secondary"
                  >
                    保持不动到这里
                  </Button>
                ) : null}
              </div>
              <div className="inspector-transform-scale-rotation">
                <div
                  className="layer-transform-control-row layer-transform-stepper-row"
                  data-testid="layer-transform-scale"
                >
                  <span className="layer-transform-control-label">缩放</span>
                  {numericField('scale', '缩放百分比', '%', scalePercentDraft, 1, baseTransformControlsDisabled,
                    undefined, LAYER_MIN_SCALE * 100, LAYER_MAX_SCALE * 100)}
                  {propertyStatus('缩放', 'scale', baseTransformControlsDisabled)}
                </div>
                <div className="layer-transform-control-row layer-transform-stepper-row" data-testid="layer-transform-rotation">
                  <span className="layer-transform-control-label">旋转</span>
                  {numericField('rotationDeg', '旋转角度', '°', draft.rotationDeg, 1, baseTransformControlsDisabled)}
                  {propertyStatus('旋转', 'rotation', baseTransformControlsDisabled)}
                </div>
              </div>
              <div className="layer-transform-action-row inspector-transform-tools">
                {flipButton}
                {resetButton}
                {autoKeyControl}
                {keyControls}
                {(!directNumericEditing || positionAuthoringActive) && applyButton}
              </div>
            </>
          ) : (
            <>
              {autoKeyControl}
              {(
                [
                  ['x', 'X（中心）'],
                  ['y', 'Y（中心）'],
                ] as const
              ).map(([key, label]) => (
                <label key={key}>
                  {label}
                  <input
                    disabled={positionControlsDisabled}
                    inputMode="decimal"
                    onChange={(event) =>
                      updateDraft(key, event.target.value)
                    }
                  value={draft[key]}
                />
              </label>
              ))}
              <div
                className="position-authoring-entry"
                data-authoring-active={String(positionAuthoringActive)}
                data-testid="position-authoring-entry"
              >
                {positionPresentation.guidanceVisible ? (
                  <p
                    className="position-authoring-guidance"
                    data-testid="position-authoring-guidance"
                  >
                    {POSITION_AUTHORING_GUIDANCE}
                  </p>
                ) : positionPresentation.primaryVisible ? (
                  <Button
                    className="position-authoring-primary"
                    data-testid="position-authoring-start"
                    onClick={startPositionAuthoring}
                    variant="primary"
                  >
                    我要调整位置
                  </Button>
                ) : null}
                {positionPresentation.holdVisible ? (
                  <Button
                    className="position-authoring-hold"
                    data-testid="position-authoring-hold"
                    onClick={createPositionHold}
                    variant="secondary"
                  >
                    保持不动到这里
                  </Button>
                ) : null}
              </div>
              {(
                [
                  ['scale', '等比缩放'],
                  ['rotationDeg', '旋转（°）'],
                  ['opacity', '不透明度'],
                ] as const
              ).map(([key, label]) => (
                <label key={key}>
                  {label}
                  <input
                    disabled={
                      key === 'opacity'
                        ? transformControlsDisabled
                        : baseTransformControlsDisabled
                    }
                    inputMode="decimal"
                    onChange={(event) =>
                      updateDraft(key, event.target.value)
                    }
                    value={draft[key]}
                  />
                </label>
              ))}
              {resetButton}
              {flipButton}
              {lockControl}
              {applyButton}
            </>
          )}
        </form>
      ) : (
        <p>
          {compact ? '请在画布中选择一个对象。' : '未选择普通图层。'}
        </p>
      )}
      {(layer || !compact) && !(compact && layer && !isBackgroundLayer && !layer.locked) &&
      !(layer?.source.kind === 'animation' && !layer.locked) && !(isBackgroundLayer && !layer?.locked) ? (
        temporalInspection ? null : (
          <p data-testid="layer-transform-guidance">
            {isBackgroundLayer
              ? '背景已锁定。'
              : layer?.locked
                ? '请先解锁图层，再修改变换。'
                : layer
                  ? 'X/Y 表示视觉中心，缩放保持等比。'
                  : '请在画布中选择图层以编辑变换。'}
          </p>
        )
      ) : null}
      <output aria-live="polite" data-testid="layer-transform-status">
        {positionPresentation.status}
      </output>
    </section>
  );
}

function LayerTransformPanelWithController(
  props: LayerTransformPanelProps,
): React.JSX.Element {
  const controller = useLayerTransformController({
    backgroundLayerSelected: props.backgroundLayerSelected,
    compact: props.compact,
    commitBoundaryRef: props.commitBoundaryRef,
  });
  return (
    <LayerTransformPanelView
      compact={props.compact}
      controller={controller}
      directNumericEditing={props.directNumericEditing}
      keyControls={props.keyControls}
      showLockControl={props.showLockControl}
      showResetTransform={props.showResetTransform}
    />
  );
}

function LayerTransformPanelSelection(
  props: LayerTransformPanelProps = {},
): React.JSX.Element {
  const structuredPath = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedStructuredNodePath, selectionStore.getSelectedStructuredNodePath);
  const structuredScope = useSyncExternalStore(selectionStore.subscribe, selectionStore.getStructuredEditScope, selectionStore.getStructuredEditScope);
  if (structuredScope && structuredPath?.length) return <FlaGraphicChildTransform />;
  if (props.controller) {
    return (
      <LayerTransformPanelView
        compact={props.compact}
        controller={props.controller}
        directNumericEditing={props.directNumericEditing}
        keyControls={props.keyControls}
        showLockControl={props.showLockControl}
        showResetTransform={props.showResetTransform}
      />
    );
  }
  return <LayerTransformPanelWithController {...props} />;
}

export function LayerTransformPanel(props: LayerTransformPanelProps = {}): React.JSX.Element {
  return <LayerTransformPanelSelection {...props} />;
}
