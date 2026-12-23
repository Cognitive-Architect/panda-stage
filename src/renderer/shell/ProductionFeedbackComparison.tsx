import { ProductionFeedbackDraft, type FeedbackDraftState } from './ProductionFeedbackDraft';
import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { DesktopProductionComparisonWorkbenchSchema, DesktopProductionFeedbackDraftSchema } from '../../shared/desktop-automation-api';
import { ProductionFeedbackNotesSchema } from '../../shared/production-feedback-comparison';
import { Button } from '../ui';
import { FeedbackDraftRankingSchema, feedbackCauseLabels, type FeedbackDraftRanking } from '../../shared/production-feedback-draft';

const timing = z.number().nullable();
const run = z.object({
  status: z.string(),
  formal: z.object({ reportedUnitCount: timing, copyReceiptObservedMs: timing,
    audioExportReceiptObservedMs: timing, verifiedMediaCount: z.number(),
    exports: z.array(z.object({ renderedFrames: z.number().optional(), encoderInputFrames: z.number().optional(),
      encodedReuseFrames: z.number().optional() })) }),
  reported: z.object({ firstContinuousLookMs: timing, manualMs: timing, waitElapsedMs: timing,
    externalRoundTrips: timing, visibleTokens: timing, directorNotes: z.string().nullable(),
    cost: z.object({ amount: z.number(), currency: z.string(), basis: z.enum(['estimate', 'recorded']) }).nullable() }),
});
const comparison = z.object({ earlier: run, current: run,
  steps: z.object({ onlyInEarlier: z.array(z.string()), onlyInCurrent: z.array(z.string()) }).nullable() });
type Run = z.infer<typeof run>;
const time = (value: number | null) => value === null ? '未知' : `${(value / 1000).toFixed(2)} 秒`;
const value = (input: number | null) => input ?? '未知';

function Summary({ title, row }: { title: string; row: Run }) {
  const { formal, reported } = row;
  const statusLabels: Record<string, string> = { completed: '完成', running: '进行中', cancelling: '停止中',
    unknown: '结果未知', failed: '未完成', partial: '部分完成', cancelled: '已取消' };
  return <section aria-label={title}>
    <h4>{title} · {statusLabels[row.status] ?? '状态未知'}</h4>
    <dl>
      <dt>正式单元</dt><dd>{value(formal.reportedUnitCount)}</dd>
      <dt>提交后收到工程副本回执</dt><dd>{time(formal.copyReceiptObservedMs)}</dd>
      <dt>提交后收到有音轨交付回执</dt><dd>{time(formal.audioExportReceiptObservedMs)}</dd>
      <dt>经媒体探测的产物</dt><dd>{formal.verifiedMediaCount}</dd>
      <dt>首次连续看片（补记）</dt><dd>{time(reported.firstContinuousLookMs)}</dd>
      <dt>人工／等待（补记）</dt><dd>{time(reported.manualMs)}／{time(reported.waitElapsedMs)}</dd>
      <dt>外部往返／可见 Token（补记）</dt><dd>{value(reported.externalRoundTrips)}／{value(reported.visibleTokens)}</dd>
      <dt>费用（补记）</dt><dd>{reported.cost ? `${reported.cost.amount} ${reported.cost.currency} · ${reported.cost.basis === 'estimate' ? '估算' : '有记录'}` : '未知'}</dd>
      <dt>导演意见（补记）</dt><dd>{reported.directorNotes ?? '未知'}</dd>
    </dl>
    {!!formal.exports.length && <ul aria-label="导出计数">{formal.exports.map((row, index) =>
      <li key={index}>第 {index + 1} 项：重绘 {value(row.renderedFrames ?? null)}，送编 {value(row.encoderInputFrames ?? null)}，复用 {value(row.encodedReuseFrames ?? null)}</li>,
    )}</ul>}
  </section>;
}

