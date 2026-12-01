import {
  applyTargetKeyMoves,
  compositeKeyTimesForTarget,
  deleteTargetKeyAtTime,
  evaluateTargetMotionValues,
  hasTargetOutgoingInterval,
  planTargetKeysRetime,
  setTargetKeyEasing,
  targetCompositeKeyEasing,
  type TargetRetimePolicy,
} from '../animation-track-ops';
import { characterFaceAndMouthPartIds } from '../character-part-animation';
import {
  characterBoneAllowsPoseTranslation,
  characterBoneTargetRef,
  clampCharacterBonePoseRotation,
} from '../character-bone-pose';
import {
  CHARACTER_ACTION_SOURCE_MAX_RATE,
  CHARACTER_ACTION_SOURCE_MIN_RATE,
  CHARACTER_PART_MAX_SCALE,
  CHARACTER_PART_MIN_SCALE,
} from '../constants';
import {
  characterActionSourceBoneKeyFrameTimes,
  characterActionSourceExtentMs,
  characterActionSourceFrameShotTime,
  characterActionSourceKeyFrameTimes,
  isCharacterActionSourceFrameEditable,
  resolveCharacterActionSourceMapping,
  resolveCharacterActionSourceSample,
  type CharacterActionSourceKeyIdentity,
  type CharacterActionSourceMapping,
} from '../character-action-source-time';
import {
  type AnimationKey,
  type AnimationProperty,
  type AnimationTrack,
} from '../models/animationCore';
import {
  LayeredCharacterActionSchema,
  type AdaptivePartsCharacter,
  type CharacterAction,
  type LayeredCharacterAction,
} from '../models/character';
import { ProjectSchema, type Project } from '../models/project';
import type { Shot } from '../models/shot';
import type { CharacterActionEvent } from '../models/timeline-event';
import type { Layer } from '../models/layer';
import { TIMELINE_FPS, frameTimeMs, isValidFrameTime } from '../timeline/frame-grid';

/** Upper bound shared with the existing layered-action authoring entry. */
const MAX_ACTION_NAME_LENGTH = 64;
const MAX_CHARACTER_ACTIONS = 64;
const INSTANCE_COPY_SUFFIX = ' 副本';

export interface CharacterActionInstanceAddress {
  shotId: string;
  layerId: string;
  eventId: string;
}

export interface CharacterActionInstanceDuplicateResult {
  project: Project;
  actionId: string;
}

/**
 * Explicit editing context for an instance-scoped action copy. Threading this
 * through the existing pose/IK services keeps writes anchored in action-local
 * time without introducing global state.
 */
export interface CharacterActionInstanceEdit {
  actionId: string;
  /**
   * #1507 G1: when a stored selection/gesture identity is threaded back in, the
   * event it was captured from must still be the event under the playhead. A
   * shared private copy can be referenced by several segments, so the action id
   * alone cannot distinguish them.
   */
  eventId?: string;
  /**
   * Historically `shotTimeMs - event.startMs`, matching the evaluated
   * layered-action time. Since #1492 this is the action SOURCE clock; the
   * explicit `sourceTimeMs` field is preferred when provided.
   *
   * #1530 F01: omitted for a display/selection context that names the segment
   * but not a source time; the resolver then samples that segment's source
   * clock at the requested Shot time instead of forcing one.
   */
  localTimeMs?: number;
  /** Explicit source-local time for a non-Shot sampling context. */
  sourceTimeMs?: number;
}

export interface ResolvedCharacterActionInstanceEdit
  extends CharacterActionInstanceEdit {
  /** Always resolved: the segment's source clock at the requested Shot time. */
  localTimeMs: number;
  event: CharacterActionEvent;
  action: LayeredCharacterAction;
  layerId: string;
  /** Continuous source clock consumed by formal playback (same as localTimeMs). */
  sourceTimeMs: number;
  /** Nearest authored source frame for editing display and key writes. */
  sourceFrameIndex: number;
  sourceFrameTimeMs: number;
  loopIndex: number;
  holding: boolean;
  mapping?: CharacterActionSourceMapping;
  /** Set when the persisted authored source window cannot be honoured. */
  sourceMappingError?: string;
}

/** True when `action` is an instance-editable copy bound to this Character Layer. */
export function isCharacterActionInstanceCopyForLayer(
  action: CharacterAction | undefined,
  layerId: string,
): action is LayeredCharacterAction {
  return Boolean(
    action && 'kind' in action && action.instanceScope?.layerId === layerId,
  );
}

function selectedCharacterShot(
  project: Project,
  shotId: string,
  layerId: string,
): { shot: Project['shots'][number]; layer: Layer; character: AdaptivePartsCharacter } {
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === layerId);
  if (!shot || !layer || layer.source.kind !== 'character') {
    throw new Error('请选择镜头中的角色图层。');
  }
  if (layer.locked) throw new Error('该角色图层已锁定。');
  const characterId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = project.characters.find(
    (candidate) => candidate.id === characterId,
  );
  if (character?.mode !== 'adaptive-parts') {
    throw new Error('请先为分件角色编排部件动作。');
  }
  return { shot, layer, character };
}

function actionEventOnLayer(
  shot: Project['shots'][number],
  layerId: string,
  eventId: string,
): CharacterActionEvent {
  const event = shot.timelineEvents.find(
    (candidate): candidate is CharacterActionEvent =>
      candidate.id === eventId &&
      candidate.type === 'character-action' &&
      candidate.layerId === layerId,
  );
  if (!event) throw new Error('该角色动作段已不存在。');
  return event;
}

function replaceCharacterActions(
  project: Project,
  character: AdaptivePartsCharacter,
  actions: CharacterAction[],
): Project {
  return ProjectSchema.parse({
    ...project,
    characters: project.characters.map((candidate) => candidate.id === character.id
      ? { ...character, actions }
      : candidate),
  });
}

/**
 * Replaces Character actions and one Shot atomically so reference validation
 * never observes the event/action pair mid-update.
 */
function replaceCharacterActionsAndShot(
  project: Project,
  character: AdaptivePartsCharacter,
  actions: CharacterAction[],
  shot: Project['shots'][number],
): Project {
  return ProjectSchema.parse({
    ...project,
    characters: project.characters.map((candidate) => candidate.id === character.id
      ? { ...character, actions }
      : candidate),
    shots: project.shots.map((candidate) => candidate.id === shot.id ? shot : candidate),
  });
}

/** Unique, name-length-bounded display name for an instance copy. */
export function instanceCharacterActionCopyName(
  sourceName: string,
  takenNames: ReadonlySet<string>,
): string {
  const base = sourceName.trim() || '动作';
  for (let index = 0; index < MAX_CHARACTER_ACTIONS; index += 1) {
    const suffix = index === 0 ? INSTANCE_COPY_SUFFIX : `${INSTANCE_COPY_SUFFIX} ${index + 1}`;
    const head = base.slice(0, Math.max(1, MAX_ACTION_NAME_LENGTH - suffix.length)).trimEnd();
    const candidate = `${head}${suffix}`;
    if (!takenNames.has(candidate.toLocaleLowerCase())) return candidate;
  }
  throw new Error('无法生成不重复的动作副本名称。');
}

/**
 * Copies a shared layered action into an independent, instance-scoped copy and
 * repoints only this one action event to it. The source action and every other
 * event/layer stay untouched. Duplicating a segment that already uses a copy
 * for this same layer is idempotent (returns the untouched project).
 */
export function duplicateCharacterActionForInstance(
  project: Project,
  address: CharacterActionInstanceAddress,
  createId: () => string = () => crypto.randomUUID(),
): CharacterActionInstanceDuplicateResult {
  const { shot, layer, character } = selectedCharacterShot(
    project,
    address.shotId,
    address.layerId,
  );
  const event = actionEventOnLayer(shot, layer.id, address.eventId);
  const actions = character.actions ?? [];
  const source = actions.find((candidate) => candidate.id === event.actionId);
  if (!source) throw new Error('该动作不属于当前角色。');
  if (!('kind' in source)) {
    throw new Error('整图动作不支持局部修改，请先改用分件动作。');
  }
  if (source.instanceScope) {
    if (source.instanceScope.layerId !== layer.id) {
      throw new Error('该动作副本属于其他图层，不能再次绑定。');
    }
    if (!isActionReferenced(project, source.id, event.id)) {
      // Already an independent copy used only by this event: keep it unchanged.
      return { project, actionId: source.id };
    }
    // #1492: several events share this private copy and the user explicitly
    // edits only the current segment. Clone again from the actual reference,
    // rebind only this event and keep the original shared origin.
    if (actions.length >= MAX_CHARACTER_ACTIONS) {
      throw new Error('一个角色最多可保存 64 个动作。');
    }
    const reclone = structuredClone(source);
    reclone.id = createId();
    reclone.name = instanceCharacterActionCopyName(
      source.name,
      new Set(actions.map((action) => action.name.toLocaleLowerCase())),
    );
    reclone.originActionId = source.originActionId;
    reclone.instanceScope = { layerId: layer.id };
    return {
      project: replaceCharacterActionsAndShot(project, character, [...actions, LayeredCharacterActionSchema.parse(reclone)], {
        ...shot,
        timelineEvents: shot.timelineEvents.map((candidate) =>
          candidate.id === event.id ? { ...event, actionId: reclone.id } : candidate,
        ),
      }),
      actionId: reclone.id,
    };
  }
  if (actions.length >= MAX_CHARACTER_ACTIONS) {
    throw new Error('一个角色最多可保存 64 个动作。');
  }

  const copy = structuredClone(source);
  copy.id = createId();
  copy.name = instanceCharacterActionCopyName(
    source.name,
    new Set(actions.map((action) => action.name.toLocaleLowerCase())),
  );
  copy.originActionId = source.id;
  copy.instanceScope = { layerId: layer.id };

  const nextActions = [...actions, LayeredCharacterActionSchema.parse(copy)];
  return {
    project: replaceCharacterActionsAndShot(project, character, nextActions, {
      ...shot,
      timelineEvents: shot.timelineEvents.map((candidate) =>
        candidate.id === event.id ? { ...event, actionId: copy.id } : candidate,
      ),
    }),
    actionId: copy.id,
  };
}

