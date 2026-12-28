import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { Project } from '../../../domain';
import type { ArsenalCard } from '../../../shared/fla-library-api';
import { IconButton } from '../../ui';
import { usageLabels } from './ArsenalImpact';
import type { Invoke } from './FlaPictureGrid';

export function ArsenalSource({ card, invoke, project, onClose }: {
  card: ArsenalCard; invoke: Invoke; project?: Project; onClose(): void;
}) {
  const [digest, setDigest] = useState<string | null>();
  const { candidate, id } = card;
  useEffect(() => {
    let live = true;
    void invoke({ kind: 'shelf', action: { type: 'actor-impact', ids: [id] } }).then(result => {
      const row = result?.kind === 'shelf' ? result.impact?.find(item => item.id === id) : undefined;
      if (live) setDigest(row?.sourceSha256 ?? null);
    }, () => { if (live) setDigest(null); });
    return () => { live = false; };
  }, [id, invoke]);
  const symbol = candidate.sourceTimelineIndex === undefined && candidate.libraryItemName;
  const labels = project && digest && symbol ? usageLabels(project, new Set([digest + ':' + symbol])) : [];
  return <section className="arsenal-source" aria-label="素材来源">
    <IconButton aria-label="收起来源" variant="secondary" icon={<X size={16} />} onClick={onClose} />
    <strong>{candidate.libraryItemName} · 第 {card.frameIndex + 1} 帧</strong>
    <div>{[candidate.relativePath, candidate.archiveEntry].filter(Boolean).join(' › ')}</div>
    {project && <div role="status">{digest === undefined ? '读取记录…' : !digest || !symbol ? '来源待核对'
      : labels.length ? '当前工程引用 ' + labels.length + ' 处' : '当前工程未查到此元件的定格或动画引用'}</div>}
    {labels.map((label, i) => <div key={i}>{label}</div>)}
  </section>;
}
