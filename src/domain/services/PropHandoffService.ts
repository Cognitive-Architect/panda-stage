import { contactHandBones } from '../character-semantic-slots';
import { handoffCheckpoints } from '../scene/handoffContactRole';
import { CHARACTER_END_EFFECTOR_LOCK_TOLERANCE, characterEndEffectorLayerStageMatrix } from '../character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import { evaluateShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, layerPoseMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { ContactPass, HandoffLink, Layer } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';
import { AuthoredPropCatchSchema, type AuthoredPropCatch, PropHandoffSchema, PropHandoffTimingSchema, type PropHandoff } from '../models/propHandoff';
import type { Shot } from '../models/shot';
import { assertShotEditable } from '../models/shotFinal';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { mapProjectTime, resolveDirectCutOutputSamples, shotOutputSamples } from '../selectors/projectTime';
import { editorialClock, editorialSequence, editorialView, type EditorialSpan } from '../selectors/editorialClock';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { hasVisibleMappedPalm, propCopyOutsideFrame } from './prop-contact-visuals';
import { exportFrameIndexAtOrAfter, exportFrameTimeMs, frameIndexForTimeMs, frameTimeMs, lastValidFrameTime, resolveExportFrameAuthoringTime } from '../timeline/frame-grid';
import { CharacterEndEffectorLockService } from './CharacterEndEffectorLockService';
import { pointThroughContactMatrix } from './LayerContactMarkService';
import { LayerMotionService } from './LayerMotionService';
import { saveEditorialSequence } from './EditorialSequenceService';
import { rebindShotContentCharacterActions, ShotService } from './ShotService';
import { clearGeneratedContactPass, recordGeneratedContactPass } from './GeneratedContactPass';
import { LayerService } from './LayerService';
import { sampleCubicBezierBySteps, type Point } from '../geometry';

const layers = new LayerService();
const motion = new LayerMotionService();

const pose = (project: Project, shot: Shot, timeMs: number, outputFrame = false) =>
  projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, timeMs, project, outputFrame
    ? { graphicFrameTimeMs: resolveExportFrameAuthoringTime(timeMs, shot.durationMs) } : undefined)).layers;
export const propCopies = (shot: Shot, prop: Layer) => new Set(shot.layers.filter(row =>
  prop.source.kind === 'asset' && row.source.kind === 'asset' && row.source.assetId === prop.source.assetId).map(row => row.id));

function assertSingleVisibleProp(sample: ReturnType<typeof pose>, copies: ReadonlySet<string>, expectedId: string, where: string,
  view: { project: Project; shot: Shot; timeMs: number; outputFrame?: boolean }) {
  const visible = sample.filter(row => row.visible && row.opacity > 0.01 && !row.control && copies.has(row.id) &&
    !propCopyOutsideFrame(view.project, view.shot, view.timeMs, row, view.outputFrame));
  if (visible.length !== 1 || visible[0]?.id !== expectedId)
    throw new Error(where + '必须只有一个可见的道具实例。');
}
function verifyCutPictures(project: Project, left: EditorialSpan, right: EditorialSpan, prop: Layer, copy: Layer, fps: number = project.fps) {
  const samples = resolveDirectCutOutputSamples(project, left, right, fps);
  if (!samples) throw new Error('切点两侧没有独立的正式成片样本，无法核对交接。');
  const { lastOutgoing, firstIncoming } = samples;
  assertSingleVisibleProp(pose(project, left.shot, lastOutgoing.shotLocalTimeMs, true),
    propCopies(left.shot, prop), prop.id, '切镜前', { project, shot: left.shot, timeMs: lastOutgoing.shotLocalTimeMs, outputFrame: true });
  assertSingleVisibleProp(pose(project, right.shot, firstIncoming.shotLocalTimeMs, true),
    propCopies(right.shot, copy), copy.id, '切镜后', { project, shot: right.shot, timeMs: firstIncoming.shotLocalTimeMs, outputFrame: true });
  const incomingFrame = exportFrameIndexAtOrAfter(right.startMs, fps);
  for (const { span, layer, frame, label } of [
    { span: left, layer: prop, frame: incomingFrame - 2, label: '切镜前' },
    { span: right, layer: copy, frame: incomingFrame + 1, label: '切镜后' },
  ]) {
    if (frame < 0) continue;
    const time = exportFrameTimeMs(frame, fps);
    if (time < span.startMs || time >= span.endMs) continue;
    const neighbor = mapProjectTime(project, time);
    // Do not charge a neighboring take/shot or an unrelated blended image
    // to this specific, authored hard-cut handoff.
    if (neighbor.shotIndex !== span.index || neighbor.transition) continue;
    const timeMs = neighbor.shotLocalTimeMs;
    assertSingleVisibleProp(pose(project, span.shot, timeMs, true), propCopies(span.shot, layer), layer.id,
      label + '第 ' + frame + ' 帧', { project, shot: span.shot, timeMs, outputFrame: true });
  }
}

function visible(at: ReturnType<typeof pose>, layer: Layer, unavailableMessage?: string) {
  const row = at.find(value => value.id === layer.id);
  if (!row?.visible || row.opacity <= 0.01 || row.control || row.parentSpaceUnavailable || row.parentAttachmentFallback || row.effectiveCameraSpace === 'screen') {
    throw new Error(unavailableMessage ?? (layer.name + '在接触区间内没有可用的世界姿态。'));
  }
  return row;
}
function pivot(row: EvaluatedLayer): Point {
  const matrix = evaluatedLayerWorldMatrix(row);
  return { x: matrix.tx, y: matrix.ty };
}

/** Restore the workbench draft from the accepted plan. Older projects can
 * recover a legacy draft only when the generated hands and marks agree. */
export function readHandoffTiming(project: Project, shot: Shot, prop: Layer, pass: ContactPass): ContactPass['handoffTiming'] {
  if (pass.kind !== 'handoff' || pass.handoffSource || pass.shotId !== shot.id || pass.layerId !== prop.id) return;
  if (pass.handoffTiming) return pass.handoffTiming;
  if (pass.locks.length !== 2) return;
  try {
    const grips = pass.locks.flatMap(({ layerId, value }) => {
      const range = value.activeRange;
      if (!range || !value.targetSamples?.length) return [];
      const matrix = evaluatedLayerWorldMatrix(visible(pose(project, shot, range.startMs), prop));
      const marks = prop.contactMarks?.filter(mark => {
        if (mark.kind !== 'grip') return false;
        const point = pointThroughContactMatrix(matrix, mark.start);
        return Math.hypot(point.x - value.target.x, point.y - value.target.y) <= 1e-5;
      });
      return marks?.length === 1 ? [{ actorId: layerId, handId: value.boneId, markId: marks[0]!.id,
        graspFrame: frameIndexForTimeMs(range.startMs), releaseFrame: frameIndexForTimeMs(range.endMs) }] : [];
    }).sort((a, b) => a.graspFrame - b.graspFrame);
    const first = grips[0], second = grips[1];
    if (!first || !second || first.graspFrame === second.graspFrame || first.markId === second.markId ||
      frameTimeMs(first.graspFrame) !== pass.startMs) return;
    const overlapEnd = Math.min(first.releaseFrame, second.releaseFrame);
    const parent = (frame: number) => resolveLayerParentBindingAtTime(prop, frameTimeMs(frame)).parentLayerId;
    let leadSwitchFrame: number | undefined;
    for (let frame = second.graspFrame; frame < overlapEnd; frame++) {
      const owner = parent(frame);
      if (owner === second.actorId) leadSwitchFrame ??= frame;
      else if (owner !== first.actorId || leadSwitchFrame !== undefined) return;
    }
    const release = Math.max(first.releaseFrame, second.releaseFrame);
    const at = (frame: number) => pivot(visible(pose(project, shot, frameTimeMs(frame)), prop));
    const a = at(release - 1), b = at(release), c = at(release + 1);
    const depthMode = pass.parents.find(key => key.timeMs === pass.startMs)?.after?.depthMode;
    const x = c.x - 2 * b.x + a.x, y = c.y - 2 * b.y + a.y;
    if (!depthMode || Math.abs(x) > 100 + 1e-5 || Math.abs(y) > 100 + 1e-5) return;
    const timing = PropHandoffTimingSchema.safeParse({
      first, second, leadSwitchFrame, flightEndFrame: frameIndexForTimeMs(pass.endMs),
      releasePush: { x: Math.max(-100, Math.min(100, x)), y: Math.max(-100, Math.min(100, y)) },
      depthMode,
    });
    if (timing.success) return timing.data;
  } catch { /* Unverifiable legacy evidence must not become a replacement draft. */ }
}

export class HandoffReachError extends Error {
  constructor(readonly shotId: string, readonly propId: string, readonly frame: number, grip: string, readonly residual: number,
    readonly actorId: string, readonly actual: Point, readonly target: Point) {
    super(grip + '在第 ' + frame + ' 帧够不到（差 ' + residual.toFixed(1) + ' px）。'
      + '先调腕、臂、肩。坐姿可保持支撑稍前倾，再试换握点、让未锁定的递物人递近或换接法。仅站姿可走近，起身或蹲下另排。');
  }
}

