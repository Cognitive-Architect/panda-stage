import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { invertAffineMatrix, multiplyAffineMatrices, type AffineMatrix2D } from '../../shared/affine-matrix';
import { characterBoneProtectedPartIds, resolveCharacterBoneTree } from '../character-bone-pose';
import {
  applyCharacterEndEffectorLocks, characterEndEffectorLayerStageMatrix, CHARACTER_END_EFFECTOR_LOCK_TOLERANCE,
  evaluateCharacterBonePoseFromValues, resolveCharacterEndEffectorLockChain,
} from '../character-end-effector-lock';
import { createCharacterPartAnimationClip, resolveCharacterActionForLayer } from '../character-part-animation';
import { evaluatePreparedShotAtTime, type EvaluatedLayer } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, layerPoseMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { LayeredCharacterActionSchema, type AdaptivePartsCharacter } from '../models/character';
import { DoorGripInputSchema, type DoorGripInput } from '../models/doorGrip';
import type { Layer, LayerParentKey } from '../models/layer';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import { prepareShot } from '../prepared-shot';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { projectShotDialogueVisual } from '../selectors/temporalRender';
import { frameTimeMs, lastValidFrameTime } from '../timeline/frame-grid';
import { scanCharacterActionReferences } from '../validators/referenceScanner';
import { upsertCharacterActionEvent } from './CharacterActionEventService';
import { followEffectCues, setEffectMarker } from './EffectCueService';
import { pointThroughContactMatrix as point, projectPointOnContactLine } from './LayerContactMarkService';
import { recordLocalOverrideOnLinkedShot } from './SharedSceneService';

type Point = { x: number; y: number };
const IDENTITY: AffineMatrix2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const shortest = (radians: number) => Math.atan2(Math.sin(radians), Math.cos(radians));
const ease = (t: number) => t * t * (3 - 2 * t);
const digest = (value: unknown) => bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(value))));
const tolerance = CHARACTER_END_EFFECTOR_LOCK_TOLERANCE;

class DoorGripLimit extends Error {
  constructor(readonly frame: number, message: string) { super(message); }
}

/** Select only unambiguous formal hand leaves; no generic limb/prop is a hand. */
export function doorGripHands(rig: AdaptivePartsCharacter) {
  const bones = rig.bones ?? [];
  const parents = new Set(bones.map(row => row.parentBoneId));
  return (['hand.L', 'hand.R'] as const).flatMap(slot => {
    const leaves = bones.filter(row => !parents.has(row.id) && row.semanticSlot === slot);
    return leaves.length === 1 ? leaves : [];
  });
}

function around(hinge: Point, radians: number): AffineMatrix2D {
  const a = Math.cos(radians), b = Math.sin(radians);
  return { a, b, c: -b, d: a, tx: hinge.x - a * hinge.x + b * hinge.y, ty: hinge.y - b * hinge.x - a * hinge.y };
}

function usable(node: EvaluatedLayer | undefined): node is EvaluatedLayer {
  return !!node?.visible && node.opacity > 0.01 && !node.control && !node.parentSpaceUnavailable &&
    !node.parentAttachmentFallback && node.effectiveCameraSpace !== 'screen';
}

const cleanGrip = (layer: Layer): Layer => {
  const { doorGrip, ...rest } = layer;
  void doorGrip;
  return rest;
};

function patchShot(project: Project, shot: Shot, layers: Shot['layers'], timelineEvents = shot.timelineEvents): Project {
  return { ...project, shots: project.shots.map(row => row.id === shot.id ? { ...shot, layers, timelineEvents } : row) };
}

