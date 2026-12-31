import { replaceLayerAnimation } from './replaceLayerAnimation';
import { CHARACTER_PART_MAX_SCALE, CHARACTER_PART_MIN_SCALE } from '../constants';
import {
  characterKeyRetimeInput,
  compositeKeyTimesForTarget,
  deleteTargetKeyAtTime,
  evaluateTargetMotionValues,
  hasTargetOutgoingInterval,
  NEUTRAL_ANIMATION_MOTION,
  pasteTargetKeySnapshotAtTime,
  planTargetKeysRetime,
  retimeTargetKeys,
  setTargetKeyEasing,
  targetCompositeKeyEasing,
  upsertTargetKeyValues,
  type TargetRetimePolicy,
  type AnimationMotionValues,
  type TransformAnimationMotionValues,
} from '../animation-track-ops';
import {
  characterFaceAndMouthPartIds,
  createCharacterPartAnimationClip,
  recalibrateCharacterPartAnimationPivot,
} from '../character-part-animation';
import { evaluateAnimationTrackAtTime } from '../evaluate-animation-core';
import {
  AnimationInterpolationSchema,
  hasAdaptiveBasis,
  type AnimationInterpolation,
  type AnimationProperty,
  type CharacterPartTargetRef,
  type TargetLocalPivot,
} from '../models/animationCore';
import type { Project } from '../models/project';
import { CharacterService } from './CharacterService';
import { CharacterPartInstanceService } from './CharacterPartInstanceService';
import { characterBoneProtectedPartIds, isIndependentMouthPart } from '../character-bone-pose';
import { characterPartInstanceBase, NEUTRAL_PART_INSTANCE_ADJUSTMENT } from '../character-part-instance';
import {
  deleteCharacterActionInstanceKey,
  pasteCharacterActionInstancePose,
  planCharacterActionInstanceKeysRetime,
  resolveCharacterActionInstanceEditForInput,
  retimeCharacterActionInstanceKeys,
  retimeCharacterActionInstanceSourceKeys,
  setCharacterActionInstanceKeyEasing,
  writeCharacterActionInstanceValues,
  type CharacterActionInstanceEdit,
} from './CharacterActionCopyService';
import {
  characterPartSourceBounds,
  characterPartTransformFromStaticAdjustment,
} from '../geometry/characterPartLayout';
import {
  isValidFrameTime,
  lastValidFrameTime,
  TIMELINE_FPS,
} from '../timeline/frame-grid';

export const NEUTRAL_CHARACTER_MOTION = { ...NEUTRAL_ANIMATION_MOTION };
export const CHARACTER_MOTION_PROPERTIES: readonly (keyof TransformAnimationMotionValues)[] = [
  'transform.offsetX',
  'transform.offsetY',
  'transform.rotationDeg',
  'transform.scaleX',
  'transform.scaleY',
];
export type CharacterMotionValues = TransformAnimationMotionValues;
export interface CharacterPartAppearance { opacity?: number; visible?: boolean }
export interface CharacterMotionInput {
  shotId: string; layerId: string; partId: string; timeMs: number; autoKey: boolean;
  /** Preserve an explicitly authored hold even when its value already matches the evaluated pose. */
  forceShotKey?: boolean;
  /** Explicit Stage instance authoring; old definition consumers stay on their existing route. */
  editScope?: 'instance' | 'definition';
  /**
   * Optional explicit instance-copy edit context. When omitted the service
   * resolves the active instance-scoped action copy. Null selects Shot motion.
   */
  actionEdit?: CharacterActionInstanceEdit | null;
}
export interface CharacterMotionKeyTargetInput {
  shotId: string; layerId: string; partId: string;
  /**
   * #1506 F7: explicit source-key identity. Instance-copy operations must not
   * depend on the Shot projection passing the ordinary Shot frame grid; the
   * explicit edit carries the exact action/source frame the marker selected.
   */
  actionEdit?: CharacterActionInstanceEdit | null;
}
export interface CharacterMotionBatchRetimeMove {
  fromTimeMs: number;
  toTimeMs: number;
}
export interface CharacterMotionBatchRetimePlan {
  changed: boolean;
  moves: readonly CharacterMotionBatchRetimeMove[];
}
export type CharacterMotionBatchRetimeInput = CharacterMotionKeyTargetInput & {
  fromTimesMs: readonly number[];
  /** #1506: exact SOURCE frame delta carried by a projected drag preview. */
  sourceDeltaFrames?: number;
} & (
  | { deltaMs: number; deltaFrames?: never }
  | { deltaFrames: number; deltaMs?: never }
);

