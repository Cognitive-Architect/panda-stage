import { contactHandBones } from '../character-semantic-slots';
import { CHARACTER_END_EFFECTOR_LOCK_TOLERANCE, characterEndEffectorLayerStageMatrix } from '../character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import { evaluateShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { Layer } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';
import { PropHandoffSchema, type PropHandoff } from '../models/propHandoff';
import type { Shot } from '../models/shot';
import { assertShotEditable } from '../models/shotFinal';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { editorialClock, editorialSequence, editorialView } from '../selectors/editorialClock';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';
import { CharacterEndEffectorLockService } from './CharacterEndEffectorLockService';
import { pointThroughContactMatrix } from './LayerContactMarkService';
import { LayerMotionService } from './LayerMotionService';
import { saveEditorialSequence } from './EditorialSequenceService';
import { rebindShotContentCharacterActions, ShotService } from './ShotService';
import { clearGeneratedContactPass, recordGeneratedContactPass } from './GeneratedContactPass';
import { LayerService } from './LayerService';
import type { Point } from '../geometry';

const layers = new LayerService();
const motion = new LayerMotionService();

const pose = (project: Project, shot: Shot, timeMs: number) =>
  projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, timeMs, project)).layers;
function visible(at: ReturnType<typeof pose>, layer: Layer) {
  const row = at.find(value => value.id === layer.id);
  if (!row?.visible || row.opacity <= 0.01 || row.control || row.parentSpaceUnavailable || row.parentAttachmentFallback || row.effectiveCameraSpace === 'screen') {
    throw new Error(layer.name + '在接触区间内没有可用的世界姿态。');
  }
  return row;
}
function pivot(row: EvaluatedLayer): Point {
  const matrix = evaluatedLayerWorldMatrix(row);
  return { x: matrix.tx, y: matrix.ty };
}

function handDefinition(project: Project, actor: Layer, handId: string) {
  const character = actor.source.kind === 'character'
    ? project.characters.find(row => actor.source.kind === 'character' && actor.source.characterId === row.id)
    : undefined;
  if (actor.locked || character?.mode !== 'adaptive-parts' || activeRiglessAppearance(character, actor)) {
    throw new Error('请使用未锁定且有真实手部骨骼的分件人物。');
  }
  const bone = contactHandBones(resolveEffectiveRig(character, actor)).find(item => item.id === handId);
  if (!bone) {
    throw new Error(actor.name + '请选择唯一显式标定的左/右手骨末端。');
  }
  if (actor.endEffectorLocks?.some(lock => lock.boneId === handId)) {
    throw new Error(actor.name + '的手已有末端锁，请先移除该手的冲突锁；其余手修不动。');
  }
  return bone;
}

/** Native owner transitions and child pose continuity, then bounded IK on the
 * two hand pivots. The prop never reads either solved hand as its parent. */
