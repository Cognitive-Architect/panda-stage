import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { Project } from '../../../domain';
import type { ArsenalCard, FlaLibraryCandidate, FlaLibraryCursor, FlaLibraryResult } from '../../../shared/fla-library-api';
import { Button, IconButton } from '../../ui';
import { usageLabels } from './ArsenalImpact';
import type { Invoke } from './FlaPictureGrid';

export function ArsenalSource({ card, invoke, project, onClose, onRelink, locked }: {
  locked: boolean; onRelink?(match: FlaLibraryCandidate): void;
  card: ArsenalCard; invoke: Invoke; project?: Project; onClose(): void;
}) {
  const panel = useRef<HTMLElement>(null);
  type Impact = NonNullable<Extract<FlaLibraryResult, { kind: 'shelf' }>['impact']>[number];
  const [receipt, setReceipt] = useState<{ key: string; row?: Impact }>();
  const receiptKey = JSON.stringify([card.id, card.candidate.sourceVersion, card.candidate.relativePath, card.actor]);
  const current = receipt?.key === receiptKey ? receipt : undefined;
  const digest = current ? current.row?.sourceSha256 ?? null : undefined;
  const { candidate, id } = card;
  const [matches, setMatches] = useState<FlaLibraryCandidate[]>();
  const [next, setNext] = useState<FlaLibraryCursor | null>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function locate(cursor?: FlaLibraryCursor) {
    setBusy(true);
    setError('');
    try {
      const scene = candidate.sourceTimelineIndex !== undefined;
      const name = scene ? candidate.scene ?? '' : candidate.libraryItemName.split('/').pop()!;
      const page = await invoke({ kind: 'search', search: name.slice(0, 260), preservePreview: true,
        ...(scene ? { scenes: true } : { includeLibrary: true }), ...(cursor && { cursor }) });
      if (page?.kind !== 'page') throw Error('未能查找原件。');
      const found = page.items.filter(item => item.sourceTimelineIndex === candidate.sourceTimelineIndex &&
        (scene || item.libraryItemName === candidate.libraryItemName) && item.archiveEntry === candidate.archiveEntry &&
        (item.relativePath !== candidate.relativePath || item.sourceVersion !== candidate.sourceVersion));
      setMatches(rows => [...(cursor ? rows ?? [] : []), ...found]
        .sort((a, b) => Number(b.code === candidate.code) - Number(a.code === candidate.code)));
      setNext(page.next);
    } catch (e) { setError(e instanceof Error ? e.message : '未能查找原件。'); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    panel.current?.closest('.arsenal-shelf')?.scrollTo?.({ top: 0 });
    let live = true;
    void invoke({ kind: 'shelf', action: { type: 'actor-impact', ids: [id], includeHistory: true } }).then(result => {
      const row = result?.kind === 'shelf' ? result.impact?.find(item => item.id === id) : undefined;
      if (live) setReceipt({ key: receiptKey, row });
    }, () => { if (live) setReceipt({ key: receiptKey }); });
    return () => { live = false; };
  }, [id, invoke, receiptKey]);
  const symbol = candidate.sourceTimelineIndex === undefined && candidate.libraryItemName;
  const labels = project && digest && symbol ? usageLabels(project, new Set([digest + ':' + symbol])) : [];
  return <section ref={panel} className="arsenal-source" aria-label="素材来源">
    <IconButton aria-label="收起来源" variant="secondary" icon={<X size={16} />} onClick={onClose} />
    <strong>{candidate.libraryItemName} · 第 {card.frameIndex + 1} 帧</strong>
    <div>{[candidate.relativePath, candidate.archiveEntry].filter(Boolean).join(' › ')}</div>
    {project && <div role="status">{digest === undefined ? '读取记录…' : !digest || !symbol ? '来源待核对'
      : labels.length ? '当前工程引用 ' + labels.length + ' 处' : '当前工程未查到此元件的定格或动画引用'}</div>}
    {labels.map((label, i) => <div key={i}>{label}</div>)}
    <details><summary>演员判断与修正</summary>
      <div>当前人工归组：{card.actor ?? '无'}。既有来源名称不等于演员身份；未做自动画面或结构识别。</div>
      {current?.row?.identityConflict && <div role="status">同一目录元数据下有不同原件记录，须分别精查和归组。</div>}
      {!current ? <div>正在核对修正记录…</div> : !current.row?.actorHistory?.length ?
        <div>没有可核对的历史修正记录。</div> : current.row.actorHistory.map((entry, index) => <div key={index}>
          {entry.source === 'director' ? '导演' : '助手'}人工修正：{entry.before ?? '未归组'} → {entry.after ?? '未归组'}
          <div>{entry.reason ?? '未记录理由'} · {entry.candidate.relativePath} · {entry.candidate.libraryItemName} · 第 {entry.frameIndex + 1} 帧</div>
          <small>{entry.candidate.sourceVersion} · {entry.sourceSha256 ? '历史精查摘要 ' + entry.sourceSha256 : '历史字节身份未知'}</small>
        </div>)}
      {!!current?.row?.actorHistoryOmitted && <div>另有 {current.row.actorHistoryOmitted} 条历史记录未显示。</div>}
    </details>
    {onRelink && digest && <>
      {matches?.map(row => <div key={row.relativePath}>
        <Button variant="secondary" title={'核对并重连 · ' + row.relativePath} disabled={locked || busy}
          onClick={() => onRelink(row)}>{row.relativePath}</Button>
      </div>)}
      {matches?.length === 0 && !next && <span role="status">未找到同名候选</span>}
      <Button variant="secondary" aria-label="查找原件" disabled={locked || busy}
        onClick={() => void locate(next ?? undefined)}>{busy ? '查找中…' : next ? '继续查找' : '查找原件'}</Button>
      {error && <span role="alert">{error}</span>}
    </>}
  </section>;
}