function isActionReferenced(
  project: Project,
  actionId: string,
  ignoredEventId: string,
): boolean {
  return project.shots.some((shot) => shot.timelineEvents.some(
    (event) =>
      event.id !== ignoredEventId &&
      event.type === 'character-action' &&
      event.actionId === actionId,
  ));
}

/**
 * Restores the shared action reference for one action event. The instance copy
 * is removed only when no other event still references it.
 */
export function revertCharacterActionForInstance(
  project: Project,
  address: CharacterActionInstanceAddress,
): Project {
  const { shot, layer, character } = selectedCharacterShot(
    project,
    address.shotId,
    address.layerId,
  );
  const event = actionEventOnLayer(shot, layer.id, address.eventId);
  const actions = character.actions ?? [];
  const copy = actions.find((candidate) => candidate.id === event.actionId);
  if (!copy || !('kind' in copy)) throw new Error('当前动作段不是独立副本，无需恢复。');
  if (!copy.instanceScope) throw new Error('当前动作段不是独立副本，无需恢复。');
  const origin = copy.originActionId
    ? actions.find((candidate) => candidate.id === copy.originActionId)
    : undefined;
  if (!origin) throw new Error('找不到原始共享动作，无法恢复。');

  const nextActions = isActionReferenced(project, copy.id, event.id)
    ? actions
    : actions.filter((candidate) => candidate.id !== copy.id);
  return replaceCharacterActionsAndShot(project, character, nextActions, {
    ...shot,
    timelineEvents: shot.timelineEvents.map((candidate) =>
      candidate.id === event.id ? { ...event, actionId: origin.id } : candidate,
    ),
  });
}

/**
 * Resolves the active instance-scoped copy edit for this layer/time, if any.
 * Shared actions deliberately resolve to `undefined` so the existing layer-clip
 * write path keeps its historical behavior.
 */
export function resolveCharacterActionInstanceEdit(
  project: Project,
  shotId: string,
  layerId: string,
  timeMs: number,
): ResolvedCharacterActionInstanceEdit | undefined {
  return resolveCharacterActionInstanceEditForInput(project, { shotId, layerId, timeMs });
}

/**
 * Prefers an explicitly threaded editing context while still validating it
 * against the current project data and event ownership.
 *
 * Event resolution is segment-exact:
 * - An explicit `actionEdit.eventId` wins and is the only event consulted. It
 *   must be a `character-action` event on this layer that is active at
 *   `timeMs`; a stale, foreign, inactive or unknown id resolves to `undefined`
 *   and never falls back to another segment.
 * - Without an event id, an explicit `actionEdit.actionId` selects the first
 *   active event on this layer (timeline order) that references that copy; no
 *   matching active event also resolves to `undefined`.
 * - With no explicit edit context the historical compatible default is kept:
 *   the first active `character-action` event on this layer in
 *   `shot.timelineEvents` order.
 *
 * After resolution the action must still be an instance copy owned by this
 * layer. An explicit `sourceTimeMs` (or `localTimeMs`) forces that source time;
 * an explicit identity WITHOUT a source time samples the selected segment's
 * source clock at `timeMs`, which is the display/selection context (#1530 F01).
 */
export function resolveCharacterActionInstanceEditForInput(
  project: Project,
  input: {
    shotId: string;
    layerId: string;
    timeMs: number;
    actionEdit?: CharacterActionInstanceEdit;
  },
): ResolvedCharacterActionInstanceEdit | undefined {
  const shot = project.shots.find((candidate) => candidate.id === input.shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === input.layerId);
  const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  if (!shot || !layer || !characterId) return undefined;
  const character = project.characters.find(
    (candidate) => candidate.id === characterId,
  );
  if (character?.mode !== 'adaptive-parts') return undefined;
  const activeEvents = shot.timelineEvents.filter(
    (candidate): candidate is CharacterActionEvent =>
      candidate.type === 'character-action' &&
      candidate.layerId === layer.id &&
      candidate.startMs <= input.timeMs &&
      input.timeMs < candidate.endMs,
  );
  const actionEdit = input.actionEdit;
  const event = actionEdit?.eventId !== undefined
    ? activeEvents.find((candidate) => candidate.id === actionEdit.eventId)
    : actionEdit?.actionId !== undefined
      ? activeEvents.find((candidate) => candidate.actionId === actionEdit.actionId)
      : activeEvents[0];
  if (!event) return undefined;
  const action = character.actions?.find((candidate) => candidate.id === event.actionId);
  if (!isCharacterActionInstanceCopyForLayer(action, layer.id)) return undefined;
  if (input.actionEdit) {
    if (input.actionEdit.actionId !== action.id) return undefined;
    if (input.actionEdit.eventId !== undefined && input.actionEdit.eventId !== event.id) {
      return undefined;
    }
    const requestedSourceTimeMs = input.actionEdit.sourceTimeMs ?? input.actionEdit.localTimeMs;
    // #1530 F01: a named segment without a source time is a display/selection
    // context; sample this segment below instead of forcing another time.
    if (requestedSourceTimeMs !== undefined) {
      if (!Number.isFinite(requestedSourceTimeMs) || requestedSourceTimeMs < 0) return undefined;
      const mappingResult = resolveCharacterActionSourceMapping(event, action);
      const sourceFrameIndex = Math.max(0, Math.round((requestedSourceTimeMs * TIMELINE_FPS) / 1_000));
      return {
        actionId: action.id,
        localTimeMs: requestedSourceTimeMs,
        sourceTimeMs: requestedSourceTimeMs,
        sourceFrameIndex,
        sourceFrameTimeMs: frameTimeMs(sourceFrameIndex),
        loopIndex: 0,
        holding: false,
        ...(mappingResult.supported
          ? { mapping: mappingResult.mapping }
          : { sourceMappingError: mappingResult.reason }),
        event,
        action,
        layerId: layer.id,
      };
    }
  }
  const sample = resolveCharacterActionSourceSample(event, action, input.timeMs);
  if (!sample) {
    const mappingResult = resolveCharacterActionSourceMapping(event, action);
    return {
      actionId: action.id,
      localTimeMs: input.timeMs - event.startMs,
      sourceTimeMs: input.timeMs - event.startMs,
      sourceFrameIndex: Math.max(0, Math.round(((input.timeMs - event.startMs) * TIMELINE_FPS) / 1_000)),
      sourceFrameTimeMs: frameTimeMs(Math.max(0, Math.round(((input.timeMs - event.startMs) * TIMELINE_FPS) / 1_000))),
      loopIndex: 0,
      holding: false,
      sourceMappingError: mappingResult.supported ? '源时间无法解析。' : mappingResult.reason,
      event,
      action,
      layerId: layer.id,
    };
  }
  return {
    actionId: action.id,
    localTimeMs: sample.continuousSourceTimeMs,
    sourceTimeMs: sample.continuousSourceTimeMs,
    sourceFrameIndex: sample.sourceFrameIndex,
    sourceFrameTimeMs: sample.sourceFrameTimeMs,
    loopIndex: sample.loopIndex,
    holding: sample.holding,
    mapping: sample.mapping,
    event,
    action,
    layerId: layer.id,
  };
}

/** Persisted 24 fps source frame index for a source time. */
function actionSourceFrameIndex(sourceTimeMs: number): number {
  return Math.round((sourceTimeMs * TIMELINE_FPS) / 1_000);
}

/**
 * Insert or update one source-local action key. An existing track keeps its
 * keys sorted; a new track always materializes the 0 ms seed key so the layered
 * action schema invariant (`keys[0].timeMs === 0`, at least two keys) holds.
 */
function upsertInstanceActionTrack(
  tracks: LayeredCharacterAction['tracks'],
  partId: string,
  property: AnimationProperty,
  sourceTimeMs: number,
  value: number,
  seedValue: number,
  sourceExtentMs: number,
): LayeredCharacterAction['tracks'] {
  const index = tracks.findIndex(
    (track) => track.partId === partId && track.property === property,
  );
  if (index >= 0) {
    const track = tracks[index]!;
    const existing = track.keys.find((key) => key.timeMs === sourceTimeMs);
    const nextKey: AnimationKey = {
      timeMs: sourceTimeMs,
      value,
      interpolationToNext: existing?.interpolationToNext ?? 'linear',
    };
    const nextTracks = [...tracks];
    nextTracks[index] = {
      ...track,
      keys: [
        ...track.keys.filter((key) => key.timeMs !== sourceTimeMs),
        nextKey,
      ].sort((left, right) => left.timeMs - right.timeMs),
    };
    return nextTracks;
  }
  // A layered action track requires at least two keys, the first at 0 ms. The
  // 0 ms key is seeded from the mapped source-0 pose (never from the trimmed
  // segment start, which must not impersonate the original source initial
  // value). A new track that starts at 0 ms keeps a constant terminal key.
  const actionEndMs = Math.max(frameTimeMs(1), sourceExtentMs);
  const keys: AnimationKey[] = sourceTimeMs === 0
    ? [
        { timeMs: 0, value, interpolationToNext: 'linear' },
        { timeMs: Math.max(actionEndMs, frameTimeMs(1)), value, interpolationToNext: 'linear' },
      ]
    : [
        { timeMs: 0, value: seedValue, interpolationToNext: 'linear' },
        { timeMs: sourceTimeMs, value, interpolationToNext: 'linear' },
      ];
  return [...tracks, { partId, property, keys }];
}

