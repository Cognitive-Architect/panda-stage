import { validateProjectEdit } from '../editor-project-edit';
import { activeRiglessAppearance, resolveEffectiveRig } from '../selectors/layerCharacterAppearance';
import { replaceLayerAnimation } from './replaceLayerAnimation';
import { mapProjectShotLayers } from './mapProjectShotLayers';
import { invertAffineMatrix, multiplyAffineMatrices } from '../../shared/affine-matrix';
import {
  characterKeyRetimeInput,
  compositeKeyTimesForTarget,
  deleteTargetKeyAtTime,
  evaluateTargetMotionValues,
  hasTargetOutgoingInterval,
  NEUTRAL_ANIMATION_MOTION,
  pasteTargetKeySnapshotAtTime,
  retimeTargetKeys,
  readTargetAuthoredKeyValues,
  setTargetKeyEasing,
  targetCompositeKeyEasing,
  upsertTargetKeyValues,
  type AnimationMotionValues,
  type TargetRetimePolicy,
} from '../animation-track-ops';
import {
  characterBonePoseTrackValues,
  characterBoneProtectedPartIds,
  NEUTRAL_CHARACTER_BONE_POSE,
  isNeutralBonePose,
  characterBoneTargetRef,
  characterBoneWorldRestTransforms,
  clampCharacterBonePoseRotation,
  resolveCharacterBoneTree,
} from '../character-bone-pose';
import { resolveCharacterEndEffectorLockChain } from '../character-end-effector-lock';
import { pruneCharacterVectorSkins } from '../character-vector-skin';
import { characterPartSourceBounds } from '../geometry/characterPartLayout';
import {
  AnimationInterpolationSchema,
  hasAdaptiveBasis,
  type AnimationInterpolation,
  type AnimationProperty,
} from '../models/animationCore';
import { createCharacterPartAnimationClip } from '../character-part-animation';
import {
  AdaptivePartsCharacterSchema,
  CHARACTER_BONE_MAX_COUNT,
  CharacterBoneSchema,
  type AdaptivePartsCharacter,
  type CharacterBitmapSkin,
  type CharacterBone,
  type CharacterBoneRestLocal,
  type CharacterBoneRigMeta,
} from '../models/character';
import type { CharacterSemanticSlot } from '../character-semantic-slots';
import { CharacterBonePoseValuesSchema, type CharacterBonePoseValues } from '../models/characterBonePose';
import { type Project } from '../models/project';
import { isValidFrameTime } from '../timeline/frame-grid';

// Clamp the effective pose while preserving the relative value stored in the track.
function clampBonePoseChannel(bone: CharacterBone, rotation: number, baseRotation: number): number {
  const effective = rotation + baseRotation;
  const bounded = clampCharacterBonePoseRotation(bone, effective);
  return bounded === effective ? rotation : bounded - baseRotation;
}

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
  readonly semanticSlot?: CharacterSemanticSlot;
  readonly rigMeta?: CharacterBoneRigMeta;
}

export interface CharacterBoneUpdateInput {
  readonly name?: string | null;
  readonly restLocal?: Partial<CharacterBoneRestLocal>;
  readonly length?: number | null;
  readonly minDeg?: number | null;
  readonly maxDeg?: number | null;
  readonly inheritRotation?: boolean | null;
  readonly semanticSlot?: CharacterSemanticSlot | null;
  readonly rigMeta?: CharacterBoneRigMeta | null;
}

export interface CharacterBonePoseInput {
  readonly shotId: string;
  readonly layerId: string;
  readonly boneId: string;
  readonly timeMs: number;
  /** Existing callers default to animation keys; explicit false edits only the Layer base. */
  readonly autoKey?: boolean;
}

export interface CharacterBoneKeyRetimeInput {
  readonly shotId: string;
  readonly layerId: string;
  readonly boneId: string;
  readonly fromTimeMs: number;
  readonly toTimeMs: number;
}

