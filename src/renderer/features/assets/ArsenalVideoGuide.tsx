import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import type { ReferenceMediaRange } from '../../../shared/asset-import-api';
import type { VideoMotionFrame as Frame } from '../../../shared/fla-library-api';
import type { VideoPicture } from '../../../shared/video-picture';
import { Button, IconButton } from '../../ui';
import type { MediaControls } from './ArsenalMedia';
import { VideoPictureView } from './VideoPictureView';
import { conditions, criteria, describeVideoMotion, videoMatches, videoRange, videoReference, type Filters, type VideoSelection } from './videoGuide';
import './arsenal-video-guide.css';

type Props = Pick<MediaControls, 'invoke' | 'locked'> & {
  relativePath: string; sourceVersion: string; range?: ReferenceMediaRange;
  initial?: VideoSelection; confirm(value: VideoSelection): void; close(): void;
};
type Analysis = { frames: Frame[]; version: string; partial: boolean };

export function ArsenalVideoGuide(props: Props) {
  const { invoke, relativePath, sourceVersion, range, close } = props;
  const [analysis, setAnalysis] = useState<Analysis>();
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current!;
    if (node.showModal) node.showModal(); else node.open = true;
    return () => node.close?.();
  }, []);
  useEffect(() => {
    let active = true;
    async function inspect(referenceRange?: ReferenceMediaRange) {
      const result = await invoke({ kind: 'media-preview', relativePath, sourceVersion, verifyVideo: true,
        videoCue: 'analysis', ...(referenceRange && { referenceRange }) });
      if (!active) return;
      if (result?.kind !== 'media-preview' || !result.videoSourceVersion) throw Error('来源已变化或不可读，请重新选择。');
      const frames = result.videoCueResult?.frames;
      if (frames?.length) {
        setAnalysis({ frames, version: result.videoSourceVersion, partial: !!referenceRange });
      } else if (!referenceRange && range) await inspect(range);
      else throw Error('未能读取各画格，可先选较短片段或按秒取用。');
    }
    void inspect().catch(e => { if (active) setError(e instanceof Error ? e.message : '无法核对视频。'); });
    return () => { active = false; };
  }, [invoke, relativePath, sourceVersion, range]);
  return <dialog ref={dialog} className="arsenal-video-guide" aria-label="动作与运镜" onCancel={close}
    onKeyDown={e => { if (e.key === 'Escape' || e.key === 'Tab') e.stopPropagation(); }}>
    <div className="arsenal-video-heading"><strong>动作与运镜</strong><span title={relativePath}>{relativePath}</span>
      <IconButton aria-label="退出视频回看" variant="secondary" icon={<X size={16} />} onClick={close} />
    </div>
    {analysis ? <Review {...props} {...analysis} /> : <output role={error ? 'alert' : 'status'}>{error || '正在核对原片'}</output>}
  </dialog>;
}

