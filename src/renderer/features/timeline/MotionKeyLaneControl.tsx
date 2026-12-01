import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, Lock, MoreHorizontal, Trash2 } from 'lucide-react';
import {
  frameTimeMs,
  isValidFrameTime,
  lastValidFrameTime,
  TIMELINE_FPS,
  type AnimationInterpolation,
  type Layer,
  type Shot,
} from '../../../domain';
import {
  editorProjectStore,
  type EditorProjectSnapshot,
} from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { IconButton } from '../../ui';
import { formatTimecode } from './timeGeometry';
import { timelineUiStore } from './timelineUiStore';
import {
  previewCharacterMotionKeyGroupShift,
  resolveNearestCharacterMotionKey,
} from './characterMotionKeyGesture';

export interface MotionKeyDragPreview {
  readonly rowId: string;
  readonly anchorTimeMs: number;
  readonly previewTimesByOrigin: ReadonlyMap<number, number>;
  /**
   * #1506 F7: when the row displays projected SOURCE keys, the preview carries
   * the exact source-frame delta and source identities; the Shot times above are
   * display projections only.
   */
  readonly sourceDeltaFrames?: number;
  readonly sourceAnchorFrameTimeMs?: number;
  /** Origin Shot projection -> exact SOURCE frame time for each dragged key. */
  readonly sourceFrameTimesByOrigin?: ReadonlyMap<number, number>;
}

/** #1506 F7: replaces the Shot-frame drag math for a projected source-key row. */
export interface MotionKeyDragStrategy {
  preview(input: {
    fromTimesMs: readonly number[];
    anchorTimeMs: number;
    unselectedTimesMs: readonly number[];
    deltaPx: number;
    pixelsPerMs: number;
    durationMs: number;
  }): {
    deltaFrames: number;
    anchorPreviewTimeMs: number;
    previewTimesByOrigin: ReadonlyMap<number, number>;
    sourceDeltaFrames?: number;
    sourceAnchorFrameTimeMs?: number;
  };
  /**
   * #1507 G1: the full source identity behind the projected markers. It is
   * captured once when the gesture starts so a re-render (or a project change)
   * can never re-claim the gesture for a different copy/event.
   */
  captureIdentity?(input: {
    fromTimesMs: readonly number[];
    anchorTimeMs: number;
    unselectedTimesMs: readonly number[];
  }): MotionKeyDragSourceIdentity | null;
}

/** #1507 G1: complete, persisted source identity behind a projected drag. */
export interface MotionKeyDragSourceIdentity {
  readonly shotId: string;
  readonly layerId: string;
  readonly partId: string;
  readonly eventId: string;
  readonly eventStartMs: number;
  readonly eventEndMs: number;
  readonly actionId: string;
  readonly loopIndex: number;
  /**
   * #1508 H1: the effective source mapping frozen at pointer-down together with
   * the event's Shot range. Changes to either can invalidate the captured
   * source-key gesture.
   */
  readonly mapping: {
    readonly sourceStartMs: number;
    readonly sourceEndMs: number;
    readonly playbackRate: number;
    readonly loop: boolean;
  };
  /** Origin Shot projection -> exact persisted source frame time. */
  readonly sourceFrameTimesByOrigin: ReadonlyMap<number, number>;
}

export interface MotionKeyRetimeDetail {
  readonly sourceDeltaFrames?: number;
  readonly anchorSourceFrameTimeMs?: number;
  /** #1507 G1: identity captured when the gesture started. */
  readonly sourceIdentity?: MotionKeyDragSourceIdentity;
}

/**
 * #1491: light lock coverage bar on a Bone track row. The interval is the exact
 * Shot-time range in which the formal end-effector solver rotates that Bone;
 * rows/keys outside it must never be marked as locked.
 */
export interface MotionKeyLockSegment {
  readonly startMs: number;
  readonly endMs: number;
  readonly label: string;
}

interface KeyDragSession {
  pointerId: number;
  startX: number;
  rowId: string;
  fromTimesMs: number[];
  unselectedTimesMs: number[];
  anchorTimeMs: number;
  deltaFrames: number;
  anchorPreviewTimeMs: number;
  previewTimesByOrigin: Map<number, number>;
  moved: boolean;
  /** Formal context captured at pointer-down; a later render cannot re-claim it. */
  snapshot: EditorProjectSnapshot | null;
  instanceId: number | null;
  isContextCurrent: () => boolean;
  /** #1506 F7: exact source-frame delta for projected source-key rows. */
  sourceDeltaFrames?: number;
  sourceAnchorFrameTimeMs?: number;
  /** #1507 G1: exact source identity captured at pointer-down. */
  sourceIdentity?: MotionKeyDragSourceIdentity;
}

type TouchKeySession =
  | {
      kind: 'drag';
      pointerId: number;
      rowId: string;
      ownerTimeMs: number;
      drag: KeyDragSession;
    }
  | {
      kind: 'tap';
      pointerId: number;
      rowId: string;
      ownerTimeMs: number;
      shiftKey: boolean;
    }
  | {
      kind: 'blocked-base';
      pointerId: number;
      rowId: string;
      ownerTimeMs: number;
      startX: number;
    };

export interface MotionKeyToolbarProps {
  ariaLabel?: string;
  toolbarTestId: string;
  testIdPrefix: string;
  toolbarHost: HTMLElement | null;
  visible: boolean;
  previousKeyTime: number | undefined;
  followingKeyTime: number | undefined;
  selectedCount: number;
  singleSelectedKeyTime: number | null;
  canCopy: boolean;
  canPaste: boolean;
  canDelete: boolean;
  hasOutgoingInterval: boolean;
  selectedEasing: AnimationInterpolation | null;
  onSeekKey: (timeMs: number) => void;
  onCopyPose: () => void;
  onPastePose: () => void;
  onDeleteKey: () => void;
  onSetEasing: (easing: AnimationInterpolation) => void;
}

