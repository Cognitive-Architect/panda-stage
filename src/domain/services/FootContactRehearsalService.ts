import { invertAffineMatrix, multiplyAffineMatrices, type AffineMatrix2D } from '../../shared/affine-matrix';
import {
  applyCharacterEndEffectorLocks, characterEndEffectorLayerStageMatrix,
  CHARACTER_END_EFFECTOR_LOCK_TOLERANCE, evaluateCharacterBonePoseFromValues,
} from '../character-end-effector-lock';
import { characterBoneProtectedPartIds, resolveCharacterBoneTree } from '../character-bone-pose';
import { createCharacterPartAnimationClip, resolveCharacterActionForLayer } from '../character-part-animation';
import { evaluatePreparedShotAtTime } from '../evaluate-shot-at-time';
import { prepareShot } from '../prepared-shot';
import { LayeredCharacterActionSchema } from '../models/character';
import { ProjectSchema, type Project } from '../models/project';
import { resolveEffectiveRig, activeRiglessAppearance } from '../selectors/layerCharacterAppearance';
import { frameIndexForTimeMs, frameTimeMs, isValidFrameTime } from '../timeline/frame-grid';
import { upsertCharacterActionEvent } from './CharacterActionEventService';
import { projectPointOnContactLine } from './LayerContactMarkService';

type Point = { x: number; y: number };
const ZERO = { x: 0, y: 0 };
const point = ({ a, b, c, d, tx, ty }: AffineMatrix2D, { x, y }: Point): Point =>
  ({ x: a * x + c * y + tx, y: b * x + d * y + ty });
const angle = ({ a, b }: AffineMatrix2D) => Math.atan2(b, a) * 180 / Math.PI;
const blend = (a: Point, b: Point, u: number): Point => ({ x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u });

export class FootContactRehearsalLimit extends Error {}

export interface FootContactRehearsalInput {
  shotId: string;
  markerId: string;
  sourceEventId: string;
  footBoneId: string;
  heelLiftDeg: number;
  delayFrames: number;
  groundLocalYOffset?: number;
  supportLayerId?: string;
  supportMarkId?: string;
}

