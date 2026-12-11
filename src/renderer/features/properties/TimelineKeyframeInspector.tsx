import { useState, useSyncExternalStore } from 'react';
import { Crosshair, KeyRound } from 'lucide-react';
import {
  applyDiscretePropertyKeyMove,
  planDiscretePropertyKeyMove,
  sameAnimationTarget,
  setDiscretePropertyKeysEasing,
  setDiscretePropertyKeysValue,
  type AnimationInterpolation,
  type AnimationProperty,
  type DiscretePropertyKeyRef,
  type Project,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { timelineUiStore } from '../timeline/timelineUiStore';

const PROPERTY_LABELS: Record<AnimationProperty, string> = {
  'transform.offsetX': '位置 X',
  'transform.offsetY': '位置 Y',
  'transform.rotationDeg': '旋转 (°)',
  'transform.scaleX': '缩放 X',
  'transform.scaleY': '缩放 Y',
  'appearance.opacity': '不透明度',
  'appearance.visible': '显隐',
};

const INTERPOLATION_OPTIONS: readonly {
  readonly value: AnimationInterpolation;
  readonly label: string;
}[] = [
  { value: 'linear', label: '线性' },
  { value: 'ease-in', label: '缓入' },
  { value: 'ease-out', label: '缓出' },
  { value: 'ease-in-out', label: '缓入缓出' },
  { value: 'step', label: '阶跃保持' },
];

export interface TimelineKeyframeInspectorProps {
  readonly project: Project;
  readonly shotId: string;
  readonly disabled?: boolean;
  readonly onLocateTimeline?: () => void;
}

/**
 * Cross-panel discrete keyframe inspector (#1602).
 * Displays and edits AUTHORED keyframe time/value/interpolation directly from
 * formal `layer.shotMotion?.tracks` (never confusing authored key values with
 * playhead evaluated values). Passive selection never steals focus or scrolls.
 */
export function TimelineKeyframeInspector({
  project,
  shotId,
  disabled = false,
  onLocateTimeline,
}: TimelineKeyframeInspectorProps): React.JSX.Element | null {
  const selectedTimeItems = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelectedTimeItems,
  );
  const [shiftDeltaInput, setShiftDeltaInput] = useState<string>('0');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const shot = project.shots.find((candidate) => candidate.id === shotId);
  if (!shot) return null;

  const keyItems = selectedTimeItems.filter(
    (item): item is Extract<(typeof selectedTimeItems)[number], { kind: 'property-key' }> =>
      item.kind === 'property-key',
  );
  if (keyItems.length === 0) return null;

  const resolvedKeys = keyItems
    .map((item) => {
      const layer = shot.layers.find((l) => l.id === item.layerId);
      const track = layer?.shotMotion?.tracks?.find(
        (t) => t.property === item.property && sameAnimationTarget(t.target, item.target),
      );
      const keyframe = track?.keys.find((k) => k.timeMs === item.timeMs);
      if (!layer || !track || !keyframe) return null;
      return { item, layer, track, keyframe };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  if (resolvedKeys.length === 0) return null;

  const refs: DiscretePropertyKeyRef[] = resolvedKeys.map((r) => ({
    layerId: r.item.layerId,
    target: r.item.target,
    property: r.item.property,
    timeMs: r.item.timeMs,
  }));

  const isSingle = resolvedKeys.length === 1;
  const single = isSingle ? resolvedKeys[0]! : null;
  const commonInterp = resolvedKeys.every(
    (r) => r.keyframe.interpolationToNext === resolvedKeys[0]!.keyframe.interpolationToNext,
  )
    ? resolvedKeys[0]!.keyframe.interpolationToNext
    : '';

  const hasVisibilityKeys = refs.some(ref => ref.property === 'appearance.visible');

  const runEdit = (fn: () => void) => {
    if (disabled) return;
    try {
      setErrorMessage(null);
      fn();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : '编辑关键帧失败。');
    }
  };

  const handleSingleValueChange = (raw: string) => {
    if (!single) return;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed === single.keyframe.value) return;
    runEdit(() => {
      editorProjectStore.editProject(
        (current) =>
          setDiscretePropertyKeysValue(current, {
            shotId,
            keys: [
              {
                layerId: single.item.layerId,
                target: single.item.target,
                property: single.item.property,
                timeMs: single.item.timeMs,
              },
            ],
            mode: 'set',
            value: parsed,
          }),
        '编辑关键帧作者值',
      );
    });
  };

  const handleSingleTimeChange = (raw: string) => {
    if (!single) return;
    const targetTime = Math.round(Number(raw));
    if (!Number.isFinite(targetTime) || targetTime === single.item.timeMs) return;
    const deltaMs = targetTime - single.item.timeMs;
    const deltaFrames = Math.round((deltaMs * 24) / 1_000);
    if (deltaFrames === 0) return;
    runEdit(() => {
      const remapped = editorProjectStore.editProjectWithResult((current) => {
        const plan = planDiscretePropertyKeyMove(current, {
          shotId,
          keys: [
            {
              layerId: single.item.layerId,
              target: single.item.target,
              property: single.item.property,
              timeMs: single.item.timeMs,
            },
          ],
          deltaFrames,
        });
        const result = applyDiscretePropertyKeyMove(current, plan);
        return { project: result.project, value: result.remappedKeys };
      }, '移动关键帧时间');
      selectionStore.selectTimeItems(
        remapped.value.map((key) => ({ kind: 'property-key' as const, ...key })),
      );
    });
  };

  const handleBatchShift = () => {
    const deltaMs = Math.round(Number(shiftDeltaInput));
    const deltaFrames = Math.round((deltaMs * 24) / 1_000);
    if (!Number.isFinite(deltaMs) || deltaFrames === 0) return;
    runEdit(() => {
      const remapped = editorProjectStore.editProjectWithResult((current) => {
        const plan = planDiscretePropertyKeyMove(current, {
          shotId,
          keys: refs,
          deltaFrames,
        });
        const result = applyDiscretePropertyKeyMove(current, plan);
        return { project: result.project, value: result.remappedKeys };
      }, '批量偏移关键帧时间');
      selectionStore.selectTimeItems(
        remapped.value.map((key) => ({ kind: 'property-key' as const, ...key })),
      );
      setShiftDeltaInput('0');
    });
  };

  const handleInterpolationChange = (interpolation: AnimationInterpolation) => {
    runEdit(() => {
      editorProjectStore.editProject(
        (current) =>
          setDiscretePropertyKeysEasing(current, {
            shotId,
            keys: refs,
            interpolation,
          }).project,
        '修改关键帧插值缓动',
      );
    });
  };

  const handleLocate = () => {
    const first = resolvedKeys[0]!;
    timelineUiStore.seek(first.item.timeMs, shot.durationMs);
    const scopeKey = `${editorProjectStore.getProjectInstanceId() ?? 'p'}:${shotId}`;
    timelineUiStore.setTrackExpanded(scopeKey, first.item.layerId, true);
    onLocateTimeline?.();
  };

  return (
    <section
      className="inspector-section timeline-keyframe-inspector"
      data-testid="timeline-keyframe-inspector"
      aria-label="已选关键帧属性"
    >
      <div className="inspector-section-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <KeyRound size={14} aria-hidden="true" />
          <strong>
            {isSingle
              ? `关键帧作者值 · ${PROPERTY_LABELS[single!.item.property]}`
              : `已选 ${resolvedKeys.length} 个关键帧（作者值）`}
          </strong>
        </span>
        <button
          type="button"
          className="inspector-inline-btn"
          data-testid="inspector-locate-keyframe"
          onClick={handleLocate}
          title="显式定位播放头到当前关键帧并展开轨道"
        >
          <Crosshair size={12} aria-hidden="true" />
          <span>定位到时间轴</span>
        </button>
      </div>

      {isSingle && single ? (
        <div className="inspector-grid" style={{ display: 'grid', gap: 6, marginTop: 6 }}>
          <div style={{ fontSize: 11, opacity: 0.8 }}>
            对象：{single.layer.name} · 仅编辑该关键帧作者值（非播放头求值）
          </div>
          <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span>作者时间 (ms)</span>
            <input
              type="number"
              data-testid="keyframe-inspector-time"
              disabled={disabled || single.item.timeMs === 0}
              defaultValue={single.item.timeMs}
              key={`time:${single.item.layerId}:${single.item.property}:${single.item.timeMs}`}
              onBlur={(e) => handleSingleTimeChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSingleTimeChange(e.currentTarget.value);
              }}
              style={{ width: 96 }}
            />
          </label>
          <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span>作者值</span>
            {single.item.property === 'appearance.visible' ? (
              <select
                data-testid="keyframe-inspector-value"
                disabled={disabled}
                value={single.keyframe.value}
                onChange={event => handleSingleValueChange(event.target.value)}
              >
                <option value={1}>显示</option>
                <option value={0}>隐藏</option>
              </select>
            ) : (
            <input
              type="number"
              step={single.item.property === 'appearance.opacity' ? 0.01 : 'any'}
              min={single.item.property === 'appearance.opacity' ? 0 : undefined}
              max={single.item.property === 'appearance.opacity' ? 1 : undefined}
              data-testid="keyframe-inspector-value"
              disabled={disabled}
              defaultValue={single.keyframe.value}
              key={`val:${single.item.layerId}:${single.item.property}:${single.item.timeMs}:${single.keyframe.value}`}
              onBlur={(e) => handleSingleValueChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSingleValueChange(e.currentTarget.value);
              }}
              style={{ width: 96 }}
            />
            )}
          </label>
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 6, marginTop: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span>统一偏移 (ms)</span>
            <input
              type="number"
              data-testid="keyframe-inspector-batch-delta"
              disabled={disabled}
              value={shiftDeltaInput}
              onChange={(e) => setShiftDeltaInput(e.target.value)}
              style={{ width: 78 }}
            />
            <button
              type="button"
              data-testid="keyframe-inspector-batch-apply"
              disabled={disabled}
              onClick={handleBatchShift}
            >
              偏移
            </button>
          </div>
        </div>
      )}

      <label
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          marginTop: 6,
        }}
      >
        <span>出段插值</span>
        <select
          data-testid="keyframe-inspector-easing"
          title={hasVisibilityKeys ? '显隐关键帧始终使用保持插值' : undefined}
          disabled={disabled || hasVisibilityKeys}
          value={commonInterp}
          onChange={(e) => {
            if (e.target.value) handleInterpolationChange(e.target.value as AnimationInterpolation);
          }}
        >
          {commonInterp === '' ? <option value="">（混合插值）</option> : null}
          {INTERPOLATION_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </label>

      {errorMessage ? (
        <div
          role="alert"
          data-testid="keyframe-inspector-error"
          style={{ color: 'var(--danger-text, #f87171)', fontSize: 11, marginTop: 4 }}
        >
          {errorMessage}
        </div>
      ) : null}
    </section>
  );
}
