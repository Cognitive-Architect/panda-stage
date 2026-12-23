import { invertAffineMatrix, multiplyAffineMatrices, type AffineMatrix2D } from '../../shared/affine-matrix';
import { characterEndEffectorLayerStageMatrix, CHARACTER_END_EFFECTOR_LOCK_TOLERANCE } from '../character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import { evaluatePreparedShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import type { LayerParentKey } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';
import type { LayerContactMark } from '../models/layerContactMark';
import { SeatSupportInputSchema, type SeatSupportInput } from '../models/seatSupport';
import { prepareShot } from '../prepared-shot';
import { activeRiglessAppearance } from '../selectors/layerCharacterAppearance';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';
import { CharacterEndEffectorLockService } from './CharacterEndEffectorLockService';
import { pointThroughContactMatrix, projectPointOnContactLine } from './LayerContactMarkService';
import { clearGeneratedContactPass, recordGeneratedContactPass } from './GeneratedContactPass';
import { LayerService } from './LayerService';
import { recordLocalOverrideOnLinkedShot } from './SharedSceneService';

type Point = LayerContactMark['start'];
const IDENTITY: AffineMatrix2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
const blend = (a: Point, b: Point, t: number): Point => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
const ease = (t: number) => t * t * (3 - 2 * t);
const shorterAngle = (radians: number) => Math.atan2(Math.sin(radians), Math.cos(radians));
const radians = (a: Point, b: Point) => Math.atan2(b.y - a.y, b.x - a.x);
const layers = new LayerService();
const marksTolerance = 2;

function alignAround(a: Point, b: Point, radians: number): AffineMatrix2D {
  const cos = Math.cos(radians), sin = Math.sin(radians);
  return { a: cos, b: sin, c: -sin, d: cos, tx: b.x - cos * a.x + sin * a.y, ty: b.y - sin * a.x - cos * a.y };
}

function resolveBackContact(hip: Point, from: Point, radius: number, start: Point, end?: Point): Point {
  if (!end) return start;
  const dx = end.x - start.x, dy = end.y - start.y, ox = start.x - hip.x, oy = start.y - hip.y;
  const a = dx * dx + dy * dy, b = 2 * (dx * ox + dy * oy), c = ox * ox + oy * oy - radius * radius;
  const d = b * b - 4 * a * c;
  if (a > 0 && d >= 0) {
    const onLine = [(-b - Math.sqrt(d)) / (2 * a), (-b + Math.sqrt(d)) / (2 * a)].filter(t => t >= 0 && t <= 1)
      .map(t => ({ x: start.x + t * dx, y: start.y + t * dy }));
    if (onLine.length) return onLine.sort((a, b) => distance(a, from) - distance(b, from))[0]!;
  }
  return projectPointOnContactLine(from, start, end);
}

function requireWorldLayer(pose: EvaluatedLayer | undefined, label: string): EvaluatedLayer {
  if (!pose?.visible || pose.parentSpaceUnavailable || pose.effectiveCameraSpace === 'screen') {
    throw new Error(`${label}在指定帧没有可用的世界坐标。`);
  }
  return pose;
}
const sampleMark = (pose: EvaluatedLayer, mark: LayerContactMark) => {
  const matrix = evaluatedLayerWorldMatrix(pose);
  return { start: pointThroughContactMatrix(matrix, mark.start), end: mark.end && pointThroughContactMatrix(matrix, mark.end) };
};

/**
 * Write an explicitly bounded seating candidate to native parent keys + ordinary
 * end-effector locks. Layer/rig/action transforms and shared definitions remain authored.
 */