/** Turn a single marked step into a native, instance-private short action. */
export function rehearseFootContact(project: Project, input: FootContactRehearsalInput, createId = () => crypto.randomUUID()): Project {
  const shot = project.shots.find(row => row.id === input.shotId);
  const marker = shot?.timelineMarkers?.find(row => row.id === input.markerId);
  const foot = marker?.footContact;
  const layer = shot?.layers.find(row => row.id === foot?.layerId);
  const actorId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const actor = project.characters.find(row => row.id === actorId);
  if (!shot || !marker || !foot || foot.phase !== 'heel-lift' || !foot.heel || !foot.forefoot ||
      !layer || layer.locked || actor?.mode !== 'adaptive-parts' || activeRiglessAppearance(actor, layer)) {
    throw new Error('请在可编辑的分件角色上标好这一次抬跟的鞋跟和前掌。');
  }
  const landing = shot.timelineMarkers?.find(({ timeMs, footContact }) =>
    timeMs > marker.timeMs && footContact?.layerId === foot.layerId && footContact.side === foot.side &&
    footContact.occurrence === foot.occurrence && footContact.phase === 'landing');
  if (!landing || landing.timeMs > shot.durationMs || !isValidFrameTime(marker.timeMs) || !isValidFrameTime(landing.timeMs)) {
    throw new Error('请在时间轴上标好同一只脚、同一次的下一落地帧。');
  }
  const source = shot.timelineEvents.find(row => row.id === input.sourceEventId);
  const rig = resolveEffectiveRig(actor, layer);
  const origin = source?.type === 'character-action' && source.layerId === layer.id && source.startMs <= marker.timeMs &&
    source.endMs >= landing.timeMs && resolveCharacterActionForLayer(rig, source.actionId, layer.id);
  if (!origin || !('kind' in origin)) throw new Error('请选择覆盖这次落脚的可编辑动作段。');
  const sharedOriginId = origin.originActionId ?? origin.id;
  if (!actor.actions?.some(row => row.id === sharedOriginId && 'kind' in row && !row.instanceScope)) {
    throw new Error('无法核对这次试演的原动作。');
  }
  const first = frameIndexForTimeMs(marker.timeMs), last = frameIndexForTimeMs(landing.timeMs);
  const frames = last - first;
  const liftOff = shot.timelineMarkers?.find(({ timeMs, footContact }) =>
    timeMs > marker.timeMs && timeMs < landing.timeMs && footContact?.layerId === foot.layerId &&
    footContact.side === foot.side && footContact.occurrence === foot.occurrence && footContact.phase === 'lift-off');
  const swingStart = liftOff ? frameIndexForTimeMs(liftOff.timeMs) - first : 1;
  const { heelLiftDeg, delayFrames } = input;
  if (!Number.isFinite(heelLiftDeg) || heelLiftDeg <= 0 || heelLiftDeg > 45 ||
      !Number.isInteger(delayFrames) || delayFrames < 0 || frames - swingStart - delayFrames < 2 || frames > 96) {
    throw new FootContactRehearsalLimit('抬跟须在 0–45° 内；请缩短延迟，给自由摆腿和落地留出原有时间。');
  }
  if (Math.hypot(foot.forefoot.x - foot.heel.x, foot.forefoot.y - foot.heel.y) < 1) {
    throw new Error('两处手标太近，无法确定鞋底方向。');
  }
  const tree = resolveCharacterBoneTree(rig);
  if (!tree.ok) throw new Error('角色的骨骼树不完整。');
  const ankle = tree.byId.get(input.footBoneId);
  const rigSide = foot.side === 'left' ? 'L' : 'R';
  const sideName = foot.side === 'left' ? '左' : '右';
  const namedFoot = new RegExp(`(^|\\b)${foot.side}[\\s._-]*(foot|ankle)\\b|${sideName}[脚足踝]`, 'iu');
  if (!ankle || (ankle.semanticSlot ? ankle.semanticSlot !== `foot.${rigSide}` : !namedFoot.test(ankle.name ?? ''))) {
    throw new Error('所选脚骨骼与标记的左右脚不符；请先在角色骨骼中确认脚的语义。');
  }
  const shin = ankle?.parentBoneId ? tree.byId.get(ankle.parentBoneId) : undefined;
  const thigh = shin?.parentBoneId ? tree.byId.get(shin.parentBoneId) : undefined;
  const protectedParts = characterBoneProtectedPartIds(rig);
  const chain = [thigh, shin, ankle];
  if (!shin || !thigh?.parentBoneId || (shin.semanticSlot && shin.semanticSlot !== `lowerLeg.${rigSide}`) ||
      (thigh.semanticSlot && thigh.semanticSlot !== `upperLeg.${rigSide}`) ||
      chain.some(bone => bone?.inheritRotation === false || (bone?.partId && protectedParts.has(bone.partId))) ||
      tree.bones.some(bone => bone.parentBoneId === ankle.id ||
        (bone.parentBoneId === shin.id && bone.id !== ankle.id) ||
        (bone.parentBoneId === thigh.id && bone.id !== shin.id))) {
    throw new Error('请选择只带动大腿、小腿和鞋的末端；不调整共享髋、上身或其他分支。');
  }
  const mobility = [thigh.id, shin.id, ankle.id];
  const frozenBoneIds = new Set(tree.bones.filter(({ id }) => !mobility.includes(id)).map(({ id }) => id));
  const fixedCenter = createCharacterPartAnimationClip(project, shot.id, layer.id).adaptiveBasis.fixedCharacterCenter;
  const anchorLayer = shot.layers.find(row => row.id === input.supportLayerId);
  if (input.supportLayerId && (!anchorLayer || anchorLayer.id === layer.id)) throw new Error('请选择独立的支撑图层。');
  const supportMark = anchorLayer?.contactMarks?.find(row => row.id === input.supportMarkId && row.kind === 'ground');
  if (input.supportMarkId && !supportMark?.end) throw new Error('请重新选择有效的地面接触线。');
  const prepared = prepareShot(project, shot);
  const samples = Array.from({ length: frames + 1 }, (_, index) => {
    const timeMs = frameTimeMs(first + index);
    const evaluated = evaluatePreparedShotAtTime(prepared, timeMs).layers;
    const performer = evaluated.find(row => row.id === layer.id);
    const surface = anchorLayer && evaluated.find(row => row.id === anchorLayer.id);
    const poses = new Map(performer?.characterBonePose?.map(pose => [pose.boneId, pose]));
    const leaf = poses.get(ankle.id);
    if (!performer || performer.parentSpaceUnavailable || !leaf || (anchorLayer && (!surface || surface.parentSpaceUnavailable))) {
      throw new Error('选段有帧无法读取腿部或支撑面；正式工程未改动。');
    }
    const localToStage = characterEndEffectorLayerStageMatrix(performer, fixedCenter);
    const support = surface && characterEndEffectorLayerStageMatrix(surface, ZERO);
    const footMatrix = multiplyAffineMatrices(localToStage, leaf.world);
    return { timeMs, localToStage, support, footMatrix, poses };
  });
  const start = samples[0]!;
  const footInverse = invertAffineMatrix(start.footMatrix);
  const startSupportInverse = start.support && invertAffineMatrix(start.support);
  if (!footInverse || (start.support && !startSupportInverse)) throw new Error('脚部或支撑面坐标不可用。');
  const soleAnchor = point(footInverse, foot.forefoot);
  const localToe = startSupportInverse ? point(startSupportInverse, foot.forefoot) : foot.forefoot;
  // Bind one material point on the support. Projecting on the Stage line
  // every frame would make the toe slide when the support skews or stretches.
  const groundLocalYOffset = input.groundLocalYOffset ?? 0;
  const measuredAnchor = supportMark?.end ? projectPointOnContactLine(localToe, supportMark.start, supportMark.end) : localToe;
  // Fit the candidate to a temporarily corrected ground, not an edit to the shared mark.
  const supportAnchor = { ...measuredAnchor, y: measuredAnchor.y + groundLocalYOffset };
  // Rotate toward the lifted heel for either screen direction (including mirrored shoes).
  const lift = (foot.forefoot.x >= foot.heel.x ? 1 : -1) * heelLiftDeg;
  const values = new Map(mobility.map(id => [id, [] as { timeMs: number; value: number; interpolationToNext: 'linear' }[]]));
  const targets: Array<{ timeMs: number; toe: Point; angle: number }> = [];
  const fallback = '这次抬跟超出腿能到的范围，已保留原版；可降低抬跟或缩短延迟再试。';
  for (let index = 0; index <= frames; index++) {
    const sample = samples[index]!;
    const anchored = sample.support ? point(sample.support, supportAnchor) : supportAnchor;
    const supportDelta = sample.support && start.support ? angle(sample.support) - angle(start.support) : 0;
    const hold = swingStart + delayFrames;
    const u = index <= hold ? 0 : (index - hold) / (frames - hold);
    const moved = swingStart + u * (frames - swingStart);
    const lower = samples[Math.floor(moved)]!, upper = samples[Math.ceil(moved)]!;
    const swing = blend(point(lower.footMatrix, soleAnchor), point(upper.footMatrix, soleAnchor), moved % 1);
    const footRotationDeg = angle(start.footMatrix) + (lift + supportDelta) * (1 - u)
      + (angle(sample.footMatrix) - angle(start.footMatrix)) * u;
    const desiredToe = blend(anchored, swing, u);
    const base = new Map([...sample.poses].map(([id, pose]) => [id, pose.values]));
    let rotations = base;
    if (index > 0 && index < frames) {
      let posed = sample.footMatrix;
      let reached = false;
      for (let attempt = 0; attempt < 6; attempt++) {
        // Under nonuniform scaling or inherited shear the transformed toe
        // offset depends on the *solved* rotation. Reproject the real affine
        // pose rather than reusing the first frame's rigid shoe vector.
        const toe = point(posed, soleAnchor);
        const target = { x: desiredToe.x - (toe.x - posed.tx), y: desiredToe.y - (toe.y - posed.ty) };
        const result = applyCharacterEndEffectorLocks({
          character: rig, baseBoneValues: base, localToStage: sample.localToStage, protectedPartIds: protectedParts, frozenBoneIds,
          locks: [{ id: marker.id, boneId: ankle.id, space: 'stage', target, footRotationDeg }],
        });
        const leafPose = evaluateCharacterBonePoseFromValues(rig, result.values).get(ankle.id);
        if (!leafPose || !mobility.every(id => result.solvedBoneIds.includes(id))) break;
        posed = multiplyAffineMatrices(sample.localToStage, leafPose.world);
        rotations = new Map(result.values);
        const actualToe = point(posed, soleAnchor);
        if (Math.hypot(actualToe.x - desiredToe.x, actualToe.y - desiredToe.y) <= CHARACTER_END_EFFECTOR_LOCK_TOLERANCE) {
          reached = true;
          break;
        }
      }
      if (!reached) throw new FootContactRehearsalLimit(fallback);
      targets.push({ timeMs: sample.timeMs, toe: desiredToe, angle: footRotationDeg });
    }
    for (const id of mobility) {
      // The native mixer consumes evaluated Bone rotations, including Layer base.
      const value = rotations.get(id)!.rotationDeg;
      values.get(id)!.push({ timeMs: frameTimeMs(index), value, interpolationToNext: 'linear' });
    }
  }
  if ((actor.actions?.length ?? 0) >= 64) throw new Error('角色动作已满，留出一个动作位置后再试。');
  const prefix = `${foot.side === 'left' ? '左' : '右'}脚 ${foot.occurrence} · 抬跟`;
  const names = new Set(actor.actions?.map(row => row.name));
  let name = prefix;
  for (let suffix = 2; names.has(name); suffix++) name = `${prefix} ${suffix}`;
  const action = LayeredCharacterActionSchema.parse({
    id: createId(), kind: 'layered', name, originActionId: sharedOriginId, instanceScope: { layerId: layer.id },
    tracks: [], boneTracks: mobility.map(boneId => ({ boneId, property: 'transform.rotationDeg', keys: values.get(boneId)! })),
  });
  const withAction = ProjectSchema.parse({ ...project, characters: project.characters.map(row => row.id === actor.id
    ? { ...actor, actions: [...(actor.actions ?? []), action] } : row) });
  const next = upsertCharacterActionEvent(withAction, shot.id, layer.id, {
    actionId: action.id, startMs: marker.timeMs, endMs: landing.timeMs, blend: { priority: 1000, blendMode: 'override' },
  }, createId);
  const nextShot = next.shots.find(row => row.id === shot.id)!;
  const check = prepareShot(next, nextShot);
  for (const { timeMs, toe: target, angle: direction } of targets) {
    const evaluated = evaluatePreparedShotAtTime(check, timeMs).layers.find(row => row.id === layer.id);
    const leaf = evaluated?.characterBonePose?.find(row => row.boneId === ankle.id);
    if (!evaluated || !leaf) throw new FootContactRehearsalLimit(fallback);
    const achieved = multiplyAffineMatrices(characterEndEffectorLayerStageMatrix(evaluated, fixedCenter), leaf.world);
    const angularError = ((angle(achieved) - direction + 540) % 360) - 180;
    const toe = point(achieved, soleAnchor);
    if (Math.hypot(toe.x - target.x, toe.y - target.y) > CHARACTER_END_EFFECTOR_LOCK_TOLERANCE ||
        Math.abs(angularError) > 1) throw new FootContactRehearsalLimit(fallback);
  }
  return next;
}
