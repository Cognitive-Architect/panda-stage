import { useRef, useState, useEffect } from 'react';
import { exportFrameTimeMs } from '../../domain/timeline/frame-grid';
import { DELIVERY_REVIEW_RANGE_CAPACITY, DELIVERY_REVIEW_RANGE_PAGE, type DeliveryProvenanceAction, type DeliveryProvenanceResult } from '../../shared/delivery-provenance';
import type { QueueReceipt } from '../../shared/export-queue';
import { Button } from '../ui/Button';

type Frozen = Extract<DeliveryProvenanceResult, { status: 'frozen' }>;
type Coverage = NonNullable<Frozen['reviewRangeCoverage']>;
type Declaration = NonNullable<DeliveryProvenanceAction['reviewRanges']>[number];
const channels = { picture: '画面', sound: '声音', subtitles: '字幕', cuts: '切口' } as const;
const rangeText = (range: { startFrame: number; endFrame: number }) => `第 ${range.startFrame + 1}–${range.endFrame} 帧`;
const sound = {
  'declared-listened': '声明已听', 'outside-audio-extent': '含音轨范围外时段', 'stream-absent': '成片无音轨',
  'audio-extent-unverified': '音轨范围未知', unverified: '未核验',
} as const;

/** Stored delivery declarations stay attached to one archived delivery, not the live project. */
export function DeliveryRangeReview({ item, previous, disabled, jump, rework }: { item: QueueReceipt; previous?: QueueReceipt;
  disabled: boolean; jump: (ms: number) => void; rework?: (trace: Frozen, occurrenceId: string) => boolean }) {
  const [coverage, setCoverage] = useState<Coverage>();
  const [selection, setSelection] = useState<Declaration>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [inheritance, setInheritance] = useState<Frozen['reviewInheritance']>();
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  async function read(patch?: DeliveryProvenanceAction['reviewRangePatch'], offset = 0, inherit = false) {
    if (pending || disabled) return;
    const token = ++request.current;
    setPending(true); setError(''); setInheritance(undefined);
    try {
      const reply = await window.pandaStage.exportPreparation.queue({ kind: 'provenance', jobId: item.jobId, timeMs: 0,
        reviewRangeOffset: offset,
        ...(inherit ? { inheritReviewFromJobId: previous?.jobId, expectedReviewRangeVersion: coverage?.recordVersion } : patch ? { reviewRangePatch: patch, expectedReviewRangeVersion: coverage?.recordVersion } : { includeStoredReviewRanges: true }) });
      if (token !== request.current) return;
      const data = reply.ok && 'status' in reply.data && reply.data.status === 'frozen' ? reply.data : undefined;
      if (!data || data.jobId !== item.jobId || data.projectId !== item.projectId || data.revision !== item.revision
        || data.capturedAt !== item.capturedAt || !data.reviewRangeCoverage) {
        setCoverage(undefined); setError('交付已变化或无法核对，请重新选择成片。'); return;
      }
      setCoverage(data.reviewRangeCoverage); setSelection(undefined); setInheritance(data.reviewInheritance);
    } catch {
      if (token === request.current) { setCoverage(undefined); setError('无法核对成片范围。'); }
    } finally { if (token === request.current) setPending(false); }
  }
  function select(occurrenceId: string, range: { startFrame: number; endFrame: number }) {
    setSelection({ occurrenceId, ...range, note: '', disposition: 'unresolved',
      pictureViewed: false, soundListened: false, subtitlesChecked: false, cutsChecked: false });
    if (coverage) jump(exportFrameTimeMs(range.startFrame, coverage.fps));
  }
  async function openRework(declaration: Declaration) {
    if (pending || disabled || !coverage || !rework || !Number.isSafeInteger(declaration.startFrame) ||
        declaration.startFrame < 0 || declaration.startFrame >= coverage.expectedFrames) return;
    const token = ++request.current;
    setPending(true); setError('');
    try {
      const timeMs = exportFrameTimeMs(declaration.startFrame, coverage.fps);
      const reply = await window.pandaStage.exportPreparation.queue({ kind: 'provenance', jobId: item.jobId, timeMs });
      if (token !== request.current) return;
      const trace = reply.ok && 'status' in reply.data && reply.data.status === 'frozen' ? reply.data : undefined;
      if (!trace || trace.jobId !== item.jobId || trace.projectId !== item.projectId || trace.revision !== item.revision ||
          trace.capturedAt !== item.capturedAt || trace.frameIndex !== declaration.startFrame || trace.outputTimeMs !== timeMs ||
          !trace.picture.some(row => row.occurrenceId === declaration.occurrenceId && row.contentSha256) ||
          !rework(trace, declaration.occurrenceId)) setError('该出镜的返工定位已变化，请核对本版成片。');
    } catch {
      if (token === request.current) setError('无法核对返工位置。');
    } finally { if (token === request.current) setPending(false); }
  }
  return <details>
    <summary>成片范围核验</summary>
    <Button variant="secondary" disabled={disabled || pending} onClick={() => void read()}>查看未核范围</Button>
    {coverage && <>
      {previous && previous.jobId !== item.jobId && <Button variant="secondary" disabled={disabled || pending}
        onClick={() => void read(undefined, 0, true)}>核对旧版并继承等同声明</Button>}
      {inheritance && <p role="status">{inheritance.status === 'inherited' ? '旧版冻结范围及文件内容相同，已继承声明。'
        : (inheritance.status === 'partial-inherited' ? '已继承实际媒体等同的局部范围；仍需核验：' : '不能证明旧版等同；保留本版已有声明，以下出镜及相邻切口仍需按本版核验：') + inheritance.affected.map(row => row.index + 1).join('、')}</p>}
      <p>实际文件：{coverage.recordedFrames ?? '未知'} 帧；冻结范围：{coverage.expectedFrames} 帧。仅记录人工声明，非整片签收。</p>
      {coverage.occurrences.map(row => <details key={row.occurrenceId}>
        <summary>出镜 {row.index + 1} · {row.shotName}</summary>
        {row.media.pictureUnavailable.length > 0 && <p>画面{row.media.picture === 'unknown' ? '缺证' : '缺失'}：{row.media.pictureUnavailable.map(rangeText).join('、')}</p>}
        {row.media.soundUnavailable.length > 0 && <p>声音{row.media.sound === 'unknown' ? '缺证' : '音轨未覆盖'}：{row.media.soundUnavailable.map(rangeText).join('、')}</p>}
        {Object.entries(channels).map(([key, label]) => <div key={key}><strong>{label}未核</strong>
          {row.unchecked[key as keyof typeof channels].length === 0 ? ' 无' : row.unchecked[key as keyof typeof channels].map(range =>
            <Button key={range.startFrame} variant="secondary" disabled={disabled || pending}
              onClick={() => select(row.occurrenceId, range)}>{rangeText(range)}</Button>)}</div>)}
      </details>)}
      {coverage.rangeTotal >= DELIVERY_REVIEW_RANGE_CAPACITY && <p>声明已达容量上限，可移除不再需要的声明。</p>}
      {selection && <fieldset disabled={disabled || pending || coverage.rangeTotal >= DELIVERY_REVIEW_RANGE_CAPACITY}>
        <legend>核验范围</legend>
        <label>首帧<input type="number" min={1} value={selection.startFrame + 1}
          onChange={event => setSelection({ ...selection, startFrame: Number(event.target.value) - 1 })} /></label>
        <label>末帧<input type="number" min={1} value={selection.endFrame}
          onChange={event => setSelection({ ...selection, endFrame: Number(event.target.value) })} /></label>
        <label>说明<input maxLength={180} value={selection.note} onChange={event => setSelection({ ...selection, note: event.target.value })} /></label>
        <label>处置<select value={selection.disposition} onChange={event => {
          const value = event.target.value;
          if (value === 'unresolved' || value === 'intentional' || value === 'transition-added') setSelection({ ...selection, disposition: value });
        }}><option value="unresolved">仍待定</option><option value="intentional">有意留白</option><option value="transition-added">已有过渡</option></select></label>
        {([['pictureViewed', '已看画面'], ['soundListened', '已听声音'], ['subtitlesChecked', '已核字幕'], ['cutsChecked', '已核切口']] as const)
          .map(([key, label]) => <label key={key}><input type="checkbox" checked={selection[key]}
            onChange={event => setSelection({ ...selection, [key]: event.target.checked })} />{label}</label>)}
        <Button variant="secondary" disabled={!selection.note.trim() || !Number.isSafeInteger(selection.startFrame) || !Number.isSafeInteger(selection.endFrame)
          || selection.startFrame < 0 || selection.endFrame <= selection.startFrame}
          onClick={() => void read({ kind: 'append', declarations: [{ ...selection, note: selection.note.trim() }] }, Math.floor(coverage.rangeTotal / DELIVERY_REVIEW_RANGE_PAGE) * DELIVERY_REVIEW_RANGE_PAGE)}>记录本段</Button>
      </fieldset>}
      {selection && rework && <Button variant="secondary" disabled={disabled || pending}
        onClick={() => void openRework(selection)}>返工选中出镜</Button>}
      <div>声明 {coverage.rangeTotal} 条
        <Button variant="secondary" disabled={pending || disabled || coverage.rangeOffset === 0}
          onClick={() => void read(undefined, Math.max(0, coverage.rangeOffset - DELIVERY_REVIEW_RANGE_PAGE))}>上一页</Button>
        <Button variant="secondary" disabled={pending || disabled || coverage.rangeOffset + coverage.ranges.length >= coverage.rangeTotal}
          onClick={() => void read(undefined, coverage.rangeOffset + DELIVERY_REVIEW_RANGE_PAGE)}>下一页</Button>
      </div>
      {coverage.ranges.map((row, index) => <div key={index}>{rangeText(row.declaration)} · {row.declaration.note} ·
        {row.status === 'bound' ? sound[row.sound] : '范围或实际文件不匹配'}
        {row.position && <Button variant="secondary" onClick={() => jump(row.position!.outputFrameMs)}>回到首帧</Button>}
        <Button variant="secondary" disabled={pending || disabled} onClick={() => void read({ kind: 'remove', indexes: [coverage.rangeOffset + index] }, coverage.rangeOffset)}>移除声明</Button>
      </div>)}
    </>}
    {error && <p role="status">{error}</p>}
  </details>;
}