export interface MotionKeyTrackStripProps {
  rowId: string;
  label: string;
  timesMs: readonly number[];
  selectedTimesMs: readonly number[];
  currentTimeMs: number;
  pixelsPerMs: number;
  durationMs: number;
  trackWidth: number;
  editable: boolean;
  protectedCue: boolean;
  dragPreview: MotionKeyDragPreview | null;
  /** Optional formal-solve lock coverage bars (#1491); display-only. */
  lockSegments?: readonly MotionKeyLockSegment[];
  staleErrorMessage?: string;
  isContextCurrent: (
    requiredTimesMs: readonly number[],
    sourceIdentity?: MotionKeyDragSourceIdentity,
    snapshot?: EditorProjectSnapshot | null,
    instanceId?: number | null,
  ) => boolean;
  /** #1506 F7: source-aware drag math when markers are Shot projections. */
  dragStrategy?: MotionKeyDragStrategy;
  markerAriaLabel?: (timeMs: number) => string;
  markerDataAttributes?: (timeMs: number) => Record<string, string | undefined>;
  onPointerDownKeyArea?: () => void;
  onActivateKey: (timeMs: number, shiftKey: boolean) => void;
  onBlockedBaseDrag: () => void;
  onDragPreview: (preview: MotionKeyDragPreview | null) => void;
  onCommitRetime: (
    fromTimesMs: readonly number[],
    deltaFrames: number,
    anchorTimeMs: number,
    detail?: MotionKeyRetimeDetail,
  ) => void;
  onError: (message: string) => void;
}

export interface MotionKeyLaneControlProps {
  scopeKey: string;
  label: string;
  laneClassName?: string;
  laneTestId: string;
  toolbarTestId: string;
  testIdPrefix: string;
  snapshot: EditorProjectSnapshot;
  instanceId: number | null;
  shot: Shot;
  layer: Layer;
  timesMs: readonly number[];
  pixelsPerMs: number;
  currentTimeMs: number;
  trackWidth: number;
  toolbarHost?: HTMLElement | null;
  productPreviewOpen?: boolean;
  playbackActive?: boolean;
  authoringSuspended?: boolean;
  hasClipboard: boolean;
  hasOutgoingInterval: (timeMs: number) => boolean;
  readEasing: (timeMs: number) => AnimationInterpolation | null;
  onRetimeKeys: (
    fromTimesMs: readonly number[],
    deltaFrames: number,
  ) => readonly number[];
  onCopyPose: (timeMs: number) => void;
  onPastePose: (targetTimeMs: number) => void;
  onDeleteKey: (timeMs: number) => void;
  onSetEasing: (timeMs: number, easing: AnimationInterpolation) => void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败。';
}

function prepareKeyDragSession(input: {
  pointerId: number;
  startX: number;
  rowId: string;
  anchorTimeMs: number;
  selectedTimes: readonly number[];
  allTimesMs: readonly number[];
  isContextCurrent: (
    requiredTimesMs: readonly number[],
    sourceIdentity?: MotionKeyDragSourceIdentity,
    snapshot?: EditorProjectSnapshot | null,
    instanceId?: number | null,
  ) => boolean;
  dragStrategy?: MotionKeyDragStrategy;
}):
  | { kind: 'blocked-base'; pointerId: number; startX: number; ownerTimeMs: number }
  | { kind: 'drag'; session: KeyDragSession }
  | { kind: 'stale' }
  | { kind: 'ignore' } {
  const dragGroup = input.selectedTimes.includes(input.anchorTimeMs)
    ? [...input.selectedTimes]
    : [input.anchorTimeMs];
  if (dragGroup.length > 1 && dragGroup.includes(0)) {
    return {
      kind: 'blocked-base',
      pointerId: input.pointerId,
      startX: input.startX,
      ownerTimeMs: input.anchorTimeMs,
    };
  }
  if (input.anchorTimeMs === 0) {
    return { kind: 'ignore' };
  }
  const unselectedTimesMs = input.allTimesMs.filter(
    (candidate) => !dragGroup.includes(candidate),
  );
  // #1507 G1: freeze the real source identity before the gesture starts.
  const sourceIdentity = input.dragStrategy?.captureIdentity?.({
    fromTimesMs: dragGroup,
    anchorTimeMs: input.anchorTimeMs,
    unselectedTimesMs,
  }) ?? undefined;
  const snapshot = editorProjectStore.getSnapshot();
  const instanceId = editorProjectStore.getProjectInstanceId();
  const isContextCurrent = () => input.isContextCurrent(dragGroup, sourceIdentity, snapshot, instanceId);
  if (
    !dragGroup.every((timeMs) => input.allTimesMs.includes(timeMs)) ||
    !isContextCurrent()
  ) {
    return { kind: 'stale' };
  }
  return {
    kind: 'drag',
    session: {
      pointerId: input.pointerId,
      startX: input.startX,
      rowId: input.rowId,
      fromTimesMs: dragGroup,
      unselectedTimesMs,
      anchorTimeMs: input.anchorTimeMs,
      deltaFrames: 0,
      anchorPreviewTimeMs: input.anchorTimeMs,
      previewTimesByOrigin: new Map(
        dragGroup.map((candidate) => [candidate, candidate]),
      ),
      moved: false,
      snapshot,
      instanceId,
      isContextCurrent,
      ...(sourceIdentity ? { sourceIdentity } : {}),
    },
  };
}

