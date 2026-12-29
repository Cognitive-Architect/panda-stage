import { createPortal } from 'react-dom';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Project } from '../../../domain';
import { History, Eye, EyeOff, ArchiveRestore, Link2, Ban, BookmarkMinus, BookmarkPlus, CheckCheck, ListChecks, Columns2, Lock, NotebookPen, Play, RefreshCw, Star, Undo2, X } from 'lucide-react';
import { shelfApproval, type ArsenalCard, type ArsenalCollectionAction, type ArsenalCollectionResult, type ArsenalInspectionHandoff, type FlaLibraryCandidate, type ArsenalFilter, type ArsenalShelfAction, type ArsenalTaxonomyMapping } from '../../../shared/fla-library-api';
import { Button, IconButton } from '../../ui';
import { fileCaption, type Invoke } from './FlaPictureGrid';
import { ArsenalBatch, editCard, parseTags, type BatchEdit } from './ArsenalBatch';
import { comparisonIdentity, handoffCandidates, handoffObservation, handoffPurposes, panComparison, useComparison, type HandoffPurpose } from './ArsenalCompare';
import { trialCandidateIdentity } from './arsenalDrag';
import { useArsenalMotion, type GuardedMotionItem } from './useArsenalMotion';
import { ArsenalFrameCompare } from './ArsenalFrameCompare';
import { ArsenalAudition } from './ArsenalAudition';
import { usageLabels } from './ArsenalImpact';
import { ArsenalSource } from './ArsenalSource';
import { ArsenalAccess, type Scope } from './ArsenalAccess';
import { ArsenalVariants } from './ArsenalVariants';
import { ArsenalShelfTransfer } from './ArsenalShelfTransfer';
import './arsenal-shelf.css';

type Edit = Extract<ArsenalShelfAction, { type: 'edit' }>;
type ActorUndo = { type: 'actor-undo-pages'; receipts: string[] };
type Group = NonNullable<Extract<ArsenalShelfAction, { type: 'list' }>['group']>;
const groups = { active: '本轮保留', favorites: '收藏', 'director-approved': '导演认可', recommended: '助手推荐',
  preferred: '长期优先', avoided: '长期少用', approved: '全部认可与推荐', locked: '已锁定', excluded: '本轮排除', all: '全部记录' };

const detached = (card: ArsenalCard) => card.candidate.sourceVersion.startsWith('shelf:');

export type SceneBoardPick = {
  id: string; cue?: ArsenalInspectionHandoff['rows'][number]['cue']; verify(): Promise<void>;
};

