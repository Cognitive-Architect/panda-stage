import './timelineSpacerBar.css';
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, Space, X } from 'lucide-react';
import type { InsertTimeGapPlan, SharedAudioClipPolicy } from '../../../domain';
import { timelineBatchStore } from '../../stores/timelineBatchStore';

export type SpacerScope = 'current-track' | 'selected-tracks' | 'whole-shot';

export interface TimelineSpacerBarProps {
  readonly currentTimeMs: number;
  readonly shotDurationMs: number;
  readonly selectedLayerId: string | null;
  readonly batchLayerIds: readonly string[];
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
  disabled = false,
  onClose,
}: TimelineSpacerBarProps): React.JSX.Element {
  const [atMs, setAtMs] = useState<number>(Math.round(currentTimeMs));
  const [durationMs, setDurationMs] = useState<number>(500);
  const [scope, setScope] = useState<SpacerScope>('whole-shot');
  const [sharedClipPolicy, setSharedClipPolicy] = useState<SharedAudioClipPolicy>('split');
  const [confirmShotExtend, setConfirmShotExtend] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    setAtMs(Math.round(currentTimeMs));
  }, [currentTimeMs]);

  const effectiveLayerIds = useMemo<readonly string[] | undefined>(() => {
    if (scope === 'whole-shot') return undefined;
    if (scope === 'current-track') {
      return selectedLayerId ? [selectedLayerId] : undefined;
    }
    const merged = batchLayerIds.length > 0 ? batchLayerIds : selectedLayerId ? [selectedLayerId] : [];
    return merged.length > 0 ? merged : undefined;
  }, [scope, selectedLayerId, batchLayerIds]);

  const planResult = useMemo<{ plan: InsertTimeGapPlan | null; error: string | null }>(() => {
    if (durationMs <= 0) {
      return { plan: null, error: '留白时长必须大于 0 ms。' };
    }
    try {
      const plan = timelineBatchStore.planInsertGap({
        atMs: Math.max(0, Math.min(shotDurationMs, Math.round(atMs))),
        durationMs: Math.round(durationMs),
        ...(effectiveLayerIds ? { layerIds: effectiveLayerIds } : {}),
        sharedClipPolicy,
      });
      return { plan, error: null };
    } catch (error) {
      return {
        plan: null,
        error: error instanceof Error ? error.message : '无法规划插入留白。',
      };
    }
  }, [atMs, durationMs, effectiveLayerIds, sharedClipPolicy, shotDurationMs]);

  const plan = planResult.plan;
  const needsExtendConfirm = Boolean(plan?.needsShotExtension);
  const canApply =
    !disabled &&
    plan !== null &&
    plan.changedCount > 0 &&
    (!needsExtendConfirm || confirmShotExtend);

  const handleApply = () => {
    if (!canApply) return;
    try {
      setErrorMessage(null);
      timelineBatchStore.applyInsertGap({
        atMs: Math.max(0, Math.min(shotDurationMs, Math.round(atMs))),
        durationMs: Math.round(durationMs),
        ...(effectiveLayerIds ? { layerIds: effectiveLayerIds } : {}),
        sharedClipPolicy,
      });
      onClose();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : '插入留白失败。');
    }
  };

  return (
    <div
      className="timeline-spacer-bar"
      data-testid="timeline-spacer-bar"
      role="region"
      aria-label="插入留白工具"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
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
          step={42}
          value={atMs}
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
          step={100}
          value={durationMs}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (Number.isFinite(v)) {
              setDurationMs(Math.max(1, Math.round(v)));
              setConfirmShotExtend(false);
            }
          }}
        />
      </label>

      <div className="timeline-spacer-segmented" role="group" aria-label="留白作用范围">
        <button
          type="button"
          className={`timeline-spacer-seg-btn ${scope === 'current-track' ? 'is-active' : ''}`}
          data-testid="spacer-scope-current"
          disabled={!selectedLayerId}
          onClick={() => setScope('current-track')}
        >
          当前轨道
        </button>
        <button
          type="button"
          className={`timeline-spacer-seg-btn ${scope === 'selected-tracks' ? 'is-active' : ''}`}
          data-testid="spacer-scope-selected"
          disabled={batchLayerIds.length === 0 && !selectedLayerId}
          onClick={() => setScope('selected-tracks')}
        >
          所选轨道
        </button>
        <button
          type="button"
          className={`timeline-spacer-seg-btn ${scope === 'whole-shot' ? 'is-active' : ''}`}
          data-testid="spacer-scope-shot"
          onClick={() => setScope('whole-shot')}
        >
          整个镜头
        </button>
      </div>

      <div className="timeline-spacer-segmented" role="group" aria-label="共享音频策略">
        <button
          type="button"
          className={`timeline-spacer-seg-btn ${sharedClipPolicy === 'split' ? 'is-active' : ''}`}
          data-testid="spacer-audio-split"
          onClick={() => setSharedClipPolicy('split')}
        >
          拆分共享音频
        </button>
        <button
          type="button"
          className={`timeline-spacer-seg-btn ${sharedClipPolicy === 'include' ? 'is-active' : ''}`}
          data-testid="spacer-audio-include"
          onClick={() => setSharedClipPolicy('include')}
        >
          整段顺移
        </button>
      </div>

      {plan ? (
        <span className="timeline-spacer-summary" data-testid="spacer-plan-summary">
          <span>
            顺移 {plan.dialogueIds.length} 条对白 · {plan.eventIds.length} 个事件 ·{' '}
            {plan.layerMotionSpans.length} 段位移动画
          </span>
          {plan.unsupported.length > 0 ? (
            <span className="timeline-spacer-warning" data-testid="spacer-unsupported-diagnostic">
              <AlertTriangle size={12} aria-hidden="true" /> 未支持 {plan.unsupported.length} 项（保持原位）
            </span>
          ) : null}
        </span>
      ) : null}

      {needsExtendConfirm && plan ? (
        <label className="timeline-spacer-group timeline-spacer-warning" data-testid="spacer-extend-confirm">
          <input
            type="checkbox"
            checked={confirmShotExtend}
            onChange={(e) => setConfirmShotExtend(e.target.checked)}
          />
          <span>确认延长镜头至 {plan.extensionToMs ?? shotDurationMs}ms</span>
        </label>
      ) : null}

      {planResult.error || errorMessage ? (
        <span className="timeline-spacer-error" data-testid="spacer-error">
          {errorMessage ?? planResult.error}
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