function stepKeyDragSession(
  drag: KeyDragSession,
  clientX: number,
  pixelsPerMs: number,
  durationMs: number,
  dragStrategy?: MotionKeyDragStrategy,
): MotionKeyDragPreview | null {
  const deltaPx = clientX - drag.startX;
  if (!drag.moved && Math.abs(deltaPx) < 3) return null;
  drag.moved = true;
  const preview = dragStrategy
    ? dragStrategy.preview({
        fromTimesMs: drag.fromTimesMs,
        anchorTimeMs: drag.anchorTimeMs,
        unselectedTimesMs: drag.unselectedTimesMs,
        deltaPx,
        pixelsPerMs,
        durationMs,
      })
    : previewCharacterMotionKeyGroupShift({
        fromTimesMs: drag.fromTimesMs,
        anchorTimeMs: drag.anchorTimeMs,
        unselectedTimesMs: drag.unselectedTimesMs,
        deltaPx,
        pixelsPerMs,
        durationMs,
      });
  drag.deltaFrames = preview.deltaFrames;
  drag.anchorPreviewTimeMs = preview.anchorPreviewTimeMs;
  drag.previewTimesByOrigin = new Map(preview.previewTimesByOrigin);
  drag.sourceDeltaFrames = preview.sourceDeltaFrames;
  drag.sourceAnchorFrameTimeMs = preview.sourceAnchorFrameTimeMs;
  return {
    rowId: drag.rowId,
    anchorTimeMs: drag.anchorTimeMs,
    previewTimesByOrigin: preview.previewTimesByOrigin,
    ...(preview.sourceDeltaFrames !== undefined
      ? {
          sourceDeltaFrames: preview.sourceDeltaFrames,
          sourceAnchorFrameTimeMs: preview.sourceAnchorFrameTimeMs,
        }
      : {}),
  };
}

interface MotionKeyMarkerProps {
  rowId: string;
  allTimesMs: readonly number[];
  current: boolean;
  dragPreviewTimeMs: number | null;
  durationMs: number;
  editable: boolean;
  ariaLabel: string;
  dataAttributes?: Record<string, string | undefined>;
  pixelsPerMs: number;
  protectedCue: boolean;
  selected: boolean;
  selectedTimesMs: readonly number[];
  showDragBubble: boolean;
  staleErrorMessage: string;
  timeMs: number;
  isContextCurrent: (
    requiredTimesMs: readonly number[],
    sourceIdentity?: MotionKeyDragSourceIdentity,
    snapshot?: EditorProjectSnapshot | null,
    instanceId?: number | null,
  ) => boolean;
  dragStrategy?: MotionKeyDragStrategy;
  onPointerDownKeyArea?: () => void;
  onActivate: (timeMs: number, shiftKey: boolean) => void;
  onBlockedBaseDrag: () => void;
  onCommitDrag: (drag: KeyDragSession) => void;
  onDragPreview: (preview: MotionKeyDragPreview | null) => void;
  onError: (message: string) => void;
}

