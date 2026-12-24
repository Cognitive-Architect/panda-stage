import { resolveShotTimeForCharacterActionSource, type CharacterActionSourceTarget } from '../character-action-source-time';
import { frameIndexForTimeMs, frameTimeMs, isValidFrameTime } from '../timeline/frame-grid';
import type { Project } from '../models/project';
import { characterBoneProtectedPartIds } from '../character-bone-pose';
import { resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { CharacterMotionService, characterCompositeKeyTimes } from './CharacterMotionService';
import { retimeCharacterActionInstanceSourceGroup, type ResolvedCharacterActionInstanceEdit } from './CharacterActionCopyService';

/** Explicit opt-in Shot-clock operation: source tracks share an exact source
 * delta, while mapped adaptive node (part:ID) keys remain Shot-local tracks. */
export function retimeCharacterActionShotGroup(project: Project, shotId: string, edit: ResolvedCharacterActionInstanceEdit,
  sources: readonly { target: CharacterActionSourceTarget; sourceTimesMs: readonly number[] }[],
  nodes: readonly { nodeId: string; shotTimesMs: readonly number[] }[], shotDeltaFrames: number): Project {
  const { event, mapping } = edit;
  if (!mapping || mapping.loop || !Number.isSafeInteger(shotDeltaFrames))
    throw new Error('循环动作或不明确的镜头时钟不能成组改时；请先选独立非循环动作段。');
  const delta = shotDeltaFrames * mapping.playbackRate * (mapping.reverse ? -1 : 1);
  if (!Number.isSafeInteger(delta)) throw new Error('镜头帧偏移不能精确映射到整数源帧。');
  const shift = (time: number) => {
    const frame = frameIndexForTimeMs(time) + shotDeltaFrames;
    if (!isValidFrameTime(time) || frame < 0) throw new Error('镜头帧不在正式帧网格。');
    const next = frameTimeMs(frame);
    if (time < event.startMs || time >= event.endMs || next < event.startMs || next >= event.endMs)
      throw new Error('分组关键帧不能移出当前动作段。');
    return next;
  };
  for (const row of sources) for (const time of row.sourceTimesMs) {
    const start = resolveShotTimeForCharacterActionSource(event, mapping, time);
    const nextIndex = frameIndexForTimeMs(time) + delta;
    const end = nextIndex < 0 ? null : resolveShotTimeForCharacterActionSource(event, mapping, frameTimeMs(nextIndex));
    if (!start || !end || shift(start.shotTimeMs) !== end.shotTimeMs)
      throw new Error('所选源帧无法在同一镜头段精确映射；请重新选择关键帧。');
  }
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === edit.layerId);
  const id = layer?.source.kind === 'character' && layer.source.characterId;
  const character = project.characters.find(row => row.id === id);
  if (!shot || !layer || !shot.timelineEvents.some(row => row.id === event.id && row.layerId === layer.id && row.type === 'character-action' && row.actionId === edit.actionId) ||
      character?.mode !== 'adaptive-parts' || (!layer.shotMotion && nodes.length > 0))
    throw new Error('找不到独立动作段或本镜节点轨道。');
  if (nodes.length && ((layer.endEffectorLocks?.length ?? 0) || shot.retainedBeyondDuration?.motionKeys.length ||
      shot.timelineEvents.some(row => row.type === 'character-action' && row.layerId === layer.id &&
        row.id !== event.id && row.startMs < event.endMs && row.endMs > event.startMs)))
    throw new Error('本镜节点存在锁定、暂存键或重叠动作段；请单独处理。');
  const rig = resolveEffectiveRig(character, layer);
  const seen = new Set<string>();
  for (const node of nodes) {
    const partId = node.nodeId.startsWith('part:') ? node.nodeId.slice(5) : '';
    if (!rig.parts.some(row => row.partId === partId) || characterBoneProtectedPartIds(rig).has(partId) ||
        seen.has(partId)) throw new Error('节点未映射到唯一可编辑分件。');
    seen.add(partId);
    const authored = characterCompositeKeyTimes(layer, partId);
    if (!node.shotTimesMs.length || new Set(node.shotTimesMs).size !== node.shotTimesMs.length ||
        node.shotTimesMs.some(time => !authored.includes(time))) throw new Error('所选本镜节点关键帧不存在或重复。');
    node.shotTimesMs.forEach(shift);
  }
  // Immutable planning: if any later native retime rejects, callers never
  // install the intermediate snapshot. The existing source guard also
  // protects shared action definitions, inactive takes and parked events.
  let next = retimeCharacterActionInstanceSourceGroup(project, edit, sources, delta);
  const motion = new CharacterMotionService();
  for (const node of nodes) next = motion.retimeCompositeKeys(next, {
    shotId: shot.id, layerId: layer.id, partId: node.nodeId.slice(5),
    fromTimesMs: node.shotTimesMs, deltaFrames: shotDeltaFrames, actionEdit: null,
  });
  return next;
}
