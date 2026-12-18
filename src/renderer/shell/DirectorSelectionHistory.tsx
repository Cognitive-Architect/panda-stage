import { useEffect, useState } from 'react';
import type { z } from 'zod';
import type { DesktopDirectorCommandSchema, DirectorSelection } from '../../shared/desktop-automation-director-api';
import { Button } from '../ui';

type Command = z.infer<typeof DesktopDirectorCommandSchema>;
type Selection = DirectorSelection & { label?: string };
type Review = { reviewId: string; status: string; title?: string; shotIds?: string[]; revisionOf?: { kind: 'reverse' | 'restore' } };
type Preview = { selections: Selection[]; wouldChange: boolean; conflicts: unknown[]; keptConflicts?: unknown[] };
type Edit = Extract<Command['action'], { kind: 'reverse' | 'restore' }>;

export function DirectorSelectionHistory({ session, revision, shotId, blocked }: {
  session: Command['session']; revision: number; shotId: string; blocked: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [reviews, setReviews] = useState<Review[]>([]);
  const [nextReviewId, setNextReviewId] = useState<string>();
  const [cursor, setCursor] = useState<string>();
  const [preview, setPreview] = useState<{ review: Review; revision: number; result: Preview; action: Edit }>();
  const [unsettled, setUnsettled] = useState<Edit>();
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (!open) return;
    let live = true;
    void window.pandaStage.desktopAutomation.rehearsal({ name: 'director.review', session, expectedRevision: revision,
      action: { kind: 'list', limit: 20, afterReviewId: cursor } }).then(result => {
      if (!live) return;
      if (!result.ok) { setNotice(result.message); return; }
      const rows = (result.data.reviews as Review[]).filter(row => row.status === 'recorded' && row.shotIds?.includes(shotId));
      setReviews(rows);
      setNextReviewId(typeof result.data.nextReviewId === 'string' ? result.data.nextReviewId : undefined);
    }, () => { if (live) setNotice('暂时读不到采纳记录。'); });
    return () => { live = false; };
  }, [open, session, revision, shotId, cursor, refresh]);

  function run(review: Review, action: Edit) {
    if (blocked || pending) return;
    setPending(true);
    setNotice('');
    void window.pandaStage.desktopAutomation.rehearsal({ name: 'director.review', session, expectedRevision: revision, action }).then(result => {
      if (!result.ok) {
        if (!action.preview && (result.outcomeUnknown || result.code === 'TIMEOUT' || result.code === 'UNAVAILABLE')) {
          setUnsettled(action);
        }
        setNotice(result.message);
        return;
      }
      const data = result.data;
      if (action.preview) {
        setPreview({ review, revision, action, result: data as unknown as Preview });
      } else {
        if (data.directorReviewStatus === 'pending') {
          setUnsettled(action);
          setNotice('工程已改。可补记回执，不会重复编辑。');
          return;
        }
        setUnsettled(undefined);
        if (data.status === 'conflict') {
          setNotice('正式工程已变动，请重新预览冲突。');
        } else {
          setPreview(undefined);
          setCursor(undefined);
          setRefresh(value => value + 1);
          setNotice(data.directorReviewStatus === 'unavailable' ? '已编辑，但无法保留恢复记录。'
            : action.kind === 'restore' ? '已恢复上次实际撤回的部分。' : '已执行撤回。');
        }
      }
    }, () => {
      if (!action.preview) setUnsettled(action);
      setNotice(action.preview ? '暂时无法预览。' : '结果待核实，请先补查本次记录。');
    }).finally(() => setPending(false));
  }

  return <section aria-label="采纳历史">
    <Button variant="secondary" aria-expanded={open} onClick={() => setOpen(value => !value)}>采纳历史</Button>
    {open && <>
      {reviews.map(review => <div className="rehearsal-workbench-row" key={review.reviewId}>
        <span>{review.title}</span>
        {review.revisionOf?.kind !== 'restore' && <Button variant="secondary" disabled={blocked || pending || !!unsettled}
          onClick={() => run(review, { kind: review.revisionOf?.kind === 'reverse' ? 'restore' : 'reverse',
            reviewId: review.reviewId, preview: true })}>{review.revisionOf?.kind === 'reverse' ? '预览恢复' : '预览撤回'}</Button>}
      </div>)}
      {!reviews.length && <p>本页没有此镜头的记录。</p>}
      {cursor && <Button variant="secondary" onClick={() => setCursor(undefined)}>首页</Button>}
      {nextReviewId && <Button variant="secondary" onClick={() => setCursor(nextReviewId)}>下一页</Button>}
      {preview?.revision === revision && !unsettled && <div>
        {preview.action.kind === 'reverse' && preview.result.selections.length > 0 && <div className="rehearsal-workbench-row">
          <label>选择版本 <select value={preview.action.selection
            ? `${preview.action.selection.candidateId}:${preview.action.selection.candidateVersion}` : ''}
          disabled={blocked || pending} onChange={event => {
            const selected = preview.result.selections.find(source => `${source.candidateId}:${source.candidateVersion}` === event.target.value);
            const selection = selected && { candidateId: selected.candidateId, candidateVersion: selected.candidateVersion };
            run(preview.review, { kind: 'reverse', reviewId: preview.review.reviewId, preview: true, selection });
          }}>
            <option value="">选择一版</option>
            {preview.result.selections.map((source, index) => <option key={`${source.candidateId}:${source.candidateVersion}`}
              value={`${source.candidateId}:${source.candidateVersion}`}>{source.label || `选择 ${index + 1}`} · v{source.candidateVersion}</option>)}
          </select></label>
        </div>}
        {preview.result.conflicts.length > 0 && <p>有 {preview.result.conflicts.length} 处后来编辑与记录冲突，默认不写入。</p>}
        {!!preview.result.keptConflicts?.length && <p>保留 {preview.result.keptConflicts.length} 处冲突，其他可撤回项单独写入。</p>}
        {preview.action.kind === 'reverse' && preview.action.selection && preview.result.conflicts.length > 0 &&
          <Button variant="secondary" disabled={blocked || pending} onClick={() =>
            preview.action.kind === 'reverse' && run(preview.review, { ...preview.action, preserveConflicts: true })}>预演保留冲突</Button>}
        {preview.result.wouldChange && !preview.result.conflicts.length &&
          (preview.action.kind === 'restore' || preview.result.selections.length === 0 || preview.action.selection) &&
          <Button variant="secondary" disabled={blocked || pending} onClick={() =>
            run(preview.review, { ...preview.action, preview: false, operationId: crypto.randomUUID() })}>
            {preview.action.kind === 'restore' ? '确认恢复' : '确认撤回'}
          </Button>}
      </div>}
      {unsettled && <Button variant="secondary" disabled={blocked || pending}
        onClick={() => run({ reviewId: unsettled.reviewId, status: 'recorded' }, unsettled)}>补查本次回执</Button>}
      {notice && <p role="status">{notice}</p>}
    </>}
  </section>;
}
