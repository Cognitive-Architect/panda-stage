import { PROJECT_FPS } from '../constants';
import { characterEndEffectorLockActiveAt } from '../character-end-effector-lock';
import { evaluatePreparedShotAtTime } from '../evaluate-shot-at-time';
import type { CharacterActionEvent, ContactPass, Project } from '../models';
import { prepareShot } from '../prepared-shot';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { clearGeneratedContactPass } from './GeneratedContactPass';
import { planPropHandoff } from './PropHandoffService';

export type EnsembleHandoffSelection = { propId: string; startMs: number };
const eventAt = (project: Project, shotId: string, id: string) =>
  project.shots.find(row => row.id === shotId)?.timelineEvents.find((row): row is CharacterActionEvent =>
    row.type === 'character-action' && row.id === id);
const onGrid = (ms: number) => frameTimeMs(frameIndexForTimeMs(ms)) === ms;

export function prepareEnsembleHandoff(base: Project, shotId: string, actorId: string, partnerId: string, input: EnsembleHandoffSelection) {
  const shot = base.shots.find(row => row.id === shotId);
  const prop = shot?.layers.find(row => row.id === input.propId);
  const pass = prop?.contactPasses?.find(row => row.kind === 'handoff' && row.startMs === input.startMs);
  const timing = pass?.handoffTiming;
  const actor = eventAt(base, shotId, actorId), partner = eventAt(base, shotId, partnerId);
  if (base.fps !== PROJECT_FPS || !shot || shot.sharedSceneLink || !prop || prop.locked || prop.contactPasses?.length !== 1 ||
    !pass || !timing || pass.shotId !== shotId || pass.layerId !== prop.id || pass.handoffLink || pass.handoffSource ||
    !actor || !partner || actor.layerId === partner.layerId || !onGrid(actor.startMs) || !onGrid(partner.startMs) ||
    ![actor.layerId, partner.layerId].every(id => [timing.first.actorId, timing.second.actorId].includes(id)) ||
    frameTimeMs(Math.min(timing.first.graspFrame,timing.second.graspFrame)) !== pass.startMs ||
    frameTimeMs(timing.flightEndFrame) !== pass.endMs || pass.locks.length!==2 ||
    ![timing.first,timing.second].every(grip => prop.contactMarks?.some(mark=>mark.id===grip.markId && mark.kind==='grip') &&
      pass.locks.some(lock=>lock.layerId===grip.actorId && lock.value.boneId===grip.handId && lock.value.space==='stage' &&
        lock.value.activeRange?.startMs===frameTimeMs(grip.graspFrame) && lock.value.activeRange?.endMs===frameTimeMs(grip.releaseFrame))) ||
    base.shots.some(other=>other.id!==shotId && other.layers.some(owner=>owner.contactPasses?.some(receipt=>
      receipt.handoffLink?.rightShotId===shotId && receipt.handoffLink.rightPropId===prop.id ||
      receipt.handoffSource?.shotId===shotId && receipt.handoffSource.propId===prop.id))) ||
    ![timing.first,timing.second].every(grip => {
      const event = grip.actorId === actor.layerId ? actor : partner;
      return event.startMs <= frameTimeMs(grip.graspFrame) && event.endMs >= frameTimeMs(grip.releaseFrame);
    }) ||
    shot.effectCues?.some(cue => cue.layerIds.includes(prop.id) || cue.parentKeys?.some(row => row.layerId === prop.id) ||
      shot.timelineEvents.some(event => event.layerId === prop.id && cue.eventIds.includes(event.id))) ||
    shot.layers.some(row => row.id !== prop.id && (row.parentLayerId === prop.id ||
      row.parentKeys?.some(key => key.parentLayerId === prop.id) || row.animationTimeLink?.sourceLayerId === prop.id)))
    throw Error('请选择两人当前动作内、同镜且已保存完整时序的独立双手道具交接（24fps）；不重排跨镜或其他绑定。');

  // These authored visual relations can change their evaluated position
  // without their own layer data changing. A new hand/prop geometry is not
  // proof that an independent particle or linked burst remains correct.
  const geometryOwners = new Set([prop.id, actor.layerId, partner.layerId]);
  const references = (id: string | undefined) => !!id && geometryOwners.has(id);
  if (shot.layers.some(row => references(row.particleEmitter?.anchor?.layerId)) ||
    shot.effectCues?.some(cue => references(cue.sourceLayerId) || references(cue.anchorLayerId)))
    throw Error('道具或演员还有外部特效锚点／来源；请先独立核对特效，不自动改动接触。');

  const project = clearGeneratedContactPass(base, pass);
  const clean = project.shots.find(row => row.id === shotId)!.layers.find(row => row.id === prop.id)!;
  // A new interval must not replace unrelated hand-authored prop trajectory
  // keys or another parent chain. Whole local generated receipt is the only
  // data this workflow is allowed to remove.
  if (clean.parentKeys?.length || clean.parentLayerId || clean.shotMotion?.tracks.some(track => track.keys.length) ||
    shot.timelineEvents.some(row => row.layerId === prop.id))
    throw Error('道具还有独立的手修关键帧、动画或挂接；请保留原交接或另选独立道具。');
  return { project, pass, timing, actor, partner, propId: prop.id };
}