function handDefinition(project: Project, actor: Layer, handId: string, allowExistingLock = false) {
  const character = actor.source.kind === 'character'
    ? project.characters.find(row => actor.source.kind === 'character' && actor.source.characterId === row.id)
    : undefined;
  if (actor.locked) throw new Error(actor.name + '已锁定。保留原动作，可另试握点或换接法。');
  if (character?.mode !== 'adaptive-parts' || activeRiglessAppearance(character, actor)) {
    throw new Error('请使用未锁定且有真实手部骨骼的分件人物。');
  }
  const bone = contactHandBones(resolveEffectiveRig(character, actor)).find(item => item.id === handId);
  if (!bone) {
    throw new Error(actor.name + '请选择唯一显式标定的左/右手骨末端。');
  }
  if (!allowExistingLock && actor.endEffectorLocks?.some(lock => lock.boneId === handId)) {
    throw new Error(actor.name + '的手已有末端锁，请先移除该手的冲突锁；其余手修不动。');
  }
  return bone;
}

/** Check authored/evaluated Part visibility, not coverage by other pixels. */
function assertVisibleMappedPalm(project: Project, shot: Shot, actor: Layer,
  performer: EvaluatedLayer, partId: string | undefined, timeMs: number) {
  // Previously supported hand-leaf-only rigs have no mapped palm to inspect.
  if (partId && !hasVisibleMappedPalm(project, shot, performer, partId, timeMs)) {
    throw new Error(actor.name + '在第 ' + frameIndexForTimeMs(timeMs) + ' 帧的已标定手掌不可见；请调整手势或显隐，原演法未改动。');
  }
}

/** Native owner transitions and child pose continuity, then bounded IK on the
 * two hand pivots. The prop never reads either solved hand as its parent. */
