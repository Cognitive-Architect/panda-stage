import type { StoryLocation } from '../../domain/models/editorialStoryLocation';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { SavedPerformanceIssueSchema, type SavedPerformanceIssue } from '../../shared/project-api';
import type { RehearsalDeferredBeat } from '../../shared/desktop-automation-rehearsal-api';
import { DirectorDeferredBeats } from './DirectorDeferredBeats';
import { SavedPerformanceComparison } from './SavedPerformanceComparison';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { z } from 'zod';
import { MOTION_PROPERTY_LABELS } from '../../domain/user-motion-presets';
import { frameIndexForTimeMs } from '../../domain/timeline/frame-grid';
import type { DirectorReceipt, DirectorReviewLocation } from '../../shared/desktop-automation-director-api';
import { directorSelectionKey, type DesktopDirectorCommandSchema, type DirectorReverseGroup, type DirectorSelection } from '../../shared/desktop-automation-director-api';
import type { LiveDirectorKeyOccurrence } from '../../shared/rehearsal-editorial-observation';
import { Button } from '../ui';
import { directorReceiptEditKey, directorReceiptScope, type DirectorReceiptChecks, type DirectorReviewEdit } from './directorReceiptChecks';

type Command = z.infer<typeof DesktopDirectorCommandSchema>;
const rootKeyLocation = z.object({ shotId: z.uuid(), layerId: z.uuid(), timeMs: z.int().nonnegative(), track: z.string() });
const rootValueComparison = z.object({ location: rootKeyLocation, path: z.array(z.unknown()),
  current: z.number().nullable(), previouslyAdopted: z.number(), proposed: z.number() });
type RootKeyLocation = z.infer<typeof rootKeyLocation>;
type Selection = DirectorSelection & { label?: string; rootKeys?: RootKeyLocation[]; motionKeys?: RootKeyLocation[]; reviewLocations?: DirectorReviewLocation[] };
type Review = { storyScope?: 'exact-event' | 'same-appearance' | 'source-only' | 'other-appearance'; reviewId: string; status: string; title?: string; shotIds?: string[]; deferredShotIds?: string[];
  styleChoice?: DirectorReceipt['styleChoice']; savedPerformance?: DirectorReceipt['savedPerformance']; revisionOf?: { kind: 'reverse' | 'restore' } };
type Preview = { savedTake?: DirectorReceipt; groups?: (DirectorReverseGroup & { status: string })[]; selections: Selection[]; wouldChange: boolean; conflicts: unknown[]; keptConflicts?: unknown[]; keyConflicts?: unknown[] };
type Edit = DirectorReviewEdit;

type RootNavigation = { options: (key: RootKeyLocation, recorded?: DirectorReviewLocation) => LiveDirectorKeyOccurrence[];
  jump: (key: RootKeyLocation, appearance: LiveDirectorKeyOccurrence, revision: number, recorded?: DirectorReviewLocation) => void };
type Props = { session: Command['session']; revision: number; shotId: string; blocked: boolean;
  storyTarget?: StoryLocation; onClearStoryTarget?: () => void; onResumeStoryDraft?: (draftId: string) => void;
  receiptChecks: DirectorReceiptChecks; rootNavigation?: RootNavigation;
  locateDeferredBeat?: (beat: RehearsalDeferredBeat, revision: number) => void };
type ReviewedPreview = { review: Review; scope: string; result: Preview; action: Edit };

export function DirectorSelectionHistory(props: Props) {
  return <ShotSelectionHistory key={JSON.stringify([directorReceiptScope(props.session, props.shotId), props.storyTarget])} {...props} />;
}

