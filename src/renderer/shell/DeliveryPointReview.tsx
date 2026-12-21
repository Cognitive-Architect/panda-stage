import { useEffect, useRef, useState } from 'react';
import type { DeliveryProvenanceAction, DeliveryProvenanceResult } from '../../shared/delivery-provenance';
import { Button } from '../ui/Button';

type Frozen = Extract<DeliveryProvenanceResult, { status: 'frozen' }>;
type Point = NonNullable<DeliveryProvenanceAction['reviewPoints']>[number];
type CoveragePoint = NonNullable<Frozen['reviewCoverage']>['points'][number];
const pictureLabels: Record<CoveragePoint['picture'], string> = {
  'declared-viewed': '画面：你声明已看', unverified: '画面：未核验',
};
const soundLabels: Record<CoveragePoint['sound'], string> = {
  'declared-listened': '声音：你声明已听', 'stream-absent': '声音：成片无音轨',
  'before-stream': '声音：此点早于音轨', 'after-stream': '声音：此点晚于音轨',
  'audio-extent-unverified': '声音：音轨范围未核验', unverified: '声音：未核验',
};
const unresolvedLabels: Record<Exclude<CoveragePoint['status'], 'bound'>, string> = {
  'wrong-occurrence': '此时刻没有所选出镜。', 'outside-frozen-range': '该时刻不在冻结交付范围。',
  'outside-recorded-media': '实际文件未覆盖此时刻。', 'media-unverified': '实际文件范围未核验。',
  'no-frozen-frame': '没有匹配的冻结画格。',
};

/** A one-point, director-declared check, not playback or a saved sign-off. */
export function DeliveryPointReview({ trace, disabled }: { trace: Frozen; disabled: boolean }) {
  const [occurrence, setOccurrence] = useState('');
  const [note, setNote] = useState('');
  const [disposition, setDisposition] = useState<Point['disposition']>('unresolved');
  const [pictureViewed, setPictureViewed] = useState(false);
  const [soundListened, setSoundListened] = useState(false);
  const [result, setResult] = useState<CoveragePoint>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const run = useRef(0);
  useEffect(() => () => { run.current++; }, []);
  function discard() { setResult(undefined); setError(''); }
  async function check() {
    if (!trace.picture.some(row => row.occurrenceId === occurrence) || !note.trim() || disabled || pending) return;
    const point: Point = { occurrenceId: occurrence, timeMs: trace.outputTimeMs, note: note.trim(), disposition,
      pictureViewed, soundListened };
    const scope = ++run.current;
    setPending(true); discard();
    try {
      const reply = await window.pandaStage.exportPreparation.queue({
        kind: 'provenance', jobId: trace.jobId, timeMs: point.timeMs, reviewPoints: [point],
      });
      if (scope !== run.current) return;
      const value = reply.ok && 'status' in reply.data && reply.data.status === 'frozen' ? reply.data : undefined;
      const result = value?.reviewCoverage?.points[0];
      if (!value || value.jobId !== trace.jobId || value.projectId !== trace.projectId || value.revision !== trace.revision ||
          value.sequenceId !== trace.sequenceId || value.capturedAt !== trace.capturedAt || value.outputTimeMs !== point.timeMs ||
          value.frameIndex !== trace.frameIndex || value.reviewCoverage?.points.length !== 1 || !result ||
          result.occurrenceId !== point.occurrenceId || result.timeMs !== point.timeMs || result.note !== point.note ||
          result.disposition !== point.disposition || result.pictureViewed !== point.pictureViewed ||
          result.soundListened !== point.soundListened) {
        setError('当前成片、时间或出镜已不能核对，请重新查这一刻。');
        return;
      }
      setResult(result);
    } catch {
      if (scope === run.current) setError('无法核对这个审片点。');
    } finally {
      if (scope === run.current) setPending(false);
    }
  }
  return <details>
    <summary>核对这一处审片说明</summary>
    <p>仅核对这一点的冻结交付与人工声明，不播放、不保存为定稿，也不代表全片已检查。</p>
    <fieldset disabled={disabled || pending}>
      <label>成片出镜<select value={occurrence} onChange={event => { setOccurrence(event.target.value); discard(); }}>
        <option value="">请选择这一刻的确切出镜</option>
        {trace.picture.map(row => <option key={row.occurrenceId} value={row.occurrenceId}>
          出镜 {row.index + 1} · {row.shotName}
        </option>)}
      </select></label>
      <label>审片说明<input maxLength={180} value={note} onChange={event => { setNote(event.target.value); discard(); }} /></label>
      <label>当前判断<select value={disposition} onChange={event => {
        const value = event.target.value;
        if (value === 'unresolved' || value === 'intentional' || value === 'transition-added') setDisposition(value);
        discard();
      }}>
        <option value="unresolved">仍待定</option><option value="intentional">有意留白</option><option value="transition-added">已有过渡</option>
      </select></label>
      <label><input type="checkbox" checked={pictureViewed} onChange={event => { setPictureViewed(event.target.checked); discard(); }} />我已看这一刻</label>
      <label><input type="checkbox" checked={soundListened} onChange={event => { setSoundListened(event.target.checked); discard(); }} />我已听这一刻</label>
      <Button type="button" variant="secondary" disabled={!occurrence || !note.trim()} onClick={() => void check()}>核对审片点</Button>
    </fieldset>
    {error && <p role="status">{error}</p>}
    {result && <div aria-label="审片点核对">
      {result.status === 'bound' ? <p>{pictureLabels[result.picture]}；{soundLabels[result.sound]}。</p> :
        <p>{unresolvedLabels[result.status]}本点未通过覆盖核对。</p>}
      <p>只涉及这一点；其余时段未核验。</p>
    </div>}
  </details>;
}
