import { multiplyAffineMatrices, invertAffineMatrix, type AffineMatrix2D } from '../../shared/affine-matrix';
import { characterBoneParentRestFrame, characterBoneMirroredParentSpaceOffset, characterBoneParentSpaceOffset,
  characterBoneWorldRestTransforms, resolveCharacterBoneTree } from '../character-bone-pose';
import { CHARACTER_PART_MAX_SCALE, CHARACTER_PART_MIN_SCALE } from '../constants';
import { evaluateAnimationTrackAtTime } from '../evaluate-animation-core';
import type { AdaptivePartsCharacter, CharacterBoneMotionMappingRule, LayeredCharacterAction } from '../models/character';
import type { CharacterBoneMotionMappingWarning } from './CharacterBoneMotionMappingService';

function rotationOf(matrix: AffineMatrix2D): number {
  return Math.atan2(matrix.b, matrix.a);
}

function identityMatrix(): AffineMatrix2D {
  return { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
}

/** Rebuild the Bone half from current source tracks and rules in either save direction. */
export function mapCharacterActionBoneTracks(
  source: AdaptivePartsCharacter,
  target: AdaptivePartsCharacter,
  sourceAction: LayeredCharacterAction,
  rules: readonly CharacterBoneMotionMappingRule[],
) {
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
    const sourceParentRest = characterBoneParentRestFrame(sourceWorlds, sourceBone);
    const targetParentRest = characterBoneParentRestFrame(targetWorlds, targetBone);
    const ratio = rule.translationScaleMode === 'auto-proportion'
      ? (sourceBone.length && targetBone.length ? targetBone.length / sourceBone.length : rule.translationScale)
      : rule.translationScale;
    const mirror = rule.mirror;
    const sourceOffsetX = rule.properties.includes('transform.offsetX') ? sourceBones.get(`${boneId}:transform.offsetX`) : undefined;
    const sourceOffsetY = rule.properties.includes('transform.offsetY') ? sourceBones.get(`${boneId}:transform.offsetY`) : undefined;

    let translated = false;
    for (const property of rule.properties) {
      const track = sourceBones.get(`${boneId}:${property}`);
      if (!track) continue;
      if (property === 'transform.offsetX' || property === 'transform.offsetY') {
        // The pair is converted as one 2D vector, so both channels are written
        // at the union of their own key times (the minimum exact resampling).
        if (translated) continue;
        translated = true;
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
  return { boneTracks, missingSourceBoneIds: [...missingSourceBoneIds], warnings };
}
