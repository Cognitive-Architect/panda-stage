import { useEffect, useRef, useState } from 'react';
import type { DesktopSeriesCommand, SeriesRetainedMethod } from '../../shared/desktop-automation-series-api';
import { Button } from '../ui';

type Commands = Extract<DesktopSeriesCommand, { action: 'inspect-method-evidence' | 'preview-method-evidence' | 'confirm-method-evidence' }>;
type Action = Commands extends infer C ? C extends Commands ? Omit<C, 'name' | 'seriesId' | 'episodeId' | 'recommendationStyle'> : never : never;
type Recommendation = { resourceRecordId: string; episodeId?: string; sourceDetails?: { episodeLabel: string; shotName: string };
  approval: { scope: SeriesRetainedMethod['scope']; note?: string }; excludedInCurrentWork?: boolean };
type Evidence = { resourceRecordId: string; usage: 'example' | 'counterexample'; status: string; episodeLabel?: string; reason?: string; reasonAuthor?: string; conditions?: string; shotId?: string; startMs?: number; endMs?: number };
const labels: Record<string, string> = { verified: '已核对登记例片', unavailable: '原工程不可读', mismatched: '工程身份不符', excluded: '此范围停荐', withdrawn: '已撤回认可', stale: '原版本变化',
  'missing-media': '原素材缺失', 'damaged-media': '原素材损坏或内容不符', 'unverified-media': '素材版本未核对' };

/** Evidence references are distinct from permission to borrow or activate a style. */
export function MethodEvidenceControls({ method, positives, counters, disabled, run }: {
  method: SeriesRetainedMethod; positives: Recommendation[]; counters: Recommendation[]; disabled: boolean;
  run: (command: Action) => Promise<Record<string, unknown>>;
}) {
  const [positiveId, setPositive] = useState('');
  const [counterexampleId, setCounter] = useState('');
  const [director, setDirector] = useState('');
  const [result, setResult] = useState<{ status: string; token?: string; evidence?: Evidence[]; previous?: string[]; confirmedBy?: string }>();
  const [error, setError] = useState('');
  const living = useRef(true);
  useEffect(() => { living.current = true; return () => { living.current = false; }; }, []);
  const eligible = (row: Recommendation) => row.resourceRecordId !== method.resourceRecordId && !row.excludedInCurrentWork &&
    JSON.stringify(row.approval.scope) === JSON.stringify(method.scope);
  const examples = positives.filter(eligible), negative = counters.filter(eligible);
  const ready = !!positiveId && !!counterexampleId && positiveId !== counterexampleId && examples.some(row => row.resourceRecordId === positiveId) && negative.some(row => row.resourceRecordId === counterexampleId);
  const base = { resourceRecordId: method.resourceRecordId, methodRef: method.methodRef! };
  const choose = (setter: (value: string) => void, value: string) => { setter(value); setResult(undefined); setError(''); };
  async function request(action: Action) {
    setResult(undefined); setError('');
    try {
      const data = await run(action);
      if (living.current) setResult(data as typeof result);
    } catch (cause) { if (living.current) setError(cause instanceof Error ? cause.message : String(cause)); }
  }
  if (!method.methodRef) return null;
  const option = (row: Recommendation) => <option value={row.resourceRecordId} key={row.resourceRecordId}>{row.sourceDetails?.episodeLabel ?? row.episodeId} · {row.sourceDetails?.shotName} · {row.approval.note}</option>;
  return <details><summary>核对或重新关联正反例（不改原认可文字）</summary>
    <p>原认可范围：{method.scope.kind === 'series' ? '整个系列' : method.scope.kind === 'work' ? `分集 ${method.scope.episodeId}` :
      method.scope.kind === 'style' ? `风格 ${method.scope.label}` : '原习惯范围'}。只关联获准的同一范围例片；不恢复旧借用许可，也不把新例片变成自动偏好。</p>
    <Button variant="secondary" disabled={disabled} onClick={() => void request({ ...base, action: 'inspect-method-evidence' })}>检查已关联例片</Button>
    <fieldset disabled={disabled}>
      <label>新正例<select value={positiveId} onChange={e => choose(setPositive, e.target.value)}><option value="">选择本页已认可正例</option>{examples.map(option)}</select></label>
      <label>新反例<select value={counterexampleId} onChange={e => choose(setCounter, e.target.value)}><option value="">选择本页已认可反例</option>{negative.map(option)}</select></label>
      <Button variant="secondary" disabled={!ready} onClick={() => void request({ ...base, action: 'preview-method-evidence', positiveId, counterexampleId })}>比较新例片与适用条件</Button>
      {result?.status === 'review-ready' && result.token && <>
        <label>确认导演<input value={director} maxLength={120} onChange={e => setDirector(e.target.value)}/></label>
        <Button disabled={!ready || !director.trim()} onClick={() => void request({ ...base, action: 'confirm-method-evidence', positiveId, counterexampleId, director: director.trim(), expectedToken: result.token! })}>确认仅更新正反例关联</Button>
      </>}
    </fieldset>
    {result?.status === 'unlinked' && <p>尚未关联新正反例。</p>}
    {result?.status === 'linked' && <p>已关联；原文字、原作和借用许可不变。{result.confirmedBy && `确认人：${result.confirmedBy}`}</p>}
    {result?.previous && result.previous.length > 0 && <p>原关联：{result.previous.join('、')}</p>}
    {result?.evidence && <ul>{result.evidence.map(row => <li key={row.usage}>{row.usage === 'example' ? '正例' : '反例'} · {row.resourceRecordId} · {labels[row.status] ?? row.status}
      {row.status === 'verified' && <p>{row.episodeLabel} · {row.shotId} · {row.startMs}–{row.endMs} ms · {row.reason}（{row.reasonAuthor}） · 条件：{row.conditions}</p>}</li>)}</ul>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
