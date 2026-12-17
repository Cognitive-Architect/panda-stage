import { createCharacterPartAnimationClip } from '../character-part-animation';
import {
  CHARACTER_ACTION_SOURCE_MAX_RATE,
  CHARACTER_ACTION_SOURCE_MIN_RATE,
} from '../constants';
import {
  evaluateControllerValueAtTime,
  interpolateControllerPose,
} from '../evaluate-character-controller';
import { evaluateShotAtTime } from '../evaluate-shot-at-time';
import {
  CharacterControllerDefinitionSchema,
  ProjectSchema,
  type AdaptivePartsCharacter,
  type AnimationInterpolation,
  type AnimationKey,
  type AnimationProperty,
  type AnimationTargetRef,
  type AnimationTrack,
  type Character,
  type CharacterControllerDefinition,
  type CharacterControllerPoseSample,
  type Layer,
  type LayerControllerTrack,
  type Project,
  type Shot,
} from '../models';
import { frameIndexForTimeMs, frameTimeMs } from '../timeline/frame-grid';

function quantizeFrame(timeMs: number): number {
  return frameTimeMs(frameIndexForTimeMs(timeMs));
}

function sameTargetRef(a: AnimationTargetRef, b: AnimationTargetRef): boolean {
  if (a.kind !== b.kind || a.layerId !== b.layerId) return false;
  if (a.kind === 'character-part' && b.kind === 'character-part') return a.partId === b.partId;
  if (a.kind === 'character-bone' && b.kind === 'character-bone') return a.boneId === b.boneId;
  if (a.kind === 'character-node' && b.kind === 'character-node') return a.nodeId === b.nodeId;
  return true;
}

/**
 * Q57–Q60: Adds or updates a reusable 1D/2D Creative Controller on a Character definition.
 */
export function upsertCharacterController(
  rawProject: Project,
  characterId: string,
  rawDefinition: CharacterControllerDefinition,
  now: () => Date = () => new Date(),
): Project {
  const project = ProjectSchema.parse(rawProject);
  const character = project.characters.find((candidate) => candidate.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') {
    throw new Error('只有分件/骨骼角色支持高层控制器定义。');
  }
  const definition = CharacterControllerDefinitionSchema.parse(rawDefinition);
  const partIds = new Set(character.parts.map((p) => p.partId));
  const boneIds = new Set((character.bones ?? []).map((b) => b.id));
  const exprIds = new Set((character.expressions ?? []).map((e) => e.id));

  for (const sample of definition.samples) {
    for (const partId of Object.keys(sample.parts ?? {})) {
      if (!partIds.has(partId)) {
        throw new Error(`控制器样本引用了角色不存在的部件：${partId}`);
      }
    }
    for (const boneId of Object.keys(sample.bones ?? {})) {
      if (!boneIds.has(boneId)) {
        throw new Error(`控制器样本引用了角色不存在的骨骼：${boneId}`);
      }
    }
    if (sample.expressionId && !exprIds.has(sample.expressionId)) {
      throw new Error(`控制器样本引用了角色不存在的表情：${sample.expressionId}`);
    }
  }

  const existing = character.controllers ?? [];
  const idx = existing.findIndex((c) => c.id === definition.id);
  const nextControllers =
    idx >= 0
      ? existing.map((c, i) => (i === idx ? definition : c))
      : [...existing, definition];

  return ProjectSchema.parse({
    ...project,
    characters: project.characters.map((candidate) =>
      candidate.id === characterId && candidate.mode === 'adaptive-parts'
        ? { ...candidate, controllers: nextControllers }
        : candidate,
    ),
    updatedAt: now().toISOString(),
  });
}

export interface CreateControllerFromBodyPosesInput {
  readonly id?: string;
  readonly name: string;
  readonly dimension: '1d' | '2d';
  readonly xRange?: { readonly min: number; readonly max: number; readonly defaultValue: number };
  readonly yRange?: { readonly min: number; readonly max: number; readonly defaultValue: number };
  readonly poseBindings: readonly {
    readonly bodyPoseId: string;
    readonly x: number;
    readonly y?: number;
    readonly expressionId?: string;
  }[];
  readonly builtinKind?: CharacterControllerDefinition['builtinKind'];
}

