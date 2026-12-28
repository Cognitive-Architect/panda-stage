import './timelineSpacerBar.css';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Check, Space, X } from 'lucide-react';
import {
  frameIndexForTimeMs, signedFrameOffsetMs, stepSignedFrameOffsetMs,
  TimelineEventBatchService, type InsertTimeGapInput, type InsertTimeGapPlan,
  type SharedAudioClipPolicy, type Shot,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { timelineBatchStore } from '../../stores/timelineBatchStore';
import { isImeComposingEvent } from '../../ui/keyboard';
import { frameDurationMs, pxToTime, stepTimelineTime, timeToPx } from './timeGeometry';
import { collectShotSnapCandidates, snapTimeWithFrameGrid } from './timelineSnapping';
import { timelineUiStore } from './timelineUiStore';
import { useClipPointerSession } from './useClipPointerSession';

const service = new TimelineEventBatchService();

interface SpacerDrag {
  readonly atMs: number;
  readonly startX: number;
  durationMs: number | null;
}

function scopeLayers(
  shot: Shot, scope: SpacerScope, currentId: string | null, selectedIds: readonly string[],
): readonly string[] | undefined {
  if (scope === 'whole-shot') return undefined;
  const candidates = scope === 'current-track' ? (currentId ? [currentId] : []) : selectedIds;
  return candidates.filter((id) => id !== shot.backgroundLayerId && shot.layers.some((layer) => layer.id === id));
}

export type SpacerScope = 'current-track' | 'selected-tracks' | 'whole-shot';

export interface TimelineSpacerBarProps {
  readonly currentTimeMs: number;
  readonly shotDurationMs: number;
  readonly selectedLayerId: string | null;
  readonly batchLayerIds: readonly string[];
  readonly rulerHost?: HTMLDivElement | null;
  readonly laneLabelWidth?: number;
  readonly pixelsPerMs?: number;
  readonly disabled?: boolean;
  readonly onClose: () => void;
}

/**
 * Direct visual Spacer tool bar (#1602).
 * Uses the formal `TimelineEventBatchService.planInsertGap` / `applyInsertGap`
 * owner so participating objects, linked performances, shared audio clip policy,
 * real unsupported diagnostics, and shot extension confirmation stay 100% formal.
 */
export function TimelineSpacerBar({
  currentTimeMs,
  shotDurationMs,
  selectedLayerId,
  batchLayerIds,
  rulerHost,
  laneLabelWidth = 0,
  pixelsPerMs = 0,
  disabled = false,
  onClose,
}: TimelineSpacerBarProps): React.JSX.Element {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot);
  const shotId = useSyncExternalStore(shotStore.subscribe, shotStore.getCurrentShotId);
  const shot = snapshot?.project.shots.find((candidate) => candidate.id === shotId);
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  const [atMs, setAtMs] = useState<number>(Math.round(currentTimeMs));
  const [durationMs, setDurationMs] = useState<number>(500);
  const [scope, setScope] = useState<SpacerScope>('whole-shot');
  const [sharedClipPolicy, setSharedClipPolicy] = useState<SharedAudioClipPolicy>('split');
  const [confirmedPlan, setConfirmedPlan] = useState<InsertTimeGapPlan | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [dragDraft, setDragDraft] = useState<SpacerDrag | null>(null);

  useEffect(() => {
    setAtMs(Math.round(currentTimeMs));
  }, [currentTimeMs]);

  const layerIds = useMemo(
    () => shot ? scopeLayers(shot, scope, selectedLayerId, batchLayerIds) : [],
    [shot, scope, selectedLayerId, batchLayerIds],
  );
  const scopeId = layerIds?.join(':') ?? 'whole-shot';
  const gesture = useClipPointerSession<SpacerDrag>(
    `spacer:${shotId}:${scope}:${scopeId}:${sharedClipPolicy}:${pixelsPerMs}`,
    setDragDraft,
    disabled,
  );
  const finishDrag = gesture.finish;
  useEffect(() => {
    const cancelOnBlur = () => finishDrag();
    window.addEventListener('blur', cancelOnBlur);
    return () => window.removeEventListener('blur', cancelOnBlur);
  }, [finishDrag]);

  const requestAtMs = Math.max(0, Math.min(shotDurationMs, dragDraft?.atMs ?? atMs));
  const requestDurationMs = dragDraft?.durationMs ?? durationMs;

  const preview = useMemo(() => {
    if (!snapshot || !shot) return { error: '当前镜头不可用。' };
    if (disabled) return {};
    if (layerIds?.length === 0) return { error: '没有可用的指定轨道。请重新选择轨道或切换到整个镜头。' };
    if (requestDurationMs <= 0) return { error: '留白时长必须大于 0 ms。' };
    const input: InsertTimeGapInput = {
      shotId: shot.id,
      atMs: requestAtMs,
      durationMs: requestDurationMs,
      layerIds,
      sharedClipPolicy,
    };
    try {
      return { input, plan: service.planInsertGap(snapshot.project, input) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : '无法规划插入留白。' };
    }
  }, [snapshot, shot, layerIds, disabled, requestAtMs, requestDurationMs, sharedClipPolicy]);
  const { plan, input } = preview;
  const needsExtendConfirm = plan?.needsShotExtension === true;
  const confirmationValid = plan != null && confirmedPlan === plan;
  const canApply =
    !disabled && !dragDraft && plan != null && plan.changedCount > 0 &&
    (!needsExtendConfirm || confirmationValid);

  const handleApply = () => {
    if (!canApply || !input || !snapshot || !shot) return;
    try {
      setErrorMessage(null);
      const liveLayerIds = scopeLayers(
        shot, scope, selectionStore.getSelectedLayerId(), selectionStore.getBatchLayerIds(),
      );
      if (liveLayerIds?.join(':') !== layerIds?.join(':')) {
        throw new Error('留白范围已变化，请重新检查后应用。');
      }
      timelineBatchStore.applyInsertGap(input, {
        snapshot,
        projectInstanceId,
        shotId: shot.id,
        confirmedExtensionToMs: confirmationValid ? plan.extensionToMs : null,
      });
      onClose();
    } catch (error) {
      setConfirmedPlan(null);
      setErrorMessage(error instanceof Error ? error.message : '插入留白失败。');
    }
  };

  const snapOnRuler = (rawTimeMs: number, end: boolean, bypassAuxiliarySnap: boolean) => {
    if (!shot) return 0;
    const durationMs = end && rawTimeMs > shotDurationMs
      ? Math.ceil(rawTimeMs + frameDurationMs())
      : shotDurationMs;
    return snapTimeWithFrameGrid({
      rawTimeMs,
      durationMs,
      pixelsPerMs,
      snapEnabled: timelineUiStore.getSnapshot().snapEnabled,
      bypassAuxiliarySnap,
      candidates: collectShotSnapCandidates({
        shot,
        playheadMs: currentTimeMs,
        includePlayhead: true,
        includeKeys: true,
        includeClipEdges: true,
      }),
    }).timeMs;
  };

  const updateDraggedDuration = (draft: SpacerDrag, event: React.PointerEvent<HTMLDivElement>) => {
    if (draft.durationMs === null && Math.abs(event.clientX - draft.startX) < 3) return;
    const contentLeft = event.currentTarget.getBoundingClientRect().left;
    const endMs = snapOnRuler(pxToTime(event.clientX - contentLeft, pixelsPerMs), true, event.altKey);
    draft.durationMs = signedFrameOffsetMs(Math.max(0,
      frameIndexForTimeMs(endMs) - frameIndexForTimeMs(draft.atMs),
    ));
  };

  const rulerOverlay = rulerHost && pixelsPerMs > 0 && !disabled ? createPortal(
    <div
      className="timeline-spacer-ruler"
      data-testid="spacer-ruler"
      title="单击标定起点，向右拖动预览留白"
      style={{ left: laneLabelWidth }}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0 || gesture.isActive()) return;
        event.preventDefault();
        event.stopPropagation();
        const contentLeft = event.currentTarget.getBoundingClientRect().left;
        const draft = {
          atMs: snapOnRuler(pxToTime(event.clientX - contentLeft, pixelsPerMs), false, event.altKey),
          startX: event.clientX,
          durationMs: null,
        };
        setErrorMessage(null);
        setConfirmedPlan(null);
        gesture.start(event, event.currentTarget, draft);
        setDragDraft(draft);
      }}
      onPointerMove={(event) => {
        const draft = gesture.draftFor(event);
        if (!draft) return;
        event.stopPropagation();
        updateDraggedDuration(draft, event);
        setDragDraft({ ...draft });
      }}
      onPointerUp={(event) => {
        event.stopPropagation();
        const draft = gesture.finish(event);
        if (!draft) return;
        updateDraggedDuration(draft, event);
        setAtMs(draft.atMs);
        if (draft.durationMs !== null) setDurationMs(draft.durationMs);
      }}
      onPointerCancel={(event) => {
        event.stopPropagation();
        gesture.finish(event);
      }}
      onLostPointerCapture={(event) => {
        event.stopPropagation();
        gesture.lostCapture(event);
      }}
    >
      <div
        aria-hidden="true"
        className="timeline-spacer-ruler-preview"
        data-testid="spacer-ruler-preview"
        data-at-ms={requestAtMs}
        data-duration-ms={requestDurationMs}
        style={{
          left: timeToPx(requestAtMs, pixelsPerMs),
          width: timeToPx(Math.min(plan?.effectiveDeltaMs ?? requestDurationMs, shotDurationMs - requestAtMs), pixelsPerMs),
        }}
      />
    </div>, rulerHost,
  ) : null;

  return (
    <div
      className="timeline-spacer-bar"
      data-testid="timeline-spacer-bar"
      role="region"
      aria-label="插入留白工具"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !isImeComposingEvent(event)) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      {rulerOverlay}
      <span className="timeline-spacer-group">
        <Space size={13} aria-hidden="true" />
        <strong>留白</strong>
      </span>

      <label className="timeline-spacer-group">
        <span className="timeline-spacer-label">位置(ms)</span>
        <input
          type="number"
          className="timeline-spacer-input"
          data-testid="spacer-at-input"
          min={0}
          max={shotDurationMs}
          step={1}
          value={dragDraft?.atMs ?? atMs}
          onKeyDown={(event) => {
            if (isImeComposingEvent(event) || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
            event.preventDefault();
            event.stopPropagation();
            setAtMs((value) => stepTimelineTime(value, shotDurationMs, event.key === 'ArrowUp' ? 1 : -1));
          }}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (Number.isFinite(v)) setAtMs(Math.max(0, Math.min(shotDurationMs, Math.round(v))));
          }}
        />
      </label>

      <label className="timeline-spacer-group">
        <span className="timeline-spacer-label">时长(ms)</span>
        <input
          type="number"
          className="timeline-spacer-input"
          data-testid="spacer-duration-input"
          min={1}
          step={1}
          value={requestDurationMs}
          onKeyDown={(event) => {
            if (isImeComposingEvent(event) || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
            event.preventDefault();
            event.stopPropagation();
            setDurationMs((value) => Math.max(0, stepSignedFrameOffsetMs(value, event.key === 'ArrowUp' ? 1 : -1)));
          }}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (Number.isFinite(v)) setDurationMs(Math.max(0, Math.round(v)));
          }}
        />
      </label>

      <div className="timeline-spacer-segmented" role="group" aria-label="留白作用范围">
        <button
          type="button"
          className={`timeline-spacer-seg-btn ${scope === 'current-track' ? 'is-active' : ''}`}
          data-testid="spacer-scope-current"
          aria-pressed={scope === 'current-track'}
          disabled={!shot || scopeLayers(shot, 'current-track', selectedLayerId, batchLayerIds)?.length === 0}
          onClick={() => setScope('current-track')}
        >
          当前轨道
        </button>
        <button
          type="button"
          className={`timeline-spacer-seg-btn ${scope === 'selected-tracks' ? 'is-active' : ''}`}
          data-testid="spacer-scope-selected"
          aria-pressed={scope === 'selected-tracks'}
          disabled={!shot || scopeLayers(shot, 'selected-tracks', selectedLayerId, batchLayerIds)?.length === 0}
          onClick={() => setScope('selected-tracks')}
        >
          所选轨道
        </button>
        <button
          type="button"
          className={`timeline-spacer-seg-btn ${scope === 'whole-shot' ? 'is-active' : ''}`}
          data-testid="spacer-scope-shot"
          aria-pressed={scope === 'whole-shot'}
          onClick={() => setScope('whole-shot')}
        >
          整个镜头
        </button>
      </div>

      {scope === 'whole-shot' ? <div className="timeline-spacer-segmented" role="group" aria-label="共享音频策略">
        <button
          type="button"
          className={`timeline-spacer-seg-btn ${sharedClipPolicy === 'split' ? 'is-active' : ''}`}
          data-testid="spacer-audio-split"
          aria-pressed={sharedClipPolicy === 'split'}
          onClick={() => setSharedClipPolicy('split')}
        >
          拆分共享音频
        </button>
        <button
          type="button"
          className={`timeline-spacer-seg-btn ${sharedClipPolicy === 'include' ? 'is-active' : ''}`}
          data-testid="spacer-audio-include"
          aria-pressed={sharedClipPolicy === 'include'}
          onClick={() => setSharedClipPolicy('include')}
        >
          整段顺移
        </button>
      </div> : null}

      {plan ? (
        <span className="timeline-spacer-summary" data-testid="spacer-plan-summary">
          <span>
            顺移 {plan.dialogueIds.length} 条对白 · {plan.eventIds.length} 个事件 ·{' '}
            {plan.layerMotionSpans.length} 段位移动画 · {plan.effectiveDeltaMs}ms
          </span>
          {plan.crossTypePlan?.dialoguePlan && (
            <span>关联对白 {plan.crossTypePlan.dialoguePlan.includedDialogueIds.length} 条 · 拆分配音 {plan.crossTypePlan.dialoguePlan.splitAudioClipIds.length} 段</span>
          )}
          {plan.skipped.length > 0 && (
            <span className="timeline-spacer-warning" title={plan.skipped.map((entry) => entry.reason).join('\n')}>
              跳过 {plan.skipped.length} 项
            </span>
          )}
          {plan.unsupported.length > 0 ? (
            <span className="timeline-spacer-warning" data-testid="spacer-unsupported-diagnostic"
              title={plan.unsupported.map((entry) => entry.reason).join('\n')}>
              <AlertTriangle size={12} aria-hidden="true" /> 未支持 {plan.unsupported.length} 项（保持原位）
            </span>
          ) : null}
        </span>
      ) : null}

      {needsExtendConfirm && plan ? (
        <label className="timeline-spacer-group timeline-spacer-warning" data-testid="spacer-extend-confirm">
          <input
            type="checkbox"
            checked={confirmationValid}
            disabled={dragDraft !== null}
            onChange={(e) => setConfirmedPlan(e.target.checked ? plan : null)}
          />
          <span>确认延长镜头至 {plan.extensionToMs ?? shotDurationMs}ms</span>
        </label>
      ) : null}

      {preview.error || errorMessage ? (
        <span className="timeline-spacer-error" data-testid="spacer-error">
          {errorMessage ?? preview.error}
        </span>
      ) : null}

      <button
        type="button"
        className="timeline-spacer-btn is-primary"
        data-testid="spacer-apply"
        disabled={!canApply}
        onClick={handleApply}
      >
        <Check size={12} aria-hidden="true" />
        <span>应用留白</span>
      </button>
      <button
        type="button"
        className="timeline-spacer-btn"
        data-testid="spacer-cancel"
        onClick={onClose}
      >
        <X size={12} aria-hidden="true" />
        <span>取消</span>
      </button>
    </div>
  );
}