function MotionKeyMarker({
  rowId,
  allTimesMs,
  current,
  dragPreviewTimeMs,
  durationMs,
  editable,
  ariaLabel,
  dataAttributes,
  pixelsPerMs,
  protectedCue,
  selected,
  selectedTimesMs,
  showDragBubble,
  staleErrorMessage,
  timeMs,
  isContextCurrent,
  dragStrategy,
  onPointerDownKeyArea,
  onActivate,
  onBlockedBaseDrag,
  onCommitDrag,
  onDragPreview,
  onError,
}: MotionKeyMarkerProps): React.JSX.Element {
  const dragRef = useRef<KeyDragSession | null>(null);
  const blockedBaseRef = useRef<{ pointerId: number; startX: number } | null>(null);
  const dragListenersRef = useRef<AbortController | null>(null);
  const suppressClickRef = useRef(false);
  /**
   * #1507 G1: pointer id whose gesture was cancelled because its source context
   * changed. A late pointer-up from that gesture must never be re-claimed by the
   * new render (no commit, no activation click).
   */
  const canceledDragPointerRef = useRef<number | null>(null);
  const displayTime = dragPreviewTimeMs ?? timeMs;

  const stopListening = (): void => {
    dragListenersRef.current?.abort();
    dragListenersRef.current = null;
  };

  const cancelDrag = (source: 'user' | 'stale-context' = 'user'): void => {
    stopListening();
    blockedBaseRef.current = null;
    if (!dragRef.current) return;
    if (source === 'stale-context') canceledDragPointerRef.current = dragRef.current.pointerId;
    dragRef.current = null;
    onDragPreview(null);
  };

  const listenWhileDragging = (): void => {
    const controller = new AbortController();
    dragListenersRef.current = controller;
    window.addEventListener('blur', () => cancelDrag(), { signal: controller.signal });
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') cancelDrag();
    }, { signal: controller.signal });
  };

  useLayoutEffect(() => stopListening, []);

  useEffect(() => {
    const drag = dragRef.current;
    if (!editable || (drag && !drag.isContextCurrent())) {
      cancelDrag(drag ? 'stale-context' : 'user');
    }
  }, [allTimesMs, editable, isContextCurrent, rowId]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    if (event.button !== 0 || event.pointerType === 'touch' || dragRef.current || blockedBaseRef.current) return;
    // A fresh press supersedes any cancelled gesture that shared this pointer id.
    canceledDragPointerRef.current = null;
    onPointerDownKeyArea?.();
    if (event.shiftKey || !editable) return;
    const prepared = prepareKeyDragSession({
      pointerId: event.pointerId,
      startX: event.clientX,
      rowId,
      anchorTimeMs: timeMs,
      selectedTimes: selected ? selectedTimesMs : [],
      allTimesMs,
      isContextCurrent,
      ...(dragStrategy ? { dragStrategy } : {}),
    });
    if (prepared.kind === 'stale') {
      onError(staleErrorMessage);
      return;
    }
    if (prepared.kind === 'ignore') return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    listenWhileDragging();
    if (prepared.kind === 'blocked-base') {
      blockedBaseRef.current = { pointerId: event.pointerId, startX: event.clientX };
      return;
    }
    dragRef.current = prepared.session;
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    const blocked = blockedBaseRef.current;
    if (blocked && blocked.pointerId === event.pointerId) {
      if (Math.abs(event.clientX - blocked.startX) >= 3) {
        blockedBaseRef.current = null;
        stopListening();
        suppressClickRef.current = true;
        onBlockedBaseDrag();
      }
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (!drag.isContextCurrent()) {
      cancelDrag('stale-context');
      return;
    }
    const nextPreview = stepKeyDragSession(
      drag,
      event.clientX,
      pixelsPerMs,
      durationMs,
      dragStrategy,
    );
    if (nextPreview) onDragPreview(nextPreview);
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    // A gesture whose source context changed was already cancelled; its late
    // pointer-up (and the click it would synthesize) belongs to that old gesture,
    // never to the newly rendered markers.
    if (canceledDragPointerRef.current === event.pointerId) {
      canceledDragPointerRef.current = null;
      stopListening();
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
      return;
    }
    const blocked = blockedBaseRef.current;
    if (blocked && blocked.pointerId === event.pointerId) {
      blockedBaseRef.current = null;
      stopListening();
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      return;
    }
    if (suppressClickRef.current) {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    stopListening();
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    onDragPreview(null);
    if (!drag.moved && drag.isContextCurrent()) return;
    suppressClickRef.current = true;
    window.setTimeout(() => {
      suppressClickRef.current = false;
    }, 0);
    onCommitDrag(drag);
  };

  const handleCancel = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    canceledDragPointerRef.current = null;
    if (suppressClickRef.current) {
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }
    if (dragRef.current?.pointerId === event.pointerId ||
        blockedBaseRef.current?.pointerId === event.pointerId) cancelDrag();
  };

  return (
    <>
      <button
        type="button"
        {...dataAttributes}
        data-time-ms={timeMs}
        data-selected={selected ? 'true' : 'false'}
        data-current={current ? 'true' : 'false'}
        data-dragging={dragPreviewTimeMs === null ? 'false' : 'true'}
        data-protected={protectedCue ? 'true' : undefined}
        aria-label={ariaLabel}
        aria-pressed={selected}
        aria-current={current ? 'true' : undefined}
        style={{ left: displayTime * pixelsPerMs }}
        title={`${formatTimecode(timeMs)}${timeMs === 0 ? ' · 基础姿势' : ''} · Shift 多选`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handleCancel}
        onLostPointerCapture={handleCancel}
        onDoubleClick={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          if (suppressClickRef.current && event.detail !== 0) {
            suppressClickRef.current = false;
            return;
          }
          onActivate(timeMs, event.shiftKey);
        }}
      >
        ◆
      </button>
      {showDragBubble && dragPreviewTimeMs !== null ? (
        <span
          aria-hidden="true"
          className="character-motion-key-time-bubble"
          style={{ left: displayTime * pixelsPerMs }}
        >
          {formatTimecode(dragPreviewTimeMs)}
        </span>
      ) : null}
    </>
  );
}