/**
 * Q58/U13: Builds a reusable 1D or 2D Creative Controller directly from existing
 * `Character.bodyPoses` snapshots, decoupling the saved controller samples from
 * future deletion of temporary poses!
 */
export function createControllerFromBodyPoses(
  rawProject: Project,
  characterId: string,
  input: CreateControllerFromBodyPosesInput,
  now: () => Date = () => new Date(),
): { readonly project: Project; readonly controller: CharacterControllerDefinition } {
  const project = ProjectSchema.parse(rawProject);
  const character = project.characters.find((candidate) => candidate.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') {
    throw new Error('只有分件/骨骼角色支持从身体姿势建立控制器。');
  }
  const poses = character.bodyPoses ?? [];
  if (input.poseBindings.length < 2) {
    throw new Error('建立控制器至少需要 2 个控制姿势样本。');
  }

  const samples: CharacterControllerPoseSample[] = input.poseBindings.map((binding) => {
    const pose = poses.find((candidate) => candidate.id === binding.bodyPoseId);
    if (!pose) throw new Error(`找不到身体姿势：${binding.bodyPoseId}`);
    const parts: NonNullable<CharacterControllerPoseSample['parts']> = {};
    for (const part of pose.parts) {
      const props = part.properties;
      const entry: NonNullable<CharacterControllerPoseSample['parts']>[string] = {};
      if (props['transform.offsetX'] !== undefined) entry.offsetX = props['transform.offsetX'];
      if (props['transform.offsetY'] !== undefined) entry.offsetY = props['transform.offsetY'];
      if (props['transform.rotationDeg'] !== undefined) entry.rotationDeg = props['transform.rotationDeg'];
      if (props['transform.scaleX'] !== undefined) entry.scaleX = props['transform.scaleX'];
      if (props['transform.scaleY'] !== undefined) entry.scaleY = props['transform.scaleY'];
      if (Object.keys(entry).length > 0) parts[part.partId] = entry;
    }
    const bones: NonNullable<CharacterControllerPoseSample['bones']> = {};
    for (const bone of pose.bones ?? []) {
      const boneEntry: NonNullable<CharacterControllerPoseSample['bones']>[string] = {};
      if (bone.pose.rotationDeg !== undefined) boneEntry.rotationDeg = bone.pose.rotationDeg;
      if (bone.pose.offsetX !== undefined) boneEntry.offsetX = bone.pose.offsetX;
      if (bone.pose.offsetY !== undefined) boneEntry.offsetY = bone.pose.offsetY;
      if (bone.pose.scaleX !== undefined) boneEntry.scaleX = bone.pose.scaleX;
      if (bone.pose.scaleY !== undefined) boneEntry.scaleY = bone.pose.scaleY;
      if (Object.keys(boneEntry).length > 0) bones[bone.boneId] = boneEntry;
    }
    return {
      id: crypto.randomUUID(),
      label: pose.name,
      x: binding.x,
      ...(input.dimension === '2d' ? { y: binding.y ?? 0 } : {}),
      ...(Object.keys(parts).length > 0 ? { parts } : {}),
      ...(Object.keys(bones).length > 0 ? { bones } : {}),
      ...(binding.expressionId ? { expressionId: binding.expressionId } : {}),
    };
  });

  const xs = samples.map((s) => s.x);
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  const xRange = input.xRange ?? {
    min: xMin < xMax ? xMin : 0,
    max: xMin < xMax ? xMax : 1,
    defaultValue: xMin <= 0 && xMax >= 0 ? 0 : xMin,
  };

  let yRange = input.yRange;
  if (input.dimension === '2d' && !yRange) {
    const ys = samples.map((s) => s.y ?? 0);
    const yMin = Math.min(...ys);
    const yMax = Math.max(...ys);
    yRange = {
      min: yMin < yMax ? yMin : 0,
      max: yMin < yMax ? yMax : 1,
      defaultValue: yMin <= 0 && yMax >= 0 ? 0 : yMin,
    };
  }

  const controller = CharacterControllerDefinitionSchema.parse({
    id: input.id ?? crypto.randomUUID(),
    name: input.name,
    dimension: input.dimension,
    xRange,
    ...(yRange ? { yRange } : {}),
    samples,
    priority: 0,
    ...(input.builtinKind ? { builtinKind: input.builtinKind } : {}),
  });

  const nextProject = upsertCharacterController(project, characterId, controller, now);
  return { project: nextProject, controller };
}