export function planPropHandoff(saved: Project, shotId: string, raw: PropHandoff, createId: () => string = () => crypto.randomUUID(),
  stage?: (clean: Project) => { project: Project; lean?: ContactPass['lean'] }): HandoffResult {
  const input = PropHandoffSchema.parse(raw);
  assertShotEditable(saved, shotId);
  const initial = saved.shots.find(row => row.id === shotId);
  if (!initial?.layers.some(row => row.id === input.propId)) throw new Error('请选择可编辑的单件舞台图像道具。');
  const pass = { kind: 'handoff' as const, shotId, layerId: input.propId,
    startMs: frameTimeMs(Math.min(input.first.graspFrame, input.second.graspFrame)), endMs: frameTimeMs(input.flightEndFrame) };
  const conflicts = initial.layers.find(row => row.id === input.propId)?.contactPasses
    ?.filter(row => row.kind === 'handoff' && row.startMs < pass.endMs && pass.startMs < row.endMs) ?? [];
  if (conflicts.length > 1) throw new Error('与不止一个已有交接相交；请缩小范围。');
  const oldPass = conflicts[0];
  if (oldPass?.handoffSource) throw new Error('请从原镜头的交接道具发起跨镜重排。');
  if (input.cut && input.editorialCut) throw new Error('两种切镜方式需分别核对。');
  if (oldPass && oldPass.startMs !== pass.startMs)
    throw new Error('新交接与已采用的交接重叠；请从原起拍重排，或另选不重叠的范围。');
  if (oldPass?.handoffLink && !(input.cut || input.editorialCut))
    throw new Error('此次交接已有切镜，重排时须保留原起拍与切点。');
  if (input.editorialCut) return planEditorialHandoff(saved, shotId, input, input.editorialCut, pass, oldPass, createId);
  if (oldPass?.handoffLink && (oldPass.handoffLink.kind !== 'adjacent' || !input.cut ||
      oldPass.handoffLink.rightShotId !== input.cut.shotId || oldPass.handoffLink.rightPropId !== input.cut.propId ||
      oldPass.handoffLink.frame !== input.cut.afterFrame)) throw new Error('切镜或道具身份已改；未重排。');
  if (oldPass?.handoffLink?.kind === 'adjacent' &&
    Boolean(oldPass.handoffLink.carriedPosition) !== (input.cut?.carry === true)) {
    throw new Error('沿用已采用交接的原切镜与接续方式；核对模式不改下一镜。');
  }
  if (input.cut?.carry) assertExclusiveCarry(saved, shotId, input.cut.shotId);
  const clean = oldPass?.handoffLink?.kind === 'adjacent' && oldPass.handoffLink.carriedPosition
    ? restoreCarry(saved, oldPass, oldPass.handoffLink) : saved;
  const project = clearGeneratedContactPass(clean, pass);
  const shot = project.shots.find(row => row.id === shotId);
  const prop = shot?.layers.find(row => row.id === input.propId);
  const assetId = prop?.source.kind === 'asset' ? prop.source.assetId : undefined;
  if (!shot || !prop || prop.locked || prop.id === shot.backgroundLayerId || prop.maskTargets?.length ||
    prop.source.kind !== 'asset' || !project.assets.some(row => row.id === assetId && row.kind === 'image')) {
    throw new Error('请选择可编辑的单件舞台图像道具。');
  }
  if (shot.sharedSceneLink || prop.parentKeys?.length || prop.proceduralMotion?.some(row => row.enabled)) {
    throw new Error('道具已有挂接时序、程序运动或共享场景绑定；先复制到独立选段。');
  }
  const grips = [input.first, input.second].map(grip => {
    const actor = shot.layers.find(row => row.id === grip.actorId);
    const mark = prop.contactMarks?.find(row => row.id === grip.markId && row.kind === 'grip');
    if (!actor || !mark || grip.graspFrame >= grip.releaseFrame) throw new Error('请给每个人选手、命名握点与有效的松手帧。');
    const hand = handDefinition(project, actor, grip.handId);
    return { ...grip, actor, mark, palmPartId: hand.partId };
  });
  const first = grips[0]!, second = grips[1]!;
  const placeOnRelease = input.releaseMode === 'place';
  const support = input.supportPartId ? { kind: 'character-part' as const, partId: input.supportPartId } : undefined;
  if (support && (!placeOnRelease || second.releaseFrame < first.releaseFrame))
    throw new Error('随接手者放稳时，请让递物人先松手或同时松手。');
  if (support && support.partId === second.palmPartId)
    throw new Error('请选松手后承托道具的部件，不能仍绑在松开的手上。');
  if (placeOnRelease && input.releasePush && (input.releasePush.x !== 0 || input.releasePush.y !== 0))
    throw new Error('放稳不能同时推出；请移除推出偏移，或改用飞出。');
  const start = Math.min(first.graspFrame, second.graspFrame), release = Math.max(first.releaseFrame, second.releaseFrame);
  const overlapStart = Math.max(first.graspFrame, second.graspFrame), overlapEnd = Math.min(first.releaseFrame, second.releaseFrame);
  if (first.actorId === second.actorId || first.markId === second.markId || overlapEnd <= overlapStart ||
    release - start > 120 || input.flightEndFrame <= release || input.flightEndFrame - release > 24 ||
    frameTimeMs(input.flightEndFrame) > lastValidFrameTime(shot.durationMs) ||
    (input.leadSwitchFrame !== undefined && (input.leadSwitchFrame < overlapStart || input.leadSwitchFrame >= overlapEnd))) {
    throw new Error('需两人、两个握点和共同握持区间；主导切换必须在两人都握住时，最后松手后保留飞出或放稳区间。');
  }
  const roleAt = (frame: number) => {
    const active = (grip: typeof first) => grip.graspFrame <= frame && grip.releaseFrame > frame;
    return active(first) && active(second) ? (input.leadSwitchFrame !== undefined && frame >= input.leadSwitchFrame ? second : first)
      : active(first) ? first : active(second) ? second : undefined;
  };

  const staged = stage?.(project);
  let next = staged?.project ?? project;
  const changes: { frame: number; ownerId: string | null; name: string }[] = [];
  let previous: string | null | undefined;
  for (let frame = start; frame <= release; frame++) {
    const lead = roleAt(frame);
    const target = frame === release ? support : undefined;
    const ownerId = lead?.actorId ?? (target ? second.actorId : null);
    if (ownerId === previous && !target) continue;
    // Hand constraints only run before release. The support key preserves
    // the release pose, even when the same actor was already the lead.
    next = layers.setParentKey(next, shotId, prop.id, frameTimeMs(frame), ownerId, { depthMode: input.depthMode, target });
    changes.push({ frame, ownerId, name: lead?.actor.name ?? (target ? '放稳 · ' + second.actor.name : placeOnRelease ? '放稳' : '自由飞行') });
    previous = ownerId;
  }
  const shotIn = (from: Project) => from.shots.find(row => row.id === shotId)!;
  const propPose = (frame: number) => visible(pose(next, shotIn(next), frameTimeMs(frame)), prop);
  const edge = propPose(release);
  const launch = pivot(edge), before = pivot(propPose(release - 1));
  const velocity = placeOnRelease ? { x: 0, y: 0 } : { x: launch.x - before.x + (input.releasePush?.x ?? 0),
    y: launch.y - before.y + (input.releasePush?.y ?? 0) };
  if (!placeOnRelease && Math.hypot(velocity.x, velocity.y) < 0.5) throw new Error('最后脱手没有飞出方向，请保留前一帧施力或输入明确的推出偏移。');
  next = motion.applyStagedPositionSamples(next, { shotId, layerId: prop.id }, Array.from(
    { length: input.flightEndFrame - release + 1 }, (_, i) => {
      const space = support && propPose(release + i).parentSpace;
      const point = space ? pointThroughContactMatrix(space, edge)
        : { x: launch.x + velocity.x * i, y: launch.y + velocity.y * i };
      return { timeMs: frameTimeMs(release + i), point };
    }), false);
  if (placeOnRelease) {
    const measure = support ? layerPoseMatrix : evaluatedLayerWorldMatrix;
    const expected = measure(edge);
    const placedShot = shotIn(next);
    const layer = placedShot.layers.find(row => row.id === prop.id)!;
    const startMs = frameTimeMs(release), endMs = frameTimeMs(input.flightEndFrame);
    const times = new Set<number>();
    const within = (time: number) => { if (time >= startMs && time <= endMs) times.add(time); };
    // Keep the preview grid checks, but also evaluate native boundaries a
    // high-fps render can reach between those samples (including short hides).
    for (let frame = release; frame <= input.flightEndFrame; frame++) {
      const first = frameTimeMs(frame);
      within(first);
      if (frame < input.flightEndFrame) within(Math.floor((first + frameTimeMs(frame + 1)) / 2));
    }
    for (const track of prop.shotMotion?.tracks ?? []) for (const key of track.keys) within(key.timeMs);
    for (const key of layer.parentKeys ?? []) { within(key.timeMs - 1); within(key.timeMs); }
    for (const event of placedShot.timelineEvents) if ('layerId' in event && event.layerId === layer.id) {
      for (const edge of [event.startMs, event.endMs]) { within(edge - 1); within(edge); within(edge + 1); }
    }
    if (times.size > 128) throw new Error('放稳区间的道具关键点过密；请缩短区间或保留原演法。');
    for (const time of [...times].sort((a, b) => a - b)) {
      const failure = `第 ${frameIndexForTimeMs(time)} 帧（${time} ms）道具仍在运动、挂接或不可见，无法在松手位置放稳；原演法未改动。`;
      const at = pose(next, placedShot, time);
      const held = visible(at, layer, failure);
      const actual = measure(held);
      const binding = resolveLayerParentBindingAtTime(layer, time);
      if (support) {
        const receiver = visible(at, second.actor, failure);
        const target = binding.parentAttachment?.target;
        if (target?.kind !== 'character-part' || target.partId !== support.partId || !held.parentSpace ||
            !hasVisibleMappedPalm(next, placedShot, receiver, support.partId, time))
          throw new Error('第 ' + frameIndexForTimeMs(time) + ' 帧承托部件不可见或已失接，请重选支撑。');
      }
      if (binding.parentLayerId !== (support ? second.actorId : undefined) ||
          Math.hypot(actual.tx - expected.tx, actual.ty - expected.ty) > 0.01 ||
          Math.max(Math.abs(actual.a - expected.a), Math.abs(actual.b - expected.b),
            Math.abs(actual.c - expected.c), Math.abs(actual.d - expected.d)) > 0.001) {
        throw new Error(failure);
      }
    }
  }

  const solver = new CharacterEndEffectorLockService({ createId });
  const paths = grips.map(grip => ({
    grip, samples: Array.from({ length: grip.releaseFrame - grip.graspFrame + 1 }, (_, i) => {
      const frame = grip.graspFrame + i;
      return { timeMs: frameTimeMs(frame), point: pointThroughContactMatrix(evaluatedLayerWorldMatrix(propPose(frame)), grip.mark.start) };
    }),
    center: createCharacterPartAnimationClip(project, shotId, grip.actorId).adaptiveBasis.fixedCharacterCenter,
  }));
  for (const { grip, samples } of paths) {
    next = solver.addLock(next, { shotId, layerId: grip.actorId }, {
      boneId: grip.handId, space: 'stage', target: samples[0]!.point, targetSamples: samples,
      activeRange: { startMs: samples[0]!.timeMs, endMs: samples.at(-1)!.timeMs },
    });
  }
  let maxResidual = 0;
  const solvedShot = shotIn(next);
  const sameProp = propCopies(solvedShot, prop);
  for (let frame = start; frame < release; frame++) {
    const frameStart = frameTimeMs(frame);
    for (const time of [frameStart, Math.floor((frameStart + frameTimeMs(frame + 1)) / 2)]) {
      const at = pose(next, solvedShot, time);
      if (frame >= overlapStart && frame < overlapEnd) {
        assertSingleVisibleProp(at, sameProp, prop.id, `共握第 ${frame} 帧`, { project: next, shot: solvedShot, timeMs: time });
      }
      const held = visible(at, prop);
      for (const { grip, center } of paths) {
        if (frame < grip.graspFrame || frame >= grip.releaseFrame) continue;
        const performer = visible(at, grip.actor);
        assertVisibleMappedPalm(next, solvedShot, grip.actor, performer, grip.palmPartId, time);
        if (Math.abs((performer.effectiveDepth ?? 0) - (held.effectiveDepth ?? 0)) > 1e-6) {
          throw new Error(grip.actor.name + ' · ' + grip.mark.name + '在第 ' + frame + ' 帧不同层深，不算真实接触。');
        }
        const leaf = performer.characterBonePose?.find(row => row.boneId === grip.handId)?.world;
        const target = pointThroughContactMatrix(evaluatedLayerWorldMatrix(held), grip.mark.start);
        if (!leaf) throw new Error(grip.actor.name + '缺少可求值手姿。');
        const actual = pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(performer, center), { x: leaf.tx, y: leaf.ty });
        const residual = Math.hypot(actual.x - target.x, actual.y - target.y);
        if (residual > CHARACTER_END_EFFECTOR_LOCK_TOLERANCE) {
          throw new HandoffReachError(shotId, prop.id, frame, grip.actor.name + ' · ' + grip.mark.name, residual, grip.actorId, actual, target);
        }
        maxResidual = Math.max(maxResidual, residual);
      }
    }
  }
  const contactEdges = grips.flatMap(grip => [frameTimeMs(grip.graspFrame), frameTimeMs(grip.releaseFrame)]);
  for (const sample of shotOutputSamples(next, shotId, {
    startMs: frameTimeMs(overlapStart), endMs: frameTimeMs(overlapEnd),
  }, contactEdges, input.outputFps)) {
    assertSingleVisibleProp(pose(next, sample.shot, sample.timeMs, true),
      propCopies(sample.shot, prop), prop.id, `成片第 ${sample.frame} 帧`,
      { project: next, shot: sample.shot, timeMs: sample.timeMs, outputFrame: true });
  }
  for (let frame = start; frame < release; frame++) {
    if (frame >= overlapStart && frame < overlapEnd) continue;
    const frameStart = frameTimeMs(frame);
    for (const time of [frameStart, Math.floor((frameStart + frameTimeMs(frame + 1)) / 2)]) {
      assertSingleVisibleProp(pose(next, solvedShot, time), sameProp, prop.id, `交接第 ${frame} 帧`,
        { project: next, shot: solvedShot, timeMs: time });
    }
  }
  let transfer: ReturnType<typeof verifyCut>['receipt'] | undefined;
  let link: HandoffLink | undefined;
  if (input.cut) {
    const linked = verifyCut(next, shotIn(next), prop, input.cut, input.flightEndFrame, input.outputFps);
    const { shotId: rightShotId, propId: rightPropId } = input.cut;
    link = { kind: 'adjacent', rightShotId, rightPropId, frame: input.cut.afterFrame };
    if (input.cut.carry) {
      const right = (state: Project) => state.shots.find(row => row.id === rightShotId)!.layers.find(row => row.id === rightPropId)!;
      const position = ({ x, y }: Layer) => ({ x, y });
      link.carriedPosition = { before: position(right(next)), after: position(right(linked.project)) };
      next = recordGeneratedContactPass(next, linked.project, { ...carryAddress(rightShotId, rightPropId),
        handoffSource: { shotId, propId: input.propId } });
    } else next = linked.project;
    transfer = linked.receipt;
  }
  const { first: firstTiming, second: secondTiming, leadSwitchFrame, flightEndFrame, releaseMode, releasePush, depthMode } = input;
  return { project: recordGeneratedContactPass(project, next, { ...pass, handoffLink: link,
    ...(staged?.lean && { lean: staged.lean }), handoffTiming: {
    first: firstTiming, second: secondTiming, leadSwitchFrame, flightEndFrame, releaseMode, releasePush, depthMode,
    ...(support && { supportPartId: support.partId }),
  } }),
    changes, checkpoints: handoffCheckpoints(input), launch, velocity, maxResidual,
    ...(placeOnRelease && { releaseMode: 'place' as const }), ...(transfer && { transfer }) };
}

type PassAddress = Pick<ContactPass, 'kind' | 'shotId' | 'layerId' | 'startMs' | 'endMs'>;
type EditorialLink = Extract<HandoffLink, { kind: 'editorial' }>;
type HandoffResult = { project: Project; changes: { frame: number; ownerId: string | null; name: string }[];
  checkpoints: ReturnType<typeof handoffCheckpoints>;
  launch: Point; velocity: Point; maxResidual: number; releaseMode?: 'place'; transfer?: ReturnType<typeof verifyCut>['receipt'];
  split?: Omit<EditorialLink, 'kind' | 'frame' | 'rightPropId' | 'actorPairs'> };