/**
 * Writes Part transform values into the instance copy's action tracks at
 * action-local time. This is the data actually consumed by layered-action
 * playback; the layer `animationClip` is never touched.
 */
export function writeCharacterActionInstanceValues(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
  changes: Partial<Record<AnimationProperty, number>>,
): Project {
  if (edit.sourceMappingError) {
    throw new Error(`当前动作段的源时间范围无效：${edit.sourceMappingError}`);
  }
  const {
    shot,
    layer,
    character,
    event,
    action: currentAction,
    mapping,
  } = currentInstanceEditContext(project, edit);
  const protectedPartIds = characterFaceAndMouthPartIds(character);
  if (protectedPartIds.has(partId)) {
    throw new Error('脸部和嘴型部件由表情系统控制，不能写入动作副本。');
  }
  const part = character.parts.find((candidate) => candidate.partId === partId);
  if (!part) throw new Error('角色默认姿势中已没有此部件。');
  if (!part.visible) throw new Error('无法编辑此动画部件。');

  const sourceFrameIndex = actionSourceFrameIndex(edit.sourceFrameTimeMs);
  if (!isCharacterActionSourceFrameEditable(mapping, sourceFrameIndex)) {
    throw new Error('源关键帧不在可编辑的源时间范围内。');
  }
  const sourceTimeMs = frameTimeMs(sourceFrameIndex);
  const clipTracks = layer.animationClip?.version === 1 ? layer.animationClip.tracks : [];
  // The 0 ms seed key represents the un-overridden pose at the Shot time that
  // maps to source 0. For a trimmed source window that Shot time lies before
  // the segment start, so the trimmed start cannot masquerade as source 0.
  const seedShotTimeMs = Math.round(
    event.startMs - mapping.sourceStartMs / mapping.playbackRate,
  );
  const seed = evaluateTargetMotionValues(
    clipTracks,
    { kind: 'character-part', layerId: layer.id, partId },
    Math.max(0, Math.min(shot.durationMs, seedShotTimeMs)),
  );
  const sourceExtentMs = characterActionSourceExtentMs(currentAction);

  let tracks = currentAction.tracks;
  for (const [property, rawValue] of Object.entries(changes) as [
    AnimationProperty,
    number | undefined,
  ][]) {
    if (rawValue === undefined) continue;
    if (!Number.isFinite(rawValue)) throw new Error('请输入有效的变换数值。');
    if (
      (property === 'transform.scaleX' || property === 'transform.scaleY') &&
      (rawValue < CHARACTER_PART_MIN_SCALE || rawValue > CHARACTER_PART_MAX_SCALE)
    ) {
      throw new Error(
        `缩放范围为 ${CHARACTER_PART_MIN_SCALE * 100}%～${CHARACTER_PART_MAX_SCALE * 100}%。`,
      );
    }
    tracks = upsertInstanceActionTrack(
      tracks,
      partId,
      property,
      sourceTimeMs,
      rawValue,
      seed[property],
      sourceExtentMs,
    );
  }
  const nextAction = LayeredCharacterActionSchema.parse({ ...currentAction, tracks });
  return replaceCharacterActions(
    project,
    character,
    (character.actions ?? []).map((candidate) =>
      candidate.id === nextAction.id ? nextAction : candidate,
    ),
  );
}

function resolveEditOwner(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
): { shot: Shot; layer: Layer; character: AdaptivePartsCharacter; event: CharacterActionEvent } {
  const shot = project.shots.find((candidate) =>
    candidate.layers.some((entry) => entry.id === edit.layerId),
  );
  const layer = shot?.layers.find((candidate) => candidate.id === edit.layerId);
  const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  if (!shot || !layer || !characterId) throw new Error('该角色动作段已不存在。');
  if (layer.locked) throw new Error('该角色图层已锁定。');
  const character = project.characters.find(
    (candidate) => candidate.id === characterId,
  );
  if (character?.mode !== 'adaptive-parts') {
    throw new Error('请先为分件角色编排部件动作。');
  }
  const event = shot.timelineEvents.find(
    (candidate): candidate is CharacterActionEvent =>
      candidate.id === edit.event.id &&
      candidate.type === 'character-action' &&
      candidate.layerId === layer.id,
  );
  if (!event) throw new Error('该角色动作段已不存在。');
  return { shot, layer, character, event };
}

interface CurrentInstanceEditContext {
  shot: Shot;
  layer: Layer;
  character: AdaptivePartsCharacter;
  event: CharacterActionEvent;
  action: LayeredCharacterAction;
  mapping: CharacterActionSourceMapping;
}

/**
 * Re-resolve an instance edit against the current project before a late write.
 * The event must still reference the same action and the action tracks must be
 * byte-identical to the snapshot the edit was resolved from; otherwise a drag
 * that finished after an event/action/undo change would silently write the
 * wrong copy.
 */
function currentInstanceEditContext(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
): CurrentInstanceEditContext {
  const { shot, layer, character, event } = resolveEditOwner(project, edit);
  if (event.actionId !== edit.actionId) {
    throw new Error('动作段引用已变化，请重新选择后再操作。');
  }
  const action = (character.actions ?? []).find((candidate) => candidate.id === edit.actionId);
  if (!action || !('kind' in action) || !isCharacterActionInstanceCopyForLayer(action, layer.id)) {
    throw new Error('当前动作段已不是独立副本，请重新选择。');
  }
  // #1534: the stale-write snapshot covers Part AND Bone source keys, so a late
  // drag against a changed Bone track is rejected like a Part one.
  if (JSON.stringify([action.tracks, action.boneTracks ?? []]) !==
      JSON.stringify([edit.action.tracks, edit.action.boneTracks ?? []])) {
    throw new Error('动作关键帧已变化，请重新选择后再操作。');
  }
  const mappingResult = resolveCharacterActionSourceMapping(event, action);
  if (!mappingResult.supported) {
    throw new Error(`当前动作段的源时间范围无效：${mappingResult.reason}`);
  }
  return { shot, layer, character, event, action, mapping: mappingResult.mapping };
}

/** Editing address with an optional stale-write guard on the event's action. */
export interface CharacterActionSourceEditAddress extends CharacterActionInstanceAddress {
  /** When present, the event must still reference this action definition. */
  expectedActionId?: string;
}

interface CharacterActionSourceEditContext {
  shot: Shot;
  layer: Layer;
  character: AdaptivePartsCharacter;
  event: CharacterActionEvent;
  action: LayeredCharacterAction;
}

/**
 * Validate the event / action / layer / stale-reference chain before any source
 * time write. Late writes against a re-pointed event are rejected instead of
 * mutating an unrelated segment.
 */
function sourceEditContext(
  project: Project,
  address: CharacterActionSourceEditAddress,
): CharacterActionSourceEditContext {
  const { shot, layer, character } = selectedCharacterShot(
    project,
    address.shotId,
    address.layerId,
  );
  const event = actionEventOnLayer(shot, layer.id, address.eventId);
  if (address.expectedActionId && address.expectedActionId !== event.actionId) {
    throw new Error('动作段引用已变化，请重新选择后再操作。');
  }
  const action = character.actions?.find((candidate) => candidate.id === event.actionId);
  if (!action) throw new Error('该动作不属于当前角色。');
  if (!('kind' in action)) {
    throw new Error('整图动作不支持局部修改，请先改用分件动作。');
  }
  if (action.instanceScope && action.instanceScope.layerId !== layer.id) {
    throw new Error('该动作副本属于其他角色图层，不能在当前图层编辑。');
  }
  return { shot, layer, character, event, action };
}

function replaceCharacterActionEvent(
  project: Project,
  context: CharacterActionSourceEditContext,
  patch: Partial<Pick<CharacterActionEvent,
    'sourceStartMs' | 'sourceEndMs' | 'playbackRate' | 'loop' | 'reverse'>>,
): Project {
  const nextEvent: Record<string, unknown> = { ...context.event };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete nextEvent[key];
    else nextEvent[key] = value;
  }
  return replaceShot(project, {
    ...context.shot,
    timelineEvents: context.shot.timelineEvents.map((candidate) =>
      candidate.id === context.event.id
        ? (nextEvent as unknown as CharacterActionEvent)
        : candidate),
  });
}

function replaceShot(project: Project, shot: Shot): Project {
  return ProjectSchema.parse({
    ...project,
    shots: project.shots.map((candidate) => candidate.id === shot.id ? shot : candidate),
  });
}

/**
 * Trim the source window referenced by one action event. Only the event's
 * source fields change: the action definition, the Shot range and every other
 * event stay untouched. Layered playback consumes the window through the single
 * source-time resolver.
 */
export function setCharacterActionEventSourceRange(
  project: Project,
  address: CharacterActionSourceEditAddress,
  range: { sourceStartMs?: number; sourceEndMs?: number },
): Project {
  const context = sourceEditContext(project, address);
  const extentMs = characterActionSourceExtentMs(context.action);
  const sourceStartMs = range.sourceStartMs ?? 0;
  const sourceEndMs = range.sourceEndMs ?? extentMs;
  if (!Number.isInteger(sourceStartMs) || !isValidFrameTime(sourceStartMs) || sourceStartMs < 0 ||
      !Number.isInteger(sourceEndMs) || !isValidFrameTime(sourceEndMs) || sourceEndMs <= sourceStartMs) {
    throw new Error('源片段时间范围无效：起止时间必须在源帧网格上且结束晚于开始。');
  }
  if (sourceStartMs >= extentMs || sourceEndMs > extentMs) {
    throw new Error('源片段超出动作源范围，请重新选择。');
  }
  if (context.event.sourceStartMs === sourceStartMs &&
      (context.event.sourceEndMs ?? extentMs) === sourceEndMs) {
    return project;
  }
  return replaceCharacterActionEvent(project, context, {
    sourceStartMs,
    sourceEndMs,
  });
}