function ShotSelectionHistory({ session, revision, shotId, blocked, receiptChecks, locateDeferredBeat, rootNavigation, storyTarget, onClearStoryTarget, onResumeStoryDraft }: Props) {
  const [tab, setTab] = useState<'adopted' | 'saved' | undefined>(storyTarget ? 'adopted' : undefined);
  const open = Boolean(tab);
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const previewEpoch = useRef(0);
  const [page, setPage] = useState<{ scope: string; reviews: Review[]; nextReviewId?: string; unreadable: number; historyReadUnavailable?: boolean; issues: SavedPerformanceIssue[] }>();
  const [reload, setReload] = useState(0);
  const [cursor, setCursor] = useState<string>();
  const [content, setContent] = useState('');
  const [draftOffset, setDraftOffset] = useState(0);
  const [productionOwner, setProductionOwner] = useState<{ operationId: string; generation?: string }>();
  const [storyContext, setStoryContext] = useState<{ scope: string; data: Record<string, unknown> }>();
  const contextData = z.object({
    projectSave: z.object({ revision: z.int().nonnegative(), dirty: z.boolean(), status: z.enum(['saved', 'unsaved']) }).optional(),
    production: z.object({ total: z.number(), operations: z.array(z.unknown()), historicalStatus: z.unknown().optional() }),
    drafts: z.object({ summaries: z.array(z.object({ id: z.uuid(), label: z.string(), storyScope: z.string().optional(), recordedConflict: z.boolean().optional() })),
      offset: z.number(), total: z.number(), unreadableCount: z.number() }).optional().catch(undefined),
  }).safeParse(storyContext?.data).data;
  const [savedPreview, setPreview] = useState<ReviewedPreview>();
  const receiptScope = directorReceiptScope(session, shotId);
  const unsettled = useSyncExternalStore(receiptChecks.subscribe, () => receiptChecks.get(receiptScope));
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [notice, setNotice] = useState('');
  const refresh = useSyncExternalStore(receiptChecks.subscribe, () => receiptChecks.recordedVersion(receiptScope));
  const projectDirty = useSyncExternalStore(editorProjectStore.subscribePresentation, () => editorProjectStore.getSnapshot()?.dirty);
  const scope = JSON.stringify([shotId, revision, cursor, refresh, tab, reload, content, draftOffset, storyTarget, productionOwner, (tab === 'saved' || !!storyTarget) && projectDirty]);
  const reviews = page?.scope === scope ? page.reviews : [];
  const unreadable = page?.scope === scope ? page.unreadable : 0;
  const historyReadUnavailable = page?.scope === scope && page.historyReadUnavailable;
  const historyIssue = page?.scope === scope && page.issues.find(row => row.shotId === shotId);
  const nextReviewId = page?.scope === scope ? page.nextReviewId : undefined;
  const preview = savedPreview?.scope === scope && reviews.some(row => row.reviewId === savedPreview.review.reviewId)
    ? savedPreview : undefined;

  const selection = preview?.action.kind === 'reverse' ? preview.action.selection : undefined;
  const selected = selection && preview?.result.selections.find(row =>
    directorSelectionKey(row) === directorSelectionKey(selection));
  const selectedRoots = selected?.motionKeys ?? selected?.rootKeys;
  const target = selectedRoots?.length === 1 && rootKeyLocation.safeParse(selectedRoots[0]).data;
  const recorded = target && selected?.reviewLocations?.find(location =>
    location.shotId === target.shotId && location.layerId === target.layerId && location.timeMs === target.timeMs && location.track === target.track);
  const availableOccurrences = target && target.shotId === shotId && rootNavigation
    ? recorded ? rootNavigation.options(target, recorded) : rootNavigation.options(target) : [];
  const [pickedOccurrence, setPickedOccurrence] = useState<{ preview: ReviewedPreview; id: string }>();
  const occurrence = pickedOccurrence && pickedOccurrence.preview === preview
    ? availableOccurrences.find(row => row.clue.occurrenceId === pickedOccurrence.id) : recorded ? availableOccurrences[0] : undefined;
  const keyConflicts = preview?.result.keyConflicts;
  const comparisons = target && target.shotId === shotId && Array.isArray(keyConflicts) && keyConflicts.flatMap(raw => {
    const row = rootValueComparison.safeParse(raw).data;
    const terminal = row?.path.at(-1);
    if (!row || !terminal || typeof terminal !== 'object' || !('field' in terminal) || terminal.field !== 'value' ||
      row.location.shotId !== target.shotId || row.location.layerId !== target.layerId ||
      row.location.timeMs !== target.timeMs || row.location.track !== target.track) return [];
    return [row];
  });
  const comparison = comparisons && comparisons.length === 1 ? comparisons[0] : undefined;
  const property = comparison?.location.track.split('/').at(-1);
  const propertyLabel = property && (Object.hasOwn(MOTION_PROPERTY_LABELS, property)
    ? MOTION_PROPERTY_LABELS[property as keyof typeof MOTION_PROPERTY_LABELS] : property);

  const currentShotGroups = preview?.action.kind === 'reverse' && !preview.action.selection && !preview.action.groups &&
    (preview.result.groups?.length ?? 0) > 1 ? preview.result.groups?.filter(group =>
      group.shotId === shotId && group.kind !== 'shared' && group.kind !== 'sound') ?? [] : [];

  useLayoutEffect(() => {
    previewEpoch.current += 1;
    setPreview(undefined);
  }, [scope]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    void window.pandaStage.desktopAutomation.rehearsal({ name: 'director.review', session, expectedRevision: revision,
      action: storyTarget && tab === 'adopted' && !content.trim() ? { kind: 'story-context', target: storyTarget, draftOffset, afterReviewId: cursor,
          ...(productionOwner && { productionOperationId: productionOwner.operationId, productionGeneration: productionOwner.generation }) }
        : { kind: 'list', limit: 20, afterReviewId: cursor, ...(storyTarget && { storyTarget }),
          ...(content.trim() && { content: content.trim() }), ...(tab === 'saved' && { savedShotId: shotId }) } }).then(result => {
      if (!live) return;
      if (!result.ok) { setPage(undefined); setNotice(result.message); return; }
      if (storyTarget && tab === 'adopted' && !content.trim()) setStoryContext({ scope, data: result.data });
      const data = storyTarget && tab === 'adopted' && !content.trim() ? result.data.reviews as Record<string, unknown> : result.data;
      if (!data || !Array.isArray(data.reviews)) { setPage(undefined); setNotice('暂时读不到采纳记录。'); return; }
      const listed = data.reviews as Review[];
      const rows = listed.filter(row => row.status === 'recorded' && row.shotIds?.includes(shotId));
      const issues = z.array(SavedPerformanceIssueSchema).safeParse(data.historyIssues).data ?? [];
      setPage({ scope, reviews: rows, historyReadUnavailable: data.historyReadUnavailable === true, unreadable: listed.filter(row => row.status === 'unavailable').length,
        issues, nextReviewId: typeof data.nextReviewId === 'string' ? data.nextReviewId : undefined });
    }, () => { if (live) { setPage(undefined); setNotice('暂时读不到采纳记录。'); } });
    return () => { live = false; };
  }, [open, session, revision, shotId, cursor, scope, tab, storyTarget, draftOffset, content, productionOwner]);

  function invalidatePreview() {
    previewEpoch.current += 1;
    setPreview(undefined);
    setPickedOccurrence(undefined);
  }

  function navigate(destination?: string) {
    invalidatePreview();
    setPage(undefined);
    setNotice('');
    setCursor(destination);
  }

  function retrySaved() {
    if (blocked || running.current || receiptChecks.instanceId !== session.instanceId) return;
    running.current = true;
    setPending(true);
    void window.pandaStage.desktopAutomation.rehearsal({ name: 'director.review', session, expectedRevision: revision,
      action: { kind: 'retry-saved', shotId } }).then(result => {
      if (!mounted.current) return;
      if (!result.ok) { setNotice(result.message); return; }
      navigate(); setReload(value => value + 1);
    }, () => { if (mounted.current) setNotice('暂时不能补存动作，请检查磁盘和目录权限后重试。'); }).finally(() => {
      running.current = false;
      if (mounted.current) setPending(false);
    });
  }

  function run(review: Review | undefined, action: Edit, expectedRevision = revision) {
    if (blocked || running.current || receiptChecks.instanceId !== session.instanceId) return;
    const existing = receiptChecks.get(receiptScope);
    if (action.receiptOnly ? (!existing || existing.inFlight || existing.action.operationId !== action.operationId) : existing) return;
    const operation = action.preview ? undefined : {
      action: existing?.action ?? action,
      revision: existing?.revision ?? expectedRevision,
      inFlight: true,
      editKey: directorReceiptEditKey(session, action),
      historyScopes: existing?.historyScopes ?? [...new Set(review?.shotIds ?? [shotId])].map(id => directorReceiptScope(session, id)),
    };
    if (operation && (!operation.action.operationId || !receiptChecks.replace(receiptScope, existing, operation))) {
      setNotice('此项操作尚未核实，请回原镜头补查回执。');
      return;
    }
    running.current = true;
    invalidatePreview();
    const epoch = previewEpoch.current;
    setPending(true);
    setNotice('');
    const settleOperation = (keep: boolean, recorded = false) => {
      if (operation) receiptChecks.replace(receiptScope, operation, keep ? { ...operation, inFlight: false } : undefined, recorded);
    };
    void Promise.resolve().then(() => window.pandaStage.desktopAutomation.rehearsal({
      name: 'director.review', session, expectedRevision, action,
    })).then(result => {
      if (!result.ok) {
        const noReceipt = action.receiptOnly && !result.outcomeUnknown && result.code === 'NOT_FOUND';
        settleOperation(!noReceipt && (Boolean(action.receiptOnly || result.outcomeUnknown) ||
          result.code === 'TIMEOUT' || result.code === 'UNAVAILABLE'));
        if (!mounted.current || (action.preview && previewEpoch.current !== epoch)) return;
        setNotice(noReceipt ? '没有找到本次操作的回执。若仍需处理，请重新预览。' : result.message);
        return;
      }
      const data = result.data;
      settleOperation(data.directorReviewStatus === 'pending', data.directorReviewStatus === 'recorded');
      if (!mounted.current || (action.preview && previewEpoch.current !== epoch)) return;
      if (action.preview) {
        const requestedSelection = action.kind === 'reverse' ? action.selection : undefined;
        const returnedSelection = data.selection as DirectorSelection | undefined;
        const requestedGroups = action.kind === 'reverse' ? action.groups : undefined;
        const returnedGroups = (data.groups as Preview['groups'])?.map(({ shotId, kind }) => ({ shotId, kind }));
        if (review && (!requestedGroups || JSON.stringify(requestedGroups) === JSON.stringify(returnedGroups)) && data.status === 'preview' && data.reviewId === review.reviewId && data.revision === expectedRevision &&
          (returnedSelection && directorSelectionKey(returnedSelection)) === (requestedSelection && directorSelectionKey(requestedSelection))) {
          setPreview({ review, scope, action, result: data as unknown as Preview });
        } else setNotice('预览已过期，请重试。');
      } else {
        if (data.directorReviewStatus === 'pending') {
          setNotice('工程已改。可补记回执，不会重复编辑。');
          return;
        }
        if (data.status === 'conflict') {
          setNotice('正式工程已变动，请重新预览冲突。');
        } else {
          setCursor(undefined);
          setNotice(data.directorReviewStatus === 'unavailable' ? '已编辑，但无法保留恢复记录。'
            : action.receiptOnly ? (data.directorReviewStatus === 'recorded' ? '已找到本次操作的回执。'
              : '本次操作未改动工程，没有生成回执。')
              : review?.savedPerformance ? '已取回旧动作。'
                : action.kind === 'restore' ? '已恢复上次实际撤回的部分。' : '已执行撤回。');
        }
      }
    }, () => {
      settleOperation(true);
      if (!mounted.current || (action.preview && previewEpoch.current !== epoch)) return;
      setNotice(action.preview ? '暂时无法预览。' : '结果待核实，请先补查本次记录。');
    }).finally(() => {
      running.current = false;
      if (mounted.current) setPending(false);
    });
  }

  return <section aria-label="采纳历史" data-saved-history={tab === 'saved' || undefined}>
    <Button variant="secondary" aria-expanded={tab === 'adopted'} onClick={() => {
      navigate(); setTab(tab === 'adopted' ? undefined : 'adopted');
    }}>采纳历史</Button>
    <Button variant="secondary" aria-expanded={tab === 'saved'} onClick={() => {
      navigate(); setTab(tab === 'saved' ? undefined : 'saved');
    }}>已存动作</Button>
    {storyTarget && <div>
      <p>{storyTarget.content} · {storyTarget.shotName} · {storyTarget.takeName ?? '正式镜头'} · 出镜 {storyTarget.outputTimeMs} ms</p>
      <Button variant="secondary" onClick={onClearStoryTarget}>返回镜头历史</Button>
      <p>未绑定同次出镜的旧回执只显示源镜头证据；要处理源镜头请先退出出镜范围。</p>
      {storyContext?.scope === scope && contextData && <>
        <p>当前工程：{contextData.projectSave?.revision === revision
          ? (contextData.projectSave.dirty ? '有未保存修改' : '已保存') : '保存状态未核实'}。</p>
        <p>本会话生产记录 {contextData.production.total} 项（非全部历史）；旧操作需按原操作回执查询，不重复执行。</p>
        {contextData.production.operations.map((operation, index) => {
          const row = z.object({ ok: z.literal(true), data: z.object({
            status: z.string(), operationId: z.uuid(), generation: z.uuid().optional(),
            steps: z.array(z.object({ id: z.string(), status: z.string(), dependency: z.string().optional() })).optional(),
            nextAction: z.object({ name: z.literal('production.status'), operationId: z.uuid(), generation: z.uuid().optional() }).optional(),
            recoveryTarget: z.object({ nextStep: z.string().optional() }).optional(),
          }) }).safeParse(operation).data;
          if (!row) return <p key={index}>生产记录无法核实。</p>;
          const { data } = row;
          const statuses: Record<string, string> = { completed: '已完成', succeeded: '成功', running: '进行中', unknown: '未知，勿重放',
            partial: '部分完成', failed: '失败', blocked: '阻塞', cancelling: '取消中', cancelled: '已取消' };
          const next = data.nextAction;
          return <div key={data.operationId + ':' + (data.generation ?? '')}>
            <p>生产记录 {index + 1} · {statuses[data.status] ?? data.status}
              {data.steps?.length ? ' · ' + data.steps.slice(0, 8).map(step => step.id + '：' + (statuses[step.status] ?? step.status) +
                (step.dependency ? '（前置 ' + step.dependency + '）' : '')).join('；') + (data.steps.length > 8 ? '；其余见原回执' : '') : ''}</p>
            {data.status === 'unknown' && <p>{data.recoveryTarget?.nextStep ? '原操作要求核对回执，确认未知结果；不要重新派发。' : '结果未知，请核对原操作，不要重新派发。'}</p>}
            {next && next.operationId === data.operationId && next.generation === data.generation &&
              <Button variant="secondary" disabled={blocked || pending} onClick={() => {
                setProductionOwner({ operationId: next.operationId, generation: next.generation }); setReload(value => value+1);
              }}>读取原操作状态</Button>}
          </div>;
        })}
        {productionOwner && !contextData.production.operations.length && <p>原操作暂不在本会话；{z.object({ status: z.literal('recorded') }).safeParse(contextData.production.historicalStatus).success
          ? '已读到持久回执，需核对原操作证据。' : '结果未核实，不要重新派发。'}</p>}
        {productionOwner && <Button variant="secondary" onClick={() => setProductionOwner(undefined)}>查看本会话其他生产记录</Button>}
        {contextData.drafts ? <>
          <p>此页本镜留档 {contextData.drafts.summaries.length} 项 · 全工程 {contextData.drafts.total} 项；未读 {contextData.drafts.unreadableCount} 项。</p>
          {contextData.drafts.summaries.map(draft => <div key={draft.id}>
            <span>{draft.label} · {draft.storyScope === 'same-appearance-and-take' ? '同次出镜同版本' : draft.storyScope === 'same-appearance-other-or-unknown-take' ? '同次出镜，旧版或版本未核实' : draft.storyScope === 'other-appearance' ? '其他出镜' : '仅源镜头留档（出镜未核实）'}{draft.recordedConflict && ' · 曾记录手改冲突'}</span>
            {onResumeStoryDraft && <Button variant="secondary" disabled={blocked || pending || draft.storyScope === 'other-appearance'} onClick={() => onResumeStoryDraft(draft.id)}>打开原留档</Button>}
          </div>)}
          {draftOffset > 0 && <Button variant="secondary" onClick={() => setDraftOffset(value => Math.max(0,value-20))}>留档上一页</Button>}
          {draftOffset+20 < contextData.drafts.total && <Button variant="secondary" onClick={() => setDraftOffset(value => value+20)}>留档下一页</Button>}
        </> : <p>留档暂不可读。</p>}
        <p>手改冲突：{preview ? (preview.result.conflicts.length ? '存在冲突' : '本次预演未发现冲突') : '未核对，请预演记录。'}</p>
      </>}
    </div>}
    {open && <>
      <label>按采纳内容查找<input value={content} maxLength={200} onChange={event => {
        navigate(); setContent(event.target.value);
      }} /></label>
      {reviews.map(review => <div className="rehearsal-workbench-row" key={review.reviewId}>
        <span>{review.title}{storyTarget && (' · ' + ({ 'exact-event': '同一事件', 'same-appearance': '同次出镜（事件未核实）', 'source-only': '仅源镜头记录（出镜未核实）', 'other-appearance': '其他出镜记录' }[review.storyScope ?? 'source-only']))}{review.styleChoice && <> · {review.styleChoice.label} · {review.styleChoice.startMs}–{review.styleChoice.endMs} ms
          {review.styleChoice.soundLocation && <> · 已采纳声音位置 {review.styleChoice.soundLocation.startMs}–{review.styleChoice.soundLocation.endMs} ms
            {!!review.styleChoice.soundLocation.anchorVoiceParts?.length && <> · 对白原声 {review.styleChoice.soundLocation.anchorVoiceParts.map(part => part.name + ' ' + part.startMs + '–' + part.endMs + ' ms').join('、')}</>}</>}</>}{review.savedPerformance && <>
          {review.savedPerformance.timeMs !== undefined && ' · 第 ' + frameIndexForTimeMs(review.savedPerformance.timeMs) + ' 帧'}
          {' · ' + new Date(review.savedPerformance.savedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric',
            hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}
        </>}</span>
        {!review.revisionOf && review.deferredShotIds?.includes(shotId) && <DirectorDeferredBeats
          key={scope} session={session} shotId={shotId} reviewId={review.reviewId} revision={revision}
          blocked={blocked || pending || !!unsettled} locate={locateDeferredBeat} />}
        {review.revisionOf?.kind !== 'restore' && <Button variant="secondary" disabled={blocked || pending || !!unsettled || !!storyTarget && review.storyScope !== 'exact-event' && review.storyScope !== 'same-appearance'}
          onClick={() => run(review, { kind: review.revisionOf?.kind === 'reverse' ? 'restore' : 'reverse',
            reviewId: review.reviewId, preview: true })}>{review.savedPerformance ? '查看改前'
              : review.revisionOf?.kind === 'reverse' ? '预览恢复' : '预览撤回'}</Button>}
      </div>)}
      {tab === 'saved' && historyIssue && <>
        {historyIssue.pending > 0 && <div role="status">本镜有 {historyIssue.pending} 条旧动作尚未写入；{projectDirty ? '上次工程保存成功，当前有未保存修改。' : '工程已保存。'}
          <Button variant="secondary" disabled={blocked || pending} onClick={retrySaved}>重试补存动作</Button>
          <p>请在退出软件前检查磁盘和目录权限并补存。</p>
        </div>}
        {historyIssue.omitted > 0 && <p role="status">本镜有 {historyIssue.omitted} 条旧动作超出记录范围，不能补存；可在当前会话使用撤销或从已有旧版本恢复。</p>}
      </>}
      {tab === 'saved' && (unreadable > 0 || historyReadUnavailable) && <div role="status">{historyReadUnavailable ? '暂时无法读取旧动作目录，请检查磁盘和目录权限。' : `本页有 ${unreadable} 条旧动作无法读取，其他记录仍可取回。`}
        <Button variant="secondary" onClick={() => { setNotice(''); setReload(value => value + 1); }}>重新读取</Button>
      </div>}
      {page?.scope === scope && !reviews.length && !unreadable && !historyReadUnavailable && !historyIssue && <p>本页没有此镜头的记录。</p>}
      {tab === 'saved' && !page && notice && <Button variant="secondary" onClick={() => { setNotice(''); setReload(value => value + 1); }}>重新读取</Button>}
      {cursor && <Button variant="secondary" onClick={() => navigate()}>首页</Button>}
      {nextReviewId && <Button variant="secondary" onClick={() => navigate(nextReviewId)}>下一页</Button>}
      {preview && !unsettled && <div>
        <p>{preview.review.title || '当前采纳记录'}</p>
        {preview.review.savedPerformance && !blocked && preview.result.wouldChange && !preview.result.conflicts.length &&
          <SavedPerformanceComparison key={preview.review.reviewId} receipt={preview.result.savedTake}
            instanceId={session.instanceId} shotId={shotId} revision={revision} reviewId={preview.review.reviewId}
            pending={pending} action={preview.action} onConfirm={() =>
              run(preview.review, { ...preview.action, preview: false, operationId: crypto.randomUUID() })} />}
        {preview.review.savedPerformance && !preview.result.wouldChange && !preview.result.conflicts.length &&
          <p>已经是改前的动作。</p>}
        {preview.action.kind === 'reverse' && !preview.action.groups && preview.result.groups?.some(group =>
          group.shotId === shotId && group.kind === 'sound' && group.status === 'available') &&
          <Button variant="secondary" disabled={blocked || pending} onClick={() => run(preview.review, {
            kind: 'reverse', reviewId: preview.review.reviewId, preview: true, groups: [{ shotId, kind: 'sound' }],
          })}>只预览恢复声音（保留独立动作）</Button>}
        {currentShotGroups.some(group => group.status === 'available') &&
          <Button variant="secondary" disabled={blocked || pending} onClick={() => run(preview.review, {
            kind: 'reverse', reviewId: preview.review.reviewId, preview: true,
            groups: currentShotGroups.filter(group => group.status === 'available').map(({ shotId, kind }) => ({ shotId, kind })),
          })}>只预览撤回本镜</Button>}
        {preview.action.kind === 'reverse' && preview.result.selections.length > 0 && <div className="rehearsal-workbench-row">
          <label>选择要撤回的项 <select value={preview.action.selection ? directorSelectionKey(preview.action.selection) : ''}
          disabled={blocked || pending} onChange={event => {
            const selected = preview.result.selections.find(source => directorSelectionKey(source) === event.target.value);
            const selection = selected && { candidateId: selected.candidateId, candidateVersion: selected.candidateVersion,
              ...(selected.selectionId && { selectionId: selected.selectionId }) };
            run(preview.review, { kind: 'reverse', reviewId: preview.review.reviewId, preview: true, selection });
          }}>
            <option value="">选择一项</option>
            {preview.result.selections.map((source, index) => <option key={directorSelectionKey(source)}
              value={directorSelectionKey(source)}>{index + 1}. {source.label || '采纳项'} · v{source.candidateVersion}</option>)}
          </select></label>
        </div>}
        {target && availableOccurrences.length > 0 && <div className="rehearsal-workbench-row">
          <label>在当前剪辑定位关键帧 <select value={occurrence?.clue.occurrenceId ?? ''} disabled={blocked || pending}
            onChange={event => setPickedOccurrence({ preview, id: event.target.value })}>
            <option value="">明确选择一次出镜</option>
            {availableOccurrences.map(row => <option key={row.clue.occurrenceId} value={row.clue.occurrenceId}>{row.label}</option>)}
          </select></label>
          <Button variant="secondary" disabled={!occurrence || blocked || pending} onClick={() => {
            if (!occurrence) return;
            if (recorded) rootNavigation?.jump(target, occurrence, revision, recorded);
            else rootNavigation?.jump(target, occurrence, revision);
          }}>在选中出镜暂停</Button>
          {occurrence?.entries?.map(entry => <Button key={entry.kind + ':' + (entry.source?.id ?? '')}
            variant="secondary" disabled={blocked || pending} onClick={() => {
              const appearance = entry.source ? { ...occurrence, clue: { ...occurrence.clue, source: entry.source } } : occurrence;
              if (recorded) rootNavigation?.jump(target, appearance, revision, recorded);
              else rootNavigation?.jump(target, appearance, revision);
            }}>{({ plot: '剧情', event: '事件（同期上下文）', character: '角色', frame: '单帧' })[entry.kind]} · {entry.label}</Button>)}
          <p>{recorded ? `采纳时明确选择的出镜 · 原 F${recorded.frame}；定位当前同次出镜。事件仅为同层同期上下文，不代表动作来源。`
            : '原采纳出镜未记录。只定位当前剪辑，不推断当时在哪次出镜采纳。事件仅为同层同期上下文，不代表动作来源。'}</p>
        </div>}
        {target && recorded && !availableOccurrences.length && <p>原采纳出镜或关键帧已不存在；不跳到其他出镜。</p>}
        {preview.result.conflicts.length > 0 && <p>有 {preview.result.conflicts.length} 处后来编辑与记录冲突，默认不写入。</p>}
        {comparison && propertyLabel && <section aria-label="单帧冲突对照">
          <p>{propertyLabel} · {comparison.location.timeMs} ms</p>
          <dl>
            <dt>现在</dt><dd>{comparison.current ?? '关键帧已不存在'}</dd>
            <dt>当时采纳</dt><dd>{comparison.previouslyAdopted}</dd>
            <dt>拟恢复</dt><dd>{comparison.proposed}</dd>
          </dl>
          <Button variant="secondary" disabled={blocked || pending} onClick={() => {
            invalidatePreview();
            setNotice('保留当前关键帧，未写入。');
          }}>保留当前值</Button>
        </section>}
        {!!preview.result.keptConflicts?.length && <p>保留 {preview.result.keptConflicts.length} 处冲突及必要关联，其他可撤回项单独写入。</p>}
        {preview.action.kind === 'reverse' && (preview.action.selection || preview.review.styleChoice) && preview.result.conflicts.length > 0 &&
          <Button variant="secondary" disabled={blocked || pending} onClick={() =>
            preview.action.kind === 'reverse' && run(preview.review, { ...preview.action, preserveConflicts: true })}>预演保留冲突</Button>}
        {!preview.review.savedPerformance && preview.result.wouldChange && !preview.result.conflicts.length &&
          (preview.action.kind === 'restore' || preview.action.groups || (preview.result.selections.length === 0 && !currentShotGroups.length) || preview.action.selection || preview.review.styleChoice) &&
          <Button variant="secondary" disabled={blocked || pending} onClick={() =>
            run(preview.review, { ...preview.action, preview: false, operationId: crypto.randomUUID() })}>
            {preview.action.kind === 'restore' ? '确认恢复' : '确认撤回'}
          </Button>}
      </div>}
      {unsettled && <Button variant="secondary" disabled={blocked || pending || unsettled.inFlight}
        onClick={() => run(undefined, { ...unsettled.action, receiptOnly: true }, unsettled.revision)}>补查本次回执</Button>}
      {notice && <p role="status">{notice}</p>}
    </>}
  </section>;
}