export interface CharacterBoneKeysRetimeInput {
  readonly shotId: string;
  readonly layerId: string;
  readonly boneId: string;
  readonly fromTimesMs: readonly number[];
  readonly deltaFrames: number;
}

export interface CharacterBonePasteInput {
  readonly shotId: string;
  readonly layerId: string;
  readonly boneId: string;
  readonly targetTimeMs: number;
  readonly pose: AnimationMotionValues;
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
  return layer?.shotMotion?.tracks ?? [];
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
  return validateProjectEdit(project, {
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

/** Reads the five transform values of one Bone pose target at Shot time. */
export function characterBonePoseValues(
  project: Project,
  input: CharacterBonePoseInput,
): AnimationMotionValues {
  const shot = project.shots.find((candidate) => candidate.id === input.shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === input.layerId);
  if (!shot || !layer || layer.source.kind !== 'character') throw new Error('请选择角色图层。');
  const character = resolveEffectiveRig(adaptiveCharacter(project, layer.source.characterId), layer);
  if (activeRiglessAppearance(character, layer)) throw new Error('此出场暂用整图，恢复骨骼后可编辑。');
  requireBone(character, input.boneId);
  if (input.autoKey === false) return characterBonePoseTrackValues(
    layer.characterBoneBasePose?.[input.boneId] ?? NEUTRAL_CHARACTER_BONE_POSE,
  );
  if (!layer.shotMotion) return { ...NEUTRAL_ANIMATION_MOTION };
  return evaluateTargetMotionValues(
    layer.shotMotion.tracks,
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
    layer?.shotMotion && layer.shotMotion.tracks.some(
      (track) =>
        track.target.kind === 'character-bone' &&
        track.target.boneId === boneId &&
        (track.keys.length > 1 || track.keys.some((key) =>
          key.value !== NEUTRAL_ANIMATION_MOTION[track.property] || key.interpolationToNext !== 'linear')),
    ),
  );
}

function requireEditableBonePoseContext(project: Project, input: CharacterBonePoseInput) {
  const shot = project.shots.find((candidate) => candidate.id === input.shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === input.layerId);
  if (!shot || !layer || layer.source.kind !== 'character') throw new Error('请选择角色图层。');
  if (layer.locked) throw new Error('角色图层已锁定。');
  const character = resolveEffectiveRig(adaptiveCharacter(project, layer.source.characterId), layer);
  if (activeRiglessAppearance(character, layer)) throw new Error('此出场暂用整图，恢复骨骼后可编辑。');
  requireBone(character, input.boneId);
  if (!isValidFrameTime(input.timeMs) || input.timeMs > shot.durationMs) {
    throw new Error('请选择镜头内的有效帧。');
  }
  return { shot, layer, character };
}

function writeBoneBasePose(
  project: Project,
  { shot, layer }: ReturnType<typeof requireEditableBonePoseContext>,
  boneId: string,
  pose?: CharacterBonePoseValues,
): Project {
  if (!pose && !layer.characterBoneBasePose?.[boneId]) return project;
  const bases = { ...layer.characterBoneBasePose };
  if (pose) bases[boneId] = pose;
  else delete bases[boneId];
  const nextLayer = { ...layer };
  if (Object.keys(bases).length) nextLayer.characterBoneBasePose = bases;
  else delete nextLayer.characterBoneBasePose;
  return validateProjectEdit(project, {
    ...project, updatedAt: new Date().toISOString(),
    shots: project.shots.map(entry => entry.id === shot.id ? {
      ...entry, layers: entry.layers.map(candidate => candidate.id === layer.id ? nextLayer : candidate),
    } : entry),
  });
}

/**
 * Bone authoring/pose service. Every mutating call returns a Project produced
 * through project validation exactly once, so the caller records one undo.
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
      ...(input.semanticSlot !== undefined ? { semanticSlot: input.semanticSlot } : {}),
      ...(input.rigMeta !== undefined ? { rigMeta: input.rigMeta } : {}),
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
        ...(patch.semanticSlot === null
          ? { semanticSlot: undefined }
          : patch.semanticSlot !== undefined ? { semanticSlot: patch.semanticSlot } : {}),
        ...(patch.rigMeta === null
          ? { rigMeta: undefined }
          : patch.rigMeta !== undefined ? { rigMeta: patch.rigMeta } : {}),
      });
    });
    const current = character.bones ?? [];
    if (JSON.stringify(current) === JSON.stringify(bones)) return project;
    return replaceAdaptiveCharacter(project, character, { ...character, bones });
  }

  /** Reparents an existing Bone without changing its Character-space rest pose. */
  reparentBone(project: Project, characterId: string, boneId: string, parentBoneId: string | null): Project {
    const character = adaptiveCharacter(project, characterId);
    const tree = resolveCharacterBoneTree(character);
    if (!tree.ok) throw new Error(`骨骼树无效：${tree.message}`);
    const bone = tree.byId.get(boneId);
    if (!bone) throw new Error('未找到要调整的骨骼。');
    if (bone.parentBoneId === parentBoneId) return project;
    if (bone.parentBoneId === null || parentBoneId === null) {
      throw new Error('根骨骼不能更改父级，其他骨骼也不能成为第二个根骨骼。');
    }
    if (!tree.byId.has(parentBoneId)) throw new Error('父骨骼不属于此角色。');
    let cursor: string | null = parentBoneId;
    while (cursor !== null) {
      if (cursor === boneId) throw new Error('不能选择自身或下级骨骼作为父级。');
      cursor = tree.byId.get(cursor)?.parentBoneId ?? null;
    }

    const world = characterBoneWorldRestTransforms(character);
    const boneRest = world?.get(boneId);
    const parentRest = world?.get(parentBoneId);
    if (!boneRest || !parentRest) throw new Error('无法读取当前骨骼的基础坐标。');
    const effectiveParent = bone.inheritRotation === false
      ? { a: 1, b: 0, c: 0, d: 1, tx: parentRest.tx, ty: parentRest.ty }
      : parentRest;
    const inverse = invertAffineMatrix(effectiveParent);
    if (!inverse) throw new Error('目标父骨骼的基础坐标不可用。');
    const local = multiplyAffineMatrices(inverse, boneRest);
    const next = CharacterBoneSchema.safeParse({
      ...bone, parentBoneId,
      restLocal: { x: local.tx, y: local.ty, rotationDeg: Math.atan2(local.b, local.a) * 180 / Math.PI },
    });
    if (!next.success) throw new Error('更换父级后超出骨骼基础坐标范围。');
    const candidate = { ...character, bones: tree.bones.map(item => item.id === boneId ? next.data : item) };

    // Existing instance lock targets are calibrated to a particular solving
    // chain. Reject rather than retarget or delete rig data behind the user's
    // back. Stable Bone IDs, Part bindings, and rest matrices keep existing
    // keys, poses, weights and Part-based IK calibration addressable.
    const checkedLeaves = new Set<string>();
    const contents = [...project.shots, ...(project.shotTemplates ?? []).map(template => template.snapshot)];
    for (const content of contents) {
      for (const layer of content.layers) {
        if (layer.source.kind !== 'character' || layer.source.characterId !== characterId) continue;
        for (const lock of layer.endEffectorLocks ?? []) {
          if (checkedLeaves.has(lock.boneId)) continue;
          checkedLeaves.add(lock.boneId);
          const before = resolveCharacterEndEffectorLockChain(character, lock);
          const after = resolveCharacterEndEffectorLockChain(candidate, lock);
          if (before.ok && (!after.ok ||
            before.chain.movableBoneIds.join(',') !== after.chain.movableBoneIds.join(','))) {
            throw new Error('更换父级将改变已校准的末端锁定骨链。请先解除该锁定。');
          }
        }
      }
    }
    return replaceAdaptiveCharacter(project, character, candidate);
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
    // #1459: a deleted Bone must not leave a dangling vector skin behind.
    const remainingBoneIds = new Set(bones.map((bone) => bone.id));
    const prunedSkins = pruneCharacterVectorSkins(character, {
      partIds: new Set(character.parts.map((part) => part.partId)),
      boneIds: remainingBoneIds,
    });
    const prunedBitmapSkins = (character.bitmapSkins ?? []).flatMap((skin): CharacterBitmapSkin[] => {
      const nextBindBones = skin.bindBones.filter((entry) => remainingBoneIds.has(entry.boneId));
      if (nextBindBones.length === 0) return [];
      const fallbackBoneId = nextBindBones[0]!.boneId;
      const nextWeights = skin.weights.map((vw) => {
        const kept = vw.influences.filter((inf) => remainingBoneIds.has(inf.boneId) && inf.weight > 0);
        if (kept.length === 0) {
          return { vertexIndex: vw.vertexIndex, influences: [{ boneId: fallbackBoneId, weight: 1 }] };
        }
        const total = kept.reduce((sum, inf) => sum + inf.weight, 0);
        return {
          vertexIndex: vw.vertexIndex,
          influences: kept.map((inf) => ({ boneId: inf.boneId, weight: inf.weight / total })),
        };
      });
      return [{ ...skin, bindBones: nextBindBones, weights: nextWeights }];
    });
    const nextBindPose = character.bindPose
      ? Object.fromEntries(Object.entries(character.bindPose).filter(([id]) => remainingBoneIds.has(id)))
      : undefined;
    const nextActions = character.actions?.flatMap((action) => {
      if (!('kind' in action) || !action.boneTracks?.length) return [action];
      const remainingBoneTracks = action.boneTracks.filter((track) => remainingBoneIds.has(track.boneId));
      if (remainingBoneTracks.length === 0 && action.tracks.length === 0) return [];
      return [{
        ...action,
        ...(remainingBoneTracks.length > 0 ? { boneTracks: remainingBoneTracks } : { boneTracks: undefined }),
      }];
    });
    const bodyPoses = character.bodyPoses?.flatMap(pose => {
      if (!pose.bones?.some(entry => descendants.has(entry.boneId))) return [pose];
      const remaining = pose.bones.filter(entry => !descendants.has(entry.boneId));
      if (!remaining.length && !pose.parts.length) return [];
      return [{ ...pose, bones: remaining.length ? remaining : undefined }];
    });
    const nextCharacter = AdaptivePartsCharacterSchema.parse({
      ...character,
      ...(bones.length === 0 ? { bones: undefined } : { bones }),
      ...(character.bodyPoses ? { bodyPoses } : {}),
      ...(character.actions ? { actions: nextActions?.length ? nextActions : undefined } : {}),
      ...(nextBindPose ? { bindPose: Object.keys(nextBindPose).length ? nextBindPose : undefined } : {}),
      ...(character.bitmapSkins ? { bitmapSkins: prunedBitmapSkins.length > 0 ? prunedBitmapSkins : undefined } : {}),
      ...(prunedSkins.changed
        ? { vectorSkins: prunedSkins.skins.length > 0 ? prunedSkins.skins : undefined }
        : {}),
    });
    // A deleted Bone cannot leave stale refs in a live Layer or saved template.
    const cleaned = mapProjectShotLayers(project, layer => {
      if (layer.source.kind !== 'character' || layer.source.characterId !== characterId) return layer;
      const locks = layer.endEffectorLocks;
      const base = layer.characterBoneBasePose;
      const motion = layer.shotMotion;
      const hasRemovedLock = locks?.some(lock => descendants.has(lock.boneId));
      const hasRemovedBase = base && Object.keys(base).some(id => descendants.has(id));
      const hasRemovedTrack = motion?.tracks.some(track => track.target.kind === 'character-bone' && descendants.has(track.target.boneId));
      if (!hasRemovedLock && !hasRemovedBase && !hasRemovedTrack) return layer;
      const next = { ...layer };
      if (hasRemovedLock) {
        const remaining = locks!.filter(lock => !descendants.has(lock.boneId));
        if (remaining.length) next.endEffectorLocks = remaining;
        else delete next.endEffectorLocks;
      }
      if (hasRemovedBase) {
        const remaining = Object.fromEntries(Object.entries(base!).filter(([id]) => !descendants.has(id)));
        if (Object.keys(remaining).length) next.characterBoneBasePose = remaining;
        else delete next.characterBoneBasePose;
      }
      if (hasRemovedTrack && motion) {
        next.shotMotion = { ...motion, tracks: motion.tracks.filter(track =>
          track.target.kind !== 'character-bone' || !descendants.has(track.target.boneId)) };
      }
      return next;
    });
    return validateProjectEdit(project, {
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
    input: CharacterBonePoseInput & { readonly forceWrite?: boolean },
    changes: Partial<AnimationMotionValues>,
  ): Project {
    const { shot, layer, character } = requireEditableBonePoseContext(project, input);
    // Canvas handles, paste and the Inspector share one FK limit rule.
    const rotations = changes['transform.rotationDeg'];
    const baseRotation = input.autoKey === false ? 0 : layer.characterBoneBasePose?.[input.boneId]?.rotationDeg ?? 0;
    const boundedChanges: Partial<AnimationMotionValues> =
      rotations === undefined
        ? changes
        : {
            ...changes,
            'transform.rotationDeg': clampBonePoseChannel(requireBone(character, input.boneId), rotations, baseRotation),
          };
    const current = characterBonePoseValues(project, input);
    const properties = (Object.keys(boundedChanges) as AnimationProperty[])
      .filter((property) =>
        boundedChanges[property] !== undefined && boundedChanges[property] !== current[property]);
    // Explicit keys can hold a pose before a later key is authored. A drag with no change stays a no-op.
    const forceWrite = input.autoKey !== false && input.forceWrite === true;
    if (!forceWrite && properties.length === 0) return project;
    if (input.autoKey === false) {
      const values = { ...current, ...boundedChanges };
      const pose = CharacterBonePoseValuesSchema.parse({
        offsetX: values['transform.offsetX'], offsetY: values['transform.offsetY'],
        rotationDeg: values['transform.rotationDeg'],
        scaleX: values['transform.scaleX'], scaleY: values['transform.scaleY'],
      });
      return writeBoneBasePose(project, { shot, layer, character }, input.boneId, isNeutralBonePose(pose) ? undefined : pose);
    }
    const clip = createCharacterPartAnimationClip(project, shot.id, layer.id);
    const target = characterBoneTargetRef(layer.id, input.boneId);
    const nextTracks = upsertTargetKeyValues(clip.tracks, target, input.timeMs, boundedChanges, { forceWrite });
    if (nextTracks === clip.tracks) return project;
    return replaceLayerAnimation(project, shot.id, layer.id, { ...clip, tracks: nextTracks });
  }

  /** Deletes all Pose Keys of one Bone at a non-0 ms key time. */
  deleteBoneKey(
    project: Project,
    input: CharacterBonePoseInput,
  ): Project {
    const { layer } = requireEditableBonePoseContext(project, input);
    if (input.timeMs === 0) throw new Error('0 秒基础姿势关键帧不可删除。');
    const clip = layer.shotMotion;
    if (!clip) throw new Error('找不到要删除的骨骼关键帧。');
    const nextTracks = deleteTargetKeyAtTime(
      clip.tracks,
      characterBoneTargetRef(layer.id, input.boneId),
      input.timeMs,
      { protectedBaseMessage: '0 秒基础姿势关键帧不可删除。', missingMessage: '找不到要删除的骨骼关键帧。' },
    );
    return replaceLayerAnimation(project, input.shotId, input.layerId, { ...clip, tracks: nextTracks });
  }

  /** Atomically moves all Pose Keys of one Bone from `fromTimeMs` to `toTimeMs`. */
  retimeBoneKey(project: Project, input: CharacterBoneKeyRetimeInput): Project {
    const { shot, layer } = requireEditableBonePoseContext(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: input.boneId,
      timeMs: input.fromTimeMs,
    });
    const retime = characterKeyRetimeInput(input.fromTimeMs, input.toTimeMs);
    const clip = layer.shotMotion;
    if (!clip) throw new Error('找不到要移动的骨骼关键帧。');
    const tracks = retimeTargetKeys(clip.tracks, characterBoneTargetRef(layer.id, input.boneId), shot.durationMs, retime, CHARACTER_BONE_RETIME_POLICY);
    if (tracks === clip.tracks) return project;
    return replaceLayerAnimation(project, input.shotId, input.layerId, { ...clip, tracks });
  }

  /** Atomically batch-shifts selected Pose Keys of one Bone with full-set validation. */
  retimeBoneKeys(project: Project, input: CharacterBoneKeysRetimeInput): Project {
    const { shot, layer } = requireEditableBonePoseContext(project, {
      shotId: input.shotId,
      layerId: input.layerId,
      boneId: input.boneId,
      timeMs: 0,
    });
    const clip = layer.shotMotion;
    const tracks = retimeTargetKeys(
      clip?.tracks ?? [],
      characterBoneTargetRef(layer.id, input.boneId),
      shot.durationMs,
      { fromTimesMs: input.fromTimesMs, deltaFrames: input.deltaFrames },
      CHARACTER_BONE_RETIME_POLICY,
    );
    if (!clip || tracks === clip.tracks) return project;
    return replaceLayerAnimation(project, input.shotId, input.layerId, { ...clip, tracks });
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
    // #1490: a copied pose must obey the *current* authored FK limit of the
    // target Bone, exactly like Canvas handles and Inspector edits. A pose
    // authored before the limit was tightened can never bypass it by pasting.
    const pastedRotation = input.pose['transform.rotationDeg'];
    const boundedPose: AnimationMotionValues = pastedRotation === undefined
      ? input.pose
      : {
          ...input.pose,
          'transform.rotationDeg': clampBonePoseChannel(
            requireBone(character, input.boneId),
            pastedRotation,
            layer.characterBoneBasePose?.[input.boneId]?.rotationDeg ?? 0,
          ),
        };
    const clip = hasAdaptiveBasis(layer.shotMotion)
      ? layer.shotMotion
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
    if (layer.shotMotion && nextTracks === clip.tracks) return project;
    return replaceLayerAnimation(project, shot.id, layer.id, { ...clip, tracks: nextTracks });
  }

  /** Sets outgoing interpolation only on Pose Property Keys that have a next key. */
  setBoneKeyEasing(project: Project, input: CharacterBoneEasingInput): Project {
    const { layer } = requireEditableBonePoseContext(project, input);
    if (!isValidFrameTime(input.timeMs)) throw new Error('请选择有效帧时间。');
    const easing = AnimationInterpolationSchema.parse(input.interpolationToNext);
    const clip = layer.shotMotion;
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
    return replaceLayerAnimation(project, input.shotId, input.layerId, {
      ...clip,
      tracks: nextTracks,
    });
  }

  /** Clears the instance base, or writes the neutral keyed pose at the playhead. */
  resetBonePose(project: Project, input: CharacterBonePoseInput): Project {
    if (input.autoKey === false) {
      return writeBoneBasePose(project, requireEditableBonePoseContext(project, input), input.boneId);
    }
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
