import { useEffect, useRef, useState } from 'react';
import { Ban, CheckCheck, Columns2, Lock, NotebookPen, Play, RefreshCw, Star, Undo2, X } from 'lucide-react';
import type { ArsenalCard, ArsenalShelfAction } from '../../../shared/fla-library-api';
import { Button, IconButton } from '../../ui';
import type { Invoke } from './FlaPictureGrid';
import { useArsenalMotion } from './useArsenalMotion';
import './arsenal-shelf.css';

type Edit = Extract<ArsenalShelfAction, { type: 'edit' }>;
type Group = NonNullable<Extract<ArsenalShelfAction, { type: 'list' }>['group']>;
const groups = { active: '本轮保留', favorites: '收藏', approved: '已认可', excluded: '本轮排除' };

export function ArsenalShelf({ invoke, onPick, isSelected, locked, query, revision }: {
  invoke: Invoke; onPick(card: ArsenalCard): void; isSelected(card: ArsenalCard): boolean;
  locked: boolean; query: string; revision: number;
}) {
  const [group, setGroup] = useState<Group>('active');
  const [items, setItems] = useState<ArsenalCard[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [compared, setCompared] = useState<string[]>([]);
  const [pair, setPair] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [undo, setUndo] = useState<Edit>();
  const ticket = useRef(0);
  const motion = useArsenalMotion(invoke, busy || locked);
  useEffect(() => motion.stop, [motion.stop, pair, query, items]);

  async function read(offset = 0) {
    const id = ++ticket.current;
    setBusy(true);
    setError('');
    try {
      const response = await invoke({ kind: 'shelf', action: { type: 'list', group, offset } });
      if (ticket.current !== id || response?.kind !== 'shelf') return;
      setItems(old => offset ? [...old, ...response.items] : response.items);
      setNext(response.next);
    } catch (e) {
      if (ticket.current === id) setError(e instanceof Error ? e.message : '暂时无法读取选集。');
    } finally { if (ticket.current === id) setBusy(false); }
  }
  useEffect(() => {
    setItems([]);
    setPair(false);
    setCompared([]);
    void read();
    return () => { ticket.current++; };
  }, [group, revision, invoke]);

  async function choose(card: ArsenalCard) {
    const id = ++ticket.current;
    setBusy(true);
    setError('');
    try {
      const result = await invoke({ kind: 'shelf', action: { type: 'reconnect', id: card.id } });
      if (ticket.current !== id) return;
      const next = result?.kind === 'shelf' && result.items[0];
      if (!next || next.id !== card.id) throw Error('请刷新选集。');
      setItems(rows => rows.map(row => row.id === card.id ? next : row));
      onPick(next);
    } catch (e) {
      if (ticket.current === id) setError(e instanceof Error ? e.message : '来源已变化，请重新精查。');
    } finally { if (ticket.current === id) setBusy(false); }
  }

  async function change(action: Edit, before?: ArsenalCard) {
    setBusy(true);
    setError('');
    try {
      const result = await invoke({ kind: 'shelf', action });
      if (result?.kind !== 'shelf' || !result.items.length) throw Error('未能保存本次修改。');
      const updated = result.items[0]!;
      const revert = before && Object.fromEntries(Object.keys(action.change).map(k => [k, before[k as keyof ArsenalCard]]));
      setUndo(revert ? { type: 'edit', id: action.id, change: revert } : undefined);
      if (!before) { await read(); return; }
      const belongs = group === 'active' ? ['keep', 'locked'].includes(updated.decision) :
        group === 'favorites' ? updated.favorite : group === 'approved' ? updated.approved : updated.decision === 'exclude';
      setItems(rows => rows.flatMap(c => c.id !== action.id ? [c] : belongs ? [updated] : []));
      if (!belongs) {
        setCompared(ids => ids.filter(id => id !== action.id));
        setPair(false);
      }
    } catch (e) { setError(e instanceof Error ? e.message : '未能保存本次修改。'); }
    finally { setBusy(false); }
  }

  const matches = items.filter(c => pair ? compared.includes(c.id) : !query ||
    [c.candidate.libraryItemName, c.note, ...c.tags].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="arsenal-shelf">
    <div className="arsenal-shelf-bar">
      <select aria-label="选集分类" value={group} onChange={e => setGroup(e.target.value as Group)} disabled={busy}>
        {Object.entries(groups).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      <IconButton aria-label="刷新选集" title="刷新选集" variant="secondary" disabled={busy}
        icon={<RefreshCw size={16} />} onClick={() => void read()} />
      <IconButton aria-label="悬停试播" aria-pressed={motion.enabled} title={motion.enabled ? '关闭悬停试播' : '开启悬停试播'}
        icon={<Play size={16} />} variant={motion.enabled ? 'primary' : 'secondary'} onClick={motion.toggle} />
      {undo && <IconButton aria-label="撤销选集修改" title="撤销选集修改" variant="secondary"
        disabled={busy} icon={<Undo2 size={16} />} onClick={() => void change(undo)} />}
      {!!compared.length && <Button variant={pair ? 'primary' : 'secondary'}
        onClick={() => setPair(!pair)} disabled={compared.length < 2 && !pair}>
        {pair ? '返回选集' : '对比 ' + compared.length}
      </Button>}
    </div>
    {error && <span role="alert">{error}</span>}
    <div className="arsenal-shelf-list" data-compare={pair}>
      {matches.map((card, index) => <ShelfItem key={card.id} card={card} invoke={invoke}
        motion={motion} hover={() => motion.start(pair ? matches.slice(index - index % 2, index - index % 2 + 2) : [card])}
        press={() => void choose(card)} selected={isSelected(card)} locked={busy || locked}
        checked={compared.includes(card.id)} compare={() => {
          setPair(false);
          setCompared(previous => previous.includes(card.id) ? previous.filter(id => id !== card.id) : [...previous, card.id]);
        }} edit={patch => void change({ type: 'edit', id: card.id, change: patch }, card)} />)}
    </div>
    {!busy && !matches.length && !error && <span>没有匹配的候选</span>}
    {!pair && next !== null && <Button disabled={busy} variant="secondary" onClick={() => void read(next)}>更多候选</Button>}
  </div>;
}

function ShelfItem({ card, invoke, selected, press, checked, compare, edit, locked, motion, hover }: {
  motion: ReturnType<typeof useArsenalMotion>; hover(): void;
  card: ArsenalCard; invoke: Invoke; selected: boolean; press(): void;
  checked: boolean; compare(): void; edit(patch: Edit['change']): void; locked: boolean;
}) {
  const [cover, setCover] = useState<string>();
  const [note, setNote] = useState(false);
  const element = useRef<HTMLElement>(null);
  useEffect(() => {
    let disposed = false;
    const load = () => void invoke({ kind: 'shelf', action: { type: 'cover', id: card.id } }).then(response => {
      if (!disposed && response?.kind === 'thumbnail') setCover(response.pngBase64);
    }).catch(() => undefined);
    let observer: IntersectionObserver | undefined;
    if (element.current && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        observer?.disconnect();
        load();
      }, { rootMargin: '72px' });
      observer.observe(element.current);
    } else load();
    return () => { disposed = true; observer?.disconnect(); };
  }, [card.id, invoke]);
  const { libraryItemName: name, relativePath } = card.candidate;
  const sample = motion.samples?.get(card.id);
  const picture = sample?.pngBase64 ?? cover;
  const frame = '第 ' + (card.frameIndex + 1) + ' 帧';
  return <article ref={element} data-active={selected || checked || note}>
    <button className="arsenal-shelf-item" title={[name, frame, relativePath, card.note].filter(Boolean).join('\n')}
      aria-label={'选集 ' + name + ' ' + frame} aria-pressed={selected} disabled={locked}
      onPointerEnter={hover} onPointerMove={motion.move} onPointerLeave={motion.stop} onPointerCancel={motion.stop}
      onClick={() => { motion.stop(); press(); }}>
      <span className="arsenal-shelf-art">
        {picture && <img src={'data:image/png;base64,' + picture} alt="" draggable={false} />}
        {card.decision === 'locked' && <Lock size={16} />}
      </span>
      <span className="arsenal-caption">{name}</span>
      <small>{sample ? '试播 · 第 ' + (sample.frameIndex + 1) + ' 帧' : frame + (card.source === 'agent' ? ' · Agent' : '')}</small>
    </button>
    <div className="arsenal-card-tools">
      {([
        ['加入对比', Columns2, checked, compare],
        ['锁定候选', Lock, card.decision === 'locked', () => edit({ decision: card.decision === 'locked' ? 'keep' : 'locked' })],
        ['收藏候选', Star, card.favorite, () => edit({ favorite: !card.favorite })],
        ['认可候选', CheckCheck, card.approved, () => edit({ approved: !card.approved })],
        ['标签与批注', NotebookPen, note || !!card.note || !!card.tags.length, () => setNote(!note)],
        [card.decision === 'exclude' ? '恢复候选' : '本轮排除', Ban, card.decision === 'exclude',
          () => edit({ decision: card.decision === 'exclude' ? 'keep' : 'exclude' })],
        [card.decision === 'none' ? '本轮保留' : '移出选集', X, false,
          () => edit({ decision: card.decision === 'none' ? 'keep' : 'none' })],
      ] as const).map(([action, Icon, pressed, onClick]) =>
        <IconButton key={action} aria-label={action} title={action} aria-pressed={pressed}
          variant="secondary" icon={<Icon size={15} />} onClick={onClick} disabled={locked} />)}
    </div>
    {note && <form className="arsenal-card-note" onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const tags = [...new Set(String(values.get('tags') ?? '').split(/[,，、\n]/u).map(s => s.trim()).filter(Boolean))];
      edit({ note: String(values.get('note') ?? '').trim(), tags });
      setNote(false);
    }}>
      <input name="tags" aria-label="候选标签" placeholder="标签" defaultValue={card.tags.join('、')} />
      <textarea name="note" aria-label="候选批注" placeholder="批注" rows={2} maxLength={1000} defaultValue={card.note} />
      <Button type="submit" disabled={locked}>保存批注</Button>
    </form>}
  </article>;
}
