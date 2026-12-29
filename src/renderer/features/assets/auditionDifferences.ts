import { auditionClock, describeSample, type Clock, type Lane, type Pair, type Sample, type SyncMode } from './auditionClock';
import type { Point, Track } from './auditionTracking';

export type Traces = Pair<Pair<Track | undefined>>;
type Evidence = { frames: Pair<number>; value: number };
type Difference = { first: Evidence; peak: Evidence };
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const minus = (a: Point, b: Point) => ({ x: a.x - b.x, y: a.y - b.y });

/** Compare at shared instants, not ordinal frame numbers or player ticks.
 * Local change and displacement are cues for review, not artistic verdicts. */
export function auditionDifferences(sources: Pair<Clock>, mode: SyncMode, samples: Pair<ReadonlyMap<number, Sample | null>>,
  tracks: Traces, reference: Pair<Point & { height: number }>) {
  const clock = auditionClock(sources, mode === 'individual' ? 'time' : mode);
  const results = new Map<string, Difference>();
  const note = (kind: string, frames: Pair<number>, value: number, minimum: number) => {
    if (value < minimum) return;
    const next = { frames, value }, prior = results.get(kind);
    if (!prior) results.set(kind, { first: next, peak: next });
    else if (value > prior.peak.value) prior.peak = next;
  };
  function read(i: Lane, frame: number, mark: Lane = 0) {
    const row = tracks[i][mark]?.points.get(frame);
    if (!row || row.source === '失跟') return;
    const ref = reference[i];
    return { x: (row.x - ref.x) / ref.height, y: (row.y - ref.y) / ref.height, change: row.change ?? 0 };
  }
  const contact = (i: Lane, frame: number) => {
    const hand = read(i, frame), prop = read(i, frame, 1);
    return hand && prop ? minus(hand, prop) : undefined;
  };
  const base = (i: Lane) => mode === 'event' || sources.some(s => s.event) ? sources[i].event : tracks[i][1]?.start ?? 0;
  const initial = [contact(0, base(0)), contact(1, base(1))] as const;
  const slow: Lane = sources[0].fps <= sources[1].fps ? 0 : 1;
  let checked = 0, missed = 0, contactFrames = 0;
  let prior: Pair<Point> | undefined;
  for (const i of [...samples[slow].keys()].sort((a, b) => a - b)) {
    const ms = clock.at(slow, i);
    const a = clock.sample(0, ms), b = clock.sample(1, ms);
    if (a.ended || b.ended || a.waiting || b.waiting) continue;
    const frames: Pair<number> = [a.frame, b.frame];
    const u = read(0, a.frame), v = read(1, b.frame);
    const x = samples[0].get(a.frame), y = samples[1].get(b.frame);
    if (x && y) {
      const pauses = [describeSample(samples[0], a.frame), describeSample(samples[1], b.frame)];
      if (pauses[0] !== pauses[1] && pauses.includes('源时间轴停帧')) note('停顿', frames, 1, 1);
    }
    if (!x || !y || !u || !v) {
      if (x === null || y === null || tracks.some((row, k) => row[0]?.points.get(frames[k]!)?.source === '失跟'))
        note('画面或失跟', frames, 1, 1);
      prior = undefined; missed++; continue;
    }
    checked++;
    note('姿势', frames, distance(u, v) * 100, 3);
    if (prior) note('位移', frames, distance(minus(u, prior[0]), minus(v, prior[1])) * 100, 2);
    prior = [u, v];
    note('局部变化', frames, Math.abs(u.change - v.change), 8);
    if (initial[0] && initial[1] && a.frame >= base(0) && b.frame >= base(1)) {
      const left = contact(0, a.frame), right = contact(1, b.frame);
      if (left && right) {
        contactFrames++;
        note('握点滑动', frames, distance(minus(left, initial[0]), minus(right, initial[1])) * 100, 1.5);
      }
    }
  }
  return { checked, missed, contactFrames, results, sparse: sources.some((s, i) => samples[i]!.size < s.count) };
}