/** Shared Composite Key action toolbar portal (Prev/Next, Multi-select count, Copy/Paste/Delete/Easing). */
export function MotionKeyToolbar({
  ariaLabel = '动作关键帧操作',
  toolbarTestId,
  testIdPrefix,
  toolbarHost,
  visible,
  previousKeyTime,
  followingKeyTime,
  selectedCount,
  canCopy,
  canPaste,
  canDelete,
  hasOutgoingInterval,
  selectedEasing,
  onSeekKey,
  onCopyPose,
  onPastePose,
  onDeleteKey,
  onSetEasing,
}: MotionKeyToolbarProps): React.JSX.Element | null {
  const [actionsOpen, setActionsOpen] = useState(false);
  const [actionsPosition, setActionsPosition] = useState<{ top: number; left: number } | null>(null);
  const actionsRef = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    if (!visible) setActionsOpen(false);
  }, [visible]);

  useLayoutEffect(() => {
    if (!actionsOpen) {
      setActionsPosition(null);
      return;
    }
    const details = actionsRef.current;
    const summary = details?.querySelector<HTMLElement>('.character-motion-key-overflow-trigger');
    const panel = details?.querySelector<HTMLElement>('.character-motion-key-overflow-content');
    if (!details || !summary || !panel) return;
    const positionPanel = (): void => {
      const anchor = summary.getBoundingClientRect();
      const panelWidth = Math.max(panel.getBoundingClientRect().width, panel.scrollWidth, 140);
      const panelHeight = Math.max(panel.getBoundingClientRect().height, panel.scrollHeight, 44);
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const left = Math.max(8, Math.min(anchor.right - panelWidth, viewportWidth - panelWidth - 8));
      const preferBelow =
        anchor.bottom + 4 + panelHeight <= viewportHeight - 8 || anchor.top < panelHeight + 12;
      const top = preferBelow
        ? Math.max(8, Math.min(anchor.bottom + 4, viewportHeight - panelHeight - 8))
        : Math.max(8, anchor.top - panelHeight - 4);
      setActionsPosition((current) =>
        current && current.top === top && current.left === left ? current : { top, left },
      );
    };
    positionPanel();
    const frame = window.requestAnimationFrame?.(positionPanel);
    window.addEventListener('resize', positionPanel);
    window.addEventListener('scroll', positionPanel, true);
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame?.(frame);
      window.removeEventListener('resize', positionPanel);
      window.removeEventListener('scroll', positionPanel, true);
    };
  }, [actionsOpen, hasOutgoingInterval, selectedCount]);

  useEffect(() => {
    if (!actionsOpen) return;
    const closeOnPointerDown = (event: globalThis.PointerEvent): void => {
      if (event.target instanceof Node && actionsRef.current?.contains(event.target)) return;
      if (actionsRef.current) actionsRef.current.open = false;
      setActionsOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      if (actionsRef.current) actionsRef.current.open = false;
      setActionsOpen(false);
    };
    window.addEventListener('pointerdown', closeOnPointerDown, true);
    window.addEventListener('keydown', closeOnEscape, true);
    return () => {
      window.removeEventListener('pointerdown', closeOnPointerDown, true);
      window.removeEventListener('keydown', closeOnEscape, true);
    };
  }, [actionsOpen]);

  if (!toolbarHost || !visible) return null;

  return createPortal(
    <div
      aria-label={ariaLabel}
      className="character-motion-toolbar"
      data-testid={toolbarTestId}
      role="group"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <IconButton
        aria-label="上一个动作关键帧"
        className="character-motion-key-control"
        data-testid={`${testIdPrefix}-prev-key`}
        disabled={previousKeyTime === undefined}
        icon={<ChevronLeft aria-hidden="true" size={14} />}
        onClick={() => {
          if (previousKeyTime !== undefined) onSeekKey(previousKeyTime);
        }}
        title="上一个关键帧"
        variant="secondary"
      />
      <IconButton
        aria-label="下一个动作关键帧"
        className="character-motion-key-control"
        data-testid={`${testIdPrefix}-next-key`}
        disabled={followingKeyTime === undefined}
        icon={<ChevronRight aria-hidden="true" size={14} />}
        onClick={() => {
          if (followingKeyTime !== undefined) onSeekKey(followingKeyTime);
        }}
        title="下一个关键帧"
        variant="secondary"
      />
      {selectedCount >= 2 ? (
        <span
          aria-live="polite"
          className="character-motion-selection-count"
          data-testid={`${testIdPrefix}-selection-count`}
          role="status"
          title={`已选择 ${selectedCount} 个关键帧 · 拖动任意一个可整体移动`}
        >
          <span aria-hidden="true">◈</span>
          <span>已选 {selectedCount} 个关键帧</span>
        </span>
      ) : null}
      <details
        className="character-motion-key-overflow"
        data-testid={`${testIdPrefix}-key-actions`}
        onToggle={(event) => setActionsOpen(event.currentTarget.open)}
        ref={actionsRef}
      >
        <summary
          aria-label="更多动作关键帧操作"
          className="character-motion-key-overflow-trigger"
          title="更多关键帧操作"
        >
          <MoreHorizontal aria-hidden="true" size={16} />
        </summary>
        <div
          aria-label="动作关键帧编辑"
          className="character-motion-key-overflow-content"
          data-positioned={actionsPosition ? 'true' : 'false'}
          role="group"
          style={actionsPosition ?? undefined}
        >
          <button
            aria-label="复制姿势"
            className="character-motion-key-text-control"
            data-testid={`${testIdPrefix}-copy-pose`}
            disabled={!canCopy}
            onClick={onCopyPose}
            title="复制姿势"
            type="button"
          >
            复制姿势
          </button>
          <button
            aria-label="粘贴姿势"
            className="character-motion-key-text-control"
            data-testid={`${testIdPrefix}-paste-pose`}
            disabled={!canPaste}
            onClick={onPastePose}
            title="粘贴姿势"
            type="button"
          >
            粘贴姿势
          </button>
          <IconButton
            aria-label="删除动作关键帧"
            className="character-motion-key-control"
            data-testid={`${testIdPrefix}-delete-key`}
            disabled={!canDelete}
            icon={<Trash2 aria-hidden="true" size={13} />}
            onClick={onDeleteKey}
            title="删除关键帧"
            variant="secondary"
          />
          {hasOutgoingInterval ? (
            <select
              aria-label="到下个关键帧的补间"
              className="character-motion-key-easing"
              data-testid={`${testIdPrefix}-easing`}
              value={selectedEasing ?? ''}
              onChange={(event) =>
                onSetEasing(event.currentTarget.value as AnimationInterpolation)
              }
            >
              {selectedEasing === null ? (
                <option disabled value="">
                  混合补间
                </option>
              ) : null}
              <option value="linear">匀速</option>
              <option value="ease-in">缓入</option>
              <option value="ease-out">缓出</option>
              <option value="ease-in-out">平滑</option>
              <option value="step">保持</option>
            </select>
          ) : null}
        </div>
      </details>
    </div>,
    toolbarHost,
  );
}