export interface CompatibleBuiltinControllerSuggestion {
  readonly builtinKind: NonNullable<CharacterControllerDefinition['builtinKind']>;
  readonly label: string;
  readonly dimension: '1d' | '2d';
  readonly targetIds: readonly string[];
}

/**
 * Q62: Inspects the real structure of a Character (parts, bones, expressions) and
 * returns ONLY genuinely compatible built-in controllers. Single-image characters
 * receive no fake head-turn or arm-raise suggestions.
 */
export function listCompatibleBuiltinControllers(
  character: Character,
): readonly CompatibleBuiltinControllerSuggestion[] {
  if (character.mode !== 'adaptive-parts') return [];
  const suggestions: CompatibleBuiltinControllerSuggestion[] = [];

  const headParts = character.parts.filter((part) => {
    const hint = `${part.partId} ${part.displayName ?? ''}`.toLowerCase();
    return hint.includes('head') || hint.includes('头') || hint.includes('face') || hint.includes('脸');
  });
  if (headParts.length > 0) {
    suggestions.push({
      builtinKind: 'head-turn',
      label: '头部转向',
      dimension: '2d',
      targetIds: headParts.map((p) => p.partId),
    });
  }

  const armBones = (character.bones ?? []).filter((bone) => {
    const hint = `${bone.id} ${bone.name}`.toLowerCase();
    return hint.includes('arm') || hint.includes('hand') || hint.includes('手') || hint.includes('臂');
  });
  const armParts = character.parts.filter((part) => {
    const hint = `${part.partId} ${part.displayName ?? ''}`.toLowerCase();
    return hint.includes('arm') || hint.includes('hand') || hint.includes('手') || hint.includes('臂');
  });
  if (armBones.length > 0 || armParts.length > 0) {
    suggestions.push({
      builtinKind: 'arm-raise',
      label: '抬手控制',
      dimension: '1d',
      targetIds:
        armBones.length > 0
          ? armBones.map((b) => b.id)
          : armParts.map((p) => p.partId),
    });
  }

  if ((character.expressions?.length ?? 0) >= 2) {
    suggestions.push({
      builtinKind: 'expression-dial',
      label: '表情切换滑杆',
      dimension: '1d',
      targetIds: character.expressions!.map((e) => e.id),
    });
  }

  return suggestions;
}

/**
 * Q60/U13–U14: Sets an instance's static control value without modifying the shared
 * Character definition or other instances.
 */
export function setLayerControllerValue(
  rawProject: Project,
  shotId: string,
  layerId: string,
  controllerId: string,
  value: { readonly x: number; readonly y?: number },
  now: () => Date = () => new Date(),
): Project {
  const project = ProjectSchema.parse(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === layerId);
  if (!shot || !layer) throw new Error('指定镜头或图层不存在。');
  if (layer.locked) throw new Error('图层已锁定，无法修改控制器参数。');
  if (layer.source.kind !== 'character') throw new Error('只有角色图层支持控制器。');

  const character = project.characters.find(
    (candidate): candidate is AdaptivePartsCharacter =>
      candidate.id === (layer.source as { characterId: string }).characterId &&
      candidate.mode === 'adaptive-parts',
  );
  const controller = character?.controllers?.find((c) => c.id === controllerId);
  if (!controller) throw new Error('角色未定义指定的控制器。');

  const clampedX = Math.min(controller.xRange.max, Math.max(controller.xRange.min, value.x));
  const clampedY =
    controller.dimension === '2d' && controller.yRange
      ? Math.min(
          controller.yRange.max,
          Math.max(controller.yRange.min, value.y ?? controller.yRange.defaultValue),
        )
      : undefined;

  const nextLayer: Layer = {
    ...layer,
    controllerValues: {
      ...(layer.controllerValues ?? {}),
      [controllerId]: {
        x: clampedX,
        ...(clampedY !== undefined ? { y: clampedY } : {}),
      },
    },
  };

  return ProjectSchema.parse({
    ...project,
    shots: project.shots.map((candidate) =>
      candidate.id === shot.id
        ? {
            ...candidate,
            layers: candidate.layers.map((l) => (l.id === layer.id ? nextLayer : l)),
          }
        : candidate,
    ),
    updatedAt: now().toISOString(),
  });
}

