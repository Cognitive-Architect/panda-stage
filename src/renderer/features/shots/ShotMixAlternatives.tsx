import { useState } from 'react';
import type { Project, Shot } from '../../../domain';
import type { ShotMixInput } from '../../../domain/models/shotMix';
import { gapMethodLabels, gapSources, type findShotAlternatives } from '../../../domain/scene/shotMixAlternatives';
import { Button } from '../../ui';

type Gap = NonNullable<ShotMixInput['missing']>;
export function ShotMixAlternatives({ project, shot, target, selected, set, options }: {
  project: Project; shot: Shot; target: string; selected?: Gap;
  set(value?: Gap): void; options?: ReturnType<typeof findShotAlternatives>;
}) {
  const [query, search] = useState(selected?.name ?? '');
  const [helper, choose] = useState('');
  const [asset, listen] = useState('');
  const [offset, seek] = useState(0);
  const last = Math.ceil(shot.durationMs * project.fps / 1000);
  const [start, from] = useState((selected?.fromFrame ?? 0) + 1);
  const [end, until] = useState(selected?.untilFrame ?? last);
  const [prefer, rank] = useState<Gap['prefer']>(selected?.prefer ?? 'effect');
  const props = shot.layers.filter(l => l.id !== shot.backgroundLayerId && l.id !== target && l.source.kind === 'asset');
  const audio = project.assets.filter(row => row.kind === 'audio');
  const tryIt = (method?: Gap['method'], imageAssetId?: string) => set({ name: query.trim(), prefer, layerId: target, method,
    ...method === 'borrow' ? { imageAssetId } : {},
    fromFrame: start-1, untilFrame: end,
    ...method === 'cover' ? { helperId: helper || props[0]?.id } : {},
    ...method === 'sound' ? { audioAssetId: asset || audio[0]?.id, offsetMs: offset } : {} });
  return <details>
    <summary>缺件对照{selected && ' · ' + selected.name}</summary>
    <div className="genesis-trial-controls" onChange={() => set()}>
      <input aria-label="缺件名称" maxLength={200} placeholder="找原件" value={query} onChange={e => search(e.target.value)} />
      <select aria-label="处理偏好" value={prefer} onChange={e => rank(e.target.value as Gap['prefer'])}>
        <option value="effect">画面优先</option><option value="work">省工优先</option>
      </select>
      <Button variant="secondary" disabled={!query.trim()} onClick={() => tryIt()}>查工程</Button>
      {selected && <Button variant="secondary" onClick={() => set()}>撤下对照</Button>}
    </div>
    {selected && <>
      {options && <details>
        <summary>找到 {options.count} 条线索 · {options.options.join('、')}</summary>
        {options.hits.map((h,i) => <div key={i} title={h.assetId ?? h.animationId ?? h.layerId}>
          {gapSources[h.kind]} · {h.name}{h.frame !== undefined && ' · 第 ' + (h.frame+1) + ' 帧'}
          {h.status === 'restricted' ? ' · 受限' : h.assetId && <Button
            variant={selected.imageAssetId === h.assetId ? 'primary' : 'secondary'}
            disabled={start < 1 || end < start || end > last}
            onClick={() => tryIt('borrow', h.assetId)}>试摆此件</Button>}</div>)}
      </details>}
      <div className="genesis-trial-controls" onChange={() => { if (selected.method) tryIt(); }}>
        <label>起帧<input aria-label="缺件起帧" type="number" value={start} min={1} max={last}
          onChange={e => from(Number(e.target.value))} /></label>
        <label>末帧<input aria-label="缺件末帧" type="number" value={end} min={start} max={last}
          onChange={e => until(Number(e.target.value))} /></label>
        {props.length > 0 && <select aria-label="前景道具" value={helper || props[0]?.id} onChange={e => choose(e.target.value)}>
          {props.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}</select>}
        {audio.length > 0 && <>
          <select aria-label="原声素材" value={asset || audio[0]?.id} onChange={e => listen(e.target.value)}>
            {audio.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}</select>
          <label>偏移 ms<input aria-label="原声偏移" type="number" min={0} value={offset}
            onChange={e => seek(Number(e.target.value))} /></label>
        </>}
        {(Object.keys(gapMethodLabels) as (keyof typeof gapMethodLabels)[]).map(key =>
          <Button variant={selected.method === key ? 'primary' : 'secondary'} key={key}
            disabled={start < 1 || end < start || end > last || (key === 'sound' && !audio.length) || (key === 'cover' && !props.length)}
            onClick={() => tryIt(key)}>{gapMethodLabels[key]}</Button>)}
      </div>
    </>}
  </details>;
}