const carryAddress = (shotId: string, layerId: string): PassAddress => ({
  kind: 'handoff', shotId, layerId, startMs: 0, endMs: frameTimeMs(2),
});
function requireCounterpart(project: Project, address: PassAddress, source: { shotId: string; propId: string }) {
  assertShotEditable(project, address.shotId);
  const layer = project.shots.find(row => row.id === address.shotId)?.layers.find(row => row.id === address.layerId);
  const pass = layer?.contactPasses?.find(row => row.kind === address.kind && row.shotId === address.shotId &&
    row.layerId === address.layerId && row.startMs === address.startMs && row.endMs === address.endMs && row.handoffSource?.shotId === source.shotId && row.handoffSource?.propId === source.propId);
  if (!layer || !pass) throw new Error('上次生成的跨镜轨道记录已改变；保留现有编排。');
  return layer;
}
function assertExclusiveCarry(project: Project, sourceId: string, targetId: string) {
  for (const shotId of [sourceId, targetId]) {
    const activeId = editorialSequence(project)?.id;
    const references = (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences
      .filter(occurrence => occurrence.shotId === shotId).map(occurrence => ({ sequenceId: sequence.id, occurrence })));
    if (references.length > 1 || references.some(ref => ref.sequenceId !== activeId || ref.occurrence.takeId) ||
      project.shotTakes?.some(row => row.shotId === shotId)) {
      throw new Error('跨镜接续的源镜头或下一镜被其他出镜／演法复用；仅核对，不覆盖共用内容。');
    }
  }
}
function restoreCarry(project: Project, source: ContactPass, link: Extract<HandoffLink, { kind: 'adjacent' }>) {
  const address = carryAddress(link.rightShotId, link.rightPropId);
  const current = requireCounterpart(project, address, { shotId: source.shotId, propId: source.layerId });
  const owned = link.carriedPosition!;
  if (current.x !== owned.after.x || current.y !== owned.after.y) throw new Error('下一镜道具基准已手修；保留现有编排。');
  if (source.shotId === address.shotId) throw new Error('跨镜记录无效。');
  return layers.updatePosition(clearGeneratedContactPass(project, address), address.shotId, address.layerId, owned.before);
}

function planEditorialHandoff(saved: Project, shotId: string, input: PropHandoff,
  cut: NonNullable<PropHandoff['editorialCut']>, address: PassAddress, old: ContactPass | undefined,
  createId: () => string): HandoffResult {
  const source = saved.shots.find(row => row.id === shotId)!;
  const prop = source.layers.find(row => row.id === input.propId)!;
  const actors = [input.first, input.second].map(grip => source.layers.find(row => row.id === grip.actorId));
  if (!actors[0] || !actors[1] || cut.frame <= Math.min(input.first.graspFrame, input.second.graspFrame) ||
    cut.frame > input.flightEndFrame) throw new Error('需选择原交接人物，以及仍在交接或飞行段内的切点。');
  const local = { ...input, editorialCut: undefined, cut: undefined };
  let unsolved: Project, link: EditorialLink;
  if (old?.handoffLink) {
    if (old.handoffLink.kind !== 'editorial') throw new Error('已有不同类型的交接切镜；未重排。');
    link = old.handoffLink;
    if (link.sequenceId !== cut.sequenceId || link.leftOccurrenceId !== cut.occurrenceId || link.frame !== cut.frame ||
      actors.some(actor => !link.actorPairs.some(pair => pair.left === actor?.id))) throw new Error('仅能按原人物、出镜和切点重排。');
    const right = { ...address, shotId: link.rightShotId, layerId: link.rightPropId, startMs: old.startMs, endMs: old.endMs };
    requireCounterpart(saved, right, { shotId, propId: input.propId });
    unsolved = clearGeneratedContactPass(clearGeneratedContactPass(saved, right), address);
  } else {
    const initial = splitHandoffOccurrence(clearGeneratedContactPass(saved, address), shotId, cut, prop, Math.min(input.first.graspFrame, input.second.graspFrame),
      input.flightEndFrame, createId, [actors[0], actors[1]]);
    unsolved = initial.project;
    link = initial.link;
  }
  assertEditorialLink(unsolved, shotId, link);
  // Validate the actual requested output even when the caller has not made
  // that sequence active. Restore the caller's active sequence before saving.
  const left = planPropHandoff(editorialView(unsolved, link.sequenceId), shotId, local, createId);
  const counterpart = (grip: PropHandoff['first']) => ({
    ...grip, actorId: link.actorPairs.find(pair => pair.left === grip.actorId)!.right,
  });
  const right = planPropHandoff(left.project, link.rightShotId, { ...local, propId: link.rightPropId,
    first: counterpart(local.first), second: counterpart(local.second) }, createId);
  verifyEditorialHandoff(right.project, shotId, prop, link, input.outputFps);
  const linked = ProjectSchema.parse({ ...right.project, activeEditorialSequenceId: saved.activeEditorialSequenceId,
    shots: right.project.shots.map(shot => {
    if (shot.id !== shotId && shot.id !== link.rightShotId) return shot;
    const left = shot.id === shotId;
    return { ...shot, layers: shot.layers.map(layer => layer.id !== (left ? prop.id : link.rightPropId) ? layer : {
      ...layer, contactPasses: layer.contactPasses?.map(pass => pass.kind === 'handoff' && pass.startMs === address.startMs &&
        pass.endMs === address.endMs ? { ...pass, ...(left ? { handoffLink: link } : { handoffSource: { shotId, propId: prop.id } }) } : pass),
    }) };
  }) });
  const { sequenceId, leftOccurrenceId, rightOccurrenceId, rightShotId, cutSequenceTime } = link;
  return { ...left, project: linked, maxResidual: Math.max(left.maxResidual, right.maxResidual),
    split: { sequenceId, leftOccurrenceId, rightOccurrenceId, rightShotId, cutSequenceTime } };
}

function assertEditorialLink(project: Project, shotId: string, link: EditorialLink) {
  const spans = editorialClock(editorialView(project, link.sequenceId)).spans;
  const left = spans.find(span => span.occurrence?.id === link.leftOccurrenceId);
  const right = left && spans[left.index + 1];
  const at = frameTimeMs(link.frame);
  if (left?.shot.id !== shotId || right?.shot.id !== link.rightShotId || right?.occurrence?.id !== link.rightOccurrenceId ||
    left.sourceOutMs !== at || right.sourceInMs !== at || left.endMs !== link.cutSequenceTime ||
    left.rate !== 1 || right.rate !== 1 || left.reverse || right.reverse || left.transitionMs > 0 || right.transitionMs > 0 ||
    left.occurrence?.takeId || right.occurrence?.takeId || left.occurrence?.exchange?.gap || right.occurrence?.exchange?.gap ||
    spans.filter(span => span.shot.id === shotId || span.shot.id === link.rightShotId).length !== 2 ||
    project.shotTakes?.some(take => take.shotId === shotId || take.shotId === link.rightShotId) ||
    project.editorialSequences?.some(seq => seq.id !== link.sequenceId &&
      seq.occurrences.some(row => row.shotId === shotId || row.shotId === link.rightShotId))) {
    throw new Error('原切镜的出镜、边界或复用已改变；保留现有编排。');
  }
}

/** Formal duplicate + occurrence trim: retain one independently editable Shot on
 * each side and do not retime the layers, locks or unrelated creator keys. */
function splitHandoffOccurrence(project: Project, shotId: string, cut: NonNullable<PropHandoff['editorialCut']>,
  prop: Layer, firstFrame: number, finalFrame: number, createId: () => string, actors: readonly Layer[]) {
  const sequence = editorialSequence(project, cut.sequenceId);
  const spans = editorialClock(editorialView(project, cut.sequenceId)).spans;
  const left = spans.find(span => span.occurrence?.id === cut.occurrenceId);
  const original = left?.occurrence;
  const successor = left && spans[left.index + 1];
  const sourceAt = frameTimeMs(cut.frame);
  if (!sequence || !left || !original || original.shotId !== shotId || original.takeId ||
    project.shotTakes?.some(set => set.shotId === shotId) || original.exchange?.gap || left.rate !== 1 || left.reverse ||
    left.transitionMs > 0 || (successor?.transitionMs ?? 0) > 0 ||
    cut.frame <= firstFrame || cut.frame > finalFrame || sourceAt <= left.sourceInMs || sourceAt >= left.sourceOutMs) {
    throw new Error('需选同一演法的无重叠原速出镜，并在交接或飞行段内选择切点。');
  }
  const cutSequenceTime = left.startMs + sourceAt - left.sourceInMs;
  // Native shot duplication preserves independent editable layer IDs, visual
  // parents and the character-space definitions shared without mutation.
  const sourceIndex = project.shots.findIndex(row => row.id === shotId);
  const originalShot = project.shots[sourceIndex]!;
  const rebind = rebindShotContentCharacterActions(project, originalShot);
  if (JSON.stringify(rebind.timelineEvents) !== JSON.stringify(originalShot.timelineEvents) ||
    JSON.stringify(rebind.retainedBeyondDuration) !== JSON.stringify(originalShot.retainedBeyondDuration)) {
    throw new Error('镜头含私有实例动作，独立复制会改用共享来源；可继续本镜交接，不能自动建切镜。');
  }
  const made = new ShotService({ createId }).duplicate(project, shotId);
  const right = made.shots[sourceIndex + 1]!;
  const source = made.shots[sourceIndex]!;
  const rightProp = right.layers[source.layers.findIndex(layer => layer.id === prop.id)];
  if (prop.source.kind !== 'asset' || rightProp?.source.kind !== 'asset' || rightProp.source.assetId !== prop.source.assetId)
    throw new Error('切镜后缺少原道具的实际副本。');
  const actorPairs = actors.map(actor => {
    const copy = right.layers[source.layers.findIndex(layer => layer.id === actor.id)];
    if (!copy) throw new Error('切镜后缺少人物。');
    return { left: actor.id, right: copy.id };
  });
  const id = createId();
  const linked = saveEditorialSequence(made, { ...sequence, occurrences: sequence.occurrences.flatMap(row => row.id !== original.id
    ? [row] : [{ ...row, sourceOutMs: sourceAt }, { ...row, id, shotId: right.id, sourceInMs: sourceAt,
      transitionIn: undefined }]), markers: sequence.markers?.map(row => row.occurrenceId === original.id && row.timeMs >= cutSequenceTime
    ? { ...row, occurrenceId: id } : row) });
  const link: EditorialLink = { kind: 'editorial', sequenceId: sequence.id, leftOccurrenceId: original.id,
    rightOccurrenceId: id, rightShotId: right.id, rightPropId: rightProp.id, frame: cut.frame, cutSequenceTime, actorPairs };
  return { project: linked, link };
}

