import { SeriesDeliveryPanel } from './SeriesDeliveryPanel';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Check, ChevronLeft, ChevronRight, ClipboardCheck, FolderOpen, Pause, Play, RotateCcw, Trash2, X } from 'lucide-react';
import type { ReviewInterval, ReviewResult, ReviewTarget } from '../../shared/export-review';
import type { QueueAction, QueuePage, QueueReceipt } from '../../shared/export-queue';
import { Button, IconButton } from '../ui/Button';
import './export-queue-dialog.css';

const labels: Record<QueueReceipt['state'], string> = {
  preparing: '准备中', queued: '等待中', paused: '已暂停', running: '导出中', failed: '失败',
  cancelled: '已取消', attention: '待处理', completed: '已完成',
};
const reasons: Record<string, string> = {
  NO_AUDIO: '原片没有音轨。',
  MEDIA_PROCESSING_FAILED: '读取媒体失败，请检查原片或可用空间。',
  MASTER_REQUIRED: '请重新交付，用新成片继续。',
  SOURCE_FILE_CHANGED: '原片已替换或移走，请重新交付。',
  INVALID_OUTPUT: '请核对输出文件名和格式。',
  TIME_OUTSIDE_OUTPUT: '请选择成片以内的时间。',
  OUTPUT_TARGET_EXISTS: '已有同名文件，请另选位置。',
  COPIES_INCOMPLETE: '原片已加入队列，部分副本未提交。请从导出队列核对。',
  DELIVERY_LAYER_CHANGED: '图层已变更，请确认要隐藏的图层。',
  QUEUE_UNAVAILABLE: '队列暂不可用，请检查是否已在其他窗口打开。',
  FINISHING: '正在提交文件，完成后可查看结果。',
  NOT_SETTLED: '任务还在收尾，请稍后再试。',
  INVALID_STATE: '任务状态已变化，请按最新进度操作。',
  QUEUE_COMMAND_FAILED: '操作未确认，请查看队列和本机可用空间。',
  OUTPUT_TARGET_CHANGED: '输出位置已变化，请核对文件或重新选择位置。',
  PROJECT_SNAPSHOT_CHANGED: '工程已修改，请重新加入队列。',
  PROJECT_SESSION_CHANGED: '工程已切换，请回到原工程再试。',
  SUBMIT_AGAIN: '准备中断，请从工程重新提交。',
  INTERRUPTED: '上次导出中断',
  FROZEN_INPUT_UNAVAILABLE: '快照素材已变化，请从工程重新提交。',
  SNAPSHOT_INCOMPATIBLE: '快照无法读取，请从工程重新提交。',
  CLEANUP_PENDING: '临时文件待清理',
  DISK_FULL: '磁盘空间不足，请腾出空间后重试。',
  EBUSY: '文件被占用', EAGAIN: '资源暂不可用', EMFILE: '打开的文件过多', ETIMEDOUT: '等待超时',
};
export function queueProblem(code: string) {
  return reasons[code] ?? '操作未完成，请检查素材和输出位置。';
}
const size = 20;
type Control = QueueAction | { kind: 'reveal'; jobId: string } |
  { kind: 'derive'; sourceJobId: string; target: ReviewTarget };

function timing(ms: number) {
  const value = Math.round(ms);
  return Math.floor(value / 60000) + ':' + (Math.floor(value / 1000) % 60).toString().padStart(2, '0') +
    '.' + Math.floor(value % 1000 / 10).toString().padStart(2, '0');
}

function ReviewDetails({ report }: { report: ReviewResult }) {
  const intervals = (label: string, list?: ReviewInterval[]) => list?.length ? <div><strong>{label}</strong>
    <span>{list.map(r => timing(r.startMs) + '–' + timing(r.endMs)).join('、')}</span></div> : null;
  return <section aria-label="检查结果" className="export-review-report">
    {report.black && !report.black.length && !report.quiet?.length && !report.timingGapsMs?.length && !report.truncated &&
      <span>解码正常，未发现黑场、长静音或时间跳变</span>}
    {intervals('黑场', report.black)}
    {intervals('静音', report.quiet)}
    {report.timingGapsMs?.length ? <div><strong>时间跳变</strong>{report.timingGapsMs.map(timing).join('、')}</div> : null}
    {intervals('画面变化', report.visual)}
    {intervals('声音变化', report.sound)}
    {intervals('对照片段', report.excerpts)}
    {report.noChanges && <span>未发现明显变化，未生成对照片</span>}
    {report.truncated && <span>部分时段无法逐项对照，请核对完整成片</span>}
    {report.timeMs !== undefined && <span>取自 {timing(report.timeMs)}</span>}
  </section>;
}

