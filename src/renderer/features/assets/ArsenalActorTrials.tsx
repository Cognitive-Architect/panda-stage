import { useEffect, useState } from 'react';
import type { FlaLibraryCandidate, FlaLibraryResult } from '../../../shared/fla-library-api';
import type { Invoke } from './FlaPictureGrid';
import { Button } from '../../ui';

type Report = Extract<FlaLibraryResult, { kind: 'actor-trials' }>;
const outcomes = { rendered: '逐帧试播生成成功（未验收演出）', 'render-failed': '原生逐帧任务未通过',
  'preview-failed': '试播画面准备未通过' };

export function ArsenalActorTrials({ candidate, invoke, busy }: { candidate: FlaLibraryCandidate; invoke: Invoke; busy: boolean }) {
  const [report, setReport] = useState<Report>();
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);
  const { relativePath, archiveEntry, sourceVersion, libraryItemName } = candidate;
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    if (busy) return;
    let alive = true;
    setReport(undefined);
    setLoading(true);
    const anchor = { relativePath, archiveEntry, sourceVersion, libraryItemName };
    void invoke({ kind: 'shelf', action: { type: 'actor-trials', anchor, offset } })
      .then(result => { if (alive && result?.kind === 'actor-trials') setReport(result); })
      .catch(() => { if (alive) setNotice('无法读取试演档案。'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [busy, invoke, relativePath, archiveEntry, sourceVersion, libraryItemName, refresh, offset]);
  return <section aria-label="真实试演档案">
    <strong>实际试播记录 · 当前元件</strong>
    <Button variant="secondary" disabled={busy || loading} onClick={() => { setOffset(0); setRefresh(value => value + 1); }}>刷新试演记录</Button>
    <p>仅记录原生试播生成结果；动作可改范围、导演验收及旧镜头实际表现仍须另行核对。</p>
    {loading && <span role="status">查询试演记录中</span>}
    {!loading && report && !report.items.length && <span>尚无此元件的可追踪试演记录。</span>}
    {!busy && report?.items.map(row => <details key={row.id}>
      <summary>{row.version === 'current' ? '当前版本' : '旧版本 · 需复验'} · {outcomes[row.outcome]} · 第 {row.range.startFrameIndex + 1}–{row.range.endFrameIndex + 1} 帧</summary>
      <p>{row.source.libraryItemName} · {row.source.relativePath}{row.source.archiveEntry ? ' › ' + row.source.archiveEntry : ''}</p>
      <p>记录版本：{row.source.sourceVersion} · 任务 {row.sequenceId}{row.fps ? ' · ' + row.fps + ' fps' : ''}</p>
      {row.feedback.map((item, i) => <p key={i}>{item.enteredBy === 'director' ? '导演' : '助手'}反馈（人工记录）：{item.note}</p>)}
      {row.version === 'current' && <form onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        const note = String(new FormData(form).get('note') ?? '').trim();
        if (busy || loading || !note) return;
        setLoading(true); setNotice('');
        void invoke({ kind: 'shelf', action: { type: 'actor-trial-feedback', id: row.id,
          anchor: { relativePath, archiveEntry, sourceVersion, libraryItemName }, note } })
          .then(result => {
            if (result?.kind !== 'actor-trials') throw Error('未能记录反馈。');
            setRefresh(value => value + 1);
            form.reset();
          }).catch(() => { setNotice('未能记录反馈，请重新核对元件版本。'); })
          .finally(() => setLoading(false));
      }}><input name="note" aria-label="试演使用反馈" maxLength={400} required disabled={busy || loading} placeholder="哪一步可改/不能改、使用反馈" />
        <Button type="submit" variant="secondary" disabled={busy || loading}>记录人工反馈</Button>
      </form>}
    </details>)}
    {!busy && report?.next != null && <Button variant="secondary" disabled={loading} onClick={() => setOffset(report.next!)}>更早记录</Button>}
    {offset > 0 && <Button variant="secondary" disabled={busy || loading} onClick={() => setOffset(0)}>最新记录</Button>}
    {notice && <p role="alert">{notice}</p>}
  </section>;
}
