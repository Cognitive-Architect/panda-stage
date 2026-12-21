import { CreativeIntentMarker, type CreativeIntentTarget } from './CreativeIntentEditor';
import { hasActionPresetDrag, readActionPresetDrag, useActionWorkbench } from '../actions/actionWorkbench';
import './timelineLayerTracks.css';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  ClipboardPaste,
  Eye,
  EyeOff,
  Film,
  Image,
  Lock,
  MoreHorizontal,
  Plus,
  Replace,
  SlidersHorizontal,
  Spline,
  Trash2,
  Unlock,
  UserRound,
} from 'lucide-react';
import * as ContextMenu from '@radix-ui/react-context-menu';
import * as Menu from '@radix-ui/react-dropdown-menu';
import {
  discretePropertyKeyId,
  evaluateLayerPreTrackState,
  frameIndexForTimeMs,
  frameTimeMs,
  layerCompositeKeyTimes,
  resolveTimelineFrameTime,
  type AnimationInterpolation,
  type DiscretePropertyKeyRef,
  type Layer,
  type Shot,
} from '../../../domain';
import { audioClipSelectionStore } from '../../stores/audioClipSelectionStore';
import { dialogueSelectionStore } from '../../stores/dialogueSelectionStore';
import {
  editorProjectStore,
  type EditorProjectSnapshot,
} from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import {
  selectionStore,
  timelineTimeSelectionKey,
  type TimelineTimeSelectionRef,
} from '../../stores/selectionStore';
import { positionAuthoringSessionStore, usePositionAuthoringSession } from '../../stores/positionAuthoringSessionStore';
import { shotStore } from '../../stores/shotStore';
import { canInsertLayerMotionKeyAtTime } from '../properties/layerTransformTemporalGuard';
import { addLayerMotionKey } from './addLayerMotionKey';
import { CharacterActionLane } from './CharacterActionLane';
import { CharacterMotionLane } from './CharacterMotionLane';
import {
  commitDiscreteKeyDelete,
  commitDiscreteKeyEasing,
  commitDiscreteKeyMove,
  commitDiscreteKeyScale,
  commitDuplicateDiscreteKeys,
  commitInsertPropertyKeyAtTime,
  commitPasteDiscreteKeys,
  copySelectedDiscreteKeys,
  getDopeSheetClipboard,
  previewDiscreteKeyMove,
} from './dopeSheetEditing';
import {
  computePropertyKeyTimeBounds,
  expandGroupSummaryKeyToLeafRefs,
  expandLayerSummaryKeyToLeafRefs,
  collectTimelinePropertyKeyRefs,
  partitionSelectedPropertyKeysByVisibility,
  resolveSameTrackShiftRange,
  resolveSummaryKeySelectionState,
} from './dopeSheetSelection';
import { LayerMotionLane } from './LayerMotionLane';
import { LayerParentLane } from './LayerParentLane';
import { MouthPoseLane } from './MouthPoseLane';
import { PositionLane, recognizeSelectedPositionLane } from './PositionLane';
import { ShotCameraLane } from './ShotCameraLane';
import {
  formatTimelineReadout,
  pxToTime,
  timeToPx,
  type TimelineTimeDisplayMode,
} from './timeGeometry';
import { collectShotSnapCandidates, snapTimeWithFrameGrid } from './timelineSnapping';
import { timelineUiStore } from './timelineUiStore';
import {
  isTimelineTargetInCharacterScope,
  type TimelineCharacterScope,
  type TimelineObjectTrackModel,
  type TimelinePropertyRowModel,
} from './timelineTrackModel';

const INTERPOLATION_ITEMS: readonly [AnimationInterpolation, string][] = [
  ['linear', '线性'],
  ['ease-in', '缓入'],
  ['ease-out', '缓出'],
  ['ease-in-out', '缓入缓出'],
  ['step', '保持'],
];

function isUnambiguousRootKey(layer: Layer, shot: Shot, timeMs: number): boolean {
  if (!layerCompositeKeyTimes(layer).includes(timeMs)) return false;
  const otherTimes = new Set<number>();
  for (const track of layer.shotMotion?.tracks ?? []) {
    // Layer-target tracks are the root identity itself, not a second
    // source merely because the same key also occurs in the summary union.
    if (track.target.kind === 'layer' && track.target.layerId === layer.id) continue;
    for (const key of track.keys) otherTimes.add(key.timeMs);
  }
  for (const key of layer.parentKeys ?? []) otherTimes.add(key.timeMs);
  for (const key of layer.depthKeys ?? []) otherTimes.add(key.timeMs);
  for (const event of shot.timelineEvents) {
    if ('layerId' in event && event.layerId === layer.id && event.type !== 'character-action' && event.type !== 'character-part-attachment') {
      otherTimes.add(event.startMs);
    }
  }
  return !otherTimes.has(timeMs);
}

interface KeyDragSession {
  readonly pointerId: number;
  readonly element: HTMLElement;
  readonly startClientX: number;
  readonly anchorTimeMs: number;
  readonly keys: readonly DiscretePropertyKeyRef[];
  readonly snapshot: EditorProjectSnapshot;
  readonly instanceId: number | null;
  readonly shotId: string;
  moved: boolean;
  deltaFrames: number;
}

interface ConflictPromptState {
  readonly keys: readonly DiscretePropertyKeyRef[];
  readonly deltaFrames: number;
  readonly snapshot: EditorProjectSnapshot;
  readonly instanceId: number | null;
  readonly message: string;
}

export interface TimelineLayerTracksProps {
  shot: Shot;
  snapshot: EditorProjectSnapshot;
  objects: readonly TimelineObjectTrackModel[];
  scopeKey: string;
  characterScope?: TimelineCharacterScope;
  expandedTrackIds: readonly string[];
  currentTimeMs: number;
  timeDisplayMode: TimelineTimeDisplayMode;
  pixelsPerMs: number;
  trackWidth: number;
  disabled: boolean;
  productPreviewOpen?: boolean;
  playbackActive?: boolean;
  authoringSuspended?: boolean;
  motionToolbarHost?: HTMLDivElement | null;
  openInspector?: () => void;
  openIntentEditor?: (target: CreativeIntentTarget) => void;
  openCurve?: () => void;
  openGraph?: () => void;
}