function ReviewTools({ item, previous, choose, run, pending }: {
  item: QueueReceipt; previous?: QueueReceipt; choose: (item?: QueueReceipt) => void;
  run: (action: Control) => Promise<void>; pending: boolean;
}) {
  const [position, setPosition] = useState('0');
  if (!item.media || !item.canReview) return null;
  const derive = (target: ReviewTarget) => void run({ kind: 'derive', sourceJobId: item.jobId, target });
  const timeMs = Math.round(Number(position) * 1000);
  return <div className="export-review-actions">
    <Button variant="secondary" disabled={pending} onClick={() => derive({ kind: 'audit' })}>检查成片</Button>
    {item.media.audio && <Button variant="secondary" disabled={pending} onClick={() => derive({ kind: 'audio' })}>导出音轨</Button>}
    <label><input type="number" aria-label="画格秒数" value={position} min={0} step={0.01}
      max={(item.media.durationMs - 1) / 1000} onChange={event => setPosition(event.target.value)} />秒</label>
    <Button variant="secondary" disabled={pending || !position || timeMs < 0 || timeMs >= item.media.durationMs}
      onClick={() => derive({ kind: 'still', timeMs })}>取画格</Button>
    <Button variant="secondary" disabled={pending} onClick={() => choose(item.jobId === previous?.jobId ? undefined : item)}>
      {item.jobId === previous?.jobId ? '取消选定' : '设为旧版'}</Button>
    {previous && previous.jobId !== item.jobId && <Button disabled={pending}
      title={previous.outputPath} onClick={() => derive({ kind: 'compare', previousJobId: previous.jobId })}>生成对照</Button>}
  </div>;
}