/** Change only the positive source-to-Shot playback mapping of one event. */
export function setCharacterActionEventPlaybackRate(
  project: Project,
  address: CharacterActionSourceEditAddress,
  playbackRate: number,
): Project {
  const context = sourceEditContext(project, address);
  if (!Number.isFinite(playbackRate) ||
      playbackRate < CHARACTER_ACTION_SOURCE_MIN_RATE ||
      playbackRate > CHARACTER_ACTION_SOURCE_MAX_RATE) {
    throw new Error(
      `播放速率必须在 ${CHARACTER_ACTION_SOURCE_MIN_RATE * 100}%～${CHARACTER_ACTION_SOURCE_MAX_RATE * 100}% 之间。`,
    );
  }
  const otherAuthored = context.event.sourceStartMs !== undefined ||
    context.event.sourceEndMs !== undefined ||
    context.event.loop !== undefined;
  // A rate of 1 on an otherwise legacy event must not flip it into an authored
  // mapping (an authored mapping defaults its window to the action extent).
  if (playbackRate === 1 && !otherAuthored) {
    if (context.event.playbackRate === undefined) return project;
    return replaceCharacterActionEvent(project, context, { playbackRate: undefined });
  }
  if (context.event.playbackRate === playbackRate) return project;
  return replaceCharacterActionEvent(project, context, { playbackRate });
}

/** Toggle the half-open source loop of one event without touching its window. */
export function setCharacterActionEventLoop(
  project: Project,
  address: CharacterActionSourceEditAddress,
  loop: boolean,
): Project {
  const context = sourceEditContext(project, address);
  if (!loop) {
    if (context.event.loop === undefined) return project;
    return replaceCharacterActionEvent(project, context, { loop: undefined });
  }
  if (context.event.loop === true) return project;
  return replaceCharacterActionEvent(project, context, { loop: true });
}

/** Drop every additive source field, restoring the historical legacy clock. */
export function resetCharacterActionEventSourceMapping(
  project: Project,
  address: CharacterActionSourceEditAddress,
): Project {
  const context = sourceEditContext(project, address);
  if (context.event.sourceStartMs === undefined &&
      context.event.sourceEndMs === undefined &&
      context.event.playbackRate === undefined &&
      context.event.loop === undefined &&
      context.event.reverse === undefined) {
    return project;
  }
  return replaceCharacterActionEvent(project, context, {
    sourceStartMs: undefined,
    sourceEndMs: undefined,
    playbackRate: undefined,
    loop: undefined,
    reverse: undefined,
  });
}

/** One Part the current instance copy is allowed to pivot-calibrate. */
export interface CharacterActionPivotTarget {
  readonly partId: string;
  readonly name: string;
}

/**
 * #1492/1506: the Parts a pivot calibration UI may offer for one segment. The
 * same face/mouth protection and rotation/scale-track requirement as the
 * formal write path, so the UI never exposes an action that would be rejected.
 */
export function characterActionInstancePivotTargets(
  project: Project,
  address: CharacterActionSourceEditAddress,
): CharacterActionPivotTarget[] {
  const context = sourceEditContext(project, address);
  if (context.action.instanceScope?.layerId !== context.layer.id) {
    throw new Error('请先复制独立副本再校准枢轴。');
  }
  const protectedIds = characterFaceAndMouthPartIds(context.character);
  const mappedPartIds = new Set(context.action.tracks
    .filter((track) =>
      track.property === 'transform.rotationDeg' ||
      track.property === 'transform.scaleX' ||
      track.property === 'transform.scaleY')
    .map((track) => track.partId));
  return context.character.parts
    .filter((part) => mappedPartIds.has(part.partId) && part.visible && !protectedIds.has(part.partId))
    .map((part) => ({ partId: part.partId, name: part.displayName ?? part.partId }));
}

/**
 * True when one action segment references a private copy that other events in
 * this project also reference; the segment can then be re-cloned independently
 * without touching the other segments.
 */
export function isCharacterActionCopySharedByOtherEvents(
  project: Project,
  address: CharacterActionInstanceAddress,
): boolean {
  const { shot, layer, character } = selectedCharacterShot(
    project,
    address.shotId,
    address.layerId,
  );
  const event = actionEventOnLayer(shot, layer.id, address.eventId);
  const action = character.actions?.find((candidate) => candidate.id === event.actionId);
  if (!action || !('kind' in action) || !action.instanceScope) return false;
  return isActionReferenced(project, action.id, event.id);
}

/**
 * Calibrate the per-copy pivot through the existing `partPivotOffsets`
 * compensation matrix. This changes only this instance copy (all of its times
 * and loop cycles share the action tracks) and never the Character's global
 * Part pivots.
 */
export function calibrateCharacterActionInstancePivot(
  project: Project,
  address: CharacterActionSourceEditAddress,
  partId: string,
  offset: { x: number; y: number },
): Project {
  const context = sourceEditContext(project, address);
  if (context.action.instanceScope?.layerId !== context.layer.id) {
    throw new Error('请先复制独立副本再校准枢轴。');
  }
  if (!Number.isFinite(offset.x) || !Number.isFinite(offset.y) ||
      Math.abs(offset.x) > 1_000_000 || Math.abs(offset.y) > 1_000_000) {
    throw new Error('枢轴校准值无效。');
  }
  const part = context.character.parts.find((candidate) => candidate.partId === partId);
  if (!part) throw new Error('角色默认姿势中已没有此部件。');
  if (!part.visible) throw new Error('无法校准此部件的枢轴。');
  if (characterFaceAndMouthPartIds(context.character).has(partId)) {
    throw new Error('脸部和嘴型部件由表情系统控制，不能校准枢轴。');
  }
  const mapped = context.action.tracks.some((track) =>
    track.partId === partId &&
    (track.property === 'transform.rotationDeg' ||
      track.property === 'transform.scaleX' ||
      track.property === 'transform.scaleY'));
  if (!mapped) {
    throw new Error('该部件还没有旋转或缩放动作轨，无法校准枢轴。');
  }
  const nextOffsets = [
    ...(context.action.partPivotOffsets ?? []).filter((entry) => entry.partId !== partId),
    ...(offset.x === 0 && offset.y === 0 ? [] : [{ partId, offset: { x: offset.x, y: offset.y } }]),
  ];
  const nextAction = LayeredCharacterActionSchema.parse({
    ...context.action,
    partPivotOffsets: nextOffsets.length ? nextOffsets : undefined,
  });
  return replaceCharacterActions(
    project,
    context.character,
    (context.character.actions ?? []).map((candidate) =>
      candidate.id === nextAction.id ? nextAction : candidate),
  );
}

const SOURCE_RETIME_POLICY: TargetRetimePolicy = {
  disallowCrossingUnselected: true,
  messages: {
    emptySelection: '请先选择要移动的动作源关键帧。',
    duplicateSource: '存在重复的源动作关键帧时间。',
    sourceZeroProtected: '0 秒基础姿势关键帧不可移动。',
    targetZeroProtected: '关键帧不能移动到 0 秒基础姿势位置。',
    invalidSourceGrid: '源关键帧时间必须在源帧网格上。',
    invalidTargetGrid: '目标时间必须在源帧网格上。',
    missingSource: '找不到要移动的源关键帧。',
    duplicateTarget: '批量移动后关键帧时间发生重叠。',
    outOfShot: '目标时间不能超出动作源范围。',
    collision: '目标时间已存在动作关键帧。',
    crossUnselected: '源关键帧不能越过未选中的相邻关键帧。',
  },
};

function actionPartTargetRef(layerId: string, partId: string) {
  return { kind: 'character-part' as const, layerId, partId };
}

/** Thin adapter: action source tracks -> the shared AnimationCore track shape. */
function actionPartTracksAsAnimationTracks(
  action: LayeredCharacterAction,
  layerId: string,
  partId: string,
): AnimationTrack[] {
  return action.tracks
    .filter((track) => track.partId === partId)
    .map((track) => ({
      target: actionPartTargetRef(layerId, partId),
      property: track.property,
      keys: track.keys,
    }));
}

/** Thin adapter back to the layered-action source tracks, preserving order. */
function replaceActionPartTracks(
  action: LayeredCharacterAction,
  partId: string,
  nextTracks: readonly AnimationTrack[],
): LayeredCharacterAction['tracks'] {
  const byProperty = new Map<AnimationProperty, AnimationKey[]>();
  for (const track of nextTracks) {
    if (track.target.kind === 'character-part' && track.target.partId === partId) {
      byProperty.set(track.property, track.keys);
    }
  }
  const merged: LayeredCharacterAction['tracks'] = [];
  for (const track of action.tracks) {
    if (track.partId !== partId) {
      merged.push(track);
      continue;
    }
    const keys = byProperty.get(track.property);
    if (keys) {
      merged.push({ partId, property: track.property, keys });
      byProperty.delete(track.property);
    }
  }
  for (const [property, keys] of byProperty) merged.push({ partId, property, keys });
  return merged;
}

function requireSupportedMapping(
  edit: ResolvedCharacterActionInstanceEdit,
): CharacterActionSourceMapping {
  if (edit.sourceMappingError) {
    throw new Error(`当前动作段的源时间范围无效：${edit.sourceMappingError}`);
  }
  if (!edit.mapping) throw new Error('当前动作段没有可用的源时间映射。');
  return edit.mapping;
}

