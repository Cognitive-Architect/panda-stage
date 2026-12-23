import { projectAffinePoint } from '../../shared/affine-matrix';
import { prepareShotCamera, resolveLayerCameraTransform } from '../shot-camera';
import { konvaTransformToMatrix } from './StagePickService';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import type { CharacterActionEvent, Project, Shot } from '../models';
import { resolveLayerCharacter } from '../selectors/layerCharacterAppearance';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { animatedContactPoints } from './AnimatedContactComparisonService';
import { TimelineEventBatchService } from './TimelineEventBatchService';

export type EnsemblePartnerReaction = {
  eventId: string;
  contact?: { offsetFrames: number; actorPartId: string; partnerPartId: string;
    actorX: number; actorY: number; partnerX: number; partnerY: number };
};

const characterEvent = (shot: Shot, id: string) =>
  shot.timelineEvents.find((row): row is CharacterActionEvent => row.id === id && row.type === 'character-action');

/** Compare exact native drawable marks at the authored contact frame, not inferred collision or emotion. */
function sample(project: Project, shot: Shot, actor: CharacterActionEvent, partner: CharacterActionEvent,
  contact: NonNullable<EnsemblePartnerReaction['contact']>) {
  const start = frameIndexForTimeMs(partner.startMs, project.fps);
  const frame = start + contact.offsetFrames;
  const timeMs = frameTimeMs(frame, project.fps);
  if (frameTimeMs(start, project.fps) !== partner.startMs || timeMs >= partner.endMs ||
    timeMs < actor.startMs || timeMs >= actor.endMs || timeMs >= shot.durationMs)
    throw Error('同伴接点须位于两段当前动作的共同有效帧。');
  const a = animatedContactPoints(project, shot, actor.layerId, timeMs).find(row => row.partId === contact.actorPartId);
  const b = animatedContactPoints(project, shot, partner.layerId, timeMs).find(row => row.partId === contact.partnerPartId);
  if (!a || !b) throw Error('同伴接点不可见或部件不匹配，请重新选点。');
  const actorPoint = a.point(contact.actorX, contact.actorY), partnerPoint = b.point(contact.partnerX, contact.partnerY);
  const gapPx = Math.hypot(actorPoint.x - partnerPoint.x, actorPoint.y - partnerPoint.y);
  if (!Number.isFinite(gapPx)) throw Error('同伴接点几何无效。');
  // Keep the existing stage-coordinate distance explicit. It is not a
  // camera-pixel distance, and coincidence on distinct planes is not contact.
  const pose = evaluateShotAtTime(shot, timeMs, project);
  const aLayer = pose.layers.find(row => row.id === actor.layerId)!;
  const bLayer = pose.layers.find(row => row.id === partner.layerId)!;
  const sameDepth = Math.abs((aLayer.effectiveDepth ?? 0) - (bLayer.effectiveDepth ?? 0)) <= 1e-6;
  // A legacy shot may use the live playback camera preference; do not guess it.
  const camera = shot.camera && prepareShotCamera(project, shot, 'static')(timeMs);
  const projected = shot.camera ? [
    resolveLayerCameraTransform(aLayer, camera, project.width, project.height),
    resolveLayerCameraTransform(bLayer, camera, project.width, project.height),
  ] : undefined;
  let screenGapPx: number | null = null;
  if (projected?.[0] && projected[1]) {
    const screenA = projectAffinePoint(konvaTransformToMatrix(projected[0]), actorPoint);
    const screenB = projectAffinePoint(konvaTransformToMatrix(projected[1]), partnerPoint);
    const distance = Math.hypot(screenA.x - screenB.x, screenA.y - screenB.y);
    if (Number.isFinite(distance)) screenGapPx = distance;
  }
  const identity = (id: string) => {
    const asset = project.assets.find(row => row.kind === 'image' && row.id === id);
    if (!asset) throw Error('接点画稿已不存在。');
    return { id, sha256: asset.sha256 ?? null };
  };
  return { frame, timeMs, actorPoint, partnerPoint, gapPx, gapSpace: 'stage' as const, sameDepth, screenGapPx,
    screenStatus: !shot.camera ? 'camera-unspecified' as const : screenGapPx === null ? 'unprojectable' as const : 'projected' as const, actorImage: identity(a.assetId), partnerImage: identity(b.assetId) };
}