const noteFields = [
  ['firstLook', '首次连续看片（秒）'], ['manual', '人工用时（秒）'], ['waiting', '等待区间（秒）'],
  ['trips', '外部往返次数'], ['tokens', '可见 Token'], ['amount', '费用金额'], ['currency', '费用币种（如 CNY）'],
  ['director', '导演意见'],
] as const;
type Field = (typeof noteFields)[number][0] | 'basis';
type NotesDraft = Partial<Record<Field, string>>;

function readNotes(draft: NotesDraft, title: string) {
  function invalid(message: string): never { throw new Error(title + '：' + message); }
  const number = (field: Field, seconds = false) => {
    const raw = draft[field]?.trim();
    if (!raw) return undefined;
    const decimal = seconds || field === 'amount';
    if (!(decimal ? /^\d+(?:\.\d+)?$/u : /^\d+$/u).test(raw)) invalid('时间、次数与金额必须是非负数字。');
    return seconds ? Math.round(Number(raw) * 1000) : Number(raw);
  };
  const waiting = draft.waiting?.split(/[;；\n]/u).filter(row => row.trim()).map(row => {
    const match = /^\s*(\d+(?:\.\d+)?)\s*[-–—]\s*(\d+(?:\.\d+)?)\s*$/u.exec(row);
    if (!match) return invalid('等待按接到请求起的秒数填写，例如 2–6；10–12。');
    return { startMs: Math.round(Number(match[1]) * 1000), endMs: Math.round(Number(match[2]) * 1000) };
  });
  const amount = number('amount'), currency = draft.currency?.trim().toUpperCase();
  if ((amount === undefined) !== !currency) invalid('费用须同时填写金额和币种。');
  const notes = {
    firstContinuousLookMs: number('firstLook', true), manualMs: number('manual', true),
    waiting: waiting?.length ? waiting : undefined,
    externalRoundTrips: number('trips'), visibleTokens: number('tokens'),
    ...(amount !== undefined ? { cost: { amount, currency, basis: draft.basis || 'estimate' } } : {}),
    directorNotes: draft.director?.trim() || undefined,
  };
  const present = Object.fromEntries(Object.entries(notes).filter(([, value]) => value !== undefined));
  if (!Object.keys(present).length) return undefined;
  const parsed = ProductionFeedbackNotesSchema.safeParse(present);
  if (parsed.success) return parsed.data;
  const { path, code } = parsed.error.issues[0]!;
  if (path[0] === 'waiting')
    return invalid(code === 'custom' ? '等待结束时间须晚于起点。' : '请缩短超出范围的等待时间或减少区间。');
  if (path[0] === 'cost')
    return invalid(path[1] === 'currency' ? '费用币种须为三个字母，例如 CNY。' : '请检查费用金额是否超出范围。');
  return invalid('请检查补记时间、次数或意见长度是否超出范围。');
}

function NoteInputs({ title, notes, disabled, change }: {
  title: string; notes: NotesDraft; disabled: boolean; change: (field: Field, value: string) => void;
}) {
  return <fieldset disabled={disabled}><legend>{title}</legend>
    {noteFields.map(([name, label]) => <label key={name}>{label}
      <input value={notes[name] ?? ''} maxLength={name === 'director' ? 500 : name === 'waiting' ? 1200 : 24}
        placeholder={name === 'waiting' ? '2–6；10–12' : undefined}
        inputMode={name === 'manual' || name === 'firstLook' || name === 'amount' ? 'decimal' :
          name === 'trips' || name === 'tokens' ? 'numeric' : undefined}
        onChange={event => change(name, event.target.value)} /></label>)}
    {notes.amount?.trim() && <label>费用依据<select value={notes.basis ?? 'estimate'}
      onChange={event => change('basis', event.target.value)}>
      <option value="estimate">估算</option><option value="recorded">有记录</option>
    </select></label>}
  </fieldset>;
}

