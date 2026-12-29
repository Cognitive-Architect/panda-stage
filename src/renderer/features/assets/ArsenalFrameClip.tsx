import { useEffect, useRef, useState } from 'react';
import { Activity, ChevronFirst, ChevronLast, Scissors } from 'lucide-react';
import { ANIMATION_MAX_FRAMES } from '../../../domain/models/animation';
import type { FlaLibraryClip, FlaLibraryResult } from '../../../shared/fla-library-api';
import { Button, IconButton } from '../../ui';
import type { Invoke } from './FlaPictureGrid';
import type { StagePreview } from './useArsenalRehearsal';

export function clipIssue(clip: FlaLibraryClip | undefined, preview?: StagePreview) {
  if (!clip) return preview?.suggestedClip ? '请选择起止帧' : '';
  const { startFrameIndex: start, endFrameIndex: end } = clip;
  if (!Number.isInteger(start) || !Number.isInteger(end)) return '请输入整数帧';
  const count = preview?.target.frameCount ?? 0;
  if (start < 0 || end < 0 || start >= count || end >= count) return '范围 1–' + count;
  if (start > end) return '起点晚于终点';
  if (clip.subject && (start === end || end - start >= 24)) return '部件动作 2–24 帧';
  if (end - start + 1 > ANIMATION_MAX_FRAMES) return '最多 ' + ANIMATION_MAX_FRAMES + ' 帧';
  return '';
}

type Page = Extract<FlaLibraryResult, { kind: 'motion-ranges' }>;
type Motion = Page['items'][number];

function intervals(row: Motion) {
  const starts = [row.startFrameIndex];
  for (const frame of [...row.keyframes, ...row.turns].sort((a, b) => a - b)) {
    if (frame >= starts.at(-1)! + 2 && frame < row.endFrameIndex) starts.push(frame);
  }
  return starts.map((startFrameIndex, i) => ({ startFrameIndex, endFrameIndex: (starts[i + 1] ?? row.endFrameIndex + 1) - 1 }));
}

