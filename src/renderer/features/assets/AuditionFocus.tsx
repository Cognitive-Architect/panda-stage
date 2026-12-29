import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { Button } from '../../ui';
import type { Lane, Pair, Sample } from './auditionClock';
import type { auditionDifferences, Traces } from './auditionDifferences';
import { followRegion, sourceBox, type Point, type Region, type Track } from './auditionTracking';

const empty = (): Traces => [[undefined, undefined], [undefined, undefined]];
const lanes = [0, 1] as const;
type Pending = '跟踪中' | '请重新圈选' | undefined;
export function useAuditionFocus(samples: Pair<Map<number, Sample | null>>) {
  const [open, setOpen] = useState(false);
  const [role, setRole] = useState<Lane>(0);
  const [tracks, setTracks] = useState(empty);
  const [status, setStatus] = useState<Pair<Pending>>([undefined, undefined]);
  const versions = useRef([0, 0]);
  useEffect(() => {
    const counters = versions.current;
    return () => { counters[0]!++; counters[1]!++; };
  }, []);
  function clear() {
    for (const i of lanes) versions.current[i]!++;
    setStatus([undefined, undefined]); setTracks(empty()); setOpen(false); setRole(0);
  }
  async function mark(i: Lane, frame: number, area: Region) {
    const token = ++versions.current[i]!;
    const live = () => token === versions.current[i];
    function message(value: Pending) {
      setStatus(old => { const next: Pair<Pending> = [...old]; next[i] = value; return next; });
    }
    message('跟踪中');
    const track = await followRegion(samples[i], frame, area, live).catch(() => undefined);
    if (!live()) return;
    message(track ? undefined : '请重新圈选');
    setTracks(old => {
      const next: Traces = [[...old[0]], [...old[1]]];
      next[i][role] = track;
      return next;
    });
  }
  return { open, setOpen, role, setRole, tracks, status, mark, clear };
}

export function FocusPick({ sample, style, tracks, pick, freeze }: {
  sample: Sample; style: CSSProperties; tracks: Pair<Track | undefined>; pick(region: Region): void; freeze(): void;
}) {
  const [drag, setDrag] = useState<Point>();
  const [preview, setPreview] = useState<Region>();
  const box = sourceBox(sample);
  const local = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: box.x + box.width * (e.clientX - r.left) / r.width, y: box.y + box.height * (e.clientY - r.top) / r.height };
  };
  const area = (start: Point, end: Point) => {
    const size = Math.max(Math.abs(start.x - end.x), Math.abs(start.y - end.y));
    return size < box.height * 0.02 ? { ...start, size: box.height * 0.14 }
      : { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2, size };
  };
  const location = ({ x, y, size }: Region) => ({
    left: 100 * (x - size / 2 - box.x) / box.width + '%', top: 100 * (y - size / 2 - box.y) / box.height + '%',
    width: 100 * size / box.width + '%', height: 100 * size / box.height + '%',
  });
  return <div className="arsenal-focus-pick" style={style} onPointerDown={e => {
    if (e.button !== 0) return;
    freeze(); e.currentTarget.setPointerCapture?.(e.pointerId); setDrag(local(e));
  }} onPointerMove={e => { if (drag) setPreview(area(drag, local(e))); }}
    onPointerCancel={() => { setDrag(undefined); setPreview(undefined); }}
    onPointerUp={e => { if (drag) pick(area(drag, local(e))); setDrag(undefined); setPreview(undefined); }}>
    {preview && <i style={location(preview)} />}
    {tracks.map((track, i) => {
      const at = track?.points.get(sample.frameIndex);
      return at && track ? <i key={i} data-role={i} data-lost={at.source === '失跟'} style={location({ ...at, size: track.region.size })} /> : null;
    })}
  </div>;
}

export function FocusView({ track, sample, pending }: { track?: Track; sample?: Sample; pending?: Pending }) {
  const point = sample && track?.points.get(sample.frameIndex);
  if (!track || !sample || !point) return <div className="arsenal-focus-zoom"><output>{pending ?? (track ? '本帧未查' : '圈选局部')}</output></div>;
  const box = sourceBox(sample), size = track.region.size * 1.3;
  return <div className="arsenal-focus-zoom">
    <img src={'data:image/png;base64,' + sample.pngBase64} alt="局部放大" style={{
      left: 50 + (box.x - point.x) / size * 100 + '%', top: 50 + (box.y - point.y) / size * 100 + '%',
      width: box.width / size * 100 + '%', height: box.height / size * 100 + '%',
    }} />
    <output title={track.part}>{pending ?? (point.source === '失跟' ? '失跟 · 可重圈' : point.source)}</output>
  </div>;
}

export function DifferenceControls({ results, eventMs, jump, align }: {
  results: ReturnType<typeof auditionDifferences>; eventMs?: number;
  jump(frames: Pair<number>): void; align(): void;
}) {
  return <div className="arsenal-audition-tools">
    <output>已查 {results.checked} · 未查 {results.missed}{results.sparse && ' · 抽样'} · 接触 {results.contactFrames || '未查'}</output>
    <Button variant="secondary" onClick={align}>{eventMs === undefined ? '标记事件' :
      '事件 · ' + (eventMs > 0 ? 'A 晚 ' : eventMs < 0 ? 'B 晚 ' : '相差 ') + Math.round(Math.abs(eventMs)) + ' ms'}</Button>
    {[...results.results].map(([kind, diff]) => <span key={kind} className="arsenal-focus-difference">
      {kind}
      {(['first', 'peak'] as const).map(key => {
        const { frames, value } = diff[key];
        return <Button key={key} variant="secondary" onClick={() => jump(frames)}
          title={['姿势', '位移', '握点滑动'].includes(kind) ? '相差约身高的 ' + value.toFixed(1) + '%' : '回看源帧'}>
          {key === 'first' ? '首次' : '最大'} {frames[0] + 1}/{frames[1] + 1}
        </Button>;
      })}
    </span>)}
  </div>;
}
