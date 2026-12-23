import { contactHandBones } from '../character-semantic-slots';
import { characterEndEffectorLayerStageMatrix } from '../character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { LayerService } from './LayerService';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { shotOutputSamples } from '../selectors/projectTime';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { sampleCubicBezierBySteps, type Point } from '../geometry';
import { PropReboundInputSchema, type PropReboundInput } from '../models/propRebound';
import type { Project } from '../models/project';
import { assertShotEditable } from '../models/shotFinal';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime, resolveExportFrameAuthoringTime } from '../timeline/frame-grid';
import { pointThroughContactMatrix, projectPointOnContactLine } from './LayerContactMarkService';
import { LayerMotionService } from './LayerMotionService';
import { hasVisibleMappedPalm } from './prop-contact-visuals';
import { assertPropFlightVisible, splitPropFlightAtCut } from './PropHandoffService';

export type { PropReboundInput } from '../models/propRebound';
type Reference = PropReboundInput['plate'];
const motion = new LayerMotionService();
const layers = new LayerService();
const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const sameDepth = (a: number, b: number) => Math.abs(a - b) < 1e-6;
const minimumMissOpacity = 0.01;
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
  const releaseFrame = input.startFrame + input.releaseDelayFrames;
  const miss = input.intentionalMiss;
  let base = project;
  if (miss) {
    assertShotEditable(project, shot.id);
    if (miss.passFrame <= releaseFrame || miss.passFrame >= input.landingFrame || miss.receiverLayerId === prop.id ||
        miss.releaseFromActorId === miss.receiverLayerId) throw new Error('请把漏接拍设在脱手与落点之间，并选择不同的接手者。');
    const releaseMs = frameTimeMs(releaseFrame), landingMs = frameTimeMs(input.landingFrame);
    const before = resolveLayerParentBindingAtTime(prop, releaseMs).parentLayerId;
    if (prop.parentKeys?.some(key => key.timeMs > releaseMs && key.timeMs <= landingMs)) {
      throw new Error('飞行段已有归属切换；不修改导演的挂接键。');
    }
    if (miss.releaseFromActorId) {
      const giver = shot.layers.find(row => row.id === miss.releaseFromActorId);
      if (giver?.source.kind !== 'character' || before !== giver.id || prop.parentKeys?.some(key => key.timeMs === releaseMs)) {
        throw new Error('脱手拍核不到指定起手人物的现有挂接，或已有手写切换。');
      }
      const held = projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, releaseMs, project)).layers.find(row => row.id === prop.id);
      if (!held?.visible || held.opacity <= minimumMissOpacity || held.parentSpaceUnavailable || held.parentAttachmentFallback || held.effectiveCameraSpace === 'screen') {
        throw new Error('脱手前的原始挂接不可精确求值；未使用回退姿态。');
      }
      base = layers.setParentKey(project, shot.id, prop.id, releaseMs, null);
    } else if (before) throw new Error('道具尚有持有者；请明确指定从谁手中脱离。');
  }
  const baseShot = base.shots.find(row => row.id === shot.id)!;
  const evaluated = (frame: number, layerId: string, source = base, currentShot = baseShot) => {
    const sample = projectShotDialogueVisual(source, currentShot, evaluateShotAtTime(currentShot, frameTimeMs(frame), source))
      .layers.find(row => row.id === layerId);
    if (!sample || !sample.visible || sample.parentSpaceUnavailable || sample.effectiveCameraSpace === 'screen') {
      throw new Error('指定物件在这一帧没有可用的场景坐标。');
    }
    return sample;
  };
  const contact = (ref: Reference, frame: number, source = base, currentShot = baseShot) => {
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
  const startMatrix = evaluatedLayerWorldMatrix(evaluated(miss ? releaseFrame : input.startFrame, prop.id));
  const start: Point = { x: startMatrix.tx, y: startMatrix.ty };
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
  for (let frame = miss ? releaseFrame : input.startFrame; frame <= releaseFrame; frame++) samples.set(frame, start);
  const arc = (from: number, to: number, a: Point, b: Point, lift: number) => {
    const points = sampleCubicBezierBySteps({
      p0: a, p1: { x: mix(a.x, b.x, 0.3), y: a.y - lift }, p2: { x: mix(a.x, b.x, 0.7), y: b.y - lift * 0.45 }, p3: b,
    }, to - from, miss?.speedMode ?? 'constant').points;
    for (const [index, point] of points.entries()) samples.set(from + index, point);
  };
  let apexFrame: number | null = null;
  if (tablePoint && contactFrame !== null) {
    arc(releaseFrame, contactFrame, start, tablePoint, miss?.liftPx ?? height(start, tablePoint) * (1 - input.weight * 0.75));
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
    arc(releaseFrame, input.landingFrame, start, target, first < input.landingFrame ? miss?.liftPx ?? height(start, target) * (1 - input.weight * 0.75) : 0);
  }
  const authored = [...samples].map(([frame, point]) => ({ timeMs: frameTimeMs(frame), point }));
  const next = motion.applyStagedPositionSamples(base, input, authored, input.replaceInside === true);
  const authoredShot = next.shots.find(row => row.id === shot.id)!;
  const propAt = (timeMs: number) =>
    projectShotDialogueVisual(next, authoredShot, evaluateShotAtTime(authoredShot, timeMs, next))
      .layers.find(row => row.id === prop.id);
  const checkMissVisibility = (timeMs: number, sample: ReturnType<typeof propAt>) => {
    if (sample?.visible && sample.opacity > minimumMissOpacity) return;
    const frame = frameIndexForTimeMs(timeMs);
    throw new Error((frame === input.landingFrame ? '落地帧道具不可见' : '第 ' + frame + ' 帧道具不可见') +
      '，无法证明漏接后的连续飞行和落点；保留原版。');
  };
  // A later evaluator (for example, a bound pose) may override ordinary root keys.
  // Never report an achieved lock unless it actually evaluates there.
  for (const { timeMs, point } of authored) {
    const sample = propAt(timeMs);
    if (miss) checkMissVisibility(timeMs, sample);
    if (!sample?.visible || sample.parentSpaceUnavailable) throw new Error('编排区间内有道具不可见或坐标不可用的帧。');
    const matrix = evaluatedLayerWorldMatrix(sample);
    if (Math.hypot(matrix.tx - point.x, matrix.ty - point.y) > 1e-4) {
      throw new Error('现有控制改变了道具位置，无法保证指定接触或落点。');
    }
  }
  const nextFrameMs = frameTimeMs(input.landingFrame + 1);
  if (miss && nextFrameMs < authoredShot.durationMs) checkMissVisibility(nextFrameMs, propAt(nextFrameMs));
  if (miss) {
    const releaseMs = frameTimeMs(releaseFrame), landingMs = frameTimeMs(input.landingFrame);
    for (const sample of shotOutputSamples(next, shot.id, { startMs: releaseMs, endMs: landingMs + 1 }, [releaseMs, landingMs], input.outputFps)) {
      const evaluated = projectShotDialogueVisual(next, sample.shot, evaluateShotAtTime(sample.shot, sample.timeMs, next,
        { graphicFrameTimeMs: resolveExportFrameAuthoringTime(sample.timeMs, sample.shot.durationMs) }));
      const object = evaluated.layers.find(row => row.id === prop.id);
      if (!object?.visible || object.opacity <= minimumMissOpacity || object.parentSpaceUnavailable) {
        throw new Error(`成片第 ${sample.frame} 帧道具不可见，无法证明漏接后的连续飞行和落点；保留原版。`);
      }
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
  let missEvidence;
  if (miss) {
    const receiver = authoredShot.layers.find(row => row.id === miss.receiverLayerId);
    const characterId = receiver?.source.kind === 'character' && receiver.source.characterId;
    const character = next.characters.find(row => row.id === characterId);
    const grip = prop.contactMarks?.find(row => row.id === miss.gripMarkId && row.kind === 'grip');
    const authoredProp = authoredShot.layers.find(row => row.id === prop.id)!;
    const handBone = receiver && character?.mode === 'adaptive-parts'
      ? contactHandBones(resolveEffectiveRig(character, receiver)).find(row => row.id === miss.handId) : undefined;
    if (!receiver || receiver.locked || character?.mode !== 'adaptive-parts' || !grip ||
        activeRiglessAppearance(character, receiver) || !handBone) {
      throw new Error('请指定真实接手手骨与道具握点。');
    }
    if (authored.some(({ timeMs }) => resolveLayerParentBindingAtTime(authoredProp, timeMs).parentLayerId)) {
      throw new Error('飞行或落点仍有持有者，未安排漏接。');
    }
    const center = createCharacterPartAnimationClip(next, shot.id, receiver.id).adaptiveBasis.fixedCharacterCenter;
    const dx = target.x - start.x, dy = target.y - start.y, length = Math.hypot(dx, dy);
    if (length < 1e-6) throw new Error('没有越过接手者的飞行方向。');
    const clearance = [-1, 0, 1].map(delta => {
      const frame = miss.passFrame + delta;
      const handActor = evaluated(frame, receiver.id, next, authoredShot);
      const held = evaluated(frame, prop.id, next, authoredShot);
      const world = handActor.characterBonePose?.find(row => row.boneId === miss.handId)?.world;
      if (!world || handActor.opacity <= minimumMissOpacity || held.opacity <= minimumMissOpacity || handActor.parentAttachmentFallback || held.parentAttachmentFallback ||
          !sameDepth(handActor.effectiveDepth ?? 0, held.effectiveDepth ?? 0)) {
        throw new Error('漏接拍缺手姿，或不在同一有效深度；仅有位置不能证明擦过。');
      }
      // Legacy bone-only rigs do not have a mapped visual palm to check.
      if (handBone.partId && !hasVisibleMappedPalm(next, authoredShot, handActor, handBone.partId, frameTimeMs(frame))) {
        throw new Error(`第 ${frame} 帧的已标定手掌不可见；请核对漏接动作，原演法未改动。`);
      }
      const hand = pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(handActor, center), { x: world.tx, y: world.ty });
      const handle = pointThroughContactMatrix(evaluatedLayerWorldMatrix(held), grip.start);
      const x = handle.x - hand.x, y = handle.y - hand.y;
      return { frame, clearancePx: Math.hypot(x, y), alongPx: (x * dx + y * dy) / length };
    });
    if (clearance[0]!.alongPx >= 0 || clearance[2]!.alongPx <= 0 || clearance.some(row => row.clearancePx < miss.clearancePx)) {
      throw new Error('漏接拍前后没有越过该手，或握点离手不够远；请调整路径、接手拍或手势。');
    }
    const nearestPx = Math.min(...clearance.map(row => row.clearancePx));
    if (nearestPx > miss.maxApproachPx) throw new Error('相邻三帧未接近所选手；只在投影方向越过不算擦过。');
    missEvidence = { outcome: 'intentional-miss' as const, ownerAtLanding: null, receiverLayerId: receiver.id,
      handId: miss.handId, gripMarkId: grip.id, passFrame: miss.passFrame, nearestPx, clearance };
  }
  let staged: ReturnType<typeof splitPropFlightAtCut> | undefined;
  if (miss && prop.source.kind === 'asset') {
    assertPropFlightVisible(next, shot.id, prop.id, frameTimeMs(releaseFrame), frameTimeMs(input.landingFrame), input.outputFps);
    if (miss.editorialCut) staged = splitPropFlightAtCut(next, shot.id, prop.id,
      [miss.receiverLayerId, ...(miss.releaseFromActorId ? [miss.releaseFromActorId] : [])],
      miss.editorialCut, releaseFrame, input.landingFrame, input.outputFps);
  } else if (miss?.editorialCut) {
    throw new Error('跨镜接续请使用已核对来源的图片道具；本镜漏接仍可编辑。');
  }
  return { status: 'planned' as const, project: staged?.project ?? next, ...(staged && { split: staged.split }), releaseFrame, landingFrame: input.landingFrame,
    contactFrame, apexFrame, landingPoint: target, keyFrames: [...samples.keys()],
    ignored: table && !useTable ? 'different-depth' as const : null, ...(missEvidence && { missEvidence }) };
}
