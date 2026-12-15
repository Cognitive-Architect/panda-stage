import {
  multiplyAffineMatrices,
  type AffineMatrix2D,
} from '../../shared/affine-matrix';
import {
  characterBoneOffsetBasis,
  characterBoneParentRestFrame,
  characterBoneRestLocalMatrix,
  characterBoneTargetRef,
  characterBoneWorldRestTransforms,
  resolveCharacterBoneTree,
} from '../character-bone-pose';
import {
  BODY_MASK_PRESETS,
  characterSemanticBoneSlotAmbiguities,
  characterSemanticBoneSlotIndex,
  mirrorSemanticSlot,
  resolveCharacterSemanticBoneSlots,
  type BodyMaskPreset,
  type CharacterSemanticSlot,
} from '../character-semantic-slots';
import { CHARACTER_PART_MAX_SCALE, CHARACTER_PART_MIN_SCALE, PROJECT_FPS } from '../constants';
import { evaluateAnimationTrackAtTime } from '../evaluate-animation-core';
import {
  AdaptivePartsCharacterSchema,
  LayeredCharacterActionSchema,
  type AdaptivePartsCharacter,
  type CharacterBoneActionTrack,
  type LayeredCharacterAction,
} from '../models/character';
import type { z } from 'zod';
import type { AnimationKey } from '../models/animationCore';
import type { TransformAnimationPropertySchema } from '../models/animationKeys';
type TransformAnimationProperty = z.infer<typeof TransformAnimationPropertySchema>;
import { ProjectSchema, type Project } from '../models/project';
import type { CharacterActionBlendMode, CharacterActionEvent } from '../models/timeline-event';
import {
  CharacterUniversalMotionMappingSchema,
  UniversalMotionAssetSchema,
  type UniversalMotionAsset,
  type UniversalMotionCategory,
  type UniversalMotionChannel,
  type UniversalMotionReferenceBone,
  type UniversalMotionRetargetRule,
} from '../models/universalMotion';
import { listAllUniversalMotions } from '../universal-motion-library';
import { frameTimeMs, isValidFrameTime, TIMELINE_FPS } from '../timeline/frame-grid';
import { createCharacterPartAnimationClip } from '../character-part-animation';

/**
 * V5｜Cross-Character Universal Motion Capture, Retargeting, NLA Masking &
 * Baking Service (Q71–Q90, U05/U06).
 *
 * - Universal motions are independent of their source Character: deleting the
 *   source Character leaves every `UniversalMotionAsset` fully functional.
 * - Retargets in parent-local rest space (`inv(R_targetParentRest) * R_sourceParentRest`),
 *   scaling translations by bone-length proportions, respecting target joint limits
 *   (unless `allowExaggeration: true`), and supporting `preserve` vs `in-place` root motion.
 * - Supports body-part masks (e.g. `upperBody` wave + `lowerBody` walk simultaneously),
 *   blending/transitions (`override`/`additive`, `weight`, `priority`, `fadeInMs`/`fadeOutMs`),
 *   and baking to native editable bone keyframes!
 */

export interface UniversalMotionCaptureInput {
  readonly name: string;
  readonly category?: UniversalMotionCategory;
  readonly sourceCharacterId: string;
  /** Capture from an existing LayeredCharacterAction, OR from a Shot Layer's bone keyframes. */
  readonly sourceActionId?: string;
  readonly shotId?: string;
  readonly layerId?: string;
  readonly startMs?: number;
  readonly endMs?: number;
  readonly defaultRootMotionMode?: 'preserve' | 'in-place';
}

export interface UniversalMotionRetargetOptions {
  readonly mirror?: boolean;
  readonly bodyMask?: BodyMaskPreset | readonly CharacterSemanticSlot[];
  readonly rootMotionMode?: 'preserve' | 'in-place';
  readonly allowExaggeration?: boolean;
  readonly amplitudeScale?: number;
  readonly rules?: readonly UniversalMotionRetargetRule[];
}

export interface UniversalMotionRetargetPlan {
  readonly universalMotionId: string;
  readonly universalMotionName: string;
  readonly targetCharacterId: string;
  readonly durationMs: number;
  readonly rules: readonly UniversalMotionRetargetRule[];
  readonly matchedSlots: readonly CharacterSemanticSlot[];
  readonly skippedSlots: readonly CharacterSemanticSlot[];
  readonly ambiguousSlots: readonly CharacterSemanticSlot[];
  readonly maskedBoneIds: readonly string[];
  readonly boneTracks: readonly CharacterBoneActionTrack[];
  readonly warnings: readonly string[];
}

