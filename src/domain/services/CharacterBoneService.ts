import { mapProjectShotLayers } from './mapProjectShotLayers';
import { invertAffineMatrix, multiplyAffineMatrices } from '../../shared/affine-matrix';
import { evaluateAnimationTrackAtTime } from '../evaluate-animation-core';
import {
  applyTargetKeyMoves,
  compositeKeyTimesForTarget,
  deleteTargetKeyAtTime,
  evaluateTargetMotionValues,
  hasTargetOutgoingInterval,
  NEUTRAL_ANIMATION_MOTION,
  pasteTargetKeySnapshotAtTime,
  planTargetKeysRetime,
  readTargetAuthoredKeyValues,
  setTargetKeyEasing,
  targetCompositeKeyEasing,
  upsertTargetKeyValues,
  type AnimationMotionValues,
  type TargetRetimePolicy,
} from '../animation-track-ops';
import {
  characterBoneAllowsPoseTranslation,
  characterBoneProtectedPartIds,
  characterBoneTargetRef,
  characterBoneWorldRestTransforms,
  clampCharacterBonePoseRotation,
  resolveCharacterBoneTree,
} from '../character-bone-pose';
import { pruneCharacterVectorSkins } from '../character-vector-skin';
import { characterPartSourceBounds } from '../geometry/characterPartLayout';
import {
  AnimationInterpolationSchema,
  CharacterPoseAnimationClipV0Schema,
  type AnimationClipV0,
  type AnimationInterpolation,
  type AnimationProperty,
} from '../models/animationCore';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import {
  AdaptivePartsCharacterSchema,
  CHARACTER_BONE_MAX_COUNT,
  CharacterBoneSchema,
  type AdaptivePartsCharacter,
  type CharacterBone,
  type CharacterBoneRestLocal,
} from '../models/character';
import { ProjectSchema, type Project } from '../models/project';
import { isValidFrameTime } from '../timeline/frame-grid';
import {
  deleteCharacterActionInstanceBoneKey,
  resolveCharacterActionInstanceEditForInput,
  retimeCharacterActionInstanceBoneKey,
  retimeCharacterActionInstanceBoneKeys,
  setCharacterActionInstanceBoneKeyEasing,
  writeCharacterActionInstanceBoneValues,
  type CharacterActionInstanceEdit,
} from './CharacterActionCopyService';
import { STALE_CHARACTER_ACTION_EDIT_MESSAGE } from './CharacterMotionService';

/** Parts that stay in the face/mouth/head-follow pipeline and are never bone-bound. */
export { characterBoneProtectedPartIds } from '../character-bone-pose';

export interface CharacterBoneCreateInput {
  readonly parentBoneId: string | null;
  readonly name?: string;
  readonly partId?: string;
  readonly restLocal?: CharacterBoneRestLocal;
  readonly length?: number;
  readonly minDeg?: number;
  readonly maxDeg?: number;
  readonly inheritRotation?: boolean;
}

export interface CharacterBoneUpdateInput {
  readonly name?: string | null;
  readonly restLocal?: Partial<CharacterBoneRestLocal>;
  readonly length?: number | null;
  readonly minDeg?: number | null;
  readonly maxDeg?: number | null;
  readonly inheritRotation?: boolean | null;
}

export interface CharacterBonePoseInput {
  readonly shotId: string;
  readonly layerId: string;
  readonly boneId: string;
  readonly timeMs: number;
  /**
   * #1534 explicit editing target. `undefined` keeps the compatible default (an
   * active instance-scoped action copy wins, otherwise the base Layer Clip),
   * `null` forces the base Layer Clip, and an explicit identity must still
   * resolve or the write is refused instead of landing on another segment.
   */
  readonly actionEdit?: CharacterActionInstanceEdit | null;
}

export interface CharacterBoneKeyRetimeInput {
  readonly shotId: string;
  readonly layerId: string;
  readonly boneId: string;
  readonly fromTimeMs: number;
  readonly toTimeMs: number;
  readonly actionEdit?: CharacterActionInstanceEdit | null;
}

export interface CharacterBoneKeysRetimeInput {
  readonly shotId: string;
  readonly layerId: string;
  readonly boneId: string;
  readonly fromTimesMs: readonly number[];
  readonly deltaFrames: number;
  readonly actionEdit?: CharacterActionInstanceEdit | null;
}