function sourceFrameAtShotTimeMs(
  edit: ResolvedCharacterActionInstanceEdit,
  shotTimeMs: number,
): { sourceFrameIndex: number; sourceFrameTimeMs: number } {
  const sample = resolveCharacterActionSourceSample(edit.event, edit.action, shotTimeMs);
  if (!sample) {
    const mappingResult = resolveCharacterActionSourceMapping(edit.event, edit.action);
    throw new Error(`当前动作段的源时间范围无效：${mappingResult.supported ? '源时间无法解析。' : mappingResult.reason}`);
  }
  return { sourceFrameIndex: sample.sourceFrameIndex, sourceFrameTimeMs: sample.sourceFrameTimeMs };
}

function actionSourceCompositeTimes(edit: ResolvedCharacterActionInstanceEdit, partId: string): number[] {
  return compositeKeyTimesForTarget(
    actionPartTracksAsAnimationTracks(edit.action, edit.layerId, partId),
    actionPartTargetRef(edit.layerId, partId),
  );
}

/** Composite source key times for one Part; the lane renders these as markers. */
export function characterActionInstanceKeyTimes(
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
): number[] {
  return actionSourceCompositeTimes(edit, partId).filter((timeMs) => timeMs > 0);
}

export function characterActionInstanceHasOutgoingInterval(
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
  sourceFrameTimeMs: number,
): boolean {
  return hasTargetOutgoingInterval(
    actionPartTracksAsAnimationTracks(edit.action, edit.layerId, partId),
    actionPartTargetRef(edit.layerId, partId),
    sourceFrameTimeMs,
  );
}

export function characterActionInstanceCompositeKeyEasing(
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
  sourceFrameTimeMs: number,
) {
  return targetCompositeKeyEasing(
    actionPartTracksAsAnimationTracks(edit.action, edit.layerId, partId),
    actionPartTargetRef(edit.layerId, partId),
    sourceFrameTimeMs,
  );
}

function storeActionPartTracks(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
  nextTracks: readonly AnimationTrack[],
): Project {
  // Re-validate the event/action reference and the source snapshot before the
  // atomic replacement, so a late drag can never write a re-pointed segment.
  const { character, action: current } = currentInstanceEditContext(project, edit);
  const nextAction = LayeredCharacterActionSchema.parse({
    ...current,
    tracks: replaceActionPartTracks(current, partId, nextTracks),
  });
  return replaceCharacterActions(
    project,
    character,
    (character.actions ?? []).map((candidate) =>
      candidate.id === nextAction.id ? nextAction : candidate),
  );
}

/** One editable source key of a Part with its current Shot projection. */
export interface CharacterActionInstanceKeyRef extends CharacterActionSourceKeyIdentity {
  readonly partId: string;
  readonly layerId: string;
  /** Shot projection inside the current loop cycle (display only). */
  readonly shotTimeMs: number;
}

/**
 * #1506 F7: the lane marker identity. The Shot time is a projection only; the
 * event/action/source-frame (plus the displayed loop cycle) is the real key
 * address every edit uses.
 */
export function characterActionInstanceKeyRefs(
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
): CharacterActionInstanceKeyRef[] {
  const mapping = requireSupportedMapping(edit);
  const refs: CharacterActionInstanceKeyRef[] = [];
  const seen = new Set<string>();
  for (const keyTimeMs of characterActionSourceKeyFrameTimes(edit.action, partId, mapping)) {
    const sourceFrameIndex = actionSourceFrameIndex(keyTimeMs);
    const sourceFrameTimeMs = frameTimeMs(sourceFrameIndex);
    const identity = `${sourceFrameTimeMs}`;
    if (seen.has(identity)) continue;
    if (!isCharacterActionSourceFrameEditable(mapping, sourceFrameIndex)) continue;
    const shotTimeMs = characterActionSourceFrameShotTime(
      edit.event,
      mapping,
      sourceFrameIndex,
      edit.loopIndex,
    );
    if (shotTimeMs === null) continue;
    seen.add(identity);
    refs.push({
      eventId: edit.event.id,
      actionId: edit.action.id,
      partId,
      layerId: edit.layerId,
      sourceFrameIndex,
      sourceFrameTimeMs,
      loopIndex: edit.loopIndex,
      shotTimeMs,
    });
  }
  return refs.sort(
    (left, right) => left.shotTimeMs - right.shotTimeMs || left.sourceFrameTimeMs - right.sourceFrameTimeMs,
  );
}

/**
 * Delete all source keys of one Part at a resolved source frame. The 0 ms seed
 * and "at least two keys" invariant are preserved; the Layer clip is never
 * touched.
 */
export function deleteCharacterActionInstanceKeyAtSourceFrame(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
  sourceFrameTimeMs: number,
): Project {
  const context = currentInstanceEditContext(project, edit);
  const sourceFrameIndex = actionSourceFrameIndex(sourceFrameTimeMs);
  if (!isCharacterActionSourceFrameEditable(context.mapping, sourceFrameIndex)) {
    throw new Error('源关键帧不在可编辑的源时间范围内。');
  }
  const targetTimeMs = frameTimeMs(sourceFrameIndex);
  if (targetTimeMs === 0) throw new Error('0 秒基础姿势关键帧不可删除。');
  const target = actionPartTargetRef(context.layer.id, partId);
  const tracks = actionPartTracksAsAnimationTracks(context.action, context.layer.id, partId);
  if (!compositeKeyTimesForTarget(tracks, target).includes(targetTimeMs)) {
    throw new Error('找不到要删除的源动作关键帧。');
  }
  const next = deleteTargetKeyAtTime(tracks, target, targetTimeMs, {
    protectedBaseMessage: '0 秒基础姿势关键帧不可删除。',
    missingMessage: '找不到要删除的源动作关键帧。',
  });
  const extentMs = characterActionSourceExtentMs(context.action);
  const normalized = next.map((track) => {
    if (track.keys.length >= 2) return track;
    const [only] = track.keys;
    if (!only) {
      return { ...track, keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
        { timeMs: Math.max(frameTimeMs(1), extentMs), value: 0, interpolationToNext: 'linear' as const }] };
    }
    const tailTime = Math.max(frameTimeMs(1), extentMs, only.timeMs + frameTimeMs(1));
    return {
      ...track,
      keys: [
        only,
        { timeMs: tailTime, value: only.value, interpolationToNext: 'linear' as const },
      ],
    };
  });
  if (normalized.every((track, index) => track === tracks[index])) return project;
  return storeActionPartTracks(project, edit, partId, normalized);
}

/** Backwards-compatible wrapper addressing the key resolved on the edit. */
export function deleteCharacterActionInstanceKey(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
): Project {
  return deleteCharacterActionInstanceKeyAtSourceFrame(
    project,
    edit,
    partId,
    edit.sourceFrameTimeMs,
  );
}

/** Validate a source-frame batch against the mapping's editable window. */
function editableSourceFrameTimes(
  mapping: CharacterActionSourceMapping,
  fromSourceFrameTimesMs: readonly number[],
): number[] {
  if (fromSourceFrameTimesMs.length === 0) {
    throw new Error('请先选择要移动的动作源关键帧。');
  }
  return [...new Set(fromSourceFrameTimesMs.map((timeMs) => {
    const sourceFrameIndex = actionSourceFrameIndex(timeMs);
    const sourceFrameTimeMs = frameTimeMs(sourceFrameIndex);
    if (!isCharacterActionSourceFrameEditable(mapping, sourceFrameIndex)) {
      throw new Error('源关键帧不在可编辑的源时间范围内。');
    }
    if (sourceFrameTimeMs === 0) {
      throw new Error('0 秒基础姿势关键帧不可移动。');
    }
    return sourceFrameTimeMs;
  }))].sort((left, right) => left - right);
}

/**
 * #1506 F7: atomically retime a batch of SOURCE keys by a source-frame delta.
 * The planner keeps collision/crossing validation and the same atomic commit
 * path as the Layer clip; only the time base is the source frame grid.
 */
export function retimeCharacterActionInstanceSourceKeys(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
  fromSourceFrameTimesMs: readonly number[],
  sourceDeltaFrames: number,
): Project {
  const context = currentInstanceEditContext(project, edit);
  const fromTimesMs = editableSourceFrameTimes(context.mapping, fromSourceFrameTimesMs);
  if (!Number.isInteger(sourceDeltaFrames)) throw new Error('帧偏移量必须是整数。');
  if (sourceDeltaFrames === 0) return project;
  const target = actionPartTargetRef(context.layer.id, partId);
  const tracks = actionPartTracksAsAnimationTracks(context.action, context.layer.id, partId);
  const extentMs = characterActionSourceExtentMs(context.action);
  const plan = planTargetKeysRetime(
    tracks,
    target,
    extentMs,
    { fromTimesMs, deltaFrames: sourceDeltaFrames },
    SOURCE_RETIME_POLICY,
  );
  if (!plan.changed) return project;
  for (const move of plan.moves) {
    const targetFrame = actionSourceFrameIndex(move.toTimeMs);
    if (!isCharacterActionSourceFrameEditable(context.mapping, targetFrame)) {
      throw new Error('目标时间不能超出动作源范围。');
    }
  }
  return storeActionPartTracks(project, edit, partId, applyTargetKeyMoves(tracks, target, plan.moves));
}

