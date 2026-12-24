import { resolveCharacterActionSourceSample, resolveShotTimeForCharacterActionSource, type CharacterActionSourceTarget } from '../character-action-source-time';
import { frameIndexForTimeMs, frameTimeMs, isValidFrameTime } from '../timeline/frame-grid';
import type { Project } from '../models/project';
import { characterBoneProtectedPartIds } from '../character-bone-pose';
import { resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { CharacterMotionService, characterCompositeKeyTimes } from './CharacterMotionService';
import { editorialSequence } from '../selectors/editorialClock';
import { retimeCharacterActionInstanceSourceGroup, type ResolvedCharacterActionInstanceEdit } from './CharacterActionCopyService';

export type CharacterActionOccurrenceScope = { sequenceId: string; occurrenceId: string; expectedTakeId: string | null };

/** Explicit opt-in Shot-clock operation: source tracks share an exact source
 * delta, while mapped adaptive node (part:ID) keys remain Shot-local tracks. */
export function retimeCharacterActionShotGroup(project: Project, shotId: string, edit: ResolvedCharacterActionInstanceEdit,
  sources: readonly { target: CharacterActionSourceTarget; sourceTimesMs: readonly number[] }[],
  nodes: readonly { nodeId: string; shotTimesMs: readonly number[] }[], shotDeltaFrames: number, occurrenceScope?: CharacterActionOccurrenceScope): Project {
  const { event, mapping } = edit;
  if (!mapping || mapping.loop || !Number.isSafeInteger(shotDeltaFrames))
    throw new Error('循环动作或不明确的镜头时钟不能成组改时；请先选独立非循环动作段。');
  const delta = shotDeltaFrames * mapping.playbackRate * (mapping.reverse ? -1 : 1);
  if (!Number.isSafeInteger(delta)) throw new Error('镜头帧偏移不能精确映射到整数源帧。');
  const sequence = occurrenceScope && editorialSequence(project, occurrenceScope.sequenceId);
  const occurrence = sequence && sequence.occurrences.find(row => row.id === occurrenceScope?.occurrenceId);
  if (occurrenceScope) {
    const activeTakeId = project.shotTakes?.find(row => row.shotId === shotId)?.activeId ?? null;
    if (!occurrence || occurrence.shotId !== shotId || (occurrence.takeId ?? activeTakeId) !== occurrenceScope.expectedTakeId ||
        occurrenceScope.expectedTakeId !== activeTakeId || occurrence.exchange || occurrence.transitionIn ||
        sequence?.occurrences[sequence.occurrences.indexOf(occurrence) + 1]?.transitionIn ||
        occurrence.dialogueOffsetMs || occurrence.rehearsalDraft ||
        project.editorialSequences?.some(sequence => sequence.occurrences.some(row => row.shotId === shotId &&
          (sequence.id !== occurrenceScope.sequenceId || row.id !== occurrence.id)))) {
      throw new Error('出镜身份、演法或共享引用不适用；请先独立当前出镜，不影响其他出镜。');
    }
  }
  const withinOccurrence = (time: number) => !occurrence || time >= occurrence.sourceInMs && time < occurrence.sourceOutMs;
  const shift = (time: number) => {
    const frame = frameIndexForTimeMs(time) + shotDeltaFrames;
    if (!isValidFrameTime(time) || frame < 0) throw new Error('镜头帧不在正式帧网格。');
    const next = frameTimeMs(frame);
    if (time < event.startMs || time >= event.endMs || next < event.startMs || next >= event.endMs)
      throw new Error('分组关键帧不能移出当前动作段。');
    if (!withinOccurrence(time) || !withinOccurrence(next))
      throw new Error('关键帧不在所选出镜的可见源区间内。');
    return next;
  };
  // The inverse helper returns the saved *display marker*, which can lie
  // 1ms off the native grid (e.g. half speed doubles a rounded source
  // timestamp). Resolve it on the actual Shot grid and verify continuous
  // source time, not just the nearby quantized source-frame number.
  const nativeShotFrame = (sourceTime: number): number | undefined => {
    const marker = resolveShotTimeForCharacterActionSource(event, mapping, sourceTime);
    if (!marker) return;
    const time = frameTimeMs(frameIndexForTimeMs(marker.shotTimeMs));
    if (time < event.startMs || time >= event.endMs) return;
    const sample = resolveCharacterActionSourceSample(event, edit.action, time);
    if (!sample || sample.released || sample.holding || sample.loopIndex !== 0 ||
        Math.abs(sample.continuousSourceTimeMs - sourceTime) > 1e-6) return;
    return time;
  };
  for (const row of sources) for (const time of row.sourceTimesMs) {
    const start = nativeShotFrame(time);
    const nextIndex = frameIndexForTimeMs(time) + delta;
    const end = nextIndex < 0 ? undefined : nativeShotFrame(frameTimeMs(nextIndex));
    if (start === undefined || end === undefined || shift(start) !== end)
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