function verifyEditorialHandoff(project: Project, shotId: string, prop: Layer, link: EditorialLink, fps?: number) {
  const source = project.shots.find(row => row.id === shotId)!, right = project.shots.find(row => row.id === link.rightShotId)!;
  const rightProp = right.layers.find(row => row.id === link.rightPropId)!;
  const at = frameTimeMs(link.frame);
  const view = editorialView(project, link.sequenceId);
  const spans = editorialClock(view).spans;
  const outgoing = spans.find(span => span.occurrence?.id === link.leftOccurrenceId);
  const incoming = outgoing && spans[outgoing.index + 1];
  if (!outgoing || !incoming || prop.source.kind !== 'asset' || rightProp.source.kind !== 'asset' ||
    rightProp.source.assetId !== prop.source.assetId) throw new Error('切镜道具身份变化，未确认交接。');
  verifyCutPictures(view, outgoing, incoming, prop, rightProp, fps);
  const leftAt = pose(project, source, at), rightAt = pose(project, right, at);
  const leftPose = visible(leftAt, prop), rightPose = visible(rightAt, rightProp);
  const leftParent = resolveLayerParentBindingAtTime(source.layers.find(row => row.id === prop.id)!, at).parentLayerId;
  const rightParent = resolveLayerParentBindingAtTime(rightProp, at).parentLayerId;
  const a = evaluatedLayerWorldMatrix(leftPose), b = evaluatedLayerWorldMatrix(rightPose);
  if ((leftParent ? link.actorPairs.find(pair => pair.left === leftParent)?.right : undefined) !== rightParent ||
    Boolean(leftParent) !== Boolean(rightParent) ||
    Math.max(...(['a', 'b', 'c', 'd', 'tx', 'ty'] as const).map(key => Math.abs(a[key] - b[key]))) > 1e-5 ||
    Math.abs((leftPose.effectiveDepth ?? 0) - (rightPose.effectiveDepth ?? 0)) > 1e-5) {
    throw new Error('切镜处道具姿态或归属不能连续；保留现有编排。');
  }
  for (const pair of link.actorPairs) {
    const actor = source.layers.find(row => row.id === pair.left)!, copy = right.layers.find(row => row.id === pair.right)!;
    if (actor.source.kind !== 'character' || copy.source.kind !== 'character' || actor.source.characterId !== copy.source.characterId)
      throw new Error('切镜人物身份已变化。');
    for (const frame of [link.frame - 1, link.frame, link.frame + 1]) {
      const time = frameTimeMs(frame);
      if (time > lastValidFrameTime(source.durationMs) || time > lastValidFrameTime(right.durationMs)) continue;
      const a = visible(frame === link.frame ? leftAt : pose(project, source, time), actor);
      const b = visible(frame === link.frame ? rightAt : pose(project, right, time), copy);
      if (!a.characterBonePose?.length || JSON.stringify(a.characterBonePose) !== JSON.stringify(b.characterBonePose) ||
        Math.hypot(pivot(a).x - pivot(b).x, pivot(a).y - pivot(b).y) > 1e-5) {
        throw new Error(actor.name + '在原切点附近的手姿不一致；保留现有编排。');
      }
    }
  }
}

function verifyCut(project: Project, source: Shot, prop: Layer, cut: NonNullable<PropHandoff['cut']>, lastFrame: number, fps?: number) {
  const sequence = editorialSequence(project);
  if (sequence) {
    const clock = editorialClock(project);
    const matches = clock.spans.filter(span => span.shot.id === source.id);
    const outgoing = matches[0];
    const incoming = outgoing && clock.spans[outgoing.index + 1];
    if (matches.length !== 1 || !outgoing || !incoming || incoming.shot.id !== cut.shotId ||
      outgoing.sourceOutMs !== source.durationMs || incoming.sourceInMs !== 0 ||
      outgoing.rate !== 1 || incoming.rate !== 1 || outgoing.reverse || incoming.reverse ||
      incoming.transitionMs || outgoing.occurrence?.takeId || incoming.occurrence?.takeId) {
      throw new Error('剪辑序列不在本票支持的无变速、无重叠直切范围。');
    }
  }
  const next = project.shots[project.shots.findIndex(shot => shot.id === source.id) + 1];
  const copy = next?.layers.find(row => row.id === cut.propId);
  if (!next || next.id !== cut.shotId || prop.source.kind !== 'asset' || copy?.source.kind !== 'asset' ||
    prop.source.assetId !== copy.source.assetId || cut.afterFrame < 1 || cut.afterFrame > lastFrame ||
    frameTimeMs(cut.afterFrame + 1) < source.durationMs || frameTimeMs(cut.afterFrame) >= source.durationMs) {
    throw new Error('请选择实际切镜边界和紧邻镜头的同一鸡腿素材。');
  }
  const time = frameTimeMs(cut.afterFrame);
  const left = visible(pose(project, source, time), prop);
  let revised = project;
  let target = next;
  if (cut.carry) {
    assertShotEditable(project, next.id);
    if (cut.ownerId || copy.parentKeys?.length || copy.parentLayerId || copy.cameraSpace === 'screen' ||
      copy.locked || copy.shotMotion?.tracks.length || copy.proceduralMotion?.some(row => row.enabled) ||
      next.sharedSceneLink || next.timelineEvents.some(event => 'layerId' in event && event.layerId === copy.id)) {
      throw new Error('下一镜已有道具编排或挂接，不覆盖；可改用只核对衔接。');
    }
    const current = pivot(left);
    const prior = pivot(visible(pose(project, source, frameTimeMs(cut.afterFrame - 1)), prop));
    const step = { x: current.x - prior.x, y: current.y - prior.y };
    revised = layers.updatePosition(project, next.id, copy.id, { x: current.x + step.x, y: current.y + step.y });
    revised = motion.applyStagedPositionSamples(revised, { shotId: next.id, layerId: copy.id }, [
      { timeMs: 0, point: { x: current.x + step.x, y: current.y + step.y } },
      { timeMs: frameTimeMs(1), point: { x: current.x + 2 * step.x, y: current.y + 2 * step.y } },
    ], false);
    target = revised.shots.find(row => row.id === next.id)!;
  }
  const spans = editorialClock(revised).spans;
  const outgoing = spans.find(span => span.shot.id === source.id);
  const incoming = outgoing && spans[outgoing.index + 1];
  if (!outgoing || !incoming || incoming.shot.id !== target.id) throw new Error('切镜镜头已变化，未确认交接。');
  verifyCutPictures(revised, outgoing, incoming, prop, copy, fps);
  const right = visible(pose(revised, target, 0), copy);
  const leftOwner = resolveLayerParentBindingAtTime(source.layers.find(row => row.id === prop.id)!, time).parentLayerId;
  const rightOwner = resolveLayerParentBindingAtTime(copy, 0).parentLayerId;
  const leftActor = source.layers.find(row => row.id === leftOwner);
  const rightActor = next.layers.find(row => row.id === rightOwner);
  if ((rightOwner ?? null) !== cut.ownerId || Boolean(leftOwner) !== Boolean(rightOwner) ||
    (leftOwner && (leftActor?.source.kind !== 'character' || rightActor?.source.kind !== 'character' ||
      leftActor.source.characterId !== rightActor.source.characterId))) {
    throw new Error('切镜后道具归属不同，先用正式挂接键对齐接手人。');
  }
  const a = evaluatedLayerWorldMatrix(left), b = evaluatedLayerWorldMatrix(right);
  const nextPoint = pivot(visible(pose(revised, target, frameTimeMs(1)), copy));
  const prior = pivot(visible(pose(project, source, frameTimeMs(cut.afterFrame - 1)), prop));
  if (Math.hypot(b.tx - (2 * a.tx - prior.x), b.ty - (2 * a.ty - prior.y)) > 2 ||
    Math.hypot(nextPoint.x - b.tx - (a.tx - prior.x), nextPoint.y - b.ty - (a.ty - prior.y)) > 2 ||
    Math.max(Math.abs(a.a - b.a), Math.abs(a.b - b.b), Math.abs(a.c - b.c), Math.abs(a.d - b.d)) > 0.02 ||
    Math.abs((left.effectiveDepth ?? 0) - (right.effectiveDepth ?? 0)) > 0.01) {
    throw new Error('切镜后的姿态、层深或运动不接续；请在下一镜第一帧校准，不会覆盖原镜头。');
  }
  return { project: revised, receipt: {
    shotId: next.id, propId: copy.id, ownerId: cut.ownerId, throughFrame: cut.afterFrame, carried: cut.carry === true,
  } };
}