/** Plan the source-frame batch without mutating the project. */
export function planCharacterActionInstanceSourceKeysRetime(
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
  fromSourceFrameTimesMs: readonly number[],
  sourceDeltaFrames: number,
): { changed: boolean; moves: readonly { fromTimeMs: number; toTimeMs: number }[] } {
  const mapping = requireSupportedMapping(edit);
  const fromTimesMs = editableSourceFrameTimes(mapping, fromSourceFrameTimesMs);
  if (!Number.isInteger(sourceDeltaFrames)) throw new Error('帧偏移量必须是整数。');
  if (sourceDeltaFrames === 0) {
    return { changed: false, moves: fromTimesMs.map((timeMs) => ({ fromTimeMs: timeMs, toTimeMs: timeMs })) };
  }
  const target = actionPartTargetRef(edit.layerId, partId);
  const tracks = actionPartTracksAsAnimationTracks(edit.action, edit.layerId, partId);
  const extentMs = characterActionSourceExtentMs(edit.action);
  const plan = planTargetKeysRetime(
    tracks,
    target,
    extentMs,
    { fromTimesMs, deltaFrames: sourceDeltaFrames },
    SOURCE_RETIME_POLICY,
  );
  for (const move of plan.moves) {
    if (!isCharacterActionSourceFrameEditable(mapping, actionSourceFrameIndex(move.toTimeMs))) {
      throw new Error('目标时间不能超出动作源范围。');
    }
  }
  return { changed: plan.changed, moves: plan.moves };
}

/** Move one source composite key by a Shot-time drag (mapped through the rate). */
export function retimeCharacterActionInstanceKey(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
  fromShotTimeMs: number,
  toShotTimeMs: number,
): Project {
  requireSupportedMapping(edit);
  const from = sourceFrameAtShotTimeMs(edit, fromShotTimeMs);
  const to = sourceFrameAtShotTimeMs(edit, toShotTimeMs);
  return retimeCharacterActionInstanceSourceKeys(
    project,
    edit,
    partId,
    [from.sourceFrameTimeMs],
    to.sourceFrameIndex - from.sourceFrameIndex,
  );
}

/** Atomically shift several source composite keys by a Shot-frame delta. */
export function retimeCharacterActionInstanceKeys(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
  fromShotTimesMs: readonly number[],
  deltaFrames: number,
  sourceDeltaFrames?: number,
): Project {
  const mapping = requireSupportedMapping(edit);
  const fromTimesMs = fromShotTimesMs.map((timeMs) => sourceFrameAtShotTimeMs(edit, timeMs).sourceFrameTimeMs);
  const resolvedSourceDelta = sourceDeltaFrames ?? Math.round(deltaFrames * mapping.playbackRate);
  return retimeCharacterActionInstanceSourceKeys(
    project,
    edit,
    partId,
    fromTimesMs,
    resolvedSourceDelta,
  );
}

/** Plan an atomic source-key shift for the lane without mutating the project. */
export function planCharacterActionInstanceKeysRetime(
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
  fromShotTimesMs: readonly number[],
  deltaFrames: number,
  sourceDeltaFrames?: number,
): { changed: boolean; moves: readonly { fromTimeMs: number; toTimeMs: number }[] } {
  const mapping = requireSupportedMapping(edit);
  const fromTimesMs = fromShotTimesMs.map((timeMs) => sourceFrameAtShotTimeMs(edit, timeMs).sourceFrameTimeMs);
  return planCharacterActionInstanceSourceKeysRetime(
    edit,
    partId,
    fromTimesMs,
    sourceDeltaFrames ?? Math.round(deltaFrames * mapping.playbackRate),
  );
}

/** Paste a full pose snapshot at the edit's source frame (same seed semantics). */
export function pasteCharacterActionInstancePose(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
  pose: Record<AnimationProperty, number>,
): Project {
  return writeCharacterActionInstanceValues(project, edit, partId, pose);
}

/** Set the outgoing easing of one source composite key. */
export function setCharacterActionInstanceKeyEasingAtSourceFrame(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
  sourceFrameTimeMs: number,
  interpolationToNext: LayeredCharacterAction['tracks'][number]['keys'][number]['interpolationToNext'],
): Project {
  const context = currentInstanceEditContext(project, edit);
  const sourceFrameIndex = actionSourceFrameIndex(sourceFrameTimeMs);
  if (!isCharacterActionSourceFrameEditable(context.mapping, sourceFrameIndex)) {
    throw new Error('源关键帧不在可编辑的源时间范围内。');
  }
  const targetTimeMs = frameTimeMs(sourceFrameIndex);
  if (!actionSourceCompositeTimes(edit, partId).includes(targetTimeMs)) {
    throw new Error('找不到要修改补间的源动作关键帧。');
  }
  const target = actionPartTargetRef(context.layer.id, partId);
  const tracks = actionPartTracksAsAnimationTracks(context.action, context.layer.id, partId);
  const next = setTargetKeyEasing(tracks, target, targetTimeMs, interpolationToNext, {
    missingOutgoingMessage: '当前源关键帧没有可修改的补间区间。',
  });
  if (next === tracks) return project;
  return storeActionPartTracks(project, edit, partId, next);
}

/** Set the outgoing easing of the key resolved on the edit. */
export function setCharacterActionInstanceKeyEasing(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
  interpolationToNext: LayeredCharacterAction['tracks'][number]['keys'][number]['interpolationToNext'],
): Project {
  return setCharacterActionInstanceKeyEasingAtSourceFrame(
    project,
    edit,
    partId,
    edit.sourceFrameTimeMs,
    interpolationToNext,
  );
}

/** Source key projections of one Part (including the non-loop terminal hold). */
export function characterActionInstanceKeyShotTimes(
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
): number[] {
  return [...new Set(characterActionInstanceKeyRefs(edit, partId).map((ref) => ref.shotTimeMs))]
    .sort((left, right) => left - right);
}

/** Lane outgoing-interval probe for a marker displayed at `shotTimeMs`. */
export function characterActionInstanceHasOutgoingIntervalAtShotTime(
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
  shotTimeMs: number,
): boolean {
  const ref = characterActionInstanceKeyRefs(edit, partId)
    .find((candidate) => candidate.shotTimeMs === shotTimeMs);
  if (ref) return characterActionInstanceHasOutgoingInterval(edit, partId, ref.sourceFrameTimeMs);
  const sample = resolveCharacterActionSourceSample(edit.event, edit.action, shotTimeMs);
  if (!sample) return false;
  return characterActionInstanceHasOutgoingInterval(edit, partId, sample.sourceFrameTimeMs);
}

/** Lane easing probe for a marker displayed at `shotTimeMs`. */
export function characterActionInstanceCompositeKeyEasingAtShotTime(
  edit: ResolvedCharacterActionInstanceEdit,
  partId: string,
  shotTimeMs: number,
) {
  const ref = characterActionInstanceKeyRefs(edit, partId)
    .find((candidate) => candidate.shotTimeMs === shotTimeMs);
  if (ref) return characterActionInstanceCompositeKeyEasing(edit, partId, ref.sourceFrameTimeMs);
  const sample = resolveCharacterActionSourceSample(edit.event, edit.action, shotTimeMs);
  if (!sample) return null;
  return characterActionInstanceCompositeKeyEasing(edit, partId, sample.sourceFrameTimeMs);
}

/** Complete desired source mapping for one event, applied as one transaction. */
export interface CharacterActionEventSourceMappingInput {
  sourceStartMs?: number;
  sourceEndMs?: number;
  playbackRate?: number;
  loop?: boolean;
  /** #1523 sample direction; independent from the positive playback rate. */
  reverse?: boolean;
}

/**
 * Apply trim window + rate + loop for one event in a single validated project
 * update, so the renderer commits one History entry per confirmation.
 */
export function applyCharacterActionEventSourceMapping(
  project: Project,
  address: CharacterActionSourceEditAddress,
  input: CharacterActionEventSourceMappingInput,
): Project {
  let next = project;
  if (input.sourceStartMs !== undefined || input.sourceEndMs !== undefined) {
    next = setCharacterActionEventSourceRange(next, address, {
      sourceStartMs: input.sourceStartMs ?? 0,
      sourceEndMs: input.sourceEndMs,
    });
  }
  if (input.playbackRate !== undefined) {
    next = setCharacterActionEventPlaybackRate(next, address, input.playbackRate);
  }
  if (input.loop !== undefined) {
    next = setCharacterActionEventLoop(next, address, input.loop);
  }
  if (input.reverse !== undefined) {
    next = setCharacterActionEventReverse(next, address, input.reverse);
  }
  return next;
}

/** #1523 direction flag; the positive playback rate keeps its own contract. */
export function setCharacterActionEventReverse(
  project: Project,
  address: CharacterActionSourceEditAddress,
  reverse: boolean,
): Project {
  const context = sourceEditContext(project, address);
  if (!reverse) {
    if (context.event.reverse === undefined) return project;
    return replaceCharacterActionEvent(project, context, { reverse: undefined });
  }
  if (context.event.reverse === true) return project;
  return replaceCharacterActionEvent(project, context, { reverse: true });
}

/* ------------------------------------------------------------------------- *
 * #1534 private Bone source-key editing.
 *
 * A layered action's Bone channels are edited through exactly the same
 * identity (event + action + source frame), the same 24 fps source grid, the
 * same editable-window / loop / hold rules and the same Animation Core key
 * operations as a Part channel. Only the track array and the target ref differ,
 * so no second bone clock or editor is introduced.
 * ------------------------------------------------------------------------- */

/** One Bone address of the instance copy, resolved from the same segment identity. */
function actionBoneTargetRef(layerId: string, boneId: string) {
  return characterBoneTargetRef(layerId, boneId);
}

/** Adapter from the layered action's Bone tracks to Animation Core tracks. */
function actionBoneTracksAsAnimationTracks(
  action: LayeredCharacterAction,
  layerId: string,
  boneId: string,
): AnimationTrack[] {
  return (action.boneTracks ?? [])
    .filter((track) => track.boneId === boneId)
    .map((track) => ({
      target: actionBoneTargetRef(layerId, boneId),
      property: track.property,
      keys: track.keys,
    }));
}

