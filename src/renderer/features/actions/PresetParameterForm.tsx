import { useState, type FormEvent } from 'react';
import type {
  ActionPresetDefinition,
  CreatePresetEventsParams,
} from '../../../domain';

export interface ExpressionOption {
  id: string;
  name: string;
}

interface PresetParameterFormProps {
  preset: ActionPresetDefinition;
  characterExpressions: readonly ExpressionOption[];
  onApply: (params: CreatePresetEventsParams) => void;
  onPreview?: (params: CreatePresetEventsParams) => void;
  onCancel: () => void;
  initialStartMs?: number;
  onPickPoint?: (accept: (point: { x: number; y: number }) => void) => void;
  policyControls?: React.ReactNode;
}

/**
 * Collects the parameters for a single preset and dispatches them upward.
 * It never touches the DOM/Konva nodes directly — it only emits params that
 * the bridge store turns into timeline events.
 */
export function PresetParameterForm({
  preset,
  characterExpressions,
  onApply,
  onPreview,
  onCancel, initialStartMs, onPickPoint, policyControls,
}: PresetParameterFormProps): React.JSX.Element {
  const [expressionId, setExpressionId] = useState(
    characterExpressions[0]?.id ?? '',
  );
  const [startMs, setStartMs] = useState(String(initialStartMs ?? 0));
  const [targetX, setTargetX] = useState('');
  const [targetY, setTargetY] = useState('');
  const [scaleFactor, setScaleFactor] = useState('1.3');
  const [amplitudeX, setAmplitudeX] = useState('24');
  const [amplitudeY, setAmplitudeY] = useState('0');
  const [frequencyHz, setFrequencyHz] = useState('6');
  const [durationMs, setDurationMs] = useState(String(preset.defaultDurationMs));
  const [status, setStatus] = useState('');

  const buildParams = (): CreatePresetEventsParams => {
    const params: CreatePresetEventsParams = {};
    if (initialStartMs !== undefined) {
      const start = Number(startMs);
      if (!startMs.trim() || !Number.isSafeInteger(start) || start < 0) throw new Error('请输入有效的起始时间。');
      params.startMs = start;
    }
    const duration = Number(durationMs);
    if (initialStartMs !== undefined && (!durationMs.trim() || !Number.isSafeInteger(duration) || duration < 1)) {
      throw new Error('请输入大于零的整数时长。');
    }
    if (Number.isFinite(duration) && duration > 0) {
      params.durationMs = Math.round(duration);
    }
    if (preset.id === 'move-to') {
      const x = Number(targetX);
      const y = Number(targetY);
      if (initialStartMs !== undefined && (!targetX.trim() || !targetY.trim() || !Number.isFinite(x) || !Number.isFinite(y))) {
        throw new Error('请在舞台上选取终点，或填写有效坐标。');
      }
      if (Number.isFinite(x)) params.targetX = x;
      if (Number.isFinite(y)) params.targetY = y;
    }
    if (preset.id === 'scale-emphasis') {
      const factor = Number(scaleFactor);
      if (Number.isFinite(factor) && factor > 0) params.scaleFactor = factor;
    }
    if (preset.id === 'shake') {
      const ax = Number(amplitudeX);
      const ay = Number(amplitudeY);
      const hz = Number(frequencyHz);
      if (Number.isFinite(ax)) params.amplitudeX = ax;
      if (Number.isFinite(ay)) params.amplitudeY = ay;
      if (Number.isFinite(hz) && hz > 0) params.frequencyHz = hz;
    }
    if (preset.id === 'expression-switch') {
      params.expressionId = expressionId;
    }
    return params;
  };

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    try {
      setStatus('');
      onApply(buildParams());
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '应用失败。');
    }
  };

  const valueFor = (name: string): string => {
    if (name === 'targetX') return targetX;
    if (name === 'targetY') return targetY;
    if (name === 'scaleFactor') return scaleFactor;
    if (name === 'amplitudeX') return amplitudeX;
    if (name === 'amplitudeY') return amplitudeY;
    if (name === 'frequencyHz') return frequencyHz;
    return durationMs;
  };

  const setValueFor = (name: string, value: string): void => {
    if (name === 'targetX') setTargetX(value);
    else if (name === 'targetY') setTargetY(value);
    else if (name === 'scaleFactor') setScaleFactor(value);
    else if (name === 'amplitudeX') setAmplitudeX(value);
    else if (name === 'amplitudeY') setAmplitudeY(value);
    else if (name === 'frequencyHz') setFrequencyHz(value);
    else setDurationMs(value);
  };

  return (
    <form className="preset-parameter-form" onSubmit={submit}>
      <p className="preset-parameter-title">
        {preset.label} · 参数
      </p>
      {initialStartMs !== undefined && <label>起始时间 (ms)<input data-testid="preset-param-startMs"
        inputMode="numeric" value={startMs} onChange={(event) => setStartMs(event.currentTarget.value)} /></label>}
      {preset.id === 'move-to' && onPickPoint && <button type="button" onClick={() => onPickPoint((point) => {
        setTargetX(String(Math.round(point.x * 100) / 100));
        setTargetY(String(Math.round(point.y * 100) / 100));
      })}>在舞台拾取终点</button>}
      {preset.parameterFields.map((field) => {
        if (field.kind === 'expression') {
          return (
            <label key={field.name}>
              {field.label}
              <select
                data-testid={`preset-param-${field.name}`}
                onChange={(event) => setExpressionId(event.target.value)}
                value={expressionId}
              >
                {characterExpressions.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name}
                  </option>
                ))}
              </select>
            </label>
          );
        }
        return (
          <label key={field.name}>
            {field.label}
            <input
              data-testid={`preset-param-${field.name}`}
              inputMode="decimal"
              onChange={(event) => setValueFor(field.name, event.target.value)}
              value={valueFor(field.name)}
            />
          </label>
        );
      })}
      {policyControls}
      <div className="preset-parameter-actions">
        <button type="submit">应用</button>
        {onPreview && <button type="button" onClick={() => {
          try { setStatus(''); onPreview(buildParams()); } catch (error) {
            setStatus(error instanceof Error ? error.message : '无法预览。');
          }
        }}>预览</button>}
        <button type="button" onClick={onCancel}>
          取消
        </button>
      </div>
      <output data-testid="preset-parameter-status">{status}</output>
    </form>
  );
}