export function ExportQueueDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState<QueuePage>();
  const [offset, setOffset] = useState(0);
  const [problem, setProblem] = useState('');
  const [pending, setPending] = useState(false);
  const [discard, setDiscard] = useState('');
  const [expanded, setExpanded] = useState('');
  const [previous, setPrevious] = useState<QueueReceipt>();
  const request = useRef(0);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => { node.close(); };
  }, []);
  const refresh = useCallback(async () => {
    const id = ++request.current;
    try {
      const reply = await window.pandaStage.exportPreparation.queue({ kind: 'list', offset: Math.max(0, offset - 1), limit: size + 3 });
      if (id !== request.current) return;
      if (!reply.ok) { setProblem(queueProblem(reply.problem)); return; }
      if ('items' in reply.data) {
        if (offset && reply.data.total <= offset) setOffset(offset - size);
        else setPage(reply.data);
      }
    } catch { if (id === request.current) setProblem(queueProblem('QUEUE_COMMAND_FAILED')); }
  }, [offset]);
  useEffect(() => {
    if (pending) return;
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 1200);
    return () => { window.clearInterval(timer); request.current++; };
  }, [pending, refresh]);
  const run = async (action: Control) => {
    if (pending) return;
    setPending(true);
    setProblem('');
    setDiscard('');
    try {
      const reply = await window.pandaStage.exportPreparation.queue(action);
      if (!reply.ok && reply.problem !== 'CANCELLED') setProblem(queueProblem(reply.problem));
      if (reply.ok && action.kind === 'derive') { setExpanded(''); setOffset(0); }
      if (reply.ok && action.kind === 'dismiss' && action.jobId === previous?.jobId) setPrevious(undefined);
    } catch { setProblem(queueProblem('QUEUE_COMMAND_FAILED')); }
    finally { setPending(false); }
  };
  const start = offset - (page?.offset ?? 0);
  return <dialog ref={dialog} className="export-queue" aria-labelledby="export-queue-title"
    onCancel={event => { event.preventDefault(); onClose(); }} onKeyDown={event => event.stopPropagation()}>
    <header>
      <h2 id="export-queue-title">导出队列</h2>
      {page && <Button variant="secondary" disabled={pending} onClick={() => void run({ kind: page.paused ? 'resume' : 'pause' })}>
        {page.paused ? <Play size={15} /> : <Pause size={15} />}{page.paused ? '继续队列' : '暂停队列'}
      </Button>}
      <IconButton variant="secondary" title="关闭" aria-label="关闭" icon={<X size={16} />} onClick={onClose} />
    </header>
    {(problem || page?.storageError) && <p role="alert">{problem || '队列保存失败，请检查可用空间后再试。'}</p>}
    {previous && <div className="export-review-previous">
      <span title={previous.outputPath}>旧版 · {previous.outputPath.split(/[\\/]/u).pop()}</span>
      <IconButton variant="secondary" title="取消选定" aria-label="取消选定" icon={<X size={14} />} onClick={() => setPrevious(undefined)} />
    </div>}
    <ol aria-label="导出任务">
      {page?.total === 0 && <li className="export-queue-empty">暂无导出任务</li>}
      {page?.items.slice(start, start + size).map((item, i) => {
        const { jobId, state, outputPath } = item;
        const prev = page.items[start + i - 1];
        const next = page.items[start + i + 1];
        const following = page.items[start + i + 2];
        const finished = state === 'completed' || state === 'cancelled';
        const waiting = state === 'queued' || state === 'paused';
        const retry = state === 'failed' || state === 'attention';
        const button = (label: string, Icon: typeof ArrowUp, action: Control | (() => void)) =>
          <IconButton variant="secondary" title={label} aria-label={label} icon={<Icon size={15} />} disabled={pending}
            onClick={() => typeof action === 'function' ? action() : void run(action)} />;
        return <li key={jobId}>
          <div className="export-queue-output">
            <strong title={outputPath}>{item.format === 'audit' ? '质检 · ' : item.format === 'compare' ? '对照 · ' : ''}{outputPath.split(/[\\/]/u).pop()}</strong>
            <span title={item.projectName}>{item.projectName}{item.dirty ? ' · 草稿' : ''}</span>
            {item.media && <span title={`${item.media.video} · ${item.media.audio ?? '无音轨'} · ${item.media.frames ?? '—'} 帧`}>
              {item.media.width}×{item.media.height} · {Number(item.media.fps.toFixed(2))} fps · {item.media.durationMs / 1000} 秒
            </span>}
            {item.media?.warnings.length ? <span className="export-queue-reason">请复核音画起点和时长</span> : null}
            {item.review?.excerpts?.length === 0 && <span>未生成对照片</span>}
            {item.reason && <span className="export-queue-reason">{!item.snapshotId && !item.sourceJobId && retry ? '请核对素材和位置后重新提交。' : queueProblem(item.reason)}</span>}
          </div>
          <div className="export-queue-progress">
            {labels[state]}
            {state === 'running' && (item.totalFrames ? <>
              <progress value={item.completedFrames ?? 0} max={item.totalFrames} />
              <small>{item.completedFrames ?? 0} / {item.totalFrames} 帧</small></> : <progress />)}
          </div>
          <div className="export-queue-tools">
            {discard === jobId ? <>
              <span>取消任务？</span>
              {button('确认取消', Check, { kind: 'cancel', jobId })}
              {button('保留任务', X, () => setDiscard(''))}
            </> : <>
              {waiting && prev && prev.state !== 'running' && button('上移', ArrowUp, { kind: 'move', jobId, before: prev.jobId })}
              {waiting && next && next.state !== 'completed' && next.state !== 'cancelled' &&
                button('下移', ArrowDown, { kind: 'move', jobId, before: following && following.state !== 'completed' && following.state !== 'cancelled' ? following.jobId : null })}
              {state === 'paused' && button('继续', Play, { kind: 'resume', jobId })}
              {(state === 'running' || state === 'queued') && button('暂停', Pause, { kind: 'pause', jobId })}
              {retry && (item.snapshotId || item.sourceJobId) && button('按原版重试', RotateCcw, { kind: 'retry', jobId })}
              {state === 'completed' && (item.canReview || (item.review && item.format !== 'audio')) &&
                button(item.canReview ? '检查与交付' : '查看结果', ClipboardCheck, () => setExpanded(expanded === jobId ? '' : jobId))}
              {state === 'completed' && item.format !== 'audit' && item.review?.excerpts?.length !== 0 && button('显示文件', FolderOpen, { kind: 'reveal', jobId })}
              {finished ? button('移除记录', Trash2, { kind: 'dismiss', jobId }) : button('取消任务', X, () => setDiscard(jobId))}
            </>}
            <SeriesDeliveryPanel />
      </div>
          {expanded === jobId && item.review && <ReviewDetails report={item.review} />}
          {expanded === jobId && item.canReview && <ReviewTools item={item} previous={previous}
            choose={setPrevious} run={run} pending={pending} />}
        </li>;
      })}
    </ol>
    {page && <footer>
      <label><input type="checkbox" checked={page.resumeOnStartup} disabled={pending} onChange={event =>
        void run({ kind: 'preferences', resumeOnStartup: event.target.checked })} />启动时继续队列</label>
      {page.total > size && <>
        <IconButton aria-label="上一页" title="上一页" variant="secondary" icon={<ChevronLeft size={15} />}
          disabled={!offset} onClick={() => setOffset(offset - size)} />
        {offset + 1}–{Math.min(offset + size, page.total)} / {page.total}
        <IconButton aria-label="下一页" title="下一页" variant="secondary" icon={<ChevronRight size={15} />}
          disabled={offset + size >= page.total} onClick={() => setOffset(offset + size)} />
      </>}
    </footer>}
  </dialog>;
}