/** Thin adapter back to the layered action's Bone tracks, preserving order. */
function replaceActionBoneTracks(
  action: LayeredCharacterAction,
  boneId: string,
  nextTracks: readonly AnimationTrack[],
): NonNullable<LayeredCharacterAction['boneTracks']> {
  const byProperty = new Map<AnimationProperty, AnimationKey[]>();
  for (const track of nextTracks) {
    if (track.target.kind === 'character-bone' && track.target.boneId === boneId) {
      byProperty.set(track.property, track.keys);
    }
  }
  const merged: NonNullable<LayeredCharacterAction['boneTracks']> = [];
  for (const track of action.boneTracks ?? []) {
    if (track.boneId !== boneId) {
      merged.push(track);
      continue;
    }
    const keys = byProperty.get(track.property);
    if (keys) {
      merged.push({ boneId, property: track.property, keys });
      byProperty.delete(track.property);
    }
  }
  for (const [property, keys] of byProperty) merged.push({ boneId, property, keys });
  return merged;
}

function storeActionBoneTracks(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
  nextTracks: readonly AnimationTrack[],
): Project {
  const { character, action: current } = currentInstanceEditContext(project, edit);
  const boneTracks = replaceActionBoneTracks(current, boneId, nextTracks);
  const nextAction = LayeredCharacterActionSchema.parse({
    ...current,
    ...(boneTracks.length > 0 ? { boneTracks } : {}),
  });
  return replaceCharacterActions(
    project,
    character,
    (character.actions ?? []).map((candidate) =>
      candidate.id === nextAction.id ? nextAction : candidate),
  );
}

/** One editable Bone source key of the instance copy with its Shot projection. */
export interface CharacterActionInstanceBoneKeyRef extends CharacterActionSourceKeyIdentity {
  readonly boneId: string;
  readonly layerId: string;
  /** Shot projection inside the current loop cycle (display only). */
  readonly shotTimeMs: number;
}

/** Source key markers of one Bone, mapped through the segment's own clock. */
export function characterActionInstanceBoneKeyRefs(
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
): CharacterActionInstanceBoneKeyRef[] {
  const mapping = requireSupportedMapping(edit);
  const refs: CharacterActionInstanceBoneKeyRef[] = [];
  const seen = new Set<string>();
  for (const keyTimeMs of characterActionSourceBoneKeyFrameTimes(edit.action, boneId, mapping)) {
    const sourceFrameIndex = actionSourceFrameIndex(keyTimeMs);
    const sourceFrameTimeMs = frameTimeMs(sourceFrameIndex);
    const identity = `${sourceFrameTimeMs}`;
    if (seen.has(identity)) continue;
    if (!isCharacterActionSourceFrameEditable(mapping, sourceFrameIndex)) continue;
    const shotTimeMs = characterActionSourceFrameShotTime(edit.event, mapping, sourceFrameIndex, edit.loopIndex);
    if (shotTimeMs === null) continue;
    seen.add(identity);
    refs.push({
      eventId: edit.event.id,
      actionId: edit.action.id,
      boneId,
      layerId: edit.layerId,
      sourceFrameIndex,
      sourceFrameTimeMs,
      loopIndex: edit.loopIndex,
      shotTimeMs,
    });
  }
  return refs.sort(
    (left, right) => left.shotTimeMs - right.shotTimeMs || left.sourceFrameTimeMs - right.sourceFrameTimeMs,
  );
}

function actionBoneCompositeTimes(
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
): number[] {
  return compositeKeyTimesForTarget(
    actionBoneTracksAsAnimationTracks(edit.action, edit.layerId, boneId),
    actionBoneTargetRef(edit.layerId, boneId),
  );
}

/** Composite source key times of one Bone (the 0 ms reference excluded). */
export function characterActionInstanceBoneKeyTimes(
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
): number[] {
  return actionBoneCompositeTimes(edit, boneId).filter((timeMs) => timeMs > 0);
}

export function characterActionInstanceBoneHasOutgoingInterval(
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
  sourceFrameTimeMs: number,
): boolean {
  return hasTargetOutgoingInterval(
    actionBoneTracksAsAnimationTracks(edit.action, edit.layerId, boneId),
    actionBoneTargetRef(edit.layerId, boneId),
    sourceFrameTimeMs,
  );
}

export function characterActionInstanceBoneCompositeKeyEasing(
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
  sourceFrameTimeMs: number,
) {
  return targetCompositeKeyEasing(
    actionBoneTracksAsAnimationTracks(edit.action, edit.layerId, boneId),
    actionBoneTargetRef(edit.layerId, boneId),
    sourceFrameTimeMs,
  );
}

/** Insert or update one Bone source key, keeping the 0 ms / two-key invariants. */
function upsertInstanceActionBoneTrack(
  boneTracks: NonNullable<LayeredCharacterAction['boneTracks']>,
  boneId: string,
  property: AnimationProperty,
  sourceTimeMs: number,
  value: number,
  seedValue: number,
  sourceExtentMs: number,
): NonNullable<LayeredCharacterAction['boneTracks']> {
  const index = boneTracks.findIndex((track) => track.boneId === boneId && track.property === property);
  if (index >= 0) {
    const track = boneTracks[index]!;
    const existing = track.keys.find((key) => key.timeMs === sourceTimeMs);
    const nextKey: AnimationKey = {
      timeMs: sourceTimeMs,
      value,
      interpolationToNext: existing?.interpolationToNext ?? 'linear',
    };
    const nextTracks = [...boneTracks];
    nextTracks[index] = {
      ...track,
      keys: [...track.keys.filter((key) => key.timeMs !== sourceTimeMs), nextKey]
        .sort((left, right) => left.timeMs - right.timeMs),
    };
    return nextTracks;
  }
  const actionEndMs = Math.max(frameTimeMs(1), sourceExtentMs);
  const keys: AnimationKey[] = sourceTimeMs === 0
    ? [
        { timeMs: 0, value, interpolationToNext: 'linear' },
        { timeMs: Math.max(actionEndMs, frameTimeMs(1)), value, interpolationToNext: 'linear' },
      ]
    : [
        { timeMs: 0, value: seedValue, interpolationToNext: 'linear' },
        { timeMs: sourceTimeMs, value, interpolationToNext: 'linear' },
      ];
  return [...boneTracks, { boneId, property, keys }];
}

/**
 * Writes Bone pose values into the instance copy at the edit's source frame.
 * The base Layer Clip is never touched, and a shared origin action is never
 * written: `currentInstanceEditContext` only accepts an instance copy owned by
 * this Layer.
 */
export function writeCharacterActionInstanceBoneValues(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
  changes: Partial<Record<AnimationProperty, number>>,
): Project {
  if (edit.sourceMappingError) {
    throw new Error(`当前动作段的源时间范围无效：${edit.sourceMappingError}`);
  }
  const {
    shot,
    layer,
    character,
    event,
    action: currentAction,
    mapping,
  } = currentInstanceEditContext(project, edit);
  const bone = (character.bones ?? []).find((candidate) => candidate.id === boneId);
  if (!bone) throw new Error('角色默认骨架中已没有此骨骼。');
  const sourceFrameIndex = actionSourceFrameIndex(edit.sourceFrameTimeMs);
  if (!isCharacterActionSourceFrameEditable(mapping, sourceFrameIndex)) {
    throw new Error('源关键帧不在可编辑的源时间范围内。');
  }
  const sourceTimeMs = frameTimeMs(sourceFrameIndex);
  // The 0 ms reference keeps the un-overridden Bone pose at the Shot time that
  // maps to source 0, exactly like the Part seed rule.
  const seedShotTimeMs = Math.round(event.startMs - mapping.sourceStartMs / mapping.playbackRate);
  const clipTracks = layer.animationClip?.version === 1 ? layer.animationClip.tracks : [];
  const seed = evaluateTargetMotionValues(
    clipTracks,
    actionBoneTargetRef(layer.id, boneId),
    Math.max(0, Math.min(shot.durationMs, seedShotTimeMs)),
  );
  const sourceExtentMs = characterActionSourceExtentMs(currentAction);

  let boneTracks = currentAction.boneTracks ?? [];
  for (const [property, rawValue] of Object.entries(changes) as [AnimationProperty, number | undefined][]) {
    if (rawValue === undefined) continue;
    if (!Number.isFinite(rawValue)) throw new Error('请输入有效的变换数值。');
    const translation = property === 'transform.offsetX' || property === 'transform.offsetY';
    if (translation && !characterBoneAllowsPoseTranslation(bone)) {
      throw new Error('该骨骼只接受旋转与缩放，位移请使用根骨骼或关闭旋转继承的骨骼。');
    }
    const value = property === 'transform.rotationDeg'
      ? clampCharacterBonePoseRotation(bone, rawValue)
      : rawValue;
    if (
      (property === 'transform.scaleX' || property === 'transform.scaleY') &&
      (value < CHARACTER_PART_MIN_SCALE || value > CHARACTER_PART_MAX_SCALE)
    ) {
      throw new Error(
        `缩放范围为 ${CHARACTER_PART_MIN_SCALE * 100}%～${CHARACTER_PART_MAX_SCALE * 100}%。`,
      );
    }
    boneTracks = upsertInstanceActionBoneTrack(
      boneTracks,
      boneId,
      property,
      sourceTimeMs,
      value,
      seed[property],
      sourceExtentMs,
    );
  }
  const nextAction = LayeredCharacterActionSchema.parse({ ...currentAction, boneTracks });
  return replaceCharacterActions(
    project,
    character,
    (character.actions ?? []).map((candidate) =>
      candidate.id === nextAction.id ? nextAction : candidate),
  );
}

