import { inspectPreviewAudioAsset, isAudioClipActiveAtTime } from '../audio-contract';
import { resolveCharacterEndEffectorLockChain } from '../character-end-effector-lock';
import { contactHandBones } from '../character-semantic-slots';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { canInsertLayerRootMotion } from '../layer-animation';
import { resolveCharacterArmChains } from '../models/character';
import { assertShotEditable } from '../models/shotFinal';
import type { Layer, Project, Shot } from '../models';
import { resolveActiveSkinIdAtTime, resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { createPresetEvents, propertyOfType } from '../actions/createPresetEvents';
import { applyPresetEvents } from '../actions/applyPresetEvents';
import { validatePresetApplication } from '../validators/timelineEventValidator';
import { hasVisibleMappedPalm } from './prop-contact-visuals';
export type ActorPerformanceInput = { timeMs: number; localPoint?: { x: number; y: number };
  grip?: { propLayerId: string; handBoneId: string; markId?: string } };
type Query = ActorPerformanceInput & { includeRehearsalPlan?: boolean };

/** A read-only preflight on one formal Character Layer. A structural fit
 * never certifies reach, contact, pixels, or the availability of a take. */
export function inspectActorPerformance(project: Project, shot: Shot, actor: Layer, input: Query,
  projection?: { poses: ReturnType<typeof evaluateShotAtTime>['layers']; deferPlan: boolean }) {
  if (actor.source.kind !== 'character') return;
  const characterId = actor.source.characterId;
  const definition = project.characters.find(item => item.id === characterId);
  const activeSkin = resolveActiveSkinIdAtTime(definition, actor, shot.timelineEvents, input.timeMs);
  const effective = resolveLayerCharacter(project, actor, activeSkin);
  if (!effective) return;
  const rig = effective.mode === 'adaptive-parts' ? effective : undefined;
  const hands = rig ? contactHandBones(rig).map(bone => {
    const chain = resolveCharacterEndEffectorLockChain(rig, { boneId: bone.id });
    return { boneId: bone.id, partId: bone.partId, slot: bone.semanticSlot, chain: chain.ok ? 'structurally-solvable' : 'incomplete' };
  }) : [];
  const boneCount = rig?.bones?.length ?? 0;
  const declaredPartArmChainCount = rig ? resolveCharacterArmChains(rig).length : 0;
  const block = actor.locked ? 'locked-layer' : shotEditBlock(project, shot.id);
  const poses = projection?.poses ?? evaluateShotAtTime(shot, input.timeMs, project).layers;
  const parent = resolveLayerParentBindingAtTime(actor, input.timeMs);
  const controller = shot.layers.find(layer => layer.id === parent.parentLayerId && layer.source.kind === 'control');
  const target = controller ?? actor;
  const supportsRootKeys = canInsertLayerRootMotion(shot, target);
  const shared = !!controller && shot.layers.some(other => other.id !== actor.id &&
    resolveLayerParentBindingAtTime(other, input.timeMs).parentLayerId === controller.id);
  const world = (id: string) => {
    const pose = poses.find(layer => layer.id === id);
    if (pose && !pose.parentSpaceUnavailable && !pose.parentAttachmentFallback && pose.effectiveCameraSpace !== 'screen') {
      return evaluatedLayerWorldMatrix(pose);
    }
  };
  const pivot = world(target.id);
  const matrix = world(actor.id);
  const { localPoint } = input;
  const grip = input.grip ? checkGrip(project, shot, actor, poses, input.grip, hands, input.timeMs, block) : undefined;
  const localSupplement = definition?.mode === 'adaptive-parts' && !block && !shot.sharedSceneLink && !actor.characterAppearance?.rig &&
    effective.mode === 'adaptive-parts' && !definition.borrowedRig;
  const restoreRig = definition?.mode === 'adaptive-parts' && Boolean(actor.characterAppearance?.rig || actor.characterAppearance?.rigless);
  const contactReason = block ?? grip?.reasons[0] ?? (!hands.length ? 'hand-not-mapped' :
    hands.every(hand => hand.chain === 'incomplete') ? 'hand-chain-incomplete' : null);
  return {
    shotId: shot.id, layerId: actor.id, characterId: effective.id, timeDomain: 'shot-local', timeMs: input.timeMs,
    authoredMode: definition?.mode ?? effective.mode, effectiveMode: effective.mode,
    motionTarget: { layerId: target.id, name: target.name, source: target.source.kind, locked: target.locked, shared,
      supportsRootKeys, needsController: !controller && !supportsRootKeys,
      animated: target.shotMotion?.tracks.some(track => track.keys.length > 0) ?? false,
      stagePivot: pivot ? { x: pivot.tx, y: pivot.ty } : null },
    ...(localPoint && { stagePoint: matrix ? {
      x: matrix.tx + matrix.a * localPoint.x + matrix.c * localPoint.y,
      y: matrix.ty + matrix.b * localPoint.x + matrix.d * localPoint.y,
    } : null }),
    structure: { partCount: rig?.parts.length ?? 0, boneCount, declaredPartArmChainCount, hands },
    entrance: block ? { status: 'blocked', reason: block } : { status: 'preview-required', presetIds: ['enter-left', 'enter-right'] },
    materialFallback: {
      contact: contactReason ? 'blocked' : 'preview-required',
      reason: contactReason,
      next: block ? 'unlock-or-review-final' : effective.mode === 'single-image' ? 'whole-image-entrance' :
        localSupplement ? 'compatible-instance-supplement' : restoreRig ? 'restore-instance-rig' : 'check-material-and-grip',
    },
    rehearsalPlan: (projection?.deferPlan ?? !input.includeRehearsalPlan) ? { status: 'deferred' as const, next: 'actor-performance' } :
      entranceRehearsalPlan(project, shot, actor, input.timeMs, block),
    alternatives: {
      wholeImagePoses: definition?.mode === 'single-image' && effective.mode === 'single-image' ? effective.expressions.filter(row =>
        row.assetId && project.assets.some(asset => asset.id === row.assetId && asset.kind === 'image')).map(row => ({ id: row.id, name: row.name })) : [],
      localSupplement, restoreRig,
    },
    ...(grip ? { grip } : {}),
  };
}

/** The bounded entrance recipe uses the same native operation as GUI/Agent.
 * Keep independent candidates on the same original, not two ordered edits.
 * No visual/contact or story inference is implied by a legal event. */
function entranceRehearsalPlan(project: Project, shot: Shot, actor: Layer, timeMs: number, block?: string) {
  const reject = (reason: string) => ({ status: 'blocked' as const, reason, variants: [] });
  if (block) return reject(block);
  const durationMs = Math.min(800, shot.durationMs - timeMs);
  if (!Number.isInteger(timeMs) || timeMs < 0 || durationMs < Math.ceil(2000 / project.fps)) return reject('insufficient-playable-time');
  // A preset may hold its last value beyond the interval. Never overwrite or
  // mask a prior manual position, linked child, or parent-space relationship.
  if (shot.sharedSceneLink || actor.parentLayerId || actor.parentKeys?.length || actor.endEffectorLocks?.length ||
      actor.contactPasses?.length || actor.doorGrip || actor.maskTargets?.length || actor.proceduralMotion?.length ||
      shot.effectCues?.some(cue => cue.sourceLayerId === actor.id || cue.anchorLayerId === actor.id || cue.layerIds.includes(actor.id)) ||
      shot.layers.some(layer => layer.parentLayerId === actor.id || layer.parentKeys?.some(key => key.parentLayerId === actor.id)) ||
      actor.shotMotion?.tracks.some(track => track.target.kind === 'layer' && track.keys.length > 0) ||
      shot.timelineEvents.some(event => event.layerId === actor.id && propertyOfType(event.type) === 'position')) {
    return reject('preserve-authored-motion-or-dependency');
  }
  const variants = [];
  for (const [presetId, label] of [['enter-left', '左侧入场'], ['enter-right', '右侧入场']] as const) {
    const parameters = { startMs: timeMs, durationMs };
    try {
      const events = createPresetEvents(project, shot.id, actor.id, presetId, parameters);
      if (!validatePresetApplication(project, shot.id, actor.id, events).ok) return reject('native-preset-unavailable');
      const candidate = applyPresetEvents(project, shot.id, events);
      const candidateShot = candidate.shots.find(row => row.id === shot.id)!;
      const poses = [timeMs, timeMs + Math.floor(durationMs / 2), timeMs + durationMs - 1].map(at =>
        evaluateShotAtTime(candidateShot, at, candidate).layers.find(row => row.id === actor.id));
      if (poses.some(pose => !pose?.visible || pose.opacity <= 0.01 || pose.parentSpaceUnavailable || pose.parentAttachmentFallback)) {
        return reject('actor-appearance-unavailable');
      }
      const samples = poses.map((pose, index) => ({
        timeMs: [timeMs, timeMs + Math.floor(durationMs / 2), timeMs + durationMs - 1][index]!,
        x: pose!.x, y: pose!.y,
      }));
      if (presetId === 'enter-left' ? samples[0]!.x >= samples[2]!.x : samples[0]!.x <= samples[2]!.x) return reject('native-motion-not-observable');
      variants.push({ label, operations: [{ name: 'preset.apply' as const, shotId: shot.id, layerId: actor.id, presetId, parameters }], samples });
    } catch { return reject('native-preset-unavailable'); }
  }
  return {
    status: 'preview-required' as const, shotIds: [shot.id],
    goal: '保留原对白和素材，仅比较同一出场的两个入场方向',
    variants,
    observation: { timeDomain: 'shot-local', startMs: timeMs, endMs: timeMs + durationMs,
      required: 'actual-preview', dialogueIds: shot.dialogues.map(line => line.id) },
  };
}

function shotEditBlock(project: Project, shotId: string) {
  try { assertShotEditable(project, shotId); } catch { return 'finalized-shot'; }
}

function checkGrip(project: Project, shot: Shot, actor: Layer, at: ReturnType<typeof evaluateShotAtTime>['layers'], grip: NonNullable<Query['grip']>,
  hands: readonly { boneId: string; partId?: string; chain: string }[], timeMs: number, actorBlock?: string) {
  const prop = shot.layers.find(layer => layer.id === grip.propLayerId);
  const source = prop?.source;
  const hand = hands.find(item => item.boneId === grip.handBoneId);
  const mark = prop?.contactMarks?.find(item => item.id === grip.markId && item.kind === 'grip');
  const reasons: string[] = [];
  if (actorBlock) reasons.push(actorBlock);
  if (!hand) reasons.push('hand-not-mapped');
  else if (hand.chain === 'incomplete') reasons.push('hand-chain-incomplete');
  if (!prop || prop.locked || shot.backgroundLayerId === prop.id || source?.kind !== 'asset' ||
      !project.assets.some(asset => asset.id === source.assetId && asset.kind === 'image')) {
    reasons.push('prop-not-supported');
  } else if (!mark) {
    reasons.push('grip-mark-required');
  }
  if (reasons.length === 0) {
    const usableWorldPose = (id: string) => {
      const pose = at.find(row => row.id === id);
      return pose?.visible && pose.opacity > 0.01 && !pose.control && !pose.parentSpaceUnavailable &&
        !pose.parentAttachmentFallback && pose.effectiveCameraSpace !== 'screen' ? pose : undefined;
    };
    const performer = usableWorldPose(actor.id), target = usableWorldPose(grip.propLayerId);
    if (!performer?.characterBonePose?.some(item => item.boneId === grip.handBoneId)) reasons.push('hand-pose-unavailable');
    else if (hand?.partId && !hasVisibleMappedPalm(project, shot, performer, hand.partId, timeMs)) reasons.push('hand-part-not-visible');
    if (!target) reasons.push('prop-pose-unavailable');
    else if (performer && Math.abs((performer.effectiveDepth ?? 0) - (target.effectiveDepth ?? 0)) > 1e-6) reasons.push('different-depth');
  }
  return { ...grip, status: reasons.length ? 'blocked' : 'preview-required', reasons, contactVerified: false };
}

/** Exact authored object addresses; same names are never an identity. The
 * shared result is structural advice, not an authorization to change data. */
export type CapabilitySubject = { kind: 'layer'; layerId: string } | { kind: 'camera' } |
  { kind: 'audio'; clipId: string } | { kind: 'selection'; layerIds: string[] };

export function inspectInstanceCapabilities(project: Project, shot: Shot, timeMs: number, subject: CapabilitySubject) {
  const common = { shotId: shot.id, timeMs, timeDomain: 'shot-local' as const };
  const shotBlock = shotEditBlock(project, shot.id);
  if (subject.kind === 'camera') {
    return { ...common, subject, status: shotBlock ? 'blocked' : 'preview-required', reason: shotBlock ?? null,
      mode: shot.camera?.mode ?? 'static', keyCount: shot.camera?.keys.length ?? 0,
      next: 'camera-preset-plan', preservesAuthoredKeys: 'review-required' };
  }
  if (subject.kind === 'audio') {
    const clip = shot.audioClips.find(row => row.id === subject.clipId);
    if (!clip) return;
    const source = inspectPreviewAudioAsset(project.assets.find(row => row.id === clip.assetId));
    const active = isAudioClipActiveAtTime(clip, timeMs);
    const reason = shotBlock ?? (!source.ok ? source.reason : clip.muted ? 'audio-muted' :
      clip.volume === 0 ? 'audio-zero-volume' : !active ? 'audio-outside-range' : null);
    return { ...common, subject, status: reason ? 'blocked' : 'preview-required', reason, assetId: clip.assetId,
      role: clip.role, active,
      next: shotBlock ? 'review-final' : !source.ok ? 'check-authorized-audio-source' : clip.muted ? 'review-clip-mute' :
        clip.volume === 0 ? 'review-clip-volume' : !active ? 'seek-clip-range' : 'audition-native-clip',
      bytesVerified: false };
  }
  const ids = subject.kind === 'layer' ? [subject.layerId] : subject.layerIds;
  if (new Set(ids).size !== ids.length) return;
  const layers = ids.map(id => shot.layers.find(layer => layer.id === id));
  if (layers.some(row => !row)) return;
  const shared = layers.some(row => row?.source.kind === 'character') ?
    { poses: evaluateShotAtTime(shot, timeMs, project).layers, deferPlan: subject.kind === 'selection' } : undefined;
  const results = layers.map(layer => {
    const row = layer!;
    const reason = shotBlock ?? (row.locked ? 'locked-layer' : shot.backgroundLayerId === row.id ? 'background-layer' : null);
    const actor = row.source.kind === 'character' ? inspectActorPerformance(project, shot, row, { timeMs }, shared) : undefined;
    const image = row.source.kind === 'asset' && project.assets.some(asset => asset.id === (row.source.kind === 'asset' && row.source.assetId) && asset.kind === 'image');
    const gripMarks = image ? row.contactMarks?.filter(mark => mark.kind === 'grip').map(mark => ({ ...mark })) ?? [] : [];
    return { layerId: row.id, name: row.name, source: row.source.kind, status: reason ? 'blocked' : 'preview-required', reason,
      next: actor ? 'actor-performance' : image && gripMarks.length ? 'preview-marked-contact' : 'inspect-native-layer',
      ...(actor && { actor }), ...(image && { gripMarks, contactVerified: false }) };
  });
  return { ...common, subject, results };
}
