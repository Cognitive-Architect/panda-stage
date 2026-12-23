import { invertAffineMatrix } from '../../shared/affine-matrix';
import { characterBoneProtectedPartIds, resolveCharacterBoneTree } from '../character-bone-pose';
import { contactHandBones } from '../character-semantic-slots';
import { applyCharacterEndEffectorLocks, characterEndEffectorLayerStageMatrix, characterEndEffectorLockActiveAt,
  CHARACTER_END_EFFECTOR_LOCK_TOLERANCE as TOLERANCE, evaluateCharacterBonePoseFromValues, resolveCharacterEndEffectorLockChain } from '../character-end-effector-lock';
import { createCharacterPartAnimationClip, resolveCharacterActionForLayer } from '../character-part-animation';
import { evaluatePreparedShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { LayeredCharacterActionSchema } from '../models/character';
import { CharacterReachInputSchema, type CharacterReachInput } from '../models/characterReach';
import { ProjectSchema, type Project } from '../models/project';
import { assertShotEditable } from '../models/shotFinal';
import { hasVisibleMappedPalm } from './prop-contact-visuals';
import { prepareShot } from '../prepared-shot';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';
import { upsertCharacterActionEvent } from './CharacterActionEventService';
import { hasAuthoredCharacterBoneMotion } from './CharacterBoneService';
import { pointThroughContactMatrix as point, projectPointOnContactLine } from './LayerContactMarkService';

type Point = { x: number; y: number };
type Tier = 'contact' | 'forearm' | 'arm' | 'shoulder' | 'body';
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const ease = (u: number) => u * u * (3 - 2 * u);
const mix = (a: Point, b: Point, u: number) => ({ x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u });
const angle = (from: Point, to: Point) => Math.atan2(to.y - from.y, to.x - from.x);
const angleDelta = (a: number) => Math.atan2(Math.sin(a), Math.cos(a)) * 180 / Math.PI;
function usable(node: EvaluatedLayer | undefined): node is EvaluatedLayer {
  return !!node?.visible && node.opacity > 0.01 && !node.control && !node.parentSpaceUnavailable &&
    !node.parentAttachmentFallback && node.effectiveCameraSpace !== 'screen';
}

/** Try a bounded reach on the real rig. Only the selected instance gets a native action overlay. */
export function planCharacterReach(saved: Project, raw: CharacterReachInput, createId = () => crypto.randomUUID()) {
  const input = CharacterReachInputSchema.parse(raw);
  const { shotId, layerId, handBoneId, sourceEventId, targetLayerId, gripMarkId,
    approachFrame, contactFrame, recoveryFrame } = input;
  assertShotEditable(saved, shotId);
  const shot = saved.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === layerId);
  const targetLayer = shot?.layers.find(row => row.id === targetLayerId);
  const actorId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const actor = saved.characters.find(row => row.id === actorId);
  if (!shot || !layer || layer.locked || !targetLayer || targetLayerId === layerId || targetLayer.source.kind === 'control' ||
      actor?.mode !== 'adaptive-parts' || activeRiglessAppearance(actor, layer)) throw Error('请选择可编辑角色和独立道具。');
  const time = (frame: number) => frameTimeMs(frame, saved.fps);
  const start = time(approachFrame), end = time(recoveryFrame);
  if (!(approachFrame < contactFrame && contactFrame < recoveryFrame) || recoveryFrame - approachFrame > 96 ||
      end > lastValidFrameTime(shot.durationMs, saved.fps)) throw Error('请按顺序选择接近、握点、回原帧（最多 96 帧）。');
  const grip = targetLayer.contactMarks?.find(row => row.id === gripMarkId && row.kind === 'grip');
  if (!grip) throw Error('请在道具上明确标出握点或握线。');
  const rig = resolveEffectiveRig(actor, layer);
  if (!contactHandBones(rig).some(row => row.id === handBoneId)) throw Error('请选择已标明左右手的独立末端骨。');
  const tree = resolveCharacterBoneTree(rig), chain = resolveCharacterEndEffectorLockChain(rig, { boneId: handBoneId });
  if (!tree.ok || !chain.ok) throw Error(chain.ok ? '骨骼树不可用。' : chain.message);
  const event = shot.timelineEvents.find(row => row.id === sourceEventId);
  const action = event?.type === 'character-action' && event.layerId === layerId && event.startMs <= start && event.endMs >= end &&
    resolveCharacterActionForLayer(rig, event.actionId, layerId);
  const originId = action && 'kind' in action ? action.originActionId ?? action.id : undefined;
  if (!originId || !actor.actions?.some(row => row.id === originId && 'kind' in row && !row.instanceScope)) {
    throw Error('请选择覆盖本段的可编辑原动作，试演只写入当前实例。');
  }
  const protectedParts = characterBoneProtectedPartIds(rig);
  const manual = new Set(input.protectedBoneIds ?? []);
  if ([...manual].some(id => !tree.byId.has(id))) throw Error('保护骨骼已失效。');
  for (const bone of tree.bones) {
    if (hasAuthoredCharacterBoneMotion(layer, bone.id) || layer.characterBoneBasePose?.[bone.id] ||
        (bone.partId && protectedParts.has(bone.partId))) manual.add(bone.id);
  }
  const palmPartId = tree.byId.get(handBoneId)?.partId;
  const nearest = [...chain.chain.movableBoneIds].reverse();
  const handChain = new Set([...nearest, handBoneId]);
  const safeAncestors: string[] = [];
  // A shoulder/torso shared by a second branch is not an arm-only edit.
  // Stop before it rather than making the opposite arm, face, or a foot move.
  for (const id of nearest) {
    if (manual.has(id) || tree.bones.some(bone => bone.parentBoneId === id && !handChain.has(bone.id))) break;
    safeAncestors.push(id);
  }
  if (manual.has(handBoneId)) safeAncestors.length = 0;
  const fixedCenter = createCharacterPartAnimationClip(saved, shotId, layerId).adaptiveBasis.fixedCharacterCenter;
  const prepared = prepareShot(saved, shot);
  const frames = Array.from({ length: recoveryFrame - approachFrame + 1 }, (_, i) => approachFrame + i);
  const samples = frames.map(frame => {
    const at = time(frame);
    const evaluated = projectShotDialogueVisual(saved, shot, evaluatePreparedShotAtTime(prepared, at));
    const performer = evaluated.layers.find(row => row.id === layerId);
    const prop = evaluated.layers.find(row => row.id === targetLayerId);
    if (!usable(performer) || !usable(prop) || Math.abs((performer.effectiveDepth ?? 0) - (prop.effectiveDepth ?? 0)) > 1e-6) {
      throw Error(`第 ${frame} 帧角色与握点无同深度世界坐标。`);
    }
    if (palmPartId && frame > approachFrame && frame < recoveryFrame && !hasVisibleMappedPalm(saved, shot, performer, palmPartId, at)) {
      throw Error(`第 ${frame} 帧映射的手掌不可见；未改原姿势。`);
    }
    const poses = new Map(performer.characterBonePose?.map(row => [row.boneId, row]));
    const hand = poses.get(handBoneId)?.world;
    if (!hand) throw Error(`第 ${frame} 帧手部无正式求值。`);
    const matrix = characterEndEffectorLayerStageMatrix(performer, fixedCenter);
    const inverse = invertAffineMatrix(matrix);
    const propMatrix = evaluatedLayerWorldMatrix(prop);
    if (!inverse || !invertAffineMatrix(propMatrix)) throw Error('握点或手部坐标不可逆。');
    const handWorld = point(matrix, { x: hand.tx, y: hand.ty });
    const activeLocks = (layer.endEffectorLocks ?? []).filter(lock => characterEndEffectorLockActiveAt(lock, at));
    const satisfied = activeLocks.filter(lock => poses.has(lock.boneId) && !performer.endEffectorResiduals?.some(r => r.lockId === lock.id));
    const feet = satisfied.filter(lock => lock.space === 'stage' && /^foot\.[LR]$/.test(tree.byId.get(lock.boneId)?.semanticSlot ?? ''));
    const seatId = resolveLayerParentBindingAtTime(layer, at).parentLayerId;
    const chair = shot.layers.find(row => row.id === seatId && row.contactMarks?.some(mark => mark.kind === 'seat' && mark.end));
    return { frame, at, poses, matrix, inverse, propMatrix, handWorld, activeLocks, satisfied, feet, seatedBinding: !!chair };
  });
  const contact = samples[contactFrame - approachFrame]!;
  const gripLocal = grip.end ? projectPointOnContactLine(point(invertAffineMatrix(contact.propMatrix)!, contact.handWorld), grip.start, grip.end) : grip.start;
  const desired = samples.map(sample => mix(sample.handWorld, point(sample.propMatrix, gripLocal), ease(sample.frame <= contactFrame ?
    (sample.frame - approachFrame) / (contactFrame - approachFrame) : (recoveryFrame - sample.frame) / (recoveryFrame - contactFrame))));
  const contactSamples = samples.filter(sample => sample.frame > approachFrame && sample.frame < recoveryFrame);
  const feetPreserved = contactSamples.every(sample => sample.feet.length > 0);
  const seatPreserved = contactSamples.every(sample => sample.seatedBinding);
  const support = seatPreserved && feetPreserved ? 'seat-and-foot-locks-preserved' as const :
    seatPreserved ? 'seat-binding-preserved' as const : feetPreserved ? 'foot-locks-preserved' as const : 'unknown' as const;
  const root = tree.bones.find(row => row.parentBoneId === null)!;
  const canShift = input.posture === 'standing' && !samples.some(sample => sample.seatedBinding) && feetPreserved &&
    !manual.has(root.id) && (input.maxBodyShift ?? 0) > 0 && safeAncestors.length >= 2;
  const fallback = { status: 'constraint' as const, support, frame: contactFrame,
    target: point(contact.propMatrix, gripLocal), current: contact.handWorld,
    distance: distance(contact.handWorld, point(contact.propMatrix, gripLocal)),
    message: '手部或受保护的关节无法到达握点。原姿势保持；可改握点、先走近或改交接方式。',
    alternatives: ['move-grip', ...(input.posture === 'standing' ? ['step-before-handoff'] : []), 'change-handoff'] };
  if (samples.every((sample, i) => distance(sample.handWorld, desired[i]!) <= TOLERANCE)) {
    return { status: 'planned' as const, tier: 'contact' as Tier, support, project: saved, contactFrame, changedBones: [] as string[] };
  }
  if (samples.some(sample => sample.activeLocks.some(lock => {
    const other = resolveCharacterEndEffectorLockChain(rig, lock);
    return lock.boneId === handBoneId || (other.ok && other.chain.movableBoneIds.some(id => safeAncestors.includes(id)));
  }))) return { ...fallback, message: '握点试演与已有末端锁冲突；未覆盖原锁。' };
  if ((actor.actions?.length ?? 0) >= 64) throw Error('角色动作位置已满。');
  const ids = new Set((actor.actions ?? []).map(row => row.name));
  const prefix = `伸手 · ${targetLayer.name.slice(0, 24)}`;
  let name = prefix;
  for (let suffix = 2; ids.has(name); suffix++) name = prefix + ' ' + suffix;
  const actionId = createId(), eventId = createId();
  const tiers: { tier: Tier; ids: string[]; shift: number }[] = [];
  if (safeAncestors.length >= 1) tiers.push({ tier: 'forearm', ids: safeAncestors.slice(0, 1), shift: 0 });
  if (safeAncestors.length >= 2) tiers.push({ tier: 'arm', ids: safeAncestors.slice(0, 2), shift: 0 });
  if (safeAncestors.length >= 3) tiers.push({ tier: 'shoulder', ids: safeAncestors.slice(0, 3), shift: 0 });
  if (canShift) for (const portion of [.25, .5, 1]) tiers.push({ tier: 'body', ids: safeAncestors, shift: input.maxBodyShift! * portion });
  for (const candidate of tiers) {
    const movable = new Set(candidate.ids);
    const rotations = new Map(candidate.ids.map(id => [id, [] as number[]]));
    const shifts: Point[] = [];
    let compatible = true;
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i]!, target = desired[i]!;
      const base = new Map([...sample.poses].map(([id, pose]) => [id, pose.values]));
      const localTarget = point(sample.inverse, target);
      const hand = sample.poses.get(handBoneId)!.world;
      if (candidate.shift && i > 0 && i < samples.length - 1) {
        const dx = localTarget.x - hand.tx, dy = localTarget.y - hand.ty;
        const factor = Math.min(1, candidate.shift / Math.max(1e-6, Math.hypot(dx, dy)));
        const pose = base.get(root.id)!;
        base.set(root.id, { ...pose, offsetX: pose.offsetX + dx * factor, offsetY: pose.offsetY + dy * factor });
      }
      let values = base;
      if (distance(sample.handWorld, target) > TOLERANCE) {
        if (candidate.ids.length === 1) {
          const id = candidate.ids[0]!, pivot = sample.poses.get(id)!.world;
          const from = { x: pivot.tx, y: pivot.ty };
          const pose = base.get(id)!, bone = tree.byId.get(id)!;
          const delta = angleDelta(angle(from, localTarget) - angle(from, { x: hand.tx, y: hand.ty }));
          const rotationDeg = pose.rotationDeg + delta;
          if (rotationDeg < (bone.minDeg ?? -180) || rotationDeg > (bone.maxDeg ?? 180)) { compatible = false; break; }
          base.set(id, { ...pose, rotationDeg });
        } else {
          const solved = applyCharacterEndEffectorLocks({ character: rig, baseBoneValues: base, localToStage: sample.matrix,
            protectedPartIds: protectedParts, frozenBoneIds: new Set(tree.bones.filter(bone => !movable.has(bone.id)).map(bone => bone.id)),
            locks: [{ id: actionId, boneId: handBoneId, space: 'stage', target }] });
          values = new Map(solved.values);
        }
      }
      const leaf = evaluateCharacterBonePoseFromValues(rig, values).get(handBoneId)?.world;
      if (!leaf || distance(point(sample.matrix, { x: leaf.tx, y: leaf.ty }), target) > TOLERANCE) { compatible = false; break; }
      for (const id of candidate.ids) rotations.get(id)!.push(values.get(id)!.rotationDeg);
      const rootPose = values.get(root.id)!;
      shifts.push({ x: rootPose.offsetX, y: rootPose.offsetY });
    }
    if (!compatible) continue;
    const keys = (values: number[]) => values.map((value, i) => ({ timeMs: frameTimeMs(i), value, interpolationToNext: 'linear' as const }));
    const reachAction = LayeredCharacterActionSchema.parse({ id: actionId, name, kind: 'layered', originActionId: originId,
      instanceScope: { layerId }, tracks: [], boneTracks: [
        ...candidate.ids.map(boneId => ({ boneId, property: 'transform.rotationDeg', keys: keys(rotations.get(boneId)!) })),
        ...(candidate.shift ? [{ boneId: root.id, property: 'transform.offsetX', keys: keys(shifts.map(p => p.x)) },
          { boneId: root.id, property: 'transform.offsetY', keys: keys(shifts.map(p => p.y)) }] : []),
      ] });
    let next = ProjectSchema.parse({ ...saved, characters: saved.characters.map(row => row.id === actor.id
      ? { ...actor, actions: [...(actor.actions ?? []), reachAction] } : row) });
    next = upsertCharacterActionEvent(next, shotId, layerId, { actionId, startMs: start, endMs: end,
      blend: { priority: 1000, blendMode: 'override' } }, () => eventId);
    const revisedShot = next.shots.find(row => row.id === shotId)!;
    const preparedNext = prepareShot(next, revisedShot);
    // Prove contact on the actual mixed animation, retaining all previously
    // satisfied locks (and never claiming a foot/seat support that was unknown).
    const proof = samples.every((sample, i) => {
      const evaluated = projectShotDialogueVisual(next, revisedShot, evaluatePreparedShotAtTime(preparedNext, sample.at));
      const performer = evaluated.layers.find(row => row.id === layerId);
      const prop = evaluated.layers.find(row => row.id === targetLayerId);
      if (!usable(performer) || !usable(prop) || sample.satisfied.some(lock => !performer.characterBonePose?.some(bone => bone.boneId === lock.boneId) ||
        performer.endEffectorResiduals?.some(r => r.lockId === lock.id))) return false;
      if (palmPartId && sample.frame > approachFrame && sample.frame < recoveryFrame &&
        !hasVisibleMappedPalm(next, revisedShot, performer, palmPartId, sample.at)) return false;
      // A grip already carried by this arm or parented below it must not
      // become a moving target merely because the reach changed its driver.
      if (distance(point(evaluatedLayerWorldMatrix(prop), gripLocal), point(sample.propMatrix, gripLocal)) > TOLERANCE) return false;
      const poses = new Map(performer.characterBonePose?.map(row => [row.boneId, row]));
      const leaf = poses.get(handBoneId)?.world;
      if (!leaf || distance(point(characterEndEffectorLayerStageMatrix(performer, fixedCenter), { x: leaf.tx, y: leaf.ty }), desired[i]!) > TOLERANCE) return false;
      if (candidate.shift && sample.feet.some(lock => !poses.has(lock.boneId))) return false;
      // Protect explicit hand-edited local poses as well as all unrelated
      // bones; body shift can only alter the root and proved support chains.
      const allowed = new Set(candidate.ids);
      if (candidate.shift) {
        allowed.add(root.id);
        for (const foot of sample.feet) {
          const chain = resolveCharacterEndEffectorLockChain(rig, foot);
          if (chain.ok) chain.chain.movableBoneIds.forEach(id => allowed.add(id));
          allowed.add(foot.boneId);
        }
      }
      return [...sample.poses].every(([id, original]) => {
        const current = poses.get(id);
        if (!current) return false;
        if (allowed.has(id) && !manual.has(id)) return true;
        return Object.entries(original.values).every(([key, value]) => Math.abs(value - current.values[key as keyof typeof current.values]) < 1e-5);
      });
    });
    if (proof) return { status: 'planned' as const, tier: candidate.tier, support, project: next, contactFrame,
      changedBones: [...candidate.ids, ...(candidate.shift ? [root.id] : [])], eventId };
  }
  return fallback;
}