function Review({ invoke, locked, relativePath, range, initial, confirm, frames, version, partial }: Props & Analysis) {
  const [filters, setFilters] = useState<Filters>({});
  const [first, setFirst] = useState(() => Math.max(0, range ? frames.findIndex(f => f.endMs > range.startMs) : 0));
  const [last, setLast] = useState(() => {
    const after = range ? frames.findIndex(f => f.startMs >= range.endMs) : -1;
    return after < 0 ? frames.length - 1 : Math.max(first, after - 1);
  });
  const [cursor, setCursor] = useState(first);
  const [trim, setTrim] = useState<Partial<ReferenceMediaRange> | undefined>(range);
  const [pose, setPose] = useState(() => initial?.pose ? frames.findIndex(f => f.endMs > initial.pose!.startMs) : -1);
  const [picture, setPicture] = useState<VideoPicture>(initial?.picture ?? {});
  const [view, setView] = useState<{ index: number; png?: string }>();
  const frame = frames[cursor]!;
  const selected = useMemo(() => videoReference(frames, first, last, trim), [frames, first, last, trim]);
  const matches = useMemo(() => videoMatches(frames, filters), [frames, filters]);
  const labels = describeVideoMotion(frame, frames[cursor - 1]);
  const inRange = cursor >= first && cursor <= last;
  const marked = pose >= first && pose <= last ? videoRange(frames, pose, pose, selected?.range) : undefined;
  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      const referenceRange = videoRange(frames, cursor, cursor);
      if (!referenceRange) { setView({ index: cursor }); return; }
      void invoke({ kind: 'media-preview', relativePath, sourceVersion: version, referenceRange, verifyVideo: true })
        .then(result => {
          if (active) setView({ index: cursor, png: result?.kind === 'media-preview' && result.videoSourceVersion === version
            ? result.pngBase64 : undefined });
        }).catch(() => { if (active) setView({ index: cursor }); });
    }, 100);
    return () => { active = false; clearTimeout(timer); };
  }, [cursor, invoke, relativePath, version, frames]);
  function change(nextFirst: number, nextLast: number, reset = false) {
    setTrim(reset ? undefined : {
      startMs: first === nextFirst ? trim?.startMs : undefined, endMs: last === nextLast ? trim?.endMs : undefined,
    });
    setFirst(nextFirst); setLast(nextLast);
    if (pose < nextFirst || pose > nextLast) setPose(-1);
  }
  const next = (i: number) => setCursor(Math.max(0, Math.min(frames.length - 1, i)));
  return <>
    <div className="arsenal-video-controls">{conditions.map(key =>
      <select aria-label={key} key={key} value={filters[key] ?? ''} onChange={e => setFilters({ ...filters, [key]: e.target.value })}>
        <option value="">{key}</option>
        {[...criteria[key], '未知'].map(label => <option key={label} value={label}>{key} · {label}</option>)}
      </select>)}
    </div>
    {Object.values(filters).some(Boolean) && <div className="arsenal-video-hits">
      {!matches.length && <span>未找到符合条件的画格</span>}
      {matches.map(m => <Button key={m.first} variant="secondary" onClick={() => {
        setCursor(m.first); change(m.first, m.last, true);
      }}>{m.first + 1}{m.first !== m.last && '–' + (m.last + 1)} 帧</Button>)}
    </div>}
    <div className="arsenal-video-columns">
      <div>
        {view?.index === cursor && view.png ? <VideoPictureView png={view.png} picture={picture}
          onCrop={crop => setPicture({ ...picture, crop })} />
          : <div className="arsenal-video-pictures">{view?.index === cursor ? '本帧未读到' : '读取中'}</div>}
        <div className="arsenal-video-controls">
          <IconButton variant="secondary" aria-label="原片上一帧" icon={<ChevronLeft size={16} />}
            disabled={cursor <= 0} onClick={() => next(cursor - 1)} />
          <input aria-label="回看原片" type="range" min={0} max={frames.length - 1} value={cursor} onChange={e => next(Number(e.target.value))} />
          <IconButton variant="secondary" aria-label="原片下一帧" icon={<ChevronRight size={16} />}
            disabled={cursor === frames.length - 1} onClick={() => next(cursor + 1)} />
          <output>{partial ? '段内 ' : ''}{cursor + 1}/{frames.length} · {(frame.startMs / 1000).toFixed(3)} 秒{!inRange && ' · 段外'}</output>
        </div>
        <div className="arsenal-video-controls">
          <Button variant="secondary" onClick={() => change(cursor, Math.max(cursor, last))}>设为起点</Button>
          <Button variant="secondary" onClick={() => change(Math.min(cursor, first), cursor)}>设为终点</Button>
          <Button variant="secondary" aria-pressed={pose === cursor} disabled={!inRange}
            onClick={() => setPose(pose === cursor ? -1 : cursor)}>{marked ? '姿势 · ' + (pose + 1) : '标记姿势'}</Button>
          <Button variant="secondary" aria-pressed={!!picture.crop} title="在原画格拖框取局部"
            onClick={() => setPicture({ ...picture, crop: picture.crop ? undefined : {
              left: 0.25, top: 0.25, right: 0.75, bottom: 0.75,
            } })}>{picture.crop ? '取消取局部' : '取局部'}</Button>
          <Button variant="secondary" aria-pressed={!!picture.removeGreen} title="去除偏绿像素，核对绿色衣物和边缘"
            onClick={() => setPicture({ ...picture, removeGreen: picture.removeGreen ? undefined : true })}>去绿</Button>
        </div>
      </div>
      <aside>
        <strong>第 {cursor + 1} 帧</strong>
        <dl>{conditions.map(key => <div key={key}><dt>{key}</dt><dd>{labels[key] ?? '未知'}</dd></div>)}</dl>
        <small>相邻画格变化 {frame.changed === undefined ? '未知' : (100 * frame.changed).toFixed(1) + '%'}
          {frame.background && ' · 背景缩放 ' + (frame.background.scale * 100).toFixed(0) + '%'}
          {frame.green !== undefined && ' · 偏绿 ' + Math.round(frame.green * 100) + '%'}</small>
        {selected && <>
          <strong>选段参考 · {first + 1}–{last + 1}</strong>
          <div className="arsenal-video-charts">
            {selected.path.includes('L') ? <svg viewBox="0 0 100 60" aria-label="移动轨迹" role="img"><path d={selected.path} /></svg>
              : <span>轨迹未知</span>}
            <svg viewBox="0 0 100 25" aria-label="节奏" role="img"><path d={selected.beats} /></svg>
          </div>
          <small>轨迹 · 节奏{selected.unknown > 0 && ' · 未查 ' + selected.unknown} · {selected.camera.join(' → ')}</small>
          <div className="arsenal-video-hits" aria-label="关键姿势">
            {selected.poses.map(i => <Button key={i} variant="secondary" onClick={() => next(i)}>第 {i + 1} 帧</Button>)}
          </div>
        </>}
      </aside>
    </div>
    <footer className="arsenal-video-controls">
      <label>起帧 <input key={'start' + first} type="number" aria-label="视频起帧" min={1} max={frames.length} defaultValue={first + 1}
        onBlur={e => {
          const i = Math.min(last, Math.max(0, Math.round(Number(e.target.value)) - 1));
          e.target.value = String(i + 1); change(i, last); next(i);
        }} /></label>
      <label>止帧 <input key={'end' + last} type="number" aria-label="视频止帧" min={1} max={frames.length} defaultValue={last + 1}
        onBlur={e => {
          const i = Math.max(first, Math.min(frames.length - 1, Math.round(Number(e.target.value)) - 1));
          e.target.value = String(i + 1); change(first, i); next(i);
        }} /></label>
      <Button variant="secondary" onClick={() => change(0, frames.length - 1, true)}>重置区间</Button>
      <output>{selected ? selected.range.startMs + '–' + selected.range.endMs + ' ms' : '请选择可用区间'}</output>
      <Button disabled={!selected || locked} onClick={() => {
        if (selected) confirm({ sourceVersion: version, range: selected.range, first, last, partial, pose: marked,
          picture: picture.crop || picture.removeGreen ? picture : undefined });
      }}>预览这一段</Button>
    </footer>
  </>;
}