export interface CharacterBonePasteInput {
  readonly shotId: string;
  readonly layerId: string;
  readonly boneId: string;
  readonly targetTimeMs: number;
  readonly pose: AnimationMotionValues;
  /** #1534 same three-state target as `applyBonePose`. */
  readonly actionEdit?: CharacterActionInstanceEdit | null;
}

export interface CharacterBoneEasingInput {
  readonly shotId: string;
  readonly layerId: string;
  readonly boneId: string;
  readonly timeMs: number;
  readonly interpolationToNext: AnimationInterpolation;
}

/** Retime messages for Bone pose keys; mirrors the existing Part Motion policy. */
export const CHARACTER_BONE_RETIME_POLICY: TargetRetimePolicy = {
  disallowCrossingUnselected: true,
  messages: {
    emptySelection: '请先选择要移动的骨骼关键帧。',
    duplicateSource: '存在重复的源骨骼关键帧时间。',
    sourceZeroProtected: '0 秒基础姿势关键帧不可移动。',
    targetZeroProtected: '关键帧不能移动到 0 秒基础姿势位置。',
    invalidSourceGrid: '源关键帧时间必须在项目帧网格上。',
    invalidTargetGrid: '目标时间必须在项目帧网格上。',
    missingSource: '找不到要移动的骨骼关键帧。',
    duplicateTarget: '批量移动后关键帧时间发生重叠。',
    outOfShot: '目标时间不能超出镜头时长。',
    collision: '目标时间已存在骨骼关键帧。',
    crossUnselected: '骨骼关键帧不能越过未选中的相邻关键帧。',
  },
};

type CharacterBoneLayer = Project['shots'][number]['layers'][number];

function boneClipTracks(layer: CharacterBoneLayer | undefined) {
  return layer?.animationClip?.version === 1 ? layer.animationClip.tracks : [];
}

/** Composite Key timestamps across the five Pose Property Tracks of one Bone. */
export function characterBoneCompositeKeyTimes(
  layer: CharacterBoneLayer | undefined,
  boneId: string,
): number[] {
  if (!layer) return [];
  return compositeKeyTimesForTarget(boneClipTracks(layer), characterBoneTargetRef(layer.id, boneId));
}

/** True when at least one Bone Pose Property Track has a real outgoing interval at `timeMs`. */
export function hasCharacterBoneCompositeKeyOutgoingInterval(
  layer: CharacterBoneLayer | undefined,
  boneId: string,
  timeMs: number,
): boolean {
  if (!layer) return false;
  return hasTargetOutgoingInterval(
    boneClipTracks(layer),
    characterBoneTargetRef(layer.id, boneId),
    timeMs,
  );
}

/** Shared outgoing interpolation across the Bone's outgoing Property Keys, or `null`. */
export function characterBoneCompositeKeyEasing(
  layer: CharacterBoneLayer | undefined,
  boneId: string,
  timeMs: number,
): AnimationInterpolation | null {
  if (!layer) return null;
  return targetCompositeKeyEasing(
    boneClipTracks(layer),
    characterBoneTargetRef(layer.id, boneId),
    timeMs,
  );
}

/** Reads ONLY the Property Keys actually authored for one Bone at `timeMs`. */
export function readCharacterBoneAuthoredKeyValues(
  layer: CharacterBoneLayer | undefined,
  boneId: string,
  timeMs: number,
): Partial<AnimationMotionValues> | null {
  if (!layer) return null;
  return readTargetAuthoredKeyValues(
    boneClipTracks(layer),
    characterBoneTargetRef(layer.id, boneId),
    timeMs,
  );
}

function adaptiveCharacter(project: Project, characterId: string): AdaptivePartsCharacter {
  const character = project.characters.find((candidate) => candidate.id === characterId);
  if (!character || character.mode !== 'adaptive-parts') {
    throw new Error('请选择分件角色。');
  }
  return character;
}

function replaceAdaptiveCharacter(
  project: Project,
  character: AdaptivePartsCharacter,
  next: AdaptivePartsCharacter,
): Project {
  const validated = AdaptivePartsCharacterSchema.parse(next);
  return ProjectSchema.parse({
    ...project,
    updatedAt: new Date().toISOString(),
    characters: project.characters.map((candidate) =>
      candidate.id === character.id ? validated : candidate,
    ),
  });
}