/**
 * Q61/U14: Writes a formal frame-grid keyframe on a Layer's controller track.
 */
export function setLayerControllerKey(
  rawProject: Project,
  shotId: string,
  layerId: string,
  controllerId: string,
  axis: 'x' | 'y',
  rawTimeMs: number,
  rawValue: number,
  interpolation: AnimationInterpolation = 'linear',
  now: () => Date = () => new Date(),
): Project {
  const project = ProjectSchema.parse(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === layerId);
  if (!shot || !layer) throw new Error('指定镜头或图层不存在。');
  if (layer.locked) throw new Error('图层已锁定，无法写入控制器关键帧。');
  if (layer.source.kind !== 'character') throw new Error('只有角色图层支持控制器关键帧。');

  const character = project.characters.find(
    (candidate): candidate is AdaptivePartsCharacter =>
      candidate.id === (layer.source as { characterId: string }).characterId &&
      candidate.mode === 'adaptive-parts',
  );
  const controller = character?.controllers?.find((c) => c.id === controllerId);
  if (!controller) throw new Error('角色未定义指定的控制器。');
  if (axis === 'y' && controller.dimension !== '2d') {
    throw new Error('一维控制器不支持 Y 轴关键帧。');
  }

  const timeMs = Math.min(shot.durationMs, Math.max(0, quantizeFrame(rawTimeMs)));
  const range = axis === 'x' ? controller.xRange : controller.yRange!;
  const value = Math.min(range.max, Math.max(range.min, rawValue));

  const existingTracks = layer.controllerTracks ?? [];
  const trackIdx = existingTracks.findIndex(
    (track) => track.controllerId === controllerId && track.axis === axis,
  );

  const newKey: AnimationKey = {
    timeMs,
    value,
    interpolationToNext: interpolation,
  };

  let nextTracks: LayerControllerTrack[];
  if (trackIdx >= 0) {
    const currentTrack = existingTracks[trackIdx]!;
    const mergedKeys = [
      ...currentTrack.keys.filter((k) => k.timeMs !== timeMs),
      newKey,
    ].sort((a, b) => a.timeMs - b.timeMs);
    nextTracks = existingTracks.map((t, i) =>
      i === trackIdx ? { ...t, keys: mergedKeys } : t,
    );
  } else {
    const baseDefault =
      axis === 'x'
        ? layer.controllerValues?.[controllerId]?.x ?? range.defaultValue
        : layer.controllerValues?.[controllerId]?.y ?? range.defaultValue;
    const keys: AnimationKey[] =
      timeMs === 0
        ? [newKey]
        : [
            { timeMs: 0, value: baseDefault, interpolationToNext: 'linear' },
            newKey,
          ];
    nextTracks = [...existingTracks, { controllerId, axis, keys }];
  }

  const nextLayer: Layer = {
    ...layer,
    controllerTracks: nextTracks,
  };

  return ProjectSchema.parse({
    ...project,
    shots: project.shots.map((candidate) =>
      candidate.id === shot.id
        ? {
            ...candidate,
            layers: candidate.layers.map((l) => (l.id === layer.id ? nextLayer : l)),
          }
        : candidate,
    ),
    updatedAt: now().toISOString(),
  });
}

/**
 * Q63: Updates instance-level parameters (playbackRate, amplitudeScale, directionSign)
 * on a specific `character-action` event without mutating the shared source action definition.
 */
