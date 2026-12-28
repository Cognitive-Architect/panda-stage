import { useEffect, useState } from 'react';
import type { ArsenalCard, ArsenalVariantComparison } from '../../../shared/fla-library-api';
import { Button } from '../../ui';
import type { Invoke } from './FlaPictureGrid';

const basis = {
  'same-recorded-frame': '同一已记录原件与帧',
  'recorded-frame': '独立已记录版本或帧',
  unverified: '原件字节版本待核对',
};
const reasons = {
  'recorded-size': '仅按已记录预览尺寸列出较大候选，不代表实际清晰度',
  'size-unverified': '预览尺寸记录不全，请分别核对',
  'editable-parts-unverified': '未核对可编辑分件，需打开原件精查',
  'source-identity-unverified': '无确切原件摘要，不归并',
};

export function ArsenalVariants({ cards, invoke, locked, onPick, onClose }: {
  cards: ArsenalCard[]; invoke: Invoke; locked: boolean; onPick(card: ArsenalCard): void; onClose(): void;
}) {
  const [purpose, setPurpose] = useState<ArsenalVariantComparison['purpose']>('cover');
  const [state, setState] = useState<{ key: string; result?: ArsenalVariantComparison; skipped?: number; message?: string }>();
  const ids = cards.map(card => card.id).join(',');
  const key = JSON.stringify([purpose, cards.map(card => [card.id, card.candidate, card.frameIndex])]);
  useEffect(() => {
    let live = true;
    void invoke({ kind: 'shelf', action: { type: 'variant-groups', ids: ids.split(','), purpose } }).then(value => {
      if (!live) return;
      if (value?.kind !== 'shelf' || !value.variants) throw Error('版本记录暂时无法核对。');
      setState({ key, result: value.variants, skipped: value.skipped?.length });
    }).catch(error => {
      if (live) setState({ key, message: error instanceof Error ? error.message : '版本记录暂时无法核对。' });
    });
    return () => { live = false; };
  }, [ids, invoke, key, purpose]);
  const current = state?.key === key ? state : undefined;
  return <section aria-label="重复版本核对">
    <div className="arsenal-shelf-bar">
      <label>用途 <select aria-label="版本用途" value={purpose} onChange={e =>
        setPurpose(e.target.value === 'edit' ? 'edit' : 'cover')}>
        <option value="cover">封面比较</option>
        <option value="edit">修改动作</option>
      </select></label>
      <Button variant="secondary" onClick={onClose}>收起版本核对</Button>
    </div>
    <p>只比较所选卡片的历史原件记录。不同原件、不同帧各自保留；不判断是否同一演员，不修改或合并文件。</p>
    {!current ? <span role="status">正在核对版本记录</span> : current.message ? <span role="alert">{current.message}</span> :
      current.result?.groups.map(group => <div key={group.members[0]!.id}>
        <strong>{basis[group.basis]}（{group.members.length}）</strong>
        <small> · {reasons[group.reason]}</small>
        {group.members.map(member => {
          const card = cards.find(row => row.id === member.id);
          return <div key={member.id}>
            <Button variant="secondary" title={member.candidate.relativePath} disabled={locked || !card}
              onClick={() => { if (card) onPick(card); }}>
              核对 {member.candidate.relativePath}{member.candidate.archiveEntry ? ' / ' + member.candidate.archiveEntry : ''} · {member.candidate.libraryItemName} · 第 {member.frameIndex + 1} 帧
            </Button>
            <small>{member.originalSize ? '已记录 ' + member.originalSize.width + ' × ' + member.originalSize.height : '尺寸未知'}
              {group.preferredIds.includes(member.id) ? ' · 尺寸候选' : ''}</small>
          </div>;
        })}
      </div>)}
    {!!current?.skipped && <small>另有 {current.skipped} 个记录不可核对。</small>}
  </section>;
}