/** Delete all Bone source keys at one source frame; the 0 ms reference stays. */
export function deleteCharacterActionInstanceBoneKeyAtSourceFrame(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
  sourceFrameTimeMs: number,
): Project {
  const context = currentInstanceEditContext(project, edit);
  const sourceFrameIndex = actionSourceFrameIndex(sourceFrameTimeMs);
  if (!isCharacterActionSourceFrameEditable(context.mapping, sourceFrameIndex)) {
    throw new Error('源关键帧不在可编辑的源时间范围内。');
  }
  const targetTimeMs = frameTimeMs(sourceFrameIndex);
  if (targetTimeMs === 0) throw new Error('0 秒基础姿势关键帧不可删除。');
  const target = actionBoneTargetRef(context.layer.id, boneId);
  const tracks = actionBoneTracksAsAnimationTracks(context.action, context.layer.id, boneId);
  if (!compositeKeyTimesForTarget(tracks, target).includes(targetTimeMs)) {
    throw new Error('找不到要删除的骨骼源关键帧。');
  }
  const next = deleteTargetKeyAtTime(tracks, target, targetTimeMs, {
    protectedBaseMessage: '0 秒基础姿势关键帧不可删除。',
    missingMessage: '找不到要删除的骨骼源关键帧。',
  });
  const extentMs = characterActionSourceExtentMs(context.action);
  const normalized = next.map((track) => {
    if (track.keys.length >= 2) return track;
    const [only] = track.keys;
    if (!only) {
      return {
        ...track,
        keys: [
          { timeMs: 0, value: 0, interpolationToNext: 'linear' as const },
          { timeMs: Math.max(frameTimeMs(1), extentMs), value: 0, interpolationToNext: 'linear' as const },
        ],
      };
    }
    const tailTime = Math.max(frameTimeMs(1), extentMs, only.timeMs + frameTimeMs(1));
    return {
      ...track,
      keys: [only, { timeMs: tailTime, value: only.value, interpolationToNext: 'linear' as const }],
    };
  });
  if (normalized.every((track, index) => track === tracks[index])) return project;
  return storeActionBoneTracks(project, edit, boneId, normalized);
}

/** Delete the Bone source key resolved on the edit. */
export function deleteCharacterActionInstanceBoneKey(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
): Project {
  return deleteCharacterActionInstanceBoneKeyAtSourceFrame(project, edit, boneId, edit.sourceFrameTimeMs);
}

/** Atomically retime a batch of Bone source keys by a source-frame delta. */
export function retimeCharacterActionInstanceSourceBoneKeys(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
  fromSourceFrameTimesMs: readonly number[],
  sourceDeltaFrames: number,
): Project {
  const context = currentInstanceEditContext(project, edit);
  const fromTimesMs = editableSourceFrameTimes(context.mapping, fromSourceFrameTimesMs);
  if (!Number.isInteger(sourceDeltaFrames)) throw new Error('帧偏移量必须是整数。');
  if (sourceDeltaFrames === 0) return project;
  const target = actionBoneTargetRef(context.layer.id, boneId);
  const tracks = actionBoneTracksAsAnimationTracks(context.action, context.layer.id, boneId);
  const extentMs = characterActionSourceExtentMs(context.action);
  const plan = planTargetKeysRetime(
    tracks,
    target,
    extentMs,
    { fromTimesMs, deltaFrames: sourceDeltaFrames },
    SOURCE_RETIME_POLICY,
  );
  if (!plan.changed) return project;
  for (const move of plan.moves) {
    const targetFrame = actionSourceFrameIndex(move.toTimeMs);
    if (!isCharacterActionSourceFrameEditable(context.mapping, targetFrame)) {
      throw new Error('目标时间不能超出动作源范围。');
    }
  }
  return storeActionBoneTracks(project, edit, boneId, applyTargetKeyMoves(tracks, target, plan.moves));
}

/** Plan the Bone source-key shift without mutating the project. */
export function planCharacterActionInstanceSourceBoneKeysRetime(
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
  fromSourceFrameTimesMs: readonly number[],
  sourceDeltaFrames: number,
): { changed: boolean; moves: readonly { fromTimeMs: number; toTimeMs: number }[] } {
  const mapping = requireSupportedMapping(edit);
  const fromTimesMs = editableSourceFrameTimes(mapping, fromSourceFrameTimesMs);
  const target = actionBoneTargetRef(edit.layerId, boneId);
  return planTargetKeysRetime(
    actionBoneTracksAsAnimationTracks(edit.action, edit.layerId, boneId),
    target,
    characterActionSourceExtentMs(edit.action),
    { fromTimesMs, deltaFrames: sourceDeltaFrames },
    SOURCE_RETIME_POLICY,
  );
}

/**
 * #1539 R03: move one Bone source composite key by a Shot-time drag, mapped
 * through the segment's rate. The Part path has the same entry, so a Bone row
 * inside a copy never falls back to the base Layer Clip.
 */
export function retimeCharacterActionInstanceBoneKey(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
  fromShotTimeMs: number,
  toShotTimeMs: number,
): Project {
  requireSupportedMapping(edit);
  const from = sourceFrameAtShotTimeMs(edit, fromShotTimeMs);
  const to = sourceFrameAtShotTimeMs(edit, toShotTimeMs);
  return retimeCharacterActionInstanceSourceBoneKeys(
    project,
    edit,
    boneId,
    [from.sourceFrameTimeMs],
    to.sourceFrameIndex - from.sourceFrameIndex,
  );
}

/** Move a batch of Bone source keys by a Shot-time drag. */
export function retimeCharacterActionInstanceBoneKeys(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
  fromShotTimesMs: readonly number[],
  deltaFrames: number,
  sourceDeltaFrames?: number,
): Project {
  const mapping = requireSupportedMapping(edit);
  const fromTimesMs = fromShotTimesMs.map(
    (timeMs) => sourceFrameAtShotTimeMs(edit, timeMs).sourceFrameTimeMs,
  );
  const resolvedSourceDelta = sourceDeltaFrames ?? Math.round(deltaFrames * mapping.playbackRate);
  return retimeCharacterActionInstanceSourceBoneKeys(
    project,
    edit,
    boneId,
    fromTimesMs,
    resolvedSourceDelta,
  );
}

/** Set the outgoing easing of the Bone key resolved on the edit. */
export function setCharacterActionInstanceBoneKeyEasing(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
  interpolationToNext: AnimationKey['interpolationToNext'],
): Project {
  return setCharacterActionInstanceBoneKeyEasingAtSourceFrame(
    project,
    edit,
    boneId,
    edit.sourceFrameTimeMs,
    interpolationToNext,
  );
}

/** Set the outgoing easing of one Bone source composite key. */
export function setCharacterActionInstanceBoneKeyEasingAtSourceFrame(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
  sourceFrameTimeMs: number,
  interpolationToNext: AnimationKey['interpolationToNext'],
): Project {
  const context = currentInstanceEditContext(project, edit);
  const sourceFrameIndex = actionSourceFrameIndex(sourceFrameTimeMs);
  if (!isCharacterActionSourceFrameEditable(context.mapping, sourceFrameIndex)) {
    throw new Error('源关键帧不在可编辑的源时间范围内。');
  }
  const targetTimeMs = frameTimeMs(sourceFrameIndex);
  if (!actionBoneCompositeTimes(edit, boneId).includes(targetTimeMs)) {
    throw new Error('找不到要修改补间的骨骼源关键帧。');
  }
  const target = actionBoneTargetRef(context.layer.id, boneId);
  const tracks = actionBoneTracksAsAnimationTracks(context.action, context.layer.id, boneId);
  const next = setTargetKeyEasing(tracks, target, targetTimeMs, interpolationToNext, {
    missingOutgoingMessage: '当前骨骼源关键帧没有可修改的补间区间。',
  });
  if (next === tracks) return project;
  return storeActionBoneTracks(project, edit, boneId, next);
}

/** Paste a full Bone pose at the edit's source frame (same seed semantics). */
export function pasteCharacterActionInstanceBonePose(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
  pose: Record<AnimationProperty, number>,
): Project {
  return writeCharacterActionInstanceBoneValues(project, edit, boneId, pose);
}

/** Source key projections of one Bone (including the non-loop terminal hold). */
export function characterActionInstanceBoneKeyShotTimes(
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
): number[] {
  return [...new Set(characterActionInstanceBoneKeyRefs(edit, boneId).map((ref) => ref.shotTimeMs))]
    .sort((left, right) => left - right);
}

/** Lane outgoing-interval probe for a Bone marker displayed at `shotTimeMs`. */
export function characterActionInstanceBoneHasOutgoingIntervalAtShotTime(
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
  shotTimeMs: number,
): boolean {
  const ref = characterActionInstanceBoneKeyRefs(edit, boneId)
    .find((candidate) => candidate.shotTimeMs === shotTimeMs);
  if (ref) return characterActionInstanceBoneHasOutgoingInterval(edit, boneId, ref.sourceFrameTimeMs);
  const sample = resolveCharacterActionSourceSample(edit.event, edit.action, shotTimeMs);
  if (!sample) return false;
  return characterActionInstanceBoneHasOutgoingInterval(edit, boneId, sample.sourceFrameTimeMs);
}

/** Lane easing probe for a Bone marker displayed at `shotTimeMs`. */
export function characterActionInstanceBoneCompositeKeyEasingAtShotTime(
  edit: ResolvedCharacterActionInstanceEdit,
  boneId: string,
  shotTimeMs: number,
) {
  const ref = characterActionInstanceBoneKeyRefs(edit, boneId)
    .find((candidate) => candidate.shotTimeMs === shotTimeMs);
  if (ref) return characterActionInstanceBoneCompositeKeyEasing(edit, boneId, ref.sourceFrameTimeMs);
  const sample = resolveCharacterActionSourceSample(edit.event, edit.action, shotTimeMs);
  if (!sample) return null;
  return characterActionInstanceBoneCompositeKeyEasing(edit, boneId, sample.sourceFrameTimeMs);
}