export function setParameterizedActionInstanceParams(
  rawProject: Project,
  shotId: string,
  eventId: string,
  params: {
    readonly playbackRate?: number;
    readonly amplitudeScale?: number;
    readonly directionSign?: 1 | -1;
  },
  now: () => Date = () => new Date(),
): Project {
  const project = ProjectSchema.parse(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  const event = shot?.timelineEvents.find((e) => e.id === eventId);
  if (!shot || !event || event.type !== 'character-action') {
    throw new Error('未找到指定的角色动作实例事件。');
  }

  const nextEvent = {
    ...event,
    ...(params.playbackRate !== undefined
      ? {
          playbackRate: Math.min(
            CHARACTER_ACTION_SOURCE_MAX_RATE,
            Math.max(CHARACTER_ACTION_SOURCE_MIN_RATE, params.playbackRate),
          ),
        }
      : {}),
    ...(params.amplitudeScale !== undefined
      ? { amplitudeScale: Math.min(5, Math.max(0, params.amplitudeScale)) }
      : {}),
    ...(params.directionSign !== undefined ? { directionSign: params.directionSign } : {}),
  };

  return ProjectSchema.parse({
    ...project,
    shots: project.shots.map((candidate) =>
      candidate.id === shot.id
        ? {
            ...candidate,
            timelineEvents: candidate.timelineEvents.map((e) =>
              e.id === eventId ? nextEvent : e,
            ),
          }
        : candidate,
    ),
    updatedAt: now().toISOString(),
  });
}

function simplifyLinearKeys(keys: readonly AnimationKey[]): AnimationKey[] {
  if (keys.length <= 2) return [...keys];
  const result: AnimationKey[] = [keys[0]!];
  for (let i = 1; i < keys.length - 1; i += 1) {
    const prev = result[result.length - 1]!;
    const curr = keys[i]!;
    const next = keys[i + 1]!;
    if (
      prev.interpolationToNext === 'linear' &&
      curr.interpolationToNext === 'linear' &&
      !prev.curveToNext &&
      !curr.curveToNext &&
      next.timeMs > prev.timeMs
    ) {
      const ratio = (curr.timeMs - prev.timeMs) / (next.timeMs - prev.timeMs);
      const expected = prev.value + (next.value - prev.value) * ratio;
      if (Math.abs(curr.value - expected) <= 1e-4) {
        continue; // Redundant collinear key — drop without altering curve!
      }
    }
    result.push(curr);
  }
  result.push(keys[keys.length - 1]!);
  return result;
}

export interface BakeControllerRangeResult {
  readonly project: Project;
  readonly bakedTrackCount: number;
  readonly bakedKeyCount: number;
  readonly rangeStartMs: number;
  readonly rangeEndMs: number;
}

/** Older bakes recorded no expression ownership. Never infer which candidates to delete. */
export function legacyCharacterBakeExpressions(project: Project, shot: Shot, layer: Layer,
  controllerId: string, startMs: number) {
  const ranges = layer.controllerUnboundRanges ?? [];
  const target = ranges.find(row => row.controllerId === controllerId && row.startMs === startMs);
  const characterId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = project.characters.find(row => row.id === characterId);
  const controllers = character?.mode === 'adaptive-parts' ? character.controllers ?? [] : [];
  const controller = controllers.find(row => row.id === controllerId);
  if (!target || !controller) return [];
  const expressions = shot.timelineEvents.filter(event => event.type === 'expression').filter(event => event.layerId === layer.id);
  const inside = (event: typeof expressions[number], range: typeof target) =>
    range.startMs <= event.startMs && event.startMs <= range.endMs &&
    event.endMs <= Math.max(range.endMs, event.startMs + 1);
  const hasOwnedFace = (range: typeof target) =>
    expressions.some(event => event.localControllerBakeId === range.controllerId && inside(event, range));
  if (hasOwnedFace(target)) return [];
  const canStillAuthorExpression = controller.samples.some(sample => sample.expressionId);
  const faceOwners = new Set(controllers.filter(row => row.id !== controllerId &&
    row.samples.some(sample => sample.expressionId)).map(row => row.id));
  // A range with explicit expression ownership cannot claim unmarked legacy
  // expressions. Only competing unmarked ranges affect manual candidates.
  const competing = canStillAuthorExpression ? [] : ranges.filter(row => faceOwners.has(row.controllerId) && !hasOwnedFace(row));
  return expressions.filter(event => !event.localControllerBakeId && inside(event, target) &&
    !competing.some(range => inside(event, range)));
}

export function restoreCharacterControllerRange(project: Project, shotId: string, layerId: string, controllerId: string, startMs: number,
  now: () => Date = () => new Date(), legacyExpressionIds?: readonly string[]): Project {
  const shot = project.shots.find(row => row.id === shotId);
  const layer = shot?.layers.find(row => row.id === layerId);
  const characterId = layer?.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = project.characters.find(row => row.id === characterId);
  if (!shot || !layer || layer.locked || character?.mode !== 'adaptive-parts' || !character.controllers?.some(row => row.id === controllerId))
    throw new Error('找不到可编辑的原角色控制器。');
  const ranges = layer.controllerUnboundRanges ?? [];
  const targets = ranges.filter(row => row.controllerId === controllerId && row.startMs === startMs);
  if (targets.length !== 1) throw new Error('找不到唯一的角色控制器烘焙片段。');
  const target = targets[0]!;
  const candidates = legacyCharacterBakeExpressions(project, shot, layer, controllerId, startMs);
  if (candidates.length && legacyExpressionIds === undefined)
    throw new Error('旧版区间的表情没有归属，请明确选择要移除的表情（不移除可提交空列表）。');
  const selected = new Set(legacyExpressionIds);
  if ([...selected].some(id => !candidates.some(event => event.id === id)))
    throw new Error('所选表情已变化或不属于这段旧版区间，请重新检查。');
  const remaining = ranges.filter(row => row !== target);
  const others = remaining.filter(row => row.controllerId === controllerId);
  const belongsToOther = (time: number) => others.some(row => time >= row.startMs && time <= row.endMs);
  const dropped = (time: number) => time >= target.startMs && time <= target.endMs && !belongsToOther(time);
  const motion = layer.shotMotion;
  const tracks = motion?.tracks.flatMap(track => {
    if (track.localControllerBakeId !== controllerId) return [track];
    if (!others.length) return [];
    return [{ ...track, keys: track.keys.filter(key => key.timeMs === 0 || !dropped(key.timeMs)) }];
  });
  const restored = { ...layer, controllerUnboundRanges: remaining.length ? remaining : undefined,
    shotMotion: motion && tracks ? { ...motion, tracks } : motion };
  const nextShot = { ...shot, layers: shot.layers.map(row => row === layer ? restored : row),
    timelineEvents: shot.timelineEvents.filter(event => !selected.has(event.id) && (event.type !== 'expression' ||
      event.layerId !== layer.id || event.localControllerBakeId !== controllerId || !dropped(event.startMs))) };
  return ProjectSchema.parse({ ...project, shots: project.shots.map(row => row === shot ? nextShot : row), updatedAt: now().toISOString() });
}

/**
 * Q65/U15: Bakes a Controller's evaluated output over `[rangeStartMs, rangeEndMs]`
 * into ordinary editable `shotMotion` tracks (merging redundant collinear keys cleanly)
 * and unbinds the controller strictly inside `[rangeStartMs, rangeEndMs]` so manual
 * refinements are never overwritten while frames outside the range remain controlled!
 */
export function bakeControllerRangeToKeyframes(
  rawProject: Project,
  shotId: string,
  layerId: string,
  controllerId: string,
  rawStartMs: number,
  rawEndMs: number,
  now: () => Date = () => new Date(),
): BakeControllerRangeResult {
  const project = ProjectSchema.parse(rawProject);
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === layerId);
  if (!shot || !layer) throw new Error('指定镜头或图层不存在。');
  if (layer.locked) throw new Error('图层已锁定，无法展开控制器动画。');
  if (layer.source.kind !== 'character') throw new Error('只有角色图层支持展开控制器动画。');

  const character = project.characters.find(
    (candidate): candidate is AdaptivePartsCharacter =>
      candidate.id === (layer.source as { characterId: string }).characterId &&
      candidate.mode === 'adaptive-parts',
  );
  const controller = character?.controllers?.find((c) => c.id === controllerId);
  if (!character || !controller) throw new Error('角色未定义指定的控制器。');

  const startMs = Math.max(0, Math.min(shot.durationMs, quantizeFrame(rawStartMs)));
  const endMs = Math.max(startMs, Math.min(shot.durationMs, quantizeFrame(rawEndMs)));
  if (endMs <= startMs) throw new Error('展开区间必须具有正时长。');
  const sameController = (layer.controllerUnboundRanges ?? []).filter(row => row.controllerId === controllerId);
  if (sameController.some(row => row.startMs === startMs && row.endMs === endMs)) {
    const live = restoreCharacterControllerRange(project, shotId, layerId, controllerId, startMs, now);
    return bakeControllerRangeToKeyframes(live, shotId, layerId, controllerId, rawStartMs, rawEndMs, now);
  }
  if (sameController.some(row => row.startMs <= endMs && startMs <= row.endMs))
    throw new Error('与已有烘焙片段部分重叠，请先还原那段。');

  // Sample every Project FPS frame across [startMs, endMs]
  const startFrame = frameIndexForTimeMs(startMs);
  const endFrame = frameIndexForTimeMs(endMs);
  const sampledTimes: number[] = [];
  for (let f = startFrame; f <= endFrame; f += 1) {
    const t = frameTimeMs(f);
    if (t <= shot.durationMs) sampledTimes.push(t);
  }
  if (sampledTimes.length === 0) sampledTimes.push(startMs);

  // R006 (Q65): Sample using the FORMAL composed evaluator `evaluateShotAtTime`
  // so baked keyframes match exact stage/preview/export values (respecting higher-priority
  // controllers and manual tracks) AND also materialize discrete expression switches!
  const channelSamples = new Map<
    string,
    { target: AnimationTargetRef; property: AnimationProperty; keys: AnimationKey[] }
  >();
  const sampledExpressions: Array<{ timeMs: number; expressionId: string }> = [];

  for (const t of sampledTimes) {
    const controlVal = evaluateControllerValueAtTime(controller, layer, t);
    const controllerPose = interpolateControllerPose(controller, layer.id, controlVal);
    const formalFrame = evaluateShotAtTime(shot, t, project);
    const formalLayer = formalFrame.layers.find((candidate) => candidate.id === layer.id);
    const formalMap = new Map(
      (formalLayer?.animationValues ?? []).map((v) => [
        `${v.target.kind}:${'partId' in v.target ? v.target.partId : 'boneId' in v.target ? v.target.boneId : ''}:${v.property}`,
        v.value,
      ]),
    );

    const resolvedExprId = formalLayer?.currentExpressionId ?? controllerPose.expressionId;
    if (controllerPose.expressionId && resolvedExprId) {
      sampledExpressions.push({ timeMs: t, expressionId: resolvedExprId });
    }

    for (const entry of controllerPose.values) {
      const k = `${entry.target.kind}:${'partId' in entry.target ? entry.target.partId : 'boneId' in entry.target ? entry.target.boneId : ''}:${entry.property}`;
      const formalValue = formalMap.get(k) ?? entry.value;
      const bucket = channelSamples.get(k) ?? {
        target: entry.target,
        property: entry.property,
        keys: [],
      };
      bucket.keys.push({
        timeMs: t,
        value: formalValue,
        interpolationToNext: entry.property === 'appearance.visible' ? 'step' : 'linear',
      });
      channelSamples.set(k, bucket);
    }
  }

  // Merge into layer.shotMotion.tracks (ensuring protected 0ms key per AnimationCore schema!)
  const existingTracks = [...(layer.shotMotion?.tracks ?? [])];
  let bakedKeyCount = 0;

  for (const bucket of channelSamples.values()) {
    const simplified =
      bucket.property === 'appearance.visible'
        ? bucket.keys
        : simplifyLinearKeys(bucket.keys);
    const existingIdx = existingTracks.findIndex(
      (track) =>
        track.property === bucket.property && sameTargetRef(track.target, bucket.target),
    );

    // Global hand-authored channels already win the composition. Baking them
    // would change their interpolation on both sides of the requested range.
    if (existingIdx >= 0 && existingTracks[existingIdx]!.localControllerBakeId !== controllerId) continue;
    bakedKeyCount += simplified.length;

    const existingKeys =
      existingIdx >= 0
        ? existingTracks[existingIdx]!.keys.filter(
            (key) => key.timeMs < startMs || key.timeMs > endMs,
          )
        : [];

    const byTime = new Map<number, AnimationKey>(existingKeys.map((k) => [k.timeMs, k]));
    for (const key of simplified) {
      byTime.set(key.timeMs, key);
    }
    if (!byTime.has(0)) {
      // Protected 0ms base key required by AnimationTrack schema
      const atZeroVal = interpolateControllerPose(
        controller,
        layer.id,
        evaluateControllerValueAtTime(controller, layer, 0),
      ).values.find(
        (v) => v.property === bucket.property && sameTargetRef(v.target, bucket.target),
      );
      byTime.set(0, {
        timeMs: 0,
        value: atZeroVal?.value ?? simplified[0]!.value,
        interpolationToNext: bucket.property === 'appearance.visible' ? 'step' : 'linear',
      });
    }

    const mergedKeys = [...byTime.values()].sort((a, b) => a.timeMs - b.timeMs);
    const nextTrack: AnimationTrack = {
      target: bucket.target,
      property: bucket.property,
      keys: mergedKeys,
      localControllerBakeId: controllerId,
    };
    if (existingIdx >= 0) {
      existingTracks[existingIdx] = nextTrack;
    } else {
      existingTracks.push(nextTrack);
    }
  }

  // Reuse the formal adaptive animation clip builder so adaptiveBasis matches exact schema & effective rig!
  const baseMotion = createCharacterPartAnimationClip(project, shot.id, layer.id);

  const nextUnboundRanges = [
    ...(layer.controllerUnboundRanges ?? []).filter(range =>
      range.controllerId !== controllerId || range.startMs !== startMs || range.endMs !== endMs),
    { controllerId, startMs, endMs },
  ];

  const nextLayer: Layer = {
    ...layer,
    shotMotion: {
      ...baseMotion,
      tracks: existingTracks,
    },
    controllerUnboundRanges: nextUnboundRanges,
  };

  // Materialize discrete expression switches within [startMs, endMs] if driven by this controller
  const bakedExpressionEvents: Shot['timelineEvents'][number][] = [];
  if (sampledExpressions.length > 0) {
    let runStart = sampledExpressions[0]!.timeMs;
    let runExpr = sampledExpressions[0]!.expressionId;
    for (let i = 1; i <= sampledExpressions.length; i += 1) {
      const curr = sampledExpressions[i];
      if (!curr || curr.expressionId !== runExpr) {
        const runEnd = curr ? curr.timeMs : Math.max(runStart + 1, endMs);
        if (runEnd > runStart) {
          bakedExpressionEvents.push({
            id: crypto.randomUUID(),
            type: 'expression',
            layerId: layer.id,
            startMs: runStart,
            endMs: runEnd,
            expressionId: runExpr,
            localControllerBakeId: controllerId,
          });
        }
        if (curr) {
          runStart = curr.timeMs;
          runExpr = curr.expressionId;
        }
      }
    }
  }

  const nextTimelineEvents = bakedExpressionEvents.length ? [...shot.timelineEvents, ...bakedExpressionEvents] : shot.timelineEvents;

  const nextShot: Shot = {
    ...shot,
    timelineEvents: nextTimelineEvents,
    layers: shot.layers.map((candidate) => (candidate.id === layer.id ? nextLayer : candidate)),
  };

  return {
    project: ProjectSchema.parse({
      ...project,
      shots: project.shots.map((candidate) => (candidate.id === shot.id ? nextShot : candidate)),
      updatedAt: now().toISOString(),
    }),
    bakedTrackCount: channelSamples.size,
    bakedKeyCount,
    rangeStartMs: startMs,
    rangeEndMs: endMs,
  };
}
