import { ProjectSchema, type Project, type Shot } from '../models';
import { TimelineEventSchema, type CharacterActionEvent } from '../models/timeline-event';
import { LayeredCharacterActionSchema, type CharacterAction } from '../models/character';
import { characterActionSegmentsCompete } from '../character-action-mix';
import { characterFaceAndMouthPartIds } from '../character-part-animation';
import { captureMotionTrackRange } from '../user-motion-presets';
import { hasAuthoredCharacterBoneMotion } from './CharacterBoneService';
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

/**
 * Capture selected Part and/or Bone tracks as a named action on the same
 * Character definition. #1532: a pure Bone capture is a first-class action, so
 * a Bone-only clip saves `boneTracks` with `tracks: []` instead of failing.
 */
export function saveLayeredCharacterAction(project: Project, shotId: string, layerId: string, input: {
  name: string; startMs: number; endMs: number; partIds: readonly string[]; headAnchorPartId?: string;
  /** #1532 Bones whose authored pose channels are captured into `boneTracks`. */
  boneIds?: readonly string[];
}, createId: () => string = () => crypto.randomUUID()): Project {
  const { shot, characterId } = selectedCharacterShot(project, shotId, layerId);
  const character = project.characters.find(({ id }) => id === characterId);
  const clip = shot.layers.find(({ id }) => id === layerId)?.animationClip;
  if (character?.mode !== 'adaptive-parts' || clip?.version !== 1) throw new Error('请先为分件角色编排部件动作。');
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
  const boneIds = new Set(input.boneIds ?? []);
  const boneTracks = clip.tracks.flatMap((track) => {
    if (track.target.kind !== 'character-bone' || !boneIds.has(track.target.boneId)) return [];
    // Only authored Bone channels become action tracks; a neutral 0 ms key is
    // an implicit default, not an authored pose.
    if (!hasAuthoredCharacterBoneMotion(shot.layers.find(({ id }) => id === layerId), track.target.boneId)) {
      return [];
    }
    const saved = captureMotionTrackRange(track, startMs, endMs, false);
    return [{
      property: saved.property, boneId: track.target.boneId,
      keys: saved.keys.map(({ frameOffset, ...key }) => ({ ...key, timeMs: frameTimeMs(frameOffset) })),
    }];
  });
  if (!tracks.length && !boneTracks.length) throw new Error('所选身体部件与骨骼没有可保存的属性轨。');
  if (input.headAnchorPartId && !tracks.some(({ partId }) => partId === input.headAnchorPartId)) {
    throw new Error('请选择已勾选且有动作轨的身体部件作为头部跟随锚点。');
  }
  const action = LayeredCharacterActionSchema.parse({ id: createId(), name, kind: 'layered', tracks,
    ...(boneTracks.length ? { boneTracks } : {}),
    headAnchorPartId: input.headAnchorPartId });
  return ProjectSchema.parse({ ...project, characters: project.characters.map((entry) => entry === character
    ? { ...character, actions: [...(character.actions ?? []), action] } : entry) });
}

/** Add or edit one bounded action on the selected existing Character Layer. */
export function upsertCharacterActionEvent(
  project: Project,
  shotId: string,
  layerId: string,
  values: {
    actionId: string; startMs: number; endMs: number; eventId?: string;
    /** #1522 optional blend fields applied on the same edit. */
    weight?: number;
    blendMode?: CharacterActionEvent['blendMode'];
    priority?: number;
    mask?: CharacterActionEvent['mask'];
  },
  createId: () => string = () => crypto.randomUUID(),
): Project {
  const { shot, characterId } = selectedCharacterShot(project, shotId, layerId);
  const character = project.characters.find((candidate) => candidate.id === characterId);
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
  // #1522: overlapping segments are legal once the stacking order and the
  // channel scope make the result deterministic. Only two same-priority
  // `override` segments that really share a Part channel stay rejected, which
  // keeps the historical single-action contract for unchanged projects.
  const candidatePriority = values.priority ?? existing?.priority ?? 0;
  const candidateBlendMode = values.blendMode ?? existing?.blendMode ?? 'override';
  const candidateMask = values.mask === undefined ? existing?.mask : (values.mask ?? undefined);
  const conflict = shot.timelineEvents.find((candidate) => {
    if (candidate.type !== 'character-action' || candidate.layerId !== layerId || candidate.id === existing?.id) {
      return false;
    }
    const event = candidate as CharacterActionEvent;
    if (!(event.startMs < values.endMs && values.startMs < event.endMs)) return false;
    const otherAction: CharacterAction | undefined = character?.actions?.find(
      (entry) => entry.id === event.actionId,
    );
    // A whole-image action holds a single frame sequence: any overlap with it
    // stays an authored conflict instead of a silent partial mix.
    if (character?.mode !== 'adaptive-parts' || !otherAction || !('kind' in otherAction) || !('kind' in action)) {
      return true;
    }
    return characterActionSegmentsCompete({
      action,
      priority: candidatePriority,
      blendMode: candidateBlendMode,
      weight: values.weight ?? existing?.weight ?? 1,
      ...(candidateMask ? { mask: candidateMask } : {}),
    }, {
      action: otherAction,
      priority: event.priority ?? 0,
      blendMode: event.blendMode ?? 'override',
      weight: event.weight ?? 1,
      ...(event.mask ? { mask: event.mask } : {}),
    }, character);
  });
  if (conflict) throw new Error('同一角色图层的动作时间段不能重叠；请设置不同的优先级、附加混合或不重叠的作用部件。');
  if (existing && existing.actionId === values.actionId &&
      existing.startMs === values.startMs && existing.endMs === values.endMs) return project;

  const event = TimelineEventSchema.parse({
    id: existing?.id ?? createId(),
    type: 'character-action',
    layerId,
    startMs: values.startMs,
    endMs: values.endMs,
    actionId: values.actionId,
    // Whole-segment moves must not silently drop the optional #1492 source
    // window / rate / loop fields or the #1522/#1523 blend fields.
    ...(existing?.sourceStartMs !== undefined ? { sourceStartMs: existing.sourceStartMs } : {}),
    ...(existing?.sourceEndMs !== undefined ? { sourceEndMs: existing.sourceEndMs } : {}),
    ...(existing?.playbackRate !== undefined ? { playbackRate: existing.playbackRate } : {}),
    ...(existing?.loop !== undefined ? { loop: existing.loop } : {}),
    ...(existing?.weight !== undefined ? { weight: existing.weight } : {}),
    ...(existing?.blendMode !== undefined ? { blendMode: existing.blendMode } : {}),
    ...(existing?.priority !== undefined ? { priority: existing.priority } : {}),
    ...(existing?.mask !== undefined ? { mask: existing.mask } : {}),
    ...(existing?.fadeInMs !== undefined ? { fadeInMs: existing.fadeInMs } : {}),
    ...(existing?.fadeOutMs !== undefined ? { fadeOutMs: existing.fadeOutMs } : {}),
    ...(existing?.reverse !== undefined ? { reverse: existing.reverse } : {}),
    ...(values.weight !== undefined ? { weight: values.weight } : {}),
    ...(values.blendMode !== undefined ? { blendMode: values.blendMode } : {}),
    ...(values.priority !== undefined ? { priority: values.priority } : {}),
    ...(values.mask !== undefined ? { mask: values.mask } : {}),
  });
  const timelineEvents = existing
    ? shot.timelineEvents.map((candidate) => candidate.id === existing.id ? event : candidate)
    : [...shot.timelineEvents, event];
  return replaceShot(project, { ...shot, timelineEvents });
}

