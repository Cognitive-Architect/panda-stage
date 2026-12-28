import { activeRiglessAppearance } from '../selectors/layerCharacterAppearance';
import { ProjectSchema, type Project, type Shot } from '../models';
import { CharacterActionBlendEditSchema, type CharacterActionBlendEdit } from '../models/character-performance-event';
import { characterActionSourceExtentMs } from '../character-action-source-time';
import { TimelineEventSchema, type CharacterActionEvent } from '../models/timeline-event';
import { LayeredCharacterActionSchema, type CharacterAction } from '../models/character';
import { characterFaceAndMouthPartIds } from '../character-part-animation';
import { captureMotionTrackRange } from '../user-motion-presets';
import { frameTimeMs, isValidFrameTime } from '../timeline/frame-grid';

function replaceShot(project: Project, shot: Shot): Project {
  return ProjectSchema.parse({
    ...project,
    shots: project.shots.map((candidate) => candidate.id === shot.id ? shot : candidate),
  });
}

function selectedCharacterShot(project: Project, shotId: string, layerId: string): {
  shot: Shot;
  characterId: string;
} {
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === layerId);
  if (!shot || !layer || layer.source.kind !== 'character') {
    throw new Error('请选择镜头中的角色图层。');
  }
  if (layer.locked) throw new Error('该角色图层已锁定。');
  return { shot, characterId: layer.source.characterId };
}