/** Keep the source curve untouched, even when replanning an already confirmed release. */
function withoutPreviousGrip(project: Project, shot: Shot, door: Layer, time: (frame: number) => number) {
  const receipt = door.doorGrip;
  if (!receipt) return { project, retainAction: false };
  const performer = shot.layers.find(row => row.id === receipt.actorLayerId);
  const actorId = performer?.source.kind === 'character' ? performer.source.characterId : undefined;
  const actor = project.characters.find(row => row.id === actorId);
  const action = actor?.mode === 'adaptive-parts' ? actor.actions?.find(row => row.id === receipt.actionId) : undefined;
  const event = shot.timelineEvents.find(row => row.id === receipt.eventId);
  const releaseMarker = shot.timelineMarkers?.find(row => row.id === receipt.releaseMarkerId);
  const start = time(receipt.gripFrame), end = time(receipt.recoveryFrame);
  const owns = (key: LayerParentKey) => key.timeMs >= start &&
    (key.timeMs < end || (receipt.restoreKeyAdded && key.timeMs === end));
  const keys = (door.parentKeys ?? []).filter(owns);
  if (!(receipt.gripFrame < receipt.handoffFrame && receipt.handoffFrame < receipt.releaseFrame &&
    receipt.releaseFrame < receipt.recoveryFrame) || receipt.recoveryFrame - receipt.gripFrame > 96) {
    throw new Error('已保存的交接阶段不成立；保留现有键。');
  }
  const expectedTimes = Array.from({ length: receipt.recoveryFrame - receipt.gripFrame + (receipt.restoreKeyAdded ? 1 : 0) },
    (_, index) => time(receipt.gripFrame + index));
  if (!performer || performer.locked || !actor || actor.mode !== 'adaptive-parts' || !action || !('kind' in action) ||
    action.instanceScope?.layerId !== performer.id || !action.originActionId || receipt.eventId === receipt.sourceEventId ||
    event?.type !== 'character-action' || event.layerId !== performer.id || event.actionId !== action.id ||
    event.startMs !== start || event.endMs !== end || keys.length !== expectedTimes.length ||
    keys.some((key, index) => key.timeMs !== expectedTimes[index]) ||
    !releaseMarker || releaseMarker.timeMs !== time(receipt.releaseFrame) ||
    digest({ action, event, keys }) !== receipt.generatedDigest) {
    throw new Error('生成的门手键已被手修、复用或锁定。保留现有键，不自动覆盖。');
  }
  const liveReference = `shots[${project.shots.indexOf(shot)}].timelineEvents[${shot.timelineEvents.indexOf(event)}].actionId`;
  const sharedByIdenticalTake = project.shotTakes?.some(set => set.shotId === shot.id &&
    set.takes.some(take => take.id !== set.activeId && !take.overrides.length));
  const retainAction = !!sharedByIdenticalTake || scanCharacterActionReferences(project, actor.id, action.id)
    .some(reference => reference.path !== liveReference);
  const remaining = door.parentKeys!.filter(key => !owns(key));
  return { retainAction, project: {
    ...patchShot(project, shot, shot.layers.map(row => row.id === door.id
      ? { ...cleanGrip(door), parentKeys: remaining.length ? remaining : undefined } : row),
    shot.timelineEvents.filter(row => row.id !== event.id)),
    characters: retainAction ? project.characters : project.characters.map(row => row.id === actor.id
      ? { ...actor, actions: actor.actions!.filter(candidate => candidate.id !== action.id) } : row),
  } };
}

