import { multiplyAffineMatrices, invertAffineMatrix, type AffineMatrix2D } from '../../shared/affine-matrix';
import {
  characterBoneMirroredParentSpaceOffset,
  characterBoneParentSpaceOffset,
  characterBoneWorldRestTransforms,
  resolveCharacterBoneTree,
} from '../character-bone-pose';
import { characterActionSourceExtentMs } from '../character-action-source-time';
import {
  characterSemanticBoneSlotAmbiguities,
  characterSemanticBoneSlotIndex,
  mirrorSemanticSlot,
  resolveCharacterSemanticBoneSlots,
  type CharacterSemanticSlot,
} from '../character-semantic-slots';
import { CHARACTER_PART_MAX_SCALE, CHARACTER_PART_MIN_SCALE } from '../constants';
import { evaluateAnimationTrackAtTime } from '../evaluate-animation-core';
import { AnimationPropertySchema } from '../models/animationKeys';
import type { AnimationProperty } from '../models/animationCore';
import {
  CharacterBoneMotionMappingRuleSchema, CharacterMotionMappingSchema, LayeredCharacterActionSchema,
  type AdaptivePartsCharacter, type CharacterBoneMotionMappingRule, type LayeredCharacterAction,
} from '../models/character';
import { ProjectSchema, type Project } from '../models/project';
import { upsertCharacterActionEvent } from './CharacterActionEventService';
import { mapCharacterActionPartTracks } from './CharacterMotionMappingService';
import { instanceCharacterActionCopyName } from './CharacterActionCopyService';

/**
 * #1535 cross-skeleton Bone retarget.
 *
 * The transfer is expressed in rest-local parent space of each rig, never in
 * Clip/world space:
 *
 * - A rotation key is a parent-space offset added to `restLocal.rotationDeg`, so
 *   the same offset reproduces the same *world* rotation delta on either rig.
 *   Retargeting therefore keeps the value (mirrored → negated), and the target
 *   Bone's own rotation limit is applied as an explicit, reported clamp.
 * - A translation key is parent-space too, so the same numbers would travel in
 *   a different world direction when the two parents rest at different angles.
 *   The value is converted through the two rest worlds:
 *   `localTarget = inv(R_targetParentRest) * R_sourceParentRest * localSource`,
 *   then scaled by the rest length ratio (or the author's explicit multiplier).
 * - Scale is unitless, so it transfers unchanged; only translation carries a
 *   proportion.
 * - Mirroring negates the world-space X displacement and the rotation sign,
 *   which is exactly a mirror about the character's vertical axis.
 *
 * Key times and their curves are preserved; a translation pair whose two
 * channel tracks do not share every key time is resampled at the union of their
 * own key times, which is the minimum needed to keep the 2D vector exact.
 */

export interface CharacterBoneMotionMappingInput {
  readonly sourceCharacterId: string;
  readonly sourceActionId: string;
  readonly boneRules: readonly CharacterBoneMotionMappingRule[];
}

export interface CharacterBoneMotionMappingWarning {
  readonly sourceBoneId: string;
  readonly reason: string;
}

/**
 * #1539 R07: a duplicated semantic slot makes the pairing ambiguous on that
 * side, so no mapping may claim one Bone by array order. The reason is a single
 * derived fact the suggestion and the Inspector both read.
 */
export const CHARACTER_BONE_TARGET_AMBIGUITY_REASON =
  '目标角色有多个骨骼对应同一语义部位，请手动选择目标骨骼。';
export const CHARACTER_BONE_SOURCE_AMBIGUITY_REASON =
  '源角色有多个骨骼对应同一语义部位，请手动选择目标骨骼。';

