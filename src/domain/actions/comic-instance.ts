import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { ComicInstanceEditSchema, type ComicInstance, type ComicInstanceEdit, type ComicInstanceMember } from '../models/comicInstance';
import type { Project, Shot } from '../models';
import { ProjectSchema } from '../models/project';
import { assertShotEditable } from '../models/shotFinal';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';
import { applyClipGroupMove, planClipGroupMove, type TimelineClipRef } from '../services/TimelineClipGroupService';
import { upsertCharacterActionEvent } from '../services/CharacterActionEventService';
import { LayerService } from '../services/LayerService';

const hash = (value: unknown) => bytesToHex(sha256(stableReceiptJson(value)));
const shotOf = (project: Project, id: string) => project.shots.find(row => row.id === id);
type MemberInput = Omit<ComicInstanceMember, 'proof'>;

/** Persist exact native member identity on the existing applied-gag marker.
 * The template stays independent; an ordinary later edit invalidates only
 * the affected member receipt, never silently reclaims its authored keys. */
export function comicMemberProof(project: Project, shot: Shot, member: MemberInput) {
  const events = member.eventIds.map(id => shot.timelineEvents.find(row => row.id === id));
  const audio = member.audioClipIds.map(id => shot.audioClips.find(row => row.id === id));
  const dialogues = member.dialogueIds.map(id => shot.dialogues.find(row => row.id === id));
  const layers = member.layerIds.map(id => shot.layers.find(row => row.id === id));
  const controllers = member.controllerRefs.map(ref => shot.layers.find(row => row.id === ref.layerId)?.proceduralMotion?.find(row => row.id === ref.id));
  const gazes = member.gazeRefs.map(ref => shot.layers.find(row => row.id === ref.layerId)?.comicGazeOwnership);
  const parents = member.parentKeys.map(ref => shot.layers.find(row => row.id === ref.layerId)?.parentKeys?.find(key => key.timeMs === ref.timeMs));
  const cue = member.cueId ? shot.effectCues?.find(row => row.id === member.cueId) : undefined;
  const bound = member.boundDialogueId && shot.dialogues.find(row => row.id === member.boundDialogueId);
  if ([...events, ...audio, ...dialogues, ...layers, ...controllers, ...gazes, ...parents].some(row => !row) ||
      member.cueId && !cue || member.boundDialogueId && !bound) return undefined;
  const ownerIds = [...new Set([...events.flatMap(event => event ? [event.layerId] : []), ...member.controllerRefs.map(row => row.layerId),
    ...member.gazeRefs.map(row => row.layerId), ...member.parentKeys.map(row => row.layerId)])];
  const owners = ownerIds.map(id => {
    const layer = shot.layers.find(row => row.id === id);
    return layer && [layer.id, layer.source, layer.characterAppearance];
  });
  if (owners.some(row => !row)) return;
  const eventActions = events.flatMap(event => {
    if (event?.type !== 'character-action') return [];
    const source = shot.layers.find(row => row.id === event.layerId)?.source;
    const owner = source?.kind === 'character' && project.characters.find(row => row.id === source.characterId);
    return owner ? [owner.actions?.find(row => row.id === event.actionId)] : [undefined];
  });
  if (eventActions.some(action => !action)) return;
  return hash([events, audio, dialogues, layers, controllers, gazes, parents, cue, bound, eventActions, owners,
    audio.map(clip => project.assets.find(asset => asset.id === clip?.assetId))]);
}

export function attachComicInstance(project: Project, shotId: string, markerId: string,
  identity: Omit<ComicInstance, 'members'>, members: readonly MemberInput[]) {
  const shot = shotOf(project, shotId)!;
  const marker = shot.timelineMarkers?.find(row => row.id === markerId);
  if (!marker) throw new Error('包袱实例标记不存在。');
  const proven = members.map(member => {
    const cue = shot.effectCues?.find(row => row.id === member.cueId);
    const proof = comicMemberProof(project, shot, member);
    return { ...member, instanceOffsetMs: member.timeMs - marker.timeMs,
      ...(cue && { cueOffsetMs: member.timeMs - cue.lastDriverMs }),
      ...(proof ? { proof } : { unverified: '该成员没有完整来源证明，保留原有内容但不可局部重编。' }) };
  });
  if (!proven.length) return project;
  return ProjectSchema.parse({ ...project, shots: project.shots.map(row => row.id !== shotId ? row : {
    ...row, timelineMarkers: row.timelineMarkers?.map(marker => marker.id === markerId
      ? { ...marker, comicInstance: { ...identity, members: proven } } : marker),
  }) });
}

