import type { FlaLibraryResult } from '../../../shared/fla-library-api';

export type Sample = Extract<FlaLibraryResult, { kind: 'motion' }>;
export type Lane = 0 | 1;
export type Pair<T> = [T, T];
export type SyncMode = 'time' | 'event' | 'progress' | 'individual';
export type Clock = { count: number; fps: number; event: number };
export type FrameTime = { frame: number; ended: boolean; waiting: boolean };

/** One continuous group clock. The chosen actor changes single stepping,
 * never the other source's authored frame rate. Ranges are end-exclusive. */
export function auditionClock(sources: Pair<Clock>, mode: SyncMode) {
  const native = sources.map(s => s.count * 1000 / s.fps);
  const events = sources.map(s => 1000 * s.event / s.fps);
  const offset = (i: Lane) => mode === 'event' ? Math.max(...events) - events[i]! : 0;
  const duration = Math.max(native[0]! + offset(0), native[1]! + offset(1));
  const unit = (i: Lane) => mode === 'progress' ? duration / sources[i].count : 1000 / sources[i].fps;
  const at = (i: Lane, frame: number) => offset(i) + frame * unit(i);
  const sample = (i: Lane, ms: number): FrameTime => {
    const n = Math.floor((ms - offset(i)) / unit(i) + 1e-8);
    return { frame: Math.max(0, Math.min(sources[i].count - 1, n)), waiting: n < 0, ended: n >= sources[i].count };
  };
  return { at, sample, duration };
}

export function auditionTime(elapsed: number, from: number, until: number, loop: boolean) {
  const t = Math.max(from, elapsed);
  if (t < until || until <= from) return { time: t, done: false };
  return loop ? { time: from + (t - from) % (until - from), done: false } : { time: until, done: true };
}

export function previewFrames(count: number, limit = 96) {
  const stride = Math.max(1, Math.ceil((count - 1) / (limit - 1)));
  const frames: number[] = [];
  for (let next = 0; next < count - 1; next += stride) frames.push(next);
  return [...frames, count - 1];
}

export function describeSample(samples: ReadonlyMap<number, Sample | null>, frame: number) {
  const current = samples.get(frame);
  if (current === null) return '源帧未读到';
  if (!current) return '预览抽帧';
  const previous = samples.get(frame - 1);
  if (previous && current.pngBase64 === previous.pngBase64 &&
      JSON.stringify(current.sourceRect) === JSON.stringify(previous.sourceRect))
    return current.heldSpan ? '源时间轴停帧' : '画面重复';
  return '';
}
