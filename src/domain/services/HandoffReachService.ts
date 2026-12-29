import { invertAffineMatrix, multiplyAffineMatrices } from '../../shared/affine-matrix';
import { characterBoneProtectedPartIds, characterBoneTargetRef } from '../character-bone-pose';
import { characterEndEffectorLayerStageMatrix, resolveCharacterEndEffectorLockChain } from '../character-end-effector-lock';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../layer-parent-space';
import type { ContactPass } from '../models/layer';
import type { Project } from '../models/project';
import { HandoffReachSchema, type HandoffReach, type PropHandoff } from '../models/propHandoff';
import { resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { resolveLayerVisualParts } from '../selectors/visualParts';
import { frameTimeMs } from '../timeline/frame-grid';
import { hasAuthoredCharacterBoneMotion } from './CharacterBoneService';
import { pointThroughContactMatrix as point } from './LayerContactMarkService';
import { LayerMotionService } from './LayerMotionService';
import { HandoffReachError, planPropHandoff } from './PropHandoffService';
import { replaceLayerAnimation } from './replaceLayerAnimation';

type Step = '腕臂肩' | '坐姿前倾' | '换握点' | '递近' | '晚接';
type Trial = { step: Step; status: 'reached' | 'missed' | 'skipped'; message: string; frame?: number; residual?: number };
type Stage = NonNullable<Parameters<typeof planPropHandoff>[4]>;
type Plan = ReturnType<typeof planPropHandoff>;
export type AssistedHandoff = { status: 'planned'; plan: Plan; attempts: Trial[]; chosen: Step } |
  { status: 'constraint'; attempts: Trial[]; firstMiss?: number; message: string };

function sample(project: Project, shotId: string, actorId: string, frame: number) {
  const shot = project.shots.find(row => row.id === shotId)!;
  const time = frameTimeMs(frame);
  const actor = projectShotDialogueVisual(project, shot, evaluateShotAtTime(shot, time, project)).layers.find(row => row.id === actorId);
  if (!actor?.visible || actor.opacity <= 0 || actor.parentSpaceUnavailable) throw Error('本帧对象不可见。');
  return { shot, actor, time };
}

/** Move the receiving shoulder on an arc about the selected leg. Neither
 * actor root nor the opposite arm, head, jitter or leg tracks are replaced. */
function lean(project: Project, shotId: string, input: PropHandoff, miss: HandoffReachError, torsoPartId: string, limit: number) {
  const { actor, shot, time } = sample(project, shotId, input.second.actorId, miss.frame);
  const layer = shot.layers.find(row => row.id === actor.id)!;
  const source = layer.source;
  const character = source.kind === 'character' && project.characters.find(row => row.id === source.characterId);
  if (!character || character.mode !== 'adaptive-parts' || layer.locked) throw Error('接手者无可编辑分件。');
  const rig = resolveEffectiveRig(character, layer);
  const chain = resolveCharacterEndEffectorLockChain(rig, { boneId: input.second.handId });
  if (!chain.ok) throw Error(chain.message);
  const arm = chain.chain.movableBoneIds;
  const shoulder = rig.bones?.find(b => b.id === arm[0]);
  const torso = rig.parts.find(p => p.partId === torsoPartId);
  const support = rig.parts.find(p => p.partId === input.supportPartId);
  if (!shoulder || !torso || !support || torso === support || characterBoneProtectedPartIds(rig).has(torsoPartId) ||
      rig.bones?.some(b => b.partId === torsoPartId || b.parentBoneId && arm.includes(b.parentBoneId) &&
        !arm.includes(b.id) && b.id !== input.second.handId) ||
      rig.bones?.some(b => b.partId === support.partId && arm.includes(b.id))) throw Error('支撑或上身与手臂共用骨骼。');
  if (hasAuthoredCharacterBoneMotion(layer, shoulder.id) || layer.characterBoneBasePose?.[shoulder.id] ||
      layer.shotMotion?.tracks.some(t => t.target.kind === 'character-part' && t.target.partId === torsoPartId &&
        t.property === 'transform.rotationDeg')) throw Error('保留已有肩部或上身手修。');
  const clip = createCharacterPartAnimationClip(project, shotId, layer.id);
  const visible = resolveLayerVisualParts(project, shot, actor, time, undefined, { collectCandidates: false, omitTemporalEffects: true }).parts;
  const find = (id: string) => visible.find(p => p.source.kind === 'adaptive-part' && p.source.characterPartId === id);
  const foot = find(support.partId);
  if (!foot?.imageTransform || foot.source.kind !== 'adaptive-part' || !find(torsoPartId)) throw Error('上身或支撑位置无法核对。');
  const bounds = support.source.kind === 'source-instance' && support.assetId === foot.source.assetId
    ? support.source.semanticBounds ?? foot.localRect : foot.localRect;
  const joint = actor.characterBonePose?.find(b => b.boneId === shoulder.id)?.world;
  const parent = actor.characterBonePose?.find(b => b.boneId === shoulder.parentBoneId)?.world;
  const basis = characterEndEffectorLayerStageMatrix(actor, clip.adaptiveBasis.fixedCharacterCenter);
  const inverse = parent && invertAffineMatrix(multiplyAffineMatrices(basis, parent));
  if (!inverse || !joint) throw Error('无法核对肩部坐标。');
  const seat = point(multiplyAffineMatrices(evaluatedLayerWorldMatrix(actor), foot.imageTransform),
    { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 });
  const origin = point(basis, { x: joint.tx, y: joint.ty });
  const x = origin.x - seat.x, y = origin.y - seat.y;
  const cross = x * (miss.target.y - miss.actual.y) - y * (miss.target.x - miss.actual.x);
  if (Math.abs(cross) < 0.001 || y >= 0) throw Error('支点无法支持此次前倾。');
  const rad = Math.sign(cross) * Math.min(limit * Math.PI / 180, (miss.residual + 1) * miss.residual / Math.abs(cross));
  const before = point(inverse, origin);
  const after = point(inverse, { x: seat.x + x * Math.cos(rad) - y * Math.sin(rad), y: seat.y + x * Math.sin(rad) + y * Math.cos(rad) });
  const degrees = rad * 180 / Math.PI * Math.sign(basis.a * basis.d - basis.b * basis.c);
  const { graspFrame, releaseFrame } = input.second;
  const hold = Math.max(miss.frame, Math.min(input.first.releaseFrame - 1, releaseFrame - 1));
  const nodes = new Map([[0, 0], [Math.max(0, graspFrame - 6), 0], [graspFrame, 1],
    [hold, 1], [Math.min(hold + 6, releaseFrame), 0]]);
  const keys = (value: number) => [...nodes].map(([frame, ratio]) => ({
    timeMs: frameTimeMs(frame), value: value * ratio, interpolationToNext: 'linear' as const,
  }));
  const target = characterBoneTargetRef(layer.id, shoulder.id);
  const tracks: NonNullable<ContactPass['lean']>['tracks'] = [
    { target, property: 'transform.offsetX', keys: keys(after.x - before.x) },
    { target, property: 'transform.offsetY', keys: keys(after.y - before.y) },
    { target: { kind: 'character-part', layerId: layer.id, partId: torsoPartId }, property: 'transform.rotationDeg', keys: keys(degrees) },
  ];
  return { project: replaceLayerAnimation(project, shotId, layer.id, { ...clip, tracks: [...clip.tracks, ...tracks] }),
    lean: { layerId: layer.id, createdMotion: !layer.shotMotion, tracks } };
}

/** Only the offered object moves. The giver's native hand solver must still
 * reach it, and the prop returns to its authored path before placement. */
function offer(project: Project, shotId: string, input: PropHandoff, miss: HandoffReachError, amount: number) {
  const first = Math.max(input.first.graspFrame, input.second.graspFrame - 6);
  const last = input.second.releaseFrame;
  if (first >= miss.frame || miss.frame >= input.first.releaseFrame || last <= miss.frame)
    throw Error('失接不在可提前递近的共持段。');
  const hold = Math.min(last - 1, Math.max(miss.frame, input.first.releaseFrame - 1));
  const path = Array.from({ length: last - first + 1 }, (_, i) => {
    const frame = first + i;
    const { actor: prop, time } = sample(project, shotId, input.propId, frame);
    const { tx, ty } = evaluatedLayerWorldMatrix(prop);
    const t = frame <= miss.frame ? i / (miss.frame - first) : frame <= hold ? 1 : (last - frame) / (last - hold);
    const factor = amount / miss.residual * t * t * (3 - 2 * t);
    return { timeMs: time, point: { x: tx + (miss.actual.x - miss.target.x) * factor,
      y: ty + (miss.actual.y - miss.target.y) * factor } };
  });
  return { project: new LayerMotionService().applyStagedPositionSamples(project, { shotId, layerId: input.propId }, path, true, true) };
}

/** Try independent candidates from the same saved performance. Each must
 * pass both native hand locks, the overlap and the final support checks. */
export function planAssistedHandoff(saved: Project, shotId: string, input: PropHandoff, raw: HandoffReach): AssistedHandoff {
  const options = HandoffReachSchema.parse(raw);
  const attempts: Trial[] = [];
  const shot = saved.shots.find(row => row.id === shotId);
  const giver = shot?.layers.find(row => row.id === input.first.actorId);
  const prop = shot?.layers.find(row => row.id === input.propId);
  let miss: HandoffReachError | undefined;
  let latestMiss: HandoffReachError | undefined;
  const skipped = (step: Step, message: string) => attempts.push({ step, status: 'skipped', message });
  function attempt(step: Step, candidate: PropHandoff, message: string, prepare?: Stage): AssistedHandoff | undefined {
    latestMiss = undefined;
    try {
      const plan = planPropHandoff(saved, shotId, candidate, undefined, prepare);
      attempts.push({ step, status: 'reached', message, residual: plan.maxResidual });
      return { status: 'planned', plan, attempts, chosen: step };
    } catch (cause) {
      if (cause instanceof HandoffReachError) {
        miss ??= cause;
        latestMiss = cause;
        attempts.push({ step, status: 'missed', message, frame: cause.frame, residual: cause.residual });
      } else skipped(step, cause instanceof Error ? cause.message : '此次无法核对。');
    }
  }
  const blocked = (message: string): AssistedHandoff => ({ status: 'constraint', attempts, firstMiss: miss?.frame, message });
  const ordinary = attempt('腕臂肩', input, '原握点');
  if (ordinary) return ordinary;
  if (giver?.locked) {
    skipped('递近', '递物人已锁定。');
    return blocked('递物人已锁定，保留原手和原路径。');
  }
  const first = miss;
  if (!first) return blocked(attempts[0]!.message);
  if (input.cut || input.editorialCut) return blocked('跨镜接续保留原切点，请分镜核对失接。');
  const receiving = first.actorId === input.second.actorId;
  const torso = options.torsoPartId;
  let supported: { stage: Stage; gap: HandoffReachError } | undefined;
  if (receiving && options.posture === 'seated' && input.supportPartId && torso && options.maxLeanDeg) {
    const stage: Stage = clean => lean(clean, shotId, input, first, torso, options.maxLeanDeg);
    const adjusted = attempt('坐姿前倾', input, '保持腿部支撑', stage);
    if (adjusted) return adjusted;
    if (latestMiss?.actorId === input.second.actorId && latestMiss.frame < input.first.releaseFrame && latestMiss.residual < first.residual)
      supported = { stage, gap: latestMiss };
  } else skipped('坐姿前倾', !receiving ? '失接在递物人一侧。' : options.posture !== 'seated'
    ? '仅对已选坐姿试前倾。' : '需要独立的上身和腿部支撑。');
  const alternatives = prop?.contactMarks?.filter(m => m.kind === 'grip' &&
    m.id !== input.first.markId && m.id !== input.second.markId) ?? [];
  for (const mark of alternatives) {
    const role = receiving ? 'second' : 'first';
    const result = attempt('换握点', { ...input, [role]: { ...input[role], markId: mark.id } }, mark.name);
    if (result) return result;
  }
  if (!alternatives.length) skipped('换握点', '没有空闲的已标握点。');
  if (receiving && giver && options.maxOfferPx) {
    for (const variant of supported ? [supported, undefined] : [undefined]) {
      const gap = variant?.gap ?? first;
      const amount = Math.min(options.maxOfferPx, gap.residual + 1);
      const closer = attempt('递近', input, (variant ? '前倾并' : '') + '递近 ' + amount.toFixed(1) + ' px', clean => {
        const stage = variant?.stage(clean);
        return { ...stage, ...offer(stage?.project ?? clean, shotId, input, gap, amount) };
      });
      if (closer) return closer;
    }
  } else skipped('递近', !receiving ? '递物人已够不到原握点。' : '本次未开放递近。');
  const latest = Math.min(input.first.releaseFrame - 1, input.second.releaseFrame - 1,
    input.leadSwitchFrame ?? Infinity, input.second.graspFrame + 4);
  if (receiving && latest > first.frame) {
    const later = attempt('晚接', { ...input, second: { ...input.second, graspFrame: latest } },
      '改为第 ' + latest + ' 帧接住，保留原松手和放稳时刻');
    if (later) return later;
  } else skipped('晚接', '未留出更晚的共持时刻。');
  return blocked('原动作第 ' + first.frame + ' 帧差 ' + first.residual.toFixed(1) +
    ' px。保留原演法，另试换接法。' + (options.posture === 'standing' ? '站姿可另试走近。' : '起身或蹲下另排。'));
}