export function planEnsemblePartnerReaction(base: Project, candidate: Project, shotId: string, actorId: string,
  input: EnsemblePartnerReaction, allowStageLocks = false) {
  const original = base.shots.find(row => row.id === shotId), shot = candidate.shots.find(row => row.id === shotId);
  if (!original || !shot) throw Error('同伴镜头已不存在。');
  const actor = characterEvent(original, actorId), partner = characterEvent(original, input.eventId);
  const nextActor = characterEvent(shot, actorId), nextPartner = characterEvent(shot, input.eventId);
  const actorLayer = original.layers.find(row => row.id === actor?.layerId);
  const partnerLayer = original.layers.find(row => row.id === partner?.layerId);
  const a = actorLayer && resolveLayerCharacter(base, actorLayer), b = partnerLayer && resolveLayerCharacter(base, partnerLayer);
  if (!actor || !partner || !nextActor || !nextPartner || !actorLayer || !partnerLayer ||
    actor.layerId === partner.layerId || !a || !b || a.mode !== 'adaptive-parts' || b.mode !== 'adaptive-parts' ||
    partner.referencePhase || partnerLayer.locked || partnerLayer.endEffectorLocks?.some(lock =>
      !allowStageLocks || lock.space !== 'stage' || (lock.weight ?? 1) !== 1) ||
    !b.actions?.some(action => action.id === partner.actionId && 'kind' in action && action.kind === 'layered') ||
    JSON.stringify(partner) !== JSON.stringify(nextPartner) ||
    original.effectCues?.some(row => row.driver.kind === 'event' && row.driver.id === partner.id || row.eventIds.includes(partner.id)) ||
    original.dialogueAnchors?.some(row => row.target.kind === 'event' && row.target.eventId === partner.id) ||
    original.layers.some(row => row.animationTimeLink?.eventId === partner.id || row.parkedRigActionLink?.eventId === partner.id))
    throw Error('请选择独立同伴的现有分件动作；已绑定声音、对白、支撑或其他动作不得重复移动。');

  const before = input.contact && sample(base, original, actor, partner, input.contact);
  const partnerSource = b.actions?.find(action => action.id === partner.actionId);
  if (!partnerSource || !('kind' in partnerSource) || partnerSource.kind !== 'layered' ||
    partnerSource.instanceScope && partnerSource.instanceScope.layerId !== partner.layerId ||
    partnerSource.tracks.some(track => !b.parts.some(part => part.partId === track.partId)) ||
    partnerSource.boneTracks?.some(track => !b.bones?.some(bone => bone.id === track.boneId)))
    throw Error('同伴动作的当前部件或关节未匹配。');
  const delta = nextActor.startMs - actor.startMs;
  const edit = { shotId, eventIds: [partner.id], edit: { action: 'shift' as const, deltaMs: delta }, boundaryMode: 'reject' as const };
  const batch = new TimelineEventBatchService();
  const planned = delta ? batch.plan(candidate, edit) : undefined;
  if (planned && (!planned.changedCount || planned.skipped.length || planned.effectiveDeltaMs !== delta))
    throw Error(planned.skipped[0]?.reason ?? '同伴动作不能准确移动。');
  const project = delta ? batch.apply(candidate, edit) : candidate;
  const resultShot = project.shots.find(row => row.id === shotId)!;
  const finalPartner = characterEvent(resultShot, partner.id);
  if (!finalPartner || finalPartner.startMs !== partner.startMs + delta || finalPartner.endMs !== partner.endMs + delta ||
    JSON.stringify(finalPartner) !== JSON.stringify({...partner, startMs:partner.startMs+delta,endMs:partner.endMs+delta}) ||
    JSON.stringify(resultShot.timelineEvents.filter(row => row.id !== partner.id)) !== JSON.stringify(shot.timelineEvents.filter(row => row.id !== partner.id)) ||
    JSON.stringify(resultShot.layers) !== JSON.stringify(shot.layers) || JSON.stringify(resultShot.audioClips) !== JSON.stringify(shot.audioClips) ||
    JSON.stringify(resultShot.dialogues) !== JSON.stringify(shot.dialogues) || JSON.stringify(resultShot.camera) !== JSON.stringify(shot.camera))
    throw Error('同伴试演扩大了选定动作的修改范围。');
  const after = input.contact && sample(project, resultShot, nextActor, finalPartner, input.contact);
  if (before && after && (JSON.stringify(before.actorImage) !== JSON.stringify(after.actorImage) ||
    JSON.stringify(before.partnerImage) !== JSON.stringify(after.partnerImage)))
    throw Error('新时点的接点画稿已变，原标点不适用于另一张图，请重新选点。');
  const evaluatedPose = (event: CharacterActionEvent, timeMs: number) => {
    const pose = evaluateShotAtTime(resultShot, timeMs, project).layers.find(row => row.id === event.layerId);
    if (!pose?.visible || pose.parentSpaceUnavailable || pose.layeredCharacterAction?.action.id !== event.actionId)
      throw Error('当前动作没有可核对的分件姿势，请先确认实际演出。');
    return { timeMs, x: pose.x, y: pose.y, actionSourceTimeMs: pose.layeredCharacterAction.localTimeMs };
  };
  const actorPose = evaluatedPose(nextActor, after ? after.timeMs : nextActor.startMs);
  const partnerPose = evaluatedPose(finalPartner, after ? after.timeMs : finalPartner.startMs);
  return { project, evidence: { reactionStartMs: finalPartner.startMs, actorPose, partnerPose, offsetMs: finalPartner.startMs-nextActor.startMs,
    ...(before && after && { contact: after }) } };
}

/** Re-sample the exact selected marks after an explicitly selected camera edit. */
export function readEnsemblePartnerContact(project: Project, shotId: string, actorId: string, input: EnsemblePartnerReaction) {
  if (!input.contact) return undefined;
  const shot = project.shots.find(row => row.id === shotId);
  const actor = shot && characterEvent(shot, actorId), partner = shot && characterEvent(shot, input.eventId);
  if (!shot || !actor || !partner) throw Error('同伴接点的动作已失效。');
  return sample(project, shot, actor, partner, input.contact);
}