export const CHARACTER_RETIME_POLICY: TargetRetimePolicy = {
  disallowCrossingUnselected: true,
  messages: {
    emptySelection: '请先选择要移动的动作关键帧。',
    duplicateSource: '存在重复的源动作关键帧时间。',
    sourceZeroProtected: '0 秒基础姿势关键帧不可移动。',
    targetZeroProtected: '关键帧不能移动到 0 秒基础姿势位置。',
    invalidSourceGrid: '源关键帧时间必须在项目帧网格上。',
    invalidTargetGrid: '目标时间必须在项目帧网格上。',
    missingSource: '找不到要移动的动作关键帧。',
    duplicateTarget: '批量移动后关键帧时间发生重叠。',
    outOfShot: '目标时间不能超出镜头时长。',
    collision: '目标时间已存在动作关键帧。',
    crossUnselected: '动作关键帧不能越过未选中的相邻关键帧。',
  },
};

function partTargetRef(layerId: string, partId: string): CharacterPartTargetRef {
  return { kind: 'character-part', layerId, partId };
}

function context(project: Project, input: CharacterMotionInput) {
  const shot = project.shots.find(s => s.id === input.shotId);
  const layer = shot?.layers.find(l => l.id === input.layerId);
  if (!shot || !layer || layer.source.kind !== 'character') throw new Error('请选择角色部件。');
  const characterId = layer.source.characterId;
  const character = project.characters.find(c => c.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') throw new Error('请选择拆分角色。');
  return { shot, layer, character };
}

export function characterMotionValues(project: Project, input: CharacterMotionInput): CharacterMotionValues {
  const { layer, character } = context(project, input);
  if (!input.autoKey || input.actionEdit !== undefined) {
    const edit = input.autoKey ? instanceActionEditFor(project, input, input.timeMs) : undefined;
    return motionValuesForPart(layer, character, input, edit);
  }
  const values = motionValuesForPart(layer, character, input, undefined);
  for (const property of CHARACTER_MOTION_PROPERTIES) {
    const owner = instanceActionEditFor(project, input, input.timeMs, property);
    values[property] = motionValuesForPart(layer, character, input, owner)[property];
  }
  return values;
}

function motionValuesForPart(
  layer: ReturnType<typeof context>['layer'],
  character: ReturnType<typeof context>['character'],
  input: CharacterMotionInput,
  actionEdit: ReturnType<typeof instanceActionEditFor>,
): CharacterMotionValues {
  if (!input.autoKey) {
    if (input.editScope === 'instance') {
      const adjustment = layer.characterPartOverrides?.[input.partId]?.adjustment ?? NEUTRAL_PART_INSTANCE_ADJUSTMENT;
      return {
        'transform.offsetX': adjustment.offsetX, 'transform.offsetY': adjustment.offsetY,
        'transform.rotationDeg': adjustment.rotationDeg,
        'transform.scaleX': adjustment.scaleX, 'transform.scaleY': adjustment.scaleY,
      };
    }
    const part = character.parts.find(p => p.partId === input.partId);
    if (!part) throw new Error('角色默认姿势中已没有此部件。');
    const adjustment = part.staticAdjustment;
    return {
      'transform.offsetX': adjustment?.offsetX ?? 0, 'transform.offsetY': adjustment?.offsetY ?? 0,
      'transform.rotationDeg': adjustment?.rotationDeg ?? 0,
      'transform.scaleX': adjustment?.scale ?? 1, 'transform.scaleY': adjustment?.scale ?? 1,
    };
  }
  const values = evaluateTargetMotionValues(
    (layer.shotMotion?.tracks ?? []),
    partTargetRef(layer.id, input.partId),
    input.timeMs,
  );
  delete values['appearance.opacity'];
  delete values['appearance.visible'];
  // Instance-scoped copies are the only edit target inside an action segment:
  // their tracks are appended after base values by the shared evaluator.
  // Protected face/mouth Parts are excluded exactly like layered-action playback.
  if (!actionEdit || characterFaceAndMouthPartIds(character).has(input.partId)) {
    return values;
  }
  for (const track of actionEdit.action.tracks) {
    if (track.partId !== input.partId || track.property === 'appearance.opacity' || track.property === 'appearance.visible') continue;
    // Editing display and preview read the quantized source frame; formal
    // playback samples the continuous source clock.
    values[track.property] = evaluateAnimationTrackAtTime(track, actionEdit.sourceFrameTimeMs);
  }
  return values;
}

export function characterPartAppearanceValues(
  project: Project, input: CharacterMotionInput,
): Required<CharacterPartAppearance> {
  const { layer, character } = context(project, input);
  // Appearance reads need only the effective stable identity and default flag,
  // not the Graphic geometry/registration computed for TRS and replacements.
  const visible = hasAdaptiveBasis(layer.shotMotion)
    ? layer.shotMotion.adaptiveBasis.parts.find(part => part.target.partId === input.partId)?.visible
    : character.parts.find(part => part.partId === input.partId)?.visible;
  if (visible === undefined) throw new Error('当前角色实例已没有此部件。');
  if (characterBoneProtectedPartIds(character).has(input.partId) && !isIndependentMouthPart(character, input.partId)) {
    return { visible, opacity: 1 };
  }
  const override = layer.characterPartOverrides?.[input.partId];
  const appearance = { opacity: override?.opacity ?? 1, visible: override?.visible ?? visible };
  if (!input.autoKey) return appearance;
  const values = evaluateTargetMotionValues(
    layer.shotMotion?.tracks ?? [], partTargetRef(layer.id, input.partId), input.timeMs,
  );
  for (const property of ['appearance.opacity', 'appearance.visible'] as const) {
    const actionEdit = instanceActionEditFor(project, input, input.timeMs, property);
    const track = actionEdit?.action.tracks.find(candidate => candidate.partId === input.partId && candidate.property === property);
    if (actionEdit && track) values[property] = evaluateAnimationTrackAtTime(track, actionEdit.sourceFrameTimeMs);
  }
  return {
    opacity: values['appearance.opacity'] ?? appearance.opacity,
    visible: values['appearance.visible'] === undefined ? appearance.visible : values['appearance.visible'] === 1,
  };
}

/** UI aggregation only: no Composite Key data is ever persisted. */
export function characterCompositeKeyTimes(layer: Project['shots'][number]['layers'][number], partId: string): number[] {
  return compositeKeyTimesForTarget(
    (layer.shotMotion?.tracks ?? []),
    partTargetRef(layer.id, partId),
  );
}

/** True when this Part has authored animation beyond a neutral 0 ms key. */
export function hasAuthoredCharacterPartMotion(
  layer: Project['shots'][number]['layers'][number] | undefined,
  partId: string,
): boolean {
  return Boolean(
    layer?.shotMotion && layer.shotMotion.tracks.some(
      (track) =>
        track.target.kind === 'character-part' &&
        track.target.partId === partId &&
        (track.keys.length > 1 ||
          track.keys.some(
            (key) =>
              key.value !== NEUTRAL_ANIMATION_MOTION[track.property] ||
              key.interpolationToNext !== 'linear',
          )),
    ),
  );
}

/** True when at least one Property Track has a real outgoing interval starting at `timeMs`. */
export function hasCompositeKeyOutgoingInterval(
  layer: Project['shots'][number]['layers'][number] | undefined,
  partId: string,
  timeMs: number,
): boolean {
  if (!layer) return false;
  return hasTargetOutgoingInterval(
    (layer.shotMotion?.tracks ?? []),
    partTargetRef(layer.id, partId),
    timeMs,
  );
}

/** Shared outgoing interpolation across real outgoing Property intervals at `timeMs`, or null if none or mixed. */
export function characterCompositeKeyEasing(
  layer: Project['shots'][number]['layers'][number] | undefined,
  partId: string,
  timeMs: number,
): AnimationInterpolation | null {
  if (!layer) return null;
  return targetCompositeKeyEasing(
    (layer.shotMotion?.tracks ?? []),
    partTargetRef(layer.id, partId),
    timeMs,
  );
}

function requireEditableClipContext(project: Project, input: CharacterMotionKeyTargetInput) {
  const { shot, layer, character } = context(project, { ...input, timeMs: 0, autoKey: true });
  if (layer.locked) throw new Error('角色图层已锁定。');
  return { shot, layer, character };
}

/**
 * #1506 F7: prefer the explicit source-key identity, otherwise resolve the
 * active instance copy from the Shot time exactly as before.
 */
export const STALE_CHARACTER_ACTION_EDIT_MESSAGE = '动作段编辑目标已失效，请重新选择后再操作。';

function instanceActionEditFor(
  project: Project,
  input: CharacterMotionKeyTargetInput,
  timeMs: number,
  property?: AnimationProperty,
): ReturnType<typeof resolveCharacterActionInstanceEditForInput> {
  if (input.actionEdit === null) return undefined;
  const resolved = resolveCharacterActionInstanceEditForInput(project, {
    shotId: input.shotId,
    layerId: input.layerId,
    timeMs,
    partId: input.partId,
    property,
    actionEdit: input.actionEdit,
  });
  if (input.actionEdit !== undefined && !resolved) throw new Error(STALE_CHARACTER_ACTION_EDIT_MESSAGE);
  return resolved;
}

/** Thin Property Track facade, adapted from #979 set-key semantics. */
export class CharacterMotionService {
  recalibratePivot(project: Project, input: Pick<CharacterMotionInput, 'shotId' | 'layerId' | 'partId'>,
    pivot: TargetLocalPivot): Project {
    const { shot, layer, character } = context(project, { ...input, timeMs: 0, autoKey: true });
    if (layer.locked) throw new Error('角色图层已锁定。');
    if (characterBoneProtectedPartIds(character).has(input.partId)) throw new Error('此部件由角色表情、口型或随头控制。');
    const clip = createCharacterPartAnimationClip(project, shot.id, layer.id);
    const basis = clip.adaptiveBasis.parts.find(b => b.target.partId === input.partId);
    if (!basis?.visible) throw new Error('无法编辑此动画部件。');
    if (basis.pivot.x === pivot.x && basis.pivot.y === pivot.y) return project;
    return replaceLayerAnimation(project, shot.id, layer.id, recalibrateCharacterPartAnimationPivot(clip, basis.target, pivot));
  }

  apply(project: Project, input: CharacterMotionInput, changes: Partial<TransformAnimationMotionValues>): Project {
    const { shot, layer, character } = context(project, input);
    if (layer.locked) throw new Error('角色图层已锁定。');
    // #1506: inside an instance copy the write target is a SOURCE frame, so the
    // Shot frame-grid check only applies to the ordinary Layer-clip path.
    const editsInstanceBase = !input.autoKey && input.editScope === 'instance';
    if (editsInstanceBase && !characterPartInstanceBase(project, layer, character, input.partId)) {
      throw new Error('当前角色实例已没有此部件。');
    }
    const changedChannels = Object.keys(changes) as (keyof TransformAnimationMotionValues)[];
    if (input.autoKey && input.actionEdit === undefined && changedChannels.length > 1) {
      return changedChannels.reduce((next, property) => this.apply(next, input, { [property]: changes[property] }), project);
    }
    const actionEdit = editsInstanceBase ? undefined : instanceActionEditFor(project, input, input.timeMs, changedChannels[0]);
    if (!editsInstanceBase && !actionEdit && (!isValidFrameTime(input.timeMs) || input.timeMs > shot.durationMs)) {
      throw new Error('请选择镜头内的有效帧。');
    }
    const current = motionValuesForPart(layer, character, input, actionEdit);
    const properties = (Object.keys(changes) as (keyof TransformAnimationMotionValues)[]).filter(property => changes[property] !== current[property]);
    const forceWrite = input.forceShotKey === true && input.autoKey && input.actionEdit === null;
    if (!properties.length && !forceWrite) return project;
    if (editsInstanceBase) {
      const values = { ...current, ...changes };
      return new CharacterPartInstanceService().setAdjustment(project, input, {
        offsetX: values['transform.offsetX'], offsetY: values['transform.offsetY'],
        rotationDeg: ((values['transform.rotationDeg'] + 180) % 360 + 360) % 360 - 180,
        scaleX: values['transform.scaleX'], scaleY: values['transform.scaleY'],
      });
    }
    if (!input.autoKey) {
      if (actionEdit) throw new Error('当前动作段使用独立副本，请开启自动关键帧后再调整姿势。');
      const part = character.parts.find(p => p.partId === input.partId);
      if (!part) throw new Error('角色默认姿势中已没有此部件。');
      const values = { ...current, ...changes };
      if (values['transform.scaleX'] !== values['transform.scaleY']) throw new Error('静态姿势仅支持等比缩放。');
      const adjustment = {
        offsetX: values['transform.offsetX'], offsetY: values['transform.offsetY'],
        rotationDeg: ((values['transform.rotationDeg'] + 180) % 360 + 360) % 360 - 180,
        scale: values['transform.scaleX'],
      };
      const bounds = characterPartSourceBounds(part, project.animations, project.assets);
      if (!bounds) throw new Error('无法读取部件源尺寸。');
      const sourceRestTransform = part.sourceRestTransform ?? part.restTransform;
      return new CharacterService().updateAdaptivePart(project, character.id, part.partId, {
        sourceRestTransform, staticAdjustment: adjustment,
        restTransform: characterPartTransformFromStaticAdjustment(character.sourceRootTransform, sourceRestTransform, bounds, adjustment),
      });
    }
    if (actionEdit) {
      const writable: Partial<Record<AnimationProperty, number>> = {};
      for (const property of properties) writable[property] = changes[property];
      return writeCharacterActionInstanceValues(
        project,
        actionEdit,
        input.partId,
        writable,
      );
    }
    const clip = createCharacterPartAnimationClip(project, shot.id, layer.id);
    const basis = clip.adaptiveBasis.parts.find(b => b.target.partId === input.partId);
    if (!basis || !basis.visible) throw new Error('无法编辑此动画部件。');
    const nextTracks = upsertTargetKeyValues(clip.tracks, basis.target, input.timeMs, changes, { forceWrite });
    if (nextTracks === clip.tracks) return project;
    clip.tracks = nextTracks;
    return replaceLayerAnimation(project, shot.id, layer.id, clip);
  }

  /** Instance appearance uses the same Project, animation tracks and action source clock as TRS. */
  editPartAppearance(
    project: Project,
    input: CharacterMotionInput & { appearance: CharacterPartAppearance },
  ): Project {
    const { shot, layer, character } = context(project, input);
    if (layer.locked) throw new Error('角色图层已锁定。');
    if (characterBoneProtectedPartIds(character).has(input.partId) &&
        (input.autoKey || !isIndependentMouthPart(character, input.partId))) {
      throw new Error('此部件由角色表情、口型或随头控制。');
    }
    const { appearance } = input;
    if (input.autoKey && input.actionEdit === undefined && appearance.visible !== undefined && appearance.opacity !== undefined) {
      const next = this.editPartAppearance(project, { ...input, appearance: { visible: appearance.visible } });
      return this.editPartAppearance(next, { ...input, appearance: { opacity: appearance.opacity } });
    }
    if (appearance.visible !== undefined && typeof appearance.visible !== 'boolean') throw new Error('请选择显示或隐藏。');
    if (appearance.opacity !== undefined && (!Number.isFinite(appearance.opacity) || appearance.opacity < 0 || appearance.opacity > 1)) {
      throw new Error('不透明度应在 0%～100% 之间。');
    }
    const instance = new CharacterPartInstanceService();
    if (!input.autoKey) return instance.setAppearance(project, input, appearance);
    const current = characterPartAppearanceValues(project, input);
    const changes: Partial<AnimationMotionValues> = {};
    if (appearance.opacity !== undefined && appearance.opacity !== current.opacity) changes['appearance.opacity'] = appearance.opacity;
    if (appearance.visible !== undefined && appearance.visible !== current.visible) changes['appearance.visible'] = appearance.visible ? 1 : 0;
    if (Object.keys(changes).length === 0) return project;
    const property = appearance.visible === undefined ? 'appearance.opacity' : 'appearance.visible';
    const actionEdit = instanceActionEditFor(project, input, input.timeMs, property);
    if (actionEdit) return writeCharacterActionInstanceValues(project, actionEdit, input.partId, changes);
    if (!isValidFrameTime(input.timeMs) || input.timeMs > shot.durationMs) throw new Error('请选择镜头内的有效帧。');
    const clip = createCharacterPartAnimationClip(project, shot.id, layer.id);
    const basis = clip.adaptiveBasis.parts.find(part => part.target.partId === input.partId);
    if (!basis) throw new Error('无法编辑此动画部件。');
    const baseAppearance = characterPartAppearanceValues(project, { ...input, autoKey: false });
    const tracks = upsertTargetKeyValues(clip.tracks, basis.target, input.timeMs, changes, {
      seed: { 'appearance.opacity': baseAppearance.opacity, 'appearance.visible': baseAppearance.visible ? 1 : 0 },
    });
    return replaceLayerAnimation(project, shot.id, layer.id, { ...clip, tracks });
  }

  /** Delete all Property Keys for this Part at a non-0ms Composite Key time. */
  deleteCompositeKey(project: Project, input: CharacterMotionKeyTargetInput & { timeMs: number }): Project {
    const { shot, layer } = requireEditableClipContext(project, input);
    // #1492/#1506: inside an instance-scoped copy the source action tracks are
    // the only formal playback data. Resolve the exact source-key identity
    // BEFORE the ordinary Shot frame-grid checks, because a projected marker
    // (e.g. 2x source 42ms at Shot 2021ms) is deliberately off that grid.
    const actionEdit = instanceActionEditFor(project, input, input.timeMs);
    if (actionEdit) return deleteCharacterActionInstanceKey(project, actionEdit, input.partId);
    if (!isValidFrameTime(input.timeMs)) throw new Error('请选择有效帧时间。');
    if (input.timeMs === 0) throw new Error('0 秒基础姿势关键帧不可删除。');
    const clip = layer.shotMotion;
    if (!clip) throw new Error('找不到要删除的动作关键帧。');
    const nextTracks = deleteTargetKeyAtTime(
      clip.tracks,
      partTargetRef(layer.id, input.partId),
      input.timeMs,
      {
        protectedBaseMessage: '0 秒基础姿势关键帧不可删除。',
        missingMessage: '找不到要删除的动作关键帧。',
      },
    );
    return replaceLayerAnimation(project, shot.id, layer.id, {
      ...clip,
      tracks: nextTracks,
    });
  }

  /** Atomically move all Property Keys for this Part at `fromTimeMs` to `toTimeMs`. */
  retimeCompositeKey(
    project: Project,
    input: CharacterMotionKeyTargetInput & {
      fromTimeMs: number;
      toTimeMs: number;
      /** #1506: exact SOURCE frame delta carried by a projected drag preview. */
      sourceDeltaFrames?: number;
    },
  ): Project {
    const { shot, layer } = requireEditableClipContext(project, input);
    // #1492/#1506: instance copies retime their SOURCE keys. The Shot time is a
    // projection only, so resolve the identity before the Shot frame checks.
    const actionEdit = instanceActionEditFor(project, input, input.fromTimeMs);
    if (actionEdit) {
      const toEdit = resolveCharacterActionInstanceEditForInput(project, {
        shotId: input.shotId,
        layerId: input.layerId,
        timeMs: input.toTimeMs,
        eventId: actionEdit.event.id,
      });
      if (input.actionEdit && (!toEdit || toEdit.holding || !toEdit.mapping)) {
        throw new Error('目标时间不在当前动作段内，无法按该段源时间改时。');
      }
      const sourceDeltaFrames = Number.isInteger(input.sourceDeltaFrames)
        ? input.sourceDeltaFrames!
        : (toEdit ? toEdit.sourceFrameIndex - actionEdit.sourceFrameIndex : 0);
      return retimeCharacterActionInstanceSourceKeys(
        project,
        actionEdit,
        input.partId,
        [actionEdit.sourceFrameTimeMs],
        sourceDeltaFrames,
      );
    }
    const retime = characterKeyRetimeInput(input.fromTimeMs, input.toTimeMs);
    const clip = layer.shotMotion;
    if (!clip) throw new Error('找不到要移动的动作关键帧。');
    const tracks = retimeTargetKeys(clip.tracks, partTargetRef(layer.id, input.partId), shot.durationMs, retime, CHARACTER_RETIME_POLICY);
    if (tracks === clip.tracks) return project;
    return replaceLayerAnimation(project, shot.id, layer.id, { ...clip, tracks });
  }

  /** Plan an atomic multi-key shift on one Part, rejecting the whole batch on any invalid candidate. */
  planCompositeKeysRetime(
    project: Project,
    input: CharacterMotionBatchRetimeInput,
  ): CharacterMotionBatchRetimePlan {
    const { shot, layer } = requireEditableClipContext(project, input);
    const batchEdit = input.fromTimesMs.length
      ? instanceActionEditFor(project, input, input.fromTimesMs[0]!)
      : undefined;
    if (batchEdit) {
      const deltaFrames = input.deltaFrames ?? Math.round(((input.deltaMs ?? 0) * TIMELINE_FPS) / 1_000);
      const sourceDeltaFrames = batchEdit.mapping
        ? Math.round(deltaFrames * batchEdit.mapping.playbackRate)
        : deltaFrames;
      return planCharacterActionInstanceKeysRetime(
        batchEdit,
        input.partId,
        input.fromTimesMs,
        deltaFrames,
        sourceDeltaFrames,
      );
    }
    const plan = planTargetKeysRetime(
      (layer.shotMotion?.tracks ?? []),
      partTargetRef(layer.id, input.partId),
      shot.durationMs,
      {
        fromTimesMs: input.fromTimesMs,
        ...(input.deltaFrames !== undefined
          ? { deltaFrames: input.deltaFrames }
          : { deltaMs: input.deltaMs }),
      },
      CHARACTER_RETIME_POLICY,
    );
    return { changed: plan.changed, moves: plan.moves };
  }

  /** Atomically shift multiple selected Composite Keys on the same Part once with full-batch validation. */
  retimeCompositeKeys(project: Project, input: CharacterMotionBatchRetimeInput): Project {
    const { shot, layer } = requireEditableClipContext(project, input);
    const actionEdit = input.fromTimesMs.length
      ? instanceActionEditFor(project, input, input.fromTimesMs[0]!)
      : undefined;
    if (actionEdit) {
      const deltaFrames = input.deltaFrames ?? Math.round(((input.deltaMs ?? 0) * TIMELINE_FPS) / 1_000);
      const sourceDeltaFrames = input.sourceDeltaFrames
        ?? (actionEdit.mapping ? Math.round(deltaFrames * actionEdit.mapping.playbackRate) : deltaFrames);
      return retimeCharacterActionInstanceKeys(
        project,
        actionEdit,
        input.partId,
        input.fromTimesMs,
        deltaFrames,
        sourceDeltaFrames,
      );
    }
    const clip = layer.shotMotion;
    const tracks = retimeTargetKeys(
      clip?.tracks ?? [],
      partTargetRef(layer.id, input.partId),
      shot.durationMs,
      {
        fromTimesMs: input.fromTimesMs,
        ...(input.deltaFrames !== undefined ? { deltaFrames: input.deltaFrames } : { deltaMs: input.deltaMs }),
      },
      CHARACTER_RETIME_POLICY,
    );
    if (!clip || tracks === clip.tracks) return project;
    return replaceLayerAnimation(project, shot.id, layer.id, { ...clip, tracks });
  }

  /** Atomically write/update all 5 transform Property Tracks at `targetTimeMs` from a copied pose. */
  pasteCompositePose(
    project: Project,
    input: CharacterMotionKeyTargetInput & { targetTimeMs: number; pose: CharacterMotionValues },
  ): Project {
    const { shot, layer } = requireEditableClipContext(project, input);
    for (const property of CHARACTER_MOTION_PROPERTIES) {
      const value = input.pose[property];
      if (!Number.isFinite(value)) throw new Error('复制的姿势数值无效。');
      if (
        (property === 'transform.scaleX' || property === 'transform.scaleY') &&
        (value < CHARACTER_PART_MIN_SCALE || value > CHARACTER_PART_MAX_SCALE)
      ) {
        throw new Error(`缩放范围为 ${CHARACTER_PART_MIN_SCALE * 100}%～${CHARACTER_PART_MAX_SCALE * 100}%。`);
      }
    }

    // #1492/#1506: a paste target inside an instance copy resolves to a SOURCE
    // frame; the playhead Shot frame itself may be a projection elsewhere.
    const actionEdit = instanceActionEditFor(project, input, input.targetTimeMs);
    if (actionEdit) {
      return pasteCharacterActionInstancePose(project, actionEdit, input.partId, input.pose);
    }
    if (!isValidFrameTime(input.targetTimeMs) || input.targetTimeMs > lastValidFrameTime(shot.durationMs)) {
      throw new Error('请先将播放头移到镜头内的有效帧。');
    }
    const clip = createCharacterPartAnimationClip(project, shot.id, layer.id);
    const basis = clip.adaptiveBasis.parts.find((candidate) => candidate.target.partId === input.partId);
    if (!basis || !basis.visible) throw new Error('无法编辑此动画部件。');

    const nextTracks = pasteTargetKeySnapshotAtTime(
      clip.tracks,
      basis.target,
      shot.durationMs,
      input.targetTimeMs,
      input.pose,
      { invalidFrameMessage: '请先将播放头移到镜头内的有效帧。' },
    );
    if (layer.shotMotion && nextTracks === clip.tracks) return project;
    return replaceLayerAnimation(project, shot.id, layer.id, {
      ...clip,
      tracks: nextTracks,
    });
  }

  /** Set outgoing interpolation only on Property Keys at `timeMs` that actually have a next key. */
  setCompositeKeyEasing(
    project: Project,
    input: CharacterMotionKeyTargetInput & { timeMs: number; interpolationToNext: AnimationInterpolation },
  ): Project {
    const { shot, layer } = requireEditableClipContext(project, input);
    const easing = AnimationInterpolationSchema.parse(input.interpolationToNext);
    // #1506: resolve the source-key identity before the Shot frame-grid check so
    // an off-grid projected marker can still change its outgoing easing.
    const actionEdit = instanceActionEditFor(project, input, input.timeMs);
    if (actionEdit) {
      return setCharacterActionInstanceKeyEasing(project, actionEdit, input.partId, easing);
    }
    if (!isValidFrameTime(input.timeMs)) throw new Error('请选择有效帧时间。');
    const clip = layer.shotMotion;
    const compositeTimes = characterCompositeKeyTimes(layer, input.partId);
    if (!clip || !compositeTimes.includes(input.timeMs)) {
      throw new Error('找不到要修改补间的动作关键帧。');
    }
    const nextTracks = setTargetKeyEasing(
      clip.tracks,
      partTargetRef(layer.id, input.partId),
      input.timeMs,
      easing,
      { missingOutgoingMessage: '当前关键帧没有可修改的补间区间。' },
    );
    if (nextTracks === clip.tracks) return project;
    return replaceLayerAnimation(project, shot.id, layer.id, {
      ...clip,
      tracks: nextTracks,
    });
  }
}
