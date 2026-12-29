import type { Layer, Shot } from '../models';
import type { PropHandoff } from '../models/propHandoff';
import { frameTimeMs } from '../timeline/frame-grid';

/** A supporting hand is allowed a different owner only for its own
 * grip, with both recorded hand locks still active on this shot. */
export function isHandoffAssist(shot: Shot, prop: Layer | undefined, timeMs: number,
  owner: string, hand: { layerId: string; markId?: string; partId?: string }, point: { markId?: string; layerId: string }) {
  if (!prop || !point.markId || prop.id !== point.layerId || owner === hand.layerId) return false;
  return prop.contactPasses?.some(pass => {
    const timing = pass.handoffTiming;
    if (pass.kind !== 'handoff' || pass.shotId !== shot.id || pass.layerId !== prop.id || !timing) return false;
    const { first, second, leadSwitchFrame } = timing;
    const secondLeads = leadSwitchFrame !== undefined && timeMs >= frameTimeMs(leadSwitchFrame);
    const [lead, assist] = secondLeads ? [second, first] as const : [first, second] as const;
    if (owner !== lead.actorId || hand.layerId !== assist.actorId || point.markId !== assist.markId) return false;
    const actor = shot.layers.find(l => l.id === assist.actorId);
    const anchor = actor?.contactMarks?.find(m => m.id === hand.markId)?.anchorBoneId;
    if (anchor && anchor !== assist.handId) return false;
    return [lead, assist].every(grip => {
      if (timeMs < frameTimeMs(grip.graspFrame) || timeMs >= frameTimeMs(grip.releaseFrame)) return false;
      const recorded = pass.locks.find(row => row.layerId === grip.actorId && row.value.boneId === grip.handId);
      return !!recorded && !!shot.layers.find(l => l.id === grip.actorId)?.endEffectorLocks?.some(lock =>
        lock.id === recorded.value.id && lock.boneId === grip.handId && lock.activeRange &&
        lock.activeRange.startMs <= timeMs && timeMs < lock.activeRange.endMs);
    });
  }) ?? false;
}

export function handoffCheckpoints(timing: Pick<PropHandoff, 'first' | 'second' | 'leadSwitchFrame' | 'flightEndFrame' | 'releaseMode' | 'supportPartId'>) {
  const { first, second, leadSwitchFrame, flightEndFrame, releaseMode, supportPartId } = timing;
  return [
    { label: '起手握住', frame: first.graspFrame },
    { label: '接手握住', frame: second.graspFrame },
    ...(leadSwitchFrame === undefined ? [] : [{ label: '换到接手主控', frame: leadSwitchFrame }]),
    { label: '起手松开', frame: first.releaseFrame },
    { label: '接手松开', frame: second.releaseFrame },
    ...(supportPartId ? [{ label: '转到支撑', frame: Math.max(first.releaseFrame, second.releaseFrame) }] : []),
    { label: releaseMode === 'place' ? '放稳' : '飞行终点', frame: flightEndFrame },
  ].sort((a, b) => a.frame - b.frame);
}