/** Capture selected Part tracks as a named action on the same Character definition. */
export function saveLayeredCharacterAction(project: Project, shotId: string, layerId: string, input: {
  name: string; startMs: number; endMs: number; partIds: readonly string[]; headAnchorPartId?: string;
}, createId: () => string = () => crypto.randomUUID()): Project {
  const { shot, characterId } = selectedCharacterShot(project, shotId, layerId);
  const character = project.characters.find(({ id }) => id === characterId);
  const clip = shot.layers.find(({ id }) => id === layerId)?.shotMotion;
  if (character?.mode !== 'adaptive-parts' || !clip?.adaptiveBasis) throw new Error('请先为分件角色编排部件动作。');
  const { startMs, endMs } = input;
  if (!isValidFrameTime(startMs) || !isValidFrameTime(endMs) || startMs >= endMs || endMs > shot.durationMs) {
    throw new Error('请选择镜头内的起止关键帧。');
  }
  if ((character.actions?.length ?? 0) >= 64) throw new Error('一个角色最多可保存 64 个动作。');
  const name = input.name.trim();
  if (!name || name.length > 64 || character.actions?.some((action) => action.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    throw new Error('请输入 1 到 64 个字符的未使用动作名称。');
  }
  const protectedIds = characterFaceAndMouthPartIds(character);
  const partIds = new Set(input.partIds.filter((id) => !protectedIds.has(id) && character.parts.some(({ partId }) => partId === id)));
  const tracks = clip.tracks.flatMap((track) => {
    if (track.target.kind !== 'character-part' || !partIds.has(track.target.partId)) return [];
    const saved = captureMotionTrackRange(track, startMs, endMs, false);
    return [{
      property: saved.property, partId: track.target.partId,
      keys: saved.keys.map(({ frameOffset, ...key }) => ({ ...key, timeMs: frameTimeMs(frameOffset) })),
    }];
  });
  if (!tracks.length) throw new Error('所选身体部件没有可保存的属性轨。');
  if (input.headAnchorPartId && !tracks.some(({ partId }) => partId === input.headAnchorPartId)) {
    throw new Error('请选择已勾选且有动作轨的身体部件作为头部跟随锚点。');
  }
  const action = LayeredCharacterActionSchema.parse({ id: createId(), name, kind: 'layered', tracks,
    headAnchorPartId: input.headAnchorPartId });
  return ProjectSchema.parse({ ...project, characters: project.characters.map((entry) => entry === character
    ? { ...character, actions: [...(character.actions ?? []), action] } : entry) });
}

/** Add or edit one bounded action on the selected existing Character Layer. */
export function upsertCharacterActionEvent(
  project: Project,
  shotId: string,
  layerId: string,
  values: { actionId: string; startMs: number; endMs: number; eventId?: string; name?: string; weight?: number; blend?: CharacterActionBlendEdit; amplitudeScale?: number; directionSign?: 1 | -1; playbackRate?: number },
  createId: () => string = () => crypto.randomUUID(),
): Project {
  const { shot, characterId } = selectedCharacterShot(project, shotId, layerId);
  const character = project.characters.find((candidate) => candidate.id === characterId);
  const layer = shot.layers.find(entry => entry.id === layerId)!;
  if (activeRiglessAppearance(character, layer)) throw new Error('此出场暂用整图，恢复骨骼后可添加部件动作。');
  const action: CharacterAction | undefined = character?.actions?.find(
    (candidate) => candidate.id === values.actionId,
  );
  if (!action) {
    throw new Error('该动作不属于当前角色。');
  }
  // #1449: an instance-scoped copy is private to its owning Character Layer.
  // Binding it from another layer would silently share a private copy.
  if ('kind' in action && action.instanceScope && action.instanceScope.layerId !== layerId) {
    throw new Error('该动作副本属于其他角色图层，不能绑定到当前图层。');
  }
  if (!Number.isSafeInteger(values.startMs) || !Number.isSafeInteger(values.endMs) ||
      values.startMs < 0 || values.startMs >= values.endMs || values.endMs > shot.durationMs) {
    throw new Error('动作时间段必须在镜头范围内，且结束时间晚于开始时间。');
  }

  const existing = values.eventId
    ? shot.timelineEvents.find((event): event is CharacterActionEvent =>
        event.id === values.eventId && event.type === 'character-action' && event.layerId === layerId,
      )
    : undefined;
  if (values.eventId && !existing) throw new Error('该角色动作段已不存在。');
  const conflict = shot.timelineEvents.find((event) =>
    event.type === 'character-action' && event.layerId === layerId && event.id !== existing?.id &&
    event.startMs < values.endMs && values.startMs < event.endMs &&
    (!('kind' in action) || !character?.actions?.some(candidate => candidate.id === event.actionId && 'kind' in candidate)),
  );
  if (conflict?.type === 'character-action') {
    const name = character?.actions?.find(candidate => candidate.id === conflict.actionId)?.name ?? '动作段';
    throw new Error(`整图动作不能重叠：与“${name}”（${conflict.startMs}–${conflict.endMs}ms）冲突。`);
  }
  if ((values.weight !== undefined || values.blend || values.amplitudeScale !== undefined || values.directionSign !== undefined || values.playbackRate !== undefined) && !('kind' in action)) throw new Error('整图动作不支持混合设置。');
  const blend = values.blend && CharacterActionBlendEditSchema.parse(values.blend);
  const sameAction = existing?.actionId === action.id;
  const fadeInMs = blend?.fadeInMs ?? existing?.fadeInMs;
  const fadeOutMs = blend?.fadeOutMs ?? existing?.fadeOutMs;
  const fadeInCurve = blend?.fadeInCurve === null ? undefined : blend?.fadeInCurve ?? existing?.fadeInCurve;
  const fadeOutCurve = blend?.fadeOutCurve === null ? undefined : blend?.fadeOutCurve ?? existing?.fadeOutCurve;
  const priority = blend?.priority ?? existing?.priority;
  const blendMode = blend?.blendMode ?? existing?.blendMode;
  const mask = blend?.mask === null ? undefined : blend?.mask ?? (sameAction ? existing?.mask : undefined);
  const referenceTimeMs = blend?.referenceTimeMs === null ? undefined :
    blend?.referenceTimeMs ?? (sameAction ? existing?.referenceTimeMs : undefined);
  if (blend?.mask && character?.mode === 'adaptive-parts' &&
      (blend.mask.partIds?.some(id => !character.parts.some(part => part.partId === id)) ||
       blend.mask.boneIds?.some(id => !character.bones?.some(bone => bone.id === id)))) {
    throw new Error('动作遮罩包含不属于当前角色的骨骼或部件。');
  }
  if ('kind' in action && referenceTimeMs !== undefined && referenceTimeMs > characterActionSourceExtentMs(action)) {
    throw new Error('参考姿态必须位于动作的源时间范围内。');
  }
  if (existing && existing.actionId === values.actionId &&
      existing.startMs === values.startMs && existing.endMs === values.endMs &&
      (values.name === undefined || values.name === existing.name) &&
      (values.weight === undefined || values.weight === (existing.weight ?? 1)) &&
      (values.directionSign === undefined || values.directionSign === (existing.directionSign ?? 1)) &&
      (values.amplitudeScale === undefined || values.amplitudeScale === (existing.amplitudeScale ?? 1)) &&
      (values.playbackRate === undefined || values.playbackRate === (existing.playbackRate ?? 1)) &&
      priority === existing.priority && blendMode === existing.blendMode &&
      referenceTimeMs === existing.referenceTimeMs && fadeInMs === existing.fadeInMs && fadeOutMs === existing.fadeOutMs &&
      JSON.stringify(fadeInCurve) === JSON.stringify(existing.fadeInCurve) &&
      JSON.stringify(fadeOutCurve) === JSON.stringify(existing.fadeOutCurve) &&
      JSON.stringify(mask) === JSON.stringify(existing.mask)) return project;

  const name = values.name ?? existing?.name;
  const inputEvent = {
    ...existing,
    id: existing?.id ?? createId(),
    type: 'character-action',
    layerId,
    startMs: values.startMs,
    endMs: values.endMs,
    actionId: values.actionId,
    ...(name !== undefined ? { name } : {}),
    // Segment edits preserve unmodified playback parameters.
    fadeInMs: undefined, fadeOutMs: undefined, fadeInCurve: undefined, fadeOutCurve: undefined,
    weight: undefined, priority: undefined, blendMode: undefined, mask: undefined, referenceTimeMs: undefined,
    ...('kind' in action ? {
      ...(values.directionSign !== undefined ? { directionSign: values.directionSign } : {}),
      ...(values.amplitudeScale !== undefined ? { amplitudeScale: values.amplitudeScale } : {}),
      ...(values.playbackRate !== undefined ? { playbackRate: values.playbackRate } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(fadeInMs !== undefined ? { fadeInMs } : {}),
      ...(fadeOutMs !== undefined ? { fadeOutMs } : {}),
      ...(fadeInCurve ? { fadeInCurve } : {}),
      ...(fadeOutCurve ? { fadeOutCurve } : {}),
      ...(blendMode !== undefined ? { blendMode } : {}),
      ...(mask ? { mask } : {}),
      ...(referenceTimeMs !== undefined ? { referenceTimeMs } : {}),
    } : {}),
    ...('kind' in action && (values.weight ?? existing?.weight) !== undefined
      ? { weight: values.weight ?? existing?.weight } : {}),
  };
  // Optional values intentionally cleared above must be absent, not explicit
  // undefined: rehearsal retains additions as a strict JSON object.
  const event = TimelineEventSchema.parse(Object.fromEntries(Object.entries(inputEvent).filter(([, value]) => value !== undefined)));
  const timelineEvents = existing
    ? shot.timelineEvents.map((candidate) => candidate.id === existing.id ? event : candidate)
    : [...shot.timelineEvents, event];
  return replaceShot(project, { ...shot, timelineEvents });
}

/** Delete one action interval from its owning Character Layer. */
export function deleteCharacterActionEvent(
  project: Project,
  shotId: string,
  layerId: string,
  eventId: string,
): Project {
  const { shot, characterId } = selectedCharacterShot(project, shotId, layerId);
  const event = shot.timelineEvents.find((candidate) => candidate.id === eventId);
  if (event?.type !== 'character-action' || event.layerId !== layerId) {
    throw new Error('该角色动作段已不存在。');
  }
  const nextShot = {
    ...shot,
    timelineEvents: shot.timelineEvents.filter((candidate) => candidate.id !== eventId),
  };
  // #1492: only clean up an instance-private copy that this project no longer
  // references. Shared actions and the #1470 mapping/shared sources are kept.
  const character = project.characters.find((candidate) => candidate.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') {
    return replaceShot(project, nextShot);
  }
  const action = character.actions?.find((candidate) => candidate.id === event.actionId);
  if (!action || !('kind' in action) || !action.instanceScope || !action.originActionId) {
    return replaceShot(project, nextShot);
  }
  const stillReferenced = project.shots.some((candidateShot) => candidateShot.timelineEvents.some(
    (candidateEvent) =>
      candidateEvent.type === 'character-action' &&
      candidateEvent.id !== eventId &&
      candidateEvent.actionId === event.actionId,
  ));
  if (stillReferenced) return replaceShot(project, nextShot);
  const nextCharacters = project.characters.map((candidate) =>
    candidate.id === character.id
      ? { ...character, actions: (character.actions ?? []).filter((entry) => entry.id !== event.actionId) }
      : candidate);
  return ProjectSchema.parse({ ...project, characters: nextCharacters, shots: project.shots.map((candidate) => candidate.id === shot.id ? nextShot : candidate) });
}
