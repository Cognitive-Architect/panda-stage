import './flaGraphicInternalTimeline.css';
import { useEffect, useMemo, useRef, useState } from 'react';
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
import { isImeComposingEvent } from '../../ui/keyboard';
import { buildGraphicExposureCellModel } from './flaGraphicExposureModel';
import { FlaGraphicInternalTimelineBar } from './FlaGraphicInternalTimelineBar';
import {
  timelineUiStore,
  type FlaGraphicInternalTimelineContext,
} from './timelineUiStore';

export interface FlaGraphicInternalTimelineWorkspaceProps {
  readonly context: FlaGraphicInternalTimelineContext;
  readonly project: Project;
  readonly layerName: string;
  readonly onExit?: () => void;
}

/**
 * Formal mutually-exclusive Graphic internal timeline workspace inside TimelineDock (#1601).
 * Uses formal exposure spans/cells (adapted from Flare timeline_cells/rows/multi, BSD-3-Clause),
 * supports non-tail exposure editing on native Graphics, preserves imported Graphic local editing,
 * and provides independent internal preview playback without mutating main shot playhead.
 */
export function FlaGraphicInternalTimelineWorkspace({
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
  const [showTrsControls, setShowTrsControls] = useState(false);
  const rafRef = useRef<number>(0);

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
    if (rafRef.current) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    setInternalPlaying(false);
  };

  // Stop internal playback immediately when suspended, unmounted, or target changes.
  useEffect(() => {
    if (context.suspended) {
      stopInternalPlayback();
    }
    return () => {
      if (rafRef.current) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, [context.suspended, context.animationId, context.layerId, context.sessionKey]);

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

  // Drive internal preview playback strictly inside Graphic scope (never writes main shot currentTimeMs).
  useEffect(() => {
    if (!internalPlaying || context.suspended || totalFrames <= 1) return;
    const frameDurationMs = 1_000 / fps;
    let startWall = performance.now();
    let startOrdinal = activeExposureIndex;

    const tick = (now: number) => {
      const liveContext = timelineUiStore.getSnapshot().flaGraphicInternalContext;
      if (
        !liveContext ||
        liveContext.suspended ||
        liveContext.animationId !== context.animationId ||
        liveContext.layerId !== context.layerId
      ) {
        stopInternalPlayback();
        return;
      }
      const elapsedFrames = Math.floor(Math.max(0, now - startWall) / frameDurationMs);
      let nextOrdinal = startOrdinal + elapsedFrames;
      if (nextOrdinal >= totalFrames) {
        if (internalLoop) {
          startWall = now;
          startOrdinal = 0;
          nextOrdinal = 0;
        } else {
          nextOrdinal = totalFrames - 1;
          const authored = resolveLiveAuthoredOrdinal(nextOrdinal);
          timelineUiStore.setFlaGraphicInternalExposureFrameOrdinal(nextOrdinal, authored);
          stopInternalPlayback();
          return;
        }
      }
      if (nextOrdinal !== liveContext.exposureFrameOrdinal) {
        const authored = resolveLiveAuthoredOrdinal(nextOrdinal);
        timelineUiStore.setFlaGraphicInternalExposureFrameOrdinal(nextOrdinal, authored);
        const internalMs = Math.round((nextOrdinal * 1_000) / fps);
        timelineUiStore.seekFlaGraphicInternalTime(
          internalMs,
          Math.max(internalMs, Math.round((totalFrames * 1_000) / fps)),
        );
      }
      rafRef.current = window.requestAnimationFrame(tick);
    };

    rafRef.current = window.requestAnimationFrame(tick);
    return () => {
      if (rafRef.current) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, [internalPlaying, internalLoop, context.suspended, context.animationId, context.layerId, totalFrames, fps]);

  if (!definition || context.suspended) return null;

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
    });
  };

  const handleRemoveExposureFrame = () => {
    if (!nativeDefinition) return;
    runOp(() => {
      const start = selectedRange ? selectedRange.start : activeExposureIndex;
      const count = selectedRange ? selectedRange.end - selectedRange.start + 1 : 1;
      layerStore.removeNativeGraphicExposureFrames(nativeDefinition.id, start, count);
      const liveFrames = listNativeGraphicExposureFrames(
        editorProjectStore
          .getSnapshot()!
          .project.animations.find((a) => a.id === nativeDefinition.id) as FlaGraphicDefinition,
      );
      const nextOrdinal = Math.min(start, Math.max(0, liveFrames.length - 1));
      timelineUiStore.setFlaGraphicInternalExposureFrameOrdinal(
        nextOrdinal,
        resolveLiveAuthoredOrdinal(nextOrdinal),
      );
      setSelectedRange({ start: nextOrdinal, end: nextOrdinal });
    });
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
          onClick={() => setInternalPlaying((prev) => !prev)}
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
              title="移除当前曝光帧 (Shift+F5)"
              disabled={totalFrames <= 1}
              onClick={handleRemoveExposureFrame}
            >
              <Minus size={12} />
              <span>删帧</span>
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
