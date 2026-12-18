import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { DesktopProductionComparisonWorkbenchSchema } from '../../shared/desktop-automation-api';
import { Button } from '../ui';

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
      <dt>收到工程副本回执</dt><dd>{time(formal.copyReceiptObservedMs)}</dd>
      <dt>收到有音轨交付回执</dt><dd>{time(formal.audioExportReceiptObservedMs)}</dd>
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

export function ProductionFeedbackComparison({ projectId, instanceId }: { projectId: string; instanceId: number }) {
  const [earlier, setEarlier] = useState('');
  const [current, setCurrent] = useState('');
  const [generation, setGeneration] = useState('');
  const [earlierNote, setEarlierNote] = useState('');
  const [currentNote, setCurrentNote] = useState('');
  const [result, setResult] = useState<z.infer<typeof comparison>>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const epoch = useRef(0);
  useEffect(() => () => { epoch.current++; }, []);
  const selectable = [earlier, current].every(id => z.uuid().safeParse(id.trim()).success) &&
    earlier.trim() !== current.trim() && (!generation.trim() || z.uuid().safeParse(generation.trim()).success);

  function reset() { setResult(undefined); setError(''); }
  async function lookup() {
    if (busy || !selectable) return;
    const request = ++epoch.current;
    setBusy(true);
    reset();
    try {
      const bridge = window.pandaStage.desktopAutomation;
      const scope = await bridge.rehearsal({ name: 'query', target: { kind: 'project' } });
      if (!scope.ok) throw new Error(scope.message);
      const command = DesktopProductionComparisonWorkbenchSchema.parse({
        name: 'production.status', view: 'feedback', operationId: current.trim(), session: scope.data.session,
        ...(generation.trim() && { generation: generation.trim() }),
        compare: { operationId: earlier.trim(), ...(earlierNote.trim() && { earlierNotes: { directorNotes: earlierNote.trim() } }),
          ...(currentNote.trim() && { currentNotes: { directorNotes: currentNote.trim() } }) },
      });
      if (request !== epoch.current) return;
      if (projectId !== command.session.projectId || instanceId !== command.session.instanceId) throw new Error('工程已切换，请重新打开场记。');
      const response = await bridge.rehearsal(command);
      if (!response.ok) throw new Error(response.message);
      const parsed = comparison.parse(response.data.comparison);
      if (request === epoch.current) setResult(parsed);
    } catch (issue) {
      if (request === epoch.current) setError(issue instanceof Error ? issue.message : '无法读取本次对照。');
    } finally {
      if (request === epoch.current) setBusy(false);
    }
  }

  return <details>
    <summary>返工回执对照</summary>
    <p>选同一工程会话的两次返工。回执时间从提交算起；没有记录的内容保持未知。</p>
    <div className="performance-note-row">
      <label>上次操作编号<input value={earlier} disabled={busy} onChange={e => { setEarlier(e.target.value); reset(); }} /></label>
      <label>这次操作编号<input value={current} disabled={busy} onChange={e => { setCurrent(e.target.value); reset(); }} /></label>
      <Button variant="secondary" disabled={busy || !selectable} onClick={() => void lookup()}>{busy ? '读取中…' : '查看对照'}</Button>
    </div>
    <details>
      <summary>批次编号或导演意见</summary>
      <label>批次编号（旧任务可不填）<input value={generation} disabled={busy} onChange={e => { setGeneration(e.target.value); reset(); }} /></label>
      <label>上次意见（不保存）<input maxLength={500} value={earlierNote} disabled={busy} onChange={e => { setEarlierNote(e.target.value); reset(); }} /></label>
      <label>这次意见（不保存）<input maxLength={500} value={currentNote} disabled={busy} onChange={e => { setCurrentNote(e.target.value); reset(); }} /></label>
    </details>
    {error && <p role="alert">{error}</p>}
    {result && <>
      <div className="performance-note-row"><Summary title="上次" row={result.earlier} /><Summary title="这次" row={result.current} /></div>
      {result.steps && <p>只在上次：{result.steps.onlyInEarlier.join('、') || '无'}；只在这次：{result.steps.onlyInCurrent.join('、') || '无'}</p>}
    </>}
  </details>;
}
