import { invertAffineMatrix, multiplyAffineMatrices } from '../../shared/affine-matrix';
import { CHARACTER_END_EFFECTOR_LOCK_TOLERANCE, characterEndEffectorLayerStageMatrix, characterEndEffectorLockActiveAt } from '../character-end-effector-lock';
import { characterBoneProtectedPartIds, resolveCharacterBoneTree } from '../character-bone-pose';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import { evaluatePreparedShotAtTime } from '../evaluate-shot-at-time';
import type { Project } from '../models/project';
import { prepareShot } from '../prepared-shot';
import { resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { setFootContactMarker } from './EffectCueService';
import { rehearseFootContact } from './FootContactRehearsalService';
import { pointThroughContactMatrix, projectPointOnContactLine } from './LayerContactMarkService';

export type EnsembleRhythmFootSelection = { markerId: string; landingMarkerId: string; footBoneId: string;
  supportLayerId: string; supportMarkId: string; heelLiftDeg: number; delayFrames: number };

function selection(project: Project, shotId: string, eventId: string, input: EnsembleRhythmFootSelection) {
  const shot = project.shots.find(row => row.id === shotId);
  const event = shot?.timelineEvents.find(row => row.id === eventId && row.type === 'character-action');
  const layer = shot?.layers.find(row => row.id === event?.layerId);
  const heel = shot?.timelineMarkers?.find(row => row.id === input.markerId), landing = shot?.timelineMarkers?.find(row => row.id === input.landingMarkerId);
  const foot = heel?.footContact, landed = landing?.footContact;
  const support = shot?.layers.find(row => row.id === input.supportLayerId);
  const mark = support?.contactMarks?.find(row => row.id === input.supportMarkId && row.kind === 'ground');
  if (!shot || !event || !layer || layer.locked || !heel || !landing || !foot || !landed ||
      foot.phase !== 'heel-lift' || landed.phase !== 'landing' || heel.timeMs >= landing.timeMs ||
      foot.layerId !== layer.id || landed.layerId !== layer.id || foot.side !== landed.side ||
      foot.occurrence !== landed.occurrence || foot.source.version !== landed.source.version ||
      !foot.heel || !foot.forefoot || !(landed.heel || landed.forefoot) || foot.intentionalAirborne || landed.intentionalAirborne ||
      !support || support.id === layer.id || !mark?.end) {
    throw Error('请选择本演员明确抬跟与落地标记、已有末端骨及独立地面线；落地至少需一个已标明的鞋底点。');
  }
  const markers = (shot.timelineMarkers ?? []).filter(row => row.footContact?.layerId === layer.id &&
    row.footContact.side === foot.side && row.footContact.occurrence === foot.occurrence);
  if (markers.some(row => row.footContact!.source.version !== foot.source.version || row.timeMs < event.startMs ||
      row.timeMs > event.endMs || row.timeMs >= shot.durationMs ||
      frameTimeMs(frameIndexForTimeMs(row.timeMs, project.fps), project.fps) !== row.timeMs ||
      shot.effectCues?.some(cue => cue.driver.kind === 'marker' && cue.driver.id === row.id))) {
    throw Error('该次足部标记必须同源、完整位于选中的动作内且未另绑定接戏；请先分别核对。');
  }
  const actor = resolveLayerCharacter(project, layer);
  if (actor?.mode !== 'adaptive-parts') throw Error('新演员没有可编辑的有效足骨。');
  const tree = resolveCharacterBoneTree(actor);
  if (!tree.ok) throw Error('新演员骨骼树不可用。');
  const ankle = tree.byId.get(input.footBoneId), shin = ankle?.parentBoneId && tree.byId.get(ankle.parentBoneId);
  const thigh = shin && shin.parentBoneId && tree.byId.get(shin.parentBoneId);
  if (!ankle || !shin || !thigh) throw Error('请选择有完整腿链的对应侧足骨。');
  const protectedParts = characterBoneProtectedPartIds(actor);
  if ([ankle, shin, thigh].some(bone => bone.partId && protectedParts.has(bone.partId))) throw Error('足部有受保护部件，未重算。');
  return { shot, event, layer, heel, landing, markers, support, mark: { ...mark, end: mark.end }, leg: new Set([ankle.id, shin.id, thigh.id]) };
}

export function assertEnsembleRhythmFootSelection(project: Project, shotId: string, eventId: string, input: EnsembleRhythmFootSelection) {
  return selection(project, shotId, eventId, input);
}

/** Retain the exact current authored cycle, but derive its stage points from each candidate's actual leg geometry. */
export function replanEnsembleRhythmFoot(base: Project, candidate: Project, shotId: string, eventId: string, input: EnsembleRhythmFootSelection) {
  const old = selection(base, shotId, eventId, input);
  const shot = candidate.shots.find(row => row.id === shotId)!;
  const moved = shot.timelineEvents.find(row => row.id === eventId && row.type === 'character-action');
  if (!moved) throw Error('本版动作已失效。');
  const start = frameIndexForTimeMs(moved.startMs, candidate.fps), oldStart = frameIndexForTimeMs(old.event.startMs, base.fps);
  if (frameTimeMs(start, candidate.fps) !== moved.startMs || frameTimeMs(oldStart, base.fps) !== old.event.startMs)
    throw Error('原版与本版动作起点必须在正式帧网格。');
  const delta = start - oldStart;
  const ids = new Set(old.markers.map(row => row.id));
  const affected = (time: number) => [old.event, moved].some(event => time >= event.startMs && time <= event.endMs);
  if (shot.timelineMarkers?.some(row => !ids.has(row.id) && row.footContact?.layerId === old.layer.id && affected(row.timeMs)))
    throw Error('本演员另有受本次移拍影响的足部标记，须先分别选定；未挪动其他脚或其他步。');

  const sample = (project: Project) => {
    const localShot = project.shots.find(row => row.id === shotId)!;
    const prepared = prepareShot(project, localShot);
    const fixedCenter = createCharacterPartAnimationClip(project, shotId, old.layer.id).adaptiveBasis.fixedCharacterCenter;
    return (timeMs: number) => {
      const evaluated = evaluatePreparedShotAtTime(prepared, timeMs).layers;
      const actor = evaluated.find(row => row.id === old.layer.id), ground = evaluated.find(row => row.id === input.supportLayerId);
      const leaf = actor?.characterBonePose?.find(row => row.boneId === input.footBoneId);
      if (!actor?.visible || actor.opacity <= 0 || actor.parentSpaceUnavailable || actor.parentAttachmentFallback ||
          actor.effectiveCameraSpace === 'screen' || !leaf || !ground?.visible || ground.opacity <= 0 ||
          ground.parentSpaceUnavailable || ground.parentAttachmentFallback || ground.effectiveCameraSpace === 'screen' ||
          Math.abs((actor.effectiveDepth ?? 0) - (ground.effectiveDepth ?? 0)) > 1e-6)
        throw Error('足部或地面在本版没有同深度可求值的世界坐标。');
      const footMatrix = multiplyAffineMatrices(characterEndEffectorLayerStageMatrix(actor, fixedCenter), leaf.world);
      const groundMatrix = characterEndEffectorLayerStageMatrix(ground, { x: 0, y: 0 });
      if (!invertAffineMatrix(footMatrix) || !invertAffineMatrix(groundMatrix)) throw Error('足部或地面变换不可逆。');
      return { footMatrix, groundMatrix, actor };
    };
  };
  const original = sample(base), stagedPose = sample(candidate);
  const local = old.markers.map(row => {
    const frame = frameIndexForTimeMs(row.timeMs, base.fps) + delta;
    const timeMs = frameTimeMs(frame, candidate.fps);
    if (frame < 0 || timeMs < moved.startMs || timeMs > moved.endMs || timeMs >= shot.durationMs)
      throw Error('足部标记移拍超出本版动作或镜头。');
    const inverse = invertAffineMatrix(original(row.timeMs).footMatrix)!;
    const foot = row.footContact!;
    return { row, frame, timeMs, heel: foot.heel && pointThroughContactMatrix(inverse, foot.heel),
      forefoot: foot.forefoot && pointThroughContactMatrix(inverse, foot.forefoot) };
  });
  const first = Math.min(...local.map(row => row.frame)), last = Math.max(...local.map(row => row.frame));
  if (last - first > 120) throw Error('选中的足部标记范围超过 120 帧；请缩短为一次明确落脚。');
  const range = { first: Math.min(first, ...old.markers.map(row => frameIndexForTimeMs(row.timeMs, base.fps))),
    last: Math.max(last, ...old.markers.map(row => frameIndexForTimeMs(row.timeMs, base.fps))) };
  const remap = (project: Project, evaluate: ReturnType<typeof sample>) => {
    let result = project;
    for (const { row, frame, timeMs, heel, forefoot } of local) {
      const matrix = evaluate(timeMs).footMatrix;
      result = setFootContactMarker(result, shotId, { ...row.footContact!, origin: 'inferred', markerId: row.id, frame, range, clearPoints: true,
        heel: heel && pointThroughContactMatrix(matrix, heel), forefoot: forefoot && pointThroughContactMatrix(matrix, forefoot) }).project;
    }
    return result;
  };
  const mapped = remap(candidate, stagedPose);
  const solved = rehearseFootContact(mapped, { shotId, sourceEventId: eventId, markerId: input.markerId, footBoneId: input.footBoneId,
    supportLayerId: input.supportLayerId, supportMarkId: input.supportMarkId, heelLiftDeg: input.heelLiftDeg, delayFrames: input.delayFrames });
  const afterPose = sample(solved);
  for (let frame = first; frame <= last; frame++) {
    const at = frameTimeMs(frame, candidate.fps), before = stagedPose(at), after = afterPose(at);
    const locks = shot.layers.find(row => row.id === old.layer.id)?.endEffectorLocks ?? [];
    if (locks.some(lock => characterEndEffectorLockActiveAt(lock, at) &&
        (!after.actor.characterBonePose?.some(row => row.boneId === lock.boneId) ||
          after.actor.endEffectorResiduals?.some(row => row.lockId === lock.id))))
      throw Error('足部重算与本版已有固定手脚或座面支撑冲突，未改原动作。');
    const prior = before.actor.characterBonePose ?? [];
    if (prior.some(bone => !old.leg.has(bone.boneId) &&
      stableReceiptJson(bone.values) !== stableReceiptJson(after.actor.characterBonePose?.find(row => row.boneId === bone.boneId)?.values)))
      throw Error('足部重算改变了所选腿链以外的骨骼；原版保留。');
    // All selected ground contact endpoints are authored, not invented by
    // the inner-frame heel-lift solver, which intentionally leaves them intact.
    const endpoint = local.find(row => row.frame === frame && (row.row.id === input.markerId || row.row.id === input.landingMarkerId));
    if (!endpoint) continue;
    const footPoints = endpoint.row.id === input.markerId ? [endpoint.forefoot] : [endpoint.heel, endpoint.forefoot];
    const lineStart = pointThroughContactMatrix(after.groundMatrix, old.mark.start), lineEnd = pointThroughContactMatrix(after.groundMatrix, old.mark.end);
    // Forefoot support is explicit at heel-lift; either of the explicitly
    // marked heel/forefoot points may be the first landing contact.
    if (!footPoints.some(footPoint => {
      if (!footPoint) return false;
      const atGround = pointThroughContactMatrix(after.footMatrix, footPoint);
      const onLine = projectPointOnContactLine(atGround, lineStart, lineEnd);
      return Math.hypot(atGround.x - onLine.x, atGround.y - onLine.y) <= CHARACTER_END_EFFECTOR_LOCK_TOLERANCE;
    })) throw Error('本版抬跟或落地端点不在选定地面线上；请先校准端点，未改原动作。');
  }
  const result = remap(solved, afterPose);
  if (stableReceiptJson(result.shots.find(row => row.id === shotId)?.timelineMarkers?.filter(row => !ids.has(row.id))) !==
      stableReceiptJson(shot.timelineMarkers?.filter(row => !ids.has(row.id)))) throw Error('其他足部标记会被改动，本版未采用。');
  return result;
}

/** A later handoff may add hand IK locks; it must not invalidate the earlier exact foot solve. */
export function assertEnsembleRhythmFootUnchanged(before: Project, after: Project, shotId: string, eventId: string, input: EnsembleRhythmFootSelection) {
  const expected = selection(before, shotId, eventId, input), actual = selection(after, shotId, eventId, input);
  if (before.fps !== after.fps || expected.layer.id !== actual.layer.id ||
      stableReceiptJson(expected.markers) !== stableReceiptJson(actual.markers) ||
      stableReceiptJson(expected.mark) !== stableReceiptJson(actual.mark))
    throw Error('交接会改变已核对的足部标记或地面；请分开试演。');
  const first = Math.min(...expected.markers.map(row => frameIndexForTimeMs(row.timeMs, before.fps)));
  const last = Math.max(...expected.markers.map(row => frameIndexForTimeMs(row.timeMs, before.fps)));
  if (last - first > 120) throw Error('联合足部支撑核对超过120帧。');
  const sampler = (project: Project, info: ReturnType<typeof selection>) => {
    const prepared = prepareShot(project, info.shot);
    const center = createCharacterPartAnimationClip(project, shotId, info.layer.id).adaptiveBasis.fixedCharacterCenter;
    return (timeMs: number) => {
      const layers = evaluatePreparedShotAtTime(prepared, timeMs).layers;
      const actor = layers.find(row => row.id === info.layer.id), ground = layers.find(row => row.id === info.support.id);
      if (!actor?.visible || actor.opacity <= 0 || actor.parentSpaceUnavailable || actor.parentAttachmentFallback ||
          actor.effectiveCameraSpace === 'screen' || !ground?.visible || ground.opacity <= 0 || ground.parentSpaceUnavailable ||
          ground.parentAttachmentFallback || ground.effectiveCameraSpace === 'screen' ||
          Math.abs((actor.effectiveDepth ?? 0) - (ground.effectiveDepth ?? 0)) > 1e-6)
        throw Error('交接后足部或地面不再具有可核对的世界坐标。');
      const stage = characterEndEffectorLayerStageMatrix(actor, center);
      return [...expected.leg].map(id => {
        const bone = actor.characterBonePose?.find(row => row.boneId === id);
        if (!bone) throw Error('交接改变了已核对的腿链。');
        return multiplyAffineMatrices(stage, bone.world);
      }).concat(characterEndEffectorLayerStageMatrix(ground, { x: 0, y: 0 }));
    };
  };
  const old = sampler(before, expected), next = sampler(after, actual);
  for (let frame = first; frame <= last; frame++) {
    const at = frameTimeMs(frame, before.fps);
    for (const time of frame < last ? [at, Math.floor((at + frameTimeMs(frame + 1, before.fps)) / 2)] : [at]) {
      const a = old(time), b = next(time);
      if (a.some((matrix, index) => (['a','b','c','d','tx','ty'] as const).some(key =>
        Math.abs(matrix[key] - b[index]![key]) > 1e-6)))
        throw Error('联合交接改变了已核对的腿链支撑；请分开试演。');
    }
  }
}
