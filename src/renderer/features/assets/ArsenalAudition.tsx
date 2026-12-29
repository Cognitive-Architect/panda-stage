import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Pause, Play, X } from 'lucide-react';
import { Button, IconButton } from '../../ui';
import { measureImageVisibleBounds } from '../characters/measureImageVisibleBounds';
import type { Invoke } from './FlaPictureGrid';
import { comparisonBox } from './ArsenalCompare';
import { auditionClock, auditionTime, describeSample, type Clock, type Lane, type Pair, type Sample, type SyncMode } from './auditionClock';
import type { MotionItem } from './useArsenalMotion';
import { useAuditionFrames } from './useAuditionFrames';
import { DifferenceControls, FocusPick, FocusView, useAuditionFocus } from './AuditionFocus';
import { auditionDifferences } from './auditionDifferences';
import { sourceBox as bounds } from './auditionTracking';
import './arsenal-audition.css';

const lanes = [0, 1] as const;
const names = ['A', 'B'];
function pair<T>(fn: (i: Lane) => T): Pair<T> { return [fn(0), fn(1)]; }
type Props = {
  invoke: Invoke; cards: Pair<MotionItem>; disabled: boolean;
  onLocate?(card: MotionItem, frame: number): void;
  onStart(): void;
};

export function ArsenalAudition(props: Props) {
  const [open, setOpen] = useState(false);
  useEffect(() => { if (props.disabled) setOpen(false); }, [props.disabled]);
  return <>
    <Button variant="secondary" disabled={props.disabled} onClick={() => { props.onStart(); setOpen(true); }}>动态试镜</Button>
    {open && !props.disabled && <AuditionPlayer {...props} close={() => setOpen(false)} />}
  </>;
}

type Anchor = { frame: number; rect: ReturnType<typeof bounds>; area: { x: number; y: number; width: number; height: number } };
const full = { x: 0, y: 0, width: 1, height: 1 };

/** Project each cropped native raster relative to *one* standing pose.
 * The stored ground is never recomputed during playback. */
export function auditionLayout(anchors: Pair<Anchor>, samples: Pair<ReadonlyMap<number, Sample | null>>, original: boolean,
  ground: Pair<number>, heights: Pair<number>) {
  const subject = (i: Lane) => {
    const { area, rect } = anchors[i];
    const factor = heights[i] > 0 ? heights[i] / (rect.height * area.height) : 1;
    return { area, width: rect.width * factor, height: rect.height * factor };
  };
  const project = pair(i => {
    const { left, top, width, height } = comparisonBox(subject(i), subject(i === 0 ? 1 : 0), original);
    const ref = anchors[i].rect;
    const x = width / ref.width, y = height / ref.height;
    return (sample?: Sample) => {
      const now = bounds(sample);
      return { width: now.width * x, height: now.height * y, left: left - 50 + (now.x - ref.x) * x,
        top: top - 98 + (now.y - ref.y - ground[i]) * y };
    };
  });
  // Leave headroom for a jump once for the whole comparison. Static full
  // stage rectangles need no extra padding around their transparent margins.
  let scale = 0.78;
  for (const i of lanes) for (const sample of samples[i].values()) {
    if (!sample) continue;
    const { left, top, width, height } = project[i](sample);
    const box = bounds(sample), ref = anchors[i].rect;
    const area = box.x === ref.x && box.y === ref.y && box.width === ref.width && box.height === ref.height
      ? anchors[i].area : full;
    scale = Math.min(scale, 47 / Math.max(1, -(left + area.x * width), left + (area.x + area.width) * width),
      83 / Math.max(1, -(top + area.y * height)), 11 / Math.max(1, top + (area.y + area.height) * height));
  }
  return (index: Lane, sample?: Sample) => {
    const { left, top, width, height } = project[index](sample);
    return { width: width * scale + '%', height: height * scale + '%', left: 50 + left * scale + '%', top: 86 + top * scale + '%' };
  };
}