/** Ambiguity of one Bone rule, or `undefined` when the pair is unambiguous. */
export function characterBoneMappingRuleAmbiguityReason(
  sourceAmbiguous: ReadonlySet<CharacterSemanticSlot>,
  targetAmbiguous: ReadonlySet<CharacterSemanticSlot>,
  rule: Pick<CharacterBoneMotionMappingRule, 'semanticRole' | 'mirror' | 'targetBoneId'>,
): string | undefined {
  // A confirmed pair is no longer ambiguous: the author already chose it.
  if (rule.targetBoneId || !rule.semanticRole) return undefined;
  const wanted = rule.mirror ? mirrorSemanticSlot(rule.semanticRole) : rule.semanticRole;
  if (targetAmbiguous.has(wanted)) return CHARACTER_BONE_TARGET_AMBIGUITY_REASON;
  if (sourceAmbiguous.has(rule.semanticRole)) return CHARACTER_BONE_SOURCE_AMBIGUITY_REASON;
  return undefined;
}

export interface CharacterBoneMotionMappingSuggestion {
  readonly rules: CharacterBoneMotionMappingRule[];
  /** Slots that matched more than one Bone; the author must confirm them. */
  readonly ambiguousSlots: readonly CharacterSemanticSlot[];
}

function proportionRatio(
  sourceLength: number | undefined,
  targetLength: number | undefined,
): number | null {
  if (!sourceLength || !targetLength) return null;
  if (sourceLength <= 0 || targetLength <= 0) return null;
  return targetLength / sourceLength;
}

/**
 * Slot-first Bone suggestion. A Bone that already drives a Part reuses that
 * Part's slot; otherwise the Bone's own name decides. `mirror` pairs the
 * opposite side. A duplicated slot is reported instead of guessed.
 */
export function suggestCharacterBoneMotionMapping(
  source: AdaptivePartsCharacter,
  action: LayeredCharacterAction,
  target: AdaptivePartsCharacter,
  options: { mirror?: boolean } = {},
): CharacterBoneMotionMappingSuggestion {
  const sourceSlots = resolveCharacterSemanticBoneSlots(source);
  const targetIndex = characterSemanticBoneSlotIndex(target);
  const targetAmbiguities = new Set(
    characterSemanticBoneSlotAmbiguities(target).map((entry) => entry.slot),
  );
  const used = new Set<string>();
  const ambiguousSlots = new Set<CharacterSemanticSlot>();
  const sourceAmbiguities = new Set(
    characterSemanticBoneSlotAmbiguities(source).map((entry) => entry.slot),
  );
  const rules: CharacterBoneMotionMappingRule[] = [];
  const sourceBoneIds = [...new Set((action.boneTracks ?? []).map((track) => track.boneId))];
  for (const sourceBoneId of sourceBoneIds) {
    const slot = sourceSlots.get(sourceBoneId)?.slot;
    const wanted = slot ? (options.mirror ? mirrorSemanticSlot(slot) : slot) : undefined;
    // #1539 R07: a duplicated slot on either side is reported and left unpaired
    // so the author confirms it; taking `index.get(slot)` would pick the first
    // Bone in array order and silently pair the wrong limb.
    const ambiguous = Boolean(
      slot && (sourceAmbiguities.has(slot) || (wanted && targetAmbiguities.has(wanted))),
    );
    const targetEntry = wanted && !ambiguous ? targetIndex.get(wanted) : undefined;
    const targetBoneId = targetEntry && !used.has(targetEntry.boneId) ? targetEntry.boneId : undefined;
    if (targetBoneId) used.add(targetBoneId);
    // A duplicated target slot is reported instead of guessed.
    if (wanted && targetAmbiguities.has(wanted)) ambiguousSlots.add(wanted);
    if (slot && sourceAmbiguities.has(slot)) ambiguousSlots.add(slot);
    const ratio = proportionRatio(
      sourceSlots.get(sourceBoneId)?.boneLength,
      targetEntry?.boneLength,
    );
    rules.push({
      sourceBoneId,
      ...(targetBoneId ? { targetBoneId } : {}),
      mirror: options.mirror === true,
      translationScale: 1,
      ...(slot ? { semanticRole: slot } : {}),
      translationScaleMode: ratio === null ? 'explicit' : 'auto-proportion',
      properties: [...AnimationPropertySchema.options],
    });
  }
  return { rules, ambiguousSlots: [...ambiguousSlots] };
}