export function TimelineLayerTracks({
  shot,
  snapshot,
  objects,
  scopeKey,
  characterScope,
  expandedTrackIds,
  currentTimeMs,
  timeDisplayMode,
  pixelsPerMs,
  trackWidth,
  disabled,
  productPreviewOpen = false,
  playbackActive = false,
  authoringSuspended = false,
  motionToolbarHost = null,
  openInspector,
  openIntentEditor,
  openCurve,
  openGraph,
}: TimelineLayerTracksProps): React.JSX.Element {
  const actionWorkbench = useActionWorkbench();
  const positionDraft = usePositionAuthoringSession();
  const [menu, setMenu] = useState<string | null>(null);
  const [rename, setRename] = useState<{ id: string; name: string } | null>(null);
  const [error, setError] = useState('');
  const [includeHiddenInEdit, setIncludeHiddenInEdit] = useState(false);
  const [dragPreview, setDragPreview] = useState<{
    readonly deltaFrames: number;
    readonly keys: readonly DiscretePropertyKeyRef[];
    readonly valid: boolean;
    readonly message?: string;
  } | null>(null);
  const [conflictPrompt, setConflictPrompt] = useState<ConflictPromptState | null>(null);
  const keyDragRef = useRef<KeyDragSession | null>(null);

  const selectedActionId = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedCharacterActionId,
  );
  const selectedRootKeyTimes = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedRootKeyTimes,
  );
  const selectedTimeItems = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedTimeItems,
  );
  const timeSelectionAnchorId = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getTimeSelectionAnchorId,
  );

  const expandedSet = useMemo(() => new Set(expandedTrackIds), [expandedTrackIds]);
  const selectedTimeIds = useMemo(
    () => new Set(selectedTimeItems.map(timelineTimeSelectionKey)),
    [selectedTimeItems],
  );
  const selectedPropertyKeys = useMemo(
    () =>
      selectedTimeItems.filter(
        (item): item is Extract<TimelineTimeSelectionRef, { kind: 'property-key' }> =>
          item.kind === 'property-key',
      ),
    [selectedTimeItems],
  );

  // Collect all property keys currently visible in the expanded/filtered Dope Sheet.
  const visiblePropertyKeyIds = useMemo(
    () => new Set(collectTimelinePropertyKeyRefs(objects).map(discretePropertyKeyId)),
    [objects],
  );

  const partitionedSelection = useMemo(
    () => partitionSelectedPropertyKeysByVisibility(selectedPropertyKeys, visiblePropertyKeyIds),
    [selectedPropertyKeys, visiblePropertyKeyIds],
  );
  const activeEditableKeys = useMemo(
    () =>
      includeHiddenInEdit || partitionedSelection.hidden.length === 0
        ? selectedPropertyKeys
        : partitionedSelection.visible,
    [includeHiddenInEdit, partitionedSelection, selectedPropertyKeys],
  );
  const selectionBounds = useMemo(
    () => computePropertyKeyTimeBounds(activeEditableKeys),
    [activeEditableKeys],
  );

  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const isCurrent = () =>
    editorProjectStore.getSnapshot() === snapshot &&
    shotStore.getCurrentShotId() === shot.id;

  const cancelKeyDrag = () => {
    const active = keyDragRef.current;
    keyDragRef.current = null;
    if (active && active.element.hasPointerCapture(active.pointerId)) {
      active.element.releasePointerCapture(active.pointerId);
    }
    setDragPreview(null);
    timelineUiStore.setSnapGuideTimeMs(null);
  };

  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && keyDragRef.current) {
        event.preventDefault();
        cancelKeyDrag();
      }
    };
    const onBlur = () => {
      if (keyDragRef.current) cancelKeyDrag();
    };
    window.addEventListener('keydown', onEscape, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onEscape, true);
      window.removeEventListener('blur', onBlur);
      cancelKeyDrag();
    };
  }, [scopeKey, playbackActive, productPreviewOpen, snapshot.revision]);

  const selectLayer = (layer: Layer) => {
    if (!isCurrent() || disabled) return;
    dialogueSelectionStore.clear();
    audioClipSelectionStore.clear();
    shotStore.selectCameraKey(null);
    shotStore.selectCameraOverride(null);
    timelineUiStore.setFocusedTrackLayerId(layer.id);
    if (shot.backgroundLayerId === layer.id) selectionStore.selectBackground();
    else selectionStore.select(layer.id);
  };

  const execute = (command: () => void) => {
    if (!isCurrent() || disabled) return;
    try {
      command();
      setError('');
      setConflictPrompt(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败。');
    }
  };

  const startKeyDrag = (
    event: React.PointerEvent<HTMLElement>,
    anchorTimeMs: number,
    fallbackKeys: readonly DiscretePropertyKeyRef[],
  ) => {
    if (!isCurrent() || disabled || !event.isPrimary || event.button !== 0) return;
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.stopPropagation();

    const fallbackIds = new Set(fallbackKeys.map(discretePropertyKeyId));
    const alreadySelected =
      fallbackKeys.length > 0 &&
      fallbackKeys.every((k) =>
        selectedTimeIds.has(
          timelineTimeSelectionKey({ kind: 'property-key', ...k }),
        ),
      );
    const dragKeys = alreadySelected && activeEditableKeys.length > 0
      ? activeEditableKeys
      : fallbackKeys;
    if (dragKeys.length === 0) return;

    event.currentTarget.setPointerCapture(event.pointerId);
    keyDragRef.current = {
      pointerId: event.pointerId,
      element: event.currentTarget,
      startClientX: event.clientX,
      anchorTimeMs,
      keys: dragKeys.filter((k) => fallbackIds.size > 0 || k.timeMs >= 0),
      snapshot,
      instanceId: projectInstanceId,
      shotId: shot.id,
      moved: false,
      deltaFrames: 0,
    };
  };

  const moveKeyDrag = (event: React.PointerEvent<HTMLElement>) => {
    const drag = keyDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    const dx = event.clientX - drag.startClientX;
    if (!drag.moved && Math.abs(dx) < 3) return;
    drag.moved = true;

    const rawDeltaMs = pixelsPerMs > 0 ? pxToTime(Math.abs(dx), pixelsPerMs) * Math.sign(dx) : 0;
    const rawAnchorTarget = drag.anchorTimeMs + rawDeltaMs;
    const excludeIds = new Set(
      drag.keys.map((k) => `key:${k.layerId}:${k.property}:${k.timeMs}`),
    );
    const snapped = snapTimeWithFrameGrid({
      rawTimeMs: rawAnchorTarget,
      durationMs: shot.durationMs,
      pixelsPerMs,
      snapEnabled: timelineUiStore.getSnapshot().snapEnabled,
      bypassAuxiliarySnap: event.altKey,
      alignToFrameGrid: true,
      candidates: collectShotSnapCandidates({
        shot,
        playheadMs: currentTimeMs,
        includePlayhead: true,
        includeKeys: true,
        includeClipEdges: true,
        includeTicks: false,
        excludeIds,
      }),
      excludeIds,
    });
    timelineUiStore.setSnapGuideTimeMs(snapped.guideTimeMs);

    const deltaFrames =
      frameIndexForTimeMs(snapped.timeMs) - frameIndexForTimeMs(drag.anchorTimeMs);
    drag.deltaFrames = deltaFrames;
    const check = previewDiscreteKeyMove(drag.snapshot.project, drag.shotId, drag.keys, deltaFrames);
    setDragPreview({
      deltaFrames,
      keys: drag.keys,
      valid: check.ok,
      message: check.ok ? undefined : check.message,
    });
  };

  const endKeyDrag = (event: React.PointerEvent<HTMLElement>) => {
    const drag = keyDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    const wasPointerUp = event.type === 'pointerup';
    const { moved, deltaFrames, keys, snapshot: captured, instanceId, shotId } = drag;
    cancelKeyDrag();
    if (!wasPointerUp || !moved || deltaFrames === 0) return;

    try {
      commitDiscreteKeyMove(captured, instanceId, shotId, keys, deltaFrames, 'preserve');
      setError('');
      setConflictPrompt(null);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '无法移动关键帧。';
      setError(message);
      if (message.includes('已存在未选中的关键帧')) {
        setConflictPrompt({ keys, deltaFrames, snapshot: captured, instanceId, message });
      }
    }
  };

  const handlePropertyKeyClick = (
    event: React.MouseEvent<HTMLButtonElement>,
    layer: Layer,
    row: TimelinePropertyRowModel,
    timeMs: number,
  ) => {
    event.stopPropagation();
    if (!isCurrent() || disabled) return;
    timelineUiStore.setFocusedTrackLayerId(layer.id);
    if (characterScope) {
      if (row.target.kind === 'character-part') {
        if (characterScope.selection?.kind !== 'part' || !characterScope.selection.ids.includes(row.target.partId)) {
          selectionStore.selectCharacterInstanceItem('part', row.target.partId);
        }
      } else if (row.target.kind === 'character-bone') {
        if (characterScope.selection?.kind !== 'bone' || !characterScope.selection.ids.includes(row.target.boneId)) {
          selectionStore.selectCharacterInstanceItem('bone', row.target.boneId);
        }
      }
    }
    const ref: Extract<TimelineTimeSelectionRef, { kind: 'property-key' }> = {
      kind: 'property-key',
      layerId: row.layerId,
      target: row.target,
      property: row.property,
      timeMs,
    };
    const refId = timelineTimeSelectionKey(ref);
    if (event.shiftKey) {
      const range = resolveSameTrackShiftRange(row, timeSelectionAnchorId, timeMs);
      selectionStore.selectTimeItems(
        event.ctrlKey || event.metaKey ? [...selectedTimeItems, ...range] : range,
        { anchorId: timeSelectionAnchorId ?? refId },
      );
    } else if (event.ctrlKey || event.metaKey) {
      selectionStore.toggleTimeItem(ref);
    } else {
      selectionStore.selectTimeItems([ref], { anchorId: refId });
    }
  };

  const handleSummaryKeyClick = (
    event: React.MouseEvent<HTMLButtonElement>,
    layer: Layer,
    leafRefs: readonly Extract<TimelineTimeSelectionRef, { kind: 'property-key' }>[],
    timeMs: number,
  ) => {
    event.stopPropagation();
    if (!isCurrent() || disabled) return;
    timelineUiStore.setFocusedTrackLayerId(layer.id);
    if (leafRefs.length > 0) {
      const state = resolveSummaryKeySelectionState(leafRefs, selectedTimeIds);
      if (event.ctrlKey || event.metaKey) {
        if (state === 'full') {
          const removeIds = new Set(leafRefs.map(timelineTimeSelectionKey));
          selectionStore.selectTimeItems(
            selectedTimeItems.filter((item) => !removeIds.has(timelineTimeSelectionKey(item))),
          );
        } else {
          selectionStore.addTimeItems(leafRefs);
        }
      } else {
        selectionStore.selectTimeItems(leafRefs);
        if (!characterScope) selectionStore.selectRootKeys(
          isUnambiguousRootKey(layer, shot, timeMs) ? [timeMs] : [],
        );
      }
    } else {
      selectLayer(layer);
      selectionStore.selectCharacterAction(null);
      if (isUnambiguousRootKey(layer, shot, timeMs)) {
        selectionStore.selectRootKeys([timeMs]);
      } else {
        selectionStore.selectRootKeys([]);
      }
    }
  };

  const clipboardAvailable = getDopeSheetClipboard() !== null;

  return (
    <div className="timeline-layer-tracks" data-testid="timeline-layer-tracks">
      {selectedPropertyKeys.length > 0 ? (
        <div
          className="timeline-selection-bar"
          data-testid="timeline-selection-bar"
          role="toolbar"
          aria-label="已选关键帧操作"
        >
          <span className="timeline-selection-count" data-testid="timeline-selection-count">
            已选 {selectedPropertyKeys.length} 键
            {partitionedSelection.hidden.length > 0
              ? `（含 ${partitionedSelection.hidden.length} 隐藏）`
              : ''}
          </span>
          {partitionedSelection.hidden.length > 0 ? (
            <button
              type="button"
              className="timeline-selection-btn"
              data-testid="timeline-selection-scope-toggle"
              aria-pressed={includeHiddenInEdit}
              onClick={() => setIncludeHiddenInEdit((prev) => !prev)}
            >
              {includeHiddenInEdit ? '操作全部已选' : '仅操作可见'}
            </button>
          ) : null}
          <button
            type="button"
            className="timeline-selection-btn"
            data-testid="timeline-selection-copy"
            disabled={disabled || activeEditableKeys.length === 0}
            title="复制选中关键帧"
            onClick={() =>
              execute(() => {
                copySelectedDiscreteKeys(snapshot.project, shot.id, activeEditableKeys);
              })
            }
          >
            <Copy size={12} aria-hidden="true" />
            <span>复制</span>
          </button>
          <button
            type="button"
            className="timeline-selection-btn"
            data-testid="timeline-selection-paste"
            disabled={disabled || !clipboardAvailable}
            title="粘贴到播放头"
            onClick={() =>
              execute(() => {
                const targetTime = resolveTimelineFrameTime(currentTimeMs, shot.durationMs);
                commitPasteDiscreteKeys(snapshot, projectInstanceId, shot.id, targetTime);
              })
            }
          >
            <ClipboardPaste size={12} aria-hidden="true" />
            <span>粘贴</span>
          </button>
          <button
            type="button"
            className="timeline-selection-btn"
            data-testid="timeline-selection-duplicate"
            disabled={disabled || activeEditableKeys.length === 0}
            onClick={() =>
              execute(() => {
                commitDuplicateDiscreteKeys(snapshot, projectInstanceId, shot.id, activeEditableKeys);
              })
            }
          >
            副本
          </button>
          {selectionBounds && selectionBounds.spanMs > 0 ? (
            <>
              <button
                type="button"
                className="timeline-selection-btn"
                data-testid="timeline-selection-scale-half"
                disabled={disabled}
                title="以最早选中键为锚点将选段压缩至 0.5×"
                onClick={() =>
                  execute(() => {
                    commitDiscreteKeyScale(
                      snapshot,
                      projectInstanceId,
                      shot.id,
                      activeEditableKeys,
                      selectionBounds.minTimeMs,
                      0.5,
                    );
                  })
                }
              >
                0.5×
              </button>
              <button
                type="button"
                className="timeline-selection-btn"
                data-testid="timeline-selection-scale-double"
                disabled={disabled}
                title="以最早选中键为锚点将选段拉长至 2×"
                onClick={() =>
                  execute(() => {
                    commitDiscreteKeyScale(
                      snapshot,
                      projectInstanceId,
                      shot.id,
                      activeEditableKeys,
                      selectionBounds.minTimeMs,
                      2,
                    );
                  })
                }
              >
                2×
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="timeline-selection-btn"
            data-testid="timeline-selection-delete"
            disabled={disabled || activeEditableKeys.length === 0}
            title="删除选中关键帧"
            onClick={() =>
              execute(() => {
                commitDiscreteKeyDelete(snapshot, projectInstanceId, shot.id, activeEditableKeys);
              })
            }
          >
            <Trash2 size={12} aria-hidden="true" />
            <span>删除</span>
          </button>
          {openGraph ? (
            <button
              type="button"
              className="timeline-selection-btn"
              onClick={openGraph}
            >
              <Spline size={12} aria-hidden="true" />
              <span>曲线</span>
            </button>
          ) : null}
          <button
            type="button"
            className="timeline-selection-btn"
            onClick={() => selectionStore.clearTimeSelection()}
          >
            取消选择
          </button>
        </div>
      ) : null}

      {conflictPrompt ? (
        <div className="timeline-conflict-bar" data-testid="timeline-conflict-bar" role="alert">
          <span>{conflictPrompt.message}</span>
          <button
            type="button"
            className="timeline-selection-btn"
            data-testid="timeline-conflict-replace"
            onClick={() =>
              execute(() => {
                commitDiscreteKeyMove(
                  conflictPrompt.snapshot,
                  conflictPrompt.instanceId,
                  shot.id,
                  conflictPrompt.keys,
                  conflictPrompt.deltaFrames,
                  'replace',
                );
              })
            }
          >
            替换冲突键
          </button>
          <button
            type="button"
            className="timeline-selection-btn"
            onClick={() => {
              setConflictPrompt(null);
              setError('');
            }}
          >
            取消
          </button>
        </div>
      ) : null}

      {objects.length === 0 ? (
        <div className="timeline-layer-filter-empty" data-testid="timeline-layer-filter-empty">
          当前筛选下没有匹配的轨道
        </div>
      ) : null}

      {objects.map((model) => {
        const {
          layer,
          isBackground: background,
          isSelected: selected,
          isBatchSelected,
          expandable,
          summaryKeyTimesMs: keys,
          actions,
          attachmentRows,
          propertyGroups,
          opacityRow,
          hasParentKeys,
          hasDepthKeys,
        } = model;
        const open = expandable && expandedSet.has(layer.id);
        const frame = resolveTimelineFrameTime(currentTimeMs, shot.durationMs);
        const menuOpen = menu === layer.id;
        const loop = menuOpen ? timelineUiStore.getSnapshot().playbackLoopRange : null;
        const holdFrom = loop?.enabled ? loop.startMs : frame;
        const holdTo = loop?.enabled ? resolveTimelineFrameTime(loop.endMs, shot.durationMs)
          : frameTimeMs(frameIndexForTimeMs(frame) + 4);
        const offerHold = menuOpen && !characterScope && !positionDraft && !background && holdTo > holdFrom &&
          holdTo <= shot.durationMs && layer.shotMotion?.tracks.some(track =>
            track.target.kind === 'layer' && track.keys.at(-1)!.timeMs > holdFrom);
        const showVisibility = menuOpen && !characterScope && !positionDraft && !background &&
          layer.source.kind !== 'control' && frame < shot.durationMs;
        const visibleHere = showVisibility && evaluateLayerPreTrackState(shot, layer, frame, snapshot.project).visible;
        const visibilityKey = showVisibility && shot.timelineEvents.find(row => row.type === 'visibility' &&
          row.layerId === layer.id && row.startMs === frame);
        const canAddKey = menuOpen && !characterScope && !positionDraft && canInsertLayerMotionKeyAtTime(
          snapshot.project,
          shot.id,
          layer.id,
          frame,
        );
        const positionLane = open && !characterScope ? recognizeSelectedPositionLane(shot, layer.id) : null;
        const Icon =
          layer.source.kind === 'character'
            ? UserRound
            : layer.source.kind === 'animation'
              ? Film
              : layer.source.kind === 'control'
                ? SlidersHorizontal
                : Image;

        const pick = () => {
          selectLayer(layer);
          selectionStore.selectCharacterAction(null);
        };

        const toggleObjectExpanded = () => {
          if (!expandable || disabled) return;
          timelineUiStore.toggleTrackExpanded(scopeKey, layer.id);
        };

        const intentions = shot.creativeIntents?.filter(intent => intent.kind === 'action' && intent.layerId === layer.id) ?? [];

        return (
          <div className="timeline-layer-track" key={layer.id} data-layer-group={layer.id}>
            <div
              className="timeline-lane timeline-layer-main"
              data-testid="timeline-layer-track"
              data-layer-id={layer.id}
              data-selected={selected || isBatchSelected}
              data-expanded={open}
              data-source-kind={layer.source.kind}
              data-muted={!layer.visible}
            >
              <div
                className="timeline-lane-label"
                onContextMenu={(event) => {
                  event.preventDefault();
                  if (!disabled) setMenu(layer.id);
                }}
                onPointerDown={(event) => event.stopPropagation()}
              >
                {expandable ? (
                  <button
                    type="button"
                    className="timeline-layer-disclosure"
                    data-testid={`timeline-expand-${layer.id}`}
                    aria-expanded={open}
                    aria-label={(open ? '收起 ' : '展开 ') + layer.name}
                    disabled={disabled}
                    onClick={toggleObjectExpanded}
                  >
                    {open ? (
                      <ChevronDown size={13} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={13} aria-hidden="true" />
                    )}
                  </button>
                ) : (
                  <span className="timeline-layer-disclosure-spacer" aria-hidden="true" />
                )}
                {rename?.id === layer.id ? (
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      execute(() => {
                        layerStore.rename(layer.id, rename.name);
                        setRename(null);
                      });
                    }}
                  >
                    <input
                      aria-label="图层名称"
                      value={rename.name}
                      onFocus={(event) => event.currentTarget.select()}
                      onChange={(event) =>
                        setRename({ id: layer.id, name: event.target.value })
                      }
                      onBlur={() => setRename(null)}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.stopPropagation();
                          setRename(null);
                        }
                      }}
                      autoFocus
                    />
                  </form>
                ) : (
                  <button
                    type="button"
                    className="timeline-layer-name"
                    aria-pressed={selected}
                    title={layer.name}
                    disabled={disabled}
                    onClick={pick}
                    onDoubleClick={() => {
                      if (!background && !layer.locked && !disabled) {
                        setRename({ id: layer.id, name: layer.name });
                      }
                    }}
                  >
                    <Icon size={14} aria-hidden="true" />
                    <span>{layer.name}</span>
                  </button>
                )}
                {!open && attachmentRows.length > 0 ? (
                  <button type="button" className="timeline-layer-disclosure timeline-attachment-badge"
                    aria-label="展开部件换件轨道" title="展开部件换件轨道" disabled={disabled}
                    onClick={toggleObjectExpanded}>
                    <Replace size={12} aria-hidden="true" />
                  </button>
                ) : null}
                <div className="timeline-layer-quick-toggles">
                  {!background && layer.source.kind !== 'control' ? (
                    <button
                      type="button"
                      className="timeline-layer-toggle"
                      aria-label={layer.visible ? `隐藏 ${layer.name}` : `显示 ${layer.name}`}
                      title={layer.visible ? '隐藏图层' : '显示图层'}
                      aria-pressed={!layer.visible}
                      disabled={disabled || layer.locked}
                      onClick={() => execute(() => layerStore.setVisible(layer.id, !layer.visible))}
                    >
                      {layer.visible ? (
                        <Eye size={12} aria-hidden="true" />
                      ) : (
                        <EyeOff size={12} aria-hidden="true" />
                      )}
                    </button>
                  ) : null}
                  {!background ? (
                    <button
                      type="button"
                      className="timeline-layer-toggle"
                      aria-label={layer.locked ? `解锁 ${layer.name}` : `锁定 ${layer.name}`}
                      title={layer.locked ? '解锁图层' : '锁定图层'}
                      aria-pressed={layer.locked}
                      disabled={disabled}
                      onClick={() => execute(() => layerStore.setLocked(layer.id, !layer.locked))}
                    >
                      {layer.locked ? (
                        <Lock size={12} aria-hidden="true" />
                      ) : (
                        <Unlock size={12} aria-hidden="true" />
                      )}
                    </button>
                  ) : null}
                </div>
                <Menu.Root
                  open={menuOpen}
                  onOpenChange={(value) => setMenu(value ? layer.id : null)}
                >
                  <Menu.Trigger asChild>
                    <button
                      type="button"
                      className="timeline-layer-menu"
                      aria-label={'图层操作 ' + layer.name}
                      disabled={disabled}
                    >
                      <MoreHorizontal size={14} aria-hidden="true" />
                    </button>
                  </Menu.Trigger>
                  <Menu.Portal>
                    <Menu.Content
                      className="workbench-menu"
                      align="end"
                      onCloseAutoFocus={(event) => {
                        if (rename?.id === layer.id) event.preventDefault();
                      }}
                    >
                      <Menu.Item
                        disabled={background || layer.locked}
                        onSelect={() => setRename({ id: layer.id, name: layer.name })}
                      >
                        重命名
                      </Menu.Item>
                      <Menu.Item
                        disabled={background || layer.locked || layer.source.kind === 'control'}
                        onSelect={() =>
                          execute(() => layerStore.setVisible(layer.id, !layer.visible))
                        }
                      >
                        {layer.visible ? (
                          <EyeOff size={14} aria-hidden="true" />
                        ) : (
                          <Eye size={14} aria-hidden="true" />
                        )}
                        {layer.visible ? '隐藏图层' : '显示图层'}
                      </Menu.Item>
                      {showVisibility && (
                        <Menu.Item disabled={layer.locked || playbackActive}
                          onSelect={() => execute(() => layerStore.setVisibleAtTime(layer.id, frame, !visibleHere))}>
                          {visibleHere ? '从此帧隐藏' : '从此帧显示'}
                        </Menu.Item>
                      )}
                      {visibilityKey && (
                        <Menu.Item disabled={layer.locked || playbackActive}
                          onSelect={() => execute(() => layerStore.removeVisibilityEvent(layer.id, visibilityKey.id))}>
                          删除此帧显隐
                        </Menu.Item>
                      )}
                      {offerHold && (
                        <Menu.Item disabled={layer.locked || playbackActive}
                          onSelect={() => execute(() => layerStore.holdMotion(layer.id, holdFrom, holdTo))}>
                          {loop?.enabled ? `在循环区间停 ${frameIndexForTimeMs(holdTo) - frameIndexForTimeMs(holdFrom)} 帧` : '从此帧停 4 帧'}
                        </Menu.Item>
                      )}
                      <Menu.Item
                        disabled={background}
                        onSelect={() =>
                          execute(() => layerStore.setLocked(layer.id, !layer.locked))
                        }
                      >
                        {layer.locked ? (
                          <Unlock size={14} aria-hidden="true" />
                        ) : (
                          <Lock size={14} aria-hidden="true" />
                        )}
                        {layer.locked ? '解锁图层' : '锁定图层'}
                      </Menu.Item>
                      {openIntentEditor && layer.source.kind === 'character' ? (
                        <Menu.Item disabled={layer.locked} onSelect={() => openIntentEditor({ kind: 'action', layerId: layer.id })}>
                          安排待绑定动作
                        </Menu.Item>
                      ) : null}
                      {canAddKey ? (
                        <Menu.Item
                          disabled={layerCompositeKeyTimes(layer).includes(frame)}
                          onSelect={() => {
                            if (positionAuthoringSessionStore.getSnapshot()) return;
                            pick();
                            timelineUiStore.setTrackExpanded(scopeKey, layer.id, true);
                            execute(() => addLayerMotionKey(snapshot, shot, layer));
                          }}
                        >
                          添加关键帧
                        </Menu.Item>
                      ) : null}
                      {openCurve && keys.length > 1 ? (
                        <Menu.Item
                          onSelect={() => {
                            pick();
                            timelineUiStore.setTrackExpanded(scopeKey, layer.id, true);
                            openCurve();
                          }}
                        >
                          属性曲线
                        </Menu.Item>
                      ) : null}
                    </Menu.Content>
                  </Menu.Portal>
                </Menu.Root>
              </div>
              <div
                className="timeline-lane-content"
                data-track-content="layer-summary"
                data-layer-id={layer.id}
                style={{ width: trackWidth }}
                onDragOver={actionWorkbench && !disabled && !playbackActive && !authoringSuspended &&
                  !background && !layer.locked ? (event) => {
                    if (!hasActionPresetDrag(event.dataTransfer)) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'copy';
                  } : undefined}
                onDrop={actionWorkbench && !disabled && !playbackActive && !authoringSuspended &&
                  !background && !layer.locked ? (event) => {
                    if (!hasActionPresetDrag(event.dataTransfer)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    const presetId = readActionPresetDrag(event.dataTransfer);
                    const offset = event.clientX - event.currentTarget.getBoundingClientRect().left;
                    const dropTime = resolveTimelineFrameTime(
                      pxToTime(offset, pixelsPerMs), shot.durationMs - 1, snapshot.project.fps,
                    );
                    if (!presetId || !actionWorkbench.openPreset(presetId, layer.id, dropTime)) {
                      setError('动作拖放已过期，或目标不适用。');
                    }
                  } : undefined}
              >
                {keys.map((time) => {
                  const leafRefs = expandLayerSummaryKeyToLeafRefs(layer, time).filter((ref) =>
                    !characterScope || isTimelineTargetInCharacterScope(ref.target, characterScope));
                  const summaryState = resolveSummaryKeySelectionState(leafRefs, selectedTimeIds);
                  const rootSelected = selected && selectedRootKeyTimes.includes(time);
                  const isFull = summaryState === 'full' || (leafRefs.length === 0 && rootSelected);
                  const isPartial = summaryState === 'partial';
                  return (
                    <button
                      type="button"
                      key={time}
                      className="timeline-layer-key"
                      data-testid="timeline-summary-key"
                      data-timeline-summary-keys={leafRefs.map(timelineTimeSelectionKey).join(' ')}
                      data-layer-id={layer.id}
                      data-time-ms={time}
                      data-selected={isFull ? 'true' : 'false'}
                      data-partial={isPartial ? 'true' : 'false'}
                      data-current={currentTimeMs === time}
                      style={{ left: timeToPx(time, pixelsPerMs) }}
                      disabled={disabled}
                      aria-label={
                        layer.name +
                        '关键帧 ' +
                        formatTimelineReadout(time, timeDisplayMode)
                      }
                      title={formatTimelineReadout(time, timeDisplayMode)}
                      onPointerDown={(event) => startKeyDrag(event, time, leafRefs)}
                      onPointerMove={moveKeyDrag}
                      onPointerUp={endKeyDrag}
                      onPointerCancel={endKeyDrag}
                      onLostPointerCapture={endKeyDrag}
                      onClick={(event) => handleSummaryKeyClick(event, layer, leafRefs, time)}
                      onDoubleClick={(event) => {
                        event.stopPropagation();
                        if (!isCurrent() || disabled) return;
                        timelineUiStore.seek(time, shot.durationMs);
                      }}
                    >
                      <i />
                    </button>
                  );
                })}
                {actions.length > 0 ? (
                  <CharacterActionLane
                    layer={layer}
                    shot={shot}
                    snapshot={snapshot}
                    events={actions}
                    selectedActionId={selected ? selectedActionId : null}
                    pixelsPerMs={pixelsPerMs}
                    disabled={disabled}
                    selectLayer={() => {
                      selectLayer(layer);
                    }}
                    openInspector={openInspector}
                  />
                ) : null}
              </div>
            </div>

            {openIntentEditor && intentions.length ? <div className="timeline-lane creative-intent-lane">
              <span className="timeline-lane-label"><span className="timeline-lane-label-text">待绑定动作</span></span>
              <div className="timeline-lane-content" style={{ width: trackWidth }}>
                {intentions.map(intent => <CreativeIntentMarker key={intent.id} intent={intent} disabled={disabled}
                  pixelsPerMs={pixelsPerMs} onClick={() => openIntentEditor({ id: intent.id })} />)}
              </div>
            </div> : null}
            {open ? (
              <div
                className="timeline-layer-children"
                data-testid={`timeline-layer-children-${layer.id}`}
              >
                {propertyGroups.map((group) => {
                  const groupOpen = expandedSet.has(group.groupId);
                  return (
                    <div
                      key={group.groupId}
                      className="timeline-property-group"
                      data-testid="timeline-property-group"
                      data-group-id={group.groupId}
                    >
                      <div className="timeline-lane timeline-detail-lane timeline-property-group-row">
                        <div
                          className="timeline-lane-label timeline-sub-label"
                          onPointerDown={(event) => event.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="timeline-layer-disclosure"
                            data-testid={`timeline-expand-${group.groupId}`}
                            aria-expanded={groupOpen}
                            aria-label={(groupOpen ? '收起 ' : '展开 ') + group.label}
                            disabled={disabled}
                            onClick={() =>
                              timelineUiStore.toggleTrackExpanded(scopeKey, group.groupId)
                            }
                          >
                            {groupOpen ? (
                              <ChevronDown size={12} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={12} aria-hidden="true" />
                            )}
                          </button>
                          <span className="timeline-sub-label-text" title={group.label}>
                            {group.label}
                          </span>
                        </div>
                        <div
                          className="timeline-lane-content"
                          data-track-content="property-group"
                          data-group-id={group.groupId}
                          style={{ width: trackWidth }}
                        >
                          {group.summaryTimesMs.map((time) => {
                            const leafRefs = expandGroupSummaryKeyToLeafRefs(group, time);
                            const summaryState = resolveSummaryKeySelectionState(
                              leafRefs,
                              selectedTimeIds,
                            );
                            return (
                              <button
                                type="button"
                                key={time}
                                className="timeline-layer-key timeline-group-summary-key"
                                data-testid="timeline-group-summary-key"
                                data-timeline-summary-keys={leafRefs.map(timelineTimeSelectionKey).join(' ')}
                                data-group-id={group.groupId}
                                data-time-ms={time}
                                data-selected={summaryState === 'full' ? 'true' : 'false'}
                                data-partial={summaryState === 'partial' ? 'true' : 'false'}
                                data-current={currentTimeMs === time}
                                style={{ left: timeToPx(time, pixelsPerMs) }}
                                disabled={disabled}
                                aria-label={`${layer.name} ${group.label} ${formatTimelineReadout(time, timeDisplayMode)}`}
                                title={formatTimelineReadout(time, timeDisplayMode)}
                                onPointerDown={(event) => startKeyDrag(event, time, leafRefs)}
                                onPointerMove={moveKeyDrag}
                                onPointerUp={endKeyDrag}
                                onPointerCancel={endKeyDrag}
                                onLostPointerCapture={endKeyDrag}
                                onClick={(event) =>
                                  handleSummaryKeyClick(event, layer, leafRefs, time)
                                }
                                onDoubleClick={(event) => {
                                  event.stopPropagation();
                                  if (!isCurrent() || disabled) return;
                                  timelineUiStore.seek(time, shot.durationMs);
                                }}
                              >
                                <i />
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {groupOpen
                        ? group.propertyRows.map((row) => (
                            <ContextMenu.Root key={row.rowId}>
                              <ContextMenu.Trigger asChild>
                                <div
                                  className="timeline-lane timeline-detail-lane timeline-property-row"
                                  data-testid="timeline-property-row"
                                  data-row-id={row.rowId}
                                  data-layer-id={layer.id}
                                  data-property={row.property}
                                >
                                  <div
                                    className="timeline-lane-label timeline-leaf-label"
                                    onPointerDown={(event) => event.stopPropagation()}
                                  >
                                    <span className="timeline-leaf-label-text" title={row.label}>
                                      {row.label}
                                    </span>
                                    <span className="timeline-leaf-unit">{row.unit}</span>
                                  </div>
                                  <div
                                    className="timeline-lane-content"
                                    data-track-content="property-row"
                                    data-row-id={row.rowId}
                                    style={{ width: trackWidth }}
                                  >
                                    {row.keys.map((keyEntry) => {
                                      const keyRef: Extract<
                                        TimelineTimeSelectionRef,
                                        { kind: 'property-key' }
                                      > = {
                                        kind: 'property-key',
                                        layerId: row.layerId,
                                        target: row.target,
                                        property: row.property,
                                        timeMs: keyEntry.timeMs,
                                      };
                                      const keyId = timelineTimeSelectionKey(keyRef);
                                      const isKeySelected = selectedTimeIds.has(keyId);
                                      const isDraggingKey =
                                        dragPreview &&
                                        dragPreview.keys.some(
                                          (k) => discretePropertyKeyId(k) === discretePropertyKeyId(keyRef),
                                        );
                                      const previewTimeMs =
                                        isDraggingKey && dragPreview.deltaFrames !== 0
                                          ? frameTimeMs(
                                              Math.max(
                                                0,
                                                frameIndexForTimeMs(keyEntry.timeMs) +
                                                  dragPreview.deltaFrames,
                                              ),
                                            )
                                          : null;

                                      return (
                                        <span key={keyEntry.timeMs} className="timeline-key-slot">
                                          <button
                                            type="button"
                                            className="timeline-layer-key timeline-property-key"
                                            data-testid="timeline-property-key"
                                            data-key-id={keyId}
                                            data-layer-id={layer.id}
                                            data-property={row.property}
                                            data-time-ms={keyEntry.timeMs}
                                            data-interpolation={keyEntry.interpolationToNext}
                                            data-selected={isKeySelected ? 'true' : 'false'}
                                            data-current={currentTimeMs === keyEntry.timeMs}
                                            style={{ left: timeToPx(keyEntry.timeMs, pixelsPerMs) }}
                                            disabled={disabled}
                                            aria-label={`${layer.name} ${row.label} ${formatTimelineReadout(keyEntry.timeMs, timeDisplayMode)}`}
                                            title={`${row.label} · ${formatTimelineReadout(keyEntry.timeMs, timeDisplayMode)} · ${Number(keyEntry.value.toFixed(2))}${row.unit}`}
                                            onPointerDown={(event) =>
                                              startKeyDrag(event, keyEntry.timeMs, [keyRef])
                                            }
                                            onPointerMove={moveKeyDrag}
                                            onPointerUp={endKeyDrag}
                                            onPointerCancel={endKeyDrag}
                                            onLostPointerCapture={endKeyDrag}
                                            onClick={(event) =>
                                              handlePropertyKeyClick(event, layer, row, keyEntry.timeMs)
                                            }
                                            onContextMenu={() => {
                                              if (!isKeySelected) {
                                                selectionStore.selectTimeItems([keyRef], {
                                                  anchorId: keyId,
                                                });
                                              }
                                            }}
                                            onDoubleClick={(event) => {
                                              event.stopPropagation();
                                              if (!isCurrent() || disabled) return;
                                              timelineUiStore.seek(keyEntry.timeMs, shot.durationMs);
                                            }}
                                          >
                                            <i />
                                          </button>
                                          {previewTimeMs !== null ? (
                                            <span
                                              aria-hidden="true"
                                              className="timeline-key-drag-ghost"
                                              data-valid={dragPreview?.valid ? 'true' : 'false'}
                                              style={{ left: timeToPx(previewTimeMs, pixelsPerMs) }}
                                            >
                                              <i />
                                            </span>
                                          ) : null}
                                        </span>
                                      );
                                    })}
                                  </div>
                                </div>
                              </ContextMenu.Trigger>
                              <ContextMenu.Portal>
                                <ContextMenu.Content className="workbench-menu">
                                  <ContextMenu.Item
                                    disabled={disabled || layer.locked}
                                    onSelect={() =>
                                      execute(() => {
                                        const insertTime = resolveTimelineFrameTime(
                                          currentTimeMs,
                                          shot.durationMs,
                                        );
                                        commitInsertPropertyKeyAtTime(
                                          snapshot,
                                          projectInstanceId,
                                          shot.id,
                                          row.layerId,
                                          row.target,
                                          row.property,
                                          insertTime,
                                        );
                                      })
                                    }
                                  >
                                    <Plus size={13} aria-hidden="true" />
                                    在播放头插入关键帧
                                  </ContextMenu.Item>
                                  <ContextMenu.Separator />
                                  <ContextMenu.Item
                                    disabled={disabled || activeEditableKeys.length === 0}
                                    onSelect={() =>
                                      execute(() => {
                                        copySelectedDiscreteKeys(
                                          snapshot.project,
                                          shot.id,
                                          activeEditableKeys,
                                        );
                                      })
                                    }
                                  >
                                    复制关键帧
                                  </ContextMenu.Item>
                                  <ContextMenu.Item
                                    disabled={disabled || !clipboardAvailable || layer.locked}
                                    onSelect={() =>
                                      execute(() => {
                                        const targetTime = resolveTimelineFrameTime(
                                          currentTimeMs,
                                          shot.durationMs,
                                        );
                                        commitPasteDiscreteKeys(
                                          snapshot,
                                          projectInstanceId,
                                          shot.id,
                                          targetTime,
                                        );
                                      })
                                    }
                                  >
                                    粘贴到播放头
                                  </ContextMenu.Item>
                                  <ContextMenu.Item
                                    disabled={disabled || activeEditableKeys.length === 0}
                                    onSelect={() =>
                                      execute(() => {
                                        commitDuplicateDiscreteKeys(
                                          snapshot,
                                          projectInstanceId,
                                          shot.id,
                                          activeEditableKeys,
                                        );
                                      })
                                    }
                                  >
                                    创建副本
                                  </ContextMenu.Item>
                                  <ContextMenu.Separator />
                                  {INTERPOLATION_ITEMS.map(([interp, label]) => (
                                    <ContextMenu.Item
                                      key={interp}
                                      disabled={disabled || activeEditableKeys.length === 0}
                                      onSelect={() =>
                                        execute(() => {
                                          commitDiscreteKeyEasing(
                                            snapshot,
                                            projectInstanceId,
                                            shot.id,
                                            activeEditableKeys,
                                            interp,
                                          );
                                        })
                                      }
                                    >
                                      插值：{label}
                                    </ContextMenu.Item>
                                  ))}
                                  <ContextMenu.Separator />
                                  {openGraph ? (
                                    <ContextMenu.Item onSelect={openGraph}>
                                      在曲线图中编辑
                                    </ContextMenu.Item>
                                  ) : null}
                                  {openCurve ? (
                                    <ContextMenu.Item
                                      onSelect={() => {
                                        pick();
                                        openCurve();
                                      }}
                                    >
                                      打开缓动面板
                                    </ContextMenu.Item>
                                  ) : null}
                                  <ContextMenu.Separator />
                                  <ContextMenu.Item
                                    data-danger="true"
                                    disabled={disabled || activeEditableKeys.length === 0}
                                    onSelect={() =>
                                      execute(() => {
                                        commitDiscreteKeyDelete(
                                          snapshot,
                                          projectInstanceId,
                                          shot.id,
                                          activeEditableKeys,
                                        );
                                      })
                                    }
                                  >
                                    删除选中关键帧
                                  </ContextMenu.Item>
                                </ContextMenu.Content>
                              </ContextMenu.Portal>
                            </ContextMenu.Root>
                          ))
                        : null}
                    </div>
                  );
                })}

                {attachmentRows.map(({ partId, label, points }) => (
                  <div key={partId} className="timeline-lane timeline-detail-lane timeline-property-row"
                    data-testid="timeline-part-attachment-row" data-layer-id={layer.id}>
                    <div className="timeline-lane-label timeline-sub-label" onPointerDown={(event) => event.stopPropagation()}>
                      <span className="timeline-sub-label-text" title={`${label} · 换件`}>{label} · 换件</span>
                    </div>
                    <div className="timeline-lane-content" data-track-content="part-attachment" style={{ width: trackWidth }}>
                      {points.map((point) => {
                        const ref = { kind: 'part-attachment' as const, layerId: layer.id, partId, eventId: point.id };
                        const pointSelected = selectedTimeIds.has(timelineTimeSelectionKey(ref));
                        const labelText = `${label} · ${point.attachment.kind === 'inherit' ? '继承实例基础' : '换件'} ${formatTimelineReadout(point.startMs, timeDisplayMode)}`;
                        return (
                          <button key={point.id} type="button" className="timeline-layer-key timeline-part-attachment-point"
                            data-testid="timeline-part-attachment-point" data-timeline-attachment-id={point.id}
                            data-timeline-clip-layer={layer.id} data-timeline-attachment-part={partId}
                            data-start-ms={point.startMs} data-selected={pointSelected}
                            data-current={frame === point.startMs} data-attachment-kind={point.attachment.kind}
                            style={{ left: timeToPx(point.startMs, pixelsPerMs) }}
                            aria-label={labelText} aria-pressed={pointSelected}
                            title={labelText} disabled={disabled}
                            onClick={(event) => {
                              if (!isCurrent() || disabled || event.ctrlKey || event.metaKey || event.shiftKey) return;
                              selectionStore.selectTimeItems([ref]);
                              if (characterScope && (characterScope.selection?.kind !== 'part' ||
                                  !characterScope.selection.ids.includes(partId))) {
                                selectionStore.selectCharacterInstanceItem('part', partId);
                              }
                              timelineUiStore.setFocusedTrackLayerId(layer.id);
                              timelineUiStore.seek(point.startMs, shot.durationMs);
                            }}>
                            <i aria-hidden="true" />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}

                {opacityRow ? (
                  <div
                    className="timeline-lane timeline-detail-lane timeline-property-row"
                    data-testid="timeline-opacity-row"
                    data-layer-id={layer.id}
                  >
                    <div
                      className="timeline-lane-label timeline-sub-label"
                      onPointerDown={(event) => event.stopPropagation()}
                    >
                      <span className="timeline-sub-label-text">{opacityRow.label}</span>
                    </div>
                    <div
                      className="timeline-lane-content"
                      data-track-content="opacity-row"
                      style={{ width: trackWidth }}
                    >
                      {opacityRow.events.map((eventItem) => (
                        <div
                          key={eventItem.id}
                          className="timeline-opacity-span"
                          style={{
                            left: timeToPx(eventItem.startMs, pixelsPerMs),
                            width: Math.max(
                              8,
                              timeToPx(eventItem.endMs - eventItem.startMs, pixelsPerMs),
                            ),
                          }}
                          title={`透明度 ${Math.round(eventItem.from * 100)}% → ${Math.round(eventItem.to * 100)}%`}
                        />
                      ))}
                    </div>
                  </div>
                ) : null}

                {hasDepthKeys ? (
                  <ShotCameraLane
                    key={`${shot.id}:${layer.id}:depth`}
                    shot={shot}
                    snapshot={snapshot}
                    depthLayer={layer}
                    currentTimeMs={currentTimeMs}
                    pixelsPerMs={pixelsPerMs}
                    trackWidth={trackWidth}
                    disabled={Boolean(productPreviewOpen)}
                  />
                ) : null}

                {hasParentKeys ? (
                  <LayerParentLane
                    key={`${shot.id}:${layer.id}:parent`}
                    shot={shot}
                    snapshot={snapshot}
                    layer={layer}
                    currentTimeMs={currentTimeMs}
                    pixelsPerMs={pixelsPerMs}
                    trackWidth={trackWidth}
                    disabled={Boolean(productPreviewOpen)}
                  />
                ) : null}

                {positionLane ? (
                  <PositionLane
                    productPreviewOpen={productPreviewOpen}
                    key={`${shot.id}:${layer.id}:position`}
                    currentTimeMs={currentTimeMs}
                    layer={positionLane.layer}
                    pixelsPerMs={pixelsPerMs}
                    shot={shot}
                    trackWidth={trackWidth}
                    snapshot={snapshot}
                  />
                ) : null}

                {layer.source.kind === 'character' ? (
                  <>
                    <CharacterMotionLane
                      key={`${shot.id}:${layer.id}:char-motion`}
                      project={snapshot.project}
                      shot={shot}
                      layerId={layer.id}
                      pixelsPerMs={pixelsPerMs}
                      currentTimeMs={currentTimeMs}
                      trackWidth={trackWidth}
                      toolbarHost={selected ? motionToolbarHost : null}
                      productPreviewOpen={productPreviewOpen}
                      playbackActive={playbackActive}
                      authoringSuspended={authoringSuspended}
                    />
                    <MouthPoseLane
                      key={`${snapshot.project.id}/${shot.id}/${layer.id}`}
                      project={snapshot.project}
                      shot={shot}
                      layerId={layer.id}
                      pixelsPerMs={pixelsPerMs}
                      currentTimeMs={currentTimeMs}
                      trackWidth={trackWidth}
                      disabled={Boolean(productPreviewOpen)}
                    />
                  </>
                ) : (
                  <LayerMotionLane
                    key={`${shot.id}:${layer.id}:layer-motion`}
                    snapshot={snapshot}
                    shot={shot}
                    layerId={layer.id}
                    pixelsPerMs={pixelsPerMs}
                    currentTimeMs={currentTimeMs}
                    trackWidth={trackWidth}
                    toolbarHost={selected ? motionToolbarHost : null}
                    productPreviewOpen={productPreviewOpen}
                    playbackActive={playbackActive}
                    authoringSuspended={authoringSuspended}
                  />
                )}
              </div>
            ) : null}
          </div>
        );
      })}
      {dragPreview && !dragPreview.valid && dragPreview.message ? (
        <span role="alert" className="timeline-layer-error">
          {dragPreview.message}
        </span>
      ) : null}
      {error && !conflictPrompt ? (
        <span role="alert" className="timeline-layer-error">
          {error}
        </span>
      ) : null}
    </div>
  );
}