/** Shared Composite Key track strip supporting compact mouse markers and ±22px Touch nearest-hit capture routing. */
export function MotionKeyTrackStrip({
  rowId,
  label,
  timesMs,
  selectedTimesMs,
  currentTimeMs,
  pixelsPerMs,
  durationMs,
  trackWidth,
  editable,
  protectedCue,
  dragPreview,
  lockSegments,
  staleErrorMessage = '动作关键帧或工程状态已变化，请重新选择后再操作。',
  isContextCurrent,
  dragStrategy,
  markerAriaLabel,
  markerDataAttributes,
  onPointerDownKeyArea,
  onActivateKey,
  onBlockedBaseDrag,
  onDragPreview,
  onCommitRetime,
  onError,
}: MotionKeyTrackStripProps): React.JSX.Element {
  const touchKeySessionRef = useRef<TouchKeySession | null>(null);
  const suppressTouchClickRef = useRef(false);

  useEffect(() => {
    touchKeySessionRef.current = null;
    suppressTouchClickRef.current = false;
  }, [rowId]);

  const commitDrag = (drag: KeyDragSession): void => {
    if (!drag.isContextCurrent() || !isContextCurrent(drag.fromTimesMs, drag.sourceIdentity, drag.snapshot, drag.instanceId)) {
      onError(staleErrorMessage);
      return;
    }
    if (drag.deltaFrames === 0) return;
    const anchorNext = drag.sourceAnchorFrameTimeMs
      ?? Math.max(
        0,
        Math.min(
          durationMs,
          frameTimeMs(
            Math.round((drag.anchorTimeMs * TIMELINE_FPS) / 1_000) + drag.deltaFrames,
          ),
        ),
      );
    onCommitRetime(
      drag.fromTimesMs,
      drag.deltaFrames,
      anchorNext,
      drag.sourceDeltaFrames !== undefined || drag.sourceIdentity !== undefined
        ? {
            ...(drag.sourceDeltaFrames !== undefined
              ? { sourceDeltaFrames: drag.sourceDeltaFrames }
              : {}),
            ...(drag.sourceAnchorFrameTimeMs !== undefined
              ? { anchorSourceFrameTimeMs: drag.sourceAnchorFrameTimeMs }
              : {}),
            ...(drag.sourceIdentity !== undefined
              ? { sourceIdentity: drag.sourceIdentity }
              : {}),
          }
        : undefined,
    );
  };

  useEffect(() => {
    const session = touchKeySessionRef.current;
    if (session?.kind === 'drag' && (!editable || !session.drag.isContextCurrent())) {
      touchKeySessionRef.current = null;
      suppressTouchClickRef.current = true;
      onDragPreview(null);
    }
  }, [editable, isContextCurrent, onDragPreview, rowId]);

  const spanStart = timesMs.length >= 2 ? timesMs[0]! : null;
  const spanEnd = timesMs.length >= 2 ? timesMs[timesMs.length - 1]! : null;
  const activePreview = dragPreview?.rowId === rowId ? dragPreview : null;

  return (
    <div
      className="timeline-lane-content character-motion-keys"
      style={{ width: `${trackWidth}px` }}
      onPointerDownCapture={(event) => {
        if (event.pointerType !== 'touch' || event.button !== 0) return;
        const nearestTime = resolveNearestCharacterMotionKey({
          pointerX: event.clientX,
          trackLeft: event.currentTarget.getBoundingClientRect().left,
          pixelsPerMs,
          timesMs,
        });
        if (nearestTime === null) return;
        event.stopPropagation();
        if (touchKeySessionRef.current) return;
        onPointerDownKeyArea?.();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        if (event.shiftKey || !editable) {
          touchKeySessionRef.current = {
            kind: 'tap',
            pointerId: event.pointerId,
            rowId,
            ownerTimeMs: nearestTime,
            shiftKey: event.shiftKey,
          };
          return;
        }
        const prepared = prepareKeyDragSession({
          pointerId: event.pointerId,
          startX: event.clientX,
          rowId,
          anchorTimeMs: nearestTime,
          selectedTimes: selectedTimesMs.includes(nearestTime)
            ? selectedTimesMs
            : [],
          allTimesMs: timesMs,
          isContextCurrent,
          ...(dragStrategy ? { dragStrategy } : {}),
        });
        if (prepared.kind === 'stale') {
          onError(staleErrorMessage);
          return;
        }
        if (prepared.kind === 'ignore') {
          touchKeySessionRef.current = {
            kind: 'tap',
            pointerId: event.pointerId,
            rowId,
            ownerTimeMs: nearestTime,
            shiftKey: false,
          };
          return;
        }
        if (prepared.kind === 'blocked-base') {
          touchKeySessionRef.current = {
            kind: 'blocked-base',
            pointerId: event.pointerId,
            rowId,
            ownerTimeMs: nearestTime,
            startX: event.clientX,
          };
          return;
        }
        touchKeySessionRef.current = {
          kind: 'drag',
          pointerId: event.pointerId,
          rowId,
          ownerTimeMs: nearestTime,
          drag: prepared.session,
        };
      }}
      onPointerMoveCapture={(event) => {
        const session = touchKeySessionRef.current;
        if (!session || session.rowId !== rowId || session.pointerId !== event.pointerId) {
          return;
        }
        event.stopPropagation();
        if (session.kind === 'tap') return;
        if (session.kind === 'blocked-base') {
          if (Math.abs(event.clientX - session.startX) >= 3) {
            touchKeySessionRef.current = null;
            suppressTouchClickRef.current = true;
            onBlockedBaseDrag();
          }
          return;
        }
        if (!editable || !session.drag.isContextCurrent() || !isContextCurrent(session.drag.fromTimesMs, session.drag.sourceIdentity,
          session.drag.snapshot, session.drag.instanceId)) {
          touchKeySessionRef.current = null;
          onDragPreview(null);
          return;
        }
        const nextPreview = stepKeyDragSession(
          session.drag,
          event.clientX,
          pixelsPerMs,
          durationMs,
          dragStrategy,
        );
        if (nextPreview) onDragPreview(nextPreview);
      }}
      onPointerUpCapture={(event) => {
        if (suppressTouchClickRef.current) {
          event.stopPropagation();
          if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
          window.setTimeout(() => {
            suppressTouchClickRef.current = false;
          }, 0);
          return;
        }
        const session = touchKeySessionRef.current;
        if (!session || session.rowId !== rowId || session.pointerId !== event.pointerId) {
          return;
        }
        event.stopPropagation();
        touchKeySessionRef.current = null;
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        suppressTouchClickRef.current = true;
        window.setTimeout(() => {
          suppressTouchClickRef.current = false;
        }, 0);
        if (session.kind === 'tap' || session.kind === 'blocked-base') {
          onActivateKey(
            session.ownerTimeMs,
            session.kind === 'tap' ? session.shiftKey : false,
          );
          return;
        }
        onDragPreview(null);
        if (!session.drag.isContextCurrent()) return;
        if (!session.drag.moved) {
          onActivateKey(session.ownerTimeMs, false);
          return;
        }
        commitDrag(session.drag);
      }}
      onPointerCancelCapture={(event) => {
        if (
          touchKeySessionRef.current?.rowId === rowId &&
          touchKeySessionRef.current.pointerId === event.pointerId
        ) {
          touchKeySessionRef.current = null;
          onDragPreview(null);
        }
        if (suppressTouchClickRef.current) {
          window.setTimeout(() => {
            suppressTouchClickRef.current = false;
          }, 0);
        }
      }}
      onLostPointerCapture={(event) => {
        if (
          touchKeySessionRef.current?.rowId === rowId &&
          touchKeySessionRef.current.pointerId === event.pointerId
        ) {
          touchKeySessionRef.current = null;
          onDragPreview(null);
        }
      }}
      onClickCapture={(event) => {
        if (!suppressTouchClickRef.current) return;
        event.stopPropagation();
        suppressTouchClickRef.current = false;
      }}
    >
      {spanStart !== null && spanEnd !== null ? (
        <span
          aria-hidden="true"
          className="character-motion-span-line"
          style={{
            left: spanStart * pixelsPerMs,
            width: Math.max(0, (spanEnd - spanStart) * pixelsPerMs),
          }}
        />
      ) : null}
      {lockSegments?.map((segment, index) => {
        const left = Math.max(0, segment.startMs * pixelsPerMs);
        const width = Math.max(0, (segment.endMs - segment.startMs) * pixelsPerMs);
        if (width <= 0) return null;
        return (
          <Fragment key={`lock:${segment.startMs}:${segment.endMs}:${index}`}>
            <span
              aria-hidden="true"
              className="character-motion-lock-segment"
              data-testid="motion-key-lock-segment"
              data-start-ms={segment.startMs}
              data-end-ms={segment.endMs}
              title={segment.label}
              style={{ left, width }}
            />
            {width >= 14 ? (
              <Lock
                aria-hidden="true"
                className="character-motion-lock-icon"
                data-testid="motion-key-lock-icon"
                size={10}
                style={{ left: left + 2 }}
              />
            ) : null}
          </Fragment>
        );
      })}
      {timesMs.map((timeMs) => (
        <MotionKeyMarker
          key={timeMs}
          rowId={rowId}
          allTimesMs={timesMs}
          ariaLabel={
            markerAriaLabel ? markerAriaLabel(timeMs) : `${label} 关键帧 ${timeMs}ms`
          }
          current={timeMs === currentTimeMs}
          dataAttributes={markerDataAttributes?.(timeMs)}
          dragPreviewTimeMs={activePreview?.previewTimesByOrigin.get(timeMs) ?? null}
          durationMs={durationMs}
          editable={editable}
          isContextCurrent={isContextCurrent}
          {...(dragStrategy ? { dragStrategy } : {})}
          pixelsPerMs={pixelsPerMs}
          protectedCue={timeMs === 0 && protectedCue}
          selected={selectedTimesMs.includes(timeMs)}
          selectedTimesMs={selectedTimesMs}
          showDragBubble={activePreview?.anchorTimeMs === timeMs}
          staleErrorMessage={staleErrorMessage}
          timeMs={timeMs}
          onActivate={onActivateKey}
          onBlockedBaseDrag={onBlockedBaseDrag}
          onCommitDrag={commitDrag}
          onDragPreview={onDragPreview}
          onError={onError}
          onPointerDownKeyArea={onPointerDownKeyArea}
        />
      ))}
    </div>
  );
}