export function planPropHandoff(saved: Project, shotId: string, raw: PropHandoff, createId = () => crypto.randomUUID()) {
  const input = PropHandoffSchema.parse(raw);
  assertShotEditable(saved, shotId);
  const initial = saved.shots.find(row => row.id === shotId);
  if (!initial?.layers.some(row => row.id === input.propId)) throw new Error('请选择可编辑的单件舞台图像道具。');
  const pass = { kind: 'handoff' as const, shotId, layerId: input.propId,
    startMs: frameTimeMs(Math.min(input.first.graspFrame, input.second.graspFrame)), endMs: frameTimeMs(input.flightEndFrame) };
  const project = clearGeneratedContactPass(saved, pass);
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
    handDefinition(project, actor, grip.handId);
    return { ...grip, actor, mark };
  });
  const first = grips[0]!, second = grips[1]!;
  const start = Math.min(first.graspFrame, second.graspFrame), release = Math.max(first.releaseFrame, second.releaseFrame);
  const overlapStart = Math.max(first.graspFrame, second.graspFrame), overlapEnd = Math.min(first.releaseFrame, second.releaseFrame);
  if (first.actorId === second.actorId || first.markId === second.markId || overlapEnd <= overlapStart ||
    release - start > 120 || input.flightEndFrame <= release || input.flightEndFrame - release > 24 ||
    frameTimeMs(input.flightEndFrame) > lastValidFrameTime(shot.durationMs) ||
    (input.leadSwitchFrame !== undefined && (input.leadSwitchFrame < overlapStart || input.leadSwitchFrame >= overlapEnd))) {
    throw new Error('需两人、两个握点和共同争抢区间；主导切换必须在两人都握住时，最后松手后保留飞行区间。');
  }
  const roleAt = (frame: number) => {
    const active = (grip: typeof first) => grip.graspFrame <= frame && grip.releaseFrame > frame;
    return active(first) && active(second) ? (input.leadSwitchFrame !== undefined && frame >= input.leadSwitchFrame ? second : first)
      : active(first) ? first : active(second) ? second : undefined;
  };

  let next = project;
  const changes: { frame: number; ownerId: string | null; name: string }[] = [];
  let previous: string | null | undefined;
  for (let frame = start; frame <= release; frame++) {
    const lead = roleAt(frame);
    const ownerId = lead?.actorId ?? null;
    if (ownerId === previous) continue;
    // Bind to performer layer, and never to a hand part controlled by these targets.
    next = layers.setParentKey(next, shotId, prop.id, frameTimeMs(frame), ownerId, { depthMode: input.depthMode });
    changes.push({ frame, ownerId, name: lead?.actor.name ?? '自由飞行' });
    previous = ownerId;
  }
  const shotIn = (from: Project) => from.shots.find(row => row.id === shotId)!;
  const propPose = (frame: number) => visible(pose(next, shotIn(next), frameTimeMs(frame)), prop);
  const edge = propPose(release);
  const launch = pivot(edge), before = pivot(propPose(release - 1));
  const velocity = { x: launch.x - before.x + (input.releasePush?.x ?? 0),
    y: launch.y - before.y + (input.releasePush?.y ?? 0) };
  if (Math.hypot(velocity.x, velocity.y) < 0.5) throw new Error('最后脱手没有飞出方向，请保留前一帧施力或输入明确的推出偏移。');
  next = motion.applyStagedPositionSamples(next, { shotId, layerId: prop.id }, Array.from(
    { length: input.flightEndFrame - release + 1 }, (_, i) => ({
      timeMs: frameTimeMs(release + i), point: { x: launch.x + velocity.x * i, y: launch.y + velocity.y * i },
    })), false);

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
  for (let frame = start; frame < release; frame++) {
    const frameStart = frameTimeMs(frame);
    for (const time of [frameStart, Math.floor((frameStart + frameTimeMs(frame + 1)) / 2)]) {
      const at = pose(next, shotIn(next), time);
      const held = visible(at, prop);
      for (const { grip, center } of paths) {
        if (frame < grip.graspFrame || frame >= grip.releaseFrame) continue;
        const performer = visible(at, grip.actor);
        if (Math.abs((performer.effectiveDepth ?? 0) - (held.effectiveDepth ?? 0)) > 1e-6) {
          throw new Error(grip.actor.name + ' · ' + grip.mark.name + '在第 ' + frame + ' 帧不同层深，不算真实接触。');
        }
        const leaf = performer.characterBonePose?.find(row => row.boneId === grip.handId)?.world;
        const target = pointThroughContactMatrix(evaluatedLayerWorldMatrix(held), grip.mark.start);
        if (!leaf) throw new Error(grip.actor.name + '缺少可求值手姿。');
        const actual = pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(performer, center), { x: leaf.tx, y: leaf.ty });
        const residual = Math.hypot(actual.x - target.x, actual.y - target.y);
        if (residual > CHARACTER_END_EFFECTOR_LOCK_TOLERANCE) {
          throw new Error(grip.actor.name + ' · ' + grip.mark.name + '在第 ' + frame + ' 帧够不到（差 ' + residual.toFixed(1) + ' px）。');
        }
        maxResidual = Math.max(maxResidual, residual);
      }
    }
  }
  let transfer;
  if (input.cut && input.editorialCut) throw new Error('两种切镜方式需分别核对。');
  if (input.cut) {
    const linked = verifyCut(next, shotIn(next), prop, input.cut, input.flightEndFrame);
    next = linked.project;
    transfer = linked.receipt;
  }
  let split;
  if (input.editorialCut) {
    const linked = splitHandoffOccurrence(next, shotId, input.editorialCut, prop, grips.map(grip => grip.actor), start, input.flightEndFrame, createId);
    next = linked.project;
    split = linked.split;
  }
  const output = input.cut || input.editorialCut ? ProjectSchema.parse(next) : recordGeneratedContactPass(project, next, pass);
  return { project: output, changes, launch, velocity, maxResidual,
    ...(transfer && { transfer }), ...(split && { split }) };
}