const interval = (a: number, b: number, c: number, d: number) => a < d && c < b;
function requireFreeAction(shot: Shot, eventId: string, startMs: number, endMs: number) {
  const event = shot.timelineEvents.find(row => row.id === eventId);
  if (event?.type !== 'character-action') throw new Error('此成员不是独立角色动作段。');
  const layer = shot.layers.find(row => row.id === event.layerId);
  if (!layer || layer.locked || layer.endEffectorLocks?.length || layer.contactPasses?.length || layer.doorGrip ||
      shot.timelineEvents.some(row => row.id !== event.id && row.layerId === layer.id && row.type === 'character-action' &&
        interval(startMs, endMs, row.startMs, row.endMs)) ||
      layer.shotMotion?.tracks.some(track => track.keys.some(key => key.timeMs >= startMs && key.timeMs < endMs)))
    throw new Error('动作目标区间已有独立手修、接触或动作保护，未覆盖。');
  return event;
}
export function planComicInstanceEdit(project: Project, raw: ComicInstanceEdit) {
  const input = ComicInstanceEditSchema.parse(raw);
  const shot = shotOf(project, input.shotId);
  const marker = shot?.timelineMarkers?.find(row => row.id === input.instanceId);
  const instance = marker?.comicInstance;
  if (!shot || !marker || !instance || instance.shotId !== shot.id || instance.sourceShotId === shot.id)
    throw new Error('请选择此镜头已采纳的独立包袱。');
  assertShotEditable(project, shot.id);
  if ((project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === shot.id)).length > 1)
    throw new Error('本镜被多个出镜共用，请先留出独立镜头，避免改动其他出镜。');
  const member = instance.members.find(row => row.stepId === input.stepId);
  if (!member) throw new Error('该包袱成员不存在。');
  const check = (row: ComicInstanceMember) => {
    if (!row.proof || comicMemberProof(project, shot, row) !== row.proof)
      throw new Error('成员、授权素材或联动已经变化，保留手修，请重新选择。');
  };
  check(member);
  let draft = project;
  const changed = new Set<string>();
  let deltaMs = 0;
  if (input.operation.kind === 'pause') {
    if (!input.operation.deltaFrames) return { project, instanceId: marker.id, changed: false, memberIds: [], deltaMs };
    // An EffectCue is a group, not a beat-to-sound mapping. Only an exclusive
    // native action + sound group proves the requested beat owns those sounds.
    // Equal clocks, shared cue IDs, and temporal adjacency are insufficient.
    const linkedMembers = instance.members.filter(row => member.cueId && row.cueId === member.cueId);
    if (member.kind !== 'action' || member.eventIds.length !== 1) throw new Error('停顿调整请选择一个独立动作拍；其他轨道保留。');
    const original = shot.timelineEvents.find(row => row.id === member.eventIds[0]);
    if (original?.type !== 'character-action') throw new Error('目标动作段已失效。');
    const begin = frameIndexForTimeMs(original.startMs, project.fps);
    const requestedFrame = begin + input.operation.deltaFrames;
    if (requestedFrame < 0) throw new Error('停顿不能移到镜头起点之前。');
    const timeMs = frameTimeMs(requestedFrame, project.fps);
    deltaMs = timeMs - original.startMs;
    const stopMs = original.endMs + deltaMs;
    if (frameTimeMs(frameIndexForTimeMs(stopMs, project.fps), project.fps) !== stopMs) throw new Error('此停顿无法精确保持动作帧端点。');
    requireFreeAction(shot, original.id, timeMs, stopMs);
    const cue = member.cueId ? shot.effectCues?.find(row => row.id === member.cueId) : undefined;
    const soundMembers = linkedMembers.filter(row => row.kind === 'sound');
    if (cue) {
      const provenSoundIds = new Set(soundMembers.flatMap(row => row.audioClipIds));
      if (cue.eventIds.length !== 1 || cue.eventIds[0] !== original.id ||
          linkedMembers.some(row => row.stepId !== member.stepId && row.kind !== 'sound') ||
          cue.audioClipIds.length !== provenSoundIds.size || cue.audioClipIds.some(id => !provenSoundIds.has(id)) ||
          cue.layerIds.length || cue.dialogueIds?.length || cue.parentKeys?.length || cue.cameraKeyTimes?.length)
        throw new Error('此联动包含多个表演拍或其他成员，无法证明哪段拟音只跟随本拍；保留原组，请单独确认归属。');
    }
    const selected: TimelineClipRef[] = [{ kind: 'character-action', clipId: original.id, layerId: original.layerId }];
    changed.add(member.stepId);
    for (const row of soundMembers) {
      check(row);
      const clipIds = row.audioClipIds.filter(id => !cue || !cue.lockedAudioClipIds?.includes(id));
      if (!clipIds.length) continue;
      for (const id of clipIds) {
        const clip = shot.audioClips.find(item => item.id === id && item.role === 'sfx');
        if (!clip) throw new Error('关联声音不再是可独立移动的拟音。');
        selected.push({ kind: 'sfx', clipId: clip.id });
      }
      changed.add(row.stepId);
    }
    const selectedIds = new Set(selected.map(row => row.clipId));
    // Never move foreign cue drivers or additional linked consumers implicitly.
    if (shot.effectCues?.some(row => row.driver.kind === 'event' && selectedIds.has(row.driver.id) ||
        row.driver.kind === 'audio' && selectedIds.has(row.driver.id) ||
        row.id !== cue?.id && (row.eventIds.some(id => selectedIds.has(id)) || row.audioClipIds.some(id => selectedIds.has(id)))))
      throw new Error('动作或拟音还有其他原生联动，不能只移动此拍。');
    const plan = planClipGroupMove(project, { shotId: shot.id, clips: selected, requestedDeltaMs: deltaMs });
    if (plan.clamped || !plan.changed) throw new Error('此拍没有共同可行的精确停顿区间。');
    draft = applyClipGroupMove(project, plan);
    if (cue && cue.audioSyncOffsets?.some(row => selectedIds.has(row.clipId))) {
      // The external trigger stays put; explicit source sync points preserve
      // their edited relative offset instead of snapping back next time.
      const updated = shotOf(draft, shot.id)!;
      draft = ProjectSchema.parse({ ...draft, shots: draft.shots.map(row => row.id !== shot.id ? row : {
        ...updated, effectCues: updated.effectCues?.map(effect => effect.id !== cue.id ? effect : {
          ...effect, audioSyncOffsets: effect.audioSyncOffsets?.map(offset => selectedIds.has(offset.clipId)
            ? { ...offset, offsetMs: offset.offsetMs + deltaMs } : offset),
        }),
      }) });
    }
  } else if (member.kind === 'comic-controller' && member.controllerRefs.length === 1) {
    const ref = member.controllerRefs[0]!;
    const layer = shot.layers.find(row => row.id === ref.layerId);
    const source = layer?.proceduralMotion?.find(row => row.id === ref.id);
    if (!layer || layer.locked || source?.kind !== 'spring' || source.bakedRanges?.length || layer.endEffectorLocks?.length ||
        layer.contactPasses?.length || layer.doorGrip) throw new Error('此小动作已有烘焙、锁定或接触；请保留手修。');
    const endMs = input.operation.kind === 'duration' ? frameTimeMs(frameIndexForTimeMs(source.startMs, project.fps) + input.operation.frames, project.fps) : source.endMs;
    const strength = input.operation.kind === 'strength' ? input.operation.value : source.strength;
    if (strength > 1 || endMs > shot.durationMs || layer.proceduralMotion?.some(row => row.id !== source.id && interval(source.startMs, endMs, row.startMs, row.endMs)))
      throw new Error('小动作力度或时长超出兼容范围。');
    draft = new LayerService().setProceduralMotion(project, shot.id, layer.id, layer.proceduralMotion!.map(row =>
      row.id === source.id ? { ...source, endMs, strength } : row));
    changed.add(member.stepId);
  } else {
    if (member.kind !== 'action' || member.eventIds.length !== 1) throw new Error('请选择可独立编辑的动作拍或弹性小动作。');
    const original = shot.timelineEvents.find(row => row.id === member.eventIds[0]);
    if (original?.type !== 'character-action') throw new Error('该拍不是原生动作段。');
    const endMs = input.operation.kind === 'duration' ? frameTimeMs(frameIndexForTimeMs(original.startMs, project.fps) + input.operation.frames, project.fps) : original.endMs;
    requireFreeAction(shot, original.id, original.startMs, endMs);
    if (shot.effectCues?.some(row => row.driver.kind === 'event' && row.driver.id === original.id && row.driver.edge === 'end'))
      throw new Error('结束处已有独立联动；保留原声与其他拍。');
    draft = upsertCharacterActionEvent(project, shot.id, original.layerId, { eventId: original.id, actionId: original.actionId,
      startMs: original.startMs, endMs, ...(input.operation.kind === 'strength' && { amplitudeScale: input.operation.value }) });
    changed.add(member.stepId);
  }
  if (draft === project) return { project, instanceId: marker.id, changed: false, memberIds: [], deltaMs: 0 };
  const updated = shotOf(draft, shot.id)!;
  const cueId = member.cueId;
  const members = instance.members.map(row => {
    if (!changed.has(row.stepId) && !(cueId && row.cueId === cueId && row.proof && comicMemberProof(project, shot, row) === row.proof)) return row;
    const timeMs = changed.has(row.stepId) ? row.timeMs + deltaMs : row.timeMs;
    const cue = updated.effectCues?.find(item => item.id === row.cueId);
    const next = { ...row, timeMs, instanceOffsetMs: timeMs - marker.timeMs,
      ...(cue && { cueOffsetMs: timeMs - cue.lastDriverMs }) };
    const proof = comicMemberProof(draft, updated, next);
    if (!proof) throw new Error('调整后成员身份无法核验，未写入。');
    return { ...next, proof };
  });
  const next = ProjectSchema.parse({ ...draft, shots: draft.shots.map(row => row.id !== shot.id ? row : {
    ...row, timelineMarkers: row.timelineMarkers?.map(item => item.id === marker.id ? { ...item, comicInstance: { ...instance, members } } : item),
  }) });
  return { project: next, instanceId: marker.id, changed: true, memberIds: [...changed], deltaMs };
}