/** The blend fields a prospective segment would carry after this edit. */
export interface CharacterActionEventBlendInput {
  /** `null` removes the authored weight and restores the default full strength. */
  weight?: number | null;
  blendMode?: CharacterActionEvent['blendMode'] | null;
  priority?: number | null;
  /** `null` clears the mask and restores the full channel ownership. */
  mask?: CharacterActionEvent['mask'] | null;
  fadeInMs?: number | null;
  fadeOutMs?: number | null;
  reverse?: boolean | null;
}

/** The seven optional blend/composition fields `setCharacterActionEventBlend` owns. */
const CHARACTER_ACTION_BLEND_KEYS = [
  'weight',
  'blendMode',
  'priority',
  'mask',
  'fadeInMs',
  'fadeOutMs',
  'reverse',
] as const;

/**
 * #1522/#1523: rewrite the NLA stacking of one existing segment. The action
 * definition, its instance scope and every other field are preserved, so a
 * blend edit can never leak into the shared or private action source.
 */
export function setCharacterActionEventBlend(
  project: Project,
  shotId: string,
  layerId: string,
  eventId: string,
  input: CharacterActionEventBlendInput,
): Project {
  const { shot, characterId } = selectedCharacterShot(project, shotId, layerId);
  const existing = shot.timelineEvents.find((event): event is CharacterActionEvent =>
    event.id === eventId && event.type === 'character-action' && event.layerId === layerId);
  if (!existing) throw new Error('该角色动作段已不存在。');
  const character = project.characters.find((candidate) => candidate.id === characterId);
  const adaptive = character?.mode === 'adaptive-parts' ? character : undefined;
  // `undefined` keeps the persisted value, `null` really removes the optional
  // property, and any other value sets it. Deleting instead of writing
  // `undefined` keeps the persisted event byte-identical to one authored
  // without that parameter.
  const nextEvent: Record<string, unknown> = { ...existing };
  for (const key of CHARACTER_ACTION_BLEND_KEYS) {
    const value = input[key] === undefined ? existing[key] : input[key];
    if (value === undefined || value === null) delete nextEvent[key];
    else nextEvent[key] = value;
  }
  const next = TimelineEventSchema.parse(nextEvent) as CharacterActionEvent;
  if (JSON.stringify(next) === JSON.stringify(existing)) return project;
  const action = adaptive?.actions?.find((entry) => entry.id === next.actionId);
  if (adaptive && action && 'kind' in action) {
    const conflict = shot.timelineEvents.find((candidate) => {
      if (candidate.type !== 'character-action' || candidate.layerId !== layerId || candidate.id === eventId) {
        return false;
      }
      const event = candidate as CharacterActionEvent;
      if (!(event.startMs < next.endMs && next.startMs < event.endMs)) return false;
      const otherAction = adaptive.actions?.find((entry) => entry.id === event.actionId);
      if (!otherAction || !('kind' in otherAction)) return true;
      return characterActionSegmentsCompete({
        action,
        priority: next.priority ?? 0,
        blendMode: next.blendMode ?? 'override',
        weight: next.weight ?? 1,
        ...(next.mask ? { mask: next.mask } : {}),
      }, {
        action: otherAction,
        priority: event.priority ?? 0,
        blendMode: event.blendMode ?? 'override',
        weight: event.weight ?? 1,
        ...(event.mask ? { mask: event.mask } : {}),
      }, adaptive);
    });
    if (conflict) throw new Error('同一优先级的两段覆盖动作不能作用在同一部件上，请调整优先级或作用部件。');
  }
  return replaceShot(project, {
    ...shot,
    timelineEvents: shot.timelineEvents.map((event) => event.id === eventId ? next : event),
  });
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
