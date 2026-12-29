import type { Project, Shot } from '../models';
import { summarizeFootSupportTimeline } from '../services/FootContactAlignment';
import { resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { sampleGripPoint, type GripSlipCheckInput, type Point2D } from '../services/GripSlipCheckService';
import { prepareShot } from '../prepared-shot';
import { isFlaGraphicDefinition } from '../models/animation';
import { lastValidFrameTime, frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import type { PlannedPerformanceRow } from './scriptPerformancePlanner';
import { handoffCheckpoints, isHandoffAssist } from './handoffContactRole';

export const lastTrialFrame = (durationMs: number, fps: number) =>
  frameIndexForTimeMs(lastValidFrameTime(durationMs - 1, fps), fps);

export type Checkpoint = { frame: number; labels: string[]; layers: string[]; issues: string[] };

/** All clocks here refer to the candidate shot, including a held pose at
 * its cut. Source frame numbers are obtained from the evaluated instance. */
export function performanceCheckpoints(shot: Shot, fps: number, performances: readonly PlannedPerformanceRow[] = []) {
  const last = lastTrialFrame(shot.durationMs, fps);
  const checkpoints = new Map<number, Checkpoint>();
  function add(timeMs: number, label: string, layerId?: string, issue?: string) {
    if (timeMs < 0 || timeMs > shot.durationMs) return;
    const frame = Math.min(last, frameIndexForTimeMs(timeMs, fps));
    const entry: Checkpoint = checkpoints.get(frame) ?? { frame, labels: [], layers: [], issues: [] };
    if (!entry.labels.includes(label)) entry.labels.push(label);
    if (layerId && !entry.layers.includes(layerId)) entry.layers.push(layerId);
    if (issue && !entry.issues.includes(issue)) entry.issues.push(issue);
    checkpoints.set(frame, entry);
  }
  add(0, '开场');
  for (const row of performances) {
    const label = row.actionLabel || '动作';
    if (row.status === 'skipped') continue;
    const start = row.startMs ?? row.requestedAtMs;
    if (start !== undefined) add(start, label, row.layerId ?? undefined,
      row.status === 'issue' ? '第 ' + row.sourceLineNumber + ' 行 · ' + (row.issueMessage ?? '缺少动作') : undefined);
    if (row.endMs !== null) add(row.endMs, label + '结束', row.layerId ?? undefined);
  }
  for (const event of shot.timelineEvents) {
    const label = event.type === 'visibility' || event.type === 'opacity' ? '出入画' :
      event.type === 'flip' ? '转向' : event.type === 'expression' ? '表情' : '表演';
    add(event.startMs, label, event.layerId);
    add(event.endMs, label + '结束', event.layerId);
  }
  for (const layer of shot.layers) {
    if (layer.startTimeMs !== undefined) add(layer.startTimeMs, '入画', layer.id);
    for (const track of layer.shotMotion?.tracks ?? [])
      for (const key of track.keys) add(key.timeMs, '换姿', layer.id);
    for (const key of layer.parentKeys ?? []) add(key.timeMs, key.parentLayerId ? '挂接' : '释放', layer.id);
    for (const key of layer.depthKeys ?? []) add(key.timeMs, '前后景', layer.id);
    for (const pass of layer.contactPasses ?? []) {
      if (pass.kind === 'handoff' && pass.handoffTiming) {
        for (const step of handoffCheckpoints(pass.handoffTiming))
          add(frameTimeMs(step.frame, fps), step.label, layer.id);
      }
      add(pass.startMs, pass.kind === 'seat' ? '落座' : pass.kind === 'catch' ? '接物' : '交接', layer.id);
      add(pass.endMs, '接触结束', layer.id);
    }
  }
  for (const key of shot.camera?.keys ?? []) add(key.timeMs, '运镜');
  for (const mark of shot.timelineMarkers ?? []) add(mark.timeMs, mark.footContact ? '落脚' : mark.name);
  for (const clip of shot.audioClips) { add(clip.startMs, '声音'); add(clip.endMs, '尾音'); }
  for (const mark of shot.reviewMarks ?? []) {
    if (!mark.occurrence) add(mark.timeMs, mark.intentionalOcclusion?.length ? '有意遮挡' : '复核',
      mark.target?.layerId, mark.retainedProblem ? mark.text || '已圈出的问题' : undefined);
  }
  add(shot.durationMs, '收势');
  return [...checkpoints.values()].sort((a, b) => a.frame - b.frame);
}

export type ContactCheck = {
  first: number; last: number;
  hand: GripSlipCheckInput['handPoint']; prop: GripSlipCheckInput['propPoint'];
  hidden?: readonly number[];
  confirmed?: readonly number[];
  penetration?: readonly number[];
  /** Only positively observed frames can support a visual inference. */
  visible?: readonly number[];
};
type Point = Point2D | undefined;
const distance = (a: Point, b: Point) => a && b ? Math.hypot(a.x - b.x, a.y - b.y) : undefined;

/** Keep planted support across frames, but do not invent a displacement
 * between sparse gait annotations or different source clips. */
export function trialFootTimeline(shot: Shot, fps: number) {
  const marks = (shot.timelineMarkers ?? []).flatMap(m => m.footContact ?
    [{ frame: frameIndexForTimeMs(m.timeMs, fps), foot: m.footContact }] : []);
  return [...new Set(marks.map(m => m.foot.layerId))].map(layerId => {
    const timeline = summarizeFootSupportTimeline(shot, layerId, fps);
    const byLayer = marks.filter(m => m.foot.layerId === layerId);
    return { layerId, at(frame: number) {
      const feet = byLayer.filter(m => m.frame === frame).map(({ foot }) => {
        const previous = byLayer.find(m => m.frame === frame - 1 && m.foot.side === foot.side &&
          m.foot.source.version === foot.source.version && m.foot.source.fps === foot.source.fps &&
          m.foot.source.frame + 1 === foot.source.frame)?.foot;
        const speed = (key: 'heel' | 'forefoot') => {
          const displacement = distance(previous?.[key], foot[key]);
          return displacement === undefined ? undefined : displacement * fps;
        };
        return { ...foot, heelSpeed: speed('heel'), forefootSpeed: speed('forefoot') };
      });
      return { ...timeline.describeAtFrame(frame), feet };
    } };
  });
}

/** Explicit hold interval only. No silhouette, filename or static overlap
 * can establish a grip. Reuse the same bone/mark projection as grip-slip. */
export function contactRun(project: Project, shot: Shot, check: ContactCheck) {
  const prop = shot.layers.find(layer => layer.id === check.prop.layerId);
  const first = Math.max(0, check.first);
  const last = Math.min(check.last, lastTrialFrame(shot.durationMs, project.fps));
  const marked = 'markId' in check.hand && 'markId' in check.prop;
  const hidden = new Set(check.hidden), visible = new Set(check.visible);
  const checked = new Set(check.confirmed), clashes = new Set(check.penetration);
  const prepared = prepareShot(project, shot);
  const samples = Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => {
    const frame = first + i, timeMs = frameTimeMs(frame, project.fps);
    let owner = prop && resolveLayerParentBindingAtTime(prop, timeMs).parentLayerId;
    // A separately marked hilt can be a child of the native sword graphic.
    // Only pass through an unmarked component attached to the selected hand.
    if (marked && prop?.source.kind === 'animation' && owner && owner !== check.hand.layerId) {
      const component = prepared.layersById.get(owner);
      const source = component?.source;
      const graphic = source?.kind === 'animation' && prepared.lookups.animations.get(source.animationId);
      if (component && graphic && isFlaGraphicDefinition(graphic) && graphic.source.origin === 'native' &&
          !component.contactMarks?.some(row => row.kind === 'grip') && !component.contactPasses?.length &&
          resolveLayerParentBindingAtTime(component, timeMs).parentLayerId === check.hand.layerId) owner = check.hand.layerId;
    }
    const point = (target: ContactCheck['hand']) => {
      if (hidden.has(frame) || check.hand.layerId === check.prop.layerId) return;
      const value = sampleGripPoint(project, shot, target, timeMs, prepared);
      return 'position' in value ? value.position : undefined;
    };
    const hand = point(check.hand), item = point(check.prop);
    return { frame, timeMs, owner, hand, prop: item, gap: distance(hand, item) };
  });
  return samples.map((sample, i) => {
    const { frame, owner, gap } = sample;
    const neighbours = [frame - 1, frame, frame + 1].filter(f => first <= f && f <= last);
    const previous = samples[i - 1];
    const speed = (key: 'hand' | 'prop') => {
      const d = distance(previous?.[key], sample[key]);
      return d === undefined ? undefined : d * project.fps;
    };
    const row = { ...sample, neighbours, handSpeed: speed('hand'), propSpeed: speed('prop') };
    if (clashes.has(frame) && !hidden.has(frame)) return { ...row, status: 'conflict', reason: 'penetration' } as const;
    if (gap === undefined) return { ...row, status: 'unobserved', reason: 'unavailable' } as const;
    if (owner && owner !== check.hand.layerId && !isHandoffAssist(shot, prop, sample.timeMs, owner, check.hand, check.prop))
      return { ...row, status: 'conflict', reason: 'wrong-owner' } as const;
    if (marked && gap > 2) return { ...row, status: 'conflict', reason: 'separation' } as const;
    if (checked.has(frame)) return { ...row, status: 'confirmed', reason: 'observed' } as const;
    if (marked || owner === check.hand.layerId)
      return { ...row, status: 'confirmed', reason: marked ? 'grip-marks' : 'attachment' } as const;
    const nearby = samples.slice(Math.max(0, i - 2), i + 3);
    const stable = nearby.length >= 3 && nearby.every(s => !clashes.has(s.frame) && visible.has(s.frame) && s.gap !== undefined &&
      s.gap <= 2 && (!s.owner || s.owner === check.hand.layerId)) &&
      nearby.some(s => (distance(s.hand, sample.hand) ?? 0) > 2 && (distance(s.prop, sample.prop) ?? 0) > 2);
    return stable ? { ...row, status: 'likely', reason: 'co-motion' } as const
      : { ...row, status: 'unverified', reason: gap <= 2 ? 'coincidence' : 'no-contact-evidence' } as const;
  });
}