/** Formal duplicate + occurrence trim: retain one independently editable Shot on
 * each side and do not retime the layers, locks or unrelated creator keys. */
function splitHandoffOccurrence(project: Project, shotId: string, cut: NonNullable<PropHandoff['editorialCut']>,
  prop: Layer, actors: readonly Layer[], firstFrame: number, finalFrame: number, createId: () => string) {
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
  const originalAt = pose(made, source, sourceAt), rightAt = pose(made, right, sourceAt);
  const assetId = prop.source.kind === 'asset' ? prop.source.assetId : undefined;
  const sameAsset = right.layers.filter(layer => layer.source.kind === 'asset' && layer.source.assetId === assetId &&
    rightAt.some(row => row.id === layer.id && row.visible));
  const rightProp = sameAsset.length === 1 ? sameAsset[0] : undefined;
  if (!rightProp) throw new Error('切镜后的道具不是唯一可见实例。');
  const leftPose = visible(originalAt, prop), rightPose = visible(rightAt, rightProp);
  const leftParent = resolveLayerParentBindingAtTime(source.layers.find(row => row.id === prop.id)!, sourceAt).parentLayerId;
  const rightParent = resolveLayerParentBindingAtTime(rightProp, sourceAt).parentLayerId;
  // ShotService preserves layer order while cloning and independently remaps IDs.
  if (source.layers.findIndex(row => row.id === leftParent) !== right.layers.findIndex(row => row.id === rightParent) ||
    Math.hypot(pivot(leftPose).x - pivot(rightPose).x, pivot(leftPose).y - pivot(rightPose).y) > 1e-5) {
    throw new Error('新镜头的道具姿态或归属无法无损接续。');
  }
  for (const actor of actors) {
    const copy = right.layers[source.layers.findIndex(layer => layer.id === actor.id)];
    if (!copy) throw new Error('切镜后缺少人物。');
    for (const time of [frameTimeMs(cut.frame - 1), sourceAt, frameTimeMs(cut.frame + 1)]) {
      if (time > source.durationMs) continue;
      const a = visible(pose(made, source, time), actor);
      const b = visible(pose(made, right, time), copy);
      if (!a.characterBonePose?.length || JSON.stringify(a.characterBonePose) !== JSON.stringify(b.characterBonePose) ||
        Math.hypot(pivot(a).x - pivot(b).x, pivot(a).y - pivot(b).y) > 1e-5) {
        throw new Error(actor.name + '在切镜处的实际手姿不一致；保留本镜原演法。');
      }
    }
  }
  const id = createId();
  const linked = saveEditorialSequence(made, { ...sequence, occurrences: sequence.occurrences.flatMap(row => row.id !== original.id
    ? [row] : [{ ...row, sourceOutMs: sourceAt }, { ...row, id, shotId: right.id, sourceInMs: sourceAt,
      transitionIn: undefined }]), markers: sequence.markers?.map(row => row.occurrenceId === original.id && row.timeMs >= cutSequenceTime
    ? { ...row, occurrenceId: id } : row) });
  return { project: linked, split: { sequenceId: sequence.id, leftOccurrenceId: original.id, rightOccurrenceId: id,
    rightShotId: right.id, cutSequenceTime } };
}

function verifyCut(project: Project, source: Shot, prop: Layer, cut: NonNullable<PropHandoff['cut']>, lastFrame: number) {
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
  const at = pose(revised, target, 0);
  const right = visible(at, copy);
  const assetId = copy.source.assetId;
  const copies = new Set(target.layers.filter(row => row.source.kind === 'asset' && row.source.assetId === assetId).map(row => row.id));
  if (at.filter(row => row.visible && copies.has(row.id)).length !== 1) {
    throw new Error('切镜后必须只有一个可见的道具实例。');
  }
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
