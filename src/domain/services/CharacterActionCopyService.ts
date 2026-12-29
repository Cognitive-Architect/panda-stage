import { refineInteriorAmplitude } from './AnimationPropertyCurveService';
import { PrivateCharacterSourceAmplitudeSchema, type PrivateCharacterSourceAmplitude } from '../models/characterAmplitude';
import { stableReceiptJson } from '../scene/stable-receipt-json';
import { readShotTake } from './RehearsalChanges';
import { assertShotEditable } from '../models/shotFinal';
import { characterEndEffectorLayerStageMatrix, characterEndEffectorLockActiveAt, CHARACTER_END_EFFECTOR_LOCK_TOLERANCE, resolveCharacterEndEffectorBoneCoverage } from '../character-end-effector-lock';
import {
  applyTargetKeyMoves,
  compositeKeyTimesForTarget,
  deleteTargetKeyAtTime,
  evaluateTargetMotionValues,
  hasTargetOutgoingInterval,
  planTargetKeysRetime,
  readTargetAuthoredKeyValues,
  setTargetKeyEasing,
  targetCompositeKeyEasing,
  type TargetRetimePolicy,
  type AnimationMotionValues,
} from '../animation-track-ops';
import { characterBoneProtectedPartIds, characterBoneTargetRef, clampCharacterBonePoseRotation, resolveCharacterBoneTree } from '../character-bone-pose';
import { characterActionMaskPartIds, resolveActionEventEffectiveWeight } from '../character-action-mix';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix, resolveLayerParentBindingAtTime } from '../layer-parent-space';
import { pointThroughContactMatrix, projectPointOnContactLine } from './LayerContactMarkService';
import { hasCurrentGeneratedContactPass } from './GeneratedContactPass';
import { evaluateAnimationTrackAtTime } from '../evaluate-animation-core';
import { TransformAnimationPropertySchema } from '../models/animationKeys';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { characterFaceAndMouthPartIds } from '../character-part-animation';
import {
  CHARACTER_ACTION_SOURCE_MAX_RATE,
  CHARACTER_ACTION_SOURCE_MIN_RATE,
  CHARACTER_PART_MAX_SCALE,
  CHARACTER_PART_MIN_SCALE,
} from '../constants';
import {
  characterActionSourceExtentMs,
  characterActionSourceFrameShotTime,
  characterActionSourceKeyFrameTimes,
  isCharacterActionSourceFrameEditable,
  resolveCharacterActionSourceMapping,
  resolveCharacterActionSourceSample,
  type CharacterActionSourceKeyIdentity,
  type CharacterActionSourceMapping,
  type CharacterActionSourceTarget,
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
import { TIMELINE_FPS, frameIndexForTimeMs, frameTimeMs, isValidFrameTime } from '../timeline/frame-grid';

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
  /** Explicit repetition captured by a source-key selection. */
  loopIndex?: number;
  /**
   * Historically `shotTimeMs - event.startMs`, matching the evaluated
   * layered-action time. Since #1492 this is the action SOURCE clock; the
   * explicit `sourceTimeMs` field is preferred when provided.
   */
  localTimeMs: number;
  /** Explicit source-local time for a non-Shot sampling context. */
  sourceTimeMs?: number;
}

