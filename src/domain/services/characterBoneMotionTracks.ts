import { multiplyAffineMatrices, invertAffineMatrix, type AffineMatrix2D } from '../../shared/affine-matrix';
import { characterBoneOffsetBasis, characterBoneParentRestFrame,
  characterBoneWorldRestTransforms, resolveCharacterBoneTree } from '../character-bone-pose';
import { CHARACTER_PART_MAX_SCALE, CHARACTER_PART_MIN_SCALE } from '../constants';
import { evaluateAnimationTrackAtTime, extractEquivalentCubicBezier, sliceAnimationCurve } from '../evaluate-animation-core';
import type { AnimationKey } from '../models/animationCore';
import type { AdaptivePartsCharacter, CharacterBoneMotionMappingRule, LayeredCharacterAction } from '../models/character';
import { frameTimeMs, lastValidFrameTime, TIMELINE_FPS } from '../timeline/frame-grid';
import type { CharacterBoneMotionMappingWarning } from './CharacterBoneMotionMappingService';

function rotationOf(matrix: AffineMatrix2D): number {
  return Math.atan2(matrix.b, matrix.a);
}

function identityMatrix(): AffineMatrix2D {
  return { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
}

type BoneTrack = NonNullable<LayeredCharacterAction['boneTracks']>[number];
type Easing = Pick<AnimationKey, 'interpolationToNext' | 'curveToNext'>;
const LINEAR = { interpolationToNext: 'linear' } as const;
const STEP = { interpolationToNext: 'step' } as const;

function segmentEasing(keys: AnimationKey[], start: number, end: number): Easing | undefined {
  const [from, to] = keys;
  if (!from || !to || from.value === to.value) return undefined;
  const { interpolationToNext, curveToNext } = from;
  if (!curveToNext?.bezier) {
    if (interpolationToNext === 'step') return end === to.timeMs ? STEP : undefined;
    if (interpolationToNext === 'linear') return LINEAR;
  }
  if (start === from.timeMs && end === to.timeMs) {
    return { interpolationToNext, ...(curveToNext ? { curveToNext } : {}) };
  }
  const span = to.timeMs - from.timeMs;
  return { interpolationToNext, curveToNext: sliceAnimationCurve(
    curveToNext, (start - from.timeMs) / span, (end - from.timeMs) / span,
  ) };
}

function sharedCubicEasing(x: Easing, y: Easing, deltaX: number, deltaY: number): Easing | undefined {
  const a = extractEquivalentCubicBezier(x.interpolationToNext, x.curveToNext);
  const b = extractEquivalentCubicBezier(y.interpolationToNext, y.curveToNext);
  const delta = deltaX + deltaY;
  // A common Bézier time parameter lets us sum the value handles directly.
  if (!a || !b || Math.abs(a.x1 - b.x1) > 1e-12 || Math.abs(a.x2 - b.x2) > 1e-12 || delta === 0) {
    return undefined;
  }
  const y1 = (a.y1 * deltaX + b.y1 * deltaY) / delta;
  const y2 = (a.y2 * deltaX + b.y2 * deltaY) / delta;
  if (!(y1 >= 0 && y1 <= 1 && y2 >= 0 && y2 <= 1)) return undefined;
  return { ...LINEAR, curveToNext: { bezier: { x1: a.x1, x2: a.x2, y1, y2 } } };
}

/** Sum two source tracks in one target channel, retaining editable source-time keys. */
function mixOffsetKeys(x: BoneTrack, y: BoneTrack, scaleX: number, scaleY: number): AnimationKey[] {
  const times = [...new Set([...x.keys, ...y.keys].map(key => key.timeMs))].sort((a, b) => a - b);
  const keys: AnimationKey[] = [];
  let xIndex = 0;
  let yIndex = 0;
  for (let index = 0; index < times.length - 1; index += 1) {
    const start = times[index]!;
    const end = times[index + 1]!;
    while (x.keys[xIndex + 1] && x.keys[xIndex + 1]!.timeMs <= start) xIndex += 1;
    while (y.keys[yIndex + 1] && y.keys[yIndex + 1]!.timeMs <= start) yIndex += 1;
    const xSegment = x.keys.slice(xIndex, xIndex + 2);
    const ySegment = y.keys.slice(yIndex, yIndex + 2);
    const xAt = (timeMs: number) => scaleX * evaluateAnimationTrackAtTime({ keys: xSegment }, timeMs);
    const yAt = (timeMs: number) => scaleY * evaluateAnimationTrackAtTime({ keys: ySegment }, timeMs);
    const write = (timeMs: number, easing: Easing) => keys.push({ timeMs, ...easing, value: xAt(timeMs) + yAt(timeMs) });
    const xEase = segmentEasing(xSegment, start, end);
    const yEase = segmentEasing(ySegment, start, end);
    if (!xEase || !yEase || JSON.stringify(xEase) === JSON.stringify(yEase)) {
      write(start, xEase ?? yEase ?? LINEAR);
    } else if (xEase.interpolationToNext === 'step' && !xEase.curveToNext ||
      yEase.interpolationToNext === 'step' && !yEase.curveToNext) {
      // Preserve the jump at its exact boundary. A single editable track
      // holds the previous frame's value in the final interval before it.
      const beforeJump = lastValidFrameTime(end - 1);
      if (beforeJump > start) {
        write(start, segmentEasing(xSegment, start, beforeJump) ??
          segmentEasing(ySegment, start, beforeJump) ?? LINEAR);
      }
      write(beforeJump, STEP);
    } else {
      const cubic = sharedCubicEasing(xEase, yEase, xAt(end) - xAt(start), yAt(end) - yAt(start));
      if (cubic) {
        write(start, cubic);
        continue;
      }
      // Independent curves in the same channel: exact at project source
      // frames, with linear approximation between those frames.
      const firstFrame = Math.round(start * TIMELINE_FPS / 1000);
      for (let frame = firstFrame; frameTimeMs(frame) < end; frame += 1) {
        write(frameTimeMs(frame), LINEAR);
      }
    }
  }
  keys.push({
    timeMs: times.at(-1)!,
    value: scaleX * x.keys.at(-1)!.value + scaleY * y.keys.at(-1)!.value,
    ...LINEAR,
  });
  return keys;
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
        if (translated) continue;
        translated = true;
        const basis = characterBoneOffsetBasis(sourceParentRest, targetParentRest, mirror);
        for (const [axis, channel] of [['x', 'transform.offsetX'], ['y', 'transform.offsetY']] as const) {
          const x = basis.x[axis] !== 0 ? sourceOffsetX : undefined;
          const y = basis.y[axis] !== 0 ? sourceOffsetY : undefined;
          if (!x && !y) continue;
          const keys = x && y ? mixOffsetKeys(x, y, basis.x[axis] * ratio, basis.y[axis] * ratio)
            : (x ?? y)!.keys.map(key => ({ ...key,
              value: key.value * (x ? basis.x[axis] : basis.y[axis]) * ratio,
            }));
          boneTracks.push({ boneId: rule.targetBoneId, property: channel, keys });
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
