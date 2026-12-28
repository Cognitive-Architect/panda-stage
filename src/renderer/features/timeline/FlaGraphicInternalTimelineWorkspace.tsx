import './flaGraphicInternalTimeline.css';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Copy,
  FilePlus2,
  Minus,
  Pause,
  Play,
  Plus,
  Repeat,
  StepBack,
  StepForward,
  Trash2,
} from 'lucide-react';
import {
  isNativeFlaGraphicDefinition,
  listNativeGraphicExposureFrames,
  type FlaGraphicDefinition,
  type Project,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { isImeComposingEvent } from '../../ui/keyboard';
import { buildGraphicExposureCellModel } from './flaGraphicExposureModel';
import { FlaGraphicInternalTimelineBar } from './FlaGraphicInternalTimelineBar';
import { FlaGraphicSourceEvidencePanel } from './FlaGraphicSourceEvidencePanel';
import {
  timelineUiStore,
  type FlaGraphicInternalTimelineContext,
} from './timelineUiStore';

export interface FlaGraphicInternalTimelineWorkspaceProps {
  readonly context: FlaGraphicInternalTimelineContext;
  readonly project: Project;
  readonly layerName: string;
  readonly suspended?: boolean;
  readonly onExit?: () => void;
}

export function FlaGraphicInternalTimelineWorkspace(
  props: FlaGraphicInternalTimelineWorkspaceProps,
): React.JSX.Element | null {
  const { context, suspended } = props;
  if (suspended || context.suspended) return null;
  return (
    <GraphicInternalSession
      key={JSON.stringify([context.sessionKey, context.layerId, context.animationId])}
      {...props}
    />
  );
}

function hasSameGraphicSession(
  live: FlaGraphicInternalTimelineContext | null,
  target: FlaGraphicInternalTimelineContext,
): live is FlaGraphicInternalTimelineContext {
  return Boolean(
    live && !live.suspended && live.sessionKey === target.sessionKey &&
    live.animationId === target.animationId && live.layerId === target.layerId,
  );
}

/**
 * Formal mutually-exclusive Graphic internal timeline workspace inside TimelineDock (#1601).
 * Uses formal exposure spans/cells (adapted from Flare timeline_cells/rows/multi, BSD-3-Clause),
 * supports non-tail exposure editing on native Graphics, preserves imported Graphic local editing,
 * and provides independent internal preview playback without mutating main shot playhead.
 */
function GraphicInternalSession({
  context,
  project,
  layerName,
  onExit,
}: FlaGraphicInternalTimelineWorkspaceProps): React.JSX.Element | null {
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [rangeAnchorOrdinal, setRangeAnchorOrdinal] = useState<number | null>(null);
  const [selectedRange, setSelectedRange] = useState<{ start: number; end: number } | null>(null);
  const [internalPlaying, setInternalPlaying] = useState(false);
  const [internalLoop, setInternalLoop] = useState(true);
  const [showTrsControls, setShowTrsControls] = useState(true);
  const rafRef = useRef<number | null>(null);

  const animation = project.animations.find((candidate) => candidate.id === context.animationId);
  const definition =
    animation && 'kind' in animation && animation.kind === 'fla-graphic' && animation.structure
      ? (animation as FlaGraphicDefinition)
      : null;

  const nativeDefinition =
    definition && isNativeFlaGraphicDefinition(definition) ? definition : null;
  const cellModel = useMemo(
    () => (definition ? buildGraphicExposureCellModel(definition) : { frames: [], spans: [], cells: [] }),
    [definition],
  );
  const totalFrames = cellModel.cells.length;
  const activeExposureIndex =
    totalFrames > 0
      ? Math.min(Math.max(0, context.exposureFrameOrdinal), totalFrames - 1)
      : 0;
  const activeCell = cellModel.cells[activeExposureIndex] ?? null;
  const fps = Math.max(1, definition?.source.sourceFps ?? context.fps ?? 24);
  const removalStart = selectedRange?.start ?? activeExposureIndex;
  const removalEnd = selectedRange?.end ?? activeExposureIndex;
  const target = project.shots.find((shot) => shot.id === shotStore.getCurrentShotId())
    ?.layers.find((layer) => layer.id === context.layerId);
  const canRemoveFrames = target?.source.kind === 'animation' &&
    target.source.animationId === context.animationId && !target.locked;
  const canShortenExposure = canRemoveFrames && removalEnd < totalFrames &&
    cellModel.cells.slice(removalStart, removalEnd + 1).every((cell) => cell.kind === 'held');
  const canDeleteAuthoredKeyframe = canRemoveFrames &&
    totalFrames > 1 && activeCell !== null && activeCell.kind !== 'held';

  // Count how many layers in the project reference this shared definition.
  const sharedInstanceCount = useMemo(() => {
    if (!definition) return 0;
    let count = 0;
    for (const shot of project.shots) {
      for (const layer of shot.layers) {
        if (layer.source.kind === 'animation' && layer.source.animationId === definition.id) {
          count += 1;
        }
      }
    }
    return count;
  }, [definition, project.shots]);

  const stopInternalPlayback = () => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    setInternalPlaying(false);
  };

  const resolveLiveAuthoredOrdinal = (exposureOrdinal: number): number => {
    const liveProject = editorProjectStore.getSnapshot()?.project;
    const liveAnim = liveProject?.animations.find((c) => c.id === context.animationId);
    if (!liveAnim || !('kind' in liveAnim) || liveAnim.kind !== 'fla-graphic') {
      return exposureOrdinal;
    }
    const cell = listNativeGraphicExposureFrames(liveAnim).find(
      (entry) => entry.ordinal === exposureOrdinal,
    );
    return cell?.authoredOrdinal ?? exposureOrdinal;
  };

  const selectCell = (ordinal: number, shiftKey = false) => {
    if (totalFrames <= 0) return;
    const clamped = Math.min(Math.max(0, ordinal), totalFrames - 1);
    const authored = cellModel.cells[clamped]?.authoredOrdinal ?? clamped;
    timelineUiStore.setFlaGraphicInternalExposureFrameOrdinal(clamped, authored);
    const frameTimeMs = Math.round((clamped * 1_000) / fps);
    timelineUiStore.seekFlaGraphicInternalTime(frameTimeMs, Math.max(frameTimeMs, Math.round((totalFrames * 1_000) / fps)));

    if (shiftKey && rangeAnchorOrdinal !== null) {
      setSelectedRange({
        start: Math.min(rangeAnchorOrdinal, clamped),
        end: Math.max(rangeAnchorOrdinal, clamped),
      });
    } else {
      setRangeAnchorOrdinal(clamped);
      setSelectedRange({ start: clamped, end: clamped });
    }
  };

  const sourceFrameCell = (sourceFrame: number) => {
    const frame = definition?.frames.find(item => item.sourceFrameIndex === sourceFrame);
    return frame ? cellModel.cells.find(cell => cell.authoredOrdinal === frame.ordinal) : undefined;
  };

  // Layout cleanup cancels the old session before a target switch can paint.
  useLayoutEffect(() => {
    if (!internalPlaying || totalFrames <= 1) return;
    const projectInstance = editorProjectStore.getProjectInstanceId();
    const shotId = shotStore.getCurrentShotId();
    const initialContext = timelineUiStore.getSnapshot().flaGraphicInternalContext;
    if (!initialContext) return;
    const frameDurationMs = 1_000 / fps;
    const clockStart = performance.now();
    const startOrdinal = Math.min(initialContext.exposureFrameOrdinal, totalFrames - 1);
    let active = true;

    const matchesSession = (live: FlaGraphicInternalTimelineContext | null): live is FlaGraphicInternalTimelineContext =>
      hasSameGraphicSession(live, context) &&
      editorProjectStore.getProjectInstanceId() === projectInstance &&
      shotStore.getCurrentShotId() === shotId;

    const tick = (now: number) => {
      // A canceled callback cannot restart itself, even if the same target has since reopened.
      if (!active || rafRef.current === null) return;
      const liveContext = timelineUiStore.getSnapshot().flaGraphicInternalContext;
      if (!matchesSession(liveContext)) {
        stopInternalPlayback();
        return;
      }
      const elapsedFrames = Math.floor(Math.max(0, now - clockStart) / frameDurationMs);
      const ordinal = startOrdinal + elapsedFrames;
      const nextOrdinal = internalLoop ? ordinal % totalFrames : Math.min(ordinal, totalFrames - 1);
      if (nextOrdinal !== liveContext.exposureFrameOrdinal) {
        timelineUiStore.setFlaGraphicInternalExposureFrameOrdinal(nextOrdinal, resolveLiveAuthoredOrdinal(nextOrdinal));
        if (
          !active || rafRef.current === null ||
          !matchesSession(timelineUiStore.getSnapshot().flaGraphicInternalContext)
        ) return;
        timelineUiStore.seekFlaGraphicInternalTime(
          Math.round(nextOrdinal * frameDurationMs),
          Math.round(totalFrames * frameDurationMs),
        );
      }
      if (!active || rafRef.current === null) return;
      if (!internalLoop && ordinal >= totalFrames) {
        stopInternalPlayback();
        return;
      }
      rafRef.current = window.requestAnimationFrame(tick);
    };

    if (!matchesSession(initialContext)) return;
    rafRef.current = window.requestAnimationFrame(tick);
    return () => {
      active = false;
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [internalPlaying, internalLoop, context.animationId, context.layerId, context.sessionKey, totalFrames, fps]);

  if (!definition) return null;

  const runOp = (fn: () => void) => {
    stopInternalPlayback();
    try {
      setStatusMessage(null);
      fn();
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : 'Graphic 内部帧编辑失败。');
    }
  };

  const handleInsertExposureFrame = () => {
    if (!nativeDefinition) return;
    runOp(() => {
      layerStore.insertNativeGraphicExposureFrames(nativeDefinition.id, activeExposureIndex, 1);
      const nextOrdinal = activeExposureIndex + 1;
      timelineUiStore.setFlaGraphicInternalExposureFrameOrdinal(
        nextOrdinal,
        resolveLiveAuthoredOrdinal(nextOrdinal),
      );
      setRangeAnchorOrdinal(nextOrdinal);
      setSelectedRange({ start: nextOrdinal, end: nextOrdinal });
    });
  };

  const removeFrames = (start: number, count: number, authored: boolean) => {
    if (!nativeDefinition) return;
    runOp(() => {
      const live = timelineUiStore.getSnapshot().flaGraphicInternalContext;
      if (
        !hasSameGraphicSession(live, context) ||
        live.exposureFrameOrdinal !== context.exposureFrameOrdinal ||
        editorProjectStore.getSnapshot()?.project !== project
      ) {
        throw new Error('当前元件或帧已变化，请重新选择。');
      }
      const removed = layerStore.removeNativeGraphicExposureFrames(nativeDefinition.id, start, count, authored);
      const remainingFrames = totalFrames - removed;
      const nextOrdinal = Math.min(start, remainingFrames - 1);
      timelineUiStore.setFlaGraphicInternalExposureFrameOrdinal(nextOrdinal, resolveLiveAuthoredOrdinal(nextOrdinal));
      timelineUiStore.seekFlaGraphicInternalTime(Math.round((nextOrdinal * 1_000) / fps), Math.round((remainingFrames * 1_000) / fps));
      setRangeAnchorOrdinal(nextOrdinal);
      setSelectedRange({ start: nextOrdinal, end: nextOrdinal });
    });
  };

  const handleRemoveExposureFrame = () => {
    if (canShortenExposure) removeFrames(removalStart, removalEnd - removalStart + 1, false);
  };
  const handleDeleteAuthoredKeyframe = () => {
    if (canDeleteAuthoredKeyframe) removeFrames(activeExposureIndex, 1, true);
  };

  const handleInsertKeyframeCopy = () => {
    if (!nativeDefinition) return;
    runOp(() => {
      const nextOrdinal = layerStore.insertNativeGraphicKeyframeAt(
        nativeDefinition.id,
        activeExposureIndex,
        'copy',
      );
      timelineUiStore.setFlaGraphicInternalExposureFrameOrdinal(
        nextOrdinal,
        resolveLiveAuthoredOrdinal(nextOrdinal),
      );
      setSelectedRange({ start: nextOrdinal, end: nextOrdinal });
    });
  };

  const handleInsertBlankKeyframe = () => {
    if (!nativeDefinition) return;
    runOp(() => {
      const nextOrdinal = layerStore.addNativeGraphicBlankKeyframe(
        nativeDefinition.id,
        activeExposureIndex,
      );
      timelineUiStore.setFlaGraphicInternalExposureFrameOrdinal(
        nextOrdinal,
        resolveLiveAuthoredOrdinal(nextOrdinal),
      );
      setSelectedRange({ start: nextOrdinal, end: nextOrdinal });
    });
  };

  const handleExit = () => {
    stopInternalPlayback();
    selectionStore.setStructuredEditScope(null);
    timelineUiStore.setFlaGraphicInternalContext(null);
    onExit?.();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || isImeComposingEvent(event)) return;
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
    ) {
      return;
    }
    if (event.key === 'F5' && !event.shiftKey && nativeDefinition) {
      event.preventDefault();
      event.stopPropagation();
      handleInsertExposureFrame();
    } else if (event.key === 'F5' && event.shiftKey && nativeDefinition) {
      event.preventDefault();
      event.stopPropagation();
      handleRemoveExposureFrame();
    } else if (event.key === 'F6' && nativeDefinition) {
      event.preventDefault();
      event.stopPropagation();
      handleInsertKeyframeCopy();
    } else if (event.key === 'F7' && nativeDefinition) {
      event.preventDefault();
      event.stopPropagation();
      handleInsertBlankKeyframe();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      event.stopPropagation();
      stopInternalPlayback();
      selectCell(activeExposureIndex - 1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      stopInternalPlayback();
      selectCell(activeExposureIndex + 1);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      stopInternalPlayback();
    }
  };

  return (
    <div
      className="graphic-internal-workspace"
      data-testid="graphic-internal-timeline-workspace"
      data-animation-id={definition.id}
      data-native={nativeDefinition ? 'true' : 'false'}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      <div className="graphic-internal-header" role="toolbar" aria-label="Graphic 内部时间轴工具栏">
        <button
          type="button"
          className="graphic-internal-btn"
          data-testid="graphic-timeline-exit"
          onClick={handleExit}
        >
          <ArrowLeft size={13} aria-hidden="true" />
          <span>返回主镜头</span>
        </button>
        <span className="graphic-internal-breadcrumb" data-testid="graphic-timeline-breadcrumb">
          <span>主镜头</span>
          <span>/</span>
          <span>{layerName}</span>
          <span>·</span>
          <span>{definition.name}</span>
        </span>
        <span className="graphic-internal-badge" data-testid="graphic-timeline-scope-badge">
          {nativeDefinition ? '原生元件' : '导入元件'} ·{' '}
          {sharedInstanceCount > 1 ? `共享定义（${sharedInstanceCount} 实例）` : '单实例'}
        </span>
        <span className="graphic-internal-badge" data-testid="graphic-timeline-frame-readout">
          F{activeExposureIndex + 1} / {Math.max(1, totalFrames)}
          {activeCell?.kind === 'held' ? `（沿用 F${activeCell.authoredOrdinal + 1}）` : ''}
        </span>

        <button
          type="button"
          className="graphic-internal-btn"
          data-testid="graphic-internal-play-toggle"
          aria-pressed={internalPlaying}
          disabled={totalFrames <= 1}
          onClick={() => internalPlaying ? stopInternalPlayback() : setInternalPlaying(true)}
        >
          {internalPlaying ? <Pause size={12} /> : <Play size={12} />}
          <span>{internalPlaying ? '暂停' : '内部预览'}</span>
        </button>
        <button
          type="button"
          className="graphic-internal-btn"
          aria-label="内部前一帧"
          disabled={activeExposureIndex <= 0}
          onClick={() => {
            stopInternalPlayback();
            selectCell(activeExposureIndex - 1);
          }}
        >
          <StepBack size={12} />
        </button>
        <button
          type="button"
          className="graphic-internal-btn"
          aria-label="内部后一帧"
          disabled={activeExposureIndex >= totalFrames - 1}
          onClick={() => {
            stopInternalPlayback();
            selectCell(activeExposureIndex + 1);
          }}
        >
          <StepForward size={12} />
        </button>
        <button
          type="button"
          className="graphic-internal-btn"
          data-testid="graphic-internal-loop-toggle"
          aria-pressed={internalLoop}
          title="循环内部预览"
          onClick={() => setInternalLoop((prev) => !prev)}
        >
          <Repeat size={12} />
        </button>

        {nativeDefinition ? (
          <>
            <button
              type="button"
              className="graphic-internal-btn"
              data-testid="graphic-insert-exposure-btn"
              title="在当前位置插入普通曝光帧 (F5)"
              onClick={handleInsertExposureFrame}
            >
              <Plus size={12} />
              <span>插帧 F5</span>
            </button>
            <button
              type="button"
              className="graphic-internal-btn"
              data-testid="graphic-remove-exposure-btn"
              title="只移除所选的延续曝光帧 (Shift+F5)"
              disabled={!canShortenExposure}
              onClick={handleRemoveExposureFrame}
            >
              <Minus size={12} />
              <span>缩短曝光</span>
            </button>
            <button
              type="button"
              className="graphic-internal-btn"
              data-testid="graphic-delete-authored-keyframe-btn"
              title="删除当前作者关键帧，保留后续曝光"
              disabled={!canDeleteAuthoredKeyframe}
              onClick={handleDeleteAuthoredKeyframe}
            >
              <Trash2 size={12} aria-hidden="true" />
              <span>删除关键帧</span>
            </button>
            <button
              type="button"
              className="graphic-internal-btn"
              data-testid="graphic-insert-keyframe-btn"
              title="插入独立作者关键帧 (F6)"
              onClick={handleInsertKeyframeCopy}
            >
              <Copy size={12} />
              <span>关键帧 F6</span>
            </button>
            <button
              type="button"
              className="graphic-internal-btn"
              data-testid="graphic-insert-blank-btn"
              title="插入空白关键帧 (F7)"
              onClick={handleInsertBlankKeyframe}
            >
              <FilePlus2 size={12} />
              <span>空白帧 F7</span>
            </button>
          </>
        ) : null}

        <button
          type="button"
          className="graphic-internal-btn"
          data-testid="graphic-toggle-trs-bar"
          aria-pressed={showTrsControls}
          onClick={() => setShowTrsControls((prev) => !prev)}
        >
          内部变换键 / 图层
        </button>
      </div>

      {definition.sourceLayerEvidence && !nativeDefinition && <FlaGraphicSourceEvidencePanel
        evidence={definition.sourceLayerEvidence}
        currentSourceFrame={definition.frames.find(frame => frame.ordinal === activeCell?.authoredOrdinal)?.sourceFrameIndex}
        canJump={sourceFrame => !!sourceFrameCell(sourceFrame)}
        onJump={sourceFrame => {
          const cell = sourceFrameCell(sourceFrame);
          if (cell && hasSameGraphicSession(timelineUiStore.getSnapshot().flaGraphicInternalContext, context) && editorProjectStore.getSnapshot()?.project === project) {
            stopInternalPlayback();
            selectCell(cell.ordinal);
          }
        }} />}

      {statusMessage ? (
        <div role="alert" className="graphic-internal-status" data-testid="graphic-internal-status">
          {statusMessage}
        </div>
      ) : null}

      <div className="graphic-internal-body">
        <div className="graphic-exposure-row">
          <div className="graphic-exposure-row-label">
            <span>帧号 ({fps}fps)</span>
          </div>
          <div className="graphic-exposure-cells" data-testid="graphic-ruler-cells">
            {cellModel.cells.map((cell) => (
              <div
                key={cell.ordinal}
                className="graphic-ruler-cell"
                data-current={cell.ordinal === activeExposureIndex ? 'true' : 'false'}
                onClick={() => {
                  stopInternalPlayback();
                  selectCell(cell.ordinal);
                }}
              >
                {cell.ordinal === 0 || (cell.ordinal + 1) % 5 === 0 ? cell.ordinal + 1 : '·'}
              </div>
            ))}
          </div>
        </div>

        <div className="graphic-exposure-row" data-testid="graphic-exposure-grid">
          <div className="graphic-exposure-row-label">
            <span>曝光轨道</span>
            <span>{cellModel.spans.length} 段</span>
          </div>
          <div className="graphic-exposure-cells">
            {cellModel.cells.map((cell) => {
              const isSelected = cell.ordinal === activeExposureIndex;
              const inRange =
                selectedRange !== null &&
                cell.ordinal >= selectedRange.start &&
                cell.ordinal <= selectedRange.end;
              return (
                <button
                  key={cell.ordinal}
                  type="button"
                  className="graphic-exposure-cell"
                  data-testid="graphic-exposure-cell"
                  data-ordinal={cell.ordinal}
                  data-authored-ordinal={cell.authoredOrdinal}
                  data-cell-kind={cell.kind}
                  data-span-end={cell.isSpanEnd ? 'true' : 'false'}
                  data-every-five={(cell.ordinal + 1) % 5 === 0 ? 'true' : 'false'}
                  data-selected={isSelected ? 'true' : 'false'}
                  data-in-range={inRange ? 'true' : 'false'}
                  aria-label={`第 ${cell.ordinal + 1} 帧（${
                    cell.kind === 'keyframe'
                      ? '作者关键帧'
                      : cell.kind === 'blank'
                        ? '空白关键帧'
                        : `曝光延续自第 ${cell.authoredOrdinal + 1} 帧`
                  }）`}
                  onClick={(event) => {
                    stopInternalPlayback();
                    selectCell(cell.ordinal, event.shiftKey);
                  }}
                >
                  {cell.kind === 'keyframe' ? (
                    <span className="graphic-cell-dot" aria-hidden="true" />
                  ) : cell.kind === 'blank' ? (
                    <span className="graphic-cell-blank" aria-hidden="true" />
                  ) : (
                    <span className="graphic-cell-held-bar" aria-hidden="true" />
                  )}
                  {cell.isSpanEnd && cell.kind === 'held' ? (
                    <span className="graphic-cell-span-end" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>

        {showTrsControls ? (
          <div className="graphic-internal-trs-bar" data-testid="graphic-internal-trs-bar">
            <FlaGraphicInternalTimelineBar context={context} project={project} />
          </div>
        ) : null}
      </div>
    </div>
  );
}