/** Preserve the authored-flight path. An explicit generated flight instead
 * builds ordinary staged position keys from its release pose to the real grip. */
export function planAuthoredPropCatch(project: Project, shotId: string, raw: AuthoredPropCatch): ReturnType<typeof planNativeAlignedGrip> & {
  generatedFlight?: { startFrame: number; liftPx: number; launch: Point; destination: Point };
  holdRepair?: { basis: 'native-geometry'; requiresVisualReview: true; preservedFreeTrajectory: true;
    primarySwitch?: NonNullable<AuthoredPropCatch['holdRepair']>['primarySwitch']; outgoingReleasedAtFrame?: number };
  split?: ReturnType<typeof splitPropFlightAtCut>['split'];
} {
  const input = AuthoredPropCatchSchema.parse(raw);
  if (input.holdRepair && input.flight) throw new Error('已编好握持的局部修复不能同时生成飞行。');
  if (!input.flight) return planNativeAlignedGrip(project, shotId, input);
  assertShotEditable(project, shotId);
  const flight = input.flight;
  const shot = project.shots.find(row => row.id === shotId);
  const prop = shot?.layers.find(row => row.id === input.propId);
  const actor = shot?.layers.find(row => row.id === input.receiverId);
  const mark = prop?.contactMarks?.find(row => row.id === input.markId && row.kind === 'grip');
  if (!shot || !prop || !actor || !mark || prop.locked || prop.source.kind !== 'asset' || prop.maskTargets?.length ||
      shot.sharedSceneLink || prop.contactPasses?.length || prop.id === shot.backgroundLayerId ||
      !project.assets.some(asset => prop.source.kind === 'asset' && asset.id === prop.source.assetId && asset.kind === 'image')) {
    throw new Error('请选择独立镜头内可编辑的单件图片道具及确切握点。');
  }
  if (flight.startFrame >= input.frame || input.frame - flight.startFrame > 288 ||
      input.releaseFrame <= input.frame || input.releaseFrame - input.frame > 24 ||
      frameTimeMs(input.releaseFrame) > lastValidFrameTime(shot.durationMs)) {
    throw new Error('飞行区间须为 1–288 帧，握持 1–24 帧，且在镜头内。');
  }
  const hand = handDefinition(project, actor, input.handId, true);
  const startMs = frameTimeMs(flight.startFrame), catchMs = frameTimeMs(input.frame);
  const releaseMs = frameTimeMs(input.releaseFrame);
  if (prop.proceduralMotion?.some(row => row.enabled && row.startMs <= catchMs && row.endMs >= startMs) ||
      prop.parentKeys?.some(key => key.timeMs > startMs && key.timeMs <= releaseMs)) {
    throw new Error('飞行段已有归属键或控制器；保留原编排。');
  }
  const giver = shot.layers.find(row => row.id === flight.releaseFromActorId);
  const owner = resolveLayerParentBindingAtTime(prop, startMs).parentLayerId;
  if (flight.releaseFromActorId && (giver?.source.kind !== 'character' || giver.id === actor.id ||
      owner !== giver.id || prop.parentKeys?.some(key => key.timeMs === startMs)) ||
      !flight.releaseFromActorId && owner) {
    throw new Error('请明确指定实际脱手人物；不会覆盖原归属键。');
  }
  const launch = pivot(visible(pose(project, shot, startMs), prop));
  const base = giver ? layers.setParentKey(project, shotId, prop.id, startMs, null) : project;
  const baseShot = base.shots.find(row => row.id === shotId)!;
  const catchPose = pose(base, baseShot, catchMs);
  const receiver = visible(catchPose, actor), object = visible(catchPose, prop);
  assertVisibleMappedPalm(base, baseShot, actor, receiver, hand.partId, catchMs);
  const bone = receiver.characterBonePose?.find(row => row.boneId === input.handId)?.world;
  if (!bone || Math.abs((receiver.effectiveDepth ?? 0) - (object.effectiveDepth ?? 0)) > 1e-6)
    throw new Error('接住点没有可核对的同深度手骨。');
  const center = createCharacterPartAnimationClip(base, shotId, actor.id).adaptiveBasis.fixedCharacterCenter;
  const target = pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(receiver, center), { x: bone.tx, y: bone.ty });
  const objectMatrix = evaluatedLayerWorldMatrix(object);
  const grip = pointThroughContactMatrix(objectMatrix, mark.start);
  const destination = { x: target.x - grip.x + objectMatrix.tx, y: target.y - grip.y + objectMatrix.ty };
  // A quadratic arch (expressed using the existing cubic sampler) reaches
  // the requested endpoints and lifts by the specified height at mid-curve.
  const lerp = (t: number) => ({ x: launch.x + (destination.x - launch.x) * t,
    y: launch.y + (destination.y - launch.y) * t - flight.liftPx * 4 / 3 });
  const samples = sampleCubicBezierBySteps({ p0: launch, p1: lerp(1/3), p2: lerp(2/3), p3: destination },
    input.frame - flight.startFrame, flight.speedMode ?? 'constant').points;
  const motionProject = motion.applyStagedPositionSamples(base, { shotId, layerId: prop.id },
    samples.map((point, i) => ({ timeMs: frameTimeMs(flight.startFrame + i), point })), false);
  const movingShot = motionProject.shots.find(row => row.id === shotId)!;
  // Generated keys must actually win evaluation; preserve existing hands,
  // parent spaces and manually controlled motion instead of pretending a hit.
  for (const [i, point] of samples.entries()) {
    const timeMs = frameTimeMs(flight.startFrame + i);
    const actual = pivot(visible(pose(motionProject, movingShot, timeMs), prop));
    if (Math.hypot(point.x - actual.x, point.y - actual.y) > 1e-4)
      throw new Error('现有控制改变了道具飞行位置；保留原演法。');
  }
  const result = planNativeAlignedGrip(motionProject, shotId, input);
  assertPropFlightVisible(result.project, shotId, prop.id, startMs, releaseMs, flight.outputFps);
  const staged = flight.editorialCut ? splitPropFlightAtCut(result.project, shotId, prop.id,
    [actor.id, ...(giver ? [giver.id] : [])], flight.editorialCut, flight.startFrame, input.releaseFrame, flight.outputFps) : undefined;
  const localFlight = { startFrame: flight.startFrame, liftPx: flight.liftPx, speedMode: flight.speedMode,
    releaseFromActorId: flight.releaseFromActorId, outputFps: flight.outputFps };
  const recorded = staged ? staged.project : recordGeneratedContactPass(project, result.project, {
    kind: 'catch', shotId, layerId: prop.id, startMs, endMs: releaseMs,
    catchTiming: { receiverId: input.receiverId, handId: input.handId, markId: input.markId,
      frame: input.frame, releaseFrame: input.releaseFrame, flight: localFlight, launch, propAssetId: prop.source.assetId, gripPoint: mark.start },
  });
  return { ...result, project: recorded, generatedFlight: { startFrame: flight.startFrame, liftPx: flight.liftPx, launch, destination },
    ...(staged && { split: staged.split }) };
}

/** Rebuild only a newly generated local catch from its exact reversible
 * proof. The launch does not move, and the existing native solver must prove
 * the new catch and hold against the current performer. */
export function retimeGeneratedPropCatch(project: Project, shotId: string, propId: string, fromMs: number, toMs: number) {
  const shot = project.shots.find(row => row.id === shotId);
  const prop = shot?.layers.find(row => row.id === propId);
  const pass = prop?.contactPasses?.length === 1 ? prop.contactPasses[0] : undefined;
  const timing = pass?.catchTiming;
  const targetFrame = frameIndexForTimeMs(toMs);
  if (!shot || !prop || !pass || pass.kind !== 'catch' || !timing || pass.shotId !== shotId || pass.layerId !== propId ||
      pass.handoffLink || pass.handoffSource || frameTimeMs(timing.frame) !== fromMs || frameTimeMs(targetFrame) !== toMs ||
      frameTimeMs(timing.flight.startFrame) !== pass.startMs || frameTimeMs(timing.releaseFrame) !== pass.endMs)
    throw new Error('没有与此标记精确对应的本镜头生成接住记录；请重新编排，不移动原键。');
  const { launch, propAssetId, gripPoint, ...authored } = timing;
  const currentMark = prop.contactMarks?.find(mark => mark.id === timing.markId && mark.kind === 'grip');
  if (prop.source.kind !== 'asset' || prop.source.assetId !== propAssetId || !currentMark ||
      currentMark.start.x !== gripPoint.x || currentMark.start.y !== gripPoint.y)
    throw new Error('道具素材或握点已经手修；保留原演法。');
  const cleared = clearGeneratedContactPass(project, pass);
  const clearedShot = cleared.shots.find(row => row.id === shotId)!;
  const clearedProp = clearedShot.layers.find(row => row.id === propId)!;
  const currentLaunch = pivot(visible(pose(cleared, clearedShot, pass.startMs), clearedProp));
  if (Math.hypot(currentLaunch.x - launch.x, currentLaunch.y - launch.y) > 1e-5)
    throw new Error('脱手起点已经手修或变化；保留原演法。');
  const next = planAuthoredPropCatch(cleared, shotId, { ...authored, propId, frame: targetFrame,
    releaseFrame: timing.releaseFrame + targetFrame - timing.frame });
  return next;
}