function requireBone(character: AdaptivePartsCharacter, boneId: string): CharacterBone {
  const tree = resolveCharacterBoneTree(character);
  if (!tree.ok) throw new Error(`骨骼树无效：${tree.message}`);
  const bone = tree.byId.get(boneId);
  if (!bone) throw new Error('未找到所选骨骼。');
  return bone;
}

/** Character-space pivot of a Part's authored rest pose (used as a new Bone origin). */
export function characterPartRestPivot(
  project: Project,
  character: AdaptivePartsCharacter,
  partId: string,
): { x: number; y: number } | null {
  const part = character.parts.find((candidate) => candidate.partId === partId);
  if (!part) return null;
  const bounds = characterPartSourceBounds(part, project.animations, project.assets);
  if (!bounds) return null;
  const matrix = multiplyAffineMatrices(character.sourceRootTransform, part.restTransform);
  const pivotX = bounds.x + bounds.width / 2;
  const pivotY = bounds.y + bounds.height / 2;
  return {
    x: matrix.a * pivotX + matrix.c * pivotY + matrix.tx,
    y: matrix.b * pivotX + matrix.d * pivotY + matrix.ty,
  };
}

function restLocalOfPivot(
  parentRestWorld: ReturnType<typeof multiplyAffineMatrices> | null,
  pivot: { x: number; y: number },
): CharacterBoneRestLocal {
  if (!parentRestWorld) return { x: pivot.x, y: pivot.y, rotationDeg: 0 };
  const inverse = invertAffineMatrix(parentRestWorld);
  if (!inverse) return { x: pivot.x, y: pivot.y, rotationDeg: 0 };
  return {
    x: inverse.a * pivot.x + inverse.c * pivot.y + inverse.tx,
    y: inverse.b * pivot.x + inverse.d * pivot.y + inverse.ty,
    rotationDeg: 0,
  };
}

function validateAngleLimits(minDeg: number | undefined, maxDeg: number | undefined): void {
  if (minDeg !== undefined && maxDeg !== undefined && minDeg > maxDeg) {
    throw new Error('骨骼的最小角度不能大于最大角度。');
  }
}

function assertBindablePart(
  character: AdaptivePartsCharacter,
  partId: string,
  exceptBoneId?: string,
): void {
  const part = character.parts.find((candidate) => candidate.partId === partId);
  if (!part) throw new Error('未找到要绑定的部件。');
  if (!part.visible) throw new Error('隐藏的部件不能绑定骨骼。');
  if (characterBoneProtectedPartIds(character).has(partId)) {
    throw new Error('脸部、口型与随头部件保持原有系统，不能绑定骨骼。');
  }
  const tree = resolveCharacterBoneTree(character);
  if (!tree.ok) throw new Error(`骨骼树无效：${tree.message}`);
  const owner = tree.boneByPart.get(partId);
  if (owner !== undefined && owner !== exceptBoneId) {
    throw new Error('该部件已绑定到其他骨骼，请先解除绑定。');
  }
}

/**
 * #1534 three-state private/base target for a Bone write, mirroring the Part
 * path: an explicit identity that no longer resolves is refused (a stale drag
 * must never write another segment), while `null` explicitly targets the base
 * Layer Clip and `undefined` keeps the historical compatible default.
 */
function instanceBoneEditFor(
  project: Project,
  input: { shotId: string; layerId: string; timeMs: number; actionEdit?: CharacterActionInstanceEdit | null },
): ReturnType<typeof resolveCharacterActionInstanceEditForInput> {
  if (input.actionEdit === null) return undefined;
  const resolved = resolveCharacterActionInstanceEditForInput(project, {
    shotId: input.shotId,
    layerId: input.layerId,
    timeMs: input.timeMs,
    ...(input.actionEdit ? { actionEdit: input.actionEdit } : {}),
  });
  if (input.actionEdit !== undefined && resolved === undefined) {
    throw new Error(STALE_CHARACTER_ACTION_EDIT_MESSAGE);
  }
  return resolved;
}

/**
 * #1539 R03: the effective Bone pose values of one Bone, resolved exactly like
 * the Part path: the base Layer Clip values at the Shot time, overridden by the
 * displayed copy's own source keys at the quantized source frame. The three
 * states of `actionEdit` stay explicit — `null` targets the base Clip only,
 * `undefined` resolves the copy at that time when one is displayed, and an
 * explicit identity that no longer resolves is refused.
 */