function AuditionPlayer({ invoke, cards: selected, close, onLocate }: Props & { close(): void }) {
  const [cards] = useState(selected);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current!;
    if (node.showModal) node.showModal(); else node.open = true;
    return () => node.close?.();
  }, []);
  const { ready, progress, samples, request } = useAuditionFrames(cards, invoke);
  const focus = useAuditionFocus(samples);
  const first = useMemo(() => pair(i => [...samples[i].values()].find((f): f is Sample => !!f)), [samples]);
  const [saved, setSaved] = useState<Pair<Anchor | undefined>>([undefined, undefined]);
  const [ground, setGround] = useState<Pair<number>>([0, 0]);
  const [heights, setHeights] = useState<Pair<number>>([0, 0]);
  const [original, setOriginal] = useState(false);
  const [basis, setBasis] = useState<Lane>(0);
  const [events, setEvents] = useState<Pair<number>>([0, 0]);
  const [marked, setMarked] = useState(false);
  const [mode, setMode] = useState<SyncMode>('time');
  const [speed, setSpeed] = useState(1);
  const [loop, setLoop] = useState<'none' | 'all' | 'range'>('none');
  const [range, setRange] = useState([0, cards[0].frameCount - 1]);
  const [time, setTime] = useState<Pair<number>>([0, 0]);
  const [playing, setPlaying] = useState<{ start: number; from: Pair<number> }>();
  const sources = useMemo(() => pair<Clock>(i => ({ count: cards[i].frameCount,
    fps: first[i]?.fps ?? 24, event: events[i] })), [cards, first, events]);
  const clock = useMemo(() => auditionClock(sources, mode), [sources, mode]);
  const positions = pair(i => clock.sample(i, time[i]));
  const frames = pair(i => positions[i].frame);
  const shown = pair(i => {
    const sample = samples[i].get(frames[i]);
    if (sample !== undefined) return sample ?? undefined;
    // During coarse playback hold the last *sampled* image; the text below
    // distinguishes its real source frame from this point on the clock.
    return [...samples[i].values()].reduce<Sample | undefined>((prev, f) =>
      f && f.frameIndex < frames[i] && (!prev || f.frameIndex > prev.frameIndex) ? f : prev, undefined);
  });
  const anchors = useMemo(() => pair(i => saved[i] ?? { frame: first[i]?.frameIndex ?? 0, area: full, rect: bounds(first[i]) }), [saved, first]);
  const layout = useMemo(() => auditionLayout(anchors, samples, original, ground, heights), [anchors, samples, original, ground, heights]);
  const comparison = useMemo(() => focus.tracks.every(track => track[0]) ?
    auditionDifferences(sources, mode, samples, focus.tracks, pair(i => {
      const { area, rect } = anchors[i];
      return { x: rect.x + rect.width * (area.x + area.width / 2),
        y: rect.y + rect.height * (area.y + area.height) + ground[i], height: rect.height * area.height };
    })) : undefined, [sources, mode, samples, focus.tracks, anchors, ground]);
  const images = useRef<Pair<HTMLImageElement | null>>([null, null]);
  function calibrate(i: Lane, image: HTMLImageElement) {
    const sample = shown[i];
    if (!sample || !image.complete || !image.naturalWidth) return;
    const area = measureImageVisibleBounds(image) ?? full;
    setSaved(old => pair(k => i === k ? { frame: sample.frameIndex, area, rect: bounds(sample) } : old[k]));
  }
  const independent = mode === 'individual';
  const begin = loop === 'range' ? clock.at(basis, range[0]!) : 0;
  const until = loop === 'range' ? clock.at(basis, range[1]! + 1)
    : independent ? clock.at(basis, sources[basis].count) : clock.duration;
  function toggle() {
    if (playing) { setPlaying(undefined); for (const i of lanes) request(i, frames[i]); return; }
    const initial = time[basis] >= until || time[basis] < begin ? begin : time[basis];
    setPlaying({ start: performance.now(), from: pair(i => independent && i !== basis ? time[i] : initial) });
  }
  useEffect(() => {
    if (!playing) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const elapsed = (performance.now() - playing.start) * speed;
      const next = auditionTime(playing.from[basis] + elapsed, begin, until, loop !== 'none');
      setTime(pair(i => independent && i !== basis ? playing.from[i] : next.time));
      if (next.done) { setPlaying(undefined); return; }
      timer = setTimeout(tick, Math.max(8, 500 / Math.max(sources[0].fps, sources[1].fps) / speed));
    };
    tick();
    return () => clearTimeout(timer);
  }, [playing, basis, speed, begin, until, loop, independent, sources]);
  function seek(i: Lane, frame: number) {
    setPlaying(undefined);
    const ms = clock.at(i, Math.max(0, Math.min(sources[i].count - 1, Math.round(frame))));
    const next = pair(k => independent && k !== i ? time[k] : ms);
    setTime(next);
    for (const k of lanes) {
      const target = clock.sample(k, next[k]).frame;
      request(k, target);
    }
  }
  function sync(next: SyncMode, markers = events) {
    setPlaying(undefined); setMode(next); setEvents(markers);
    if (markers !== events) setMarked(true);
    const adjusted = auditionClock(pair(i => ({ ...sources[i], event: markers[i] })), next);
    setTime(pair(i => next === 'individual' ? adjusted.at(i, frames[i]) : adjusted.at(basis, frames[basis])));
  }
  function master(i: Lane) {
    setPlaying(undefined); setBasis(i); setRange([0, sources[i].count - 1]);
  }
  function review(targets: Pair<number>, event = false) {
    setPlaying(undefined);
    const next = event ? 'event' : mode;
    const aligned = auditionClock(sources, next);
    const slower = sources[0].fps <= sources[1].fps ? 0 : 1;
    setMode(next);
    setTime(pair(i => next === 'individual' ? aligned.at(i, targets[i]) : aligned.at(slower, targets[slower])));
    for (const i of lanes) request(i, targets[i]);
  }
  return <dialog ref={dialog} className="arsenal-audition" aria-label="双人动态试镜" onCancel={close}
    onKeyDown={e => { if (e.key === 'Escape' || e.key === 'Tab') e.stopPropagation(); }}>
    <div className="arsenal-audition-tools">
      <strong>动态试镜</strong>
      <select aria-label="试镜同步" value={mode} onChange={e => sync(e.target.value as SyncMode)}>
        <option value="time">同起原速</option><option value="event">事件同步</option>
        <option value="progress">进度同步</option><option value="individual">独立播放</option>
      </select>
      <select aria-label="试镜基准" value={basis} onChange={e => master(Number(e.target.value) as Lane)}>
        {lanes.map(i => <option value={i} key={i}>{names[i]} {independent ? '单独播放' : '为基准'}</option>)}
      </select>
      <Button variant="secondary" onClick={() => setOriginal(!original)}>{original ? '原尺寸' : '等高'}</Button>
      <Button variant="secondary" disabled={!ready} aria-pressed={focus.open} onClick={() => {
        if (focus.open) focus.clear();
        else { setPlaying(undefined); focus.setOpen(true); }
      }}>{focus.open ? '取消放大' : '跟随放大'}</Button>
      {focus.open && <select aria-label="圈选位置" value={focus.role} onChange={e => focus.setRole(Number(e.target.value) as Lane)}>
        <option value={0}>圈选局部</option><option value={1}>圈选接触物</option>
      </select>}
      {!ready && <output>读取 {progress}</output>}
      <IconButton aria-label="退出动态试镜" variant="secondary" icon={<X size={16} />} onClick={close} />
    </div>
    <div className="arsenal-audition-pair">{lanes.map(i => {
      const sample = shown[i], status = describeSample(samples[i], frames[i]);
      const card = cards[i];
      return <section key={i} aria-label={'试镜 ' + names[i]} data-focusing={focus.open}>
        <strong title={card.candidate.relativePath}>{names[i]} · {card.candidate.libraryItemName}</strong>
        <div className="arsenal-audition-stage">
          {sample && <img alt={'试镜 ' + names[i] + ' 源帧 ' + (sample.frameIndex + 1)} draggable={false}
            ref={image => { images.current[i] = image; }} onLoad={e => { if (!saved[i]) calibrate(i, e.currentTarget); }}
            style={layout(i, sample)} src={'data:image/png;base64,' + sample.pngBase64} />}
          {focus.open && sample && <FocusPick sample={sample} style={layout(i, sample)} tracks={focus.tracks[i]} freeze={() => setPlaying(undefined)}
            pick={region => { setPlaying(undefined); void focus.mark(i, sample.frameIndex, region); }} />}
          <output>{positions[i].ended ? '已结束 · ' : positions[i].waiting ? '等待 · ' : ''}
            {ready ? status : ''}{status && sample && status === '预览抽帧' ? ' · 显示 ' + (sample.frameIndex + 1) : ''}</output>
        </div>
        {focus.open && <FocusView track={focus.tracks[i][focus.role]} pending={focus.status[i]} sample={sample} />}
        <div className="arsenal-audition-tools">
          <input aria-label={names[i] + ' 源帧'} type="number" min={1} max={card.frameCount} value={frames[i] + 1}
            disabled={!ready} onChange={e => seek(i, Number(e.target.value) - 1)} />
          <span>/ {card.frameCount} · {first[i]?.fps ?? '参考 24'} fps</span>
          {onLocate && <Button variant="secondary" disabled={!ready} onClick={() => {
            close(); onLocate(card, frames[i]);
          }}>回原片</Button>}
          {mode === 'event' && <label>事件<input aria-label={names[i] + ' 事件帧'} type="number" min={1} max={card.frameCount}
            value={events[i] + 1} onChange={e => sync(mode, pair(k => k === i ?
              Math.max(0, Math.min(card.frameCount - 1, Math.round(Number(e.target.value)) - 1)) : events[k]))} /></label>}
        </div>
        <details><summary>校准 · 第 {anchors[i].frame + 1} 帧</summary>
          <div className="arsenal-audition-tools">
            <Button variant="secondary" disabled={!ready || !!playing || sample?.frameIndex !== frames[i]}
              onClick={() => { if (images.current[i]) calibrate(i, images.current[i]); }}>以此帧定比例</Button>
            <label>地面偏移<input type="number" value={ground[i]} aria-label={names[i] + ' 地面偏移'}
              onChange={e => setGround(pair(k => k === i ? Number(e.target.value) : ground[k]))} /></label>
            <label>身高<input type="number" placeholder="自动" min={1} value={heights[i] || ''} aria-label={names[i] + ' 指定身高'}
              onChange={e => { setHeights(pair(k => k === i ? Math.max(0, Number(e.target.value)) : heights[k])); setOriginal(true); }} /></label>
          </div>
        </details>
      </section>;
    })}</div>
    <div className="arsenal-audition-tools">
      <IconButton variant="secondary" aria-label="试镜上一帧" disabled={!ready || frames[basis] === 0}
        onClick={() => seek(basis, frames[basis] - 1)} icon={<ChevronLeft size={16} />} />
      <IconButton variant="secondary" aria-label={playing ? '暂停试镜' : '播放试镜'} disabled={!ready || !first.some(Boolean)}
        onClick={toggle} icon={playing ? <Pause size={16} /> : <Play size={16} />} />
      <IconButton variant="secondary" aria-label="试镜下一帧" disabled={!ready || frames[basis] + 1 >= sources[basis].count}
        onClick={() => seek(basis, frames[basis] + 1)} icon={<ChevronRight size={16} />} />
      <input type="range" aria-label="试镜源帧" min={0} max={sources[basis].count - 1} value={frames[basis]}
        disabled={!ready} onChange={e => seek(basis, Number(e.target.value))} />
      <select aria-label="试镜速度" value={speed} onChange={e => {
        if (playing) setPlaying({ start: performance.now(), from: time });
        setSpeed(Number(e.target.value));
      }}>{[1, 0.5, 0.25].map(rate => <option key={rate} value={rate}>{rate}×</option>)}</select>
      <select aria-label="试镜循环" value={loop} onChange={e => { setPlaying(undefined); setLoop(e.target.value as typeof loop); }}>
        <option value="none">播一次</option><option value="all">{independent ? '单段循环' : '整组循环'}</option><option value="range">区间循环</option>
      </select>
      {loop === 'range' && lanes.map(i => <input type="number" key={i} aria-label={i ? '循环止帧' : '循环起帧'}
        disabled={!!playing} min={1} max={sources[basis].count} value={range[i]! + 1} onChange={e => {
          const n = Math.min(sources[basis].count, Math.max(1, Math.round(Number(e.target.value)))) - 1;
          setRange(i ? [Math.min(range[0]!, n), n] : [n, Math.max(range[1]!, n)]);
        }} />)}
    </div>
    {focus.open && comparison && <DifferenceControls results={comparison} jump={review}
      eventMs={marked ? events[0] * 1000 / sources[0].fps - events[1] * 1000 / sources[1].fps : undefined}
      align={() => marked ? review(events, true) : sync('event', frames)} />}
  </dialog>;
}
