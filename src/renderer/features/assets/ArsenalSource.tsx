import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { Project } from '../../../domain';
import type { ArsenalCard, FlaLibraryCandidate, FlaLibraryCursor } from '../../../shared/fla-library-api';
import { Button, IconButton } from '../../ui';
import { usageLabels } from './ArsenalImpact';
import type { Invoke } from './FlaPictureGrid';

export function ArsenalSource({ card, invoke, project, onClose, onRelink, locked }: {
  locked: boolean; onRelink?(match: FlaLibraryCandidate): void;
  card: ArsenalCard; invoke: Invoke; project?: Project; onClose(): void;
}) {
  const panel = useRef<HTMLElement>(null);
  const [digest, setDigest] = useState<string | null>();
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
    void invoke({ kind: 'shelf', action: { type: 'actor-impact', ids: [id] } }).then(result => {
      const row = result?.kind === 'shelf' ? result.impact?.find(item => item.id === id) : undefined;
      if (live) setDigest(row?.sourceSha256 ?? null);
    }, () => { if (live) setDigest(null); });
    return () => { live = false; };
  }, [id, invoke]);
  const symbol = candidate.sourceTimelineIndex === undefined && candidate.libraryItemName;
  const labels = project && digest && symbol ? usageLabels(project, new Set([digest + ':' + symbol])) : [];
  return <section ref={panel} className="arsenal-source" aria-label="素材来源">
    <IconButton aria-label="收起来源" variant="secondary" icon={<X size={16} />} onClick={onClose} />
    <strong>{candidate.libraryItemName} · 第 {card.frameIndex + 1} 帧</strong>
    <div>{[candidate.relativePath, candidate.archiveEntry].filter(Boolean).join(' › ')}</div>
    {project && <div role="status">{digest === undefined ? '读取记录…' : !digest || !symbol ? '来源待核对'
      : labels.length ? '当前工程引用 ' + labels.length + ' 处' : '当前工程未查到此元件的定格或动画引用'}</div>}
    {labels.map((label, i) => <div key={i}>{label}</div>)}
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