export function ArsenalFrameClip({ preview, value, onChange, onSeek, disabled, invoke }: {
  invoke?: Invoke;
  preview: StagePreview; value?: FlaLibraryClip; onChange(clip?: FlaLibraryClip): void; onSeek(index: number): void; disabled: boolean;
}) {
  const { frameCount, selectedFrameIndex = 0 } = preview.target;
  const issue = clipIssue(value, preview);
  const edited = useRef<FlaLibraryClip | undefined>(undefined);
  const [page, setPage] = useState<Page>();
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');
  const request = useRef(0);
  useEffect(() => {
    setPage(undefined);
    setMessage('');
    setLoading(false);
    return () => { request.current++; };
  }, [preview.jobId]);
  async function find(cursor?: Page['next']) {
    if (!invoke || loading) return;
    const id = ++request.current;
    setMessage('');
    setLoading(true);
    try {
      const result = await invoke({ kind: 'motion-ranges', jobId: preview.jobId, previewId: preview.previewId, cursor });
      if (id !== request.current || result?.kind !== 'motion-ranges') return;
      setPage(result);
      if (!result.items.length) setMessage('这段未核到连续部件');
    } catch (error) {
      if (id === request.current) setMessage(error instanceof Error ? error.message : '暂时无法查找动作');
    } finally { if (id === request.current) setLoading(false); }
  }
  const change = (next: FlaLibraryClip) => {
    edited.current = next.startFrameIndex === selectedFrameIndex ? undefined : next;
    onChange(next);
  };
  useEffect(() => {
    if (disabled || !value || value !== edited.current || issue) {
      edited.current = undefined;
      return;
    }
    // Follow only a new edit, never a manual scrub or a later adopted trial.
    const timer = window.setTimeout(() => {
      edited.current = undefined;
      onSeek(value.startFrameIndex);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [disabled, value, issue, onSeek]);
  const title = preview.suggestedClip ? '从当前帧选段' : value ? '恢复整段' : '从当前帧选段';
  const selected = page?.items.find(({ subject }) => subject.sourceAddress === value?.subject?.sourceAddress &&
    subject.windowStart === value.subject.windowStart && subject.occurrenceSymbol === value.subject.occurrenceSymbol &&
    subject.sourceLayerName === value.subject.sourceLayerName);
  return <div className="arsenal-frame-clip">
    {invoke && <IconButton aria-label="查找部件动作" title="查找部件动作" aria-pressed={!!page} disabled={disabled || loading}
      icon={<Activity size={16} />} variant={page ? 'primary' : 'secondary'}
      onClick={() => { if (page) { setPage(undefined); setMessage(''); } else void find(); }} />}
    <IconButton aria-label="动画选段" title={title} aria-pressed={!!value} disabled={disabled}
      icon={<Scissors size={16} />} variant={value ? 'primary' : 'secondary'}
      onClick={() => onChange(preview.suggestedClip ?? (value ? undefined : {
        startFrameIndex: selectedFrameIndex, endFrameIndex: frameCount - 1,
      }))} />
    {value && <>
      <input aria-label="选段起始帧" title="起始帧" type="number" min={1} max={frameCount} readOnly={disabled}
        value={Number.isFinite(value.startFrameIndex) ? value.startFrameIndex + 1 : ''}
        onChange={e => change({ ...value, startFrameIndex: e.target.valueAsNumber - 1 })} />
      <span>–</span>
      <input aria-label="选段结束帧" title="结束帧" type="number" min={1} max={frameCount} readOnly={disabled}
        value={Number.isFinite(value.endFrameIndex) ? value.endFrameIndex + 1 : ''}
        onChange={e => change({ ...value, endFrameIndex: e.target.valueAsNumber - 1 })} />
      <span role={issue ? 'alert' : 'status'}>{issue || (value.endFrameIndex - value.startFrameIndex + 1) + ' 帧'}</span>
      {value.subject && !issue && <>
        <select aria-label="选段画面" disabled={disabled || loading} value={value.subjectOnly ? 'subject' : 'full'}
          onChange={event => onChange({ ...value, subjectOnly: event.target.value === 'subject' ? true : undefined })}>
          <option value="full">完整画面</option>
          <option value="subject">仅此出场</option>
        </select>
        <IconButton aria-label="选段前一帧" title="选段前一帧" variant="secondary" disabled={disabled || value.startFrameIndex === 0}
          icon={<ChevronFirst size={16} />} onClick={() => onSeek(value.startFrameIndex - 1)} />
        <IconButton aria-label="选段后一帧" title="选段后一帧" variant="secondary" disabled={disabled || value.endFrameIndex + 1 >= frameCount}
          icon={<ChevronLast size={16} />} onClick={() => onSeek(value.endFrameIndex + 1)} />
      </>}
    </>}
    {(loading || message) && <span role="status">{loading ? '查找中' : message}</span>}
    {page && <div className="arsenal-motion-choices">
      {page.items.map(({ subject, startFrameIndex: start, endFrameIndex: end, pathLength, turns }, i) => {
        const label = subject.sourceLayerName + ' · ' + subject.occurrenceSymbol + ' · ' + (start + 1) + '–' + (end + 1);
        return <Button key={i} aria-label={label} title={label + ' · 路程 ' + pathLength.toFixed(1) + ' · 转向 ' + turns.length + ' 次'}
          disabled={disabled || loading} variant={selected?.subject === subject ? 'primary' : 'secondary'}
          aria-pressed={selected?.subject === subject}
          onClick={() => change({ startFrameIndex: start, endFrameIndex: end, subject })}>{label}</Button>;
      })}
      {page.next && <Button variant="secondary" disabled={disabled || loading} onClick={() => void find(page.next)}>继续查找</Button>}
    </div>}
    {selected && value && <div className="arsenal-motion-choices">{intervals(selected).map(part => {
      const { startFrameIndex: start, endFrameIndex: end } = part;
      const included = start >= value.startFrameIndex && end <= value.endFrameIndex;
      const text = (start + 1) + '–' + (end + 1);
      return <Button key={start} variant={included ? 'primary' : 'secondary'} disabled={disabled || loading}
        aria-label={'选取 ' + text} title="点击相邻段连选" aria-pressed={included} onClick={() => {
          if (start === value.endFrameIndex + 1) change({ ...value, endFrameIndex: end });
          else if (end + 1 === value.startFrameIndex) change({ ...value, startFrameIndex: start });
          else change({ ...value, ...part, subject: selected.subject });
        }}>{text}</Button>;
    })}</div>}
  </div>;
}
