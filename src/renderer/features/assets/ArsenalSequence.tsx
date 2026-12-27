import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ArrowRightLeft, ChevronFirst, ChevronLast, ChevronLeft, ChevronRight, Pause, Play, RotateCcw, Scissors, Trash2 } from 'lucide-react';
import { ANIMATION_MAX_FRAMES } from '../../../domain/models/animation';
import type { ImageSequenceFrame, ImageSequencePage } from '../../../shared/library-image-sequence-api';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { Button, IconButton } from '../../ui';
import { leaf, loadCover } from './FlaPictureGrid';
import type { MediaControls, MediaItem } from './ArsenalMedia';
import './arsenal-sequence.css';

export function sequenceTitle(item: MediaItem) {
  return item.sequence?.prefix.replace(/[\s._-]+$/u, '') || item.relativePath.split('/').at(-2) || leaf(item.relativePath);
}

export function ArsenalSequence({ item, invoke, ...scope }: MediaControls & { item: MediaItem }) {
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<ImageSequencePage>();
  const [error, setError] = useState('');
  useEffect(() => {
    let gone = false;
    setPage(undefined);
    setError('');
    void invoke({ kind: 'media-preview', relativePath: item.relativePath, sourceVersion: item.sourceVersion,
      sequence: { offset } }).then(reply => {
      if (gone) return;
      if (reply?.kind === 'media-preview' && reply.sequence?.frames.length) setPage(reply.sequence);
      else setError('请重新选择图片序列。');
    }).catch(e => { if (!gone) setError(e instanceof Error ? e.message : '无法读取序列。'); });
    return () => { gone = true; };
  }, [item, invoke, offset]);
  if (!page) return <div className="fla-symbol-image"><span role={error ? 'alert' : 'status'}>{error || '读取序列'}</span></div>;
  return <SequenceCut key={offset} page={page} invoke={invoke} offset={offset} setOffset={setOffset} {...scope} />;
}