export function ArsenalShelf({ project, invoke, onPick, isSelected, locked, query, revision, draggable, onQuery, libraryToken, onOpen, onGap, navigationTarget }: {
  navigationTarget?: HTMLElement | null;
  project?: Project; libraryToken?: string; onOpen?(plan: string): void; onGap?(candidate: FlaLibraryCandidate, frameIndex: number, digest: string): void;
  invoke: Invoke; onPick(card: ArsenalCard, resolve?: () => Promise<ArsenalCard['candidate']>, digest?: string, pick?: SceneBoardPick): void; isSelected(card: ArsenalCard, rowId?: string): boolean;
  locked: boolean; query: string; revision: number; draggable?: boolean; onQuery?(value: string): void;
}) {
  const [handoff, setHandoff] = useState<ArsenalInspectionHandoff>();
  const [batchId, setBatchId] = useState('');
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [handoffError, setHandoffError] = useState('');
  const handoffGeneration = useRef(0);
  const presentationRead = useRef(0);
  const [handoffPresenting, setHandoffPresenting] = useState(false);
  const [handoffPurpose, setHandoffPurpose] = useState<HandoffPurpose>('all');
  const [handoffSearch, setHandoffSearch] = useState('');
  const [handoffPageSize, setHandoffPageSize] = useState(12);
  const [handoffPage, setHandoffPage] = useState(0);
  const [comparisonPair, setComparisonPair] = useState<string[]>([]);
  const dragging = useRef<string | undefined>(undefined);
  const board = useRef<HTMLDivElement>(null);
  const handoffList = useRef<HTMLDivElement>(null);
  const views = useRef(new Map<HandoffPurpose, { page: number; scroll: number; focus: string; original: boolean }>());
  useLayoutEffect(() => {
    const previous = views.current.get(handoffPurpose);
    if (!previous) return;
    if (board.current) board.current.scrollTop = previous.scroll;
    handoffList.current?.style.setProperty('--compare-focus', previous.focus);
  }, [handoffPurpose]);
  const [group, setGroup] = useState<Group>('active');
  const [items, setItems] = useState<ArsenalCard[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [compared, setCompared] = useState<string[]>([]);
  const [pair, setPair] = useState(false);
  const [variantOpen, setVariantOpen] = useState(false);
  const comparison = useComparison();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [undo, setUndo] = useState<Edit | BatchEdit[] | ActorUndo>();
  const [actors, setActors] = useState<Array<{ label: string; count: number }>>([]);
  const [filters, setFilters] = useState<ArsenalFilter[]>([]);
  const [batch, setBatch] = useState(false);
  const [lookup, setLookup] = useState<'literal' | 'synonym' | 'related'>('literal');
  const [taxonomy, setTaxonomy] = useState<ArsenalTaxonomyMapping[]>([]);
  const [expansions, setExpansions] = useState<string[]>([]);
  const [showTaxonomy, setShowTaxonomy] = useState(false);
  const saved = filters.find(filter => filter.group === group && filter.query === query.trim());
  const ticket = useRef(0);
  const [sourceId, setSourceId] = useState<string>();
  const [offline, setOffline] = useState(false);
  const [scope, setScope] = useState<Scope>();
  const [preview, setPreview] = useState<'allowed' | 'blocked' | 'inherited'>();
  const previewLabel = preview === 'allowed' ? '关闭此目录的助手预览'
    : preview === 'blocked' ? '允许助手预览此目录' : '上级目录已关闭助手预览';
  const [transfer, setTransfer] = useState(false);
  const [collectionsOpen, setCollectionsOpen] = useState(false);
  const [collections, setCollections] = useState<ArsenalCollectionResult>();
  const [collectionBusy, setCollectionBusy] = useState(false);
  const [collectionError, setCollectionError] = useState('');
  const collectionTicket = useRef(0);
  useEffect(() => {
    setCollectionsOpen(false); setCollections(undefined); setCollectionBusy(false);
    return () => { collectionTicket.current++; };
  }, [invoke]);
  async function collectionAction(action: ArsenalCollectionAction) {
    const current = ++collectionTicket.current;
    setCollectionBusy(true); setCollectionError('');
    // Never show old rows while a permission-sensitive page is refreshed.
    setCollections(undefined);
    try {
      const response = await invoke({ kind: 'shelf', action });
      if (collectionTicket.current !== current) return;
      if (response?.kind !== 'collections') throw Error('集合暂不可访问。');
      setCollections(response);
    } catch (error) {
      if (collectionTicket.current === current) setCollectionError(error instanceof Error ? error.message : '集合暂不可访问。');
    } finally { if (collectionTicket.current === current) setCollectionBusy(false); }
  }

  const invalidateHandoff = useCallback(() => {
    ++handoffGeneration.current; setHandoffBusy(false); setHandoffPresenting(false); setHandoff(undefined); setHandoffError('助手候选或预览权限已变化，请重新核对批次。');
  }, []);
  const motion = useArsenalMotion(invoke, busy || locked || offline || transfer, invalidateHandoff);
  useEffect(() => motion.stop, [motion.stop, pair, query, items]);
  const { prune: pruneGrounds, resetGrounds } = comparison;
  useEffect(() => resetGrounds(), [resetGrounds, pair, handoff?.batchId, invoke, query]);
  useEffect(() => {
    const visible = handoff ? handoff.rows.flatMap(row => row.card ? [row.card] : [])
      : pair ? items.filter(card => compared.includes(card.id)) : [];
    pruneGrounds(visible);
  }, [pruneGrounds, handoff, pair, items, compared]);


  async function read(offset = 0) {
    const id = ++ticket.current;
    setBusy(true);
    setError('');
    try {
      const response = await invoke({ kind: 'shelf', action: { type: 'list', group, offset, ...(query.trim() ? { query: query.trim(), ...(lookup === 'literal' ? {} : { lookup }) } : {}) } });
      if (ticket.current !== id || response?.kind !== 'shelf') return;
      setOffline(!!response.offline);
      if (!offset) {
        setPreview(response.agentPreview);
        setScope(response.agentAccess);
      }
      if (response.filters) setFilters(response.filters);
      if (!offset) setTaxonomy(response.taxonomy ?? []);
      setExpansions(response.expansions ?? []);
      if (response.actors) setActors(response.actors);
      setItems(old => offset ? [...old, ...response.items] : response.items);
      setNext(response.next);
    } catch (e) {
      if (ticket.current === id) setError(e instanceof Error ? e.message : '暂时无法读取选集。');
    } finally { if (ticket.current === id) setBusy(false); }
  }
  useEffect(() => {
    setItems([]);
    setExpansions([]);
    setSourceId(undefined);
    setBatch(false);
    setNext(null);
    setPair(false);
    setVariantOpen(false);
    setCompared([]);
    void read();
    return () => { ticket.current++; };
  }, [group, revision, invoke, query, lookup]);

  async function reconnect(card: ArsenalCard, target?: ArsenalCard['candidate']) {
    const id = ticket.current;
    const result = await invoke({ kind: 'shelf', action: { type: 'reconnect', id: card.id,
      ...(target && { relativePath: target.relativePath, sourceVersion: target.sourceVersion }) } }).catch(error => {
      if (ticket.current === id) setSourceId(card.id);
      throw error;
    });
    const next = result?.kind === 'shelf' && result.items[0];
    if (!next || next.id !== card.id || ticket.current !== id) throw Error('请刷新选集。');
    setItems(rows => rows.map(row => row.id === card.id ? next : row));
    return next.candidate;
  }

  async function change(action: Edit, before?: ArsenalCard) {
    setBusy(true);
    setError('');
    try {
      const result = await invoke({ kind: 'shelf', action });
      if (result?.kind !== 'shelf' || !result.items.length) throw Error('未能保存本次修改。');
      if (action.change.actor !== undefined) {
        setUndo(result.actorUndo ? { type: 'actor-undo-pages', receipts: [result.actorUndo] } : undefined);
        await read();
        return;
      }
      const updated = result.items[0]!;
      const revert = before && editCard(before, action.change).expected;
      setUndo(revert ? { type: 'edit', id: action.id, change: revert, expected: action.change } : undefined);
      if (!before) { await read(); return; }
      if (query.trim() || group === 'director-approved' || group === 'recommended' || group === 'preferred' || group === 'avoided') { await read(); return; }
      const belongs = group === 'all' || (group === 'locked' && updated.decision === 'locked') || (group === 'active' ? ['keep', 'locked'].includes(updated.decision) :
        group === 'favorites' ? updated.favorite : group === 'approved' ? updated.approved : group === 'excluded' && updated.decision === 'exclude');
      setItems(rows => rows.flatMap(c => c.id !== action.id ? [c] : belongs ? [updated] : []));
      if (!belongs) {
        setCompared(ids => ids.filter(id => id !== action.id));
        setPair(false);
      }
    } catch (e) { setError(e instanceof Error ? e.message : '未能保存本次修改。'); }
    finally { setBusy(false); }
  }

  async function updateAccess(operation: Extract<Parameters<Invoke>[0], { kind: 'agent-preview' | 'agent-access' | 'agent-source-preferences' }>) {
    const id = ++ticket.current;
    setBusy(true);
    setError('');
    try {
      const response = await invoke(operation);
      if (ticket.current !== id) return false;
      if (response?.kind === 'shelf' && response.agentPreview) setPreview(response.agentPreview);
      else if (response?.kind === 'shelf' && response.agentAccess) setScope(response.agentAccess);
      else throw Error('助手权限未保存。');
      return true;
    } catch (e) {
      if (ticket.current === id) setError(e instanceof Error ? e.message : '助手权限未保存。');
      return false;
    } finally { if (ticket.current === id) setBusy(false); }
  }

  async function editTaxonomy(action: Extract<ArsenalShelfAction, { type: 'taxonomy-add' | 'taxonomy-remove' }>) {
    const id = ++ticket.current;
    setBusy(true);
    setError('');
    try {
      const response = await invoke({ kind: 'shelf', action });
      if (ticket.current !== id) return;
      if (response?.kind !== 'shelf' || !response.taxonomy) throw Error('未能更新分类词关系。');
      setTaxonomy(response.taxonomy);
      await read();
    } catch (error) {
      if (ticket.current === id) setError(error instanceof Error ? error.message : '未能更新分类词关系。');
    } finally { if (ticket.current === id) setBusy(false); }
  }

  async function saveFilter() {
    setBusy(true);
    setError('');
    try {
      const action = saved ? { type: 'remove-filter', id: saved.id } as const :
        { type: 'save-filter', group, query: query.trim() } as const;
      const result = await invoke({ kind: 'shelf', action });
      if (result?.kind !== 'shelf' || !result.filters) throw Error('未能更新集合。');
      setFilters(result.filters);
    } catch (e) { setError(e instanceof Error ? e.message : '未能更新集合。'); }
    finally { setBusy(false); }
  }

  async function applyBatch(edits: BatchEdit[], reversing = false) {
    setBusy(true);
    setError('');
    let skipped = 0;
    const reverse: BatchEdit[] = [], receipts: string[] = [];
    let failure = '';
    try {
      for (let index = 0; index < edits.length; index += 48) {
        const page = edits.slice(index, index + 48);
        const result = await invoke({ kind: 'shelf', action: { type: 'batch', edits: page } });
        if (result?.kind !== 'shelf') throw Error('未能保存本次修改。');
        if (result.actorUndo) receipts.push(result.actorUndo);
        const changed = new Set(result.items.map(c => c.id));
        skipped += page.length - changed.size;
        for (const { id, change, expected } of page) {
          if (expected && changed.has(id) && change.actor === undefined) reverse.push({ id, change: expected, expected: change });
        }
      }
    } catch (e) { failure = e instanceof Error ? e.message : '未能保存本次修改。'; }
    if (receipts.length) setUndo({ type: 'actor-undo-pages', receipts });
    else if (reverse.length || reversing || edits.some(edit => edit.change.actor !== undefined)) setUndo(reversing || !reverse.length ? undefined : reverse);
    setCompared([]);
    setBatch(false);
    setPair(false);
    await read();
    if (failure || skipped) setError(failure || (skipped + ' 件已变化，保留最新记录。'));
  }

  async function undoActors(receipts: string[]) {
    setBusy(true);
    setError('');
    setUndo(undefined);
    let failure = '';
    try {
      for (const receipt of [...receipts].reverse()) {
        const result = await invoke({ kind: 'shelf', action: { type: 'actor-undo', receipt } });
        if (result?.kind !== 'shelf') throw Error('未能撤销本次演员归组。');
      }
    } catch (error) { failure = error instanceof Error ? error.message : '未能撤销本次演员归组。'; }
    await read();
    if (failure) setError(failure);
  }
  useEffect(() => { setUndo(undefined); }, [libraryToken, invoke]);

  useEffect(() => {
    setHandoff(undefined); setBatchId(''); setHandoffError(''); setHandoffBusy(false); setHandoffPresenting(false);
    return () => { handoffGeneration.current++; };
  }, [invoke, libraryToken]);

  async function openHandoff(requested = batchId) {
    if (handoffBusy || locked || busy) return;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(requested.trim())) { setHandoffError('请输入有效的助手批次 ID。'); return; }
    motion.stop();
    if (!handoff || handoff.batchId !== requested.trim()) {
      resetGrounds(); comparison.setOriginal(false); setComparisonPair([]); views.current.clear();
      setHandoffPurpose('all'); setHandoffSearch(''); setHandoffPageSize(12); setHandoffPage(0);
    }
    setBatchId(requested.trim());
    const id = ++handoffGeneration.current;
    setHandoffBusy(true); setHandoffError('');
    try {
      const response = await invoke({ kind: 'inspection-handoff', batchId: requested.trim() });
      if (id !== handoffGeneration.current) return;
      if (response?.kind !== 'inspection-handoff') throw Error('助手批次不可用。');
      motion.stop(); setHandoff(response);
    } catch (e) {
      if (id === handoffGeneration.current) { setHandoff(undefined); setHandoffError(e instanceof Error ? e.message : '无法接手助手批次。'); }
    } finally { if (id === handoffGeneration.current) setHandoffBusy(false); }
  }
  async function refreshPresentation(applyView: () => void) {
    if (!handoff || handoffBusy || locked || busy) return;
    motion.stop();
    const generation = handoffGeneration.current, read = ++presentationRead.current;
    const current = () => generation === handoffGeneration.current && read === presentationRead.current;
    setHandoffBusy(true); setHandoffPresenting(true); setHandoffError('');
    try {
      const response = await invoke({ kind: 'inspection-handoff', batchId: handoff.batchId,
        presentationPins: handoff.rows.flatMap(row => row.candidate && row.sourceDigest && row.frameIndex !== undefined
          ? [{ id: row.id, sourceVersion: row.candidate.sourceVersion, sourceDigest: row.sourceDigest,
            frameIndex: row.frameIndex, ...(row.card && { cardId: row.card.id }) }] : []) });
      if (!current()) return;
      if (response?.kind !== 'inspection-handoff' || response.presentationBasis !== 'retained-receipt-metadata-only' ||
        response.batchId !== handoff.batchId) throw Error('助手批次不可用。');
      setHandoff(response); applyView();
    } catch (e) {
      if (current()) { setHandoff(undefined); setHandoffError(e instanceof Error ? e.message : '无法核对助手批次。'); }
    } finally { if (current()) { setHandoffBusy(false); setHandoffPresenting(false); } }
  }
  const handoffBatchId = handoff?.batchId;
  // The same authorized retained card stays mounted during a presentation
  // check. Do not force another exact cover read just for ordering or scale.
  const handoffInvoke: Invoke = useCallback(async operation => {
    if (handoffBatchId && operation.kind === 'shelf' && operation.action.type === 'cover') {
      const generation = handoffGeneration.current;
      try {
        const result = await invoke({ kind: 'inspection-handoff', batchId: handoffBatchId, coverId: operation.action.id });
        if (generation !== handoffGeneration.current) return null;
        if (result?.kind === 'inspection-handoff' && result.cover?.cardId === operation.action.id)
          return { kind: 'thumbnail', pngBase64: result.cover.pngBase64 };
      } catch { /* A stale or denied card must not keep showing cached art. */ }
      if (generation === handoffGeneration.current) invalidateHandoff();
      return null;
    }
    return invoke(operation);
  }, [handoffBatchId, invoke, invalidateHandoff]);
  if (collectionsOpen) {
    const membership = (data: FormData) => data.get('membership') === 'explicit'
      ? { mode: 'explicit' as const, ids: compared.filter(id => items.some(card => card.id === id)) }
      : { mode: 'dynamic' as const };
    return <div className="arsenal-shelf" aria-label="跨库集合">
      <div className="arsenal-shelf-bar">
        <Button variant="secondary" onClick={() => { ++collectionTicket.current; setCollectionBusy(false); setCollectionsOpen(false); }}>返回原选集</Button>
        <Button variant="secondary" disabled={collectionBusy || locked} onClick={() => void collectionAction(collections?.selected
          ? { type: 'collection-read', id: collections.selected.id } : { type: 'collections' })}>重新核对集合</Button>
      </div>
      <p>仅汇总授权来源的选集引用，不复制素材或封面。其他目录的候选需明确打开原目录才能继续，不在这里预览。</p>
      <form className="arsenal-shelf-bar" onSubmit={event => {
        event.preventDefault(); const data = new FormData(event.currentTarget), selected = membership(data);
        if (selected.mode === 'explicit' && !selected.ids.length) { setCollectionError('请先在原选集多选候选。'); return; }
        void collectionAction({ type: 'collection-create', name: String(data.get('name') ?? ''), group, query: query.trim(), membership: selected });
      }}>
        <input name="name" aria-label="跨库集合名称" required maxLength={120} placeholder="新集合名称" disabled={collectionBusy || locked} />
        <select name="membership" aria-label="新集合成员方式" disabled={collectionBusy || locked}>
          <option value="dynamic">当前文字筛选（原名/标签/批注）</option><option value="explicit">当前已多选 {compared.length} 项</option>
        </select>
        <Button type="submit" variant="secondary" disabled={collectionBusy || locked}>创建集合</Button>
      </form>
      <form className="arsenal-shelf-bar" onSubmit={event => {
        event.preventDefault(); const data = new FormData(event.currentTarget), selected = membership(data);
        if (selected.mode === 'explicit' && !selected.ids.length) { setCollectionError('请先在原选集多选候选。'); return; }
        void collectionAction({ type: 'collection-add', id: String(data.get('id') ?? '').trim(), membership: selected });
      }}>
        <input name="id" aria-label="加入集合 ID" defaultValue={collections?.selected?.id ?? ''} key={collections?.selected?.id ?? ''}
          required maxLength={36} placeholder="已有集合 ID" disabled={collectionBusy || locked} />
        <select name="membership" aria-label="加入集合成员方式" disabled={collectionBusy || locked}>
          <option value="dynamic">按集合原动态筛选</option><option value="explicit">当前已多选 {compared.length} 项</option>
        </select>
        <Button type="submit" variant="secondary" disabled={collectionBusy || locked}>加入当前目录</Button>
      </form>
      {collectionError && <span role="alert">{collectionError}</span>}
      {(() => {
        const navigation = <div className="arsenal-source-collections" aria-label="跨库集合选择">
          {collections?.collections.map(item => <Button key={item.id} variant="secondary" disabled={collectionBusy || locked}
        title={item.name + ' · ' + groups[item.group] + ' ' + item.query} onClick={() => void collectionAction({ type: 'collection-read', id: item.id })} aria-pressed={collections.selected?.id === item.id}>
          <span>{item.name} · {groups[item.group]} {item.query}</span></Button>)}
        </div>;
        return navigationTarget ? createPortal(navigation, navigationTarget) : navigation;
      })()}
      {collections?.selected && <>
        <p>{collections.selected.name} · 助手接续 ID：<code>{collections.selected.id}</code></p>
        {collections.rows.map(row => <div key={row.root + ':' + row.card.id}>
          <strong>{row.card.candidate.libraryItemName}</strong> · {row.root} / {row.card.candidate.relativePath}
          {' · '}{row.explicit ? '明确候选' : ''}{row.explicit && row.dynamic ? ' + ' : ''}{row.dynamic ? '动态命中' : ''}
          {row.currentRoot ? <Button variant="secondary" disabled={locked || collectionBusy}
            onClick={() => { setCollectionsOpen(false); setLookup('literal'); setGroup('all'); onQuery?.('#' + row.card.candidate.code); }}>在当前原选集查找</Button>
            : <small> 请切到原素材目录继续</small>}
        </div>)}
        {collections.next !== null && <Button variant="secondary" disabled={collectionBusy || locked}
          onClick={() => void collectionAction({ type: 'collection-read', id: collections.selected!.id, offset: collections.next! })}>下一页</Button>}
      </>}
    </div>;
  }
  if (handoff) {
    const retained = handoff.rows.flatMap(row => row.card ? [row.card] : []);
    const rows = handoff.rows.flatMap(receipt => {
      const { card, sourceDigest } = receipt;
      if (!card) return [];
      const usage = handoffPurpose === 'imported' && project && sourceDigest && card.candidate.sourceTimelineIndex === undefined
        ? usageLabels(project, new Set([sourceDigest + ':' + card.candidate.libraryItemName])) : undefined;
      return [{ ...card, receipt, usage }];
    });
    // Two beats may legitimately use different spans of the same retained frame.
    const unique = [...new Map(rows.map(row => [row.receipt.cue ? row.receipt.id : row.id, row])).values()];
    const ordered = handoffCandidates(unique, handoffPurpose, handoffSearch);
    const pinned = comparisonPair.flatMap(id => ordered.filter(card => card.receipt.id === id));
    if (pinned.length === 2) ordered.splice(0, ordered.length, ...pinned, ...ordered.filter(card => !pinned.includes(card)));
    const gaps = [...new Set(handoff.rows.flatMap(row => row.cue?.gaps ?? []))];
    const page = Math.min(handoffPage, Math.max(0, Math.ceil(ordered.length / handoffPageSize) - 1));
    const cards = ordered.slice(page * handoffPageSize, (page + 1) * handoffPageSize);
    const boardLocked = busy || locked || handoffBusy;
    const motionPairs: [GuardedMotionItem, GuardedMotionItem][] = [];
    for (let i = 0; i + 1 < cards.length; i += 2) {
      const pair = cards.slice(i, i + 2).flatMap(card => {
        const expectedDigest = handoff.rows.find(row => row.card?.id === card.id)?.sourceDigest;
        return expectedDigest && !card.candidate.archiveEntry && /\.fla$/iu.test(card.candidate.relativePath)
          ? [{ id: card.id, candidate: card.candidate, frameCount: card.frameCount, expectedDigest }] : [];
      });
      if (pair.length === 2 && pair.some(row => row.frameCount > 1)) motionPairs.push([pair[0]!, pair[1]!]);
    }
    const reasons = { 'not-started': '尚未完成', checking: '检查中', 'inspection-failed': '精查未通过',
      'retain-unverified': '保留回执未核实', 'source-unverified': '来源未核实或批次已变化',
      'restricted-or-outside': '非当前目录、受限或无法核实', 'no-consumers': '已无镜头需要，不再备料' };
    return <div ref={board} className="arsenal-shelf" aria-label="助手候选对比">
      <div className="arsenal-shelf-bar">
        <Button variant="secondary" onClick={() => { ++handoffGeneration.current; motion.stop(); resetGrounds(); setHandoffBusy(false); setHandoffPresenting(false); setHandoff(undefined); }}>返回原选集</Button>
        <Button variant="secondary" disabled={handoffBusy || locked || busy} onClick={() => void openHandoff()}>重新核对批次</Button>
        <IconButton aria-label="悬停试播" aria-pressed={motion.enabled} title={motion.enabled ? '关闭悬停试播' : '开启悬停试播'}
          icon={<Play size={16} />} variant={motion.enabled ? 'primary' : 'secondary'} onClick={motion.toggle} />
        {comparison.tools(cards.some((item, index) => index % 2 === 0 && !!item.originalSize && !!cards[index + 1]?.originalSize), motion.stop)}
        {!!comparisonPair.length && <Button variant="secondary" disabled={boardLocked} onClick={() => setComparisonPair([])}>取消对照</Button>}
        <select aria-label="观察目的" value={handoffPurpose} disabled={boardLocked} onChange={event => {
          const purpose = event.target.value as HandoffPurpose;
          const view = { page, scroll: board.current?.scrollTop ?? 0, original: comparison.original,
            focus: handoffList.current?.style.getPropertyValue('--compare-focus') ?? '' };
          void refreshPresentation(() => {
            views.current.set(handoffPurpose, view);
            // Rechecking temporarily hides the cards, which can clamp the board's scroll range.
            const next = views.current.get(purpose) ?? { ...view, page: 0, original: purpose === 'ratio' || view.original };
            views.current.set(purpose, next);
            setHandoffPurpose(purpose); setHandoffPage(next.page); comparison.setOriginal(next.original);
          });
        }}>
          {Object.entries(handoffPurposes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <select aria-label="每组候选数量" value={handoffPageSize} disabled={boardLocked} onChange={event => {
          const count = Number(event.target.value);
          void refreshPresentation(() => { setHandoffPageSize(count); setHandoffPage(0); });
        }}>
          {[2, 4, 8, 12].map(count => <option key={count} value={count}>{count} 件/组</option>)}
        </select>
        <form className="arsenal-shelf-bar-search" onSubmit={event => {
          event.preventDefault();
          const search = String(new FormData(event.currentTarget).get('query') ?? '').trim();
          void refreshPresentation(() => { setHandoffSearch(search); setHandoffPage(0); });
        }}>
          <input name="query" aria-label="图板原名、演员或标签" placeholder="原名、演员或标签" maxLength={80}
            key={handoff.batchId} defaultValue={handoffSearch} disabled={boardLocked} />
          <Button type="submit" variant="secondary" disabled={boardLocked}>筛选</Button>
        </form>
      </div>
      {handoffBusy ? <p role="status">正在核对助手候选…</p> : <>
      <p title="原件帧已核实，连演与缺段为助手提案">已核实条目 {retained.length} / {handoff.rows.length} · 独立候选 {unique.length}。{
        handoff.presentationBasis && '本次仅核对权限与元数据。'
      }</p>
      {unique.length !== cards.length && <div className="arsenal-shelf-bar-search">
        <small>{cards.length ? page * handoffPageSize + 1 : 0}–{page * handoffPageSize + cards.length} / {ordered.length} 件</small>
        <Button variant="secondary" disabled={boardLocked || page === 0} onClick={() => {
          void refreshPresentation(() => setHandoffPage(page - 1));
        }}>上一组</Button>
        <Button variant="secondary" disabled={boardLocked || (page + 1) * handoffPageSize >= ordered.length} onClick={() => {
          void refreshPresentation(() => setHandoffPage(page + 1));
        }}>下一组</Button>
      </div>}
      {!!handoffSearch && !ordered.length && <span>没有匹配的候选</span>}
      {!!gaps.length && <div aria-label="待补件段">待补 · {gaps.join('、')}</div>}
      {(handoffPurpose === 'all' || handoffPurpose === 'trial') && <>
        {handoffPurpose === 'trial' && !gaps.length && <small>缺失动作段未核实。失败与待查画格见下方。</small>}
        {handoff.surveyRequirements && <div aria-label="助手名称查找要求">
          <small>已绑定的名称查找范围（非动作识别）</small>
          <ul>{handoff.surveyRequirements.items.map(row => <li key={row.requirement}>{row.requirement} · {
            row.status === 'name-observed' ? '有名称线索' : row.status === 'not-found-in-name-scope' ? '当时查找范围未发现' : '未知'
          }</li>)}</ul>
        </div>}
      </>}
      <details><summary>来源与诊断</summary><small>助手精查批次 {handoff.batchId}</small>
        {cards.map(card => <div key={card.receipt.id}>{card.candidate.relativePath} · {card.candidate.libraryItemName} · {card.candidate.sourceVersion}</div>)}
      </details>
      {handoffError && <span role="alert">{handoffError}</span>}
      {handoff.rows.filter(row => !row.card).map(row => <div key={row.id}>
        <span>{row.candidate?.libraryItemName ?? '未核实候选'} · {row.reason ? reasons[row.reason] : '待核对'}{row.frameIndex !== undefined && ' · 第 ' + (row.frameIndex + 1) + ' 帧'}</span>
        {row.candidate && row.frameIndex !== undefined && row.sourceDigest && onGap && <Button variant="secondary" disabled={locked || busy || handoffBusy}
          onClick={() => { motion.stop(); onGap(row.candidate!, row.frameIndex!, row.sourceDigest!); }}>核对该候选帧</Button>}
      </div>)}
      </>}
      {(!handoffBusy || handoffPresenting) && <div ref={handoffList} className="arsenal-shelf-list" data-compare={true} hidden={handoffBusy}
        onDragStart={event => { dragging.current = (event.target as HTMLElement).closest<HTMLElement>('[data-board-row]')?.dataset.boardRow; }}
        onDragEnd={() => { dragging.current = undefined; }}
        onDragOver={event => {
          if (!dragging.current || boardLocked) return;
          event.preventDefault(); event.dataTransfer.dropEffect = 'copy';
        }}
        onDrop={event => {
          const source = dragging.current, target = (event.target as HTMLElement).closest<HTMLElement>('[data-board-row]')?.dataset.boardRow;
          dragging.current = undefined;
          if (!source || boardLocked) return;
          event.preventDefault();
          const peer = target ?? cards.find(card => card.receipt.id !== source && isSelected(card, card.receipt.id))?.receipt.id;
          if (!peer || source === peer || ![source, peer].every(id => cards.some(card => card.receipt.id === id))) return;
          void refreshPresentation(() => { setComparisonPair([peer, source]); setHandoffPage(0); });
        }}>
        {cards.map((card, index) => <ShelfItem key={card.receipt.id} card={card} invoke={handoffInvoke} readOnly
          rowId={card.receipt.id} draggable={draggable && !!card.receipt.sourceDigest && !motion.manual}
          observation={handoffObservation(card, handoffPurpose)} comparison={comparison} peer={cards[index % 2 ? index - 1 : index + 1]}
          showSource={() => undefined} edit={() => undefined} compare={() => undefined}
          motion={motion} hover={() => {
            const pair = cards.slice(index - index % 2, index - index % 2 + 2).flatMap(item => {
              const expectedDigest = handoff.rows.find(row => row.card?.id === item.id)?.sourceDigest;
              return expectedDigest ? [{ id: item.id, candidate: item.candidate, frameCount: item.frameCount, expectedDigest }] : [];
            });
            if (pair.length) { if (motion.enabled && pair.some(card => card.frameCount > 1)) resetGrounds(); motion.start(pair); }
          }}
          press={() => {
            const { id, cue, sourceDigest, card: original } = card.receipt;
            if (!sourceDigest || !original) return;
            const verify = async () => {
              const fresh = await invoke({ kind: 'inspection-handoff', batchId: handoff.batchId, coverId: original.id });
              const row = fresh?.kind === 'inspection-handoff' && fresh.batchId === handoff.batchId && fresh.rows.find(item => item.id === id);
              if (!row || row.card?.id !== original.id || row.sourceDigest !== sourceDigest ||
                comparisonIdentity(row.card) !== comparisonIdentity(original) || JSON.stringify(row.cue) !== JSON.stringify(cue)) {
                invalidateHandoff();
                throw Error('助手候选、源段或许可已变化，请重新核对批次。');
              }
            };
            onPick(original, async () => { await verify(); return original.candidate; }, sourceDigest, { id, cue, verify });
          }} selected={isSelected(card, card.receipt.id)} checked={comparisonPair.includes(card.receipt.id)}
          locked={boardLocked} />)}
      </div>}
      {!!motionPairs.length && !handoffBusy && <ArsenalFrameCompare key={JSON.stringify(motionPairs)}
        pairs={motionPairs} invoke={invoke} motion={motion} disabled={locked || busy} pauseGroundPicking={comparison.pauseGroundPicking} onLocate={onGap} />}
    </div>;
  }
  const selection = items.filter(c => compared.includes(c.id));
  const matches = pair ? selection : items;
  const source = matches.find(card => card.id === sourceId);
  if (transfer && libraryToken) return <div className="arsenal-shelf">
    <ArsenalShelfTransfer libraryToken={libraryToken} offline={offline} onOpen={onOpen}
      onRestore={() => { setPair(false); setCompared([]); void read(); }} onClose={() => setTransfer(false)} />
  </div>;
  const navigation = <div className="arsenal-source-collections" aria-label="选集与集合导航">
    <Button variant="secondary" disabled={busy || locked || offline || handoffBusy}
      onClick={() => { motion.stop(); setCollectionsOpen(true); void collectionAction({ type: 'collections' }); }}>跨库集合</Button>
    <select aria-label="选集分类" value={saved?.id ?? group} disabled={busy} onChange={e => {
        const filter = filters.find(item => item.id === e.target.value);
        if (filter) { setLookup('literal'); setGroup(filter.group); onQuery?.(filter.query); }
        else {
          if (saved) onQuery?.('');
          setGroup(e.target.value as Group);
        }
      }}>
        {Object.entries(groups).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        {!!filters.length && <optgroup label="智能集合">
          {filters.map(filter => <option key={filter.id} value={filter.id}>{filter.query} · {groups[filter.group]}</option>)}
        </optgroup>}
      </select>
  </div>;
  return <div className="arsenal-shelf">
    {navigationTarget ? createPortal(navigation, navigationTarget) : navigation}
    <form className="arsenal-shelf-bar" onSubmit={event => { event.preventDefault(); void openHandoff(String(new FormData(event.currentTarget).get('batchId') ?? '')); }}>
      <input name="batchId" aria-label="助手精查批次 ID" defaultValue={batchId} maxLength={36} required
        placeholder="助手精查批次 ID" disabled={busy || locked || handoffBusy} />
      <Button type="submit" variant="secondary" disabled={busy || locked || handoffBusy}>接手助手候选</Button>
      {handoffError && <span role="alert">{handoffError}</span>}
    </form>
    <div className="arsenal-shelf-bar">
      {!!query.trim() && lookup === 'literal' && <IconButton aria-label={saved ? '移除智能集合' : '保存智能集合'}
        title={saved ? '移除智能集合' : '保存智能集合'} variant="secondary" disabled={busy}
        icon={saved ? <BookmarkMinus size={16} /> : <BookmarkPlus size={16} />} onClick={() => void saveFilter()} />}
      {preview && <IconButton aria-label={previewLabel} title={previewLabel} variant="secondary"
        disabled={busy || locked || offline || preview === 'inherited'}
        icon={preview === 'allowed' ? <Eye size={16} /> : <EyeOff size={16} />} onClick={() => void updateAccess({ kind: 'agent-preview', allowed: preview === 'blocked' })} />}
      {scope && <ArsenalAccess key={[libraryToken, project?.id, scope.level, scope.projectId, scope.inherited, scope.visualRemaining, scope.sourcePriority, scope.externalAnalysis].join('/')}
        scope={scope} projectId={project?.id} disabled={busy || locked || offline}
        onSave={value => updateAccess({ kind: 'agent-access', scope: value })}
        onSavePreferences={preferences => updateAccess({ kind: 'agent-source-preferences', preferences })} />}
      <IconButton aria-label="刷新选集" title="刷新选集" variant="secondary" disabled={busy}
        icon={<RefreshCw size={16} />} onClick={() => void read()} />
      {libraryToken && <IconButton aria-label="备份与迁移" title="备份与迁移" variant="secondary" disabled={busy || locked}
        icon={<ArchiveRestore size={16} />} onClick={() => { motion.stop(); setTransfer(true); }} />}
      {offline ? <span role="status" title="接回素材目录后刷新选集">离线</span> :
      <IconButton aria-label="悬停试播" aria-pressed={motion.enabled} title={motion.enabled ? '关闭悬停试播' : '开启悬停试播'}
        icon={<Play size={16} />} variant={motion.enabled ? 'primary' : 'secondary'} onClick={motion.toggle} />}
      {pair && comparison.tools(selection.some((item, index) => index % 2 === 0 && !!item.originalSize && !!selection[index + 1]?.originalSize), motion.stop)}
      {undo && <IconButton aria-label="撤销选集修改" title="撤销选集修改" variant="secondary"
        disabled={busy} icon={<Undo2 size={16} />} onClick={() => void (Array.isArray(undo) ? applyBatch(undo, true) : undo.type === 'actor-undo-pages' ? undoActors(undo.receipts) : change(undo))} />}
      {!!compared.length && <IconButton aria-label="批量编辑" title="批量编辑" aria-pressed={batch}
        variant={batch ? 'primary' : 'secondary'} disabled={busy || locked}
        icon={<ListChecks size={16} />} onClick={() => setBatch(!batch)} />}
      {selection.length >= 2 && selection.length <= 48 && <Button variant={variantOpen ? 'primary' : 'secondary'}
        disabled={busy || locked} aria-pressed={variantOpen} onClick={() => setVariantOpen(!variantOpen)}>核对重复版本</Button>}
      {!!compared.length && <Button variant={pair ? 'primary' : 'secondary'}
        onClick={() => { resetGrounds(); setPair(!pair); }} disabled={compared.length < 2 && !pair}>
        {pair ? '返回选集' : '对比 ' + compared.length}
      </Button>}
    </div>
    <div className="arsenal-shelf-bar">
      <Button variant={showTaxonomy ? 'primary' : 'secondary'} disabled={busy || locked} onClick={() => setShowTaxonomy(!showTaxonomy)}>分类词表</Button>
      {!!query.trim() && <select aria-label="分类词检索方式" value={lookup} disabled={busy} onChange={e => setLookup(e.target.value as typeof lookup)}>
        <option value="literal">原词匹配</option><option value="synonym">明确同义</option><option value="related">相关近义（不合并）</option>
      </select>}
      {!!query.trim() && lookup !== 'literal' && !busy && <span role="status">{expansions.length ? `匹配已标记分类：${expansions.join('、')}` : '没有登记此词的直接关系'}</span>}
    </div>
    {showTaxonomy && <div aria-label="分类词表编辑">
      <form onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const category = String(form.get('category') ?? '').trim(), term = String(form.get('term') ?? '').trim();
        const relation = form.get('relation') === 'related' ? 'related' : 'synonym';
        if (category && term) void editTaxonomy({ type: 'taxonomy-add', mapping: { category, term, relation } });
      }}>
        <input name="category" aria-label="原分类词" placeholder="原分类词" maxLength={80} required disabled={busy || locked} />
        <input name="term" aria-label="关联分类词" placeholder="关联分类词" maxLength={80} required disabled={busy || locked} />
        <select name="relation" aria-label="分类词关系" disabled={busy || locked}><option value="synonym">同义</option><option value="related">近义</option></select>
        <Button type="submit" disabled={busy || locked}>添加关系</Button>
      </form>
      {taxonomy.map(row => <div key={row.id}>{row.category} · {row.relation === 'synonym' ? '同义' : '近义'} · {row.term}
        <Button variant="secondary" disabled={busy || locked} onClick={() => void editTaxonomy({ type: 'taxonomy-remove', id: row.id })}>移除关系</Button></div>)}
    </div>}
    {source && <ArsenalSource key={JSON.stringify([source.id, source.candidate.relativePath, source.candidate.sourceVersion])}
      card={source} invoke={invoke} project={project} locked={busy || locked} onClose={() => setSourceId(undefined)}
      onRelink={offline ? undefined : target => onPick(source, () => reconnect(source, target))} />}
    {variantOpen && selection.length >= 2 && selection.length <= 48 && <ArsenalVariants cards={selection} invoke={invoke} locked={busy || locked}
      onClose={() => setVariantOpen(false)} onPick={card => onPick(card, offline || detached(card) ? undefined : () => reconnect(card))} />}
    {batch && !!selection.length && <ArsenalBatch project={project} invoke={invoke} cards={selection} actors={actors} disabled={busy || locked}
      onApply={edits => void applyBatch(edits)} onClose={() => setBatch(false)} />}
    {error && <span role="alert">{error}</span>}
    {pair && !offline && matches.length >= 2 && <ShelfAudition cards={matches} invoke={invoke} disabled={busy || locked}
      start={() => { motion.stop(); comparison.pauseGroundPicking(); }}
      locate={(card, frame) => onPick({ ...card, frameIndex: frame }, () => reconnect(card))} />}
    <div className="arsenal-shelf-list" data-compare={pair}>
      {matches.map((card, index) => <ShelfItem key={card.id} draggable={draggable && !offline && !detached(card)} card={card} invoke={invoke}
        comparison={pair ? comparison : undefined} peer={pair ? matches[index % 2 ? index - 1 : index + 1] : undefined}
        showSource={() => setSourceId(previous => previous === card.id ? undefined : card.id)}
        motion={motion} hover={() => {
          if (!offline && !detached(card)) {
            const current = pair ? matches.slice(index - index % 2, index - index % 2 + 2).filter(row => !detached(row)) : [card];
            if (pair && motion.enabled && current.some(item => item.frameCount > 1)) resetGrounds();
            motion.start(current);
          }
        }}
        relink={!offline && detached(card) ? () => onPick(card, () => reconnect(card)) : undefined}
        press={() => onPick(card, offline || detached(card) ? undefined : () => reconnect(card))} selected={isSelected(card)} locked={busy || locked}
        checked={compared.includes(card.id)} compare={() => {
          setPair(false);
          setCompared(previous => previous.includes(card.id) ? previous.filter(id => id !== card.id) : [...previous, card.id]);
        }} edit={patch => void change({ type: 'edit', ...editCard(card, patch) }, card)} />)}
    </div>
    {!busy && !matches.length && !error && <span>没有匹配的候选</span>}
    {!pair && next !== null && <Button disabled={busy} variant="secondary" onClick={() => void read(next)}>更多候选</Button>}
  </div>;
}

function ShelfAudition({ cards, invoke, disabled, start, locate }: {
  cards: ArsenalCard[]; invoke: Invoke; disabled: boolean; start(): void; locate(card: ArsenalCard, frame: number): void;
}) {
  const [choice, setChoice] = useState(0);
  const pairs = cards.flatMap((a, i) => {
    const b = cards[i + 1];
    if (i % 2 || !b || [a, b].some(detached) || a.frameCount + b.frameCount <= 2) return [];
    return [[a, b] as [ArsenalCard, ArsenalCard]];
  });
  const selected = pairs[choice] ?? pairs[0];
  if (!selected) return null;
  return <div className="arsenal-audition-tools">
    {pairs.length > 1 && <select aria-label="试镜候选对" value={pairs[choice] ? choice : 0} onChange={e => setChoice(Number(e.target.value))}>
      {pairs.map(([a, b], i) => <option key={a.id} value={i}>{a.candidate.libraryItemName} ↔ {b.candidate.libraryItemName}</option>)}
    </select>}
    <ArsenalAudition key={selected.map(comparisonIdentity).join('/')} cards={selected} invoke={invoke} disabled={disabled}
      onStart={start} onLocate={(card, frame) => locate(selected.find(s => s.id === card.id)!, frame)} />
  </div>;
}

// A peer's expected motion observation can be compared before React's layout
// effects run; a missing or pending sample has no display identity. Hover
// may reuse geometry on identical bytes+size, while manual sampling pins the
// explicitly requested frame even when its PNG repeats.
function comparisonMediaKey(card: ArsenalCard, motion: ReturnType<typeof useArsenalMotion>) {
  const sample = motion.samples?.get(card.id);
  const manual = motion.manual?.cards.some(item => item.id === card.id);
  if (manual && !sample) return;
  const size = sample?.originalSize ?? card.originalSize;
  return sample ? JSON.stringify([comparisonIdentity(card), 'motion', manual ? sample.frameIndex : null,
    size?.width, size?.height, sample.pngBase64]) : JSON.stringify([comparisonIdentity(card), 'still']);
}

function ShelfItem({ card, rowId, showSource, invoke, selected, relink, press, checked, compare, edit, locked, motion, hover, draggable, comparison, peer, readOnly, observation }: {
  rowId?: string; comparison?: ReturnType<typeof useComparison>; peer?: ArsenalCard; readOnly?: boolean; observation?: string;
  draggable?: boolean; motion: ReturnType<typeof useArsenalMotion>; hover(): void;
  card: ArsenalCard; showSource(): void; invoke: Invoke; selected: boolean; press(): void;
  relink?(): void; checked: boolean; compare(): void; edit(patch: Edit['change']): void; locked: boolean;
}) {
  const [loadedCover, setCover] = useState<{ identity: string; pngBase64: string }>();
  const [note, setNote] = useState(false);
  const element = useRef<HTMLElement>(null);
  const identity = comparisonIdentity(card);
  useEffect(() => {
    let disposed = false;
    setCover(undefined);
    const load = () => void invoke({ kind: 'shelf', action: { type: 'cover', id: card.id } }).then(response => {
      if (!disposed && response?.kind === 'thumbnail') setCover({ identity, pngBase64: response.pngBase64 });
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
  }, [card.id, identity, invoke]);
  const { libraryItemName, relativePath, archiveEntry, sourceTimelineIndex } = card.candidate;
  const name = sourceTimelineIndex === undefined ? libraryItemName
    : [fileCaption(archiveEntry ?? relativePath), libraryItemName].filter(Boolean).join(' · ');
  const sample = motion.samples?.get(card.id);
  const manual = motion.manual?.cards.some(item => item.id === card.id);
  const pictureSize = sample?.originalSize ?? card.originalSize;
  const movingPair = !!manual || !!sample || !!(peer && motion.samples?.has(peer.id));
  const picture = sample?.pngBase64 ?? (!manual && loadedCover?.identity === identity ? loadedCover.pngBase64 : undefined);
  const mediaKey = comparisonMediaKey(card, motion);
  const measurementKey = picture && mediaKey ? (sample ? mediaKey : JSON.stringify([mediaKey, picture])) : undefined;
  const peerMediaKey = peer ? comparisonMediaKey(peer, motion) : undefined;
  const display = comparison?.display;
  useLayoutEffect(() => {
    display?.(card.id, identity, mediaKey, measurementKey);
    return () => display?.(card.id, identity);
  }, [display, card.id, identity, mediaKey, measurementKey]);
  const line = comparison?.groundLine(card, peer, movingPair, measurementKey, peerMediaKey);
  const voted = shelfApproval(card, 'director');
  const endorsement = !card.approved ? '' : card.approvedBy === 'both' ? '导演认可 · 助手推荐'
    : voted ? '导演认可' : card.approvedBy === 'agent' ? '助手推荐' : '认可人未知';
  const frame = '第 ' + (card.frameIndex + 1) + ' 帧';
  return <article ref={element} data-active={selected || checked || note}>
    <button draggable={draggable && !locked && !comparison?.groundPicking} className="arsenal-shelf-item" title={[name, frame, card.actor, endorsement, relativePath, card.note].filter(Boolean).join('\n')}
      data-board-row={rowId} data-trial-candidate={trialCandidateIdentity(card.candidate)} data-trial-frame={card.frameIndex}
      aria-label={'选集 ' + name + ' ' + frame} aria-pressed={selected} disabled={locked}
      onPointerEnter={motion.manual || comparison?.zoom || comparison?.groundPicking ? undefined : hover}
      onPointerMove={comparison?.groundPicking ? undefined : comparison?.zoom ? panComparison : motion.move} onPointerLeave={motion.manual ? undefined : motion.stop} onPointerCancel={motion.manual ? undefined : motion.stop}
      onClick={event => {
        if (motion.manual) return;
        motion.stop();
        if (comparison?.groundPicking) {
          const image = event.currentTarget.querySelector('img');
          if (image && !movingPair && event.detail > 0) comparison.pickGround(card, image, event.clientX, event.clientY);
          return;
        }
        press();
      }}>
      <span className="arsenal-shelf-art" data-bg={comparison?.background}>
        <span className="arsenal-shelf-view" data-zoom={comparison?.zoom}>
          {picture && <img key={comparison ? measurementKey : 'cover'} src={'data:image/png;base64,' + picture}
            style={comparison?.style(card, peer, movingPair, measurementKey, peerMediaKey)} alt="" draggable={false}
            onLoad={event => { if (measurementKey) comparison?.measure(card, event.currentTarget, measurementKey, pictureSize, !!sample); }} />}
          {line !== undefined && <span className="arsenal-shelf-ground-line" aria-hidden="true" style={{ top: line + '%' }} />}
        </span>
        {card.decision === 'locked' && <Lock size={16} />}
      </span>
      <span className="arsenal-caption">{name}</span>
      <small>{relink && '仅封面 · '}{sample ? (manual ? '抽查 · 第 ' : '试播 · 第 ') + (sample.frameIndex + 1) + ' 帧' : manual ? '抽查帧未显示' : [frame, endorsement, card.preference === 'prefer' ? '长期优先' : card.preference === 'avoid' && '长期少用', card.actor || (!endorsement && card.source === 'agent' && '助手')].filter(Boolean).join(' · ')}</small>
    </button>
    {observation && <small className="arsenal-observation" title={observation}>{observation}</small>}
    {comparison?.groundPicking && !movingPair && comparison.groundValue(card) !== undefined && <label>地面位置
      <input type="range" aria-label={'地面位置 ' + name} min={0} max={100} step={1} disabled={locked}
        value={Math.round(comparison.groundValue(card)! * 100)} onChange={event => comparison.adjustGround(card, Number(event.target.value) / 100)} />
    </label>}
    {comparison?.hasGround(card) && <Button variant="secondary" disabled={locked} onClick={() => comparison.clearGround(card)}>重置该卡地面</Button>}
    {!readOnly && <div className="arsenal-card-tools">
      <IconButton aria-label="来源与使用记录" title="来源与使用记录" icon={<History size={15} />}
        variant="secondary" disabled={locked} onClick={showSource} />
      {relink && <IconButton aria-label="重连原件" title="重连原件" variant="secondary" icon={<Link2 size={15} />}
        onClick={relink} disabled={locked} />}
      {([
        ['加入对比', Columns2, checked, compare],
        ['锁定候选', Lock, card.decision === 'locked', () => edit({ decision: card.decision === 'locked' ? 'keep' : 'locked' })],
        ['收藏候选', Star, card.favorite, () => edit({ favorite: !card.favorite })],
        ['认可候选', CheckCheck, voted, () => edit({ approved: !voted })],
        ['标签与批注', NotebookPen, note || !!card.preference || !!card.note || !!card.tags.length, () => setNote(!note)],
        [card.decision === 'exclude' ? '恢复候选' : '本轮排除', Ban, card.decision === 'exclude',
          () => edit({ decision: card.decision === 'exclude' ? 'keep' : 'exclude' })],
        [card.decision === 'none' ? '本轮保留' : '移出选集', X, false,
          () => edit({ decision: card.decision === 'none' ? 'keep' : 'none' })],
      ] as const).map(([action, Icon, pressed, onClick]) =>
        <IconButton key={action} aria-label={action} title={action === '加入对比' ? '多选 · 对比或批量编辑' : action} aria-pressed={pressed}
          variant="secondary" icon={<Icon size={15} />} onClick={onClick} disabled={locked} />)}
    </div>}
    {!readOnly && note && <form className="arsenal-card-note" onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const tags = parseTags(values.get('tags'));
      const choice = values.get('preference');
      const preference = choice === 'prefer' || choice === 'avoid' ? choice : null;
      edit({ note: String(values.get('note') ?? '').trim(), tags,
        ...(preference === (card.preference ?? null) ? {} : { preference }) });
      setNote(false);
    }}>
      <input name="tags" aria-label="候选标签" placeholder="标签" defaultValue={card.tags.join('、')} />
      <textarea name="note" aria-label="候选批注" placeholder="批注" rows={2} maxLength={1000} defaultValue={card.note} />
      <select name="preference" aria-label="长期偏好" defaultValue={card.preference ?? ''}>
        <option value="">无长期偏好</option><option value="prefer">长期优先</option><option value="avoid">长期少用</option>
      </select>
      <Button type="submit" disabled={locked}>保存批注</Button>
    </form>}
  </article>;
}
