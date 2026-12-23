import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { DesktopProductionFeedbackDraftSchema } from '../../shared/desktop-automation-api';
import { FeedbackDraftFieldsSchema, FeedbackDraftSchema, FeedbackPublicationSchema, FeedbackPublicationReviewSchema, type FeedbackPublication, type FeedbackPublicationReview, feedbackCauseLabels, feedbackOutcomeLabels, type FeedbackDraft } from '../../shared/production-feedback-draft';
import { Button } from '../ui';

const empty: FeedbackDraft['fields'] = {
  expected: '', observed: '', workaround: '', remaining: '', cause: 'unknown', outcome: 'unverified',
};
const fields = [
  ['expected', '希望怎么做', 500], ['observed', '实际发生了什么', 800],
  ['workaround', '这次如何绕开', 800], ['remaining', '下次还要核什么', 800], ['impact', '影响（可选）', 800], ['verification', '验法（可选）', 800],
] as const;

export type FeedbackDraftState = 'clean' | 'dirty' | 'busy';

export function ProductionFeedbackDraft({ projectId, instanceId, operationId, generation, onEditingChange }: {
  projectId: string; instanceId: number; operationId: string; generation?: string; onEditingChange: (state: FeedbackDraftState) => void;
}) {
  const [draft, setDraft] = useState<FeedbackDraft['fields']>(empty);
  const [saved, setSaved] = useState<FeedbackDraft['fields']>(empty);
  const [dirty, setDirty] = useState(false);
  const [version, setVersion] = useState(0);
  const [source, setSource] = useState<FeedbackDraft['source']>();
  const [preview, setPreview] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const epoch = useRef(0);
  useEffect(() => () => { epoch.current++; onEditingChange('clean'); }, [onEditingChange]);
  useEffect(() => { onEditingChange(busy ? 'busy' : dirty ? 'dirty' : 'clean'); }, [dirty, busy, onEditingChange]);
  const selectable = z.uuid().safeParse(operationId).success && (!generation || z.uuid().safeParse(generation).success);
  function update(change: Partial<FeedbackDraft['fields']>) {
    setDraft(previous => ({ ...previous, ...change }));
    setDirty(true);
    setPreview('');
  }

  async function request(kind: 'open' | 'save') {
    if (busy || !selectable || (kind === 'open' && dirty)) return;
    const id = ++epoch.current;
    setBusy(true);
    setError('');
    setPreview('');
    try {
      const bridge = window.pandaStage.desktopAutomation;
      const scope = await bridge.rehearsal({ name: 'query', target: { kind: 'project' } });
      if (!scope.ok) throw new Error(scope.message);
      const command = DesktopProductionFeedbackDraftSchema.parse({
        name: 'production.feedback-draft', session: scope.data.session, operationId, generation,
        action: kind === 'save' ? { kind, expectedVersion: version, fields: FeedbackDraftFieldsSchema.parse(draft) } : { kind },
      });
      if (id !== epoch.current) return;
      if (command.session.projectId !== projectId || command.session.instanceId !== instanceId) throw new Error('工程已切换，请重新打开场记。');
      const result = await bridge.rehearsal(command);
      if (!result.ok) throw new Error(result.message);
      const retained = FeedbackDraftSchema.parse(result.data.draft);
      if (id === epoch.current && retained.operationId === operationId && retained.generation === generation && retained.projectId === projectId) {
        setDraft(retained.fields);
        setSaved(retained.fields);
        setDirty(false);
        setVersion(retained.version);
        setSource(retained.source);
        setPreview(z.string().parse(result.data.preview));
      }
    } catch (issue) {
      if (id === epoch.current) setError(issue instanceof z.ZodError ? '请核对回执编号和私稿内容。' :
        issue instanceof Error ? issue.message : '无法读取或保存私稿。');
    } finally {
      if (id === epoch.current) setBusy(false);
    }
  }

  return <details>
    <summary>回访私稿</summary>
    <p>沿用上面的「这次操作编号」，仅保存到本机，不发布工单。预览不包含私稿原文。</p>
    <Button variant="secondary" disabled={busy || dirty || !selectable} onClick={() => void request('open')}>打开已存私稿</Button>
    <fieldset disabled={!selectable || busy}>
      <legend>记录一次绕路与下次验法</legend>
      {fields.map(([key, label, maxLength]) => <label key={key}>{label}
        <textarea value={draft[key] ?? ''} maxLength={maxLength} onChange={event => update({ [key]: event.target.value })} /></label>)}
      <label>归因<select value={draft.cause} onChange={event => update({ cause: FeedbackDraftFieldsSchema.shape.cause.parse(event.target.value) })}>
        {Object.entries(feedbackCauseLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>回访结果<select value={draft.outcome} onChange={event => update({ outcome: FeedbackDraftFieldsSchema.shape.outcome.parse(event.target.value) })}>
        {Object.entries(feedbackOutcomeLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>原工单编号（可选）<input type="number" min={1} max={10_000_000} value={draft.issueNumber ?? ''}
        onChange={event => update({ issueNumber: event.target.value === '' ? undefined : Number(event.target.value) })} /></label>
      {draft.issueNumber !== undefined && <label>原工单库（回写必填）<input value={draft.issueRepository ?? ''}
        onChange={event => update({ issueRepository: event.target.value.trim() || undefined })} placeholder="owner/repository" /></label>}
      {draft.cause !== 'creative-choice' && <>
        {([['repeatCount', '发生次数', 1, 10_000], ['activeMinutes', '主动耗时（分钟）', 0, 30_000],
          ['errorCostMinutes', '出错代价（分钟，自报）', 0, 30_000], ['potentialSavedMinutes', '潜在节省（分钟，估计）', 0, 30_000]] as const).map(([key, label, min, max]) =>
          <label key={key}>{label}（可留空）<input type="number" min={min} max={max} value={draft[key] ?? ''}
            onChange={event => update({ [key]: event.target.value === '' ? undefined : Number(event.target.value) })} /></label>)}
        <label>已知命令入口（可留空）<input value={draft.availableEntry ?? ''} maxLength={100}
          onChange={event => update({ availableEntry: event.target.value.trim() || undefined })} /></label>
      </>}
      <Button variant="secondary" disabled={!FeedbackDraftFieldsSchema.safeParse(draft).success} onClick={() => void request('save')}>保存本机私稿</Button>
    </fieldset>
    {dirty && <Button variant="secondary" disabled={busy} onClick={() => { setDraft(saved); setDirty(false); setError(''); }}>放弃未保存的改动</Button>}
    {error && <p role="alert">{error}</p>}
    {source && <p>来源：Panda Stage {source.appVersion} · 提交修订 {source.submittedRevision} · 成功单元 {source.succeededUnitCount}/{source.unitCount}</p>}
    {preview && <><p>已保存 v{version} · 脱敏预览（未发布）</p><pre>{preview}</pre></>}
    {source && !dirty && <PublicationControls key={version + ':' + operationId + ':' + generation}
      projectId={projectId} instanceId={instanceId} operationId={operationId} generation={generation}
      version={version} issueNumber={draft.issueNumber} issueRepository={draft.issueRepository} busy={busy} setBusy={setBusy} />}
  </details>;
}

function PublicationControls({ projectId, instanceId, operationId, generation, version, issueNumber, issueRepository, busy, setBusy }: {
  projectId: string; instanceId: number; operationId: string; generation?: string; version: number; issueNumber?: number; issueRepository?: string;
  busy: boolean; setBusy: (value: boolean) => void;
}) {
  const [mode, setMode] = useState<FeedbackPublication['mode']>('publish');
  const [destination, setDestination] = useState('');
  const [target, setTarget] = useState(issueNumber ?? 0);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [review, setReview] = useState<FeedbackPublicationReview>();
  const [message, setMessage] = useState('');
  const [completed, setCompleted] = useState(false);
  const proposal = FeedbackPublicationSchema.safeParse({ mode, destination: mode === 'writeback' ? issueRepository : destination, body,
    ...(mode === 'publish' ? { title } : { issueNumber: mode === 'writeback' ? issueNumber : target }) });
  async function action(kind: 'review-publication' | 'authorize-publication' | 'cancel-publication') {
    if (busy || (kind === 'review-publication' ? !proposal.success : !review?.reviewId)) return;
    setBusy(true); setMessage('');
    try {
      const bridge = window.pandaStage.desktopAutomation;
      const current = await bridge.rehearsal({ name: 'query', target: { kind: 'project' } });
      if (!current.ok) throw Error(current.message);
      const command = DesktopProductionFeedbackDraftSchema.parse({ name: 'production.feedback-draft',
        session: current.data.session, operationId, generation,
        action: kind === 'review-publication' ? { kind, expectedVersion: version, proposal: proposal.data }
          : kind === 'authorize-publication' ? { kind, reviewId: review?.reviewId, proposal: review?.proposal, approved: true }
          : { kind, reviewId: review?.reviewId },
      });
      if (command.session.projectId !== projectId || command.session.instanceId !== instanceId) throw Error('工程已切换。');
      const result = await bridge.rehearsal(command);
      if (!result.ok) throw Error(result.message);
      if (kind === 'review-publication') setReview(FeedbackPublicationReviewSchema.parse(result.data));
      else if (kind === 'cancel-publication') { setReview(undefined); setMessage('已取消，未发送。'); }
      else {
        const receipt = z.strictObject({ destination: z.string(), issueNumber: z.int(), mode: z.string() }).parse(result.data.result);
        setCompleted(true); setMessage('受控替身回执：' + receipt.destination + ' #' + receipt.issueNumber);
      }
    } catch (error) { setMessage(error instanceof Error ? error.message : '无法核对公开操作。'); }
    finally { setBusy(false); }
  }
  // No private prose is prefilled. The form is a separate, intentionally
  // edited outward statement, not an automatic redaction guarantee.
  return <details><summary>准备公开反馈（单独授权）</summary>
    <p>只在受控工单接口可用时发送。请手动撰写拟公开内容，并剔除路径、隐私和无关细节。</p>
    <fieldset disabled={busy || !!review?.reviewId && !completed}>
      <label>方式<select value={mode} onChange={event => { setMode(event.target.value as FeedbackPublication['mode']); setReview(undefined); setCompleted(false); }}>
        <option value="publish">新发愿望</option><option value="append">追加已有愿望</option>
        <option value="writeback" disabled={!issueNumber || !issueRepository}>回写原工单验收</option>
      </select></label>
      <label>目标工单库<input disabled={mode === 'writeback'} value={mode === 'writeback' ? issueRepository ?? '' : destination} onChange={event => { setDestination(event.target.value); setReview(undefined); setCompleted(false); }} placeholder="owner/repository" /></label>
      {mode === 'publish' ? <label>标题<input value={title} maxLength={160} onChange={event => { setTitle(event.target.value); setReview(undefined); setCompleted(false); }} /></label>
        : mode === 'append' ? <label>追加工单编号<input type="number" min={1} value={target || ''} onChange={event => { setTarget(Number(event.target.value)); setReview(undefined); setCompleted(false); }} /></label>
        : <p>原工单 #{issueNumber}</p>}
      <label>逐字公开正文<textarea value={body} maxLength={4000} onChange={event => { setBody(event.target.value); setReview(undefined); setCompleted(false); }}
        placeholder="问题、影响、验法（仅拟公开信息）" /></label>
      <Button variant="secondary" disabled={!proposal.success} onClick={() => void action('review-publication')}>查重并核对拟公开正文</Button>
    </fieldset>
    {review && <>
      <p>目标：{review.proposal.destination}{review.proposal.mode !== 'publish' && ' #' + review.proposal.issueNumber}</p>
      {review.proposal.mode === 'publish' && <p>{review.proposal.title}</p>}
      <pre>{review.proposal.body}</pre>
      {!review.available ? <p>当前没有可用的受控工单接口，正文未发送。</p>
        : review.duplicates.length ? <ul>{review.duplicates.map(item => <li key={item.issueNumber}>#{item.issueNumber} {item.title}{item.sameText && ' · 相同正文'}</li>)}</ul>
        : <p>没有查到重复愿望。</p>}
      {review.blocked && review.available && <p>发现重复，请改选现有工单或修改正文。</p>}
      {!!review.reviewId && !completed && <><Button disabled={busy} variant="secondary" onClick={() => void action('cancel-publication')}>取消公开预览</Button>
        <Button disabled={busy} onClick={() => void action('authorize-publication')}>授权发送所示正文</Button></>}
    </>}
    {message && <p role="status">{message}</p>}
  </details>;
}