function SequenceCut({ page, offset, setOffset, invoke, libraryToken, locked, onBusy }: MediaControls & {
  page: ImageSequencePage; offset: number; setOffset(value: number): void;
}) {
  const [frames, setFrames] = useState(page.frames);
  const [index, setIndex] = useState(0);
  const [playing, play] = useState(false);
  const [editing, edit] = useState(false);
  const [rate, setRate] = useState('12');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [image, setImage] = useState<{ file: ImageSequenceFrame; url: string | null }>();
  const cache = useRef(new Map<ImageSequenceFrame, Promise<string | null>>());
  const pending = useRef(false);
  const current = frames[index]!;
  const fps = Number(rate);
  const valid = fps > 0 && fps <= 1000;
  const due = useRef(0);
  useEffect(() => {
    let gone = false;
    let timer: number | undefined;
    function cover(file: ImageSequenceFrame) {
      let entry = cache.current.get(file);
      if (!entry) {
        entry = loadCover(file, invoke).catch(() => null);
        cache.current.set(file, entry);
      }
      return entry;
    }
    void cover(current).then(url => {
      if (gone) return;
      setImage({ file: current, url });
      if (!url) { play(false); cache.current.delete(current); return; }
      if (!playing || !valid) return;
      const next = (index + 1) % frames.length;
      void cover(frames[next]!);
      const now = performance.now();
      due.current = Math.max(now, (due.current || now) + 1000 / fps);
      timer = window.setTimeout(() => setIndex(next), due.current - now);
    });
    return () => { gone = true; window.clearTimeout(timer); };
  }, [current, fps, frames, index, invoke, playing, valid]);

  function change(next: ImageSequenceFrame[], at: number) {
    play(false);
    setFrames(next);
    setIndex(at);
    setStatus('');
    setError('');
  }
  function move(by: number) {
    const next = [...frames];
    next.splice(index, 1);
    next.splice(index + by, 0, current);
    change(next, index + by);
  }
  async function adopt(place: boolean) {
    if (pending.current || locked || !valid) return;
    const snapshot = editorProjectStore.getSnapshot();
    const openInstanceId = editorProjectStore.getProjectInstanceId();
    const shotId = shotStore.getCurrentShotId();
    if (!snapshot?.projectRoot || openInstanceId == null) { setError('请先打开工程。'); return; }
    if (place && !shotId) { setError('请先选择镜头。'); return; }
    play(false);
    pending.current = true;
    onBusy(true);
    setError('');
    setStatus('正在导入');
    let lease;
    try {
      const scope = { projectId: snapshot.project.id, projectRoot: snapshot.projectRoot, openInstanceId, baseRevision: snapshot.revision };
      lease = editorProjectStore.acquireProjectOperationLease({ ...scope, revision: snapshot.revision });
      const startTimeMs = Math.round(timelineUiStore.getSnapshot().currentTimeMs);
      const reply = await window.pandaStage.projectResourceImport.library!({ kind: 'sequence-import', libraryToken, scope,
        imageSequence: { frames, fps, ...(place && shotId ? { placement: { shotId, startTimeMs } } : {}) } });
      if (reply.status === 'error') throw Error(reply.message);
      if (reply.status !== 'media-import') throw Error('请核对导入结果。');
      const result = reply.result;
      if (!result.ok) throw Error(result.error.message);
      if (result.status === 'cancelled') { setStatus(''); return; }
      if (!result.projectChanged) throw Error('动画未保存，请检查图片和工程。');
      editorProjectStore.acceptSavedProjectCommand(lease, result.project, result.savedRevision, '导入图片序列');
      setStatus(place ? '已入镜' : '已存为动画');
    } catch (e) {
      setStatus('');
      setError(e instanceof Error ? e.message : '请核对导入结果。');
    } finally {
      if (lease) editorProjectStore.releaseProjectOperationLease(lease);
      pending.current = false;
      onBusy(false);
    }
  }
  const name = leaf(current.relativePath);
  const atStart = !index;
  const atEnd = index === frames.length - 1;
  const issue = [page.missing && '缺 ' + page.missing, page.duplicates && '重号 ' + page.duplicates].filter(Boolean).join(' · ');
  const numbers = page.issues.map(item => (item.kind === 'gap' ? '缺 ' : '重号 ') + item.start +
    (item.end > item.start ? '–' + item.end : '')).join('，');
  const action = (label: string, icon: React.JSX.Element, click: () => void, disabled = false) =>
    <IconButton variant="secondary" aria-label={label} title={label} disabled={locked || disabled} onClick={click} icon={icon} />;
  return <section className="arsenal-sequence" aria-label="图片序列">
    <div className="fla-symbol-image" title={current.relativePath}>
      {image?.file === current && !image.url ? <span role="alert">无法读取 {name}</span>
        : image?.url ? <img src={image.url} alt={leaf(image.file.relativePath)} /> : <span role="status">读取图片</span>}
    </div>
    <div className="arsenal-sequence-head" data-compact={editing && offset === 0 && page.next === null}>
      <strong title={current.relativePath}>{name}</strong>
      {issue && <span title={numbers}>{issue}</span>}
      {(offset > 0 || page.next != null) && <>
        {action('上一段', <ChevronLeft size={15} />, () => setOffset(Math.max(0, offset - ANIMATION_MAX_FRAMES)), !offset)}
        {offset + 1}–{offset + page.frames.length} / {page.count}
        {action('下一段', <ChevronRight size={15} />, () => setOffset(page.next!), page.next == null)}
      </>}
    </div>
    <div className="arsenal-sequence-bar" title={name}>
      {action(playing ? '暂停序列' : '播放序列', playing ? <Pause size={15} /> : <Play size={15} />,
        () => { due.current = 0; play(!playing); }, !valid || frames.length < 2)}
      <input type="range" aria-label="序列进度" min={1} max={frames.length} value={index + 1}
        disabled={locked || frames.length < 2} onChange={event => { play(false); setIndex(event.currentTarget.valueAsNumber - 1); }} />
      <span>{index + 1} / {frames.length}</span>
      <IconButton icon={<Scissors size={16} />} variant="secondary" disabled={locked} title="剪辑序列" aria-label="剪辑序列"
        aria-pressed={editing} onClick={() => { play(false); edit(!editing); }} />
    </div>    {editing && <div className="arsenal-sequence-edit">
      <Button variant="secondary" aria-label="设为首帧" title="设为首帧" disabled={locked || atStart}
        onClick={() => change(frames.slice(index), 0)}><ChevronFirst size={15} /><span>设为首帧</span></Button>
      <Button variant="secondary" aria-label="设为尾帧" title="设为尾帧" disabled={locked || atEnd}
        onClick={() => change(frames.slice(0, index + 1), index)}><ChevronLast size={15} /><span>设为尾帧</span></Button>
      {action('前移一格', <ArrowLeft size={15} />, () => move(-1), atStart)}
      {action('后移一格', <ArrowRight size={15} />, () => move(1), atEnd)}
      {action('倒序', <ArrowRightLeft size={15} />, () => change([...frames].reverse(), frames.length - index - 1), frames.length < 2)}
      {action('移除此帧', <Trash2 size={15} />, () => change(frames.filter(f => f !== current), atEnd ? index - 1 : index), frames.length < 2)}
      {action('还原序列', <RotateCcw size={15} />, () => change(page.frames, 0), frames === page.frames)}
    </div>}
    <div className="fla-symbol-adopt">
      <label><input type="number" aria-label="序列帧率" min="0.01" max="1000" step="any" disabled={locked}
        value={rate} onChange={event => { play(false); setRate(event.target.value); setStatus(''); }} /> 帧/秒</label>
      <span>{valid ? Number((frames.length / fps).toFixed(3)) + ' 秒' : '帧率无效'}</span>
      <Button variant="secondary" disabled={locked || !valid} onClick={() => void adopt(false)}>存为动画</Button>
      <Button disabled={locked || !valid} onClick={() => void adopt(true)}>动画入镜</Button>
      {status && <span role="status">{status}</span>}
      {error && <span role="alert">{error}</span>}
    </div>
  </section>;
}