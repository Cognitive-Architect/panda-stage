import {
  multiplyAffineMatrices,
  type AffineMatrix2D,
} from '../../shared/affine-matrix';
import {
  characterBoneOffsetBasis,
  characterBoneParentRestFrame,
  characterBoneRestLocalMatrix,
  characterBoneTargetRef,
  characterBoneTrackParentFrame,
  characterBoneWorldRestTransforms,
  evaluateCharacterBonePose,
  resolveCharacterBoneTree,
} from '../character-bone-pose';
import {
  mixCharacterActionSegments,
  resolveActionEventEffectiveWeight,
} from '../character-action-mix';
import { resolveCharacterActionSourceSample } from '../character-action-source-time';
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
  type CharacterBone,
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
  readonly rootMotionMode: 'preserve' | 'in-place';
  readonly rules: readonly UniversalMotionRetargetRule[];
  readonly matchedSlots: readonly CharacterSemanticSlot[];
  readonly skippedSlots: readonly CharacterSemanticSlot[];
  readonly ambiguousSlots: readonly CharacterSemanticSlot[];
  readonly maskedBoneIds: readonly string[];
  readonly boneTracks: readonly CharacterBoneActionTrack[];
  readonly translationBakeSlots: readonly CharacterSemanticSlot[];
  readonly translationBakeChannels: readonly { boneId: string; property: 'transform.offsetX' | 'transform.offsetY' }[];
  readonly warnings: readonly string[];
}

