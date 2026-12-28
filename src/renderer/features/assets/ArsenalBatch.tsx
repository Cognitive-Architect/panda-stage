import { useId, useState } from 'react';
import type { Project } from '../../../domain';
import { ArsenalImpact, useArsenalImpact } from './ArsenalImpact';
import type { Invoke } from './FlaPictureGrid';
import { X } from 'lucide-react';
import { shelfApproval, type ArsenalCard, type ArsenalShelfAction } from '../../../shared/fla-library-api';
import { Button, IconButton } from '../../ui';

export type BatchEdit = Extract<ArsenalShelfAction, { type: 'batch' }>['edits'][number];
const actions = { add: '追加标签', remove: '移除标签', actor: '归入演员档案', automatic: '恢复自动归组', favorite: '收藏', approved: '认可', locked: '锁定',
  keep: '本轮保留', exclude: '本轮排除', none: '移出选集' };
type Action = keyof typeof actions;

export function parseTags(value: FormDataEntryValue | null) {
  return [...new Set(String(value ?? '').split(/[,，、\n]/u).map(s => s.trim()).filter(Boolean))];
}

export function editCard(card: ArsenalCard, change: BatchEdit['change']): BatchEdit {
  const expected = Object.fromEntries(Object.keys(change).map(key => [key,
    key === 'approved' ? shelfApproval(card, 'director') : key === 'actor' || key === 'preference' ? card[key] ?? null : card[key as keyof ArsenalCard]]));
  return { id: card.id, expected, change };
}

function editsFor(cards: ArsenalCard[], action: Action, tags: string[], name: string) {
  return cards.map(card => {
    if (action === 'actor' || action === 'automatic') return editCard(card, { actor: action === 'actor' ? name : null });
    if (action === 'add') return editCard(card, { tags: [...new Set([...card.tags, ...tags])] });
    if (action === 'remove') return editCard(card, { tags: card.tags.filter(tag => !tags.includes(tag)) });
    if (action === 'favorite' || action === 'approved') return editCard(card, { [action]: true });
    return editCard(card, { decision: action });
  }).filter(edit => JSON.stringify(edit.expected) !== JSON.stringify(edit.change));
}

export function ArsenalBatch({ cards, actors, onApply, onClose, disabled, invoke, project }: {
  invoke: Invoke; project?: Project;
  actors: Array<{ label: string; count: number }>;
  cards: ArsenalCard[]; onApply(edits: BatchEdit[]): void; onClose(): void; disabled: boolean;
}) {
  const [action, setAction] = useState<Action>('add');
  const [error, setError] = useState('');
  const actorList = useId();
  const [proposed, setProposed] = useState('');
  const grouping = action === 'actor' || action === 'automatic';
  const impact = useArsenalImpact(grouping ? cards : [], invoke);
  const affected = grouping ? (impact.rows ?? []).flatMap(row => cards.find(card => card.id === row.id) ?? []) : cards;
  const target = actors.find(row => row.label === proposed);
  const previous = [...new Set(affected.flatMap(card => card.actor ? [card.actor] : []))];
  const tagging = action === 'add' || action === 'remove';
  return <form className="arsenal-batch" onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const tags = parseTags(form.get('tags'));
    const name = String(form.get('actor') ?? '').trim();
    if (action === 'actor' && !name) { setError('请输入演员名'); return; }
    if (tagging && !tags.length) { setError('请输入标签'); return; }
    if (grouping && !impact.rows) { setError('关联帧尚未核对'); return; }
    const reason = String(form.get('actorReason') ?? '').trim();
    const edits = editsFor(affected, action, tags, name).map(edit => grouping && reason ? { ...edit, actorReason: reason } : edit);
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
    {action === 'actor' && <>
      <input aria-label="归入演员档案" name="actor" list={actorList} maxLength={100} placeholder="演员名"
        disabled={disabled} onInput={event => setProposed(event.currentTarget.value.trim())} />
      <datalist id={actorList}>{actors.map(({ label }) => <option key={label} value={label} />)}</datalist>
    </>}
    {grouping && <input name="actorReason" aria-label="演员修正理由" placeholder="修正理由（可选）" maxLength={400} disabled={disabled} />}
    {grouping && <div className="arsenal-batch-impact" title="同一元件的已选帧一起归组，已入镜图层不变">
      {affected.length} 个造型{previous.length > 0 && ' · 原属 ' + previous.join('、')}
      <ArsenalImpact cards={cards} result={impact} project={project} />
      {action === 'actor' && target && ' · ' + target.label + ' 已有 ' + target.count + ' 个造型'}
    </div>}
    <Button type="submit" disabled={disabled || !affected.length}>应用到 {affected.length} 件</Button>
    <IconButton aria-label="收起批量编辑" variant="secondary" icon={<X size={16} />} onClick={onClose} />
    {error && <span role="alert">{error}</span>}
  </form>;
}
