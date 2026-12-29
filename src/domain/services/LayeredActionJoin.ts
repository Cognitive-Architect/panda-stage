import { evaluatePreparedShotObjectAtTime } from '../evaluate-shot-at-time';
import { prepareShot } from '../prepared-shot';
import { resolveCharacterActionForLayer, resolveLayeredCharacterPartAction } from '../character-part-animation';
import type { AnimationKey, AnimationTrack } from '../models/animationCore';
import type { Shot } from '../models/shot';
import { ProjectSchema, type Project } from '../models/project';
import { frameTimeMs } from '../timeline/frame-grid';
import type { MotionJoinInput } from '../models/motionJoin';

/** Flat indexing follows the definition, including channels omitted from the picker. */
export function actionJoinTracks(project: Project, shot: Shot) {
  return shot.timelineEvents.flatMap(event => {
    if (event.type !== 'character-action' || event.startMs <= 0) return [];
    const layer = shot.layers.find(l => l.id === event.layerId);
    if (!layer || layer.source.kind !== 'character') return [];
    const { characterId } = layer.source;
    const actor = project.characters.find(c => c.id === characterId);
    if (actor?.mode !== 'adaptive-parts') return [];
    const action = resolveCharacterActionForLayer(actor, event.actionId, layer.id);
    if (!action || !('kind' in action)) return [];
    const layerId = layer.id;
    return [...action.tracks, ...action.boneTracks ?? []].flatMap((row, trackIndex) => {
      if (!row.property.startsWith('transform.')) return [];
      const target = 'partId' in row ? { kind: 'character-part' as const, layerId, partId: row.partId }
        : { kind: 'character-bone' as const, layerId, boneId: row.boneId };
      const track: AnimationTrack = { target, property: row.property, keys: row.keys };
      return [{ layer, actor, event, action, trackIndex, track }];
    });
  });
}

export function locateActionJoin(project: Project, shotId: string, input: MotionJoinInput) {
  const shot = project.shots.find(s => s.id === shotId);
  const source = shot && actionJoinTracks(project, shot).find(row => row.event.id === input.actionEventId &&
    row.layer.id === input.layerId && row.trackIndex === input.trackIndex);
  if (!shot || !source) throw Error('请重选需要衔接的角色动作。');
  const { layer, event, action, actor, track } = source;
  if (frameTimeMs(input.atFrame, project.fps) !== event.startMs) throw Error('请在所选动作的起始帧试接。');
  return { shot, layer, event, action, actor, track };
}

/** Sample what actually played, including masks, weight, offsets and retiming.
 * The short overlay owns only this channel on [from, until). */
export function actionBridge(project: Project, source: ReturnType<typeof locateActionJoin>, from: number, until: number) {
  const { layer, shot, actor, track, action, event } = source;
  const { target, property } = track;
  const scene = prepareShot(project, shot);
  const matches = (row: Pick<AnimationTrack, 'target' | 'property'>) => row.property === property &&
    (target.kind === 'character-part' && row.target.kind === target.kind && row.target.partId === target.partId ||
      target.kind === 'character-bone' && row.target.kind === target.kind && row.target.boneId === target.boneId);
  const sample = (time: number) => {
    const segment = evaluatePreparedShotObjectAtTime(scene, layer.id, time, { observeActionMix: true })
      ?.layer.layeredCharacterAction;
    const value = segment?.observedPose?.find(matches)?.value;
    if (!segment || value === undefined || (time === until &&
      !segment.channelMix?.find(matches)?.contributors.some(row => row.eventId === event.id))) {
      throw Error('这两端没有同一部位的有效动作，请缩短过渡或换轨。');
    }
    return { segment, value };
  };
  const start = sample(from), end = sample(until);
  const pivot = target.kind === 'character-part' && !property.startsWith('transform.offset') &&
    resolveLayeredCharacterPartAction(start.segment, target.partId)?.partPivotOffsets?.find(p => p.partId === target.partId);
  const overlap = shot.timelineEvents.filter(e => e.type === 'character-action' && e.layerId === layer.id &&
    e.startMs < until && e.endMs > from);
  const priority = Math.max(0, ...overlap.map(e => e.type === 'character-action' ? e.priority ?? 0 : 0)) + 1;
  return {
    first: { timeMs: from, value: start.value },
    last: { timeMs: until, value: end.value },
    overlay(bridge: AnimationKey[]) {
      if (priority > 1000) throw Error('原动作已用最高优先级，请先调整叠放。');
      const id = crypto.randomUUID();
      const keys = [...bridge.map(k => ({ ...k, timeMs: k.timeMs - from })),
        { timeMs: until - from, value: end.value, interpolationToNext: 'linear' }];
      const fix = { id, kind: 'layered', name: '接缝 · ' + id.slice(0, 6),
        instanceScope: { layerId: layer.id }, originActionId: action.originActionId ?? action.id,
        tracks: target.kind === 'character-part' ? [{ partId: target.partId, property, keys }] : [],
        ...(pivot && { partPivotOffsets: [pivot] }),
        ...(target.kind === 'character-bone' && { boneTracks: [{ boneId: target.boneId, property, keys }] }) };
      const instance = { id: crypto.randomUUID(), type: 'character-action', layerId: layer.id,
        startMs: from, endMs: until, priority, actionId: id };
      return ProjectSchema.parse({ ...project, characters: project.characters.map(c => c === actor
        ? { ...c, actions: [...c.actions ?? [], fix] } : c),
        shots: project.shots.map(s => s === shot ? { ...s, timelineEvents: [...s.timelineEvents, instance] } : s) });
    },
  };
}