export interface UniversalMotionApplyOptions extends UniversalMotionRetargetOptions {
  /** A placement multiplier, never written into the reusable Bone tracks. */
  readonly eventAmplitudeScale?: number;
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
    const offsets = new Set(['transform.offsetX', 'transform.offsetY']);
    const projectedBones = new Set(action.boneTracks.filter(track => track.offsetBasis).map(track => track.boneId));
    const captureTracks = action.boneTracks.filter(track => !projectedBones.has(track.boneId) || !offsets.has(track.property));
    for (const boneId of projectedBones) {
      const targetBone = boneById.get(boneId);
      if (!targetBone) continue;
      const tracks = action.boneTracks.filter(track => track.boneId === boneId && offsets.has(track.property));
      const identity = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
      const mapped = retargetCharacterBoneChannels({ targetBone, mirror: false, proportion: 1, preserveNeutralOffsets: true,
        refParentWorld: characterBoneTrackParentFrame(identity, tracks.find(track => track.offsetBasis)?.offsetBasis),
        targetParentRest: identity, channels: new Map(tracks.map(track => [track.property, track])) });
      if (mapped.mixedTranslationProperties.length) throw new Error('此动作的位移轴使用不同缓动，请先在镜头中烘焙再捕获通用动作。');
      captureTracks.push(...mapped.boneTracks);
    }
    for (const track of captureTracks) {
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

export function universalMotionTranslationScale(
  rule: Pick<UniversalMotionRetargetRule, 'translationScale' | 'translationScaleMode'>,
  referenceLength: number | undefined,
  targetLength: number | undefined,
): number {
  return rule.translationScaleMode === 'auto-proportion' && referenceLength && targetLength
    ? targetLength / referenceLength : rule.translationScale;
}

/** Shared parent-rest-space remapping, used for both reusable motions and native character actions. */
export function retargetCharacterBoneChannels(input: {
  channels: ReadonlyMap<TransformAnimationProperty, Pick<UniversalMotionChannel, 'keys'>>;
  targetBone: CharacterBone;
  refParentWorld: AffineMatrix2D;
  targetParentRest: AffineMatrix2D;
  mirror: boolean;
  proportion: number;
  amp?: number;
  stripTranslation?: boolean;
  preserveNeutralOffsets?: boolean;
  allowExaggeration?: boolean;
  translationSamples?: readonly number[];
}) {
  const { channels, targetBone, refParentWorld, targetParentRest, mirror, proportion,
    amp = 1, stripTranslation, preserveNeutralOffsets, allowExaggeration, translationSamples = [] } = input;
  const boneTracks: CharacterBoneActionTrack[] = [];
  const mixedTranslationProperties: Array<'transform.offsetX' | 'transform.offsetY'> = [];
  const warnings: string[] = [];
  const offsetXTrack = channels.get('transform.offsetX');
  const offsetYTrack = channels.get('transform.offsetY');

  // 1. Translation channels converted via `inv(R_targetParentRest) * R_sourceParentRest`
  if ((offsetXTrack || offsetYTrack) && !stripTranslation) {
    const basis = characterBoneOffsetBasis(refParentWorld, targetParentRest, mirror);
    let requiresMixedAxisBake = false;
    for (const [property, x, y] of [
      ['transform.offsetX', basis.x.x, basis.y.x],
      ['transform.offsetY', basis.x.y, basis.y.y],
    ] as const) {
      const terms = [
        { channel: offsetXTrack, factor: x * amp * proportion },
        { channel: offsetYTrack, factor: y * amp * proportion },
      ].filter((term): term is { channel: Pick<UniversalMotionChannel, 'keys'>; factor: number } =>
        term.channel !== undefined && Math.abs(term.factor) > 1e-9);
      const direct = terms[0];
      if (!direct) continue;
      const other = terms[1];
      const shareEase = !other || (direct.channel.keys.length === other.channel.keys.length &&
        direct.channel.keys.every((key, i) => {
          const next = other.channel.keys[i]!;
          return key.timeMs === next.timeMs &&
            key.interpolationToNext === next.interpolationToNext &&
            JSON.stringify(key.curveToNext) === JSON.stringify(next.curveToNext);
        }));
      let keys: AnimationKey[];
      if (shareEase) {
        keys = direct.channel.keys.map((key, i) => ({
          ...key, value: key.value * direct.factor + (other ? other.channel.keys[i]!.value * other.factor : 0),
        }));
      } else {
        requiresMixedAxisBake = true;
        mixedTranslationProperties.push(property);
        const authoredTimes = terms.flatMap(({ channel }) => channel.keys.map(key => key.timeMs));
        const sourceEnd = Math.max(...authoredTimes);
        // On explicit bake, include the mapped source samples for the chosen Shot interval.
        const times = [...new Set([...authoredTimes, ...translationSamples.filter(time => time <= sourceEnd)])]
          .sort((a, b) => a - b);
        keys = times.map(timeMs => ({
          timeMs, value: terms.reduce((sum, { channel, factor }) =>
            sum + evaluateAnimationTrackAtTime(channel, timeMs) * factor, 0),
          interpolationToNext: translationSamples.length ? 'linear' :
            direct.channel.keys.find(key => key.timeMs === timeMs)?.interpolationToNext ?? 'linear',
        }));
      }
      if (keys.length >= 2 && (preserveNeutralOffsets || keys.some(key => Math.abs(key.value) > 1e-6))) {
        boneTracks.push({ boneId: targetBone.id, property, keys });
      }
    }
    if (requiresMixedAxisBake) {
      warnings.push(translationSamples.length
        ? `「${targetBone.name ?? targetBone.id}」的混合位移轴已逐帧采样。`
        : `「${targetBone.name ?? targetBone.id}」的位移轴换算后混合了不同缓动；可将所选区间逐帧烘焙。`);
    }
  }

  // 2. Rotation channel (mirrored -> negated, clamped to target minDeg/maxDeg unless allowExaggeration)
  const rotTrack = channels.get('transform.rotationDeg');
  if (rotTrack) {
    const limited = !allowExaggeration && targetBone.minDeg !== undefined && targetBone.maxDeg !== undefined;
    const minDeg = targetBone.minDeg ?? -Infinity;
    const maxDeg = targetBone.maxDeg ?? Infinity;
    let clamped = false;
    const keys = rotTrack.keys.map((k) => {
      const raw = (mirror ? -k.value : k.value) * amp;
      const val = limited ? Math.min(maxDeg, Math.max(minDeg, raw)) : raw;
      if (val !== raw) clamped = true;
      return { ...k, value: val };
    });
    if (clamped) {
      warnings.push(`骨骼「${targetBone.name ?? targetBone.id}」的旋转已按角色关节限制裁剪（可启用夸张模式解除）。`);
    }
    boneTracks.push({ boneId: targetBone.id, property: 'transform.rotationDeg', keys });
  }

  // 3. Scale channels (unitless)
  for (const prop of ['transform.scaleX', 'transform.scaleY'] as const) {
    const scaleTrack = channels.get(prop);
    if (!scaleTrack) continue;
    const keys = scaleTrack.keys.map((k) => {
      const scaled = 1 + (k.value - 1) * amp;
      return {
        ...k,
        value: Math.min(CHARACTER_PART_MAX_SCALE, Math.max(CHARACTER_PART_MIN_SCALE, scaled)),
      };
    });
    boneTracks.push({ boneId: targetBone.id, property: prop, keys });
  }
  return { boneTracks, mixedTranslationProperties, warnings };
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
  translationSamples: readonly number[] = [],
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
    const ruleMirror = explicit?.mirror ?? mirror;

    let targetBoneId: string | undefined;
    if (explicit) {
      // Explicit rule for this call: honor targetBoneId directly (undefined = explicit user skip!)
      targetBoneId = explicit.targetBoneId;
    } else if (!ruleMirror && saved?.targetBoneId) {
      // Non-mirrored pass: reuse saved mapping directly
      targetBoneId = saved.targetBoneId;
    } else if (ruleMirror && saved?.targetBoneId && targetTree.byId.has(saved.targetBoneId)) {
      // R007: Saved mapping + mirror pass: mirror the saved target bone's semantic slot
      // onto the opposite-side bone (e.g. upperArm.L -> upperArm.R) instead of applying
      // mirrored motion onto the original un-mirrored side!
      const savedBone = targetTree.byId.get(saved.targetBoneId)!;
      const savedSlot = savedBone.semanticSlot ?? resolveCharacterSemanticBoneSlots(target).get(savedBone.id)?.slot;
      if (savedSlot) {
        const mirroredOfSaved = mirrorSemanticSlot(savedSlot);
        if (mirroredOfSaved !== savedSlot) {
          targetBoneId = targetSlotIndex.get(mirroredOfSaved)?.boneId;
        } else {
          // Symmetric center bone (head/torso/hips): keep same bone with mirrored channels
          targetBoneId = saved.targetBoneId;
        }
      }
    }

    if (targetBoneId && !targetTree.byId.has(targetBoneId)) targetBoneId = undefined;

    if (!targetBoneId && !explicit) {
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
      mirror: ruleMirror,
      translationScale: explicit?.translationScale ?? saved?.translationScale ?? 1,
      translationScaleMode: explicit?.translationScaleMode ?? saved?.translationScaleMode ?? 'auto-proportion',
      amplitudeScale: explicit?.amplitudeScale ?? saved?.amplitudeScale ?? globalAmp,
    });
  }