export function characterBoneMotionValues(
  project: Project,
  input: CharacterBonePoseInput,
): AnimationMotionValues {
  const values = characterBonePoseValues(project, input);
  const edit = instanceBoneEditFor(project, input);
  if (!edit) return values;
  for (const track of edit.action.boneTracks ?? []) {
    if (track.boneId !== input.boneId) continue;
    values[track.property] = evaluateAnimationTrackAtTime(track, edit.sourceFrameTimeMs);
  }
  return values;
}

/** Reads the five transform values of one Bone pose target at Shot time. */
export function characterBonePoseValues(
  project: Project,
  input: CharacterBonePoseInput,
): AnimationMotionValues {
  const shot = project.shots.find((candidate) => candidate.id === input.shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === input.layerId);
  if (!shot || !layer || layer.source.kind !== 'character') throw new Error('请选择角色图层。');
  const character = adaptiveCharacter(project, layer.source.characterId);
  requireBone(character, input.boneId);
  if (layer.animationClip?.version !== 1) return { ...NEUTRAL_ANIMATION_MOTION };
  return evaluateTargetMotionValues(
    layer.animationClip.tracks,
    characterBoneTargetRef(layer.id, input.boneId),
    input.timeMs,
  );
}

/** True when the Bone owns authored keys beyond a neutral 0 ms key. */
export function hasAuthoredCharacterBoneMotion(
  layer: Project['shots'][number]['layers'][number] | undefined,
  boneId: string,
): boolean {
  return Boolean(
    layer?.animationClip?.version === 1 && layer.animationClip.tracks.some(
      (track) =>
        track.target.kind === 'character-bone' &&
        track.target.boneId === boneId &&
        (track.keys.length > 1 || track.keys.some((key) =>
          key.value !== NEUTRAL_ANIMATION_MOTION[track.property] || key.interpolationToNext !== 'linear')),
    ),
  );
}

function replaceLayerAnimationClip(
  project: Project,
  shotId: string,
  layerId: string,
  clip: AnimationClipV0,
): Project {
  const validatedClip = CharacterPoseAnimationClipV0Schema.parse(clip);
  return ProjectSchema.parse({
    ...project,
    shots: project.shots.map((shot) => shot.id === shotId
      ? {
          ...shot,
          layers: shot.layers.map((layer) =>
            layer.id === layerId ? { ...layer, animationClip: validatedClip } : layer),
        }
      : shot),
  });
}

function requireEditableBonePoseContext(project: Project, input: CharacterBonePoseInput) {
  const shot = project.shots.find((candidate) => candidate.id === input.shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === input.layerId);
  if (!shot || !layer || layer.source.kind !== 'character') throw new Error('请选择角色图层。');
  if (layer.locked) throw new Error('角色图层已锁定。');
  const character = adaptiveCharacter(project, layer.source.characterId);
  requireBone(character, input.boneId);
  if (!isValidFrameTime(input.timeMs) || input.timeMs > shot.durationMs) {
    throw new Error('请选择镜头内的有效帧。');
  }
  return { shot, layer, character };
}

/**
 * Bone authoring/pose service. Every mutating call returns a Project produced
 * through `ProjectSchema.parse` exactly once, so the caller records one undo.
 */
export class CharacterBoneService {
  private readonly createId: () => string;

  constructor(options: { createId?: () => string } = {}) {
    this.createId = options.createId ?? (() => crypto.randomUUID());
  }