/** Verify the actual output-grid samples and the native authored poses. */
export function assertPropFlightVisible(project: Project, shotId: string, propId: string,
  startMs: number, endMs: number, fps?: number) {
  const shot = project.shots.find(row => row.id === shotId)!;
  const prop = shot.layers.find(row => row.id === propId)!;
  for (let frame = frameIndexForTimeMs(startMs); frame <= frameIndexForTimeMs(endMs); frame++) {
    const timeMs = frameTimeMs(frame);
    assertSingleVisibleProp(pose(project, shot, timeMs), propCopies(shot, prop), prop.id, '第 ' + frame + ' 帧',
      { project, shot, timeMs });
  }
  for (const sample of shotOutputSamples(project, shotId, { startMs, endMs: endMs + 1 }, [startMs, endMs], fps)) {
    assertSingleVisibleProp(pose(project, sample.shot, sample.timeMs, true), propCopies(sample.shot, prop), prop.id,
      '成片第 ' + sample.frame + ' 帧', { project, shot: sample.shot, timeMs: sample.timeMs, outputFrame: true });
  }
}

/** Reuse the existing native duplication and hard-cut verifier after staging
 * the entire uninterrupted path. Each side remains independently editable. */
export function splitPropFlightAtCut(project: Project, shotId: string, propId: string, actorIds: readonly string[],
  cut: NonNullable<PropHandoff['editorialCut']>, firstFrame: number, lastFrame: number, fps?: number) {
  const shot = project.shots.find(row => row.id === shotId)!;
  const prop = shot.layers.find(row => row.id === propId)!;
  const actors = actorIds.map(id => shot.layers.find(row => row.id === id)!);
  const occurrence = editorialClock(editorialView(project, cut.sequenceId)).spans.find(span => span.occurrence?.id === cut.occurrenceId);
  if (!occurrence || frameTimeMs(firstFrame) < occurrence.sourceInMs || frameTimeMs(lastFrame) >= occurrence.sourceOutMs)
    throw new Error('请保留完整的飞行及落点／放手区间再建切镜。');
  const { project: split, link } = splitHandoffOccurrence(project, shotId, cut, prop, firstFrame, lastFrame,
    () => crypto.randomUUID(), actors);
  assertEditorialLink(split, shotId, link);
  verifyEditorialHandoff(split, shotId, prop, link, fps);
  const { sequenceId, leftOccurrenceId, rightOccurrenceId, rightShotId, cutSequenceTime } = link;
  return { project: split, split: { sequenceId, leftOccurrenceId, rightOccurrenceId, rightShotId, cutSequenceTime,
    startSequenceTime: cutSequenceTime - (frameTimeMs(cut.frame) - frameTimeMs(firstFrame)) } };
}

/** Candidate-only tail hold for a previously authored reach after a proved landing. */
export function planAuthoredPropTailHold(project: Project, shotId: string, raw: Omit<AuthoredPropCatch, 'releaseFrame'>, lastVisibleSourceMs: number) {
  const shot = project.shots.find(row => row.id === shotId);
  if (!shot || lastVisibleSourceMs >= shot.durationMs) throw new Error('未找到指定落地镜头的有效末帧。');
  const finalFrame = frameIndexForTimeMs(lastValidFrameTime(lastVisibleSourceMs, project.fps), project.fps);
  return planNativeAlignedGrip(project, shotId, { ...raw, releaseFrame: finalFrame }, lastVisibleSourceMs);
}

