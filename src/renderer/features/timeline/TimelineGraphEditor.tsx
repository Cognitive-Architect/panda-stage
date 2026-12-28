import './timelineGraphEditor.css';
import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  Eye,
  EyeOff,
  Focus,
  Maximize2,
  Scale,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  animationTargetIdentity,
  discretePropertyKeyId,
  editAnimationPropertyKey,
  frameIndexForTimeMs,
  frameTimeMs,
  setDiscretePropertyKeysValue,
  type AnimationBezier,
  type AnimationKey,
  type DiscretePropertyKeyRef,
  type Shot,
} from '../../../domain';
import {
  editorProjectStore,
  type EditorProjectSnapshot,
} from '../../stores/EditorProjectStore';
import {
  selectionStore,
  timelineTimeSelectionKey,
  type TimelineTimeSelectionRef,
} from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { NumericField } from '../../ui/NumericField';
import { AnimationCurveDraftDispatch } from './AnimationCurveDraft';
import { snapBezierHandleY } from './curveHandleSnapping';
import {
  commitDiscreteKeyEasing,
  commitDiscreteKeyMove,
  commitDiscreteKeyValues,
  previewDiscreteKeyMove,
  selectRemappedDiscreteKeys,
} from './dopeSheetEditing';
import { partitionSelectedPropertyKeysByVisibility } from './dopeSheetSelection';
import {
  arePropertiesValueCompatible,
  bezierHandlesToWorld,
  collectShotGraphCurveTracks,
  computeCurveLocalRange,
  computeValueGraphBounds,
  generateValueGridTicks,
  GRAPH_BEZIER_PRESETS,
  graphYToValue,
  normalizeDisplayValue,
  sampleValueGraphTrack,
  valueToGraphY,
  worldHandleToBezier,
  type ValueGraphCurveTrack,
  type ValueGraphViewportBounds,
} from './graphEditorMath';
import { formatTimelineReadout, pxToTime, timeToPx, type TimelineTimeDisplayMode } from './timeGeometry';
import { timelineUiStore } from './timelineUiStore';

const GRAPH_HEIGHT_PX = 188;

interface KeyDragState {
  readonly kind: 'key';
  readonly pointerId: number;
  readonly element: SVGSVGElement;
  readonly startClientX: number;
  readonly startClientY: number;
  readonly anchorKey: DiscretePropertyKeyRef;
  readonly keys: readonly DiscretePropertyKeyRef[];
  readonly allowVertical: boolean;
  readonly snapshot: EditorProjectSnapshot;
  readonly instanceId: number | null;
  readonly shotId: string;
  readonly bounds: ValueGraphViewportBounds;
  readonly normalizedCurveRange: { readonly min: number; readonly max: number } | null;
  deltaFrames: number;
  deltaValue: number;
  moved: boolean;
}

interface HandleDragState {
  readonly kind: 'handle';
  readonly pointerId: number;
  readonly element: SVGSVGElement;
  readonly curve: ValueGraphCurveTrack;
  readonly fromKey: AnimationKey;
  readonly toKey: AnimationKey;
  readonly which: 'first' | 'second';
  readonly initialBezier: AnimationBezier;
  readonly snapshot: EditorProjectSnapshot;
  readonly instanceId: number | null;
  readonly shotId: string;
  readonly bounds: ValueGraphViewportBounds;
  readonly normalizedCurveRange: { readonly min: number; readonly max: number } | null;
  bezier: AnimationBezier;
  moved: boolean;
}

type GraphDrag = KeyDragState | HandleDragState;

import { isTimelineTargetInCharacterScope, type TimelineCharacterScope } from './timelineTrackModel';

export interface TimelineGraphEditorProps {
  shot: Shot;
  snapshot: EditorProjectSnapshot;
  selectedLayerId: string | null;
  batchLayerIds: readonly string[];
  characterScope?: TimelineCharacterScope;
  currentTimeMs: number;
  timeDisplayMode: TimelineTimeDisplayMode;
  pixelsPerMs: number;
  trackWidth: number;
  disabled: boolean;
}