  createBone(
    project: Project,
    characterId: string,
    input: CharacterBoneCreateInput,
  ): Project {
    const character = adaptiveCharacter(project, characterId);
    const existing = character.bones ?? [];
    if (existing.length >= CHARACTER_BONE_MAX_COUNT) {
      throw new Error(`一个角色最多 ${CHARACTER_BONE_MAX_COUNT} 根骨骼。`);
    }
    const tree = resolveCharacterBoneTree(character);
    if (!tree.ok) throw new Error(`骨骼树无效：${tree.message}`);
    if (input.parentBoneId !== null && !tree.byId.has(input.parentBoneId)) {
      throw new Error('未找到父骨骼。');
    }
    if (input.parentBoneId === null && tree.rootIds.length > 0) {
      throw new Error('骨骼树已有根骨骼，请选择父骨骼。');
    }
    if (input.partId !== undefined) assertBindablePart(character, input.partId);
    validateAngleLimits(input.minDeg, input.maxDeg);
    const parent = input.parentBoneId === null ? null : tree.byId.get(input.parentBoneId)!;
    const pivot = input.partId === undefined
      ? null
      : characterPartRestPivot(project, character, input.partId);
    const restLocal: CharacterBoneRestLocal = input.restLocal ?? (
      pivot
        ? restLocalOfPivot(characterBoneParentRestWorld(character, input.parentBoneId), pivot)
        : { x: parent?.length ?? 0, y: 0, rotationDeg: 0 }
    );
    const bone = CharacterBoneSchema.parse({
      id: this.createId(),
      name: input.name?.trim() || `骨骼 ${existing.length + 1}`,
      parentBoneId: input.parentBoneId,
      ...(input.partId !== undefined ? { partId: input.partId } : {}),
      restLocal,
      ...(input.length !== undefined ? { length: input.length } : {}),
      ...(input.minDeg !== undefined ? { minDeg: input.minDeg } : {}),
      ...(input.maxDeg !== undefined ? { maxDeg: input.maxDeg } : {}),
      ...(input.inheritRotation !== undefined ? { inheritRotation: input.inheritRotation } : {}),
    });
    return replaceAdaptiveCharacter(project, character, {
      ...character,
      bones: [...existing, bone],
    });
  }

  updateBone(
    project: Project,
    characterId: string,
    boneId: string,
    patch: CharacterBoneUpdateInput,
  ): Project {
    const character = adaptiveCharacter(project, characterId);
    requireBone(character, boneId);
    const bones = (character.bones ?? []).map((bone) => {
      if (bone.id !== boneId) return bone;
      const restLocal = patch.restLocal === undefined
        ? bone.restLocal
        : { ...bone.restLocal, ...patch.restLocal };
      const minDeg = patch.minDeg === null ? undefined : patch.minDeg ?? bone.minDeg;
      const maxDeg = patch.maxDeg === null ? undefined : patch.maxDeg ?? bone.maxDeg;
      validateAngleLimits(minDeg, maxDeg);
      return CharacterBoneSchema.parse({
        ...bone,
        ...(patch.name === undefined ? {} : patch.name === null ? { name: undefined } : { name: patch.name.trim() }),
        restLocal,
        ...(patch.length === null ? { length: undefined } : patch.length !== undefined ? { length: patch.length } : {}),
        ...(minDeg === undefined ? { minDeg: undefined } : { minDeg }),
        ...(maxDeg === undefined ? { maxDeg: undefined } : { maxDeg }),
        ...(patch.inheritRotation === null
          ? { inheritRotation: undefined }
          : patch.inheritRotation !== undefined ? { inheritRotation: patch.inheritRotation } : {}),
      });
    });
    const current = character.bones ?? [];
    if (JSON.stringify(current) === JSON.stringify(bones)) return project;
    return replaceAdaptiveCharacter(project, character, { ...character, bones });
  }