  // Convert semantic channels into target Bone tracks in parent-local rest space!
  const boneTracks: CharacterBoneActionTrack[] = [];
  const maskedBoneIds: string[] = [];
  const translationBakeSlots: CharacterSemanticSlot[] = [];
  const translationBakeChannels: Array<{ boneId: string; property: 'transform.offsetX' | 'transform.offsetY' }> = [];
  const channelsBySlot = new Map<CharacterSemanticSlot, Map<TransformAnimationProperty, UniversalMotionChannel>>();
  for (const channel of motion.channels) {
    const bucket = channelsBySlot.get(channel.slot) ?? new Map();
    bucket.set(channel.property, channel);
    channelsBySlot.set(channel.slot, bucket);
  }

  for (const rule of rules) {
    if (!rule.targetBoneId) continue;
    maskedBoneIds.push(rule.targetBoneId);
    const targetBone = targetTree.byId.get(rule.targetBoneId)!;
    const refBone = refBySlot.get(rule.sourceSlot);
    const refParentWorld = refBone?.parentSlot
      ? (refWorlds.get(refBone.parentSlot) ?? { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 })
      : { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    const targetParentRest = characterBoneParentRestFrame(targetWorlds, targetBone);

    const proportion = universalMotionTranslationScale(rule, refBone?.length, targetBone.length);
    const isRootSlot = rule.sourceSlot === 'root' || rule.sourceSlot === 'hips';
    const mapped = retargetCharacterBoneChannels({
      channels: channelsBySlot.get(rule.sourceSlot) ?? new Map(),
      targetBone, refParentWorld, targetParentRest, mirror: rule.mirror, proportion,
      amp: rule.amplitudeScale, stripTranslation: isRootSlot && rootMotionMode === 'in-place',
      allowExaggeration, translationSamples,
    });
    boneTracks.push(...mapped.boneTracks);
    warnings.push(...mapped.warnings);
    if (mapped.mixedTranslationProperties.length) {
      translationBakeSlots.push(rule.sourceSlot);
      for (const property of mapped.mixedTranslationProperties) {
        translationBakeChannels.push({ boneId: targetBone.id, property });
      }
    }
  }

  return {
    universalMotionId: motion.id,
    universalMotionName: motion.name,
    targetCharacterId: target.id,
    durationMs: motion.durationMs,
    rootMotionMode,
    rules,
    matchedSlots,
    skippedSlots,
    ambiguousSlots,
    maskedBoneIds,
    boneTracks,
    translationBakeSlots,
    translationBakeChannels,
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

  // Option A (R008): Bounded range keyframe baking strictly inside [startMs, effectiveEndMs]
  // respecting endMs, loop, playbackRate, weight/fadeIn/fadeOut, blendMode, and preserving
  // pre-existing animation outside the range via exact pre/post boundary anchor keys!
  if (options.bakeToKeyframes) {
    const rate = options.playbackRate ?? 1;
    const defaultEndMs = Math.min(shot.durationMs, options.startMs + Math.max(frameTimeMs(1), Math.round(plan.durationMs / rate)));
    const effectiveEndMs = Math.min(shot.durationMs, Math.max(options.startMs, options.endMs ?? defaultEndMs));
    const clip = layer.shotMotion?.adaptiveBasis
      ? layer.shotMotion
      : createCharacterPartAnimationClip(project, shot.id, layer.id);
    const nextTracks = [...clip.tracks];
    let bakedCount = 0;

    let tempAction: LayeredCharacterAction = {
      id: createId(),
      name: plan.universalMotionName,
      kind: 'layered',
      tracks: [],
      boneTracks: [...plan.boneTracks],
    };
    const tempEvent: CharacterActionEvent = {
      id: createId(),
      layerId: layer.id,
      type: 'character-action',
      actionId: tempAction.id,
      name: tempAction.name,
      startMs: options.startMs,
      endMs: Math.max(options.startMs + 1, effectiveEndMs),
      playbackRate: rate,
      loop: options.loop === true,
      priority: options.priority ?? 0,
      weight: options.weight ?? 1,
      blendMode: options.blendMode ?? 'override',
      ...(options.fadeInMs !== undefined ? { fadeInMs: options.fadeInMs } : {}),
      ...(options.fadeOutMs !== undefined ? { fadeOutMs: options.fadeOutMs } : {}),
      ...(options.bodyMask && plan.maskedBoneIds.length > 0 ? { mask: { boneIds: [...plan.maskedBoneIds] } } : {}),
    };

    // Collect valid frame-grid sample times strictly inside [startMs, effectiveEndMs]
    const startFrameIdx = Math.ceil((options.startMs * TIMELINE_FPS) / 1000);
    const endFrameIdx = Math.floor((effectiveEndMs * TIMELINE_FPS) / 1000);
    const sampleTimes: number[] = [];
    for (let f = startFrameIdx; f <= endFrameIdx; f += 1) {
      const t = frameTimeMs(f);
      if (t >= options.startMs && t <= effectiveEndMs && t <= shot.durationMs) {
        sampleTimes.push(t);
      }
    }
    if (sampleTimes.length === 0) sampleTimes.push(options.startMs);
    if (plan.translationBakeSlots.length) {
      const translationSamples = [...new Set(sampleTimes.map(t =>
        resolveCharacterActionSourceSample(tempEvent, tempAction, t)?.continuousSourceTimeMs ?? Math.max(0, t - options.startMs)))];
      const sampledPlan = planUniversalMotionRetarget(project, universalMotionId, targetCharacterId, options, translationSamples);
      tempAction = { ...tempAction, boneTracks: [...sampledPlan.boneTracks] };
    }

    // Sample mixed bone values across the exact bounded range
    const sampledByTrack = new Map<string, { boneId: string; property: TransformAnimationProperty; keys: AnimationKey[] }>();
    for (const bTrack of tempAction.boneTracks ?? []) {
      sampledByTrack.set(`${bTrack.boneId}:${bTrack.property}`, {
        boneId: bTrack.boneId,
        property: bTrack.property,
        keys: [],
      });
    }

    for (const t of sampleTimes) {
      const sample = resolveCharacterActionSourceSample(tempEvent, tempAction, t);
      const localTimeMs = sample ? sample.continuousSourceTimeMs : Math.max(0, t - options.startMs);
      const effectiveWeight = resolveActionEventEffectiveWeight(tempEvent, t);
      const baseAtT = clip.tracks
        .filter((tr) => tr.target.kind === 'character-bone')
        .map((tr) => ({
          target: tr.target,
          property: tr.property,
          value: evaluateAnimationTrackAtTime(tr, t),
        }));
      const mixed = mixCharacterActionSegments({
        layerId: layer.id,
        character: target,
        segments: effectiveWeight > 0
          ? [{
              eventId: tempEvent.id,
              eventStartMs: tempEvent.startMs,
              priority: tempEvent.priority ?? 0,
              weight: effectiveWeight,
              blendMode: tempEvent.blendMode ?? 'override',
              ...(tempEvent.mask ? { mask: tempEvent.mask } : {}),
              action: tempAction,
              localTimeMs,
            }]
          : [],
        baseValues: baseAtT,
      });

      const valMap = new Map<string, number>();
      for (const v of mixed.values) {
        if (v.target.kind === 'character-bone') {
          valMap.set(`${v.target.boneId}:${v.property}`, v.value);
        }
      }

      for (const [keyAddr, bucket] of sampledByTrack.entries()) {
        const val = valMap.get(keyAddr);
        if (val === undefined) continue;
        bucket.keys.push({
          timeMs: t,
          value: Math.round(val * 1000) / 1000,
          interpolationToNext: 'linear',
        });
      }
    }

    const preAnchorTime = startFrameIdx > 0 ? frameTimeMs(startFrameIdx - 1) : null;
    const postAnchorTime = frameTimeMs(endFrameIdx + 1) <= shot.durationMs ? frameTimeMs(endFrameIdx + 1) : null;

    for (const { boneId, property, keys: rawRangeKeys } of sampledByTrack.values()) {
      if (rawRangeKeys.length === 0) continue;
      // Deduplicate collinear/redundant middle keys while always keeping first & last key of range
      const rangeKeys: AnimationKey[] = [];
      for (let i = 0; i < rawRangeKeys.length; i += 1) {
        const cur = rawRangeKeys[i]!;
        if (i === 0 || i === rawRangeKeys.length - 1) {
          rangeKeys.push(cur);
          continue;
        }
        const prev = rangeKeys[rangeKeys.length - 1]!;
        const next = rawRangeKeys[i + 1]!;
        const ratio = (cur.timeMs - prev.timeMs) / Math.max(1, next.timeMs - prev.timeMs);
        const interp = prev.value + (next.value - prev.value) * ratio;
        if (Math.abs(cur.value - interp) > 0.05) {
          rangeKeys.push(cur);
        }
      }
      bakedCount += rangeKeys.length;

      const neutral = property === 'transform.scaleX' || property === 'transform.scaleY' ? 1 : 0;
      const targetRef = characterBoneTargetRef(layer.id, boneId);
      const existingIdx = nextTracks.findIndex(
        (tr) =>
          tr.target.kind === 'character-bone' &&
          tr.target.boneId === boneId &&
          tr.property === property,
      );

      if (existingIdx >= 0) {
        const existingTrack = nextTracks[existingIdx]!;
        const preVal = preAnchorTime !== null ? evaluateAnimationTrackAtTime(existingTrack, preAnchorTime) : null;
        const postVal = postAnchorTime !== null ? evaluateAnimationTrackAtTime(existingTrack, postAnchorTime) : null;

        // R018: Preserve exact evaluated curve OUTSIDE [startMs, effectiveEndMs], even when a
        // non-linear easing / cubic-bezier segment straddles the start or end bake boundary!
        const mergedMap = new Map<number, AnimationKey>();
        for (const k of existingTrack.keys) {
          if (k.timeMs < options.startMs || k.timeMs > effectiveEndMs) {
            mergedMap.set(k.timeMs, k);
          }
        }

        const sampleOutsideNonlinearSpan = (spanStartMs: number, spanEndMs: number, includeEndKey: boolean): void => {
          if (spanEndMs <= spanStartMs) return;
          const fStart = Math.ceil((spanStartMs * TIMELINE_FPS) / 1000);
          const fEnd = Math.floor((spanEndMs * TIMELINE_FPS) / 1000);
          const times = new Set<number>([spanStartMs]);
          if (includeEndKey) times.add(spanEndMs);
          for (let f = fStart; f <= fEnd; f += 1) {
            const t = frameTimeMs(f);
            if (t >= spanStartMs && t <= spanEndMs && (includeEndKey || t < spanEndMs)) {
              times.add(t);
            }
          }
          const orderedTimes = [...times].sort((a, b) => a - b);
          const rawSamples = orderedTimes.map((t) => ({
            timeMs: t,
            value: evaluateAnimationTrackAtTime(existingTrack, t),
          }));
          // Adaptive thinning (epsilon = 0.02) preserves exact non-linear curve evaluation
          // across every frame while emitting minimal native AnimationKeys.
          const kept: { timeMs: number; value: number }[] = [];
          for (let i = 0; i < rawSamples.length; i += 1) {
            const cur = rawSamples[i]!;
            if (i === 0 || i === rawSamples.length - 1) {
              kept.push(cur);
              continue;
            }
            const prev = kept[kept.length - 1]!;
            const next = rawSamples[i + 1]!;
            const ratio = (cur.timeMs - prev.timeMs) / Math.max(1, next.timeMs - prev.timeMs);
            const interp = prev.value + (next.value - prev.value) * ratio;
            if (Math.abs(cur.value - interp) > 0.02) {
              kept.push(cur);
            }
          }
          for (const pt of kept) {
            mergedMap.set(pt.timeMs, {
              timeMs: pt.timeMs,
              value: pt.value,
              interpolationToNext: 'linear',
            });
          }
        };

        // Check left straddling segment: last key strictly before options.startMs and the key right after it
        let leftSegIdx = -1;
        for (let i = 0; i < existingTrack.keys.length; i += 1) {
          if (existingTrack.keys[i]!.timeMs < options.startMs) leftSegIdx = i;
        }
        const leftKey = leftSegIdx >= 0 ? existingTrack.keys[leftSegIdx] : undefined;
        const leftNextKey = leftSegIdx >= 0 ? existingTrack.keys[leftSegIdx + 1] : undefined;
        const leftStraddles = Boolean(leftKey && leftNextKey && leftNextKey.timeMs >= options.startMs);
        const leftIsNonLinear = Boolean(
          leftStraddles &&
          leftKey &&
          ((leftKey.interpolationToNext !== 'linear' && leftKey.interpolationToNext !== 'step') || leftKey.curveToNext),
        );

        if (preAnchorTime !== null && preVal !== null) {
          if (leftIsNonLinear && leftKey && preAnchorTime > leftKey.timeMs) {
            sampleOutsideNonlinearSpan(leftKey.timeMs, preAnchorTime, true);
          } else if (!mergedMap.has(preAnchorTime)) {
            mergedMap.set(preAnchorTime, {
              timeMs: preAnchorTime,
              value: preVal,
              interpolationToNext: leftStraddles && leftKey?.interpolationToNext === 'step' ? 'step' : 'linear',
            });
          }
        }

        // Check right straddling segment: last key <= effectiveEndMs and first key > effectiveEndMs
        let rightNextIdx = -1;
        for (let i = 0; i < existingTrack.keys.length; i += 1) {
          if (existingTrack.keys[i]!.timeMs > effectiveEndMs) {
            rightNextIdx = i;
            break;
          }
        }
        const rightPrevKey = rightNextIdx > 0 ? existingTrack.keys[rightNextIdx - 1] : undefined;
        const rightNextKey = rightNextIdx >= 0 ? existingTrack.keys[rightNextIdx] : undefined;
        const rightStraddles = Boolean(rightPrevKey && rightNextKey && rightPrevKey.timeMs <= effectiveEndMs);
        const rightIsNonLinear = Boolean(
          rightStraddles &&
          rightPrevKey &&
          ((rightPrevKey.interpolationToNext !== 'linear' && rightPrevKey.interpolationToNext !== 'step') || rightPrevKey.curveToNext),
        );

        if (postAnchorTime !== null && postVal !== null) {
          if (rightIsNonLinear && rightNextKey && rightNextKey.timeMs > postAnchorTime) {
            // Preserve exact non-linear tail from postAnchorTime up to rightNextKey (keeping rightNextKey untouched!)
            sampleOutsideNonlinearSpan(postAnchorTime, rightNextKey.timeMs, false);
          } else if (!mergedMap.has(postAnchorTime)) {
            mergedMap.set(postAnchorTime, {
              timeMs: postAnchorTime,
              value: postVal,
              interpolationToNext: rightStraddles && rightPrevKey?.interpolationToNext === 'step' ? 'step' : 'linear',
            });
          }
        }

        for (const rk of rangeKeys) {
          mergedMap.set(rk.timeMs, rk);
        }
        const merged = [...mergedMap.values()].sort((a, b) => a.timeMs - b.timeMs);
        if (merged[0]!.timeMs !== 0) {
          merged.unshift({ timeMs: 0, value: neutral, interpolationToNext: 'linear' });
        }
        nextTracks[existingIdx] = { ...existingTrack, keys: merged };
      } else {
        const mergedMap = new Map<number, AnimationKey>();
        if (preAnchorTime !== null) {
          mergedMap.set(preAnchorTime, { timeMs: preAnchorTime, value: neutral, interpolationToNext: 'linear' });
        }
        for (const rk of rangeKeys) mergedMap.set(rk.timeMs, rk);
        if (postAnchorTime !== null) {
          mergedMap.set(postAnchorTime, { timeMs: postAnchorTime, value: neutral, interpolationToNext: 'linear' });
        }
        const sorted = [...mergedMap.values()].sort((a, b) => a.timeMs - b.timeMs);
        if (sorted[0]!.timeMs !== 0) {
          sorted.unshift({ timeMs: 0, value: neutral, interpolationToNext: 'linear' });
        }
        nextTracks.push({ target: targetRef, property, keys: sorted });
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

  // Keep the provenance of each generated action. The canonical mapping is
  // still a single non-mirrored preference per universal motion.
  const existingMappings = target.universalMotionMappings ?? [];
  const savedMapping = CharacterUniversalMotionMappingSchema.parse({
    universalMotionId: plan.universalMotionId,
    generatedActionId: actionId,
    rules: plan.rules,
    rootMotionMode: plan.rootMotionMode,
    allowExaggeration: options.allowExaggeration === true,
  });
  const nextMappings = options.mirror ? existingMappings :
    [...existingMappings.filter(row => row.universalMotionId !== plan.universalMotionId), savedMapping];
  const livingActions = new Set(actions.map(row => row.id));
  const actionSources = new Map([...existingMappings, ...target.universalMotionActionSources ?? []]
    .filter(row => livingActions.has(row.generatedActionId)).map(row => [row.generatedActionId, row]));
  actionSources.set(actionId, savedMapping);
  const nextTarget = AdaptivePartsCharacterSchema.parse({
    ...target,
    actions: [...actions, action],
    universalMotionActionSources: [...actionSources.values()],
    ...(nextMappings.length > 0 ? { universalMotionMappings: nextMappings } : {}),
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
    ...(options.eventAmplitudeScale !== undefined ? { amplitudeScale: options.eventAmplitudeScale } : {}),
    ...(options.blendMode !== undefined ? { blendMode: options.blendMode } : {}),
    ...(options.fadeInMs !== undefined ? { fadeInMs: options.fadeInMs } : {}),
    ...(options.fadeOutMs !== undefined ? { fadeOutMs: options.fadeOutMs } : {}),
    ...(options.bodyMask && plan.maskedBoneIds.length > 0 ? { mask: { boneIds: [...plan.maskedBoneIds] } } : {}),
  };

  // R008: Contact-phase foot ground stabilization via actual evaluated FK foot trajectories.
  // Locks a foot ONLY during genuine stance/contact intervals (near ground floor & low horizontal
  // velocity), never during airborne jump apex or mid-air swing phases!
  let nextLayerLocks = layer.endEffectorLocks;
  const runtimeWarnings = [...plan.warnings];
  if (options.stabilizeFeet) {
    const targetSlots = characterSemanticBoneSlotIndex(target);
    const restWorlds = characterBoneWorldRestTransforms(target);
    const existingLocks = [...(layer.endEffectorLocks ?? [])];
    const hipsEntry = targetSlots.get('hips') ?? targetSlots.get('root');
    const restHipsY = hipsEntry ? restWorlds?.get(hipsEntry.boneId)?.ty : undefined;

    // Sample actual FK foot positions across [startMs, endMs]
    const startF = Math.ceil((options.startMs * TIMELINE_FPS) / 1000);
    const endF = Math.floor((endMs * TIMELINE_FPS) / 1000);
    const sampleGrid: number[] = [];
    for (let f = startF; f <= endF; f += 1) {
      const t = frameTimeMs(f);
      if (t >= options.startMs && t <= endMs) sampleGrid.push(t);
    }

    let createdStanceLocks = 0;
    for (const footSlot of ['foot.L', 'foot.R'] as const) {
      const foot = targetSlots.get(footSlot);
      if (!foot || existingLocks.some((l) => l.boneId === foot.boneId)) continue;
      const footRest = restWorlds?.get(foot.boneId);
      if (!footRest || sampleGrid.length < 3) continue;

      const traj: { t: number; x: number; y: number; hipsLift: number }[] = [];
      let maxY = Number.NEGATIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      for (const t of sampleGrid) {
        const sample = resolveCharacterActionSourceSample(event, action, t);
        const localT = sample ? sample.continuousSourceTimeMs : Math.max(0, t - options.startMs);
        const boneVals = action.boneTracks!.map((bt) => ({
          target: characterBoneTargetRef(layer.id, bt.boneId),
          property: bt.property,
          value: evaluateAnimationTrackAtTime(bt, localT),
        }));
        const poses = evaluateCharacterBonePose({ character: target, values: boneVals, layerId: layer.id });
        const footPose = poses.get(foot.boneId);
        if (!footPose) continue;
        const hipsY = hipsEntry ? poses.get(hipsEntry.boneId)?.world.ty : undefined;
        const hipsLift = restHipsY !== undefined && hipsY !== undefined ? restHipsY - hipsY : 0;
        const fx = footPose.world.tx;
        const fy = footPose.world.ty;
        if (fy > maxY) maxY = fy;
        if (fy < minY) minY = fy;
        traj.push({ t, x: fx, y: fy, hipsLift });
      }
      if (traj.length < 3) continue;

      // Ground contact threshold: within 6px or 15% of foot vertical travel from lowest contact Y,
      // AND not airborne (hipsLift < 18px) AND low horizontal swing speed.
      const groundBand = Math.max(6, (maxY - minY) * 0.15);
      const stanceFlags = traj.map((pt, i) => {
        if (pt.hipsLift > 18) return false; // airborne jump apex
        if (maxY - pt.y > groundBand) return false; // lifted foot
        const prev = traj[Math.max(0, i - 1)]!;
        const next = traj[Math.min(traj.length - 1, i + 1)]!;
        const dt = Math.max(1, next.t - prev.t) / 1000;
        const speedX = Math.abs(next.x - prev.x) / dt;
        return speedX <= 140; // planted or slow stance contact, not fast swing
      });

      // Pick the longest genuine contiguous stance phase (>= 2 frames) for this foot
      let bestStart = -1;
      let bestEnd = -1;
      let curStart = -1;
      for (let i = 0; i <= stanceFlags.length; i += 1) {
        if (i < stanceFlags.length && stanceFlags[i]) {
          if (curStart < 0) curStart = i;
        } else if (curStart >= 0) {
          const curEnd = i - 1;
          if (curEnd - curStart >= 1 && (bestStart < 0 || curEnd - curStart > bestEnd - bestStart)) {
            bestStart = curStart;
            bestEnd = curEnd;
          }
          curStart = -1;
        }
      }

      if (bestStart >= 0 && bestEnd > bestStart && existingLocks.length < 4) {
        // Target = actual foot contact world position (median/average of stance phase)
        let sumX = 0;
        let sumY = 0;
        const count = bestEnd - bestStart + 1;
        for (let i = bestStart; i <= bestEnd; i += 1) {
          sumX += traj[i]!.x;
          sumY += traj[i]!.y;
        }
        existingLocks.push({
          id: createId(),
          boneId: foot.boneId,
          space: 'character',
          target: { x: sumX / count, y: sumY / count },
          weight: 0.75,
          activeRange: { startMs: traj[bestStart]!.t, endMs: traj[bestEnd]!.t },
        });
        createdStanceLocks += 1;
      }
    }
    if (createdStanceLocks === 0) {
      runtimeWarnings.push('当前动作未检测到稳定落脚支撑阶段（如腾空/上身动作），已跳过自动锁脚。');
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

  return { project: nextProject, actionId, eventId, plan: { ...plan, warnings: runtimeWarnings } };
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