export function TimelineGraphEditor({
  shot,
  snapshot,
  selectedLayerId,
  batchLayerIds,
  characterScope,
  currentTimeMs,
  timeDisplayMode,
  pixelsPerMs,
  trackWidth,
  disabled,
}: TimelineGraphEditorProps): React.JSX.Element {
  const publishDraft = useContext(AnimationCurveDraftDispatch);
  const selectedTimeItems = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedTimeItems,
  );
  const selectedPropertyKeys = useMemo(
    () =>
      selectedTimeItems.filter(
        (item): item is Extract<TimelineTimeSelectionRef, { kind: 'property-key' }> =>
          item.kind === 'property-key',
      ),
    [selectedTimeItems],
  );
  const selectedKeyIds = useMemo(
    () => new Set(selectedPropertyKeys.map(discretePropertyKeyId)),
    [selectedPropertyKeys],
  );

  const [pinnedCurveIds, setPinnedCurveIds] = useState<readonly string[]>([]);
  const [hiddenCurveIds, setHiddenCurveIds] = useState<readonly string[]>([]);
  const [isolatedCurveId, setIsolatedCurveId] = useState<string | null>(null);
  const [normalizeDisplay, setNormalizeDisplay] = useState(false);
  const [customBounds, setCustomBounds] = useState<ValueGraphViewportBounds | null>(null);
  const [error, setError] = useState('');
  const [draftProject, setDraftProject] = useState<EditorProjectSnapshot['project'] | null>(null);

  const svgRef = useRef<SVGSVGElement>(null);
  const dragRef = useRef<GraphDrag | null>(null);
  const suppressDragClick = useRef(false);
  const instanceId = editorProjectStore.getProjectInstanceId();

  const liveShot = useMemo(() => {
    const source = draftProject ?? snapshot.project;
    return source.shots.find((s) => s.id === shot.id) ?? shot;
  }, [draftProject, shot, snapshot.project]);

  const allCurves = useMemo(() => collectShotGraphCurveTracks(liveShot).filter((curve) =>
    !characterScope || isTimelineTargetInCharacterScope(curve.target, characterScope)), [liveShot, characterScope]);

  // Default curves: tracks on selected layer(s) or containing selected keys, plus pinned curves.
  const activeLayerIds = useMemo(() => {
    const set = new Set<string>(batchLayerIds);
    if (selectedLayerId) set.add(selectedLayerId);
    for (const k of selectedPropertyKeys) set.add(k.layerId);
    return set;
  }, [batchLayerIds, selectedLayerId, selectedPropertyKeys]);

  const displayedCurves = useMemo(() => {
    const pinnedSet = new Set(pinnedCurveIds);
    const matching = allCurves.filter(
      (c) => activeLayerIds.has(c.layerId) || pinnedSet.has(c.curveId),
    );
    return matching.length > 0 ? matching : allCurves.slice(0, 6);
  }, [activeLayerIds, allCurves, pinnedCurveIds]);

  const hiddenSet = useMemo(() => new Set(hiddenCurveIds), [hiddenCurveIds]);
  const visibleCurves = useMemo(() => {
    if (isolatedCurveId && displayedCurves.some((c) => c.curveId === isolatedCurveId)) {
      return displayedCurves.filter((c) => c.curveId === isolatedCurveId);
    }
    return displayedCurves.filter((c) => !hiddenSet.has(c.curveId));
  }, [displayedCurves, hiddenSet, isolatedCurveId]);
  const editableCurveScope = JSON.stringify(
    visibleCurves.filter((curve) => !curve.locked).map((curve) => curve.curveId),
  );
  const visibleEditableKeyIds = useMemo(
    () => new Set(visibleCurves.flatMap((curve) =>
      curve.locked ? [] : curve.track.keys.map((key) =>
        discretePropertyKeyId({
          layerId: curve.layerId,
          target: curve.target,
          property: curve.property,
          timeMs: key.timeMs,
        }),
      ),
    )),
    [visibleCurves],
  );
  const editableSelectedKeys = partitionSelectedPropertyKeysByVisibility(
    selectedPropertyKeys,
    visibleEditableKeyIds,
  ).visible;

  const addableCurves = useMemo(() => {
    const shown = new Set(displayedCurves.map((c) => c.curveId));
    return allCurves.filter((c) => !shown.has(c.curveId));
  }, [allCurves, displayedCurves]);

  const autoBounds = useMemo(
    () => computeValueGraphBounds(visibleCurves, { normalize: normalizeDisplay }),
    [visibleCurves, normalizeDisplay],
  );
  const bounds = normalizeDisplay ? autoBounds : (customBounds ?? autoBounds);
  const gridTicks = useMemo(() => generateValueGridTicks(bounds, 5), [bounds]);

  const cancelDrag = () => {
    const active = dragRef.current;
    dragRef.current = null;
    if (active && active.element.hasPointerCapture(active.pointerId)) {
      active.element.releasePointerCapture(active.pointerId);
    }
    setDraftProject(null);
    publishDraft?.(null);
  };

  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && dragRef.current) {
        event.preventDefault();
        cancelDrag();
      }
    };
    const onBlur = () => {
      if (dragRef.current) cancelDrag();
    };
    window.addEventListener('keydown', onEscape, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onEscape, true);
      window.removeEventListener('blur', onBlur);
      cancelDrag();
    };
  }, [shot.id, snapshot.revision, disabled, editableCurveScope]);

  const singleSelectedKey = editableSelectedKeys.length === 1 ? editableSelectedKeys[0]! : null;
  const singleSelectedCurve = singleSelectedKey
    ? visibleCurves.find(
        (c) =>
          c.layerId === singleSelectedKey.layerId &&
          c.property === singleSelectedKey.property &&
          animationTargetIdentity(c.target) === animationTargetIdentity(singleSelectedKey.target),
      ) ?? null
    : null;
  const singleSelectedKeyData = singleSelectedKey && singleSelectedCurve
    ? singleSelectedCurve.track.keys.find((k) => k.timeMs === singleSelectedKey.timeMs) ?? null
    : null;

  const isCurrent = () =>
    editorProjectStore.getSnapshot() === snapshot &&
    editorProjectStore.getProjectInstanceId() === instanceId &&
    shotStore.getCurrentShotId() === shot.id;

  const runAction = (fn: () => void) => {
    if (!isCurrent() || disabled) return;
    try {
      fn();
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '曲线编辑失败。');
    }
  };

  const fitAll = () => {
    setNormalizeDisplay(false);
    setCustomBounds(computeValueGraphBounds(visibleCurves));
  };

  const fitSelected = () => {
    if (selectedPropertyKeys.length === 0) {
      fitAll();
      return;
    }
    const onlyTimes = new Map<string, Set<number>>();
    for (const k of selectedPropertyKeys) {
      const curve = visibleCurves.find(
        (c) => c.layerId === k.layerId && c.property === k.property,
      );
      if (!curve) continue;
      let set = onlyTimes.get(curve.curveId);
      if (!set) {
        set = new Set();
        onlyTimes.set(curve.curveId, set);
      }
      set.add(k.timeMs);
    }
    if (onlyTimes.size === 0) {
      fitAll();
      return;
    }
    setNormalizeDisplay(false);
    setCustomBounds(computeValueGraphBounds(visibleCurves, { onlyTimesByCurve: onlyTimes }));
  };

  const zoomVertical = (factor: number) => {
    setNormalizeDisplay(false);
    const center = (bounds.minVal + bounds.maxVal) / 2;
    const halfSpan = Math.max(0.05, ((bounds.maxVal - bounds.minVal) / 2) * factor);
    setCustomBounds({ minVal: center - halfSpan, maxVal: center + halfSpan });
  };

  const startKeyDrag = (
    event: React.PointerEvent<SVGCircleElement>,
    curve: ValueGraphCurveTrack,
    keyEntry: AnimationKey,
  ) => {
    if (!isCurrent() || disabled || curve.locked || !event.isPrimary || event.button !== 0) return;
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    const svg = svgRef.current;
    if (!svg) return;
    event.stopPropagation();

    const ref: DiscretePropertyKeyRef = {
      layerId: curve.layerId,
      target: curve.target,
      property: curve.property,
      timeMs: keyEntry.timeMs,
    };
    const isAlreadySelected = selectedKeyIds.has(discretePropertyKeyId(ref));
    const activeKeys = isAlreadySelected && editableSelectedKeys.length > 0
      ? editableSelectedKeys
      : [ref];
    const allowVertical = arePropertiesValueCompatible(activeKeys.map((k) => k.property));

    svg.setPointerCapture(event.pointerId);
    dragRef.current = {
      kind: 'key',
      pointerId: event.pointerId,
      element: svg,
      startClientX: event.clientX,
      startClientY: event.clientY,
      anchorKey: ref,
      keys: activeKeys,
      allowVertical,
      snapshot,
      instanceId,
      shotId: shot.id,
      bounds,
      normalizedCurveRange: normalizeDisplay ? computeCurveLocalRange(curve.track) : null,
      deltaFrames: 0,
      deltaValue: 0,
      moved: false,
    };
  };

  const startHandleDrag = (
    event: React.PointerEvent<SVGCircleElement>,
    curve: ValueGraphCurveTrack,
    fromKey: AnimationKey,
    toKey: AnimationKey,
    which: 'first' | 'second',
    initialBezier: AnimationBezier,
  ) => {
    if (!isCurrent() || disabled || curve.locked || !event.isPrimary || event.button !== 0) return;
    const svg = svgRef.current;
    if (!svg) return;
    event.stopPropagation();

    svg.setPointerCapture(event.pointerId);
    dragRef.current = {
      kind: 'handle',
      pointerId: event.pointerId,
      element: svg,
      curve,
      fromKey,
      toKey,
      which,
      initialBezier,
      snapshot,
      instanceId,
      shotId: shot.id,
      bounds,
      normalizedCurveRange: normalizeDisplay ? computeCurveLocalRange(curve.track) : null,
      bezier: initialBezier,
      moved: false,
    };
  };

  const handleSvgPointerMove = (event: React.PointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    const svg = svgRef.current;
    if (!drag || !svg || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();

    if (drag.kind === 'key') {
      const dx = event.clientX - drag.startClientX;
      const dy = event.clientY - drag.startClientY;
      if (!drag.moved && Math.max(Math.abs(dx), Math.abs(dy)) < 3) return;
      drag.moved = true;

      const lockHorizontal = event.shiftKey && Math.abs(dx) >= Math.abs(dy);
      const lockVertical = event.shiftKey && Math.abs(dy) > Math.abs(dx);

      const rawDeltaMs =
        !lockVertical && pixelsPerMs > 0
          ? pxToTime(Math.abs(dx), pixelsPerMs) * Math.sign(dx)
          : 0;
      const targetAnchorTime = Math.max(
        0,
        Math.min(shot.durationMs, drag.anchorKey.timeMs + rawDeltaMs),
      );
      const nextDeltaFrames =
        !lockVertical && drag.anchorKey.timeMs > 0
          ? frameIndexForTimeMs(targetAnchorTime) - frameIndexForTimeMs(drag.anchorKey.timeMs)
          : 0;

      let nextDeltaValue = 0;
      if (!lockHorizontal && drag.allowVertical) {
        const y0 = graphYToValue(0, drag.bounds, GRAPH_HEIGHT_PX);
        const y1 = graphYToValue(dy, drag.bounds, GRAPH_HEIGHT_PX);
        const rawDelta = y1 - y0;
        nextDeltaValue = drag.normalizedCurveRange
          ? rawDelta * (drag.normalizedCurveRange.max - drag.normalizedCurveRange.min)
          : rawDelta;
      }

      drag.deltaFrames = nextDeltaFrames;
      drag.deltaValue = nextDeltaValue;

      try {
        let previewProj = drag.snapshot.project;
        let activeKeys = drag.keys;
        if (nextDeltaFrames !== 0) {
          const moved = previewDiscreteKeyMove(previewProj, drag.shotId, activeKeys, nextDeltaFrames);
          if (!moved.ok) {
            setError(moved.message);
            return;
          }
          previewProj = moved.project;
          activeKeys = moved.remappedKeys;
        }
        if (Math.abs(nextDeltaValue) > 1e-6 && drag.allowVertical) {
          previewProj = setDiscretePropertyKeysValue(previewProj, {
            shotId: drag.shotId,
            keys: activeKeys,
            mode: 'delta',
            value: nextDeltaValue,
          });
        }
        setError('');
        setDraftProject(previewProj);
        publishDraft?.({
          project: previewProj,
          projectInstanceId: drag.instanceId,
          revision: drag.snapshot.revision,
          shotId: drag.shotId,
          layerId: drag.anchorKey.layerId,
          timeMs: frameTimeMs(
            Math.max(0, frameIndexForTimeMs(drag.anchorKey.timeMs) + nextDeltaFrames),
          ),
        });
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '预览关键帧修改失败。');
      }
      return;
    }

    // Handle drag
    const rect = svg.getBoundingClientRect();
    const xPx = event.clientX - rect.left;
    const yPx = event.clientY - rect.top;
    const worldTimeMs = pxToTime(xPx, pixelsPerMs);
    let worldValue = graphYToValue(yPx, drag.bounds, GRAPH_HEIGHT_PX);
    if (drag.normalizedCurveRange) {
      worldValue =
        drag.normalizedCurveRange.min +
        worldValue * (drag.normalizedCurveRange.max - drag.normalizedCurveRange.min);
    }
    const nextBezier = worldHandleToBezier(
      drag.fromKey,
      drag.toKey,
      drag.bezier,
      drag.which,
      worldTimeMs,
      worldValue,
    );
    if (!nextBezier) return;
    const snapped: AnimationBezier =
      drag.which === 'first'
        ? { ...nextBezier, y1: snapBezierHandleY(nextBezier.y1, event.shiftKey) }
        : { ...nextBezier, y2: snapBezierHandleY(nextBezier.y2, event.shiftKey) };
    drag.bezier = snapped;
    drag.moved = true;

    try {
      const previewProj = editAnimationPropertyKey(
        drag.snapshot.project,
        {
          shotId: drag.shotId,
          target: drag.curve.target,
          property: drag.curve.property,
          keyTimeMs: drag.fromKey.timeMs,
        },
        { curveToNext: { bezier: snapped } },
        editorProjectStore.ownsValidatedSnapshot,
      );
      setError('');
      setDraftProject(previewProj);
      publishDraft?.({
        project: previewProj,
        projectInstanceId: drag.instanceId,
        revision: drag.snapshot.revision,
        shotId: drag.shotId,
        layerId: drag.curve.layerId,
        timeMs: Math.round((drag.fromKey.timeMs + drag.toKey.timeMs) / 2),
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法调整贝塞尔手柄。');
    }
  };

  const handleSvgPointerEnd = (event: React.PointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const wasPointerUp = event.type === 'pointerup';
    suppressDragClick.current = wasPointerUp && drag.moved;
    cancelDrag();
    if (!wasPointerUp || !drag.moved) return;
    if (
      editorProjectStore.getSnapshot() !== drag.snapshot ||
      editorProjectStore.getProjectInstanceId() !== drag.instanceId ||
      shotStore.getCurrentShotId() !== drag.shotId
    ) {
      return;
    }

    if (drag.kind === 'key') {
      if (drag.deltaFrames === 0 && Math.abs(drag.deltaValue) <= 1e-6) return;
      try {
        let nextProj = drag.snapshot.project;
        let remapped = drag.keys;
        if (drag.deltaFrames !== 0) {
          const moved = previewDiscreteKeyMove(nextProj, drag.shotId, remapped, drag.deltaFrames);
          if (!moved.ok) {
            setError(moved.message);
            return;
          }
          nextProj = moved.project;
          remapped = moved.remappedKeys;
        }
        if (Math.abs(drag.deltaValue) > 1e-6 && drag.allowVertical) {
          nextProj = setDiscretePropertyKeysValue(nextProj, {
            shotId: drag.shotId,
            keys: remapped,
            mode: 'delta',
            value: drag.deltaValue,
          });
        }
        if (nextProj !== drag.snapshot.project) {
          editorProjectStore.updateProject(nextProj, '曲线图编辑关键帧');
          selectRemappedDiscreteKeys(drag.keys, remapped);
        }
        setError('');
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '无法提交关键帧修改。');
      }
      return;
    }

    // Handle commit
    if (JSON.stringify(drag.bezier) === JSON.stringify(drag.initialBezier)) return;
    try {
      const nextProj = editAnimationPropertyKey(
        drag.snapshot.project,
        {
          shotId: drag.shotId,
          target: drag.curve.target,
          property: drag.curve.property,
          keyTimeMs: drag.fromKey.timeMs,
        },
        { curveToNext: { bezier: drag.bezier } },
        editorProjectStore.ownsValidatedSnapshot,
      );
      if (nextProj !== drag.snapshot.project) {
        editorProjectStore.updateProject(nextProj, '曲线图编辑贝塞尔手柄');
      }
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法保存曲线手柄。');
    }
  };

  return (
    <div className="timeline-graph-editor" data-testid="timeline-graph-editor">
      <div className="timeline-graph-toolbar" role="toolbar" aria-label="曲线图工具栏">
        <button
          type="button"
          className="timeline-graph-btn"
          data-testid="graph-fit-all"
          onClick={fitAll}
        >
          <Maximize2 size={12} aria-hidden="true" />
          <span>适合全部</span>
        </button>
        <button
          type="button"
          className="timeline-graph-btn"
          data-testid="graph-fit-selected"
          disabled={selectedPropertyKeys.length === 0}
          onClick={fitSelected}
        >
          适合选中
        </button>
        <button
          type="button"
          className="timeline-graph-btn"
          data-testid="graph-normalize-toggle"
          aria-pressed={normalizeDisplay}
          title="仅按显示比例归一化对比不同单位曲线，不修改工程数值"
          onClick={() => setNormalizeDisplay((prev) => !prev)}
        >
          <Scale size={12} aria-hidden="true" />
          <span>归一化对比</span>
        </button>
        <button
          type="button"
          className="timeline-graph-btn"
          aria-label="放大纵轴"
          onClick={() => zoomVertical(0.75)}
        >
          <ZoomIn size={12} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="timeline-graph-btn"
          aria-label="缩小纵轴"
          onClick={() => zoomVertical(1.33)}
        >
          <ZoomOut size={12} aria-hidden="true" />
        </button>
        {GRAPH_BEZIER_PRESETS.filter((p) => ['linear', 'ease-in-out', 'step'].includes(p.id)).map(
          (preset) => (
            <button
              key={preset.id}
              type="button"
              className="timeline-graph-btn"
              data-testid={`graph-preset-${preset.id}`}
              disabled={disabled || editableSelectedKeys.length === 0}
              onClick={() =>
                runAction(() => {
                  commitDiscreteKeyEasing(
                    snapshot,
                    instanceId,
                    shot.id,
                    editableSelectedKeys,
                    preset.interpolation,
                    preset.bezier && preset.id !== 'linear' ? { bezier: preset.bezier } : undefined,
                  );
                })
              }
            >
              {preset.label}
            </button>
          ),
        )}
        {singleSelectedKey && singleSelectedKeyData && singleSelectedCurve ? (
          <>
            <div className="timeline-graph-field">
              <NumericField
                label="时间"
                scrubLabel="ms"
                value={String(singleSelectedKeyData.timeMs)}
                min={0}
                max={shot.durationMs}
                step={1}
                disabled={disabled || singleSelectedCurve.locked || singleSelectedKeyData.timeMs === 0}
                scope={`graph-t:${instanceId}:${shot.id}:${discretePropertyKeyId(singleSelectedKey)}`}
                onCommit={(nextMs) =>
                  runAction(() => {
                    const deltaFrames =
                      frameIndexForTimeMs(nextMs) -
                      frameIndexForTimeMs(singleSelectedKeyData.timeMs);
                    if (deltaFrames !== 0) {
                      commitDiscreteKeyMove(
                        snapshot,
                        instanceId,
                        shot.id,
                        [singleSelectedKey],
                        deltaFrames,
                      );
                    }
                  })
                }
              />
            </div>
            <div className="timeline-graph-field">
              <NumericField
                label="数值"
                scrubLabel={singleSelectedCurve.unit}
                value={String(Number(singleSelectedKeyData.value.toFixed(3)))}
                step={singleSelectedCurve.unitGroup === 'scale' ? 0.05 : 1}
                disabled={disabled || singleSelectedCurve.locked}
                scope={`graph-v:${instanceId}:${shot.id}:${discretePropertyKeyId(singleSelectedKey)}`}
                onCommit={(nextVal) =>
                  runAction(() => {
                    commitDiscreteKeyValues(
                      snapshot,
                      instanceId,
                      shot.id,
                      [singleSelectedKey],
                      'set',
                      nextVal,
                    );
                  })
                }
              />
            </div>
          </>
        ) : null}
      </div>

      <div className="timeline-graph-body">
        <div
          className="timeline-graph-sidebar"
          data-testid="graph-curve-sidebar"
          onPointerDown={(event) => event.stopPropagation()}
        >
          {displayedCurves.map((curve) => {
            const isHidden = hiddenSet.has(curve.curveId);
            const isIsolated = isolatedCurveId === curve.curveId;
            const isPinned = pinnedCurveIds.includes(curve.curveId);
            return (
              <div
                key={curve.curveId}
                className="timeline-graph-curve-item"
                data-testid="graph-curve-item"
                data-curve-id={curve.curveId}
                data-hidden={isHidden ? 'true' : 'false'}
              >
                <span
                  className="timeline-graph-curve-dot"
                  style={{ background: curve.color }}
                />
                <span className="timeline-graph-curve-name" title={curve.label}>
                  {curve.label}
                </span>
                <span className="timeline-graph-curve-unit">{curve.unit}</span>
                <button
                  type="button"
                  className="timeline-graph-curve-action"
                  aria-label={isHidden ? `显示 ${curve.label}` : `隐藏 ${curve.label}`}
                  aria-pressed={!isHidden}
                  onClick={() =>
                    setHiddenCurveIds((prev) =>
                      prev.includes(curve.curveId)
                        ? prev.filter((id) => id !== curve.curveId)
                        : [...prev, curve.curveId],
                    )
                  }
                >
                  {isHidden ? <EyeOff size={12} /> : <Eye size={12} />}
                </button>
                <button
                  type="button"
                  className="timeline-graph-curve-action"
                  aria-label={isIsolated ? `取消隔离 ${curve.label}` : `隔离 ${curve.label}`}
                  aria-pressed={isIsolated}
                  onClick={() =>
                    setIsolatedCurveId((prev) => (prev === curve.curveId ? null : curve.curveId))
                  }
                >
                  <Focus size={12} />
                </button>
                {isPinned ? (
                  <button
                    type="button"
                    className="timeline-graph-curve-action"
                    aria-label={`移除固定曲线 ${curve.label}`}
                    onClick={() =>
                      setPinnedCurveIds((prev) => prev.filter((id) => id !== curve.curveId))
                    }
                  >
                    <X size={11} />
                  </button>
                ) : null}
              </div>
            );
          })}
          {addableCurves.length > 0 ? (
            <select
              aria-label="添加其他属性曲线"
              className="timeline-graph-add-select"
              data-testid="graph-add-curve"
              value=""
              onChange={(event) => {
                const value = event.target.value;
                if (value) {
                  setPinnedCurveIds((prev) => (prev.includes(value) ? prev : [...prev, value]));
                }
              }}
            >
              <option value="">+ 添加曲线…</option>
              {addableCurves.map((c) => (
                <option key={c.curveId} value={c.curveId}>
                  {c.label} ({c.unit})
                </option>
              ))}
            </select>
          ) : null}
        </div>

        <div className="timeline-graph-canvas-wrap" style={{ width: Math.max(trackWidth, 240) }}>
          {visibleCurves.length === 0 ? (
            <div className="timeline-graph-empty" data-testid="timeline-graph-empty">
              暂无可显示的属性曲线；请为图层添加关键帧或在左侧添加曲线。
            </div>
          ) : (
            <svg
              ref={svgRef}
              className="timeline-graph-svg"
              data-testid="timeline-graph-svg"
              width={Math.max(trackWidth, 240)}
              height={GRAPH_HEIGHT_PX}
              onPointerDownCapture={() => { suppressDragClick.current = false; }}
              onPointerMove={handleSvgPointerMove}
              onPointerUp={handleSvgPointerEnd}
              onPointerCancel={handleSvgPointerEnd}
              onLostPointerCapture={handleSvgPointerEnd}
              onClickCapture={(event) => {
                if (!suppressDragClick.current) return;
                suppressDragClick.current = false;
                event.stopPropagation();
              }}
              onClick={(event) => {
                if ((event.target as Element).tagName === 'svg') {
                  selectionStore.clearTimeSelection();
                }
              }}
            >
              {gridTicks.map((tickVal) => {
                const y = valueToGraphY(tickVal, bounds, GRAPH_HEIGHT_PX);
                return (
                  <g key={tickVal}>
                    <line
                      className="timeline-graph-grid-line"
                      x1={0}
                      y1={y}
                      x2={Math.max(trackWidth, 240)}
                      y2={y}
                    />
                    <text className="timeline-graph-grid-label" x={4} y={y - 2}>
                      {normalizeDisplay ? `${Math.round(tickVal * 100)}%` : tickVal}
                    </text>
                  </g>
                );
              })}

              {visibleCurves.map((curve) => {
                const localRange = normalizeDisplay ? computeCurveLocalRange(curve.track) : null;
                const mapVal = (v: number): number =>
                  localRange ? normalizeDisplayValue(v, localRange) : v;
                const samples = sampleValueGraphTrack(curve.track, shot.durationMs, 24);
                const pathPoints = samples
                  .map(
                    (pt) =>
                      `${timeToPx(pt.timeMs, pixelsPerMs).toFixed(2)},${valueToGraphY(mapVal(pt.value), bounds, GRAPH_HEIGHT_PX).toFixed(2)}`,
                  )
                  .join(' ');

                return (
                  <g key={curve.curveId} data-testid="graph-curve-group" data-curve-id={curve.curveId}>
                    <polyline
                      className="timeline-graph-curve-path"
                      data-testid="graph-curve-path"
                      data-curve-id={curve.curveId}
                      stroke={curve.color}
                      points={pathPoints}
                    />

                    {/* Editable Bézier handles ONLY on segments that are faithfully cubic-editable */}
                    {curve.track.keys.slice(0, -1).map((fromKey, idx) => {
                      const toKey = curve.track.keys[idx + 1]!;
                      const fromRef: DiscretePropertyKeyRef = {
                        layerId: curve.layerId,
                        target: curve.target,
                        property: curve.property,
                        timeMs: fromKey.timeMs,
                      };
                      const toRef: DiscretePropertyKeyRef = {
                        ...fromRef,
                        timeMs: toKey.timeMs,
                      };
                      const segmentSelected =
                        selectedKeyIds.has(discretePropertyKeyId(fromRef)) ||
                        selectedKeyIds.has(discretePropertyKeyId(toRef));
                      if (!segmentSelected) return null;
                      const worldHandles = bezierHandlesToWorld(fromKey, toKey);
                      if (!worldHandles) return null;

                      const x0 = timeToPx(fromKey.timeMs, pixelsPerMs);
                      const y0 = valueToGraphY(mapVal(fromKey.value), bounds, GRAPH_HEIGHT_PX);
                      const x3 = timeToPx(toKey.timeMs, pixelsPerMs);
                      const y3 = valueToGraphY(mapVal(toKey.value), bounds, GRAPH_HEIGHT_PX);
                      const hx1 = timeToPx(worldHandles.p1.timeMs, pixelsPerMs);
                      const hy1 = valueToGraphY(mapVal(worldHandles.p1.value), bounds, GRAPH_HEIGHT_PX);
                      const hx2 = timeToPx(worldHandles.p2.timeMs, pixelsPerMs);
                      const hy2 = valueToGraphY(mapVal(worldHandles.p2.value), bounds, GRAPH_HEIGHT_PX);

                      return (
                        <g key={`h:${fromKey.timeMs}`} data-testid="graph-bezier-handles">
                          <line className="timeline-graph-handle-arm" x1={x0} y1={y0} x2={hx1} y2={hy1} />
                          <line className="timeline-graph-handle-arm" x1={x3} y1={y3} x2={hx2} y2={hy2} />
                          <circle
                            className="timeline-graph-handle-dot"
                            data-testid="graph-handle-first"
                            cx={hx1}
                            cy={hy1}
                            r={4.5}
                            onPointerDown={(event) =>
                              startHandleDrag(event, curve, fromKey, toKey, 'first', worldHandles.bezier)
                            }
                          />
                          <circle
                            className="timeline-graph-handle-dot"
                            data-testid="graph-handle-second"
                            cx={hx2}
                            cy={hy2}
                            r={4.5}
                            onPointerDown={(event) =>
                              startHandleDrag(event, curve, fromKey, toKey, 'second', worldHandles.bezier)
                            }
                          />
                        </g>
                      );
                    })}

                    {curve.track.keys.map((keyEntry) => {
                      const ref: Extract<TimelineTimeSelectionRef, { kind: 'property-key' }> = {
                        kind: 'property-key',
                        layerId: curve.layerId,
                        target: curve.target,
                        property: curve.property,
                        timeMs: keyEntry.timeMs,
                      };
                      const isSel = selectedKeyIds.has(discretePropertyKeyId(ref));
                      const cx = timeToPx(keyEntry.timeMs, pixelsPerMs);
                      const cy = valueToGraphY(mapVal(keyEntry.value), bounds, GRAPH_HEIGHT_PX);
                      return (
                        <circle
                          key={keyEntry.timeMs}
                          className="timeline-graph-key-node"
                          data-testid="graph-key-node"
                          data-curve-id={curve.curveId}
                          data-time-ms={keyEntry.timeMs}
                          data-selected={isSel ? 'true' : 'false'}
                          cx={cx}
                          cy={cy}
                          r={isSel ? 5 : 4}
                          fill={curve.color}
                          stroke="#111316"
                          onPointerDown={(event) => startKeyDrag(event, curve, keyEntry)}
                          onClick={(event) => {
                            event.stopPropagation();
                            if (disabled) return;
                            const id = timelineTimeSelectionKey(ref);
                            if (event.ctrlKey || event.metaKey) {
                              selectionStore.toggleTimeItem(ref);
                            } else {
                              selectionStore.selectTimeItems([ref], { anchorId: id });
                            }
                          }}
                          onDoubleClick={(event) => {
                            event.stopPropagation();
                            if (disabled) return;
                            timelineUiStore.seek(keyEntry.timeMs, shot.durationMs);
                          }}
                        >
                          <title>
                            {`${curve.label} · ${formatTimelineReadout(keyEntry.timeMs, timeDisplayMode)} · ${Number(keyEntry.value.toFixed(2))}${curve.unit}`}
                          </title>
                        </circle>
                      );
                    })}
                  </g>
                );
              })}

              {/* Playhead sync line inside Graph */}
              <line
                x1={timeToPx(currentTimeMs, pixelsPerMs)}
                y1={0}
                x2={timeToPx(currentTimeMs, pixelsPerMs)}
                y2={GRAPH_HEIGHT_PX}
                stroke="var(--ui-color-selected-border, #54cdf3)"
                strokeWidth={1}
                pointerEvents="none"
              />
            </svg>
          )}
        </div>
      </div>

      {error ? (
        <span role="alert" className="timeline-graph-error">
          {error}
        </span>
      ) : null}
    </div>
  );
}
