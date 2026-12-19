import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../layer-parent-space';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { sampleCubicBezierBySteps, type Point } from '../geometry';
import { PropReboundInputSchema, type PropReboundInput } from '../models/propRebound';
import type { Project } from '../models/project';
import { frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';
import { pointThroughContactMatrix, projectPointOnContactLine } from './LayerContactMarkService';
import { LayerMotionService } from './LayerMotionService';

export type { PropReboundInput } from '../models/propRebound';
type Reference = PropReboundInput['plate'];
const motion = new LayerMotionService();
const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const sameDepth = (a: number, b: number) => Math.abs(a - b) < 1e-6;
const height = (start: Point, end: Point) => Math.max(18, Math.hypot(end.x - start.x, end.y - start.y) * 0.26);

/** A planned, deliberate single contact/rebound, not automatic scene collision. */
export function planPropRebound(project: Project, raw: PropReboundInput) {
  const input = PropReboundInputSchema.parse(raw);
  const shot = project.shots.find(row => row.id === input.shotId);
  const prop = shot?.layers.find(row => row.id === input.layerId);
  if (!shot || !prop || prop.locked || prop.id === shot.backgroundLayerId ||
    !(prop.source.kind === 'asset' || prop.source.kind === 'animation') || prop.maskTargets ||
    prop.proceduralMotion?.some(controller => controller.enabled && controller.startMs <= frameTimeMs(input.landingFrame) &&
      controller.endMs >= frameTimeMs(input.startFrame))) {
    throw new Error('请选择可编辑、没有冲突控制器的普通道具图层。');
  }
  if (input.landingFrame <= input.startFrame || frameTimeMs(input.landingFrame) > lastValidFrameTime(shot.durationMs) ||
    input.landingFrame - input.startFrame > 288) throw new Error('锁定落盘帧必须在镜头内，并晚于起点 1–288 帧。');
  if (input.table?.layerId === prop.id || input.plate.layerId === prop.id || input.table?.layerId === input.plate.layerId) {
    throw new Error('道具、桌面和目标盘必须指定不同图层。');
  }
  const evaluated = (frame: number, layerId: string, source = project, currentShot = shot) => {
    const sample = projectShotDialogueVisual(source, currentShot, evaluateShotAtTime(currentShot, frameTimeMs(frame), source))
      .layers.find(row => row.id === layerId);
    if (!sample || !sample.visible || sample.parentSpaceUnavailable || sample.effectiveCameraSpace === 'screen') {
      throw new Error('指定物件在这一帧没有可用的场景坐标。');
    }
    return sample;
  };
  const contact = (ref: Reference, frame: number, source = project, currentShot = shot) => {
    const mark = currentShot.layers.find(row => row.id === ref.layerId)?.contactMarks?.find(row => row.id === ref.markId);
    if (!mark) throw new Error('指定接触标记已不存在。');
    const row = evaluated(frame, ref.layerId, source, currentShot);
    const matrix = evaluatedLayerWorldMatrix(row);
    return { kind: mark.kind, start: pointThroughContactMatrix(matrix, mark.start),
      end: mark.end && pointThroughContactMatrix(matrix, mark.end), depth: row.effectiveDepth ?? 0 };
  };
  const landing = contact(input.plate, input.landingFrame);
  if (!sameDepth(landing.depth, evaluated(input.landingFrame, prop.id).effectiveDepth ?? 0)) {
    throw new Error('盘子与道具不在同一有效深度；锁定落点没有改动。');
  }
  const target = landing.end ? midpoint(landing.start, landing.end) : landing.start;
  const startMatrix = evaluatedLayerWorldMatrix(evaluated(input.startFrame, prop.id));
  const start: Point = { x: startMatrix.tx, y: startMatrix.ty };
  const releaseFrame = input.startFrame + input.releaseDelayFrames;
  const flight = input.landingFrame - releaseFrame;
  const reboundRequested = input.reaction === 'rebound';
  const reactionDelay = input.reactionDelayFrames ?? 0;
  const apexHold = reboundRequested ? input.holdFrames : 0;
  const collisionHold = input.reaction === 'block' ? Math.max(1, reactionDelay) : reactionDelay;
  const provisional = releaseFrame + Math.max(1, Math.floor(flight * (0.46 + input.weight * 0.14)));
  const afterContact = reboundRequested ? 2 : 1;
  const minimumContact = releaseFrame + 1;
  const latestContact = input.landingFrame - afterContact - apexHold - collisionHold;
  if (input.lockedContactFrame !== undefined && (!input.table || input.reaction === 'pass-through' ||
      input.lockedContactFrame <= input.startFrame || input.lockedContactFrame >= input.landingFrame)) {
    throw new Error('锁定接触拍必须有一条参与的桌面线，并在起点和落盘之间。');
  }
  const candidate = input.lockedContactFrame ??
    Math.min(input.landingFrame, Math.max(minimumContact, Math.min(provisional, latestContact)));
  const table = input.table && input.reaction !== 'pass-through' && contact(input.table, candidate);
  if (table && !table.end) throw new Error('桌面必须指定已有的接触线。');
  const useTable = table && sameDepth(table.depth, evaluated(candidate, prop.id).effectiveDepth ?? 0);
  if (input.lockedContactFrame !== undefined && !useTable) throw new Error('锁定接触拍时桌面与道具不在同一深度；未安排碰撞。');
  const rebound = useTable && reboundRequested;
  const minimumFlightFrames = useTable ? afterContact + 1 : 1;
  const holdFrames = rebound ? apexHold : 0;
  const contactDelayFrames = useTable ? collisionHold : 0;
  const minimumHold = input.keepHold ? holdFrames : 0;
  const minimumDelay = useTable && input.reaction === 'block' ? 1 : 0;
  const locked = input.lockedContactFrame;
  const earlyBy = locked === undefined ? 0 : Math.max(0, minimumContact - locked);
  const lateBy = locked === undefined ? 0 : Math.max(0, locked - latestContact);
  const shortBy = locked === undefined ? Math.max(0, minimumFlightFrames + holdFrames + contactDelayFrames - flight) : 0;
  if (earlyBy || lateBy || shortBy) {
    let remaining = shortBy + lateBy;
    // Do not move the requested contact beat. Remove only optional pauses,
    // then move release earlier only when it can actually resolve the conflict.
    const shorterHold = Math.max(minimumHold, holdFrames - remaining);
    remaining -= holdFrames - shorterHold;
    const shorterDelay = Math.max(minimumDelay, contactDelayFrames - remaining);
    remaining -= contactDelayFrames - shorterDelay;
    const earlierRelease = input.releaseDelayFrames - (locked === undefined ? remaining : earlyBy);
    return { status: 'constraint' as const, minimumFlightFrames, missingFrames: earlyBy + lateBy + shortBy,
      relaxation: earlierRelease >= 0 && (locked === undefined || remaining === 0)
        ? { holdFrames: shorterHold, releaseDelayFrames: earlierRelease, reactionDelayFrames: shorterDelay } : null };
  }
  const contactFrame = useTable ? candidate : null;
  const tablePoint = useTable && table && table.end && projectPointOnContactLine(midpoint(start, target), table.start, table.end);
  const samples = new Map<number, Point>();
  // Convert and verify every held frame, not just the ends: a moving
  // parent can require non-linear compensation in the local keys.
  for (let frame = input.startFrame; frame <= releaseFrame; frame++) samples.set(frame, start);
  const arc = (from: number, to: number, a: Point, b: Point, lift: number) => {
    const points = sampleCubicBezierBySteps({
      p0: a, p1: { x: mix(a.x, b.x, 0.3), y: a.y - lift }, p2: { x: mix(a.x, b.x, 0.7), y: b.y - lift * 0.45 }, p3: b,
    }, to - from, 'constant').points;
    for (const [index, point] of points.entries()) samples.set(from + index, point);
  };
  let apexFrame: number | null = null;
  if (tablePoint && contactFrame !== null) {
    arc(releaseFrame, contactFrame, start, tablePoint, height(start, tablePoint) * (1 - input.weight * 0.75));
    for (let frame = 1; frame <= contactDelayFrames; frame++) samples.set(contactFrame + frame, tablePoint);
    const depart = contactFrame + contactDelayFrames;
    if (rebound) {
      apexFrame = depart + Math.ceil((input.landingFrame - depart - holdFrames - 1) / 2);
      const apex = { x: mix(tablePoint.x, target.x, 0.55 - input.friction * 0.35),
        y: Math.min(tablePoint.y, target.y) - height(tablePoint, target) * (0.3 + input.elasticity) * (1.1 - input.weight * 0.6) };
      // Clamp the authored rise/descent to a single apex; no oscillatory easing.
      arc(depart, apexFrame, tablePoint, apex, 0);
      for (let frame = 1; frame <= holdFrames; frame++) samples.set(apexFrame + frame, apex);
      arc(apexFrame + holdFrames, input.landingFrame, apex, target, 0);
    } else {
      const lift = height(tablePoint, target) * (input.reaction === 'impact' ? 0.12 : input.reaction === 'graze' ? 0.25 : 0);
      arc(depart, input.landingFrame, tablePoint, target, lift * (1 - input.friction));
    }
  } else {
    const first = releaseFrame + 1;
    arc(releaseFrame, input.landingFrame, start, target, first < input.landingFrame ? height(start, target) * (1 - input.weight * 0.75) : 0);
  }
  const authored = [...samples].map(([frame, point]) => ({ timeMs: frameTimeMs(frame), point }));
  const next = motion.applyStagedPositionSamples(project, input, authored, input.replaceInside === true);
  const authoredShot = next.shots.find(row => row.id === shot.id)!;
  // A later evaluator (for example, a bound pose) may override ordinary root keys.
  // Never report an achieved lock unless it actually evaluates there.
  for (const { timeMs, point } of authored) {
    const sample = projectShotDialogueVisual(next, authoredShot, evaluateShotAtTime(authoredShot, timeMs, next))
      .layers.find(row => row.id === prop.id);
    if (!sample?.visible || sample.parentSpaceUnavailable) throw new Error('编排区间内有道具不可见或坐标不可用的帧。');
    const matrix = evaluatedLayerWorldMatrix(sample);
    if (Math.hypot(matrix.tx - point.x, matrix.ty - point.y) > 1e-4) {
      throw new Error('现有控制改变了道具位置，无法保证指定接触或落点。');
    }
  }
  // Contact targets are evaluated on the same candidate as the prop. A
  // target can be its descendant or change parent during the authored span.
  const achieved = (ref: Reference, frame: number, line: boolean) => {
    const support = contact(ref, frame, next, authoredShot);
    const actor = evaluated(frame, prop.id, next, authoredShot);
    const { tx: x, ty: y } = evaluatedLayerWorldMatrix(actor);
    const expected = support.end ? line ? projectPointOnContactLine({ x, y }, support.start, support.end)
      : midpoint(support.start, support.end) : support.start;
    return sameDepth(support.depth, actor.effectiveDepth ?? 0) && Math.hypot(x - expected.x, y - expected.y) <= 1e-4;
  };
  if (!achieved(input.plate, input.landingFrame, false)) throw new Error('写入候选后盘点已移动，无法锁定实际落点；保留原版。');
  if (input.table && contactFrame !== null && !achieved(input.table, contactFrame, true)) {
    throw new Error('写入候选后桌面接触线已移动；保留原版。');
  }
  return { status: 'planned' as const, project: next, releaseFrame, landingFrame: input.landingFrame,
    contactFrame, apexFrame, landingPoint: target, keyFrames: [...samples.keys()],
    ignored: table && !useTable ? 'different-depth' as const : null };
}
