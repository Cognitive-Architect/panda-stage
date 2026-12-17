import { useState, useSyncExternalStore, type FormEvent } from 'react';
import { collectCompositionAudioOccurrences, type CompositionAudioOccurrence } from '../../domain/composition-audio-occurrences';
import { sampleCompositionSource } from '../../domain/composition-source-time';
import type { CompositionDefinition } from '../../domain/models/composition';
import type { CompositionPlayback } from '../../domain/models/compositionPlayback';
import type { Layer } from '../../domain/models/layer';
import type { Project } from '../../domain/models/project';
import type { Shot } from '../../domain/models/shot';
import { setCompositionTiming, setCompositionVolume } from '../../domain/services/CompositionService';
import { timelineUiStore } from '../features/timeline/timelineUiStore';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { Button } from '../ui';

function describeAudioPath(project: Project, shot: Shot, path: CompositionAudioOccurrence['instancePath']) {
  let content: Shot | undefined = shot;
  return path?.map(({ layerId, pass }) => {
    const owner: Layer | undefined = content?.layers.find(item => item.id === layerId);
    const source = owner?.source;
    content = source?.kind === 'composition'
      ? project.compositions?.find(row => row.id === source.compositionId)?.content : undefined;
    return `${owner?.name ?? '实例'} [${layerId.slice(0, 8)}] · 第 ${pass + 1} 轮`;
  }).join(' → ');
}

export function CompositionTimingControls({ definition, layer, shotId, fps, disabled }: {
  definition: CompositionDefinition; layer: Layer; shotId: string; fps: number; disabled?: boolean;
}) {
  const time = useSyncExternalStore(timelineUiStore.subscribe, timelineUiStore.getSnapshot, timelineUiStore.getSnapshot).currentTimeMs;
  const [error, setError] = useState('');
  const timing = layer.compositionTiming;
  const snapshot = editorProjectStore.getEditingSnapshot();
  const shot = snapshot?.project.shots.find(item => item.id === shotId);
  const audible = shot && snapshot ? collectCompositionAudioOccurrences(snapshot.project, shot)
    .filter(clip => clip.instancePath?.[0]?.layerId === layer.id) : [];
  const total = Math.ceil(definition.content.durationMs * fps / 1000);
  const sample = sampleCompositionSource(definition.content.durationMs, fps, time, timing, timing ? 'frame-sample' : 'continuous');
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
      reverse: fields.has('reverse'), loop, ...(timing?.frameWindow ? { frameWindow: true as const } : {}),
      ...(loop && passes ? { passes: Number(passes) } : {}),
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
    <form className="animation-curve-fields" key={layer.id + ':' + layer.compositionVolume} onSubmit={event => {
      event.preventDefault();
      try {
        const value = Number(new FormData(event.currentTarget).get('volume'));
        editorProjectStore.editProject(project => setCompositionVolume(project, shotId, layer.id, value), '设置合成实例音量');
        setError('');
      } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
    }}>
      <label>实例音量<input name="volume" type="number" min="0" max="2" step="0.05" defaultValue={layer.compositionVolume ?? 1} /></label>
      <Button type="submit" disabled={disabled}>应用音量</Button>
    </form>
    {audible.length > 0 && shot && snapshot && <details>
      <summary>音频出现（{audible.length}）</summary>
      <ul>{audible.map(clip => <li key={clip.id} title={clip.instancePath?.map(step => step.layerId).join(' → ')}>
        {clip.name} · {clip.startMs}–{clip.endMs} 毫秒 · {clip.reverse ? '倒放' : '正放'}
        <br />{describeAudioPath(snapshot.project, shot, clip.instancePath)}
      </li>)}</ul>
    </details>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