export interface ResolvedCharacterActionInstanceEdit
  extends CharacterActionInstanceEdit {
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
    delete reclone.borrowedAction;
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
  delete copy.borrowedAction;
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
 */
export function resolveCharacterActionInstanceEditForInput(
  project: Project,
  input: {
    shotId: string;
    layerId: string;
    timeMs: number;
    eventId?: string;
    partId?: string;
    property?: AnimationProperty;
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
  const wantedEventId = input.actionEdit?.eventId ?? input.eventId;
  const candidates = shot.timelineEvents.filter((candidate): candidate is CharacterActionEvent => {
    if (candidate.type !== 'character-action' || candidate.layerId !== layer.id ||
      (wantedEventId !== undefined && candidate.id !== wantedEventId) ||
      (wantedEventId === undefined && input.actionEdit?.actionId !== undefined && candidate.actionId !== input.actionEdit.actionId) ||
      input.timeMs < candidate.startMs || input.timeMs >= candidate.endMs) return false;
    const candidateAction = character.actions?.find(action => action.id === candidate.actionId);
    if (wantedEventId === undefined && input.actionEdit === undefined) {
      if (resolveActionEventEffectiveWeight(candidate, input.timeMs) <= 0) return false;
      if (input.partId && characterActionMaskPartIds(candidate.mask, character)?.has(input.partId) === false) return false;
      if (input.property && candidate.mask?.properties?.includes(input.property) === false) return false;
    }
    // A released source no longer owns this Shot time. An automatic edit can
    // use another live segment or the ordinary clip, but an explicit stale
    // source edit must fail instead of falling through to a different target.
    return isCharacterActionInstanceCopyForLayer(candidateAction, layer.id) &&
      !resolveCharacterActionSourceSample(candidate, candidateAction, input.timeMs)?.released;
  });
  let event = candidates[0];
  if (input.partId && wantedEventId === undefined && input.actionEdit === undefined && candidates.length) {
    const observation = evaluateShotAtTime(shot, input.timeMs, project, { observeActionMix: true })
      .layers.find(row => row.id === layer.id)?.layeredCharacterAction;
    const channels = observation?.channelMix?.filter(channel => channel.target.kind === 'character-part' &&
      channel.target.partId === input.partId && (input.property === undefined || channel.property === input.property)) ?? [];
    const owners = new Set(channels.flatMap(channel => channel.contributors.map(contributor => contributor.eventId)));
    if (owners.size) {
      // Only an unambiguous visible owner can receive an implicit source write.
      event = owners.size === 1 ? candidates.find(candidate => owners.has(candidate.id)) : undefined;
    } else if (candidates.length !== 1 || (observation?.mix?.length ?? 0) > 1) {
      // A lone private copy may still acquire an as-yet unauthored channel.
      event = undefined;
    }
  }
  if (!event) return undefined;
  const action = character.actions?.find((candidate) => candidate.id === event.actionId);
  if (!isCharacterActionInstanceCopyForLayer(action, layer.id)) return undefined;
  if (input.actionEdit) {
    if (input.actionEdit.actionId !== action.id) return undefined;
    if (input.actionEdit.eventId !== undefined && input.actionEdit.eventId !== event.id) {
      return undefined;
    }
    const requestedSourceTimeMs = input.actionEdit.sourceTimeMs ?? input.actionEdit.localTimeMs;
    if (!Number.isFinite(requestedSourceTimeMs) || requestedSourceTimeMs < 0) return undefined;
    const mappingResult = resolveCharacterActionSourceMapping(event, action);
    const sample = resolveCharacterActionSourceSample(event, action, input.timeMs);
    if (input.actionEdit.loopIndex !== undefined && sample?.loopIndex !== input.actionEdit.loopIndex) return undefined;
    const sourceFrameIndex = Math.max(0, Math.round((requestedSourceTimeMs * TIMELINE_FPS) / 1_000));
    return {
      actionId: action.id,
      localTimeMs: requestedSourceTimeMs,
      sourceTimeMs: requestedSourceTimeMs,
      sourceFrameIndex,
      sourceFrameTimeMs: frameTimeMs(sourceFrameIndex),
      loopIndex: sample?.loopIndex ?? 0,
      holding: sample?.holding ?? false,
      ...(mappingResult.supported
        ? { mapping: mappingResult.mapping }
        : { sourceMappingError: mappingResult.reason }),
      event,
      action,
      layerId: layer.id,
    };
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

/** Refresh a playhead edit, not an explicitly selected source key. Keeping
 * the authored event/cycle identity avoids re-rounding its continuous sample. */
export function refreshCharacterActionPlayheadEdit(
  project: Project,
  address: { shotId: string; layerId: string; timeMs: number },
  identity: Pick<CharacterActionSourceKeyIdentity, 'eventId' | 'actionId' | 'loopIndex'>,
): ResolvedCharacterActionInstanceEdit | undefined {
  const current = resolveCharacterActionInstanceEditForInput(project, { ...address, eventId: identity.eventId });
  return current?.actionId === identity.actionId && current.loopIndex === identity.loopIndex ? current : undefined;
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
  const interpolation = property === 'appearance.visible' ? 'step' : 'linear';
  const index = tracks.findIndex(
    (track) => track.partId === partId && track.property === property,
  );
  if (index >= 0) {
    const track = tracks[index]!;
    const existing = track.keys.find((key) => key.timeMs === sourceTimeMs);
    const nextKey: AnimationKey = {
      ...existing, timeMs: sourceTimeMs,
      value,
      interpolationToNext: existing?.interpolationToNext ?? interpolation,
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
        { timeMs: 0, value, interpolationToNext: interpolation },
        { timeMs: Math.max(actionEndMs, frameTimeMs(1)), value, interpolationToNext: interpolation },
      ]
    : [
        { timeMs: 0, value: seedValue, interpolationToNext: interpolation },
        { timeMs: sourceTimeMs, value, interpolationToNext: interpolation },
      ];
  return [...tracks, { partId, property, keys }];
}

/**
 * Writes Part transform values into the instance copy's action tracks at
 * action-local time. This is the data actually consumed by layered-action
 * playback; the layer `shotMotion` is never touched.
 */
export function writeCharacterActionInstanceValues(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  partId: CharacterActionSourceTarget,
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
  if (typeof partId !== 'string') {
    const target = characterBoneTargetRef(layer.id, partId.boneId);
    const bone = resolveEffectiveRig(character, layer).bones?.find(item => item.id === partId.boneId);
    if (!bone) throw new Error('当前角色中没有此骨骼。');
    const sourceIndex = actionSourceFrameIndex(edit.sourceFrameTimeMs);
    if (!isCharacterActionSourceFrameEditable(mapping, sourceIndex)) throw new Error('源关键帧不在可编辑的源时间范围内。');
    const seedTime = Math.max(0, Math.min(shot.durationMs,
      Math.round(event.startMs - mapping.sourceStartMs / mapping.playbackRate)));
    const seeds = evaluateTargetMotionValues(layer.shotMotion?.tracks ?? [], target, seedTime);
    if (!Object.values(changes).some(value => value !== undefined)) return project;
    const before = (currentAction.boneTracks ?? []).filter(track => track.boneId === partId.boneId);
    let tracks: LayeredCharacterAction['tracks'] = before.map(({ boneId, ...track }) => ({ ...track, partId: boneId }));
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) continue;
      const property = TransformAnimationPropertySchema.parse(key);
      const bounded = property === 'transform.rotationDeg'
        ? Math.max(bone.minDeg ?? -Infinity, Math.min(bone.maxDeg ?? Infinity, value)) : value;
      const neutral = property === 'transform.scaleX' || property === 'transform.scaleY' ? 1 : 0;
      tracks = upsertInstanceActionTrack(tracks, partId.boneId, property, frameTimeMs(sourceIndex),
        bounded, seeds[property] ?? neutral, characterActionSourceExtentMs(currentAction));
    }
    return storeActionPartTracks(project, edit, partId, tracks.map(({ property, keys }) => ({ target, property, keys })));
  }
  const protectedPartIds = characterFaceAndMouthPartIds(character);
  if (protectedPartIds.has(partId)) {
    throw new Error('脸部和嘴型部件由表情系统控制，不能写入动作副本。');
  }
  const part = character.parts.find((candidate) => candidate.partId === partId);
  if (!part) throw new Error('角色默认姿势中已没有此部件。');
  if (!part.visible && Object.keys(changes).some(property => property.startsWith('transform.'))) {
    throw new Error('无法编辑此动画部件。');
  }

  const sourceFrameIndex = actionSourceFrameIndex(edit.sourceFrameTimeMs);
  if (!isCharacterActionSourceFrameEditable(mapping, sourceFrameIndex)) {
    throw new Error('源关键帧不在可编辑的源时间范围内。');
  }
  const sourceTimeMs = frameTimeMs(sourceFrameIndex);
  const clipTracks = layer.shotMotion?.tracks ?? [];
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
  const frozenVisibility = layer.shotMotion?.adaptiveBasis?.parts.find(basis => basis.target.partId === partId)?.visible;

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
      seed[property] ?? (property === 'appearance.visible'
        ? Number(layer.characterPartOverrides?.[partId]?.visible ?? frozenVisibility ?? part.visible)
        : (layer.characterPartOverrides?.[partId]?.opacity ?? 1)),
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
  if (JSON.stringify(action.tracks) !== JSON.stringify(edit.action.tracks) ||
      JSON.stringify(action.boneTracks) !== JSON.stringify(edit.action.boneTracks)) {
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
  patch: Partial<Pick<CharacterActionEvent, 'sourceStartMs' | 'sourceEndMs' | 'playbackRate' | 'loop' | 'reverse' | 'loopCount' | 'sourceEndBehavior'>>,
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
      context.event.loop === undefined && context.event.reverse === undefined &&
      context.event.loopCount === undefined && context.event.sourceEndBehavior === undefined) {
    return project;
  }
  return replaceCharacterActionEvent(project, context, {
    sourceStartMs: undefined,
    sourceEndMs: undefined,
    playbackRate: undefined,
    loop: undefined, reverse: undefined, loopCount: undefined, sourceEndBehavior: undefined,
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

function actionPartTargetRef(layerId: string, partId: CharacterActionSourceTarget) {
  return typeof partId === 'string' ? { kind: 'character-part' as const, layerId, partId } : characterBoneTargetRef(layerId, partId.boneId);
}

/** Thin adapter: action source tracks -> the shared AnimationCore track shape. */
function actionPartTracksAsAnimationTracks(
  action: LayeredCharacterAction,
  layerId: string,
  partId: CharacterActionSourceTarget,
): AnimationTrack[] {
  return (typeof partId === 'string' ? action.tracks.filter(track => track.partId === partId)
    : (action.boneTracks ?? []).filter(track => track.boneId === partId.boneId))
    .map((track) => ({
      target: actionPartTargetRef(layerId, partId),
      property: track.property,
      keys: track.keys,
    }));
}

export function characterActionInstanceTargetValues(
  edit: ResolvedCharacterActionInstanceEdit,
  target: CharacterActionSourceTarget,
  timeMs = edit.sourceFrameTimeMs,
): AnimationMotionValues {
  return evaluateTargetMotionValues(actionPartTracksAsAnimationTracks(edit.action, edit.layerId, target),
    actionPartTargetRef(edit.layerId, target), timeMs);
}

export function characterActionInstanceTargetKeyValues(
  edit: ResolvedCharacterActionInstanceEdit, target: CharacterActionSourceTarget, timeMs: number,
): Partial<AnimationMotionValues> {
  return readTargetAuthoredKeyValues(actionPartTracksAsAnimationTracks(edit.action, edit.layerId, target),
    actionPartTargetRef(edit.layerId, target), timeMs) ?? {};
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

function actionSourceCompositeTimes(edit: ResolvedCharacterActionInstanceEdit, partId: CharacterActionSourceTarget): number[] {
  return compositeKeyTimesForTarget(
    actionPartTracksAsAnimationTracks(edit.action, edit.layerId, partId),
    actionPartTargetRef(edit.layerId, partId),
  );
}

export function characterActionInstanceHasOutgoingInterval(
  edit: ResolvedCharacterActionInstanceEdit,
  partId: CharacterActionSourceTarget,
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
  partId: CharacterActionSourceTarget,
  sourceFrameTimeMs: number,
) {
  return targetCompositeKeyEasing(
    actionPartTracksAsAnimationTracks(edit.action, edit.layerId, partId),
    actionPartTargetRef(edit.layerId, partId),
    sourceFrameTimeMs,
  );
}

function replaceActionSourceTargetTracks(current: LayeredCharacterAction, partId: CharacterActionSourceTarget, nextTracks: readonly AnimationTrack[]) {
  return LayeredCharacterActionSchema.parse({
    ...current,
    ...(typeof partId === 'string' ? { tracks: replaceActionPartTracks(current, partId, nextTracks) } : {
      boneTracks: [
        ...(current.boneTracks ?? []).filter(track => track.boneId !== partId.boneId),
        ...nextTracks.map(track => {
          const property = TransformAnimationPropertySchema.parse(track.property);
          const offsetBasis = (property === 'transform.offsetX' || property === 'transform.offsetY')
            ? current.boneTracks?.find(row => row.boneId === partId.boneId && row.offsetBasis)?.offsetBasis : undefined;
          return { boneId: partId.boneId, property, keys: track.keys, ...(offsetBasis ? { offsetBasis } : {}) };
        }),
      ],
    }),
  });
}

function storeActionPartTracks(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  partId: CharacterActionSourceTarget,
  nextTracks: readonly AnimationTrack[],
): Project {
  // Re-validate the event/action reference and the source snapshot before the
  // atomic replacement, so a late drag can never write a re-pointed segment.
  const { character, action: current } = currentInstanceEditContext(project, edit);
  const nextAction = replaceActionSourceTargetTracks(current, partId, nextTracks);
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
  partId: CharacterActionSourceTarget,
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
      partId: typeof partId === 'string' ? partId : partId.boneId,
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
  partId: CharacterActionSourceTarget,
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
  partId: CharacterActionSourceTarget,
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
  partId: CharacterActionSourceTarget,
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

function currentUnsharedSourceGroup(project: Project, edit: ResolvedCharacterActionInstanceEdit): CurrentInstanceEditContext {
  const context = currentInstanceEditContext(project, edit);
  assertShotEditable(project, context.shot.id);
  if (isCharacterActionCopySharedByOtherEvents(project, { shotId: context.shot.id, layerId: context.layer.id, eventId: context.event.id }))
    throw new Error('此动作副本仍被其他动作段引用；请先独立复制本段，再成组移动。');
  if (project.shots.some(shot => shot.retainedBeyondDuration?.timelineEvents.some(event =>
    event.type === 'character-action' && event.actionId === context.action.id &&
    (shot.id !== context.shot.id || event.id !== context.event.id || event.layerId !== context.layer.id))))
    throw new Error('此动作副本还有缩短镜头时暂存的其他动作段引用；请先分离动作。');
  if ((project.shotTakes ?? []).some(set => {
    const shot = project.shots.find(row => row.id === set.shotId);
    return !!shot && set.takes.some(take => {
      if (take.id === set.activeId) return false;
      const alternate = readShotTake(shot, take.overrides);
      return [...alternate.timelineEvents, ...(alternate.retainedBeyondDuration?.timelineEvents ?? [])]
        .some(event => event.type === 'character-action' && event.actionId === context.action.id);
    });
  })) throw new Error('此动作副本仍被另一个保存的演法引用；为保持该演法，请先建立不共享的动作。');
  if (context.shot.sharedSceneLink || context.shot.projectedCompositionId) throw new Error('共享场景或合成投影须从原编辑入口成组修改。');
  if (JSON.stringify(context.event) !== JSON.stringify(edit.event)) throw new Error('动作段时钟已变化，请重新选择。');
  return context;
}

/** Borrow only the authored native top-level root/hip translation trajectory.
 * This is not mass/physical center-of-gravity estimation. The target's existing stage foot locks must actually solve every native frame. Only
 * the selected private action's previously unowned translation channels change.
 */
export function planCharacterActionRootBorrow(project: Project, edit: ResolvedCharacterActionInstanceEdit,
  input: { sourceCharacterId: string; sourceActionId: string; translationScale: number }) {
  const context = currentUnsharedSourceGroup(project, edit);
  const { shot, layer, character, event, action, mapping } = context;
  const duration = event.endMs - event.startMs;
  const frames = frameIndexForTimeMs(event.endMs) - frameIndexForTimeMs(event.startMs);
  if (project.fps !== TIMELINE_FPS || !isValidFrameTime(event.startMs) || !isValidFrameTime(event.endMs) ||
    frames < 2 || frames > 120 || mapping.sourceStartMs !== 0 || mapping.sourceEndMs !== duration ||
    characterActionSourceExtentMs(action) !== duration || mapping.playbackRate !== 1 || mapping.reverse || mapping.loop ||
    mapping.sourceEndBehavior === 'release' || event.directionSign === -1 || (event.weight ?? 1) !== 1 ||
    (event.amplitudeScale ?? 1) !== 1 || event.mask || event.blendMode === 'additive' ||
    event.fadeInMs || event.fadeOutMs || (project.editorialSequences ?? []).some(sequence =>
      sequence.occurrences.some(row => row.shotId === shot.id)) ||
    shot.timelineEvents.some(row => row.type === 'character-action' && row.layerId === layer.id &&
      row.id !== event.id && row.startMs < event.endMs && row.endMs > event.startMs)) {
    throw Error('请选择独立、全长、原速且无混合的普通动作源段（2–120 帧）。');
  }
  if (!Number.isFinite(input.translationScale) || input.translationScale <= 0 || input.translationScale > 4)
    throw Error('根位移比例必须在 0 到 4 之间。');
  if ((project.shotTemplates ?? []).some(template => [...template.snapshot.timelineEvents,
    ...(template.snapshot.retainedBeyondDuration?.timelineEvents ?? [])].some(row => row.type === 'character-action' && row.actionId === action.id)))
    throw Error('该动作仍被已保存模板引用，请保持原版。');
  // Only the exact adopted, unmodified seat pass can establish seated support;
  // unknown parent keys and other contact owners remain outside this operation.
  const intersectingPasses = (layer.contactPasses ?? []).filter(pass =>
    pass.startMs < event.endMs && pass.endMs > event.startMs);
  const seatPass = intersectingPasses.length === 1 ? intersectingPasses[0] : undefined;
  const seat = seatPass?.kind === 'seat' && seatPass.shotId === shot.id && seatPass.layerId === layer.id && seatPass.seatTiming &&
    frameTimeMs(seatPass.seatTiming.sitFrame) <= event.startMs && frameTimeMs(seatPass.seatTiming.releaseFrame) >= event.endMs &&
    hasCurrentGeneratedContactPass(project, seatPass) &&
    !(layer.parentKeys ?? []).some(key => key.timeMs >= event.startMs && key.timeMs < event.endMs &&
      !seatPass.parents.some(parent => JSON.stringify(parent.after) === JSON.stringify(key))) ? seatPass.seatTiming : undefined;
  const independentSeats = (layer.contactPasses ?? []).filter(pass =>
    pass.kind === 'seat' && pass.shotId === shot.id && pass.layerId === layer.id && pass.seatTiming &&
    (pass.endMs <= event.startMs || pass.startMs >= event.endMs) && hasCurrentGeneratedContactPass(project, pass));
  const unrelatedKeys = layer.parentKeys?.some(key =>
    !independentSeats.some(pass => pass.parents.some(parent => JSON.stringify(parent.after) === JSON.stringify(key))));
  const relatedContact = project.shots.some(candidate => candidate.layers.some(other => other.contactPasses?.some(pass =>
    !(seat && pass === seatPass) && !independentSeats.includes(pass) &&
    (pass.layerId === layer.id || pass.locks.some(lock => lock.layerId === layer.id) ||
    pass.handoffTiming?.first.actorId === layer.id || pass.handoffTiming?.second.actorId === layer.id ||
    pass.catchTiming?.receiverId === layer.id || pass.catchTiming?.flight.releaseFromActorId === layer.id ||
    pass.handoffLink?.kind === 'editorial' && pass.handoffLink.actorPairs.some(pair => pair.left === layer.id || pair.right === layer.id)))));
  if (relatedContact || activeRiglessAppearance(character, layer) || layer.characterAppearance || layer.parentLayerId ||
    layer.parentSpaceOffset || layer.parentAttachment || (!seat && unrelatedKeys) || layer.animationTimeLink ||
    (!seat && layer.contactPasses?.some(pass => !independentSeats.includes(pass))) || layer.doorGrip || layer.comicGazeOwnership || layer.creativeActionBindings?.length ||
    layer.controllerTracks?.length || layer.controllerValues || layer.proceduralMotion?.some(row => row.enabled) ||
    layer.particleEmitter || layer.pinWarp || layer.maskTargets || layer.cameraSpace === 'screen' || layer.depthKeys?.length ||
    !layer.shotMotion?.adaptiveBasis ||
    shot.layers.some(other => other.id !== layer.id && (other.parentLayerId === layer.id ||
      other.parentKeys?.some(key => key.parentLayerId === layer.id) ||
      other.animationTimeLink?.sourceLayerId === layer.id || other.maskTargets?.includes(layer.id) ||
      other.particleEmitter?.anchor?.layerId === layer.id || other.comicGazeOwnership?.input.targetLayerId === layer.id))) {
    throw Error('当前角色存在附着、支撑座面、关联控制或其他复杂依赖；请保留原动作，先独立校准。');
  }
  const donor = project.characters.find(row => row.id === input.sourceCharacterId);
  const donorAction = donor?.actions?.find(row => row.id === input.sourceActionId);
  if (donor?.mode !== 'adaptive-parts' || donor.id === character.id || !donorAction || !('kind' in donorAction) ||
    ('instanceScope' in donorAction && donorAction.instanceScope) || characterActionSourceExtentMs(donorAction) !== duration)
    throw Error('请选择另一位演员同长的普通分件动作定义。');
  const root = (actor: AdaptivePartsCharacter) => {
    const roots = actor.bones?.filter(bone => bone.parentBoneId === null) ?? [];
    if (roots.length !== 1 || !roots[0] || !['root','hips'].includes(roots[0].semanticSlot ?? '') ||
      !resolveCharacterBoneTree(actor).ok) throw Error('需要明确标定且唯一的顶层根骨或骨盆，不能按名称猜测。');
    return roots[0];
  };
  const sourceRoot = root(donor), targetRoot = root(character);
  if (sourceRoot.semanticSlot !== targetRoot.semanticSlot) throw Error('两位演员的顶层根骨语义不同，不能直接借位移。');
  if (targetRoot.partId && characterBoneProtectedPartIds(character).has(targetRoot.partId))
    throw Error('目标根骨属于受保护的面部部件。');
  const isTranslation = (track: NonNullable<LayeredCharacterAction['boneTracks']>[number], boneId: string) =>
    track.boneId === boneId && (track.property === 'transform.offsetX' || track.property === 'transform.offsetY');
  if (action.boneTracks?.some(track => isTranslation(track, targetRoot.id)) ||
    layer.shotMotion?.tracks.some(track => track.target.kind === 'character-bone' && track.target.boneId === targetRoot.id &&
      (track.property === 'transform.offsetX' || track.property === 'transform.offsetY')))
    throw Error('目标已有手排根位移，保留原轨；请另选未占用的动作副本。');
  const donorTracks = donorAction.boneTracks?.filter(track => isTranslation(track, sourceRoot.id)) ?? [];
  if (!donorTracks.length || donorTracks.some(track => track.offsetBasis !== undefined ||
    track.keys[0]?.timeMs !== 0 || track.keys.at(-1)?.timeMs !== duration || track.keys.length < 3 ||
    track.keys.some(key => !isValidFrameTime(key.timeMs)) ||
    Math.abs(track.keys[0]!.value - track.keys.at(-1)!.value) > 1e-8) ||
    !donorTracks.some(track => track.keys.some(key => key.value !== track.keys[0]!.value)))
    throw Error('源根骨没有可证明的完整往返位移轨，或带不同位移基准；不推测重心。');
  // Top-level offsets are authored in Character units. The operator
  // explicitly chooses the conversion ratio, rather than guessing from image size.
  const inserted = donorTracks.map(track => ({
    ...track, boneId: targetRoot.id,
    keys: track.keys.map(key => ({ ...key, value: (key.value - track.keys[0]!.value) * input.translationScale })),
  }));
  const feet = ['foot.L','foot.R'].flatMap(slot => {
    const bones = character.bones?.filter(bone => bone.semanticSlot === slot) ?? [];
    if (bones.length !== 1 && !seat) throw Error('需要明确标定的左右脚骨。');
    return bones.length === 1 ? [bones[0]!.id] : [];
  });
  const locks = (layer.endEffectorLocks ?? []).filter(lock =>
    (lock.activeRange?.startMs ?? 0) < event.endMs && (lock.activeRange?.endMs ?? shot.durationMs) > event.startMs);
  const bilateral = locks.length === 2 && feet.every(foot => locks.some(lock => lock.boneId === foot &&
    (lock.activeRange?.startMs ?? 0) <= event.startMs && (lock.activeRange?.endMs ?? shot.durationMs) >= event.endMs));
  if (locks.some(lock => !feet.includes(lock.boneId) || lock.space !== 'stage' || (lock.weight ?? 1) !== 1 ||
      lock.footRotationDeg !== undefined) || (!seat && !bilateral && (feet.some(foot => !locks.some(lock => lock.boneId === foot)) ||
        locks.some(lock => lock.targetSamples || !lock.activeRange || !isValidFrameTime(lock.activeRange.startMs) ||
          !isValidFrameTime(lock.activeRange.endMs)))))
    throw Error('需要明确的双脚舞台锁定或两脚分段支撑，且无独立脚方向锁；未知支撑保持原样。');
  const candidateAction = LayeredCharacterActionSchema.parse({ ...action, boneTracks: [...(action.boneTracks ?? []), ...inserted] });
  const candidate = replaceCharacterActions(project, character,
    (character.actions ?? []).map(row => row.id === action.id ? candidateAction : row));
  const updatedShot = candidate.shots.find(row => row.id === shot.id)!;
  const samples = Array.from({ length: frames }, (_, index) => {
    const timeMs = frameTimeMs(frameIndexForTimeMs(event.startMs) + index);
    const activeLocks = locks.filter(lock => characterEndEffectorLockActiveAt(lock,timeMs));
    if ((!seat && !activeLocks.length) || new Set(activeLocks.map(lock => lock.boneId)).size !== activeLocks.length)
      throw Error('第 ' + timeMs + 'ms 没有明确的单脚或双脚支撑，或支撑重叠；保持原动作。');
    const check = (value: Project, at: typeof shot) => {
      const stage = evaluateShotAtTime(at, timeMs, value).layers;
      const evaluated = stage.find(row => row.id === layer.id);
      const pose = evaluated?.characterBonePose?.find(row => row.boneId === targetRoot.id);
      if (!evaluated?.visible || evaluated.parentSpaceUnavailable || evaluated.effectiveCameraSpace === 'screen' ||
        !pose || evaluated.layeredCharacterAction?.action.id !== action.id ||
        activeLocks.some(lock => !evaluated.characterBonePose?.some(row => row.boneId === lock.boneId) ||
          evaluated.endEffectorResiduals?.some(row => row.lockId === lock.id)))
        throw Error('此候选在 ' + timeMs + 'ms 的现有双脚支撑未能核实；保留原动作。');
      // A static stage support is an explicit material point; do not infer
      // success merely from the absence of a solver warning.
      const stageMatrix = characterEndEffectorLayerStageMatrix(evaluated,layer.shotMotion!.adaptiveBasis!.fixedCharacterCenter);
      if (activeLocks.some(lock => {
        if (lock.targetSamples) return false; // the native solver already verifies sampled targets
        const foot = evaluated.characterBonePose!.find(row => row.boneId === lock.boneId)!.world;
        const actual = pointThroughContactMatrix(stageMatrix,{x:foot.tx,y:foot.ty});
        return Math.hypot(actual.x-lock.target.x,actual.y-lock.target.y) > CHARACTER_END_EFFECTOR_LOCK_TOLERANCE;
      })) throw Error('第 ' + timeMs + 'ms 的实际落脚支撑未能核实；保留原动作。');
      if (seat) {
        const chair = shot.layers.find(row => row.id === seat.seatLayerId);
        const support = stage.find(row => row.id === seat.seatLayerId);
        const hip = layer.contactMarks?.find(row => row.id === seat.hipMarkId);
        const back = layer.contactMarks?.find(row => row.id === seat.backMarkId);
        const seatMark = chair?.contactMarks?.find(row => row.id === seat.seatMarkId);
        const backMark = chair?.contactMarks?.find(row => row.id === seat.chairBackMarkId);
        if (!support?.visible || support.parentSpaceUnavailable || support.effectiveCameraSpace === 'screen' ||
          hip?.end || !hip || hip.anchorBoneId || back?.end || !back || back.anchorBoneId ||
          seatMark?.kind !== 'seat' || !seatMark.end || seatMark.anchorBoneId || !backMark || backMark.anchorBoneId ||
          resolveLayerParentBindingAtTime(layer,timeMs).parentLayerId !== seat.seatLayerId ||
          Math.abs((support.effectiveDepth ?? 0) - (evaluated.effectiveDepth ?? 0)) > 1e-6)
          throw Error('第 ' + timeMs + 'ms 的明确座面或靠背支撑已变化；保留原动作。');
        const actorWorld = evaluatedLayerWorldMatrix(evaluated);
        const hipPoint = pointThroughContactMatrix(actorWorld,hip.start);
        const rootPoint = pointThroughContactMatrix(stageMatrix,{x:pose.world.tx,y:pose.world.ty});
        const backPoint = pointThroughContactMatrix(actorWorld,back.start);
        // The existing explicit hip mark must map to the actual baseline root;
        // the back marker is an authored geometric proxy translated with it.
        const shift = {x:rootPoint.x-hipPoint.x,y:rootPoint.y-hipPoint.y};
        const chairWorld = evaluatedLayerWorldMatrix(support);
        const distanceToMark = (point: {x:number;y:number}, mark: typeof backMark) => {
          const start = pointThroughContactMatrix(chairWorld,mark.start);
          const end = mark.end && pointThroughContactMatrix(chairWorld,mark.end);
          const target = end ? projectPointOnContactLine(point,start,end) : start;
          return Math.hypot(point.x-target.x,point.y-target.y);
        };
        if ((value === project && Math.hypot(shift.x,shift.y) > CHARACTER_END_EFFECTOR_LOCK_TOLERANCE) ||
          distanceToMark(rootPoint,seatMark) > CHARACTER_END_EFFECTOR_LOCK_TOLERANCE ||
          distanceToMark({x:backPoint.x+shift.x,y:backPoint.y+shift.y},backMark) > 2)
          throw Error('第 ' + timeMs + 'ms 的原臀标记、目标座面或靠背支撑未能核实；不会覆盖原动作。');
      }
      return { x: pose.values.offsetX, y: pose.values.offsetY };
    };
    const before = check(project, shot), after = check(candidate, updatedShot);
    const sourceSample = resolveCharacterActionSourceSample(event, action, timeMs);
    if (!sourceSample || sourceSample.released || sourceSample.holding) throw Error('原动作源时钟无法完整核对。');
    const sourceOffset = { x: 0, y: 0 };
    for (const [axis, property] of [['x','transform.offsetX'],['y','transform.offsetY']] as const) {
      const channel = donorTracks.find(track => track.property === property);
      if (channel) sourceOffset[axis] = evaluateAnimationTrackAtTime(channel, sourceSample.continuousSourceTimeMs) - channel.keys[0]!.value;
      const expected = sourceOffset[axis] * input.translationScale;
      if ((channel && Math.abs(before[axis]) > 1e-6) || Math.abs(after[axis] - before[axis] - expected) > 1e-5)
        throw Error('目标根基准或实际位移评估不一致；不覆盖其他手调。');
    }
    return { timeMs, sourceOffset, before, after, supportBoneIds: activeLocks.map(lock=>lock.boneId) };
  });
  if (!samples.some(row => Math.hypot(row.after.x - row.before.x, row.after.y - row.before.y) > 1e-6))
    throw Error('正式逐帧求值未观察到目标根位移；保留原动作。');
  return { project: candidate, receipt: { basis: 'authored-root-translation' as const,
    physicalCenterOfGravity: 'unverified' as const, sourceCharacterId: donor.id, sourceActionId: donorAction.id,
    sourceBoneId: sourceRoot.id, targetBoneId: targetRoot.id, translationScale: input.translationScale,
    support: seat ? 'existing-seat-contact-checked-at-native-frames' as const : bilateral ? 'existing-bilateral-stage-locks-checked-at-native-frames' as const : 'existing-alternating-stage-locks-checked-at-native-frames' as const, samples } };
}

/** Source-clock amplitude edit on one actual, exclusive instance action copy.
 * The source clip is not baked, retimed, duplicated or shared by a late write. */
export function refineCharacterActionInstanceSourceAmplitude(project: Project, edit: ResolvedCharacterActionInstanceEdit,
  raw: PrivateCharacterSourceAmplitude): Project {
  const entries = PrivateCharacterSourceAmplitudeSchema.parse(raw);
  const context = currentUnsharedSourceGroup(project, edit);
  if (activeRiglessAppearance(context.character, context.layer))
    throw Error('此出场暂用整图，请恢复骨骼后再调整动作源幅度。');
  if (context.layer.locked || context.mapping.loop || context.mapping.reverse ||
      context.mapping.playbackRate !== 1 || context.event.mask ||
      context.layer.endEffectorLocks?.some(lock => (lock.activeRange?.startMs ?? 0) < context.event.endMs &&
        (lock.activeRange?.endMs ?? context.shot.durationMs) > context.event.startMs) ||
      (project.editorialSequences ?? []).flatMap(sequence => sequence.occurrences.filter(row => row.shotId === context.shot.id)).length > 1 ||
      context.shot.timelineEvents.some(row => row.type === 'character-action' && row.layerId === context.layer.id &&
        row.id !== context.event.id && row.startMs < context.event.endMs && row.endMs > context.event.startMs))
    throw Error('动作源范围含循环、重叠、遮罩、锁定或共享出场，请先明确独立演法。');
  const rig = resolveEffectiveRig(context.character, context.layer);
  const protectedParts = characterBoneProtectedPartIds(rig);
  let action = context.action;
  for (const entry of entries) {
    const { target, property, expectedKeys, factor } = entry;
    if (target.layerId !== context.layer.id || (target.kind !== 'character-part' && target.kind !== 'character-bone'))
      throw Error('请选择实际动作分件或骨骼。');
    const part = target.kind === 'character-part' ? rig.parts.find(row => row.partId === target.partId) : undefined;
    const bone = target.kind === 'character-bone' ? rig.bones?.find(row => row.id === target.boneId) : undefined;
    if ((!part && !bone) || (part && protectedParts.has(part.partId)) ||
        (bone?.partId && protectedParts.has(bone.partId))) throw Error('所选分件或骨骼不存在或受脸部控制保护。');
    const track = target.kind === 'character-part'
      ? action.tracks.find(row => row.partId === target.partId && row.property === property)
      : action.boneTracks?.find(row => row.boneId === target.boneId && row.property === property);
    const start = expectedKeys[0]!.timeMs, end = expectedKeys.at(-1)!.timeMs;
    if (!track || stableReceiptJson(track.keys.filter(key => key.timeMs >= start && key.timeMs <= end)) !== stableReceiptJson(expectedKeys) ||
        expectedKeys.some((key, index) => !isValidFrameTime(key.timeMs) || !isCharacterActionSourceFrameEditable(context.mapping, actionSourceFrameIndex(key.timeMs)) ||
          (characterActionSourceFrameShotTime(context.event, context.mapping, actionSourceFrameIndex(key.timeMs)) === null &&
            !(index === expectedKeys.length - 1 && key.timeMs === context.mapping.sourceStartMs + context.event.endMs - context.event.startMs))))
      throw Error('实际动作源关键帧已变化或不在可见源范围。');
    const keys = refineInteriorAmplitude(track.keys, start, end, factor);
    // Additive blend subtracts its reference pose globally. An edited interior
    // reference would change every evaluated sample, including unchanged endpoints.
    if (context.event.blendMode === 'additive' && context.event.referenceTimeMs !== undefined &&
        context.event.referenceTimeMs > start && context.event.referenceTimeMs < end &&
        keys.some((key, i) => key !== track.keys[i])) throw Error('加法混合参考姿势在修改区段内；请先保留参考姿势。');
    if (bone && property === 'transform.rotationDeg' && keys.some(key => key.timeMs > start && key.timeMs < end &&
        clampCharacterBonePoseRotation(bone, key.value) !== key.value)) throw Error('幅度超出骨骼旋转约束。');
    if (keys.every((key, i) => key === track.keys[i])) continue;
    // Amplitude only changes existing keys. Keep sibling order and per-track metadata.
    action = target.kind === 'character-part'
      ? { ...action, tracks: action.tracks.map(row => row === track ? { ...row, keys } : row) }
      : { ...action, boneTracks: action.boneTracks?.map(row => row === track ? { ...row, keys } : row) };
  }
  if (action === context.action) return project;
  return replaceCharacterActions(project, context.character, (context.character.actions ?? []).map(row => row.id === action.id ? action : row));
}

export interface CharacterActionSourceSelection {
  target: CharacterActionSourceTarget;
  sourceTimesMs: readonly number[];
  property?: typeof TransformAnimationPropertySchema.options[number];
}

/** Move selected source keys on explicitly chosen Part/Bone rows
 * as one immutable action write; audio/event clocks remain untouched. */
export function retimeCharacterActionInstanceSourceGroup(
  project: Project, edit: ResolvedCharacterActionInstanceEdit,
  groups: readonly CharacterActionSourceSelection[], deltaFrames: number,
): Project {
  const context = currentUnsharedSourceGroup(project, edit);
  if (!groups.length || (groups.length === 1 && !groups[0]!.property) || groups.length > 64 || !Number.isSafeInteger(deltaFrames))
    throw new Error('请选择单条属性或多个分件、骨骼，并指定整数帧偏移。');
  if (JSON.stringify(context.event) !== JSON.stringify(edit.event)) throw new Error('动作段时钟已变化，请重新选择。');
  const rig = resolveEffectiveRig(context.character, context.layer);
  const lockedBones = new Set(resolveCharacterEndEffectorBoneCoverage({
    character: rig, locks: context.layer.endEffectorLocks ?? [], durationMs: context.shot.durationMs,
    protectedPartIds: characterBoneProtectedPartIds(rig),
  }).filter(row => row.startMs < context.event.endMs && row.endMs > context.event.startMs).map(row => row.boneId));
  const owners = new Set<string>();
  const plans = groups.map(({ target, sourceTimesMs, property }) => {
    const part = typeof target === 'string' ? rig.parts.find(row => row.partId === target) : undefined;
    const bone = typeof target !== 'string' ? rig.bones?.find(row => row.id === target.boneId) :
      rig.bones?.find(row => row.partId === target);
    if (typeof target === 'string' && !part || typeof target !== 'string' && !bone)
      throw new Error('所选分件或骨骼在当前角色中不存在。');
    if (bone && lockedBones.has(bone.id)) throw new Error('所选轨道有末端锁定覆盖；请保留此锁定并另选分组。');
    const key = typeof target === 'string' ? 'part:' + target : 'bone:' + target.boneId;
    if (owners.has(key)) throw new Error('同一轨道不能重复加入分组。');
    owners.add(key);
    const authored = characterActionSourceKeyFrameTimes(context.action, target, context.mapping, property);
    if (!sourceTimesMs.length || sourceTimesMs.length > 100 || new Set(sourceTimesMs).size !== sourceTimesMs.length ||
        sourceTimesMs.some(time => !isValidFrameTime(time) || !authored.includes(time)))
      throw new Error('每条轨道须选择存在的、不重复的动作源关键帧。');
    const plan = planCharacterActionInstanceSourceKeysRetime(edit, target, sourceTimesMs, deltaFrames, property);
    return { target, property, ...plan };
  });
  if (!plans.some(plan => plan.changed)) return project;
  let action = context.action;
  for (const plan of plans) {
    if (!plan.changed) continue;
    const { target, property } = plan;
    const tracks = actionPartTracksAsAnimationTracks(context.action, context.layer.id, target)
      .filter(track => property === undefined || track.property === property);
    const moved = applyTargetKeyMoves(tracks, actionPartTargetRef(context.layer.id, target), plan.moves);
    // Keep untouched siblings, bone offset bases and authored track order intact.
    const byProperty = new Map(moved.map(track => [track.property, track.keys]));
    action = typeof target === 'string'
      ? { ...action, tracks: action.tracks.map(row => row.partId === target && byProperty.has(row.property)
        ? { ...row, keys: byProperty.get(row.property)! } : row) }
      : { ...action, boneTracks: action.boneTracks?.map(row => row.boneId === target.boneId && byProperty.has(row.property)
        ? { ...row, keys: byProperty.get(row.property)! } : row) };
  }
  return replaceCharacterActions(project, context.character, (context.character.actions ?? []).map(row => row.id === action.id ? action : row));
}

/** Plan the source-frame batch without mutating the project. */
export function planCharacterActionInstanceSourceKeysRetime(
  edit: ResolvedCharacterActionInstanceEdit,
  partId: CharacterActionSourceTarget,
  fromSourceFrameTimesMs: readonly number[],
  sourceDeltaFrames: number,
  property?: CharacterActionSourceSelection['property'],
): { changed: boolean; moves: readonly { fromTimeMs: number; toTimeMs: number }[] } {
  const mapping = requireSupportedMapping(edit);
  const fromTimesMs = editableSourceFrameTimes(mapping, fromSourceFrameTimesMs);
  if (!Number.isInteger(sourceDeltaFrames)) throw new Error('帧偏移量必须是整数。');
  if (sourceDeltaFrames === 0) {
    return { changed: false, moves: fromTimesMs.map((timeMs) => ({ fromTimeMs: timeMs, toTimeMs: timeMs })) };
  }
  const target = actionPartTargetRef(edit.layerId, partId);
  const tracks = actionPartTracksAsAnimationTracks(edit.action, edit.layerId, partId)
    .filter(track => property === undefined || track.property === property);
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

/** Atomically shift several source composite keys by a Shot-frame delta. */
export function retimeCharacterActionInstanceKeys(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  partId: CharacterActionSourceTarget,
  fromShotTimesMs: readonly number[],
  deltaFrames: number,
  sourceDeltaFrames?: number,
): Project {
  const mapping = requireSupportedMapping(edit);
  const fromTimesMs = fromShotTimesMs.map((timeMs) => sourceFrameAtShotTimeMs(edit, timeMs).sourceFrameTimeMs);
  const resolvedSourceDelta = sourceDeltaFrames ?? Math.round(deltaFrames * mapping.playbackRate * (mapping.reverse ? -1 : 1));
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
  partId: CharacterActionSourceTarget,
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
    sourceDeltaFrames ?? Math.round(deltaFrames * mapping.playbackRate * (mapping.reverse ? -1 : 1)),
  );
}

/** Paste a full pose snapshot at the edit's source frame (same seed semantics). */
export function pasteCharacterActionInstancePose(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  partId: CharacterActionSourceTarget,
  pose: AnimationMotionValues,
): Project {
  return writeCharacterActionInstanceValues(project, edit, partId, pose);
}

/** Set the outgoing easing of one source composite key. */
export function setCharacterActionInstanceKeyEasingAtSourceFrame(
  project: Project,
  edit: ResolvedCharacterActionInstanceEdit,
  partId: CharacterActionSourceTarget,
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
  partId: CharacterActionSourceTarget,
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

/** Lane outgoing-interval probe for a marker displayed at `shotTimeMs`. */
export function characterActionInstanceHasOutgoingIntervalAtShotTime(
  edit: ResolvedCharacterActionInstanceEdit,
  partId: CharacterActionSourceTarget,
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
  partId: CharacterActionSourceTarget,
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
  reverse?: boolean;
  loopCount?: number | null;
  sourceEndBehavior?: 'hold' | 'release';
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
  if (input.reverse !== undefined || input.loopCount !== undefined || input.sourceEndBehavior !== undefined) {
    const context = sourceEditContext(next, address);
    const reverse = input.reverse === undefined ? context.event.reverse : input.reverse || undefined;
    const loopCount = input.loopCount === undefined ? context.event.loopCount : input.loopCount ?? undefined;
    const sourceEndBehavior = input.sourceEndBehavior === undefined ? context.event.sourceEndBehavior
      : input.sourceEndBehavior === 'release' ? 'release' : undefined;
    if (reverse !== context.event.reverse || loopCount !== context.event.loopCount ||
        sourceEndBehavior !== context.event.sourceEndBehavior) {
      next = replaceCharacterActionEvent(next, context, { reverse, loopCount, sourceEndBehavior });
    }
  }
  return next;
}
