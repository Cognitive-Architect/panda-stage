import { useState, useSyncExternalStore, type FormEvent } from 'react';
import { sampleCompositionSource } from '../../domain/composition-source-time';
import type { CompositionDefinition } from '../../domain/models/composition';
import type { CompositionPlayback } from '../../domain/models/compositionPlayback';
import type { Layer } from '../../domain/models/layer';
import { setCompositionTiming } from '../../domain/services/CompositionService';
import { timelineUiStore } from '../features/timeline/timelineUiStore';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { Button } from '../ui';

export function CompositionTimingControls({ definition, layer, shotId, fps, disabled }: {
  definition: CompositionDefinition; layer: Layer; shotId: string; fps: number; disabled?: boolean;
}) {
  const time = useSyncExternalStore(timelineUiStore.subscribe, timelineUiStore.getSnapshot, timelineUiStore.getSnapshot).currentTimeMs;
  const [error, setError] = useState('');
  const timing = layer.compositionTiming;
  const total = Math.ceil(definition.content.durationMs * fps / 1000);
  const sample = sampleCompositionSource(definition.content.durationMs, fps, time, timing);
  function save(value: CompositionPlayback | null) {
    try {
      editorProjectStore.editProject(project => setCompositionTiming(project, shotId, layer.id, value), '设置合成实例播放');
      setError('');
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  }
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const loop = fields.has('loop'), passes = String(fields.get('passes') ?? '');
    save({ startMs: Number(fields.get('start')), firstFrame: Number(fields.get('first')),
      endFrameExclusive: Number(fields.get('last')), rate: Number(fields.get('rate')),
      reverse: fields.has('reverse'), loop, ...(loop && passes ? { passes: Number(passes) } : {}),
      endBehavior: fields.get('end') === 'release' ? 'release' : 'hold' });
  }
  return <details>
    <summary>实例播放时钟</summary>
    <p>{sample ? `来源第 ${sample.frameIndex} 帧 · 第 ${sample.pass + 1} 轮${sample.holding ? ' · 保持末姿' : ''}` : '当前时刻不显示此实例'}</p>
    <form key={layer.id + JSON.stringify(timing)} className="animation-curve-fields" onSubmit={apply}>
      <label>起点（毫秒）<input name="start" type="number" min="0" defaultValue={timing?.startMs ?? 0} required /></label>
      <label>源入帧（含）<input name="first" type="number" min="0" max={total - 1} defaultValue={timing?.firstFrame ?? 0} required /></label>
      <label>源出帧（不含）<input name="last" type="number" min="1" max={total} defaultValue={timing?.endFrameExclusive ?? total} required /></label>
      <label>速度<input name="rate" type="number" min="0.01" step="any" defaultValue={timing?.rate ?? 1} required /></label>
      <label><input name="reverse" type="checkbox" defaultChecked={timing?.reverse} />倒放</label>
      <label><input name="loop" type="checkbox" defaultChecked={timing?.loop} />循环</label>
      <label>轮数（空白为不限）<input name="passes" type="number" min="1" max="10000" defaultValue={timing?.passes} /></label>
      <label>结束<select name="end" defaultValue={timing?.endBehavior ?? 'hold'}>
        <option value="hold">保持末姿</option><option value="release">释放画面</option>
      </select></label>
      <Button type="submit" disabled={disabled}>应用播放设置</Button>
      {timing && <Button type="button" variant="secondary" disabled={disabled} onClick={() => save(null)}>恢复普通播放</Button>}
    </form>
    {error && <p role="alert">{error}</p>}
  </details>;
}