export function ProductionFeedbackComparison({ projectId, instanceId, onDraftState }: {
  projectId: string; instanceId: number; onDraftState?: (state: FeedbackDraftState) => void;
}) {
  const [earlier, setEarlier] = useState('');
  const [current, setCurrent] = useState('');
  const [generation, setGeneration] = useState('');
  const [earlierNotes, setEarlierNotes] = useState<NotesDraft>({});
  const [currentNotes, setCurrentNotes] = useState<NotesDraft>({});
  const [result, setResult] = useState<z.infer<typeof comparison>>();
  const [ranking, setRanking] = useState<FeedbackDraftRanking>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [draftEditing, setDraftEditing] = useState(false);
  const rankEpoch = useRef(0);
  const reportDraftState = useCallback((state: FeedbackDraftState) => {
    setDraftEditing(state !== 'clean');
    if (state !== 'clean') { rankEpoch.current++; setRanking(undefined); }
    onDraftState?.(state);
  }, [onDraftState]);
  const epoch = useRef(0);
  useEffect(() => () => { epoch.current++; }, []);
  const selectable = [earlier, current].every(id => z.uuid().safeParse(id.trim()).success) &&
    earlier.trim() !== current.trim() && (!generation.trim() || z.uuid().safeParse(generation.trim()).success);

  function reset() { setResult(undefined); setRanking(undefined); setError(''); }
  async function lookup() {
    if (busy || !selectable) return;
    const request = ++epoch.current;
    setBusy(true);
    reset();
    try {
      const left = readNotes(earlierNotes, '上次补记'), right = readNotes(currentNotes, '这次补记');
      const bridge = window.pandaStage.desktopAutomation;
      const scope = await bridge.rehearsal({ name: 'query', target: { kind: 'project' } });
      if (!scope.ok) throw new Error(scope.message);
      const command = DesktopProductionComparisonWorkbenchSchema.parse({
        name: 'production.status', view: 'feedback', operationId: current.trim(), session: scope.data.session,
        ...(generation.trim() && { generation: generation.trim() }),
        compare: { operationId: earlier.trim(), ...(left ? { earlierNotes: left } : {}), ...(right ? { currentNotes: right } : {}) },
      });
      if (request !== epoch.current) return;
      if (projectId !== command.session.projectId || instanceId !== command.session.instanceId) throw new Error('工程已切换，请重新打开场记。');
      const response = await bridge.rehearsal(command);
      if (!response.ok) throw new Error(response.message);
      const parsed = comparison.parse(response.data.comparison);
      if (request === epoch.current) setResult(parsed);
    } catch (issue) {
      if (request === epoch.current) setError(issue instanceof Error && !(issue instanceof z.ZodError)
        ? issue.message : '无法读取本次对照，请检查操作和批次后重试。');
    } finally {
      if (request === epoch.current) setBusy(false);
    }
  }

  async function lookupRanking() {
    if (busy || !selectable || draftEditing) return;
    const request = ++epoch.current;
    const rankRequest = ++rankEpoch.current;
    setBusy(true); setRanking(undefined); setError('');
    try {
      const bridge = window.pandaStage.desktopAutomation;
      const scope = await bridge.rehearsal({ name: 'query', target: { kind: 'project' } });
      if (!scope.ok) throw new Error(scope.message);
      const command = DesktopProductionFeedbackDraftSchema.parse({ name: 'production.feedback-draft',
        session: scope.data.session, operationId: current.trim(), generation: generation.trim() || undefined,
        action: { kind: 'rank', otherOperationId: earlier.trim() } });
      if (request !== epoch.current) return;
      if (command.session.projectId !== projectId || command.session.instanceId !== instanceId) throw new Error('工程已切换，请重新打开场记。');
      const response = await bridge.rehearsal(command);
      if (!response.ok) throw new Error(response.message);
      if (request === epoch.current && rankRequest === rankEpoch.current) setRanking(FeedbackDraftRankingSchema.parse(response.data.ranking));
    } catch (issue) {
      if (request === epoch.current) setError(issue instanceof Error && !(issue instanceof z.ZodError) ? issue.message : '无法核对所选本机私稿。');
    } finally { if (request === epoch.current) setBusy(false); }
  }
  const operationLabel = (id: string) => id === earlier.trim() ? '上次' : '这次';
  const metricLabels = { repeatCount: '发生次数', activeMinutes: '主动耗时', errorCostMinutes: '出错代价（自报）', potentialSavedMinutes: '潜在节省（估计）' } as const;

  return <details>
    <summary>返工回执对照</summary>
    <p>选同一工程会话的两次返工。应用只计从提交到收到回执的时间；人工补记按接到请求起算，没有记录就留空。</p>
    <div className="performance-note-row">
      <label>上次操作编号<input value={earlier} disabled={busy} onChange={e => { setEarlier(e.target.value); setEarlierNotes({}); reset(); }} /></label>
      <label>这次操作编号<input value={current} disabled={busy || draftEditing} onChange={e => { setCurrent(e.target.value); setCurrentNotes({}); reset(); }} /></label>
      <Button variant="secondary" disabled={busy || !selectable} onClick={() => void lookup()}>{busy ? '读取中…' : '查看对照'}</Button>
      <Button variant="secondary" disabled={busy || !selectable || draftEditing} onClick={() => void lookupRanking()}>比较两份绕路私稿</Button>
    </div>
    <details>
      <summary>批次编号和人工补记</summary>
      <label>批次编号（旧任务可不填）<input value={generation} disabled={busy || draftEditing} onChange={e => { const next = e.target.value;
        setGeneration(next);
        if (next.trim() !== generation.trim()) {
          setEarlierNotes({});
          setCurrentNotes({});
          reset();
        } }} /></label>
      <p>补记只用于本次对照，不保存，也不代表应用实测。等待区间重叠时只算一次。</p>
      <div className="performance-note-row">
        <NoteInputs title="上次补记" notes={earlierNotes} disabled={busy}
          change={(field, value) => { setEarlierNotes(notes => ({ ...notes, [field]: value })); reset(); }} />
        <NoteInputs title="这次补记" notes={currentNotes} disabled={busy}
          change={(field, value) => { setCurrentNotes(notes => ({ ...notes, [field]: value })); reset(); }} />
      </div>
    </details>
    {error && <p role="alert">{error}</p>}
    {result && <>
      <div className="performance-note-row"><Summary title="上次" row={result.earlier} /><Summary title="这次" row={result.current} /></div>
      {result.steps && <p>只在上次：{result.steps.onlyInEarlier.join('、') || '无'}；只在这次：{result.steps.onlyInCurrent.join('、') || '无'}</p>}
    </>}
    {ranking && <section aria-label="绕路优先级">
      <h4>绕路优先级（本机自报，不是应用实测）</h4>
      <ul>{ranking.mechanical.map(row => <li key={row.operationId}>
        {operationLabel(row.operationId)} · 修订 {row.source.submittedRevision} · 私稿 v{row.version} · {feedbackCauseLabels[row.cause]}：{row.observed}
        {row.entry && <>；入口 {row.entry.name}（{row.entry.registered ? '已登记，当前可用性需核对' : '未登记，待查'}）</>}
        ；待查：{row.remaining || '无'}
      </li>)}</ul>
      <dl>{(Object.keys(metricLabels) as Array<keyof typeof metricLabels>).map(key => <div key={key}>
        <dt>{metricLabels[key]}</dt><dd>{ranking.rankings[key].known.map(id => `${operationLabel(id)} ${ranking.mechanical.find(row => row.operationId === id)!.metrics[key]}${key === 'repeatCount' ? ' 次' : ' 分钟'}`).join('、') || '无记录'}
          {!!ranking.rankings[key].unknown.length && `；未知：${ranking.rankings[key].unknown.map(operationLabel).join('、')}`}</dd>
      </div>)}</dl>
      {!!ranking.creative.length && <p>主动审美选择不计入机械负担：{ranking.creative.map(row => operationLabel(row.operationId)).join('、')}</p>}
    </section>}
    <ProductionFeedbackDraft key={current.trim() + ':' + generation.trim()} projectId={projectId} instanceId={instanceId}
      operationId={current.trim()} generation={generation.trim() || undefined} onEditingChange={reportDraftState} />
  </details>;
}
