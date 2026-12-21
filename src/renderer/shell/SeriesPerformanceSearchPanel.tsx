import { useLayoutEffect, useRef, useState } from 'react';
import type { DesktopSeriesCommand, SeriesPerformanceSearchRow, WorkbenchPerformanceScope } from '../../shared/desktop-automation-series-api';
import { Button } from '../ui';

const statuses = { verified: '可核对', stale: '来源内容已变化', unavailable: '本机读不到原件', mismatched: '原工程身份不符' } as const;
const scopeLabels = { series: '本系列', work: '仅本集' } as const;
type Result = { rows: SeriesPerformanceSearchRow[]; nextOffset: number | null; sourceOffset: number; nextSourceOffset: number | null };

export function SeriesPerformanceSearchPanel({ editor, seriesId, episodeId, permissionEpoch, onSourceInvalidated }: {
  editor: WorkbenchPerformanceScope; seriesId: string; episodeId: string; permissionEpoch: number;
  onSourceInvalidated(): void;
}) {
  const [input, setInput] = useState('');
  const [result, setResult] = useState<Result>();
  const [still, setStill] = useState<{ png: string; label: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const request = useRef(0);
  useLayoutEffect(() => {
    setResult(undefined); setStill(undefined); setBusy(false); setError('');
    return () => { request.current += 1; };
  }, [permissionEpoch]);
  const terms = input.split(/[,，\s]+/u).map(word => word.trim()).filter(Boolean);
  const base = { name: 'series.continuity', seriesId, episodeId } as const;

  async function run(command: Extract<DesktopSeriesCommand, { action: 'search-performances' | 'observe-performance' }>,
    label?: string) {
    const serial = ++request.current;
    setBusy(true); setError(''); setStill(undefined);
    if (command.action === 'search-performances') setResult(undefined);
    try {
      const response = await window.pandaStage.project.seriesPerformance({ editor, command });
      if (serial !== request.current) return;
      if (!response.ok) {
        if (command.action === 'observe-performance' &&
            (response.code === 'REVISION_CONFLICT' || response.code === 'STALE_SESSION' || response.code === 'NOT_FOUND')) {
          setResult(undefined);
          onSourceInvalidated();
        }
        setError(response.message);
        return;
      }
      if (command.action === 'search-performances') setResult(response.data as Result);
      else if (typeof response.data.png === 'string' && label) setStill({ png: response.data.png, label });
    } catch (cause) { if (serial === request.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (serial === request.current) setBusy(false); }
  }

  return <details>
    <summary>按剧情用途或角色找回已获准表演</summary>
    <form onSubmit={event => { event.preventDefault(); if (!busy && terms.length > 0 && terms.length <= 6)
      void run({ ...base, action: 'search-performances', terms }); }}>
      <label>剧情用途或角色<input maxLength={256} placeholder="如：五湖，见蛇" disabled={busy} value={input}
        onChange={event => { setInput(event.target.value); setResult(undefined); setStill(undefined); }}/></label>
      <Button type="submit" disabled={busy || terms.length === 0 || terms.length > 6}>查找获准旧作</Button>
    </form>
    {result && !result.rows.length && <p>没有找到可显示的记录。可改用剧情用途、角色名或其他说法查找。</p>}
    {result?.nextSourceOffset != null && <p>本次只核对一批作品，还有其他来源。</p>}
    {error && <p role="alert">{error}</p>}
    {result && <ul>{result.rows.map(row => {
      const source = row.source;
      const context = source?.context;
      const heading = row.purpose.trim() || row.reason.trim();
      const reason = row.reason.trim() === heading ? '' : row.reason.trim();
      const conditions = [heading, reason].includes(row.conditions.trim()) ? '' : row.conditions.trim();
      const label = source && source.actorName + ' · ' + source.layerName + ' · ' + source.shotName;
      return <li key={JSON.stringify([row.sourceEpisodeId, row.resourceRecordId, row.scope, context?.occurrence.token])}>
        <p>{row.episodeLabel} · {heading || '已认可表演'} · {scopeLabels[row.scope]} · {statuses[row.status]}</p>
        {row.status !== 'verified' ? <p>仅保留获准理由，例片不能借。</p> :
          (reason || conditions) && <p>{[reason, conditions && ('适用条件：' + conditions)].filter(Boolean).join(' · ')}</p>}
        {source && <><p>{label} · {source.actionName} · {source.startMs}–{source.endMs} ms
          {source.identities.length === 1 ? ` · 系列角色：${source.identities[0]!.label}` : ''}</p>
          <p>区间内本角色有 {source.expressionEventCount} 个表情事件。</p>
          {context ? <>
            <p>保存的起点手动机位 {context.manualCameraAtStart.zoom.toFixed(2)}×；
              {context.authoredAudio.length ? '音轨 ' + context.authoredAudio.map(clip => clip.name + (clip.muted ? '（静音）' : '')).join('、') : '本区间无镜头音轨'}
              （未试听）。</p>
            <Button variant="secondary" disabled={busy} onClick={() => void run({ ...base, action: 'observe-performance',
              occurrence: context.occurrence, timeMs: context.occurrence.startMs, jobId: crypto.randomUUID() }, label)}>回看这次出镜首帧</Button>
          </> : <p>只有角色表演获准或整镜已变化，不能查看机位、音轨和整镜原帧。</p>}
        </>}
      </li>;
    })}</ul>}
    {result?.nextOffset != null && <Button variant="secondary" disabled={busy}
      onClick={() => void run({ ...base, action: 'search-performances', terms, offset: result.nextOffset!, sourceOffset: result.sourceOffset })}>下一页</Button>}
    {result?.nextSourceOffset != null && <Button variant="secondary" disabled={busy}
      onClick={() => void run({ ...base, action: 'search-performances', terms, sourceOffset: result.nextSourceOffset! })}>继续查下一批作品</Button>}
    {still && <figure><img src={still.png} alt={still.label} width={384}/><figcaption>{still.label}</figcaption></figure>}
  </details>;
}
