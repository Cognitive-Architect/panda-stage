import { useState } from 'react';
import type { Project, Shot } from '../../../domain';
import type { EnvironmentCue, EnvironmentTake } from '../../../domain/models/environmentTake';
import { planEnvironment, saveEnvironment } from '../../../domain/services/EnvironmentTakeService';
import { fullStageCamera } from '../../../domain/resolve-speaker-focus-camera';
import { prepareShotCamera } from '../../../domain/shot-camera';
import { frameIndexForTimeMs, frameTimeMs } from '../../../domain/timeline/frame-grid';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { GenesisTrialPlayback } from './GenesisTrialPlayback';

const kinds = { weather: '天气', time: '时间', light: '光照', furnishing: '陈设', damage: '破损', people: '人员', decor: '装饰' };
const values = { rain: '雨', snow: '雪', morning: '晨', evening: '暮', night: '夜', bright: '提亮', dim: '压暗', warm: '暖光' };
const describe = (cue: EnvironmentCue, label: (id: string) => string) =>
  kinds[cue.kind] + ' · ' + ('value' in cue ? values[cue.value] : label(cue.layerId) + (cue.visible ? ' 显示' : ' 隐藏')) +
  ' · ' + cue.from + '–' + (cue.until ?? '镜尾');

export function EnvironmentTakeControl({ project, shot, root, close, heldTakeId }: {
  project: Project; shot: Shot; root: string; close(): void; heldTakeId?: string;
}) {
  const prior = project.shotTakes?.find(row => row.shotId === shot.id)?.takes.filter(row => row.environment);
  const held = prior?.find(row => row.id === heldTakeId)?.environment;
  const [name, setName] = useState('');
  const [problem, setProblem] = useState('');
  const [kind, setKind] = useState<EnvironmentCue['kind']>('time');
  const [tone, setTone] = useState('night');
  const [window, setWindow] = useState({ x: 0, y: 0, width: Math.min(project.width, 4000), height: Math.min(project.height, 4000) });
  const [from, setFrom] = useState(() => frameIndexForTimeMs(timelineUiStore.getSnapshot().currentTimeMs, project.fps));
  const [until, setUntil] = useState('');
  const [layerId, select] = useState(shot.backgroundLayerId ?? shot.layers[0]?.id ?? '');
  const [swapWith, swap] = useState('');
  const [visible, show] = useState(false);
  const [cueList, setCueList] = useState<EnvironmentCue[]>(held?.cues.filter((_, i) =>
    held.held?.some(row => row.index === i)) ?? []);
  const [guard, setGuard] = useState<string[]>(held?.protectedIds ?? []);
  const [critical, setCritical] = useState<string[]>(held?.criticalIds ?? []);
  const [trial, setTrial] = useState<{ source: Project; instance: number | null; input: EnvironmentTake; frame: number;
    result: ReturnType<typeof planEnvironment> }>();
  const liveTrial = trial?.source === project ? trial : undefined;
  const result = liveTrial?.result;
  const label = (id: string) => shot.layers.find(row => row.id === id)?.name ?? '缺失';
  const layers = shot.layers.filter(row => row.source.kind !== 'control');
  const options = layers.map(row => <option key={row.id} value={row.id}>{row.name}</option>);
  const grades = kind === 'time' ? ['morning','evening','night'] : kind === 'light' ? ['bright','dim','warm'] :
    kind === 'weather' ? ['rain','snow'] : [];
  const changeKind = (next: EnvironmentCue['kind']) => {
    setKind(next); swap('');
    setTone(next === 'time' ? 'night' : next === 'weather' ? 'rain' : 'dim');
    select(next === 'time' || next === 'light' ? shot.backgroundLayerId ?? '' : layers.find(row =>
      row.id !== shot.backgroundLayerId && (row.source.kind === 'character') === (next === 'people'))?.id ?? '');
  };
  const reset = () => { setProblem(''); setTrial(undefined); };
  const add = () => {
    const range = { from, ...(until ? { until: Number(until) } : {}) };
    const cue: EnvironmentCue = kind === 'weather' ? { ...range, kind, ...window, value: tone === 'snow' ? 'snow' : 'rain' } :
      kind === 'time' ? { ...range, kind, layerId, value: tone === 'night' || tone === 'evening' ? tone : 'morning' } :
      kind === 'light' ? { ...range, kind, layerId, value: tone === 'warm' || tone === 'bright' ? tone : 'dim' } :
      { ...range, kind, layerId, visible, swapWith: swapWith || undefined };
    setCueList([...cueList, cue]); reset();
  };
  const preview = () => {
    try {
      const input = { cues: cueList, protectedIds: guard, criticalIds: critical };
      const plan = planEnvironment(project, shot.id, input);
      const frame = cueList[plan.applied[0] ?? 0]?.from ?? 0;
      setTrial({ source: project, instance: editorProjectStore.getProjectInstanceId(), input, result: plan, frame });
      setProblem('');
    } catch (error) { setProblem(error instanceof Error ? error.message : '请核对布景。'); }
  };
  const adopt = (activate: boolean) => {
    try {
      if (!liveTrial || editorProjectStore.getEditingSnapshot()?.project !== project ||
        editorProjectStore.getProjectInstanceId() !== liveTrial.instance) throw Error('镜头已变化，请重新预演。');
      const next = saveEnvironment(project, shot.id, liveTrial.input, liveTrial.result.signature, name, activate);
      editorProjectStore.updateProject(next, '布景切版');
      close();
    } catch (error) { setProblem(error instanceof Error ? error.message : '请重新核对。'); }
  };
  const lane = (source: Project, frame: number) => ({ project: source, shot: source.shots.find(row => row.id === shot.id)!,
    trial: { camera: prepareShotCamera(project, shot, 'static')(frameTimeMs(frame, project.fps)) ?? fullStageCamera(project.width, project.height) },
    performances: [] });
  return <section className="shot-audition" aria-label="剧情布景">
    <div className="genesis-trial-controls">
      {!!prior?.length && <select aria-label="取旧貌" value="" onChange={e => {
        const [takeId, pending] = e.target.value.split('/');
        const recipe = prior.find(row => row.id === takeId)?.environment;
        if (recipe) {
          setCueList(recipe.cues.filter((_, i) => pending ?
            recipe.held?.some(row => row.index === i) : recipe.applied.includes(i)));
          setGuard([...new Set([...guard, ...recipe.protectedIds])]);
          setCritical([...new Set([...critical, ...recipe.criticalIds])]);
          reset();
        }
      }}><option value="">借旧版布景</option>
        {prior.filter(row => row.environment?.applied.length).map(row => <option value={row.id} key={row.id}>{row.name}</option>)}
        {prior.filter(row => row.environment?.held?.length).map(row => <option value={row.id + '/pending'} key={row.id + '/pending'}>
          取回待核 · {row.name}</option>)}
      </select>}
      <select aria-label="布景类型" value={kind} onChange={e => changeKind(e.target.value as typeof kind)}>
        {Object.entries(kinds).map(([id, title]) => <option value={id} key={id}>{title}</option>)}
      </select>
      {kind !== 'weather' && <select aria-label="布景对象" value={layerId} onChange={e => select(e.target.value)}>{options}</select>}
      {grades.length ? <select aria-label="环境状态" value={tone} onChange={e => setTone(e.target.value)}>
        {grades.map(value => <option value={value} key={value}>{values[value as keyof typeof values]}</option>)}
      </select> : <>
        <select aria-label="出场方式" value={String(visible)} onChange={e => show(e.target.value === 'true')}>
          <option value="false">隐藏</option><option value="true">显示</option></select>
        <select aria-label="同时换件" value={swapWith} onChange={e => swap(e.target.value)}>
          <option value="">不交换</option>{options.filter(row => row.key !== layerId)}
        </select>
      </>}
      {kind === 'weather' && (['x','y','width','height'] as const).map(key => <label key={key}>
        {({ x: '左', y: '上', width: '宽', height: '高' })[key]}
        <input type="number" value={window[key]} onChange={e => setWindow({ ...window, [key]: +e.target.value })} /></label>)}
      <label>起始帧<input type="number" min="0" value={from} onChange={e => setFrom(+e.target.value)} /></label>
      <label>恢复帧<input type="number" min={from + 1} value={until} placeholder="镜尾" onChange={e => setUntil(e.target.value)} /></label>
      <Button variant="secondary" onClick={add}>加入变化</Button>
    </div>
    <details><summary>保留布景与群演</summary>
      {layers.map(row => <div key={row.id} className="genesis-trial-controls">
        <label><input type="checkbox" checked={guard.includes(row.id)} onChange={e => {
          setGuard(e.target.checked ? [...guard, row.id] : guard.filter(id => id !== row.id)); reset();
        }} />{row.name}</label>
        <label><input type="checkbox" checked={critical.includes(row.id)} onChange={e => {
          setCritical(e.target.checked ? [...critical, row.id] : critical.filter(id => id !== row.id)); reset();
        }} />剧情关键</label>
      </div>)}
    </details>
    {cueList.map((cue, i) => <div key={i} className="genesis-trial-controls">
      <span>{describe(cue, label)}{'layerId' in cue && 'value' in cue && ' · ' + label(cue.layerId)}
        {'swapWith' in cue && cue.swapWith && ' ↔ ' + label(cue.swapWith)}</span>
      <Button variant="secondary" onClick={() => { setCueList(cueList.filter((_, j) => j !== i)); reset(); }}>移除</Button>
    </div>)}
    <Button disabled={!cueList.length} onClick={preview}>同机位试景</Button>
    {result && liveTrial && <>
      {[...result.gaps, ...result.held].map(row => <p key={row.index}>{row.index + 1} · {row.reason}</p>)}
      {result.reasons.length > 0 && <p>{result.reasons.join('、')}</p>}
      {!!result.applied.length && <>
        <div className="genesis-trial-controls">
          {!result.layout.drift.length && <span>机位与 {result.layout.protectedIds.length} 处参照未移位</span>}
          <select aria-label="切版帧" value={liveTrial.frame} onChange={e => setTrial({ ...liveTrial, frame: +e.target.value })}>
            {result.frames.map(value => <option value={value} key={value}>第 {value} 帧</option>)}</select>
        </div>
        <GenesisTrialPlayback key={liveTrial.frame} a={lane(project, liveTrial.frame)} b={lane(result.project, liveTrial.frame)}
          root={root} initialFrame={liveTrial.frame} />
      </>}
      {(result.applied.length > 0 || !!result.held.length) &&
        <div className="genesis-trial-controls">
          <input aria-label="布景名称" value={name} placeholder="布景名称" onChange={e => setName(e.target.value)} />
          <Button disabled={!name.trim()} variant="secondary" onClick={() => adopt(false)}>{result.applied.length ? '另存候选' : '另存待核'}</Button>
          {!result.reviewOnly && !!result.applied.length && <Button disabled={!name.trim()} onClick={() => adopt(true)}>另存并采用布景</Button>}
        </div>}
    </>}
    {problem && <p role="alert">{problem}</p>}
  </section>;
}
