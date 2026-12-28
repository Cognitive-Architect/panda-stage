import { useState, useSyncExternalStore } from 'react';
import {
  frameIndexForTimeMs, frameTimeMs,
  type BackgroundScrollDirection, type BackgroundTileInput, type Layer, type Project,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';

interface BackgroundTilesPanelProps {
  onCancel(): void;
  onPreview?(project: Project, timeMs: number): void;
  onApplied?(layers: readonly Layer[]): void;
  targetLayerId?: string;
  initialTimeMs?: number;
  suspended?: boolean;
}

function currentTargetKey(targetLayerId?: string): string {
  return JSON.stringify([
    editorProjectStore.getProjectInstanceId(),
    shotStore.getCurrentShotId(),
    targetLayerId ?? selectionStore.getSelectedLayerId(),
  ]);
}

export function BackgroundTilesPanel(props: BackgroundTilesPanelProps): React.JSX.Element {
  useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot);
  useSyncExternalStore(shotStore.subscribe, shotStore.getCurrentShotId);
  useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedLayerId);
  return <BackgroundTilesDraft key={currentTargetKey(props.targetLayerId)} {...props} />;
}

function BackgroundTilesDraft({
  onCancel, onPreview, onApplied, targetLayerId, initialTimeMs = 0, suspended = false,
}: BackgroundTilesPanelProps): React.JSX.Element {
  const targetKey = currentTargetKey(targetLayerId);
  const snapshot = editorProjectStore.getSnapshot();
  const layerId = targetLayerId ?? selectionStore.getSelectedLayerId();
  const [mode, setMode] = useState<BackgroundTileInput['mode']>('static');
  const [direction, setDirection] = useState<BackgroundScrollDirection>('left');
  const [period, setPeriod] = useState('24');
  const [startFrame, setStartFrame] = useState(() => String(frameIndexForTimeMs(initialTimeMs)));
  const [hideTemplate, setHideTemplate] = useState(false);
  const [error, setError] = useState('');
  const shot = snapshot?.project.shots.find(({ id }) => id === shotStore.getCurrentShotId());
  const canHideTemplate = shot && layerId && shot.backgroundLayerId !== layerId &&
    !shot.timelineEvents.some((event) => event.layerId === layerId && event.type === 'visibility');
  const frame = startFrame.trim() === '' ? Number.NaN : Number(startFrame);
  const startTimeMs = Number.isSafeInteger(frame) && frame >= 0 ? frameTimeMs(frame) : Number.NaN;
  const placement = { startTimeMs, ...(hideTemplate ? { hideTemplate: true } : {}) };
  const input: BackgroundTileInput = mode === 'static' ? { mode, ...placement }
    : { mode, direction, periodFrames: Number(period), ...placement };
  let plan: ReturnType<typeof layerStore.planBackgroundTiles> | undefined;
  let message = '';
  try {
    if (!layerId) throw new Error('请选择图片或 Graphic 作为背景模板。');
    plan = layerStore.planBackgroundTiles(layerId, input);
  } catch (cause) {
    message = cause instanceof Error ? cause.message : '无法读取背景模板。';
  }

  function run(kind: 'preview' | 'apply') {
    if (suspended || !plan || !layerId || currentTargetKey(targetLayerId) !== targetKey ||
      editorProjectStore.getSnapshot() !== snapshot) return;
    try {
      if (kind === 'preview') onPreview?.(layerStore.previewBackgroundTiles(layerId, input), startTimeMs);
      else {
        const layers = layerStore.generateBackgroundTiles(layerId, input);
        onApplied?.(layers);
      }
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '背景铺排生成失败。');
    }
  }

  return (
    <form aria-label="背景铺排 / 循环" className="grid-array-panel" noValidate onSubmit={(event) => {
      event.preventDefault();
      run('apply');
    }}>
      <fieldset className="grid-array-fields" disabled={suspended} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
        <label className="grid-array-field">
          <span>模式</span>
          <select value={mode} onChange={(event) => { setMode(event.target.value === 'loop' ? 'loop' : 'static'); setError(''); }}>
            <option value="static">静态铺排</option>
            <option value="loop">循环</option>
          </select>
        </label>
        <label className="grid-array-field">
          <span>起点（帧）</span>
          <input type="number" min={0} step={1} value={startFrame}
            onChange={(event) => { setStartFrame(event.target.value); setError(''); }} />
        </label>
        {mode === 'loop' && <>
          <label className="grid-array-field">
            <span>方向</span>
            <select value={direction} onChange={(event) => { setDirection(event.target.value as BackgroundScrollDirection); setError(''); }}>
              <option value="left">向左</option>
              <option value="right">向右</option>
              <option value="up">向上</option>
              <option value="down">向下</option>
            </select>
          </label>
          <label className="grid-array-field">
            <span>周期（帧）</span>
            <input type="number" min={1} step={1} value={period} onChange={(event) => { setPeriod(event.target.value); setError(''); }} />
          </label>
        </>}
      </fieldset>
      {(canHideTemplate || hideTemplate) && <label className="grid-array-field">
        <input type="checkbox" checked={hideTemplate} disabled={suspended}
          onChange={(event) => { setHideTemplate(event.target.checked); setError(''); }} />
        <span>从起点隐藏模板</span>
      </label>}
      <div className="grid-array-status" role="status">
        {message || error || (plan && `${plan.count} 个副本 · 保留模板`)}
      </div>
      <div className="grid-array-actions">
        <Button type="button" onClick={onCancel}>取消</Button>
        {onPreview && <Button type="button" disabled={!plan || suspended} onClick={() => run('preview')}>预览</Button>}
        <Button type="submit" disabled={!plan || suspended}>生成</Button>
      </div>
    </form>
  );
}
