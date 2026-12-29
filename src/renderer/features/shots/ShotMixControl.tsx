import { useContext, useMemo, useState } from 'react';
import type { ShotMixInput, ShotMixLock, ShotMixScope } from '../../../domain/models/shotMix';
import type { shotAudition, AuditionChoice } from '../../../domain/scene/shotAudition';
import { mixLabels, mixLayerChoices, partsForMix, resolveMixLocks } from '../../../domain/scene/shotMixLayers';
import { adoptShotMix, planShotMix } from '../../../domain/services/ShotMixService';
import { ShotMixAlternatives } from './ShotMixAlternatives';
import { useShotTrialVersion } from './useShotTrialVersion';
import { Button } from '../../ui';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { GenesisTrialPlayback } from './GenesisTrialPlayback';
import { GenesisScriptContext } from './GenesisScriptContext';

type Picks = NonNullable<ShotMixInput['picks']>;
type Pair = NonNullable<ReturnType<typeof shotAudition>>;
export function ShotMixControl({ pair: { a, b }, choice, root, close }: {
  pair: Pair; choice: AuditionChoice; root: string; close(): void;
}) {
  const { project, shot } = a;
  const preview = useContext(GenesisScriptContext);
  const version = useShotTrialVersion(project);
  const pairs = useMemo(() => mixLayerChoices(shot,b.shot), [shot,b.shot]);
  const [target, select] = useState(pairs.find(p => p.left.id !== shot.backgroundLayerId)?.left.id ?? shot.layers[0]?.id ?? '');
  const [donor, setDonor] = useState<string>();
  const [part, setPart] = useState<string>();
  const [scope, setScope] = useState<ShotMixScope>('place');
  const [text, setText] = useState('');
  const last = Math.ceil(shot.durationMs * project.fps / 1000);
  const [range, setRange] = useState<{ start: number; end: number }>();
  const [locks, setLocks] = useState<ShotMixLock[]>([]);
  const [picks, setPicks] = useState<Picks>([]);
  const [all, setAll] = useState(false);
  const [error, setError] = useState('');
  const [missing, setMissing] = useState<ShotMixInput['missing']>();
  const [name, setName] = useState('');
  const layer = pairs.find(p => p.left.id === target);
  const parts = partsForMix(project, layer?.left);
  const partId = part ?? parts[0]?.partId;
  const other = donor ?? layer?.match?.id ?? '';
  const label = (id?: string) => shot.layers.find(row => row.id === id)?.name ?? '';
  const trial = useMemo(() => {
    if (!picks.length && !all && !missing) return;
    const request = { source: { kind: choice.kind, id: choice.id }, all, picks, locks, missing };
    try {
      const plan = planShotMix(project, shot.id, request);
      const mixed = plan.project.shots.find(s => s.id === shot.id)!;
      return { request, plan, lane: { ...a, project: plan.project, shot: mixed } };
    } catch (cause) { return { message: cause instanceof Error ? cause.message : '请重新配对。' }; }
  }, [a, project, shot, choice, all, picks, locks, missing]);
  function pickLayer(id: string) {
    if (!id) { setError('请从列表选取图层。'); return; }
    if (missing && id !== target) setMissing({ ...missing, layerId: id, method: undefined });
    select(id); setDonor(undefined); setPart(undefined); setError('');
  }
  function lock(spoken: boolean) {
    const spec = { layerId: target, partId: scope === 'part' ? partId : undefined,
      ...range ? { fromFrame: range.start - 1, untilFrame: range.end } : {},
      ...spoken ? { text } : { scope } };
    try {
      const next = resolveMixLocks(project, shot, [spec]);
      setLocks([...locks, ...next]); setText(''); setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '请选择锁定范围。'); }
  }
  function borrow() {
    if (scope === 'shot') return;
    setAll(false);
    const otherPlans = picks.filter(p => p.layerId !== target || p.sourceLayerId === other && !p.fields.includes(scope));
    setPicks([...otherPlans, { layerId: target, sourceLayerId: other, fields: [scope], partId: scope === 'part' ? partId : undefined }]);
  }
  const plan = trial?.plan;
  function adopt(activate: boolean) {
    if (!plan || !trial?.request) return;
    try {
      version.assertCurrent();
      const next = adoptShotMix(project, shot.id, trial.request, plan.signature, name, activate);
      editorProjectStore.updateProject(next, '镜头混搭');
      close();
    } catch (cause) { setError(cause instanceof Error ? cause.message : '请重新试演。'); }
  }
  if (version.stale) return <section className="genesis-trial-controls" aria-label="局部重选">
    <span role="alert">工程已变化</span>
    <Button onClick={() => { setError(''); version.refresh(); }}>重新对照</Button>
  </section>;
  const selected = trial?.lane ?? b;
  return <section aria-label="局部重选" onChange={() => setError('')}>
    <GenesisTrialPlayback key={missing?.method ?? 'pair'} a={a} b={selected} root={root} pickLayer={pickLayer}
      useShotCamera={missing?.method === 'cut' || missing?.method === 'close'} initialFrame={missing?.fromFrame} />
    <div className="genesis-trial-controls">
      <select aria-label="画面对象" value={target} onChange={e => pickLayer(e.target.value)}>
        {pairs.map(({ left }) => <option key={left.id} value={left.id}>{left.name}</option>)}
      </select>
      <select aria-label="重选范围" value={scope} onChange={e => setScope(e.target.value as ShotMixScope)}>
        {Object.entries(mixLabels).map(([id,title]) => <option key={id} value={id}>{title}</option>)}
      </select>
      {scope === 'part' && <select aria-label="重选部件" value={partId ?? ''} onChange={e => setPart(e.target.value)}>
        {parts.map((row,i) => <option key={row.partId} value={row.partId}>{row.displayName || i + 1}</option>)}
      </select>}
      <label><input type="checkbox" checked={!!range}
        onChange={e => setRange(e.target.checked ? { start: 1, end: last } : undefined)} />分段</label>
      {range && <>
        <input aria-label="锁定起帧" type="number" min={1} max={last} value={range.start}
          onChange={e => setRange({ ...range, start: Number(e.target.value) })} />
        <span>–</span>
        <input aria-label="锁定末帧" type="number" min={range.start} max={last} value={range.end}
          onChange={e => setRange({ ...range, end: Number(e.target.value) })} />
      </>}
      <Button variant="secondary" onClick={() => lock(false)}>锁定</Button>
      <input aria-label="口述锁定" placeholder="保留身份和站位" value={text} onChange={e => setText(e.target.value)} />
      {text.trim() && <Button variant="secondary" onClick={() => lock(true)}>按口述锁定</Button>}
    </div>
    <div className="genesis-trial-controls">
      <select aria-label="借用来源" value={other} onChange={e => setDonor(e.target.value)}>
        <option value="">从 B 选择…</option>
        {b.shot.layers.map(row => <option value={row.id} key={row.id}>{row.name}</option>)}
      </select>
      <Button disabled={!other || scope === 'shot' || (scope === 'part' && !partId)} onClick={borrow}>只借{mixLabels[scope]}</Button>
      <Button variant="secondary" onClick={() => setAll(!all)}>{all ? '返回局部' : '试整套'}</Button>
      {preview && <Button variant="secondary" onClick={() => {
        if (preview.preview(selected.project, selected.shot.id, 'shot', {
          width: project.width, height: project.height, fit: 'contain', readOnlySource: project,
        })) close(); else setError('请关闭其他试演再试。');
      }}>原速声画 B</Button>}
    </div>
    <div className="genesis-trial-controls">
      {locks.map((row,i) => <Button key={i} title="解除本次锁定" variant="secondary"
        onClick={() => setLocks(locks.filter(r => r !== row))}>
        保留 {row.scope !== 'shot' && label(row.layerId)} {mixLabels[row.scope!]}
        {row.fromFrame !== undefined && ' · ' + (row.fromFrame+1) + '–' + row.untilFrame} ×</Button>)}
      {!all && picks.map((row,i) => <Button key={i} title="撤下借用" variant="secondary"
        onClick={() => setPicks(picks.filter(p => p !== row))}>
        {label(row.layerId)} · {mixLabels[row.fields[0]!]} ×</Button>)}
    </div>
    <ShotMixAlternatives project={project} shot={shot} target={target} selected={missing} set={setMissing}
      options={plan?.alternatives} />
    {plan && !plan.changed && !missing && <div role="status">所选内容没有变化</div>}
    {plan?.changed && <>
      <details>
        <summary>{plan.linked.map(label).filter(Boolean).join('、') || '镜头'} · 复查</summary>
        <div>{plan.checks.join(' · ')}</div>
        {plan.frames.filter(frame => frame.issues.length > 0).map(row => <div key={row.frame}>
          第 {row.frame + 1} 帧 · {row.issues.join('、')}</div>)}
        {[...plan.evidence,...plan.sounds].map(image => <div key={image.id} title={image.version ?? '版本待核'}>
          {image.name} · {({ restricted: '受限', unknown: '许可待核', allowed: '可在工程使用' })[image.status]}</div>)}
      </details>
      <div className="genesis-trial-controls">
        {plan.reviewOnly && <span>{plan.reasons.join(' · ')}，只另存</span>}
        <input aria-label="混搭名称" maxLength={200} placeholder="方案名" value={name} onChange={e => setName(e.target.value)} />
        <Button variant="secondary" disabled={!name.trim()} onClick={() => adopt(false)}>另存候选</Button>
        {!plan.reviewOnly && <Button disabled={!name.trim()} onClick={() => adopt(true)}>{all ? '采用整套' : '采用局部'}</Button>}
      </div>
    </>}
    {(error || trial?.message) && <p role="alert">{error || trial?.message}</p>}
  </section>;
}