export function planSeatSupport(saved: Project, raw: SeatSupportInput, createId = () => crypto.randomUUID()) {
  const input = SeatSupportInputSchema.parse(raw);
  const { shotId, layerId, seatLayerId, approachFrame, sitFrame, releaseFrame, recoveryFrame, reactionDelayFrames } = input;
  const initial = saved.shots.find(row => row.id === shotId);
  if (!initial || !initial.layers.some(row => row.id === layerId)) throw new Error('请选择分件角色和独立的支撑图层。');
  const startMs = frameTimeMs(approachFrame), endMs = frameTimeMs(recoveryFrame), releaseMs = frameTimeMs(releaseFrame);
  const pass = { kind: 'seat' as const, shotId, layerId, startMs, endMs };
  const owned = initial.layers.find(row => row.id === layerId)?.contactPasses ?? [];
  // The original approach frame identifies an existing seating pass. A new
  // approach that grazes another pass is a conflict, not permission to erase it.
  if (owned.some(prior => prior.kind === 'seat' && prior.startMs < endMs && startMs < prior.endMs && prior.startMs !== startMs))
    throw new Error('这次入座与另一段已采用的入座重叠。保留旧段；请错开区间，或从原接近帧重排该段。');
  const project = clearGeneratedContactPass(saved, pass);
  const shot = project.shots.find(row => row.id === shotId);
  const actorLayer = shot?.layers.find(row => row.id === layerId);
  const chair = shot?.layers.find(row => row.id === seatLayerId);
  const charId = actorLayer?.source.kind === 'character' ? actorLayer.source.characterId : null;
  const actor = project.characters.find(row => row.id === charId);
  if (!shot || !actorLayer || actorLayer.locked || !chair || seatLayerId === layerId ||
    actor?.mode !== 'adaptive-parts' || activeRiglessAppearance(actor, actorLayer)) throw new Error('请选择分件角色和独立的支撑图层。');
  if (approachFrame >= sitFrame || sitFrame >= releaseFrame || releaseFrame + reactionDelayFrames >= recoveryFrame ||
    recoveryFrame - approachFrame > 120 || frameTimeMs(recoveryFrame) > lastValidFrameTime(shot.durationMs)) {
    throw new Error('请选择镜头内顺序有效的入座、受力、释放和回原帧；反应至少留一帧、总长最多 120 帧。');
  }
  if (actorLayer.parentKeys?.some(key => key.timeMs >= startMs && key.timeMs < endMs)) {
    throw new Error('该区段已有手排的亲子键；请另留候选或选择不重叠的区段。');
  }
  const mark = (layer: NonNullable<typeof actorLayer>, id: string) => {
    const result = layer.contactMarks?.find(row => row.id === id);
    if (!result) throw new Error(`“${layer.name}”上的指定接触标记已变更。`);
    return result;
  };
  const hipMark = mark(actorLayer, input.hipMarkId), backMark = mark(actorLayer, input.backMarkId);
  const seatMark = mark(chair, input.seatMarkId), chairBack = mark(chair, input.chairBackMarkId);
  if (hipMark.end || backMark.end || input.hipMarkId === input.backMarkId || !seatMark.end ||
    seatMark.kind !== 'seat' || seatMark.id === chairBack.id) throw new Error('角色需两个不同的点；椅子需座面线与独立靠背标记。');

  // Ask the official parent authoring operation to prove a legal connection
  // over the exact seated half-open interval, not in some later unrelated phase.
  const bounded = layers.setParentKey(project, shotId, layerId, releaseMs, null);
  layers.setParentKey(bounded, shotId, layerId, frameTimeMs(sitFrame), seatLayerId);

  const prepared = prepareShot(project, shot);
  const samples = Array.from({ length: recoveryFrame - approachFrame + 1 }, (_, i) => {
    const frame = approachFrame + i, time = frameTimeMs(frame);
    const stage = projectShotDialogueVisual(project, shot, evaluatePreparedShotAtTime(prepared, time));
    const performer = requireWorldLayer(stage.layers.find(row => row.id === layerId), '角色');
    const hip = sampleMark(performer, hipMark).start;
    const back = sampleMark(performer, backMark).start;
    return { frame, time, stage, performer, hip, back };
  });
  const fit = (sample: typeof samples[number]) => {
    const support = requireWorldLayer(sample.stage.layers.find(row => row.id === seatLayerId), '座面');
    if (Math.abs((support.effectiveDepth ?? 0) - (sample.performer.effectiveDepth ?? 0)) > 1e-6) {
      throw new Error('角色与座面不在同一有效深度。');
    }
    const seat = sampleMark(support, seatMark), back = sampleMark(support, chairBack);
    const targetHip = midpoint(seat.start, seat.end!);
    const radius = distance(sample.hip, sample.back);
    if (radius < 1) throw new Error('角色臀背标记过近，无法确定贴合姿势。');
    const shifted = { x: sample.back.x + targetHip.x - sample.hip.x, y: sample.back.y + targetHip.y - sample.hip.y };
    const targetBack = resolveBackContact(targetHip, shifted, radius, back.start, back.end);
    if (Math.abs(distance(targetHip, targetBack) - radius) > marksTolerance) {
      throw new Error('现有臀背距离无法贴合座面与靠背；请调整标记，不会改角色比例或手修姿势。');
    }
    return { targetHip, targetBack, support, angleOffset: shorterAngle(radians(targetHip, targetBack) - radians(sample.hip, sample.back)) };
  };
  const sitSample = samples[sitFrame - approachFrame]!, sit = fit(sitSample);
  const lift = fit(samples[releaseFrame - approachFrame - 1]!);
  const seatedTargets = new Map<number, { hip: Point; back: Point }>();
  const newKeys: LayerParentKey[] = samples.slice(0, -1).map(sample => {
    const { frame, time, performer, hip } = sample;
    let targetHip: Point, angleOffset: number, parent: string | null = null, parentInverse: AffineMatrix2D | undefined;
    if (frame < sitFrame) {
      const t = ease((frame - approachFrame) / (sitFrame - approachFrame));
      targetHip = { x: hip.x + (sit.targetHip.x - sitSample.hip.x) * t, y: hip.y + (sit.targetHip.y - sitSample.hip.y) * t };
      angleOffset = sit.angleOffset * t;
    } else if (frame < releaseFrame) {
      const seated = fit(sample);
      targetHip = seated.targetHip;
      angleOffset = seated.angleOffset;
      parent = seatLayerId;
      const inverse = invertAffineMatrix(evaluatedLayerWorldMatrix(seated.support));
      if (!inverse) throw new Error('座面变换不可逆。');
      parentInverse = inverse;
      seatedTargets.set(frame, { hip: targetHip, back: seated.targetBack });
    } else {
      const t = ease(Math.max(0, (frame - releaseFrame - reactionDelayFrames) / (recoveryFrame - releaseFrame - reactionDelayFrames)));
      // The released pose is sampled one frame before release. Subsequent
      // chair motion cannot drag the character. Recovery fades into the
      // authored original; "hover" deliberately has no extra drop/lean.
      const drop = input.reaction === 'stumble' ? (input.fallDistance ?? 48) * Math.sin(Math.PI * t) : 0;
      const lean = input.reaction === 'stumble' ? (input.leanDeg ?? 24) * Math.PI / 180 * Math.sin(Math.PI * t) : 0;
      targetHip = blend(lift.targetHip, hip, t);
      targetHip.y += drop;
      angleOffset = shorterAngle(radians(lift.targetHip, lift.targetBack) - radians(hip, sample.back)) * (1 - t) + lean;
    }
    const world = multiplyAffineMatrices(alignAround(hip, targetHip, angleOffset), performer.parentSpace ?? IDENTITY);
    return { timeMs: time, parentLayerId: parent,
      parentSpaceOffset: parentInverse ? multiplyAffineMatrices(parentInverse, world) : world,
      depthMode: 'preserve', depth: performer.effectiveDepth ?? 0 };
  });
  const old = resolveLayerParentBindingAtTime(actorLayer, endMs);
  const finalKey: LayerParentKey = old.key ? { ...old.key, timeMs: endMs }
    : { timeMs: endMs, parentLayerId: old.parentLayerId ?? null,
      parentAttachment: old.parentAttachment, parentSpaceOffset: old.parentSpaceOffset, cameraSpace: old.cameraSpace };
  const limbBasis = input.limbs?.length ? createCharacterPartAnimationClip(project, shotId, layerId) : undefined;
  let result = ProjectSchema.parse({ ...project, shots: project.shots.map(row => row === shot ? { ...shot,
    layers: shot.layers.map(layer => layer === actorLayer ? { ...layer,
      ...(limbBasis && !layer.shotMotion?.adaptiveBasis ? { shotMotion: limbBasis } : {}),
      parentKeys: [...(actorLayer.parentKeys ?? []).filter(key => key.timeMs < startMs), ...newKeys, finalKey,
        ...(actorLayer.parentKeys ?? []).filter(key => key.timeMs > endMs)] } : layer),
  } : row) });

  const endEffectorLocks = new CharacterEndEffectorLockService({ createId });
  const limbTargets: Array<{ item: NonNullable<SeatSupportInput['limbs']>[number]; anchor: Point; start: number; end: number; mark: LayerContactMark }> = [];
  const fixedCenter = limbBasis?.adaptiveBasis.fixedCharacterCenter ?? { x: 0, y: 0 };
  for (const limb of input.limbs ?? []) {
    const surface = shot.layers.find(row => row.id === limb.layerId);
    const start = limb.phase === 'seated' ? sitFrame : releaseFrame, end = limb.phase === 'seated' ? releaseFrame : recoveryFrame;
    if (!surface || surface.id === layerId || (limb.phase === 'reaction' && surface.id === seatLayerId)) {
      throw new Error('离座后不能让手脚继续跟随已抽走的椅子。请选独立支撑。');
    }
    const label = mark(surface, limb.markId);
    const evaluation = evaluatePreparedShotAtTime(prepareShot(result, result.shots.find(row => row.id === shotId)!), frameTimeMs(start));
    const performer = requireWorldLayer(evaluation.layers.find(row => row.id === layerId), '角色');
    const support = requireWorldLayer(evaluation.layers.find(row => row.id === limb.layerId), '手脚支撑');
    const leaf = performer.characterBonePose?.find(row => row.boneId === limb.boneId);
    if (!leaf || Math.abs((support.effectiveDepth ?? 0) - (performer.effectiveDepth ?? 0)) > 1e-6) throw new Error('需选择可求值的末端骨骼和同深度支撑。');
    const actorWorld = characterEndEffectorLayerStageMatrix(performer, fixedCenter);
    const worldLeaf = pointThroughContactMatrix(actorWorld, { x: leaf.world.tx, y: leaf.world.ty });
    const supportInverse = invertAffineMatrix(evaluatedLayerWorldMatrix(support));
    const inverse = invertAffineMatrix(actorWorld);
    if (!supportInverse || !inverse) throw new Error('手脚支撑坐标不可逆。');
    const localLeaf = pointThroughContactMatrix(supportInverse, worldLeaf);
    const anchor = label.end ? projectPointOnContactLine(localLeaf, label.start, label.end) : label.start;
    const world = pointThroughContactMatrix(evaluatedLayerWorldMatrix(support), anchor);
    const movingWithSeat = limb.layerId === seatLayerId;
    result = endEffectorLocks.addLock(result, input, {
      boneId: limb.boneId, space: movingWithSeat ? 'character' : 'stage',
      target: movingWithSeat ? pointThroughContactMatrix(inverse, world) : world,
      activeRange: { startMs: frameTimeMs(start), endMs: frameTimeMs(end) },
    });
    limbTargets.push({ item: limb, anchor, start, end, mark: label });
  }

  result = recordLocalOverrideOnLinkedShot(result, shotId, layerId, ['hierarchy']);
  const finalShot = result.shots.find(row => row.id === shotId)!;
  const finalPrepared = prepareShot(result, finalShot);
  for (let frame = approachFrame; frame < recoveryFrame; frame++) {
    const original = samples[frame - approachFrame]!;
    // Existing authored locks aren't owned by the seating pass. Protect locks
    // proven satisfied in the original native pose, even when callers didn't
    // request a new limb lock. An intentionally airborne/unlocked frame stays so.
    const protectedLocks = (actorLayer.endEffectorLocks ?? []).filter(lock =>
      (!lock.activeRange || (original.time >= lock.activeRange.startMs && original.time < lock.activeRange.endMs)) &&
      original.performer.characterBonePose?.some(bone => bone.boneId === lock.boneId) &&
      !original.performer.endEffectorResiduals?.some(residual => residual.lockId === lock.id));
    if (frame < sitFrame && !protectedLocks.length) continue;
    const stage = projectShotDialogueVisual(result, finalShot, evaluatePreparedShotAtTime(finalPrepared, original.time));
    const performer = requireWorldLayer(stage.layers.find(row => row.id === layerId), '角色');
    if (protectedLocks.some(lock => !performer.characterBonePose?.some(bone => bone.boneId === lock.boneId) ||
      performer.endEffectorResiduals?.some(residual => residual.lockId === lock.id))) {
      throw new Error(`第 ${frame} 帧的入座会破坏原有的手脚锁定；可挪近座面、调整握点或改交接方式。没有改动原姿势。`);
    }
    const targets = seatedTargets.get(frame);
    if (targets && (distance(sampleMark(performer, hipMark).start, targets.hip) > marksTolerance ||
      distance(sampleMark(performer, backMark).start, targets.back) > marksTolerance)) throw new Error('正式求值未达到臀背支撑点，未改工程。');
    for (const entry of limbTargets) if (frame >= entry.start && frame < entry.end) {
      const support = requireWorldLayer(stage.layers.find(row => row.id === entry.item.layerId), '手脚支撑');
      const leaf = performer.characterBonePose?.find(row => row.boneId === entry.item.boneId);
      const target = pointThroughContactMatrix(evaluatedLayerWorldMatrix(support), entry.anchor);
      const current = leaf && pointThroughContactMatrix(characterEndEffectorLayerStageMatrix(performer, fixedCenter),
        { x: leaf.world.tx, y: leaf.world.ty });
      if (!current || distance(current, target) > CHARACTER_END_EFFECTOR_LOCK_TOLERANCE) {
        throw new Error(`第 ${frame} 帧无法维持“${entry.mark.name}”手脚支撑；缩短阶段或挪近支撑，不会覆盖手修。`);
      }
    }
  }
  const { shotId: seatShotId, layerId: seatOwnerId, ...seatTiming } = input;
  void seatShotId; void seatOwnerId;
  return { project: recordGeneratedContactPass(project, result, { ...pass, seatTiming }), approachFrame, sitFrame, releaseFrame, recoveryFrame, reaction: input.reaction,
    seatLayerId, limbCount: limbTargets.length, sampledFrames: newKeys.length };
}