/** Bake a short contact pass into the same parent and private Bone keys the editor already edits. */
export function planDoorGrip(saved: Project, raw: DoorGripInput, createId = () => crypto.randomUUID()) {
  const input = DoorGripInputSchema.parse(raw);
  const { shotId, doorLayerId, actorLayerId, handBoneId, sourceEventId,
    gripFrame, handoffFrame, releaseFrame, recoveryFrame } = input;
  const initialShot = saved.shots.find(row => row.id === shotId);
  const initialDoor = initialShot?.layers.find(row => row.id === doorLayerId);
  const time = (frame: number) => frameTimeMs(frame, saved.fps);
  if (!initialShot || !initialDoor || initialDoor.locked || initialDoor.source.kind === 'control' ||
      doorLayerId === actorLayerId || initialShot.backgroundLayerId === doorLayerId) throw new Error('请选择一个独立、可编辑的门图层。');
  if (!(gripFrame < handoffFrame && handoffFrame < releaseFrame && releaseFrame < recoveryFrame) ||
      recoveryFrame - gripFrame > 96 || time(recoveryFrame) > lastValidFrameTime(initialShot.durationMs, saved.fps)) {
    throw new Error('请按顺序指定握住、交接、松手、回原帧；选段最多 96 帧。');
  }
  const { project, retainAction } = withoutPreviousGrip(saved, initialShot, initialDoor, time);
  const shot = project.shots.find(row => row.id === shotId)!;
  const door = shot.layers.find(row => row.id === doorLayerId)!;
  const performer = shot.layers.find(row => row.id === actorLayerId);
  const actorId = performer?.source.kind === 'character' ? performer.source.characterId : undefined;
  const actor = project.characters.find(row => row.id === actorId);
  if (!performer || performer.locked || actor?.mode !== 'adaptive-parts' || activeRiglessAppearance(actor, performer)) {
    throw new Error('请选择可编辑的分件角色和手部末端骨骼。');
  }
  const hinge = door.contactMarks?.find(row => row.kind === 'hinge' && row.id === input.hingeMarkId);
  const grip = door.contactMarks?.find(row => row.kind === 'grip' && row.id === input.gripMarkId);
  if (!hinge || !grip) throw new Error('请先在门上标出命名的门轴和握点。');
  const pivot = hinge.end ? { x: (hinge.start.x + hinge.end.x) / 2, y: (hinge.start.y + hinge.end.y) / 2 } : hinge.start;
  const startMs = time(gripFrame), endMs = time(recoveryFrame);
  if (door.parentKeys?.some(key => key.timeMs >= startMs && key.timeMs < endMs)) {
    throw new Error('门在该段已有交接键。请另留候选或选不重叠的区段。');
  }
  const rig = resolveEffectiveRig(actor, performer);
  const source = shot.timelineEvents.find(row => row.id === sourceEventId);
  const original = source?.type === 'character-action' && source.layerId === actorLayerId &&
    source.startMs <= startMs && source.endMs >= endMs && resolveCharacterActionForLayer(rig, source.actionId, actorLayerId);
  const originId = original && 'kind' in original ? original.originActionId ?? original.id : undefined;
  if (!originId || !(actor.actions ?? []).some(row => row.id === originId && 'kind' in row && !row.instanceScope)) {
    throw new Error('请选择覆盖这一段的可编辑原动作，手部修正将另存为实例私有键。');
  }
  if (!doorGripHands(rig).some(row => row.id === handBoneId)) {
    throw new Error('请选择已明确映射为左手或右手的独立末端骨；脚和道具不能用于门手交接。');
  }
  const tree = resolveCharacterBoneTree(rig), chain = resolveCharacterEndEffectorLockChain(rig, { boneId: handBoneId });
  const protectedPartIds = characterBoneProtectedPartIds(rig);
  if (!tree.ok || !chain.ok) throw new Error(chain.ok ? '骨骼树无效。' : chain.message);
  const mobility = new Set(chain.chain.movableBoneIds), handChain = new Set([...mobility, handBoneId]);
  if (tree.bones.some(bone => (handChain.has(bone.id) && bone.partId && protectedPartIds.has(bone.partId)) ||
    (bone.parentBoneId && mobility.has(bone.parentBoneId) && !handChain.has(bone.id)))) {
    throw new Error('这条手链会移动其他分支或保护区域，请选独立的手部末端。');
  }
  for (const lock of performer.endEffectorLocks ?? []) {
    if (lock.activeRange && (lock.activeRange.endMs <= startMs || lock.activeRange.startMs >= endMs)) continue;
    const other = resolveCharacterEndEffectorLockChain(rig, lock);
    if (lock.boneId === handBoneId || (other.ok && other.chain.movableBoneIds.some(id => mobility.has(id)))) {
      throw new Error('本段与现有手部锁定重叠；请选择另一只手或时间段。');
    }
  }
  if ((actor.actions?.length ?? 0) >= 64) throw new Error('角色动作已满，请先留出动作位置。');
  const center = createCharacterPartAnimationClip(project, shotId, actorLayerId).adaptiveBasis.fixedCharacterCenter;
  const frozenBoneIds = new Set(tree.bones.filter(row => !mobility.has(row.id)).map(row => row.id));
  const prepared = prepareShot(project, shot);
  const sample = (frame: number) => {
    const at = time(frame);
    const evaluated = projectShotDialogueVisual(project, shot, evaluatePreparedShotAtTime(prepared, at));
    const doorPose = evaluated.layers.find(row => row.id === doorLayerId);
    const handPose = evaluated.layers.find(row => row.id === actorLayerId);
    const hand = handPose?.characterBonePose?.find(row => row.boneId === handBoneId)?.world;
    if (!usable(doorPose) || !usable(handPose) || !hand || Math.abs((doorPose.effectiveDepth ?? 0) - (handPose.effectiveDepth ?? 0)) > 1e-6) {
      throw new DoorGripLimit(frame, '门和手需要可用、同深度的世界坐标。');
    }
    const parent = doorPose.parentSpace ?? IDENTITY;
    const invParent = invertAffineMatrix(parent);
    if (!invParent) throw new DoorGripLimit(frame, '门所在空间不可逆。');
    const local = layerPoseMatrix(doorPose);
    const actorWorld = characterEndEffectorLayerStageMatrix(handPose, center);
    const authoredHand = point(actorWorld, { x: hand.tx, y: hand.ty });
    return { at, doorPose, handPose, parent, invParent, local, actorWorld, authoredHand };
  };
  const fallback = '手够不到握点。试试缩短握持阶段、移动握点或调整本段手姿；未改原动作。';
  const bindingAt = (at: number): LayerParentKey => {
    const { key, parentLayerId, parentAttachment, parentSpaceOffset, cameraSpace } = resolveLayerParentBindingAtTime(door, at);
    return key ? { ...key, timeMs: at } : { timeMs: at, parentLayerId: parentLayerId ?? null,
      parentAttachment, parentSpaceOffset, cameraSpace };
  };
  try {
    const first = sample(gripFrame), handoff = sample(handoffFrame);
    const handoffGrip = grip.end ? (() => {
      const inverse = invertAffineMatrix(evaluatedLayerWorldMatrix(first.doorPose));
      if (!inverse) throw new DoorGripLimit(gripFrame, '握线所在空间不可逆。');
      // Pick once in material space, not independently every frame.
      return projectPointOnContactLine(point(inverse, first.authoredHand), grip.start, grip.end);
    })() : grip.start;
    if (!Number.isFinite(handoffGrip.x) || distance(pivot, handoffGrip) < 1) throw new DoorGripLimit(gripFrame, '门轴和握点太近。');
    const driveAngle = (s: ReturnType<typeof sample>) => {
      const pin = point(s.local, pivot), handle = point(s.local, handoffGrip), hand = point(s.invParent, s.authoredHand);
      return shortest(Math.atan2(hand.y - pin.y, hand.x - pin.x) - Math.atan2(handle.y - pin.y, handle.x - pin.x));
    };
    const correction = (s: ReturnType<typeof sample>, angle: number) => around(point(s.local, pivot), angle);
    const worldGrip = (s: ReturnType<typeof sample>, angle: number) =>
      point(multiplyAffineMatrices(s.parent, correction(s, angle)), point(s.local, handoffGrip));
    if (distance(worldGrip(first, 0), first.authoredHand) > tolerance) {
      throw new DoorGripLimit(gripFrame, '握住帧尚未贴合。先在此帧把手摆到握点，避免突然吸附。');
    }
    const handoffAngle = driveAngle(handoff), release = sample(releaseFrame);
    const releaseGrip = worldGrip(release, handoffAngle);
    const releaseDelta = { x: releaseGrip.x - release.authoredHand.x, y: releaseGrip.y - release.authoredHand.y };
    const keys: LayerParentKey[] = [];
    const tracks = new Map([...mobility].map(id => [id, [] as { timeMs: number; value: number; interpolationToNext: 'linear' }[]]));
    const expected: { frame: number; hand: Point; hinge: Point }[] = [];
    const actionId = retainAction ? createId() : initialDoor.doorGrip?.actionId ?? createId();
    const eventId = initialDoor.doorGrip?.eventId ?? createId();
    for (let frame = gripFrame; frame <= recoveryFrame; frame++) {
      const s = sample(frame);
      const free = frame >= releaseFrame;
      const retained = free ? 1 - ease((frame - releaseFrame) / (recoveryFrame - releaseFrame)) : 1;
      const angle = frame === gripFrame ? 0 : frame <= handoffFrame ? driveAngle(s) : handoffAngle * retained;
      const target = free ? { x: s.authoredHand.x + retained * releaseDelta.x, y: s.authoredHand.y + retained * releaseDelta.y }
        : worldGrip(s, angle);
      const base = new Map(s.handPose.characterBonePose!.map(row => [row.boneId, row.values]));
      const solved = frame === gripFrame || frame === recoveryFrame ? undefined : applyCharacterEndEffectorLocks({
        character: rig, baseBoneValues: base, localToStage: s.actorWorld, protectedPartIds, frozenBoneIds,
        locks: [{ id: actionId, boneId: handBoneId, space: 'stage', target }],
      });
      if (solved) {
        const achieved = evaluateCharacterBonePoseFromValues(rig, solved.values).get(handBoneId)?.world;
        if (!achieved || distance(point(s.actorWorld, { x: achieved.tx, y: achieved.ty }), target) > tolerance) {
          throw new DoorGripLimit(frame, fallback);
        }
      }
      for (const [id, values] of tracks) values.push({ timeMs: s.at - startMs,
        value: (solved?.values ?? base).get(id)!.rotationDeg, interpolationToNext: 'linear' });
      if (frame < recoveryFrame) {
        const originalKey = bindingAt(s.at);
        keys.push({ ...originalKey, parentSpaceOffset: multiplyAffineMatrices(originalKey.parentSpaceOffset ?? IDENTITY, correction(s, angle)),
          ...(s.doorPose.effectiveDepth !== undefined && { depthMode: 'preserve' as const, depth: s.doorPose.effectiveDepth }) });
        expected.push({ frame, hand: target, hinge: point(evaluatedLayerWorldMatrix(s.doorPose), pivot) });
      }
    }
    const restoreKeyAdded = !door.parentKeys?.some(key => key.timeMs === endMs);
    if (restoreKeyAdded) keys.push(bindingAt(endMs));
    const nextKeys = [...(door.parentKeys ?? []), ...keys].sort((a, b) => a.timeMs - b.timeMs);
    const names = new Set(actor.actions?.map(row => row.name));
    const prefix = '门手交接 · ' + door.name.slice(0, 24);
    let name = prefix;
    for (let n = 2; names.has(name); n++) name = prefix + ' ' + n;
    const action = LayeredCharacterActionSchema.parse({ id: actionId, name, kind: 'layered', originActionId: originId,
      instanceScope: { layerId: actorLayerId }, tracks: [],
      boneTracks: [...tracks].map(([boneId, keys]) => ({ boneId, property: 'transform.rotationDeg', keys })) });
    // Keep the old event identity present during schema normalization, so
    // an existing cue cannot be silently detached while its action is restaged.
    const priorEvent = initialShot.timelineEvents.find(row => row.id === initialDoor.doorGrip?.eventId);
    const events = priorEvent?.type === 'character-action'
      ? [...shot.timelineEvents, { ...priorEvent, layerId: actorLayerId, actionId, startMs, endMs }] : shot.timelineEvents;
    let next = ProjectSchema.parse({ ...patchShot(project, shot, shot.layers.map(row => row.id === doorLayerId ? { ...door, parentKeys: nextKeys } : row), events),
      characters: project.characters.map(row => row.id === actor.id ? { ...actor, actions: [...(actor.actions ?? []), action] } : row) });
    next = upsertCharacterActionEvent(next, shotId, actorLayerId, { actionId, startMs, endMs,
      ...(priorEvent && { eventId }), blend: { priority: 1000, blendMode: 'override' } }, () => eventId);
    const priorMarker = initialShot.timelineMarkers?.find(row => row.id === initialDoor.doorGrip?.releaseMarkerId);
    const releaseMarker = setEffectMarker(next, shotId, { id: priorMarker?.id, name: priorMarker?.name ?? (door.name.slice(0, 100) + ' · 松手'),
      timeMs: time(releaseFrame) });
    next = followEffectCues(saved, releaseMarker.project);
    const checkShot = next.shots.find(row => row.id === shotId)!;
    const check = prepareShot(next, checkShot);
    for (const entry of expected) {
      const evaluated = projectShotDialogueVisual(next, checkShot, evaluatePreparedShotAtTime(check, time(entry.frame)));
      const door = evaluated.layers.find(row => row.id === doorLayerId);
      const actor = evaluated.layers.find(row => row.id === actorLayerId);
      const leaf = actor?.characterBonePose?.find(row => row.boneId === handBoneId)?.world;
      if (!usable(door) || !usable(actor) || !leaf ||
          distance(point(evaluatedLayerWorldMatrix(door), pivot), entry.hinge) > tolerance ||
          distance(point(characterEndEffectorLayerStageMatrix(actor, center), { x: leaf.tx, y: leaf.ty }), entry.hand) > tolerance ||
          (entry.frame < releaseFrame && distance(point(evaluatedLayerWorldMatrix(door), handoffGrip), entry.hand) > tolerance)) {
        throw new DoorGripLimit(entry.frame, '正式求值无法维持这一帧的门轴与手部接触；检查父级、姿势或区段内的其他约束。未改原版。');
      }
    }
    const event = checkShot.timelineEvents.find(row => row.id === eventId)!;
    const confirmedDoor = checkShot.layers.find(row => row.id === doorLayerId)!;
    const generatedKeys = confirmedDoor.parentKeys!.filter(row => row.timeMs >= startMs && (row.timeMs < endMs || restoreKeyAdded && row.timeMs === endMs));
    const { shotId: _shot, doorLayerId: _door, ...recipe } = input;
    void _shot; void _door;
    next = ProjectSchema.parse(patchShot(next, checkShot, checkShot.layers.map(row => row.id === doorLayerId ? { ...row,
      doorGrip: { ...recipe, actionId, eventId, releaseMarkerId: releaseMarker.marker.id, restoreKeyAdded, generatedDigest: digest({ action, event, keys: generatedKeys }) } } : row)));
    next = recordLocalOverrideOnLinkedShot(next, shotId, doorLayerId, ['hierarchy']);
    return { status: 'planned' as const, project: next, doorLayerId, actorLayerId, gripFrame, handoffFrame, releaseFrame, recoveryFrame, eventId, releaseMarkerId: releaseMarker.marker.id };
  } catch (cause) {
    if (!(cause instanceof DoorGripLimit)) throw cause;
    return { status: 'constraint' as const, frame: cause.frame, message: cause.message };
  }
}
