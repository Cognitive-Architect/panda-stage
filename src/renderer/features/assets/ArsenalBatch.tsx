import { useState } from 'react';
import { X } from 'lucide-react';
import type { ArsenalCard, ArsenalShelfAction } from '../../../shared/fla-library-api';
import { Button, IconButton } from '../../ui';

export type BatchEdit = Extract<ArsenalShelfAction, { type: 'batch' }>['edits'][number];
const actions = { add: '追加标签', remove: '移除标签', favorite: '收藏', approved: '认可', locked: '锁定',
  keep: '本轮保留', exclude: '本轮排除', none: '移出选集' };
type Action = keyof typeof actions;

export function parseTags(value: FormDataEntryValue | null) {
  return [...new Set(String(value ?? '').split(/[,，、\n]/u).map(s => s.trim()).filter(Boolean))];
}

export function editCard(card: ArsenalCard, change: BatchEdit['change']): BatchEdit {
  const expected = Object.fromEntries(Object.keys(change).map(key => [key, card[key as keyof ArsenalCard]]));
  return { id: card.id, expected, change };
}

function editsFor(cards: ArsenalCard[], action: Action, tags: string[]) {
  return cards.map(card => {
    if (action === 'add') return editCard(card, { tags: [...new Set([...card.tags, ...tags])] });
    if (action === 'remove') return editCard(card, { tags: card.tags.filter(tag => !tags.includes(tag)) });
    if (action === 'favorite' || action === 'approved') return editCard(card, { [action]: true });
    return editCard(card, { decision: action });
  }).filter(edit => JSON.stringify(edit.expected) !== JSON.stringify(edit.change));
}

export function ArsenalBatch({ cards, onApply, onClose, disabled }: {
  cards: ArsenalCard[]; onApply(edits: BatchEdit[]): void; onClose(): void; disabled: boolean;
}) {
  const [action, setAction] = useState<Action>('add');
  const [error, setError] = useState('');
  const tagging = action === 'add' || action === 'remove';
  return <form className="arsenal-batch" onSubmit={event => {
    event.preventDefault();
    const tags = parseTags(new FormData(event.currentTarget).get('tags'));
    if (tagging && !tags.length) { setError('请输入标签'); return; }
    const edits = editsFor(cards, action, tags);
    if (!edits.length) { setError('已是这个状态'); return; }
    if (edits.some(({ change }) => change.tags && (change.tags.length > 32 || change.tags.some(t => t.length > 80)))) {
      setError('每件最多 32 个标签，每个不超过 80 字'); return;
    }
    setError('');
    onApply(edits);
  }}>
    <select aria-label="批量操作" value={action} disabled={disabled}
      onChange={e => { setAction(e.target.value as Action); setError(''); }}>
      {Object.entries(actions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select>
    {tagging && <input aria-label="批量标签" placeholder="标签" name="tags" disabled={disabled} />}
    <Button type="submit" disabled={disabled || !cards.length}>应用到 {cards.length} 件</Button>
    <IconButton aria-label="收起批量编辑" variant="secondary" icon={<X size={16} />} onClick={onClose} />
    {error && <span role="alert">{error}</span>}
  </form>;
}
