import { resolveCharacterEndEffectorLockChain } from '../../domain/character-end-effector-lock';
import { contactHandBones } from '../../domain/character-semantic-slots';
import { evaluateShotAtTime } from '../../domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../../domain/layer-parent-space';
import { canInsertLayerRootMotion } from '../../domain/layer-animation';
import { resolveCharacterArmChains } from '../../domain/models/character';
import { assertShotEditable } from '../../domain/models/shotFinal';
import type { Layer, Project, Shot } from '../../domain/models';
import { resolveActiveSkinIdAtTime, resolveLayerCharacter } from '../../domain/selectors/layerCharacterAppearance';
import type { DesktopAutomationRendererRequest } from '../../shared/desktop-automation-api';

type Query = Extract<Extract<DesktopAutomationRendererRequest['command'], { name: 'query' }>['target'], { kind: 'actor-performance' }>;

/** A read-only preflight on one formal Character Layer. A structural fit
 * never certifies reach, contact, pixels, or the availability of a take. */
export function inspectDesktopActorPerformance(project: Project, shot: Shot, actor: Layer, input: Query) {
  if (actor.source.kind !== 'character') return;
  const characterId = actor.source.characterId;
  const definition = project.characters.find(item => item.id === characterId);
  const activeSkin = resolveActiveSkinIdAtTime(definition, actor, shot.timelineEvents, input.timeMs);
  const effective = resolveLayerCharacter(project, actor, activeSkin);
  if (!effective) return;
  const rig = effective.mode === 'adaptive-parts' ? effective : undefined;
  const hands = rig ? contactHandBones(rig).map(bone => {
    const chain = resolveCharacterEndEffectorLockChain(rig, { boneId: bone.id });
    return { boneId: bone.id, slot: bone.semanticSlot, chain: chain.ok ? 'structurally-solvable' : 'incomplete' };
  }) : [];
  const boneCount = rig?.bones?.length ?? 0;
  const declaredPartArmChainCount = rig ? resolveCharacterArmChains(rig).length : 0;
  const block = actor.locked ? 'locked-layer' : shotEditBlock(project, shot.id);
  const poses = evaluateShotAtTime(shot, input.timeMs, project).layers;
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
    ...(input.grip ? { grip: checkGrip(project, shot, actor, poses, input.grip, hands, block) } : {}),
  };
}

function shotEditBlock(project: Project, shotId: string) {
  try { assertShotEditable(project, shotId); } catch { return 'finalized-shot'; }
}

function checkGrip(project: Project, shot: Shot, actor: Layer, at: ReturnType<typeof evaluateShotAtTime>['layers'], grip: NonNullable<Query['grip']>,
  hands: readonly { boneId: string; chain: string }[], actorBlock?: string) {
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
    if (!usableWorldPose(actor.id)?.characterBonePose?.some(item => item.boneId === grip.handBoneId)) reasons.push('hand-pose-unavailable');
    if (!usableWorldPose(grip.propLayerId)) reasons.push('prop-pose-unavailable');
  }
  return { ...grip, status: reasons.length ? 'blocked' : 'preview-required', reasons, contactVerified: false };
}
