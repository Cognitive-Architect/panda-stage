import type { ReferenceMediaRange } from '../../../shared/asset-import-api';
import type { VideoMotionFrame as Frame } from '../../../shared/fla-library-api';
import type { VideoPicture } from '../../../shared/video-picture';

export type VideoSelection = {
  sourceVersion: string; range: ReferenceMediaRange; picture?: VideoPicture;
  pose?: ReferenceMediaRange; first: number; last: number; partial: boolean;
};
export const criteria = {
  主体: ['向右', '向左', '向上', '向下', '原位'],
  过程: ['起动', '移动', '停下', '停留'],
  构图: ['偏左', '居中', '偏右'],
  背景: ['固定', '向右', '向左', '向上', '向下', '放大', '缩小'],
  运镜: ['疑似固定', '疑似横移', '疑似纵移', '疑似推近', '疑似拉远'],
  剪辑: ['硬切', '连续'],
  底色: ['含透明', '疑似绿幕', '普通'],
};
export type Condition = keyof typeof criteria;
export type Filters = Partial<Record<Condition, string>>;
export const conditions = Object.keys(criteria) as Condition[];
const direction = (x: number, y: number) => Math.abs(x) >= Math.abs(y) ? x > 0 ? '向右' : '向左' : y > 0 ? '向下' : '向上';
function screenMotion({ background: bg, subject: s }: Frame) {
  if (!bg || !s) return;
  const dx = s.dx + bg.x + (bg.scale - 1) * (s.x - 0.5);
  const dy = s.dy + bg.y + (bg.scale - 1) * (s.y - 0.5);
  return Math.hypot(dx, dy) < 0.005 ? '原位' : direction(dx, dy);
}
export function describeVideoMotion(frame: Frame, previous?: Frame): Filters {
  const { background: bg, subject: s, cut } = frame;
  const subject = screenMotion(frame);
  const before = previous && screenMotion(previous);
  const moving = before && before !== '原位';
  const resting = subject === '原位' || (frame.changed != null && frame.changed < 0.003);
  const result: Filters = {};
  if (subject) result.主体 = subject;
  if (resting) result.过程 = moving ? '停下' : '停留';
  else if (subject) result.过程 = moving ? '移动' : '起动';
  if (s) result.构图 = s.x < 1 / 3 ? '偏左' : s.x > 2 / 3 ? '偏右' : '居中';
  if (bg) {
    result.背景 = bg.scale > 1 ? '放大' : bg.scale < 1 ? '缩小' : bg.x || bg.y ? direction(bg.x, bg.y) : '固定';
    result.运镜 = bg.scale > 1 ? '疑似推近' : bg.scale < 1 ? '疑似拉远' : Math.abs(bg.x) > Math.abs(bg.y)
      ? '疑似横移' : bg.y ? '疑似纵移' : '疑似固定';
  }
  if (cut !== undefined) result.剪辑 = cut ? '硬切' : '连续';
  if (frame.alpha !== undefined && frame.green !== undefined)
    result.底色 = frame.alpha > 0 ? '含透明' : frame.green > 0.35 ? '疑似绿幕' : '普通';
  return result;
}

export function videoMatches(frames: Frame[], filters: Filters) {
  const matches: { first: number; last: number }[] = [];
  if (!conditions.some(k => filters[k])) return matches;
  frames.forEach((frame, i) => {
    const labels = describeVideoMotion(frame, frames[i - 1]);
    if (conditions.some(k => filters[k] && filters[k] !== (labels[k] ?? '未知'))) return;
    const prior = matches.at(-1);
    if (prior && prior.last === i - 1) prior.last = i;
    else matches.push({ first: i, last: i });
  });
  return matches;
}

// The importer accepts integer milliseconds. Round inward so a fractional
// VFR boundary cannot bring either neighbouring picture into the sequence.
export function videoRange(frames: Frame[], first: number, last: number,
  trim?: Partial<ReferenceMediaRange>): ReferenceMediaRange | undefined {
  const a = frames[first], b = frames[last];
  if (!a || !b || first > last) return;
  const startMs = Math.max(trim?.startMs ?? 0, Math.ceil(a.startMs - 1e-7));
  const endMs = Math.min(trim?.endMs ?? Infinity, Math.floor(b.endMs + 1e-7));
  if (endMs > startMs && endMs - startMs <= 60_000) return { startMs, endMs };
}

export function videoReference(frames: Frame[], first: number, last: number, trim?: Partial<ReferenceMediaRange>) {
  const range = videoRange(frames, first, last, trim);
  if (!range) return;
  const poses = new Set([first, last]);
  let peak = first;
  const beats = [], paths: string[] = [], camera: string[] = [];
  let prior = false, unknown = 0;
  for (let i = first; i <= last; i++) {
    const frame = frames[i]!, s = frame.subject;
    const label = describeVideoMotion(frame, i > first ? frames[i - 1] : undefined);
    if (i > first && (label.过程 === '起动' || label.过程 === '停下' || frame.cut)) poses.add(i);
    if (frame.changed === undefined) unknown++;
    if ((frame.changed ?? 0) > (frames[peak]!.changed ?? 0)) peak = i;
    const t = Math.max(0, frame.startMs - range.startMs) / (range.endMs - range.startMs);
    beats.push('M' + (t * 100).toFixed(2) + ',25v-' + (25 * Math.sqrt(frame.changed ?? 0)).toFixed(2));
    if (s) paths.push((prior ? 'L' : 'M') + (s.x * 100).toFixed(2) + ',' + (s.y * 60).toFixed(2));
    prior = !!s;
    const current = frame.cut ? '硬切' : label.运镜 ?? '未知';
    if (camera.at(-1) !== current) camera.push(current);
  }
  poses.add(peak);
  return { range, poses: [...poses].sort((a, b) => a - b), beats: beats.join(' '), path: paths.join(' '), camera, unknown };
}