export interface UniversalMotionApplyOptions extends UniversalMotionRetargetOptions {
  readonly shotId: string;
  readonly layerId: string;
  readonly startMs: number;
  readonly endMs?: number;
  readonly playbackRate?: number;
  readonly loop?: boolean;
  readonly priority?: number;
  readonly weight?: number;
  readonly blendMode?: CharacterActionBlendMode;
  readonly fadeInMs?: number;
  readonly fadeOutMs?: number;
  /** When true, bakes directly into native editable bone keyframes on `layer.shotMotion` instead of an action event. */
  readonly bakeToKeyframes?: boolean;
  /** When true, attaches foot end-effector locks for grounded frames to reduce foot sliding (V5.02). */
  readonly stabilizeFeet?: boolean;
}

export interface UniversalMotionBatchTarget {
  readonly characterId: string;
  readonly shotId?: string;
  readonly layerId?: string;
  readonly startMs?: number;
  readonly options?: UniversalMotionRetargetOptions;
}

export interface UniversalMotionBatchItemResult {
  readonly characterId: string;
  readonly status: 'completed' | 'failed';
  readonly actionId?: string;
  readonly eventId?: string;
  readonly matchedSlotCount?: number;
  readonly warnings?: readonly string[];
  readonly error?: string;
}

function buildReferenceWorldTransforms(
  skeleton: readonly UniversalMotionReferenceBone[],
): Map<CharacterSemanticSlot, AffineMatrix2D> {
  const bySlot = new Map(skeleton.map((b) => [b.slot, b] as const));
  const worlds = new Map<CharacterSemanticSlot, AffineMatrix2D>();
  const resolve = (slot: CharacterSemanticSlot, depth = 0): AffineMatrix2D => {
    const cached = worlds.get(slot);
    if (cached) return cached;
    if (depth > 64) return { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    const bone = bySlot.get(slot);
    if (!bone) return { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    const local = characterBoneRestLocalMatrix(bone.restLocal);
    const parent = bone.parentSlot ? resolve(bone.parentSlot, depth + 1) : null;
    const world = parent ? multiplyAffineMatrices(parent, local) : local;
    worlds.set(slot, world);
    return world;
  };
  for (const b of skeleton) resolve(b.slot);
  return worlds;
}

function resolveMaskSlotSet(
  bodyMask: UniversalMotionRetargetOptions['bodyMask'],
): ReadonlySet<CharacterSemanticSlot> | null {
  if (!bodyMask) return null;
  if (typeof bodyMask === 'string') {
    return BODY_MASK_PRESETS[bodyMask] ?? null;
  }
  return new Set(bodyMask);
}

/**
 * Captures a semantic-slot independent UniversalMotionAsset from any rigged
 * AdaptivePartsCharacter (either from one of its Layered actions OR from a
 * Shot Layer's authored bone keyframes!).
 */
export function captureUniversalMotion(
  project: Project,
  input: UniversalMotionCaptureInput,
  createId: () => string = () => crypto.randomUUID(),
): { readonly project: Project; readonly motion: UniversalMotionAsset } {
  const character = project.characters.find((c) => c.id === input.sourceCharacterId);
  if (!character || character.mode !== 'adaptive-parts') {
    throw new Error('捕获通用动作需要已绑定骨骼的分件角色。');
  }
  const bones = character.bones ?? [];
  if (bones.length === 0) throw new Error('源角色没有骨骼，无法捕获通用动作。');

  const slotMap = resolveCharacterSemanticBoneSlots(character);
  const boneById = new Map(bones.map((b) => [b.id, b] as const));

  // Build reference skeleton from all semantic bones
  const referenceSkeleton: UniversalMotionReferenceBone[] = [];
  const seenRefSlots = new Set<CharacterSemanticSlot>();
  for (const bone of bones) {
    const slot = slotMap.get(bone.id)?.slot;
    if (!slot || seenRefSlots.has(slot)) continue;
    seenRefSlots.add(slot);
    // Walk up parent chain to nearest semantic ancestor
    let parentSlot: CharacterSemanticSlot | null = null;
    let cursor = bone.parentBoneId;
    while (cursor) {
      const pSlot = slotMap.get(cursor)?.slot;
      if (pSlot) {
        parentSlot = pSlot;
        break;
      }
      cursor = boneById.get(cursor)?.parentBoneId ?? null;
    }
    referenceSkeleton.push({
      slot,
      parentSlot,
      restLocal: { ...bone.restLocal },
      length: bone.length ?? 32,
    });
  }
  if (referenceSkeleton.length === 0) {
    throw new Error('源角色的骨骼缺少语义部位标识，请先标注骨骼语义再捕获通用动作。');
  }

  const channels: UniversalMotionChannel[] = [];
  let durationMs = 0;

  if (input.sourceActionId) {
    const action = character.actions?.find((a) => a.id === input.sourceActionId);
    if (!action || !('kind' in action) || !action.boneTracks?.length) {
      throw new Error('源动作不存在或不包含骨骼轨道。');
    }
    const seenAddr = new Set<string>();
    for (const track of action.boneTracks) {
      const slot = slotMap.get(track.boneId)?.slot;
      if (!slot) continue;
      const addr = `${slot}:${track.property}`;
      if (seenAddr.has(addr)) continue;
      seenAddr.add(addr);
      channels.push({ slot, property: track.property, keys: track.keys.map((k) => ({ ...k })) });
      const endT = track.keys.at(-1)?.timeMs ?? 0;
      if (endT > durationMs) durationMs = endT;
    }
  } else if (input.shotId && input.layerId) {
    const shot = project.shots.find((s) => s.id === input.shotId);
    const layer = shot?.layers.find((l) => l.id === input.layerId);
    if (!shot || !layer || !layer.shotMotion) {
      throw new Error('找不到包含骨骼关键帧的源图层。');
    }
    const rangeStart = input.startMs ?? 0;
    const rangeEnd = input.endMs ?? shot.durationMs;
    const seenAddr = new Set<string>();
    for (const track of layer.shotMotion.tracks) {
      if (track.target.kind !== 'character-bone') continue;
      const slot = slotMap.get(track.target.boneId)?.slot;
      if (!slot) continue;
      if (!track.property.startsWith('transform.')) continue;
      const prop = track.property as TransformAnimationProperty;
      const addr = `${slot}:${prop}`;
      if (seenAddr.has(addr)) continue;
      const shiftedKeys: AnimationKey[] = track.keys
        .filter((k) => k.timeMs >= rangeStart && k.timeMs <= rangeEnd)
        .map((k) => ({ ...k, timeMs: k.timeMs - rangeStart }));
      if (shiftedKeys.length === 0) continue;
      if (shiftedKeys[0]!.timeMs !== 0) {
        shiftedKeys.unshift({
          timeMs: 0,
          value: evaluateAnimationTrackAtTime(track, rangeStart),
          interpolationToNext: 'linear',
        });
      }
      if (shiftedKeys.length === 1) {
        const endLocal = Math.max(frameTimeMs(1), rangeEnd - rangeStart);
        shiftedKeys.push({
          timeMs: endLocal,
          value: evaluateAnimationTrackAtTime(track, rangeEnd),
          interpolationToNext: 'linear',
        });
      }
      seenAddr.add(addr);
      channels.push({ slot, property: prop, keys: shiftedKeys });
      const endT = shiftedKeys.at(-1)?.timeMs ?? 0;
      if (endT > durationMs) durationMs = endT;
    }
  } else {
    throw new Error('请提供源动作 ID（sourceActionId）或源镜头图层（shotId + layerId）来捕获通用动作。');
  }

  if (channels.length === 0) {
    throw new Error('未找到可捕获的语义骨骼关键帧通道。');
  }
  const hasTranslation = channels.some(
    (c) => (c.slot === 'root' || c.slot === 'hips') && (c.property === 'transform.offsetX' || c.property === 'transform.offsetY'),
  );

  const motion = UniversalMotionAssetSchema.parse({
    id: createId(),
    name: input.name.trim().slice(0, 64),
    category: input.category ?? 'custom',
    durationMs: Math.max(frameTimeMs(1), durationMs),
    fps: PROJECT_FPS,
    sourceCharacterId: character.id,
    sourceCharacterName: character.name,
    referenceSkeleton,
    channels,
    rootMotion: {
      hasTranslation,
      defaultMode: input.defaultRootMotionMode ?? (hasTranslation ? 'preserve' : 'in-place'),
    },
  });

  const nextProject = ProjectSchema.parse({
    ...project,
    updatedAt: new Date().toISOString(),
    universalMotions: [...(project.universalMotions ?? []), motion],
  });
  return { project: nextProject, motion };
}

/**
 * Pure read-only retargeting planner (V5.01–V5.03): previews how a universal
 * motion maps onto a target character without mutating Project!
 */
export function planUniversalMotionRetarget(
  project: Project,
  universalMotionId: string,
  targetCharacterId: string,
  options: UniversalMotionRetargetOptions = {},
): UniversalMotionRetargetPlan {
  const allMotions = listAllUniversalMotions(project.universalMotions);
  const motion = allMotions.find((m) => m.id === universalMotionId || m.builtInKey === universalMotionId);
  if (!motion) throw new Error(`找不到通用动作：${universalMotionId}`);

  const target = project.characters.find((c) => c.id === targetCharacterId);
  if (!target || target.mode !== 'adaptive-parts') {
    throw new Error('动作重定向目标必须是已绑定骨骼的分件角色。');
  }
  const targetTree = resolveCharacterBoneTree(target);
  if (!targetTree.ok || targetTree.bones.length === 0) {
    throw new Error('目标角色缺少有效骨骼树。');
  }

  const targetSlotIndex = characterSemanticBoneSlotIndex(target);
  const targetAmbiguities = new Set(characterSemanticBoneSlotAmbiguities(target).map((a) => a.slot));
  const targetWorlds = characterBoneWorldRestTransforms(target);
  const refWorlds = buildReferenceWorldTransforms(motion.referenceSkeleton);
  const refBySlot = new Map(motion.referenceSkeleton.map((b) => [b.slot, b] as const));

  const maskSlots = resolveMaskSlotSet(options.bodyMask);
  const mirror = options.mirror === true;
  const rootMotionMode = options.rootMotionMode ?? motion.rootMotion.defaultMode;
  const allowExaggeration = options.allowExaggeration === true;
  const globalAmp = options.amplitudeScale ?? 1;

  // Build or validate per-slot retarget rules
  const sourceSlots = [...new Set(motion.channels.map((c) => c.slot))];
  const explicitBySlot = new Map((options.rules ?? []).map((r) => [r.sourceSlot, r] as const));
  const savedMapping = target.universalMotionMappings?.find((m) => m.universalMotionId === motion.id);
  const savedBySlot = new Map((savedMapping?.rules ?? []).map((r) => [r.sourceSlot, r] as const));

  const rules: UniversalMotionRetargetRule[] = [];
  const usedTargets = new Set<string>();
  const matchedSlots: CharacterSemanticSlot[] = [];
  const skippedSlots: CharacterSemanticSlot[] = [];
  const ambiguousSlots: CharacterSemanticSlot[] = [];
  const warnings: string[] = [];

  for (const sourceSlot of sourceSlots) {
    if (maskSlots && !maskSlots.has(sourceSlot)) {
      skippedSlots.push(sourceSlot);
      continue;
    }
    const explicit = explicitBySlot.get(sourceSlot);
    const saved = savedBySlot.get(sourceSlot);
    const wantedSlot = mirror ? mirrorSemanticSlot(sourceSlot) : sourceSlot;

    let targetBoneId = explicit?.targetBoneId ?? saved?.targetBoneId;
    if (targetBoneId && !targetTree.byId.has(targetBoneId)) targetBoneId = undefined;

    if (!targetBoneId) {
      if (targetAmbiguities.has(wantedSlot)) {
        ambiguousSlots.push(wantedSlot);
        warnings.push(`目标角色有多个骨骼匹配语义「${wantedSlot}」，已跳过等待人工确认。`);
      } else {
        // Fallback: if source is 'hips' and target only has 'root' or 'torso' as root, map cleanly
        const directEntry = targetSlotIndex.get(wantedSlot)
          ?? (wantedSlot === 'hips' ? (targetSlotIndex.get('root') ?? targetSlotIndex.get('torso')) : undefined)
          ?? (wantedSlot === 'torso' ? (targetSlotIndex.get('chest') ?? targetSlotIndex.get('spine')) : undefined);
        if (directEntry && !usedTargets.has(directEntry.boneId)) {
          targetBoneId = directEntry.boneId;
        }
      }
    }

    if (targetBoneId && usedTargets.has(targetBoneId)) {
      targetBoneId = undefined;
    }
    if (targetBoneId) {
      usedTargets.add(targetBoneId);
      matchedSlots.push(sourceSlot);
    } else {
      skippedSlots.push(sourceSlot);
    }

    rules.push({
      sourceSlot,
      ...(targetBoneId ? { targetBoneId } : {}),
      mirror: explicit?.mirror ?? mirror,
      translationScale: explicit?.translationScale ?? saved?.translationScale ?? 1,
      translationScaleMode: explicit?.translationScaleMode ?? saved?.translationScaleMode ?? 'auto-proportion',
      amplitudeScale: explicit?.amplitudeScale ?? saved?.amplitudeScale ?? globalAmp,
    });
  }

  // Convert semantic channels into target Bone tracks in parent-local rest space!
  const boneTracks: CharacterBoneActionTrack[] = [];
  const maskedBoneIds: string[] = [];
  const channelByAddr = new Map(motion.channels.map((c) => [`${c.slot}:${c.property}`, c] as const));

  for (const rule of rules) {
    if (!rule.targetBoneId) continue;
    maskedBoneIds.push(rule.targetBoneId);
    const targetBone = targetTree.byId.get(rule.targetBoneId)!;
    const refBone = refBySlot.get(rule.sourceSlot);
    const refParentWorld = refBone?.parentSlot
      ? (refWorlds.get(refBone.parentSlot) ?? { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 })
      : { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    const targetParentRest = characterBoneParentRestFrame(targetWorlds, targetBone);

    const proportion = rule.translationScaleMode === 'auto-proportion' && refBone?.length && targetBone.length
      ? targetBone.length / refBone.length
      : rule.translationScale;
    const amp = rule.amplitudeScale;
    const isRootSlot = rule.sourceSlot === 'root' || rule.sourceSlot === 'hips';

    const offsetXTrack = channelByAddr.get(`${rule.sourceSlot}:transform.offsetX`);
    const offsetYTrack = channelByAddr.get(`${rule.sourceSlot}:transform.offsetY`);

    // 1. Translation channels converted via `inv(R_targetParentRest) * R_sourceParentRest`
    if ((offsetXTrack || offsetYTrack) && !(isRootSlot && rootMotionMode === 'in-place')) {
      const basis = characterBoneOffsetBasis(refParentWorld, targetParentRest, rule.mirror);
      const times = [...new Set([
        ...(offsetXTrack?.keys ?? []).map((k) => k.timeMs),
        ...(offsetYTrack?.keys ?? []).map((k) => k.timeMs),
      ])].sort((a, b) => a - b);

      const xKeys: AnimationKey[] = [];
      const yKeys: AnimationKey[] = [];
      for (const t of times) {
        const sx = offsetXTrack ? evaluateAnimationTrackAtTime(offsetXTrack, t) * amp : 0;
        const sy = offsetYTrack ? evaluateAnimationTrackAtTime(offsetYTrack, t) * amp : 0;
        const tx = (basis.x.x * sx + basis.y.x * sy) * proportion;
        const ty = (basis.x.y * sx + basis.y.y * sy) * proportion;
        const ease = offsetXTrack?.keys.find((k) => k.timeMs === t)?.interpolationToNext
          ?? offsetYTrack?.keys.find((k) => k.timeMs === t)?.interpolationToNext
          ?? 'ease-in-out';
        xKeys.push({ timeMs: t, value: tx, interpolationToNext: ease });
        yKeys.push({ timeMs: t, value: ty, interpolationToNext: ease });
      }
      if (xKeys.length >= 2 && xKeys.some((k) => Math.abs(k.value) > 1e-6)) {
        boneTracks.push({ boneId: rule.targetBoneId, property: 'transform.offsetX', keys: xKeys });
      }
      if (yKeys.length >= 2 && yKeys.some((k) => Math.abs(k.value) > 1e-6)) {
        boneTracks.push({ boneId: rule.targetBoneId, property: 'transform.offsetY', keys: yKeys });
      }
    }

    // 2. Rotation channel (mirrored -> negated, clamped to target minDeg/maxDeg unless allowExaggeration)
    const rotTrack = channelByAddr.get(`${rule.sourceSlot}:transform.rotationDeg`);
    if (rotTrack) {
      const limited = !allowExaggeration && targetBone.minDeg !== undefined && targetBone.maxDeg !== undefined;
      const minDeg = targetBone.minDeg ?? -Infinity;
      const maxDeg = targetBone.maxDeg ?? Infinity;
      let clamped = false;
      const keys = rotTrack.keys.map((k) => {
        const raw = (rule.mirror ? -k.value : k.value) * amp;
        const val = limited ? Math.min(maxDeg, Math.max(minDeg, raw)) : raw;
        if (val !== raw) clamped = true;
        return { ...k, value: val };
      });
      if (clamped) {
        warnings.push(`骨骼「${targetBone.name ?? targetBone.id}」的旋转已按角色关节限制裁剪（可启用夸张模式解除）。`);
      }
      boneTracks.push({ boneId: rule.targetBoneId, property: 'transform.rotationDeg', keys });
    }

    // 3. Scale channels (unitless)
    for (const prop of ['transform.scaleX', 'transform.scaleY'] as const) {
      const scaleTrack = channelByAddr.get(`${rule.sourceSlot}:${prop}`);
      if (!scaleTrack) continue;
      const keys = scaleTrack.keys.map((k) => {
        const scaled = 1 + (k.value - 1) * amp;
        return {
          ...k,
          value: Math.min(CHARACTER_PART_MAX_SCALE, Math.max(CHARACTER_PART_MIN_SCALE, scaled)),
        };
      });
      boneTracks.push({ boneId: rule.targetBoneId, property: prop, keys });
    }
  }

  return {
    universalMotionId: motion.id,
    universalMotionName: motion.name,
    targetCharacterId: target.id,
    durationMs: motion.durationMs,
    rules,
    matchedSlots,
    skippedSlots,
    ambiguousSlots,
    maskedBoneIds,
    boneTracks,
    warnings,
  };
}

/**
 * Applies a retargeted universal motion to one placed Character Layer in a single
 * atomic Project update (either as an NLA CharacterActionEvent with optional mask/blend,
 * OR baked directly into editable native bone keyframes on `layer.shotMotion`).
 */
export function applyUniversalMotionRetarget(
  project: Project,
  universalMotionId: string,
  options: UniversalMotionApplyOptions,
  createId: () => string = () => crypto.randomUUID(),
): {
  readonly project: Project;
  readonly actionId?: string;
  readonly eventId?: string;
  readonly bakedKeyframeCount?: number;
  readonly plan: UniversalMotionRetargetPlan;
} {
  const shot = project.shots.find((s) => s.id === options.shotId);
  const layer = shot?.layers.find((l) => l.id === options.layerId);
  if (!shot || !layer || layer.source.kind !== 'character') {
    throw new Error('请选择有效的角色图层。');
  }
  if (layer.locked) throw new Error('角色图层已锁定。');
  if (!isValidFrameTime(options.startMs) || options.startMs >= shot.durationMs) {
    throw new Error('动作起始时间必须在镜头范围内的有效帧网格上。');
  }

  const targetCharacterId = layer.source.characterId;
  const target = project.characters.find((c) => c.id === targetCharacterId);
  if (!target || target.mode !== 'adaptive-parts') {
    throw new Error('目标角色必须是分件角色。');
  }

  const plan = planUniversalMotionRetarget(project, universalMotionId, targetCharacterId, options);
  if (plan.boneTracks.length === 0) {
    throw new Error('当前通用动作与目标角色没有可匹配的骨骼通道。');
  }

  // Option A: Bake directly into editable native bone keyframes on `layer.shotMotion` (V5.03 / U05)
  if (options.bakeToKeyframes) {
    const rate = options.playbackRate ?? 1;
    const clip = layer.shotMotion?.adaptiveBasis
      ? layer.shotMotion
      : createCharacterPartAnimationClip(project, shot.id, layer.id);
    const nextTracks = [...clip.tracks];
    let bakedCount = 0;

    for (const bTrack of plan.boneTracks) {
      const targetRef = characterBoneTargetRef(layer.id, bTrack.boneId);
      const bakedKeys: AnimationKey[] = [];
      const seenTimes = new Set<number>();
      for (const k of bTrack.keys) {
        const rawT = options.startMs + Math.round(k.timeMs / rate);
        const frameIdx = Math.round((rawT * TIMELINE_FPS) / 1000);
        const snapped = frameTimeMs(frameIdx);
        if (snapped < 0 || snapped > shot.durationMs || seenTimes.has(snapped)) continue;
        seenTimes.add(snapped);
        bakedKeys.push({ ...k, timeMs: snapped });
        bakedCount += 1;
      }
      if (bakedKeys.length === 0) continue;

      const existingIdx = nextTracks.findIndex(
        (t) =>
          t.target.kind === 'character-bone' &&
          t.target.boneId === bTrack.boneId &&
          t.property === bTrack.property,
      );
      if (existingIdx >= 0) {
        const mergedMap = new Map(nextTracks[existingIdx]!.keys.map((k) => [k.timeMs, k] as const));
        for (const bk of bakedKeys) mergedMap.set(bk.timeMs, bk);
        const merged = [...mergedMap.values()].sort((a, b) => a.timeMs - b.timeMs);
        if (merged[0]!.timeMs !== 0) {
          merged.unshift({
            timeMs: 0,
            value: bTrack.property === 'transform.scaleX' || bTrack.property === 'transform.scaleY' ? 1 : 0,
            interpolationToNext: 'linear',
          });
        }
        nextTracks[existingIdx] = { ...nextTracks[existingIdx]!, keys: merged };
      } else {
        const sorted = [...bakedKeys].sort((a, b) => a.timeMs - b.timeMs);
        if (sorted[0]!.timeMs !== 0) {
          sorted.unshift({
            timeMs: 0,
            value: bTrack.property === 'transform.scaleX' || bTrack.property === 'transform.scaleY' ? 1 : 0,
            interpolationToNext: 'linear',
          });
        }
        nextTracks.push({
          target: targetRef,
          property: bTrack.property,
          keys: sorted,
        });
      }
    }

    const nextProject = ProjectSchema.parse({
      ...project,
      updatedAt: new Date().toISOString(),
      shots: project.shots.map((s) =>
        s.id !== shot.id
          ? s
          : {
              ...s,
              layers: s.layers.map((l) =>
                l.id !== layer.id ? l : { ...l, shotMotion: { ...clip, tracks: nextTracks } },
              ),
            },
      ),
    });
    return { project: nextProject, bakedKeyframeCount: bakedCount, plan };
  }

  // Option B: Save retargeted LayeredCharacterAction on target Character + attach NLA CharacterActionEvent
  const actions = target.actions ?? [];
  const takenNames = new Set(actions.map((a) => a.name.trim().toLocaleLowerCase()));
  const baseName = `${plan.universalMotionName}`.slice(0, 54).trimEnd();
  let actionName = baseName;
  for (let suffix = 2; takenNames.has(actionName.toLocaleLowerCase()); suffix += 1) {
    actionName = `${baseName.slice(0, 48)} (${suffix})`;
  }
  const actionId = createId();
  const action: LayeredCharacterAction = LayeredCharacterActionSchema.parse({
    id: actionId,
    name: actionName,
    kind: 'layered',
    tracks: [],
    boneTracks: plan.boneTracks,
  });

  const savedMapping = CharacterUniversalMotionMappingSchema.parse({
    universalMotionId: plan.universalMotionId,
    generatedActionId: actionId,
    rules: plan.rules,
    rootMotionMode: options.rootMotionMode ?? 'preserve',
    allowExaggeration: options.allowExaggeration === true,
  });
  const existingMappings = target.universalMotionMappings ?? [];
  const nextMappings = existingMappings.some((m) => m.universalMotionId === plan.universalMotionId)
    ? existingMappings.map((m) => (m.universalMotionId === plan.universalMotionId ? savedMapping : m))
    : [...existingMappings, savedMapping];

  const nextTarget = AdaptivePartsCharacterSchema.parse({
    ...target,
    actions: [...actions, action],
    universalMotionMappings: nextMappings,
  });

  const rate = options.playbackRate ?? 1;
  const defaultEndMs = Math.min(shot.durationMs, options.startMs + Math.max(frameTimeMs(1), Math.round(plan.durationMs / rate)));
  const endMs = Math.min(shot.durationMs, Math.max(options.startMs + 1, options.endMs ?? defaultEndMs));
  const eventId = createId();
  const event: CharacterActionEvent = {
    id: eventId,
    layerId: layer.id,
    type: 'character-action',
    actionId,
    name: actionName,
    startMs: options.startMs,
    endMs,
    ...(options.playbackRate !== undefined ? { playbackRate: options.playbackRate } : {}),
    ...(options.loop !== undefined ? { loop: options.loop } : {}),
    ...(options.priority !== undefined ? { priority: options.priority } : {}),
    ...(options.weight !== undefined ? { weight: options.weight } : {}),
    ...(options.blendMode !== undefined ? { blendMode: options.blendMode } : {}),
    ...(options.fadeInMs !== undefined ? { fadeInMs: options.fadeInMs } : {}),
    ...(options.fadeOutMs !== undefined ? { fadeOutMs: options.fadeOutMs } : {}),
    ...(options.bodyMask && plan.maskedBoneIds.length > 0 ? { mask: { boneIds: [...plan.maskedBoneIds] } } : {}),
  };

  // Optional foot ground stabilization via existing CharacterEndEffectorLock (V5.02)
  let nextLayerLocks = layer.endEffectorLocks;
  if (options.stabilizeFeet) {
    const targetSlots = characterSemanticBoneSlotIndex(target);
    const worlds = characterBoneWorldRestTransforms(target);
    const existingLocks = [...(layer.endEffectorLocks ?? [])];
    for (const footSlot of ['foot.L', 'foot.R'] as const) {
      const foot = targetSlots.get(footSlot);
      const rw = foot ? worlds?.get(foot.boneId) : undefined;
      if (!foot || !rw || existingLocks.some((l) => l.boneId === foot.boneId)) continue;
      if (existingLocks.length < 4) {
        existingLocks.push({
          id: createId(),
          boneId: foot.boneId,
          space: 'character',
          target: { x: rw.tx, y: rw.ty },
          weight: 0.7,
          activeRange: { startMs: options.startMs, endMs },
        });
      }
    }
    nextLayerLocks = existingLocks;
  }

  const nextProject = ProjectSchema.parse({
    ...project,
    updatedAt: new Date().toISOString(),
    characters: project.characters.map((c) => (c.id === target.id ? nextTarget : c)),
    shots: project.shots.map((s) =>
      s.id !== shot.id
        ? s
        : {
            ...s,
            layers: s.layers.map((l) =>
              l.id !== layer.id ? l : { ...l, ...(nextLayerLocks ? { endEffectorLocks: nextLayerLocks } : {}) },
            ),
            timelineEvents: [...s.timelineEvents, event],
          },
    ),
  });

  return { project: nextProject, actionId, eventId, plan };
}

/**
 * Batch retargets one universal motion across multiple Characters independently,
 * retaining every succeeded target if any individual character fails (V5.04 / Q88).
 */
export function batchRetargetUniversalMotion(
  project: Project,
  universalMotionId: string,
  targets: readonly UniversalMotionBatchTarget[],
  createId: () => string = () => crypto.randomUUID(),
): { readonly project: Project; readonly results: readonly UniversalMotionBatchItemResult[] } {
  let workingProject = project;
  const results: UniversalMotionBatchItemResult[] = [];

  for (const target of targets) {
    try {
      if (target.shotId && target.layerId) {
        const applied = applyUniversalMotionRetarget(
          workingProject,
          universalMotionId,
          {
            ...target.options,
            shotId: target.shotId,
            layerId: target.layerId,
            startMs: target.startMs ?? 0,
          },
          createId,
        );
        workingProject = applied.project;
        results.push({
          characterId: target.characterId,
          status: 'completed',
          ...(applied.actionId ? { actionId: applied.actionId } : {}),
          ...(applied.eventId ? { eventId: applied.eventId } : {}),
          matchedSlotCount: applied.plan.matchedSlots.length,
          warnings: applied.plan.warnings,
        });
      } else {
        // Save retargeted action onto target Character definition directly (without placing on a Shot)
        const plan = planUniversalMotionRetarget(
          workingProject,
          universalMotionId,
          target.characterId,
          target.options,
        );
        if (plan.boneTracks.length === 0) {
          throw new Error('没有可匹配的骨骼通道。');
        }
        const char = workingProject.characters.find((c) => c.id === target.characterId) as AdaptivePartsCharacter;
        const actions = char.actions ?? [];
        const takenNames = new Set(actions.map((a) => a.name.trim().toLocaleLowerCase()));
        let actionName = plan.universalMotionName.slice(0, 54).trimEnd();
        for (let suffix = 2; takenNames.has(actionName.toLocaleLowerCase()); suffix += 1) {
          actionName = `${plan.universalMotionName.slice(0, 48)} (${suffix})`;
        }
        const actionId = createId();
        const action = LayeredCharacterActionSchema.parse({
          id: actionId,
          name: actionName,
          kind: 'layered',
          tracks: [],
          boneTracks: plan.boneTracks,
        });
        workingProject = ProjectSchema.parse({
          ...workingProject,
          updatedAt: new Date().toISOString(),
          characters: workingProject.characters.map((c) =>
            c.id !== char.id ? c : { ...char, actions: [...actions, action] },
          ),
        });
        results.push({
          characterId: target.characterId,
          status: 'completed',
          actionId,
          matchedSlotCount: plan.matchedSlots.length,
          warnings: plan.warnings,
        });
      }
    } catch (error) {
      results.push({
        characterId: target.characterId,
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { project: workingProject, results };
}

/** Deletes a project-owned universal motion asset safely (built-ins remain available). */
export function deleteUniversalMotion(project: Project, universalMotionId: string): Project {
  const existing = project.universalMotions ?? [];
  const next = existing.filter((m) => m.id !== universalMotionId);
  if (next.length === existing.length) return project;
  return ProjectSchema.parse({
    ...project,
    updatedAt: new Date().toISOString(),
    universalMotions: next.length > 0 ? next : undefined,
  });
}