  /** Deletes the Bone together with its whole descendant subtree. */
  deleteBone(project: Project, characterId: string, boneId: string): Project {
    const character = adaptiveCharacter(project, characterId);
    const tree = resolveCharacterBoneTree(character);
    if (!tree.ok) throw new Error(`骨骼树无效：${tree.message}`);
    if (!tree.byId.has(boneId)) throw new Error('未找到要删除的骨骼。');
    const descendants = new Set<string>([boneId]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const bone of tree.bones) {
        if (bone.parentBoneId !== null && descendants.has(bone.parentBoneId) && !descendants.has(bone.id)) {
          descendants.add(bone.id);
          changed = true;
        }
      }
    }
    const bones = tree.bones.filter((bone) => !descendants.has(bone.id));
    // #1532: deleting a Bone (or its subtree) must not leave a dangling Bone
    // track on a saved action. Tracks are pruned with the Bone; an action whose
    // only remaining content would be gone is refused instead of being deleted
    // behind the author's back.
    const actions = (character.actions ?? []).map((action) => {
      if (!('kind' in action) || !action.boneTracks?.length) return action;
      const remaining = action.boneTracks.filter((track) => !descendants.has(track.boneId));
      if (remaining.length === action.boneTracks.length) return action;
      if (remaining.length === 0 && action.tracks.length === 0) {
        throw new Error(`动作「${action.name}」只由将被删除的骨骼驱动，请先删除该动作或改绑其他骨骼。`);
      }
      return { ...action, ...(remaining.length > 0 ? { boneTracks: remaining } : { boneTracks: undefined }) };
    });
    // #1459: a deleted Bone must not leave a dangling vector skin behind.
    const remainingBoneIds = new Set(bones.map((bone) => bone.id));
    const prunedSkins = pruneCharacterVectorSkins(character, {
      partIds: new Set(character.parts.map((part) => part.partId)),
      boneIds: remainingBoneIds,
    });
    const nextCharacter = AdaptivePartsCharacterSchema.parse({
      ...character,
      actions,
      ...(bones.length === 0 ? { bones: undefined } : { bones }),
      ...(prunedSkins.changed
        ? { vectorSkins: prunedSkins.skins.length > 0 ? prunedSkins.skins : undefined }
        : {}),
    });
    // #1456: a deleted Bone must not leave an unsolvable end-effector lock behind.
    const cleaned = mapProjectShotLayers(project, (layer) => {
      if (layer.source.kind !== 'character' || layer.source.characterId !== characterId ||
          !layer.endEffectorLocks?.some((lock) => descendants.has(lock.boneId))) {
        return layer;
      }
      const remaining = layer.endEffectorLocks.filter((lock) => !descendants.has(lock.boneId));
      return { ...layer, endEffectorLocks: remaining.length > 0 ? remaining : undefined };
    });
    return ProjectSchema.parse({
      ...cleaned,
      updatedAt: new Date().toISOString(),
      characters: project.characters.map((candidate) =>
        candidate.id === character.id ? nextCharacter : candidate),
    });
  }

  /** Binds or unbinds exactly one visible Part to a Bone. */
  bindBonePart(
    project: Project,
    characterId: string,
    boneId: string,
    partId: string | null,
  ): Project {
    const character = adaptiveCharacter(project, characterId);
    requireBone(character, boneId);
    if (partId !== null) assertBindablePart(character, partId, boneId);
    const bones = (character.bones ?? []).map((bone) => {
      const next: CharacterBone = { ...bone };
      if (next.id === boneId) {
        if (partId === null) delete next.partId;
        else next.partId = partId;
      } else if (partId !== null && next.partId === partId) {
        delete next.partId;
      }
      return next;
    });
    const current = character.bones ?? [];
    if (JSON.stringify(current) === JSON.stringify(bones)) return project;
    return replaceAdaptiveCharacter(project, character, { ...character, bones });
  }

  /** Writes the five Bone pose properties at the playhead through Clip Property Tracks. */
  applyBonePose(
    project: Project,
    input: CharacterBonePoseInput,
    changes: Partial<AnimationMotionValues>,
  ): Project {
    const { shot, layer, character } = requireEditableBonePoseContext(project, input);
    // #1534: inside an instance copy the Bone pose is a SOURCE key of that copy,
    // never the base Layer Clip.
    const instanceEdit = instanceBoneEditFor(project, input);
    if (instanceEdit) {
      return writeCharacterActionInstanceBoneValues(
        project,
        instanceEdit,
        input.boneId,
        changes as Partial<Record<AnimationProperty, number>>,
      );
    }
    // Canvas handles, paste and the Inspector share one FK limit rule.
    const rotations = changes['transform.rotationDeg'];
    const boundedChanges: Partial<AnimationMotionValues> =
      rotations === undefined
        ? changes
        : {
            ...changes,
            'transform.rotationDeg': clampCharacterBonePoseRotation(
              requireBone(character, input.boneId),
              rotations,
            ),
          };
    const current = characterBonePoseValues(project, input);
    const properties = (Object.keys(boundedChanges) as AnimationProperty[])
      .filter((property) =>
        boundedChanges[property] !== undefined && boundedChanges[property] !== current[property]);
    if (properties.length === 0) return project;
    const clip = createCharacterPartAnimationClip(project, shot.id, layer.id);
    const target = characterBoneTargetRef(layer.id, input.boneId);
    const nextTracks = upsertTargetKeyValues(clip.tracks, target, input.timeMs, boundedChanges);
    if (nextTracks === clip.tracks) return project;
    return replaceLayerAnimationClip(project, shot.id, layer.id, { ...clip, tracks: nextTracks });
  }

  /** Deletes all Pose Keys of one Bone at a non-0 ms key time. */
  deleteBoneKey(
    project: Project,
    input: CharacterBonePoseInput,
  ): Project {
    const { layer } = requireEditableBonePoseContext(project, input);
    // #1539 R03: inside a displayed copy the copy's source keys are the only
    // formal playback data, so a delete targets them instead of the base Clip.
    const instanceEdit = instanceBoneEditFor(project, input);
    if (instanceEdit) {
      return deleteCharacterActionInstanceBoneKey(project, instanceEdit, input.boneId);
    }
    if (input.timeMs === 0) throw new Error('0 秒基础姿势关键帧不可删除。');
    const clip = layer.animationClip?.version === 1 ? layer.animationClip : undefined;
    if (!clip) throw new Error('找不到要删除的骨骼关键帧。');
    const nextTracks = deleteTargetKeyAtTime(
      clip.tracks,
      characterBoneTargetRef(layer.id, input.boneId),
      input.timeMs,
      { protectedBaseMessage: '0 秒基础姿势关键帧不可删除。', missingMessage: '找不到要删除的骨骼关键帧。' },
    );
    return replaceLayerAnimationClip(project, input.shotId, input.layerId, { ...clip, tracks: nextTracks });
  }

  /** Atomically moves all Pose Keys of one Bone from `fromTimeMs` to `toTimeMs`. */
  retimeBoneKey(project: Project, input: CharacterBoneKeyRetimeInput): Project {
    const { shot, layer } = requireEditableBonePoseContext(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: input.boneId,
      timeMs: input.fromTimeMs,
    });
    const instanceEdit = instanceBoneEditFor(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      timeMs: input.fromTimeMs,
      actionEdit: input.actionEdit,
    });
    if (instanceEdit) {
      return retimeCharacterActionInstanceBoneKey(
        project, instanceEdit, input.boneId, input.fromTimeMs, input.toTimeMs,
      );
    }
    if (!isValidFrameTime(input.fromTimeMs)) throw new Error('源关键帧时间必须在项目帧网格上。');
    if (!isValidFrameTime(input.toTimeMs)) throw new Error('目标时间必须在项目帧网格上。');
    if (input.fromTimeMs === 0) throw new Error('0 秒基础姿势关键帧不可移动。');
    if (input.toTimeMs === 0) throw new Error('关键帧不能移动到 0 秒基础姿势位置。');
    const clip = layer.animationClip?.version === 1 ? layer.animationClip : undefined;
    if (!clip) throw new Error('找不到要移动的骨骼关键帧。');
    const target = characterBoneTargetRef(layer.id, input.boneId);
    const plan = planTargetKeysRetime(
      clip.tracks,
      target,
      shot.durationMs,
      { fromTimesMs: [input.fromTimeMs], deltaMs: input.toTimeMs - input.fromTimeMs },
      CHARACTER_BONE_RETIME_POLICY,
    );
    if (!plan.changed) return project;
    return replaceLayerAnimationClip(project, input.shotId, input.layerId, {
      ...clip,
      tracks: applyTargetKeyMoves(clip.tracks, target, plan.moves),
    });
  }

  /** Atomically batch-shifts selected Pose Keys of one Bone with full-set validation. */
  retimeBoneKeys(project: Project, input: CharacterBoneKeysRetimeInput): Project {
    const { shot, layer } = requireEditableBonePoseContext(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: input.boneId,
      timeMs: 0,
    });
    const instanceEdit = instanceBoneEditFor(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      timeMs: input.fromTimesMs[0] ?? 0,
      actionEdit: input.actionEdit,
    });
    if (instanceEdit) {
      return retimeCharacterActionInstanceBoneKeys(
        project, instanceEdit, input.boneId, input.fromTimesMs, input.deltaFrames,
      );
    }
    const clip = layer.animationClip?.version === 1 ? layer.animationClip : undefined;
    const target = characterBoneTargetRef(layer.id, input.boneId);
    const plan = planTargetKeysRetime(
      boneClipTracks(layer),
      target,
      shot.durationMs,
      { fromTimesMs: input.fromTimesMs, deltaFrames: input.deltaFrames },
      CHARACTER_BONE_RETIME_POLICY,
    );
    if (!plan.changed || !clip) return project;
    return replaceLayerAnimationClip(project, input.shotId, input.layerId, {
      ...clip,
      tracks: applyTargetKeyMoves(clip.tracks, target, plan.moves),
    });
  }

  /** Atomically writes the full copied Bone pose onto another frame as one update. */
  pasteBonePose(project: Project, input: CharacterBonePasteInput): Project {
    const { shot, layer, character } = requireEditableBonePoseContext(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: input.boneId,
      timeMs: input.targetTimeMs,
    });
    for (const value of Object.values(input.pose)) {
      if (!Number.isFinite(value)) throw new Error('复制的骨骼姿势数值无效。');
    }
    // #1534: pasting inside an instance copy writes that copy's source key.
    const instanceEdit = instanceBoneEditFor(project, { ...input, timeMs: input.targetTimeMs });
    if (instanceEdit) {
      // #1539 R03: a copied pose carries all five channels, but a Bone that only
      // expresses rotation/scale must not add translation keys. Dropping them is
      // exactly what the base-Clip path stores (neutral 0), so no value is lost.
      const changes: Partial<Record<AnimationProperty, number>> = { ...input.pose };
      if (!characterBoneAllowsPoseTranslation(requireBone(character, input.boneId))) {
        delete changes['transform.offsetX'];
        delete changes['transform.offsetY'];
      }
      return writeCharacterActionInstanceBoneValues(
        project,
        instanceEdit,
        input.boneId,
        changes,
      );
    }
    // #1490: a copied pose must obey the *current* authored FK limit of the
    // target Bone, exactly like Canvas handles and Inspector edits. A pose
    // authored before the limit was tightened can never bypass it by pasting.
    const pastedRotation = input.pose['transform.rotationDeg'];
    const boundedPose: AnimationMotionValues = pastedRotation === undefined
      ? input.pose
      : {
          ...input.pose,
          'transform.rotationDeg': clampCharacterBonePoseRotation(
            requireBone(character, input.boneId),
            pastedRotation,
          ),
        };
    const clip = layer.animationClip?.version === 1
      ? layer.animationClip
      : createCharacterPartAnimationClip(project, shot.id, layer.id);
    const target = characterBoneTargetRef(layer.id, input.boneId);
    const nextTracks = pasteTargetKeySnapshotAtTime(
      clip.tracks,
      target,
      shot.durationMs,
      input.targetTimeMs,
      boundedPose,
      { invalidFrameMessage: '请先将播放头移到镜头内的有效帧。' },
    );
    if (layer.animationClip && nextTracks === clip.tracks) return project;
    return replaceLayerAnimationClip(project, shot.id, layer.id, { ...clip, tracks: nextTracks });
  }

  /** Sets outgoing interpolation only on Pose Property Keys that have a next key. */
  setBoneKeyEasing(project: Project, input: CharacterBoneEasingInput): Project {
    const { layer } = requireEditableBonePoseContext(project, input);
    const instanceEdit = instanceBoneEditFor(project, input);
    if (instanceEdit) {
      return setCharacterActionInstanceBoneKeyEasing(
        project, instanceEdit, input.boneId,
        AnimationInterpolationSchema.parse(input.interpolationToNext),
      );
    }
    if (!isValidFrameTime(input.timeMs)) throw new Error('请选择有效帧时间。');
    const easing = AnimationInterpolationSchema.parse(input.interpolationToNext);
    const clip = layer.animationClip?.version === 1 ? layer.animationClip : undefined;
    const compositeTimes = characterBoneCompositeKeyTimes(layer, input.boneId);
    if (!clip || !compositeTimes.includes(input.timeMs)) {
      throw new Error('找不到要修改补间的骨骼关键帧。');
    }
    const nextTracks = setTargetKeyEasing(
      clip.tracks,
      characterBoneTargetRef(layer.id, input.boneId),
      input.timeMs,
      easing,
      { missingOutgoingMessage: '该骨骼关键帧没有可设置插值的后续区间。' },
    );
    if (nextTracks === clip.tracks) return project;
    return replaceLayerAnimationClip(project, input.shotId, input.layerId, {
      ...clip,
      tracks: nextTracks,
    });
  }

  /** Resets one Bone pose to neutral at the playhead (one key, one undo). */
  resetBonePose(project: Project, input: CharacterBonePoseInput): Project {
    return this.applyBonePose(project, input, { ...NEUTRAL_ANIMATION_MOTION });
  }
}

function characterBoneParentRestWorld(
  character: AdaptivePartsCharacter,
  parentBoneId: string | null,
): ReturnType<typeof multiplyAffineMatrices> | null {
  if (parentBoneId === null) return null;
  const restWorlds = characterBoneWorldRestTransforms(character);
  return restWorlds?.get(parentBoneId) ?? null;
}