/** Single-lane target-neutral wrapper combining MotionKeyToolbar and MotionKeyTrackStrip. */
export function MotionKeyLaneControl({
  scopeKey,
  label,
  laneClassName = '',
  laneTestId,
  toolbarTestId,
  testIdPrefix,
  snapshot,
  instanceId,
  shot,
  layer,
  timesMs,
  pixelsPerMs,
  currentTimeMs,
  trackWidth,
  toolbarHost = null,
  productPreviewOpen = false,
  playbackActive = false,
  authoringSuspended = false,
  hasClipboard,
  hasOutgoingInterval,
  readEasing,
  onRetimeKeys,
  onCopyPose,
  onPastePose,
  onDeleteKey,
  onSetEasing,
}: MotionKeyLaneControlProps): React.JSX.Element {
  const selectedTimes = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedRootKeyTimes);
  const setSelectedTimes = selectionStore.selectRootKeys;
  const [dragPreview, setDragPreview] = useState<MotionKeyDragPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [protectedCue, setProtectedCue] = useState(false);

  useEffect(() => {
    setDragPreview(null);
    setError(null);
    setProtectedCue(false);
  }, [scopeKey]);

  useEffect(() => {
    if (!protectedCue) return undefined;
    const timer = window.setTimeout(() => setProtectedCue(false), 900);
    return () => window.clearTimeout(timer);
  }, [protectedCue]);

  const validSelectedTimes = selectedTimes
    .filter((timeMs) => timesMs.includes(timeMs))
    .sort((left, right) => left - right);
  const singleSelectedKeyTime =
    validSelectedTimes.length === 1 ? validSelectedTimes[0]! : null;
  const previousAnchor = validSelectedTimes[0];
  const followingAnchor = validSelectedTimes[validSelectedTimes.length - 1];
  const previousKeyTime =
    previousAnchor !== undefined
      ? [...timesMs].reverse().find((timeMs) => timeMs < previousAnchor)
      : [...timesMs].reverse().find((timeMs) => timeMs < currentTimeMs);
  const followingKeyTime =
    followingAnchor !== undefined
      ? timesMs.find((timeMs) => timeMs > followingAnchor)
      : timesMs.find((timeMs) => timeMs > currentTimeMs);
  const canEditKeys = !layer.locked && !productPreviewOpen && !playbackActive && !authoringSuspended;
  const authoringContext = useMemo(() => ({ snapshot, scopeKey, canEditKeys }), [snapshot, scopeKey, canEditKeys]);
  const liveAuthoringContext = useRef<typeof authoringContext | null>(authoringContext);
  useLayoutEffect(() => {
    liveAuthoringContext.current = authoringContext;
    return () => { liveAuthoringContext.current = null; };
  }, [authoringContext]);
  const validPasteTime =
    shot.durationMs > 0 &&
    isValidFrameTime(currentTimeMs) &&
    currentTimeMs <= lastValidFrameTime(shot.durationMs);
  const showOutgoingInterval =
    singleSelectedKeyTime !== null && hasOutgoingInterval(singleSelectedKeyTime);
  const selectedEasing =
    singleSelectedKeyTime !== null ? readEasing(singleSelectedKeyTime) : null;

  const isContextCurrent = (
    requiredTimesMs: readonly number[],
    _sourceIdentity?: MotionKeyDragSourceIdentity,
    expectedSnapshot: EditorProjectSnapshot | null = snapshot,
    expectedInstanceId: number | null = instanceId,
  ): boolean =>
    canEditKeys && liveAuthoringContext.current === authoringContext &&
    shotStore.getCurrentShotId() === shot.id &&
    selectionStore.getSelectedLayerId() === layer.id &&
    requiredTimesMs.every((timeMs) => timesMs.includes(timeMs)) &&
    expectedInstanceId === editorProjectStore.getProjectInstanceId() &&
    expectedSnapshot === editorProjectStore.getSnapshot();

  const activateKey = (timeMs: number, shiftKey = false): void => {
    setError(null);
    setProtectedCue(false);
    if (shiftKey) {
      setSelectedTimes(
        selectedTimes.includes(timeMs)
          ? selectedTimes.filter((candidate) => candidate !== timeMs)
          : [...selectedTimes, timeMs].sort((left, right) => left - right),
      );
      return;
    }
    setSelectedTimes([timeMs]);
    timelineUiStore.seek(timeMs, shot.durationMs);
  };

  return (
    <>
      <MotionKeyToolbar
        ariaLabel="对象动作关键帧操作"
        canCopy={singleSelectedKeyTime !== null}
        canDelete={singleSelectedKeyTime !== null && singleSelectedKeyTime !== 0}
        canPaste={hasClipboard && validPasteTime}
        followingKeyTime={followingKeyTime}
        hasOutgoingInterval={showOutgoingInterval}
        previousKeyTime={previousKeyTime}
        selectedCount={validSelectedTimes.length}
        selectedEasing={selectedEasing}
        singleSelectedKeyTime={singleSelectedKeyTime}
        testIdPrefix={testIdPrefix}
        toolbarHost={toolbarHost}
        toolbarTestId={toolbarTestId}
        visible={canEditKeys}
        onCopyPose={() => {
          if (singleSelectedKeyTime === null || !isContextCurrent([singleSelectedKeyTime])) return;
          try {
            setError(null);
            onCopyPose(singleSelectedKeyTime);
          } catch (operationError) {
            setError(errorText(operationError));
          }
        }}
        onDeleteKey={() => {
          if (singleSelectedKeyTime === null || singleSelectedKeyTime === 0 || !isContextCurrent([singleSelectedKeyTime])) return;
          try {
            setError(null);
            onDeleteKey(singleSelectedKeyTime);
            setSelectedTimes([]);
          } catch (operationError) {
            setError(errorText(operationError));
          }
        }}
        onPastePose={() => {
          if (!hasClipboard || !validPasteTime || !isContextCurrent([])) return;
          try {
            setError(null);
            onPastePose(currentTimeMs);
            setSelectedTimes([currentTimeMs]);
          } catch (operationError) {
            setError(errorText(operationError));
          }
        }}
        onSeekKey={(timeMs) => activateKey(timeMs, false)}
        onSetEasing={(easing) => {
          if (singleSelectedKeyTime === null || !isContextCurrent([singleSelectedKeyTime])) return;
          try {
            setError(null);
            onSetEasing(singleSelectedKeyTime, easing);
          } catch (operationError) {
            setError(errorText(operationError));
          }
        }}
      />

      <div
        aria-label={label}
        className={`timeline-lane character-motion-lane ${laneClassName}`.trim()}
        data-testid={laneTestId}
        role="group"
      >
        <span className="timeline-lane-label" title={label}>
          <span className="timeline-lane-label-text">{label}</span>
        </span>
        <MotionKeyTrackStrip
          currentTimeMs={currentTimeMs}
          dragPreview={dragPreview}
          durationMs={shot.durationMs}
          editable={canEditKeys}
          isContextCurrent={isContextCurrent}
          label={label}
          pixelsPerMs={pixelsPerMs}
          protectedCue={protectedCue}
          rowId={layer.id}
          selectedTimesMs={validSelectedTimes}
          timesMs={timesMs}
          trackWidth={trackWidth}
          onActivateKey={activateKey}
          onBlockedBaseDrag={() => {
            setError('基础姿势不能批量移动');
            setProtectedCue(true);
          }}
          onCommitRetime={(fromTimesMs, deltaFrames, anchorNext) => {
            if (!isContextCurrent(fromTimesMs)) return;
            try {
              setError(null);
              setProtectedCue(false);
              const nextTimes = onRetimeKeys(fromTimesMs, deltaFrames);
              setSelectedTimes([...nextTimes].sort((left, right) => left - right));
              timelineUiStore.seek(anchorNext, shot.durationMs);
            } catch (operationError) {
              setError(errorText(operationError));
            }
          }}
          onDragPreview={setDragPreview}
          onError={setError}
        />
      </div>
      {error ? (
        <div className="character-motion-error" role="alert">
          {error}
        </div>
      ) : null}
    </>
  );
}
