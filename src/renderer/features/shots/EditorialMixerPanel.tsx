import { useContext, useState } from 'react';
import { GenesisScriptContext } from './GenesisScriptContext';
import { inspectLocalSfxGains, isolateLocalSfxGain, localSfxGainClips, saveLocalSfxGain } from '../../../domain/services/LocalSfxGainService';
import { localSfxGainTarget } from '../../../domain/selectors/editorialMix';
import { editorialClock, editorialSequence, editorialView } from '../../../domain/selectors/editorialClock';

import type { EditorialSequence } from '../../../domain/models/editorialSequence';
import { EditorialAudioMixSchema, type EditorialAudioMix, type EditorialAudioBus } from '../../../domain/models/editorialAudioMix';
import type { Project } from '../../../domain/models/project';

function LocalSfxGainControl({ project, sequence, save }: {
  project: Project; sequence: EditorialSequence; save: (mix: EditorialAudioMix) => void;
}) {
  const preview = useContext(GenesisScriptContext);
  const clips = localSfxGainClips(project, sequence.id);
  const statuses = inspectLocalSfxGains(project, sequence.id);
  const stale = statuses.filter(row => row.status === 'stale');
  const [selection, setSelection] = useState<{ id: string; identity: string }>();
  const clipId = selection?.id ?? '';
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(0);
  const [ramp, setRamp] = useState(50);
  const [gain, setGain] = useState(0.4);
  const [error, setError] = useState('');
  const clip = clips.find(row => row.id === clipId && JSON.stringify([row, localSfxGainTarget(project, row)]) === selection?.identity);
  const duration = clip ? clip.endMs - clip.startMs : 0;
  const request = { clipId, startMs: start, endMs: end, rampMs: ramp, gain };
  function act(kind: 'save' | 'before' | 'after', isolated = false) {
    try {
      if (!clip) throw new Error('先选择具体音效。');
      const proposed = saveLocalSfxGain(project, sequence.id, request);
      if (kind === 'save') {
        if (proposed !== project) save(editorialSequence(proposed, sequence.id)!.audioMix!);
      } else {
        const source = kind === 'before' ? project : proposed;
        const view = isolated ? isolateLocalSfxGain(source, sequence.id, clipId) : editorialView(source, sequence.id);
        const first = editorialClock(view).spans[0];
        if (!first || !preview?.preview(view, first.shot.id, 'project', { width: project.width, height: project.height,
          fit: 'contain', startTimeMs: Math.max(0, clip.startMs + start - 300), readOnlySource: project }))
          throw new Error('请先关闭其他预览。');
      }
      setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  }
  return <fieldset><legend>单个音效局部压低</legend>
    <label>音效<select value={clip?.id ?? ''} onChange={event => {
      const selected = clips.find(row => row.id === event.target.value);
      setSelection(selected && { id: selected.id, identity: JSON.stringify([selected, localSfxGainTarget(project, selected)]) });
      setStart(0); setEnd(selected ? selected.endMs - selected.startMs : 0); setError('');
      setRamp(selected ? Math.max(1, Math.min(50, Math.floor((selected.endMs - selected.startMs) / 2))) : 50);
    }}><option value="">选择具体声音</option>{clips.map((row, i) => <option key={row.id} value={row.id}>
      {row.name} · 作品 {row.startMs}–{row.endMs}ms · 第{i + 1}条</option>)}</select></label>
    {stale.length > 0 && <p role="status">{stale.length} 处旧压低设置已失效，未生效。重新选定音效后可重新设置。</p>}
    {selection && !clip && <p role="status">所选音效已变化，请重新选择。</p>}
    {clip && <>
      {stale.find(row => row.clipId === clipId)?.reason && <p role="status">{stale.find(row => row.clipId === clipId)?.reason}</p>}
      <label>音效内起点（ms）<input type="number" min={0} max={duration} value={start} onChange={event => setStart(event.currentTarget.valueAsNumber)} /></label>
      <label>音效内终点（ms）<input type="number" min={1} max={duration} value={end} onChange={event => setEnd(event.currentTarget.valueAsNumber)} /></label>
      <label>压低与恢复各（ms）<input type="number" min={1} max={Math.floor((end - start) / 2)} value={ramp} onChange={event => setRamp(event.currentTarget.valueAsNumber)} /></label>
      <label>重叠区音量 {Math.round(gain * 100)}%<input type="range" min={0} max={0.95} step={0.05} value={gain}
        onChange={event => setGain(event.currentTarget.valueAsNumber)} /></label>
      <button type="button" disabled={!preview || preview.previewOpen} onClick={() => act('before', true)}>独听原版</button>
      <button type="button" disabled={!preview || preview.previewOpen} onClick={() => act('after', true)}>独听压低版</button>
      <button type="button" disabled={!preview || preview.previewOpen} onClick={() => act('before')}>总混音原版</button>
      <button type="button" disabled={!preview || preview.previewOpen} onClick={() => act('after')}>总混音压低版</button>
      <button type="button" disabled={preview?.previewOpen} onClick={() => act('save')}>保留局部压低</button>
    </>}
    {error && <p role="alert">{error}</p>}
  </fieldset>;
}

const busNames: Record<EditorialAudioBus, string> = { dialogue: '配音', music: '配乐', effects: '音效', ambience: '环境音', master: '主输出' };
export function EditorialMixerPanel({ project, sequence, durationMs, save }: {
  project: Project; sequence: EditorialSequence; durationMs: number; save: (mix: EditorialAudioMix) => void;
}) {
  const mix = sequence.audioMix ?? {};
  const [assetId, setAssetId] = useState('');
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(durationMs);
  const [bus, setBus] = useState<'music' | 'effects' | 'ambience'>('music');
  const [issue, setIssue] = useState('');
  const assets = project.assets.filter(asset => asset.kind === 'audio');
  function apply(value: EditorialAudioMix) {
    const parsed = EditorialAudioMixSchema.safeParse(value);
    if (!parsed.success) { setIssue(parsed.error.issues[0]?.message ?? '混音数据无效。'); return; }
    setIssue(''); save(parsed.data);
  }
  const duck = mix.duck ?? { enabled: false, gain: 0.35, attackMs: 120, releaseMs: 320 };
  return <details>
    <summary>作品混音</summary>
    <LocalSfxGainControl project={project} sequence={sequence} save={save} />
    {Object.entries(busNames).map(([key, label]) => {
      const id = key as EditorialAudioBus, value = mix.buses?.[id] ?? { gain: 1 };
      const update = (patch: Partial<typeof value>) => apply({ ...mix, buses: { ...mix.buses, [id]: { ...value, ...patch } } });
      return <fieldset key={id}>
        <legend>{label}</legend>
        <label>音量<input type="number" min={0} max={2} step={0.05} defaultValue={value.gain} key={value.gain}
          onBlur={event => { const gain = Number(event.target.value); if (gain !== value.gain) update({ gain }); }} /></label>
        <label><input type="checkbox" checked={value.mute ?? false} onChange={event => update({ mute: event.target.checked })} />静音</label>
        {id !== 'master' && <label><input type="checkbox" checked={value.solo ?? false} onChange={event => update({ solo: event.target.checked })} />独听</label>}
        <label>音量关键帧（毫秒:音量，逗号分隔）<input defaultValue={value.keys?.map(point => `${point.timeMs}:${point.gain}`).join(', ') ?? ''}
          onBlur={event => { const raw = event.target.value.trim();
            update({ keys: raw ? raw.split(',').map(item => { const [time, gain] = item.split(':');
              return { timeMs: Number(time), gain: gain === undefined ? NaN : Number(gain) }; }) : undefined }); }} /></label>
      </fieldset>;
    })}
    <fieldset><legend>对白压低配乐</legend>
      <label><input type="checkbox" checked={duck.enabled} onChange={event => apply({ ...mix, duck: { ...duck, enabled: event.target.checked } })} />启用</label>
      {([['gain', '对白时配乐比例'], ['attackMs', '压低时长（毫秒）'], ['releaseMs', '恢复时长（毫秒）']] as const).map(([key, label]) =>
        <label key={key}>{label}<input type="number" min={0} max={key === 'gain' ? 1 : 20000} step={key === 'gain' ? 0.05 : 1}
          key={duck[key]} defaultValue={duck[key]} onBlur={event => {
            if (Number(event.target.value) !== duck[key]) apply({ ...mix, duck: { ...duck, [key]: Number(event.target.value) } });
          }} /></label>)}
    </fieldset>
    <fieldset><legend>跨镜头音轨</legend>
      <label>音频<select value={assetId} onChange={event => { setAssetId(event.target.value); const asset = assets.find(row => row.id === event.target.value);
        if (asset?.durationMs) setEnd(Math.min(durationMs, start + asset.durationMs)); }}>
        <option value="">选择工程音频</option>{assets.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
      <label>总线<select value={bus} onChange={event => setBus(event.target.value as typeof bus)}>
        <option value="music">配乐</option><option value="effects">音效</option><option value="ambience">环境音</option></select></label>
      <label>入点<input type="number" min={0} value={start} onChange={event => setStart(Number(event.target.value))} /></label>
      <label>出点<input type="number" min={1} max={durationMs} value={end} onChange={event => setEnd(Number(event.target.value))} /></label>
      <button type="button" disabled={!assetId || end <= start} onClick={() => {
        const asset = assets.find(row => row.id === assetId); if (!asset) return;
        apply({ ...mix, clips: [...(mix.clips ?? []), { id: crypto.randomUUID(), assetId: asset.id, name: asset.name, bus,
          startMs: start, endMs: end, offsetMs: 0, gain: 1 }] });
      }}>添加跨镜头音轨</button>
      <ul>{mix.clips?.map(clip => <li key={clip.id}>{clip.name} · {clip.startMs}–{clip.endMs}ms
        {([['fadeInMs', '淡入'], ['fadeOutMs', '淡出'], ['gain', '音量']] as const).map(([key, label]) =>
          <label key={key}>{label}<input type="number" min={0} defaultValue={clip[key] ?? 0} key={clip[key]}
            step={key === 'gain' ? 0.05 : 1} onBlur={event => {
              const number = Number(event.target.value);
              if (number !== (clip[key] ?? 0)) apply({ ...mix, clips: mix.clips!.map(row => row.id === clip.id ? { ...row, [key]: number } : row) });
            }} /></label>)}
        <button type="button" onClick={() => apply({ ...mix, clips: mix.clips!.filter(row => row.id !== clip.id) })}>移除这一条</button>
      </li>)}</ul>
    </fieldset>
    {issue && <p role="alert">{issue}</p>}
  </details>;
}
