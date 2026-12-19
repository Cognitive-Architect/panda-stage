import { SeriesVoicePanel } from './SeriesVoicePanel';
import { SeriesAssemblyPanel } from './SeriesAssemblyPanel';
import { SeriesIdentityPanel } from './SeriesIdentityPanel';
import { ProductionFeedbackComparison } from './ProductionFeedbackComparison';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DesktopSeriesCommand, WorkbenchPerformanceCommandSchema, WorkbenchPerformanceScope } from '../../shared/desktop-automation-series-api';
import type { z } from 'zod';
import type { CharacterActionEvent } from '../../domain/models';
import type { EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { Button } from '../ui';
import { useConfirmDialog } from '../ui/ConfirmDialog';
import { formatTimecode } from '../features/timeline/timeGeometry';
import './performance-notes-dialog.css';

type Selection = { seriesId: string; episodeId: string; label: string };
type Approval = Extract<DesktopSeriesCommand, { action: 'approve-resource' }>['approval'];
type Recommendation = { resourceRecordId: string; approval: Approval; excludedInCurrentWork?: boolean };
type Review = { resourceRecordId: string; definitionHash: string; performanceHash: string; revision: number };
type RecordRow = { id: string; episodeId: string; resourceId: string; kind: string; selection?: Approval['performance']; approval?: Approval; scopedApprovals?: Approval[]; approvalHistory?: (Approval & { outcome: string })[]; useStatus?: string };
type Removal = { historyHash: string; historyIndex?: number; approvalCount: number; actualUseCount: number; canClear: boolean };

async function send(editor: WorkbenchPerformanceScope, command: z.infer<typeof WorkbenchPerformanceCommandSchema>) {
  // All these operations run against the same Main continuity store as the desktop command.
  const bridge = window.pandaStage.project.seriesPerformance;
  const result = await bridge({ editor, command });
  if (!result.ok) throw new Error(result.message);
  return result.data;
}

export function PerformanceNotesDialog({ snapshot, shotId, openInstanceId, onClose }: {
  snapshot: EditorProjectSnapshot; shotId: string | null; openInstanceId: number; onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { requestConfirm, confirmDialog } = useConfirmDialog();
  const [links, setLinks] = useState<Selection[]>();
  const [linkIndex, selectLink] = useState(0);
  const [eventId, selectEvent] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [director, setDirector] = useState('');
  const [reason, setReason] = useState('');
  const [reasonAuthor, setReasonAuthor] = useState('');
  const [conditions, setConditions] = useState('');
  const [comparisonId, setComparisonId] = useState('');
  const [usage, setUsage] = useState<'example' | 'counterexample'>('example');
  const [scope, setScope] = useState<'series' | 'work' | 'style'>('series');
  const [style, setStyle] = useState('');
  const [receivingStyle, setReceivingStyle] = useState('');
  const [records, setRecords] = useState<{ current?: RecordRow; recommendations: Recommendation[];
    counterexamples: Recommendation[]; excludedRecommendations: Recommendation[]; selectionKey?: string }>();
  const [reviewed, setReviewed] = useState<Review>();
  const [removal, setRemoval] = useState<Removal>();
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState('');
  const [refresh, refreshRecords] = useState(0);
  const link = links?.[linkIndex];
  const shot = snapshot.project.shots.find(item => item.id === shotId);
  const events = shot?.timelineEvents.filter((item): item is CharacterActionEvent => {
    if (item.type !== 'character-action') return false;
    const source = shot.layers.find(layer => layer.id === item.layerId)?.source;
    if (source?.kind !== 'character') return false;
    return snapshot.project.characters.find(actor => actor.id === source.characterId)
      ?.actions?.some(action => action.id === item.actionId && !('instanceScope' in action && action.instanceScope)) ?? false;
  }) ?? [];
  const event = events.find(item => item.id === eventId);
  const startMs = Number(start), endMs = Number(end);
  const valid = !!event && !!start && !!end && Number.isSafeInteger(startMs) && Number.isSafeInteger(endMs) &&
    startMs >= event.startMs && endMs <= event.endMs && startMs < endMs;
  const seriesId = link?.seriesId, episodeId = link?.episodeId;
  const actionId = event?.actionId, layerId = event?.layerId;
  // The ID is scoped to the saved occurrence and selected shared Action. A swap
  // to a different Action is a separate record, not a rewrite of existing proof.
  const selectionKey = valid && shot && event && episodeId
    ? `performance:${bytesToHex(sha256(JSON.stringify([seriesId, episodeId, shot.id, event.layerId, event.id, actionId, startMs, endMs])))}`
    : undefined;
  const legacyKey = selectionKey && event ? `${event.id}:${startMs}:${endMs}` : undefined;
  const currentRecord = selectionKey && records?.selectionKey === selectionKey ? records.current : undefined;
  const resourceRecordId = currentRecord?.id ?? selectionKey;
  const { projectRoot, revision } = snapshot;
  const projectId = snapshot.project.id;
  const reviewCurrent = reviewed?.resourceRecordId === resourceRecordId && reviewed?.revision === revision;
  const editorScope: WorkbenchPerformanceScope = { projectRoot, projectId, revision, openInstanceId, episodeId };
  const styleTag = scope === 'style' ? style.trim() : '';
  const receivingStyleTag = receivingStyle.trim();
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    let live = true;
    void send({ projectRoot, projectId, revision, openInstanceId },
      { name: 'series.continuity', action: 'performance-context', seriesId: 'local', projectId })
      .then(data => { if (live) setLinks(data.links as Selection[]); },
        error => { if (live) setIssue(String(error.message ?? error)); });
    return () => { live = false; };
  }, [projectRoot, projectId, revision, openInstanceId]);
  useEffect(() => {
    if (!seriesId || !episodeId) return;
    let live = true;
    const work = { projectRoot, projectId, revision, openInstanceId, episodeId };
    const base = { name: 'series.continuity' as const, seriesId, episodeId, action: 'query' as const, recommendResources: true as const };
    const task = async () => {
      const data = await send(work, { ...base,
        ...(receivingStyleTag ? { recommendationStyle: receivingStyleTag } : {}),
        ...(selectionKey ? { resourceRecordId: selectionKey } : {}) });
      let current: RecordRow | undefined = (data.resources as RecordRow[])[0];
      if (!current && legacyKey && legacyKey.length <= 128) {
        const legacy = await send(work, { ...base, resourceRecordId: legacyKey });
        current = (legacy.resources as RecordRow[]).find(row => row.episodeId === episodeId &&
          row.resourceId === actionId && row.kind === 'character-action' && row.selection?.shotId === shotId &&
          row.selection?.layerId === layerId && row.selection?.eventId === eventId &&
          row.selection?.startMs === startMs && row.selection?.endMs === endMs);
      }
      return { data, current };
    };
    void task().then(({ data, current }) => {
      if (!live) return;
      setRecords({ current, selectionKey,
        recommendations: data.recommendations as Recommendation[], counterexamples: data.counterexamples as Recommendation[],
        excludedRecommendations: data.excludedRecommendations as Recommendation[] });
    }, error => { if (live) setIssue(String(error.message ?? error)); });
    return () => { live = false; };
  }, [seriesId, episodeId, selectionKey, legacyKey, actionId, shotId, layerId, eventId, startMs, endMs, receivingStyleTag, refresh, projectRoot, projectId, revision, openInstanceId]);

  function choose(id: string) {
    const selected = events.find(item => item.id === id);
    selectEvent(id);
    setStart(selected ? String(selected.startMs) : '');
    setEnd(selected ? String(selected.endMs) : '');
    setRemoval(undefined);
    setReviewed(undefined);
    setRecords(undefined);
  }

  async function toggleRecommendation(id: string, excluded: boolean) {
    if (!seriesId || !episodeId || busy) return;
    setBusy(true); setIssue('');
    try {
      await send(editorScope, { name: 'series.continuity', seriesId, action: 'exclude-resource',
        resourceRecordId: id, scope: { kind: 'work', episodeId }, excluded });
      refreshRecords(value => value + 1);
    } catch (error) { setIssue(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  async function operate(operation: 'use' | 'review' | 'approve' | 'withdraw' | 'preview' | 'clear', previous?: Approval, historyIndex?: number) {
    if (!seriesId || !episodeId || !shot || !event || !resourceRecordId || !valid || busy || snapshot.dirty) return;
    const base = { name: 'series.continuity' as const, seriesId };
    const invoke = (command: z.infer<typeof WorkbenchPerformanceCommandSchema>) => send(editorScope, command);
    setIssue(''); setBusy(true);
    try {
      const selection = { shotId: shot.id, layerId: event.layerId, eventId: event.id, startMs, endMs,
        ...(comparisonId.trim() ? { comparisonId: comparisonId.trim() } : {}) };
      if (operation === 'use' || operation === 'review') {
        await invoke({ ...base, action: 'save-resource',
          resource: { id: resourceRecordId, episodeId, resourceId: event.actionId, kind: 'character-action',
            status: 'unused-candidate', recordedBy: director.trim(), suitability: conditions.trim(), selection } });
      }
      if (operation === 'use') await invoke({ ...base, action: 'record-resource-use', resourceRecordId,
        use: { episodeId, shotId: shot.id, layerId: event.layerId, eventId: event.id } });
      if (operation === 'review') {
        const result = await invoke({ ...base, action: 'review-performance', resourceRecordId });
        setReviewed({ resourceRecordId, revision, definitionHash: result.definitionHash as string, performanceHash: result.performanceHash as string });
      }
      if (operation === 'approve' && reviewed && reviewCurrent) {
        await invoke({ ...base, action: 'approve-resource', resourceRecordId, expectedDefinitionHash: reviewed.definitionHash,
          expectedPerformanceHash: reviewed.performanceHash, approval: { director: director.trim(), note: reason.trim(),
            scope: scope === 'series' ? { kind: 'series' } : scope === 'work' ? { kind: 'work', episodeId } : { kind: 'style', label: styleTag },
            performance: { ...selection, usage, reasonAuthor: reasonAuthor.trim() || director.trim(), conditions: conditions.trim() },
          } });
      }
      if (operation === 'withdraw') await invoke({ ...base, action: 'withdraw-approval', resourceRecordId,
        ...(previous?.performance ? { approvalScope: previous.scope, performanceUsage: previous.performance.usage } : {}) });
      if (operation === 'preview') setRemoval(await invoke({ ...base, action: 'preview-performance-removal', resourceRecordId, historyIndex }) as Removal);
      if (operation === 'clear' && removal) {
        // The shared confirmation is portaled to body and must not sit beneath a native modal.
        const notes = dialog.current;
        notes?.close();
        const confirmed = await requestConfirm({ title: '清理历史认可？', danger: true,
          description: `清理 ${removal.approvalCount} 条历史认可，保留 ${removal.actualUseCount} 条正式使用记录，不改旧工程。`,
          confirmLabel: '清理历史' });
        if (notes?.isConnected) notes.showModal();
        if (confirmed && notes?.isConnected) {
          await invoke({ ...base, action: 'clear-performance-history', resourceRecordId, expectedHistoryHash: removal.historyHash, historyIndex: removal.historyIndex });
          setRemoval(undefined);
        }
      }
      refreshRecords(value => value + 1);
    } catch (error) {
      if (operation === 'approve' || operation === 'review') setReviewed(undefined);
      setIssue(error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); }
  }
  const ready = !!link && !!event && valid && !!records && records.selectionKey === selectionKey && !busy && !snapshot.dirty;
  const named = ready && !!director.trim();
  const current = currentRecord;
  return <><dialog ref={dialog} className="performance-notes-dialog" aria-labelledby="performance-notes-title"
    onCancel={e => { e.preventDefault(); if (!busy) onClose(); }}>
    <header><h2 id="performance-notes-title">表演场记</h2><Button variant="secondary" disabled={busy} onClick={onClose}>关闭</Button></header>
    {issue && <p role="alert">{issue}</p>}
    <ProductionFeedbackComparison key={openInstanceId} projectId={projectId} instanceId={openInstanceId} />
    {links?.length === 0 && <p>当前工程尚未关联系列。请先关联分集，再记录表演。</p>}
    {link && <>
      {links && links.length > 1 && <label>分集<select value={linkIndex} onChange={e => { selectLink(Number(e.target.value)); setReviewed(undefined); setRemoval(undefined); setRecords(undefined); }}>
        {links.map((row, index) => <option key={row.seriesId} value={index}>{row.label}</option>)}</select></label>}
      <SeriesAssemblyPanel key={JSON.stringify([seriesId, episodeId, projectId, openInstanceId, revision, shotId])}
        project={snapshot.project} shotId={shotId} editor={editorScope} seriesId={link.seriesId} episodeId={link.episodeId} dirty={snapshot.dirty} />
      <SeriesIdentityPanel key={JSON.stringify([seriesId, episodeId, projectId, openInstanceId, revision])}
        editor={editorScope} seriesId={link.seriesId} episodeId={link.episodeId} dirty={snapshot.dirty} />
      <SeriesVoicePanel key={JSON.stringify([seriesId, episodeId, projectId, openInstanceId, revision])}
        editor={editorScope} seriesId={link.seriesId} episodeId={link.episodeId} dirty={snapshot.dirty} />
      <label>本集查找的风格（选填）<input maxLength={256} value={receivingStyle}
        onChange={e => setReceivingStyle(e.target.value)} /></label>
      <h3>当前镜头 · {shot?.name}</h3>
      {snapshot.dirty && <p>保存项目后可记录已落盘的表演。</p>}
      <label>动作<select value={eventId} onChange={e => choose(e.target.value)}>
        <option value="">选择时间轴上的一次表演</option>
        {events.map(item => {
          const name = snapshot.project.characters.flatMap(actor => actor.actions ?? []).find(action => action.id === item.actionId)?.name;
          return <option key={item.id} value={item.id}>{name ?? '动作'} · {formatTimecode(item.startMs)}</option>;
        })}
      </select></label>
      {!events.length && <p>表演场记仅支持时间轴上的共享角色动作，不包含实例私有动作。</p>}
      {event && <>
        <div className="performance-note-row">
          <label>起点（毫秒）<input type="number" min={event.startMs} max={event.endMs - 1} value={start} onChange={e => { setStart(e.target.value); setReviewed(undefined); setRemoval(undefined); setRecords(undefined); }}/></label>
          <label>终点（不含）<input type="number" min={event.startMs + 1} max={event.endMs} value={end} onChange={e => { setEnd(e.target.value); setReviewed(undefined); setRemoval(undefined); setRecords(undefined); }}/></label>
          <label>记录人<input maxLength={256} value={director} onChange={e => setDirector(e.target.value)}/></label>
          <Button variant="secondary" disabled={!named} onClick={() => void operate('use')}>记录本镜选用</Button>
        </div>
        <details>
          <summary>明确认可这段表演</summary>
          <div className="performance-note-row">
            <label>理由<input maxLength={512} value={reason} onChange={e => setReason(e.target.value)}/></label>
            <label>理由来源 <input maxLength={256} placeholder="留空为记录人" value={reasonAuthor} onChange={e => setReasonAuthor(e.target.value)}/></label>
            <label>对照引用备注（不保存画面）<input maxLength={128} value={comparisonId} onChange={e => setComparisonId(e.target.value)}/></label>
            <label>适用条件<input maxLength={256} value={conditions} onChange={e => setConditions(e.target.value)}/></label>
            <label>用途<select value={usage} onChange={e => setUsage(e.target.value === 'example' ? 'example' : 'counterexample')}>
              <option value="example">可复用</option><option value="counterexample">反例</option>
            </select></label>
            <label>范围<select value={scope} onChange={e => setScope(e.target.value === 'work' ? 'work' : e.target.value === 'style' ? 'style' : 'series')}>
              <option value="series">本系列</option><option value="work">仅本集</option><option value="style">指定风格</option>
            </select></label>
            {scope === 'style' && <label>风格<input maxLength={256} value={style} onChange={e => setStyle(e.target.value)}/></label>}
            <Button variant="secondary" disabled={!named} onClick={() => void operate('review')}>确认评审此已保存片段</Button>
            <Button disabled={!named || !reviewCurrent || !reason.trim() || !conditions.trim() || (scope === 'style' && !styleTag)}
              onClick={() => void operate('approve')}>认可本段</Button>
          </div>
        </details>
        {current && <div className="performance-note-row">
          {(current.scopedApprovals?.length ? current.scopedApprovals : current.approval ? [current.approval] : [])
            .map((approval, index) => <Button key={index} variant="secondary" disabled={!ready}
              onClick={() => void operate('withdraw', approval)}>撤认 · {
                approval.scope.kind === 'style' ? approval.scope.label : approval.scope.kind === 'series' ? '系列' : '本集'} · {
                approval.performance?.usage === 'counterexample' ? '反例' : '可复用'}</Button>)}
        </div>}
        {!!current?.approvalHistory?.length && <details><summary>历史认可</summary>
          <ul>{current.approvalHistory.map((row, index) => <li key={index}>
            {row.note || '未附理由'} · {row.performance?.reasonAuthor ?? row.director} · {
              row.outcome === 'source-replaced' ? '源版本已换' : row.outcome === 'withdrawn' ? '已撤认' : '已更新'}
            <Button variant="secondary" disabled={!ready} onClick={() => void operate('preview', undefined, index)}>查看清理影响</Button>
          </li>)}</ul>
        </details>}
        {removal && <p>将清理 {removal.approvalCount} 条历史认可，保留 {removal.actualUseCount} 条正式使用记录，不改旧工程。
          <Button variant="secondary" disabled={!ready || !removal.canClear} onClick={() => void operate('clear')}>清理历史</Button></p>}
      </>}
      {records && <section aria-label="可借演法">
        {([['可借演法', records.recommendations], ['反例', records.counterexamples],
          ['已停荐', records.excludedRecommendations]] as const).map(([title, rows]) =>
          rows.length > 0 && <div key={title}><h3>{title}</h3><ul>{rows.map((row, index) =>
            <li key={`${row.resourceRecordId}:${index}`}>
              {row.approval.note || '未附理由'} · {row.approval.performance?.conditions || row.approval.director}
              {title !== '已停荐' || row.excludedInCurrentWork
                ? <Button variant="secondary" disabled={busy} onClick={() => void toggleRecommendation(row.resourceRecordId, title !== '已停荐')}>
                  {title === '已停荐' ? '恢复本集推荐' : '仅在本集停荐'}</Button>
                : <small>由其他适用范围停荐</small>}
            </li>)}</ul></div>)}
      </section>}
    </>}
  </dialog>{confirmDialog}</>;
}