type PreparedHandoff = ReturnType<typeof prepareEnsembleHandoff>;
export function replanEnsembleHandoff(prepared: PreparedHandoff, candidate: Project, shotId: string) {
  const { actor, partner, timing, propId } = prepared;
  const nextActor = eventAt(candidate,shotId,actor.id), nextPartner = eventAt(candidate,shotId,partner.id);
  if (!nextActor || !nextPartner || !onGrid(nextActor.startMs) || !onGrid(nextPartner.startMs))
    throw Error('交接演员未位于正式帧网格。');
  const shift = frameIndexForTimeMs(nextActor.startMs)-frameIndexForTimeMs(actor.startMs);
  if (frameIndexForTimeMs(nextPartner.startMs)-frameIndexForTimeMs(partner.startMs) !== shift)
    throw Error('双人动作不能保持原交接帧距。');
  const phase = (grip: NonNullable<ContactPass['handoffTiming']>['first']) => {
    const event = grip.actorId === actor.layerId ? nextActor : nextPartner;
    const graspFrame = grip.graspFrame+shift, releaseFrame = grip.releaseFrame+shift;
    if (graspFrame < 0 || frameTimeMs(graspFrame) < event.startMs || frameTimeMs(releaseFrame) > event.endMs)
      throw Error('重排后的共握区间超出当前动作。');
    return { ...grip, graspFrame, releaseFrame };
  };
  const input = { ...timing, propId, first: phase(timing.first), second: phase(timing.second),
    leadSwitchFrame: timing.leadSwitchFrame === undefined ? undefined : timing.leadSwitchFrame+shift,
    flightEndFrame: timing.flightEndFrame+shift };
  const plan = planPropHandoff(candidate, shotId, input);
  const old = candidate.shots.find(row => row.id === shotId)!;
  const final = plan.project.shots.find(row => row.id === shotId)!;
  // Native plan may only author this prop and the two hand locks, not any
  // other object, camera, event, sound, or supported actor layer property.
  if (JSON.stringify(old.timelineEvents)!==JSON.stringify(final.timelineEvents) ||
    JSON.stringify(old.audioClips)!==JSON.stringify(final.audioClips) || JSON.stringify(old.camera)!==JSON.stringify(final.camera) ||
    JSON.stringify(old.dialogues)!==JSON.stringify(final.dialogues) || JSON.stringify(candidate.characters)!==JSON.stringify(plan.project.characters) ||
    old.layers.some(layer=>{
      if(layer.id===propId)return false;
      const next=final.layers.find(row=>row.id===layer.id);
      if(!next)return true;
      if([actor.layerId,partner.layerId].includes(layer.id))
        return JSON.stringify({...layer,endEffectorLocks:undefined})!==JSON.stringify({...next,endEffectorLocks:undefined});
      return JSON.stringify(layer)!==JSON.stringify(next);
    })) throw Error('交接求解扩大了选定道具与演员手骨的修改范围。');
  const posed = prepareShot(plan.project, final);
  for (const [original, moved] of [[actor,nextActor],[partner,nextPartner]] as const) {
    const locks = old.layers.find(row => row.id === original.layerId)?.endEffectorLocks ?? [];
    // Compare existing locks from the clean basis, not regenerated hand locks.
    if (!locks.length) continue;
    const newLocks = final.layers.find(row => row.id === original.layerId)?.endEffectorLocks ?? [];
    if (locks.some(lock => !newLocks.some(row => JSON.stringify(row) === JSON.stringify(lock))))
      throw Error('原有手脚支撑被交接重排改动。');
    for (const interval of [original,moved]) {
      const first = frameIndexForTimeMs(interval.startMs), last = frameIndexForTimeMs(interval.endMs);
      if (last-first>120) throw Error('交接支撑核对超过120帧，请缩短动作。');
      for (const time of new Set([interval.startMs,...Array.from({length:last-first+1},(_,i)=>{
        const frame=first+i,t=frameTimeMs(frame);return [t,Math.floor((t+frameTimeMs(frame+1))/2)];
      }).flat()])) {
        if (time<interval.startMs || time>=interval.endMs) continue;
        const active=locks.filter(lock=>characterEndEffectorLockActiveAt(lock,time));
        if (!active.length) continue;
        const pose=evaluatePreparedShotAtTime(posed,time).layers.find(row=>row.id===original.layerId);
        if (!pose?.visible || pose.parentSpaceUnavailable || active.some(lock=>!pose.characterBonePose?.some(bone=>bone.boneId===lock.boneId) ||
          pose.endEffectorResiduals?.some(row=>row.lockId===lock.id))) throw Error('重排交接后原有固定支撑不可达。');
      }
    }
  }
  return { project: plan.project, evidence: { firstFrame: input.first.graspFrame, secondFrame: input.second.graspFrame,
    flightEndFrame: input.flightEndFrame, maxResidual: plan.maxResidual } };
}