function planNativeAlignedGrip(project: Project, shotId: string, raw: AuthoredPropCatch, lastVisibleSourceMs?: number) {
  const input = AuthoredPropCatchSchema.parse(raw);
  const holdThroughTail = lastVisibleSourceMs !== undefined;
  assertShotEditable(project, shotId);
  const shot = project.shots.find(row => row.id === shotId);
  const prop = shot?.layers.find(row => row.id === input.propId);
  const actor = shot?.layers.find(row => row.id === input.receiverId);
  const mark = prop?.contactMarks?.find(row => row.id === input.markId && row.kind === 'grip');
  if (!shot || !prop || !actor || !mark || shot.sharedSceneLink || prop.locked || prop.id === shot.backgroundLayerId ||
      prop.source.kind !== 'asset' || prop.maskTargets?.length || prop.contactPasses?.length) {
    throw new Error('请选择独立镜头内无其他接触编排的可编辑道具及确切握点。');
  }
  const { partId } = handDefinition(project, actor, input.handId, true);
  const startMs = frameTimeMs(input.frame), releaseMs = frameTimeMs(input.releaseFrame);
  if (!partId || input.releaseFrame <= input.frame || input.releaseFrame - input.frame > 24 ||
      releaseMs > lastValidFrameTime(shot.durationMs)) throw new Error('握持须是有可挂接分件的真手骨，持续 1–24 帧且在镜头内。');
  const previousMs = frameTimeMs(input.frame - 1);
  if (resolveLayerParentBindingAtTime(prop, previousMs).parentLayerId ||
      resolveLayerParentBindingAtTime(prop, startMs).parentLayerId ||
      prop.parentKeys?.some(key => key.timeMs >= startMs && (holdThroughTail || key.timeMs <= releaseMs))) {
    throw new Error('接住前须无人持有，且握持窗口不能覆盖已有归属键。');
  }
  const primary = { actor, partId, handId: input.handId, mark,
    center: createCharacterPartAnimationClip(project, shotId, actor.id).adaptiveBasis.fixedCharacterCenter };
  const change = input.holdRepair?.primarySwitch;
  const switchMs = change && frameTimeMs(change.frame);
  const secondary = change && (() => {
    const nextActor = shot.layers.find(row => row.id === change.receiverId);
    const nextMark = prop.contactMarks?.find(row => row.id === change.markId && row.kind === 'grip');
    if (!nextActor || !nextMark || change.frame <= input.frame || change.frame >= input.releaseFrame ||
        nextActor.id === actor.id && change.handId === input.handId) throw Error('请指定握持中间帧及另一只实际手和握点。');
    const nextHand = handDefinition(project, nextActor, change.handId, true);
    if (!nextHand.partId) throw Error('接手需要可挂接的真手骨。');
    return { actor: nextActor, handId: change.handId, mark: nextMark, partId: nextHand.partId,
      center: createCharacterPartAnimationClip(project, shotId, nextActor.id).adaptiveBasis.fixedCharacterCenter };
  })();
  const gripAt = (timeMs: number) => secondary && switchMs !== undefined && timeMs >= switchMs ? secondary : primary;
  const position = (source: Project, timeMs: number, checkPalm = false, outputFrame = false, selected = gripAt(timeMs)) => {
    const solvedShot = source.shots.find(row => row.id === shotId)!;
    const frame = pose(source, solvedShot, timeMs, outputFrame);
    const receiver = visible(frame, selected.actor), object = visible(frame, prop);
    if (checkPalm) assertVisibleMappedPalm(source, solvedShot, selected.actor, receiver, selected.partId, timeMs);
    const bone = receiver.characterBonePose?.find(row => row.boneId === selected.handId)?.world;
    if (!bone || Math.abs((receiver.effectiveDepth ?? 0) - (object.effectiveDepth ?? 0)) > 1e-6) {
      throw new Error('接住点没有可核对的同深度手骨。');
    }
    const hand = pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(receiver, selected.center), { x: bone.tx, y: bone.ty });
    const grip = pointThroughContactMatrix(evaluatedLayerWorldMatrix(object), selected.mark.start);
    return { grip, hand, world: evaluatedLayerWorldMatrix(object), gap: Math.hypot(hand.x - grip.x, hand.y - grip.y) };
  };
  const previous = position(project, previousMs), crossing = position(project, startMs, true);
  const tolerance = CHARACTER_END_EFFECTOR_LOCK_TOLERANCE;
  if (previous.gap <= tolerance || crossing.gap > tolerance) {
    throw new Error('原轨迹没有在指定帧首次对上手骨；请先手修飞行或手势，不会吸附修正。');
  }
  // The already-aligned case still uses the persistent native attachment.
  // An explicitly authorised slipping authored path instead repairs only the
  // independent X/Y tracks. The free trajectory already belongs to the
  // director; do not replace it with a new detached offset.
  let holding: Project;
  if (input.holdRepair) {
    if (holdThroughTail) throw Error('局部握持修复须有明确放手帧。');
    const exclusion = (frames: readonly number[] | undefined) => frames?.some(frame => frame >= input.frame && frame < input.releaseFrame);
    if (exclusion(input.holdRepair.occludedFrames)) throw Error('授权握持区含实际遮挡，保留原演法。');
    if (exclusion(input.holdRepair.intentionalSlipFrames)) throw Error('授权握持区含有意滑动，保留原演法。');
    const propAssetId = prop.source.assetId;
    if (!project.assets.some(asset => asset.id === propAssetId && asset.kind === 'image')) throw Error('握持修复需要确切图片道具。');
    if (prop.parentLayerId || prop.parentAttachment || prop.parentSpaceOffset || prop.animationTimeLink ||
        prop.proceduralMotion?.length || prop.controllerTracks?.length || prop.pinWarp || prop.visualEffects || prop.effectStack?.length ||
        prop.adjustment || prop.creativeActionBindings?.length || prop.ordinaryPopShakes?.length ||
        shot.sharedSceneLink || shot.recurringRules?.length || shot.projectedCompositionId ||
        shot.effectCues?.some(cue => cue.layerIds.includes(prop.id) || cue.sourceLayerId === prop.id || cue.anchorLayerId === prop.id) ||
        shot.layers.some(row => row.id !== prop.id && (row.parentLayerId === prop.id || row.parentKeys?.some(key => key.parentLayerId === prop.id) ||
          row.maskTargets?.includes(prop.id) || row.particleEmitter?.anchor?.layerId === prop.id || row.animationTimeLink?.sourceLayerId === prop.id ||
          row.contactPasses?.some(pass => pass.handoffLink?.rightPropId === prop.id || pass.handoffSource?.propId === prop.id))))
      throw Error('当前道具存在共享、控制、效果或其它接触依赖；请保留原演法。');
    if (prop.parentKeys?.some(key => key.timeMs <= releaseMs) || prop.doorGrip || prop.endEffectorLocks?.length)
      throw Error('已有归属或其他约束不能由此局部修复覆盖。');
    if ((project.editorialSequences ?? []).flatMap(row => row.occurrences).filter(row => row.shotId === shotId).length > 1 ||
        project.shotTakes?.some(row => row.shotId === shotId)) throw Error('共享源镜或多演法须先独立当前镜头。');
    const grips = secondary && switchMs !== undefined
      ? [{ grip: primary, start: startMs, end: switchMs }, { grip: secondary, start: switchMs, end: releaseMs }]
      : [{ grip: primary, start: startMs, end: releaseMs }];
    for (const { grip, start, end } of grips) {
      if (shot.layers.some(row => row.id !== prop.id && row.contactPasses?.some(pass => pass.startMs < end && pass.endMs > start &&
        pass.locks.some(lock => lock.layerId === grip.actor.id && lock.value.boneId === grip.handId))))
        throw Error('所选手已参与其它接触，保留原演法。');
      if (shot.layers.some(row => row.id !== prop.id && row.doorGrip?.actorLayerId === grip.actor.id &&
        row.doorGrip.handBoneId === grip.handId && frameTimeMs(row.doorGrip.gripFrame) < end && frameTimeMs(row.doorGrip.releaseFrame) > start))
        throw Error('所选手已在握持区间参与门把手接触，保留原演法。');
    }
    if (secondary && switchMs !== undefined) {
      const outgoing = position(project, switchMs, true, false, primary);
      const incoming = position(project, switchMs, true, false, secondary);
      // Both real palms must imply the same world translation at the switch:
      // there is only one primary per half-open interval, no second IK lock.
      if (Math.hypot(outgoing.hand.x - outgoing.grip.x - incoming.hand.x + incoming.grip.x,
        outgoing.hand.y - outgoing.grip.y - incoming.hand.y + incoming.grip.y) > 1e-5)
        throw Error('交接两只手的实际姿态不连续；保留原演法。');
    }
    const release = position(project, releaseMs);
    if (release.gap > tolerance) throw Error('放手原姿态与握点不连续；保留原自由轨迹，先确认接续。');
    const samples = Array.from({ length: input.releaseFrame - input.frame + 1 }, (_, index) => {
      const timeMs = frameTimeMs(input.frame + index);
      const sample = position(project, timeMs, timeMs < releaseMs);
      assertSingleVisibleProp(pose(project, shot, timeMs), propCopies(shot, prop), prop.id,
        '握持第 ' + (input.frame + index) + ' 帧', { project, shot, timeMs });
      return { timeMs, point: { x: sample.world.tx + sample.hand.x - sample.grip.x,
        y: sample.world.ty + sample.hand.y - sample.grip.y } };
    });
    // Existing motion seam preserves both endpoint values and their original
    // outside easing pieces. All authored hand/foot/mouth data stays intact.
    holding = motion.applyStagedPositionSamples(project, { shotId, layerId: prop.id }, samples, true, true);
  } else holding = layers.setParentKey(project, shotId, prop.id, startMs, actor.id,
    { target: { kind: 'character-part', partId }, depthMode: 'preserve' });
  const attached = holding.shots.find(row => row.id === shotId)!.layers.find(row => row.id === prop.id)!;
  const heldShot = holding.shots.find(row => row.id === shotId)!;
  const dependencies = new Set([prop.id, actor.id, ...(secondary ? [secondary.actor.id] : [])]);
  const pending = [...dependencies];
  for (let i = 0; i < pending.length; i++) {
    const layer = heldShot.layers.find(row => row.id === pending[i]);
    if (!layer) continue;
    for (const parent of [layer.parentLayerId, ...(layer.parentKeys ?? []).map(key => key.parentLayerId)]) {
      if (parent && !dependencies.has(parent)) { dependencies.add(parent); pending.push(parent); }
    }
  }
  const times = new Set<number>();
  const verificationEnd = holdThroughTail ? shot.durationMs : releaseMs;
  const within = (time: number) => { if (time >= startMs && time < verificationEnd) times.add(time); };
  if (lastVisibleSourceMs !== undefined) { within(releaseMs); within(lastVisibleSourceMs); within(verificationEnd - 1); }
  const edge = (time: number) => { within(time - 1); within(time); within(time + 1); };
  for (let frame = input.frame; frame < input.releaseFrame; frame++) {
    const frameMs = frameTimeMs(frame);
    within(frameMs);
    within(Math.floor((frameMs + frameTimeMs(frame + 1)) / 2));
  }
  for (const layer of heldShot.layers) if (dependencies.has(layer.id)) {
    for (const track of layer.shotMotion?.tracks ?? []) for (const key of track.keys) edge(key.timeMs);
    for (const key of layer.parentKeys ?? []) edge(key.timeMs);
    for (const lock of layer.endEffectorLocks ?? []) {
      if (lock.activeRange) { edge(lock.activeRange.startMs); edge(lock.activeRange.endMs); }
      for (const sample of lock.targetSamples ?? []) edge(sample.timeMs);
    }
    for (const controller of layer.proceduralMotion ?? []) { edge(controller.startMs); edge(controller.endMs); }
  }
  for (const event of heldShot.timelineEvents) if ('layerId' in event && dependencies.has(event.layerId)) {
    edge(event.startMs); edge(event.endMs);
  }
  if (times.size > 256) throw new Error('握持区间的原生边界过密；请缩短区间。');
  let maxGap = 0;
  for (const timeMs of [...times].sort((a, b) => a - b)) {
    const gap = position(holding, timeMs, true).gap;
    const selected = gripAt(timeMs);
    if (input.holdRepair) {
      assertSingleVisibleProp(pose(holding, heldShot, timeMs), propCopies(heldShot, prop), prop.id,
        '修复握持帧', { project: holding, shot: heldShot, timeMs });
      if (heldShot.layers.some(row => row.id !== prop.id && (() => {
        const parent = resolveLayerParentBindingAtTime(row, timeMs);
        return parent.parentLayerId === selected.actor.id && parent.parentAttachment?.target.kind === 'character-part' &&
          parent.parentAttachment.target.partId === selected.partId;
      })())) throw Error('所选手已挂接其它对象；保留原演法。');
    }
    if ((!input.holdRepair && resolveLayerParentBindingAtTime(attached, timeMs).parentLayerId !== actor.id) || gap > tolerance)
      throw new Error('握持期间原有轨迹与手势发生分离；请调整原生关键帧。');
    maxGap = Math.max(maxGap, gap);
  }
  const receipt = { status: 'planned' as const, propId: prop.id, receiverId: actor.id, handId: input.handId,
    frame: input.frame, releaseFrame: input.releaseFrame, beforeGapPx: previous.gap, contactGapPx: crossing.gap, maxHoldGapPx: maxGap };
  if (input.holdRepair) {
    if (secondary && switchMs !== undefined && position(holding, switchMs, true, false, primary).gap > tolerance)
      throw Error('交接前主握点不能连续保留。');
    const before = position(project, releaseMs).world, after = position(holding, releaseMs).world;
    if (Object.keys(before).some(key => Math.abs(before[key as keyof typeof before] - after[key as keyof typeof after]) > 1e-5))
      throw Error('放手世界姿态不能保持，未修复。');
    for (const sample of shotOutputSamples(holding, shotId, { startMs, endMs: releaseMs }, [startMs, releaseMs])) {
      if (sample.timeMs < startMs || sample.timeMs >= releaseMs) continue;
      assertSingleVisibleProp(pose(holding, sample.shot, sample.timeMs, true), propCopies(sample.shot, prop), prop.id,
        '成片握持帧', { project: holding, shot: sample.shot, timeMs: sample.timeMs, outputFrame: true });
      if (position(holding, sample.timeMs, true, true).gap > tolerance) throw Error('成片采样仍可能滑动；保留原演法。');
    }
    return { ...receipt, project: holding, holdRepair: { basis: 'native-geometry' as const,
      requiresVisualReview: true as const, preservedFreeTrajectory: true as const,
      ...(change && { primarySwitch: change, outgoingReleasedAtFrame: change.frame }) } };
  }
  if (holdThroughTail) return { ...receipt, project: holding };
  const moved = layers.setParentKey(holding, shotId, prop.id, releaseMs, null);
  const releaseBefore = position(holding, releaseMs).grip, releaseAfter = position(moved, releaseMs).grip;
  if (Math.hypot(releaseBefore.x - releaseAfter.x, releaseBefore.y - releaseAfter.y) > 1e-4)
    throw new Error('放手边界的握点位置无法保持。');
  return { ...receipt, project: moved };
}