function rotationOf(matrix: AffineMatrix2D): number {
  return Math.atan2(matrix.b, matrix.a);
}

function identityMatrix(): AffineMatrix2D {
  return { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
}

function restWorldOf(
  worlds: ReadonlyMap<string, AffineMatrix2D> | null,
  boneId: string | null,
): AffineMatrix2D {
  if (!boneId || !worlds) return identityMatrix();
  return worlds.get(boneId) ?? identityMatrix();
}

/** Structural reasons a Bone pair cannot be transferred one-to-one. */
export function characterBoneMotionMappingWarnings(
  source: AdaptivePartsCharacter,
  target: AdaptivePartsCharacter,
  rules: readonly CharacterBoneMotionMappingRule[],
): CharacterBoneMotionMappingWarning[] {
  const sourceTree = resolveCharacterBoneTree(source);
  const targetTree = resolveCharacterBoneTree(target);
  if (!sourceTree.ok || !targetTree.ok) {
    return [{ sourceBoneId: '*', reason: '骨骼树无效，无法校验映射。' }];
  }
  const sourceSlots = resolveCharacterSemanticBoneSlots(source);
  const targetSlots = resolveCharacterSemanticBoneSlots(target);
  const warnings: CharacterBoneMotionMappingWarning[] = [];
  const usedTargets = new Map<string, string>();
  for (const rule of rules) {
    if (!sourceTree.byId.has(rule.sourceBoneId)) {
      warnings.push({ sourceBoneId: rule.sourceBoneId, reason: '源角色已没有该骨骼。' });
      continue;
    }
    if (!rule.targetBoneId) continue;
    if (!targetTree.byId.has(rule.targetBoneId)) {
      warnings.push({ sourceBoneId: rule.sourceBoneId, reason: '目标角色已没有该骨骼。' });
      continue;
    }
    const owner = usedTargets.get(rule.targetBoneId);
    if (owner) {
      warnings.push({ sourceBoneId: rule.sourceBoneId, reason: '同一目标骨骼被多条规则占用。' });
      continue;
    }
    usedTargets.set(rule.targetBoneId, rule.sourceBoneId);
    const sourceSlot = sourceSlots.get(rule.sourceBoneId)?.slot;
    const targetSlot = targetSlots.get(rule.targetBoneId)?.slot;
    if (sourceSlot && targetSlot && sourceSlot !== targetSlot) {
      warnings.push({ sourceBoneId: rule.sourceBoneId, reason: '两侧语义部位不一致，请确认对应关系。' });
    }
    const sourceParentSlot = sourceSlots.get(
      sourceTree.byId.get(rule.sourceBoneId)!.parentBoneId ?? '',
    )?.slot;
    const targetParentSlot = targetSlots.get(
      targetTree.byId.get(rule.targetBoneId)!.parentBoneId ?? '',
    )?.slot;
    if (sourceParentSlot && targetParentSlot && sourceParentSlot !== targetParentSlot) {
      warnings.push({ sourceBoneId: rule.sourceBoneId, reason: '两侧父级骨骼语义不同，位移按父空间换算。' });
    }
  }
  return warnings;
}

/**
 * Plan a cross-skeleton retarget: write the mapped Bone channels into a NEW
 * action on the target Character, then bind it with the existing action event
 * transaction. The source action and both Characters keep their data.
 */
export function planMappedCharacterBoneMotion(
  project: Project,
  shotId: string,
  layerId: string,
  startMs: number,
  endMs: number,
  input: CharacterBoneMotionMappingInput,
  createId: () => string = () => crypto.randomUUID(),
): {
  project: Project;
  actionId: string;
  missingSourceBoneIds: string[];
  warnings: CharacterBoneMotionMappingWarning[];
  startMs: number;
  endMs: number;
} {
  const shot = project.shots.find((candidate) => candidate.id === shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === layerId);
  if (!shot || !layer || layer.source.kind !== 'character') throw new Error('请选择目标角色图层。');
  const targetCharacterId = layer.source.characterId;
  const target = project.characters.find((candidate) => candidate.id === targetCharacterId);
  const source = project.characters.find((candidate) => candidate.id === input.sourceCharacterId);
  if (target?.mode !== 'adaptive-parts' || source?.mode !== 'adaptive-parts') {
    throw new Error('跨骨架映射需要两个分件角色。');
  }
  if (target.id === source.id) throw new Error('请选择另一个角色定义作为映射目标。');
  const sourceAction = source.actions?.find((candidate) => candidate.id === input.sourceActionId);
  if (!sourceAction || !('kind' in sourceAction)) throw new Error('源动作不是分件动作。');
  const rules = input.boneRules.map((rule) => CharacterBoneMotionMappingRuleSchema.parse(rule));
  if (!rules.some((rule) => rule.targetBoneId)) throw new Error('请先为至少一根骨骼选择目标骨骼。');
  if ((target.actions?.length ?? 0) >= 64) throw new Error('一个角色最多可保存 64 个动作。');

  const sourceWorlds = characterBoneWorldRestTransforms(source);
  const targetWorlds = characterBoneWorldRestTransforms(target);
  const sourceTree = resolveCharacterBoneTree(source);
  const targetTree = resolveCharacterBoneTree(target);
  if (!sourceTree.ok || !targetTree.ok) throw new Error('骨骼树无效，无法映射。');

  const missingSourceBoneIds = new Set<string>();
  const warnings: CharacterBoneMotionMappingWarning[] = [];
  const boneTracks: NonNullable<LayeredCharacterAction['boneTracks']> = [];
  const sourceBones = new Map((sourceAction.boneTracks ?? []).map((track) => [`${track.boneId}:${track.property}`, track]));
  const sourceBoneIds = [...new Set((sourceAction.boneTracks ?? []).map((track) => track.boneId))];

  for (const boneId of sourceBoneIds) {
    const rule = rules.find((candidate) => candidate.sourceBoneId === boneId);
    if (!rule?.targetBoneId || !targetTree.byId.has(rule.targetBoneId)) {
      missingSourceBoneIds.add(boneId);
      continue;
    }
    const sourceBone = sourceTree.byId.get(boneId)!;
    const targetBone = targetTree.byId.get(rule.targetBoneId)!;
    const sourceParentRest = restWorldOf(sourceWorlds, sourceBone.parentBoneId);
    const targetParentRest = restWorldOf(targetWorlds, targetBone.parentBoneId);
    const ratio = rule.translationScaleMode === 'auto-proportion'
      ? proportionRatio(sourceBone.length, targetBone.length) ?? rule.translationScale
      : rule.translationScale;
    const mirror = rule.mirror;
    const sourceOffsetX = sourceBones.get(`${boneId}:transform.offsetX`);
    const sourceOffsetY = sourceBones.get(`${boneId}:transform.offsetY`);

    for (const property of rule.properties) {
      const track = sourceBones.get(`${boneId}:${property}`);
      if (!track) continue;
      if (property === 'transform.offsetX' || property === 'transform.offsetY') {
        // The pair is converted as one 2D vector, so both channels are written
        // at the union of their own key times (the minimum exact resampling).
        if (property === 'transform.offsetY') continue;
        const times = [...new Set([
          ...(sourceOffsetX?.keys.map((key) => key.timeMs) ?? []),
          ...(sourceOffsetY?.keys.map((key) => key.timeMs) ?? []),
        ])].sort((left, right) => left - right);
        const interpolationAt = (timeMs: number) =>
          sourceOffsetX?.keys.find((key) => key.timeMs === timeMs)?.interpolationToNext ??
          sourceOffsetY?.keys.find((key) => key.timeMs === timeMs)?.interpolationToNext ?? 'linear';
        const curveAt = (timeMs: number) =>
          sourceOffsetX?.keys.find((key) => key.timeMs === timeMs)?.curveToNext ??
          sourceOffsetY?.keys.find((key) => key.timeMs === timeMs)?.curveToNext;
        const converted = times.map((timeMs) => {
          const x = sourceOffsetX ? evaluateAnimationTrackAtTime(sourceOffsetX, timeMs) : 0;
          const y = sourceOffsetY ? evaluateAnimationTrackAtTime(sourceOffsetY, timeMs) : 0;
          // The proportion is a length ratio, so it commutes with the rotation
          // conversion; mirroring does not, and must happen in Character space.
          const scaled = { x: x * ratio, y: y * ratio };
          return mirror
            ? characterBoneMirroredParentSpaceOffset(sourceParentRest, targetParentRest, scaled)
            : characterBoneParentSpaceOffset(sourceParentRest, targetParentRest, scaled);
        });
        for (const channel of ['transform.offsetX', 'transform.offsetY'] as const) {
          boneTracks.push({
            boneId: rule.targetBoneId,
            property: channel,
            keys: times.map((timeMs, index) => {
              const curve = curveAt(timeMs);
              return {
                timeMs,
                value: channel === 'transform.offsetX' ? converted[index]!.x : converted[index]!.y,
                interpolationToNext: interpolationAt(timeMs),
                ...(curve ? { curveToNext: curve } : {}),
              };
            }),
          });
        }
        continue;
      }
      if (property === 'transform.rotationDeg') {
        const limited = targetBone.minDeg !== undefined && targetBone.maxDeg !== undefined;
        const minDeg = Math.min(targetBone.minDeg ?? -Infinity, targetBone.maxDeg ?? Infinity);
        const maxDeg = Math.max(targetBone.minDeg ?? -Infinity, targetBone.maxDeg ?? Infinity);
        let clamped = false;
        const keys = track.keys.map((key) => {
          const value = mirror ? -key.value : key.value;
          if (!limited) return { ...key, value };
          const next = Math.min(maxDeg, Math.max(minDeg, value));
          if (next !== value) clamped = true;
          return { ...key, value: next };
        });
        if (clamped) {
          warnings.push({ sourceBoneId: boneId, reason: '目标骨骼旋转限制已裁剪超出的关键帧。' });
        }
        boneTracks.push({ boneId: rule.targetBoneId, property, keys });
        continue;
      }
      // Scale is unitless: the same value means the same stretch on both rigs.
      const keys = track.keys.map((key) => ({
        ...key,
        value: Math.min(CHARACTER_PART_MAX_SCALE, Math.max(CHARACTER_PART_MIN_SCALE, key.value)),
      }));
      boneTracks.push({ boneId: rule.targetBoneId, property, keys });
    }
    // A pair whose rest directions differ keeps its relative motion but not its
    // absolute world direction; that is reported rather than silently baked.
    const restDelta = rotationOf(multiplyAffineMatrices(
      invertAffineMatrix(targetParentRest) ?? identityMatrix(),
      sourceParentRest,
    ));
    if (Math.abs(restDelta) > 1e-6) {
      warnings.push({ sourceBoneId: boneId, reason: '两侧父空间 rest 方向不同，位移已按父空间换算。' });
    }
  }
  if (boneTracks.length === 0) throw new Error('所选骨骼没有可映射的骨骼轨道。');

  // #1539 R05: the saved mapping keeps REAL identities. A pure-Bone source has
  // no Part rule at all — a Bone id is never stored as `sourcePartId` — and an
  // existing Part mapping for the same source action is preserved, so re-saving
  // the Bone half can never drop the Part half of a mixed retarget.
  const previousMapping = (target.motionMappings ?? []).find((entry) =>
    entry.sourceCharacterId === source.id && entry.sourceActionId === sourceAction.id);
  const partRules = previousMapping?.rules ?? [];
  const partMapping = partRules.length > 0
    ? mapCharacterActionPartTracks(
        source, target, sourceAction, partRules,
        layer.animationClip?.version === 1 ? layer.animationClip : undefined,
      )
    : { tracks: [], headAnchorPartId: undefined, partPivotOffsets: [], missingSourcePartIds: [] };
  if (sourceAction.tracks.length > 0 && partRules.length === 0) {
    warnings.push({
      sourceBoneId: '*',
      reason: '该动作还有部件轨道，请先在部件映射中确认目标部件后再保存骨骼映射。',
    });
  }

  const actions = target.actions ?? [];
  // Re-saving an unchanged mapping reuses its action instead of piling up a new
  // one on every preview; any change creates a new action, exactly like the Part
  // retarget transaction.
  const reusable = actions.find(
    (candidate): candidate is LayeredCharacterAction =>
      candidate.id === previousMapping?.generatedActionId && 'kind' in candidate,
  );
  const matches = reusable !== undefined &&
    JSON.stringify(reusable.tracks) === JSON.stringify(partMapping.tracks) &&
    JSON.stringify(reusable.boneTracks ?? []) === JSON.stringify(boneTracks) &&
    reusable.headAnchorPartId === partMapping.headAnchorPartId;
  if (!matches && actions.length >= 64) throw new Error('一个角色最多可保存 64 个动作。');
  // Action names are unique per Character, so re-using a saved mapping gets a
  // deterministic suffix instead of failing the whole transaction.
  const takenNames = new Set(actions.map((candidate) => candidate.name.toLocaleLowerCase()));
  const action = matches ? reusable : LayeredCharacterActionSchema.parse({
    id: createId(),
    name: instanceCharacterActionCopyName(
      `${sourceAction.name} · ${target.name}`.slice(0, 48),
      takenNames,
    ),
    kind: 'layered',
    tracks: partMapping.tracks,
    boneTracks,
    ...(partMapping.headAnchorPartId ? { headAnchorPartId: partMapping.headAnchorPartId } : {}),
    ...(partMapping.partPivotOffsets.length ? { partPivotOffsets: partMapping.partPivotOffsets } : {}),
  });
  const mapping = CharacterMotionMappingSchema.parse({
    sourceCharacterId: source.id,
    sourceActionId: sourceAction.id,
    generatedActionId: action.id,
    rules: partRules,
    boneRules: rules,
  });
  const nextTarget: AdaptivePartsCharacter = {
    ...target,
    actions: matches ? actions : [...actions, action],
    motionMappings: previousMapping
      ? (target.motionMappings ?? []).map((entry) => entry === previousMapping ? mapping : entry)
      : [...(target.motionMappings ?? []), mapping],
  };
  const withAction = ProjectSchema.parse({
    ...project,
    characters: project.characters.map((entry) => entry.id === target.id ? nextTarget : entry),
  });
  // #1539 R04: the formal event covers the mapped content, never a placeholder
  // millisecond, and is clamped by the Shot so a tail segment is trimmed
  // instead of rejected.
  if (!Number.isSafeInteger(startMs) || startMs < 0 || startMs >= shot.durationMs) {
    throw new Error('请在镜头结束前选择一个有效帧。');
  }
  const extentMs = Math.max(1, characterActionSourceExtentMs(sourceAction));
  const resolvedEndMs = Math.min(shot.durationMs, Math.max(endMs, startMs + extentMs));
  return {
    project: upsertCharacterActionEvent(withAction, shotId, layerId, {
      actionId: action.id, startMs, endMs: resolvedEndMs,
    }, createId),
    actionId: action.id,
    missingSourceBoneIds: [...missingSourceBoneIds],
    warnings: [...characterBoneMotionMappingWarnings(source, target, rules), ...warnings],
    startMs,
    endMs: resolvedEndMs,
  };
}

/** Target properties actually expressible for one mapped pair. */
export function characterBoneMappableProperties(
  source: AdaptivePartsCharacter,
  boneId: string,
  properties: readonly AnimationProperty[],
): AnimationProperty[] {
  const bone = (source.bones ?? []).find((candidate) => candidate.id === boneId);
  if (!bone) return [];
  return properties.filter((property) => {
    if (property === 'transform.offsetX' || property === 'transform.offsetY') {
      return bone.parentBoneId === null || bone.inheritRotation === false;
    }
    return true;
  });
}
