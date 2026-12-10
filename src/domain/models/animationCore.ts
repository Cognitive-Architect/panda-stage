import { z } from 'zod';
import { FiniteNumberSchema, IdSchema, NameSchema } from './common';
import { CharacterPartTransformV22Schema, CharacterPartVisualSourceSchema } from './character';
import { AnimationBezierSchema, AnimationCurveSchema, AnimationInterpolationSchema, AnimationKeySchema, AnimationPropertySchema, validatePartAppearanceKey } from './animationKeys';
import { CHARACTER_PART_MIN_SCALE, CHARACTER_PART_MAX_SCALE } from '../constants';

export { AnimationKeySchema, AnimationPropertySchema, AnimationInterpolationSchema, AnimationCurveSchema, AnimationBezierSchema } from './animationKeys';

export const LayerTargetRefSchema = z.object({
  kind: z.literal('layer'),
  layerId: IdSchema,
}).strict();

export const CharacterPartTargetRefSchema = z.object({
  kind: z.literal('character-part'),
  layerId: IdSchema,
  partId: IdSchema,
}).strict();

/** Bone pose target of an Adaptive Parts Character instance (#1455). */
export const CharacterBoneTargetRefSchema = z.object({
  kind: z.literal('character-bone'),
  layerId: IdSchema,
  boneId: IdSchema,
}).strict();

export const CharacterNodeIdSchema = z.union([
  z.enum(['root', 'body', 'face', 'head']),
  z.templateLiteral(['part:', IdSchema]),
]);

export const CharacterNodeTargetRefSchema = z.object({
  kind: z.literal('character-node'),
  layerId: IdSchema,
  nodeId: CharacterNodeIdSchema,
}).strict();

export const AnimationTargetRefSchema = z.discriminatedUnion('kind', [
  LayerTargetRefSchema,
  CharacterPartTargetRefSchema,
  CharacterBoneTargetRefSchema,
  CharacterNodeTargetRefSchema,
]);

function validateAnimationTrack(
  track: {
    target: { kind: string; layerId: string };
    property: z.infer<typeof AnimationPropertySchema>;
    keys: readonly z.infer<typeof AnimationKeySchema>[];
  },
  context: z.RefinementCtx,
): void {
  if (track.property === 'transform.scaleX' || track.property === 'transform.scaleY') {
    track.keys.forEach((key, index) => {
      if (track.target.kind === 'layer') {
        if (key.value <= 0) {
          context.addIssue({
            code: 'custom',
            path: ['keys', index, 'value'],
            message: 'Layer animation scale multiplier must be a positive finite number.',
          });
        }
      } else if (key.value < CHARACTER_PART_MIN_SCALE || key.value > CHARACTER_PART_MAX_SCALE) {
        context.addIssue({
          code: 'custom',
          path: ['keys', index, 'value'],
          message: `Animation scale must be between ${CHARACTER_PART_MIN_SCALE} and ${CHARACTER_PART_MAX_SCALE}.`,
        });
      }
    });
  }
  if (track.property.startsWith('appearance.')) {
    if (track.target.kind !== 'character-part') {
      context.addIssue({ code: 'custom', path: ['property'], message: 'Appearance requires a Character Part target.' });
    }
    track.keys.forEach((key, index) => {
      if (!validatePartAppearanceKey(track.property, key)) {
        context.addIssue({ code: 'custom', path: ['keys', index], message: 'Part opacity is normalized; visibility uses 0/1 held keys.' });
      }
    });
  }
  // Ported from #979: the base key may change value, but cannot disappear/retime.
  if (track.keys[0]?.timeMs !== 0) {
    context.addIssue({ code: 'custom', path: ['keys', 0, 'timeMs'], message: 'Every track requires a protected 0 ms key.' });
  }
  for (let index = 1; index < track.keys.length; index += 1) {
    if (track.keys[index]!.timeMs <= track.keys[index - 1]!.timeMs) {
      context.addIssue({ code: 'custom', path: ['keys', index, 'timeMs'], message: 'Animation keys must be strictly ascending and unique.' });
    }
  }
}

export const AnimationTrackSchema = z.object({
  target: AnimationTargetRefSchema,
  property: AnimationPropertySchema,
  keys: z.array(AnimationKeySchema).min(1),
}).strict().superRefine(validateAnimationTrack);

export const TargetLocalPivotSchema = z.object({
  space: z.literal('target-local'),
  x: FiniteNumberSchema,
  y: FiniteNumberSchema,
}).strict();

export const CharacterPartTargetBasisSchema = z.object({
  target: CharacterPartTargetRefSchema,
  visualSource: CharacterPartVisualSourceSchema,
  /** Frozen source-local -> Character-local transform; no runtime composition here. */
  baseTransform: CharacterPartTransformV22Schema,
  pivot: TargetLocalPivotSchema,
  drawOrder: z.number().int().nonnegative().max(1_000_000),
  visible: z.boolean(),
  displayName: NameSchema.optional(),
}).strict();

export const LayerTargetBasisSchema = z.object({
  target: LayerTargetRefSchema,
  animationId: IdSchema,
  /** Frozen Layer Instance static transform; never stores Pose or computed deltas. */
  baseTransform: z.object({
    x: FiniteNumberSchema,
    y: FiniteNumberSchema,
    scaleX: FiniteNumberSchema.positive(),
    scaleY: FiniteNumberSchema.positive(),
    rotationDeg: FiniteNumberSchema,
  }).strict(),
  sourceCanvas: z.object({
    width: FiniteNumberSchema.positive(),
    height: FiniteNumberSchema.positive(),
  }).strict(),
  pivot: TargetLocalPivotSchema,
}).strict();

export const CharacterNodeTargetBasisSchema = z.object({
  target: CharacterNodeTargetRefSchema,
  baseTransform: LayerTargetBasisSchema.shape.baseTransform,
  pivot: TargetLocalPivotSchema,
}).strict();

export function animationTargetIdentity(target: AnimationTargetRef): string {
  switch (target.kind) {
    case 'layer': return JSON.stringify([target.kind, target.layerId]);
    case 'character-part': return JSON.stringify([target.kind, target.layerId, target.partId]);
    case 'character-bone': return JSON.stringify([target.kind, target.layerId, target.boneId]);
    case 'character-node': return JSON.stringify([target.kind, target.layerId, target.nodeId]);
  }
}

export function sameAnimationTarget(left: AnimationTargetRef, right: AnimationTargetRef): boolean {
  if (left.layerId !== right.layerId) return false;
  switch (left.kind) {
    case 'layer': return right.kind === 'layer';
    case 'character-part': return right.kind === 'character-part' && left.partId === right.partId;
    case 'character-bone': return right.kind === 'character-bone' && left.boneId === right.boneId;
    case 'character-node': return right.kind === 'character-node' && left.nodeId === right.nodeId;
  }
}

/** The Shot time domain of one Layer. Regular Layer roots use the live transform. */
export const ShotMotionSchema = z.object({
  tracks: z.array(AnimationTrackSchema),
  graphicBasis: LayerTargetBasisSchema.optional(),
  adaptiveBasis: z.object({
    fixedCharacterCenter: z.object({ x: FiniteNumberSchema, y: FiniteNumberSchema }).strict(),
    parts: z.array(CharacterPartTargetBasisSchema),
  }).strict().optional(),
  nodeBases: z.array(CharacterNodeTargetBasisSchema).optional(),
}).strict().superRefine((motion, context) => {
  const basisKinds = [motion.graphicBasis, motion.adaptiveBasis, motion.nodeBases].filter(Boolean);
  if (basisKinds.length > 1) {
    context.addIssue({ code: 'custom', message: 'Shot motion cannot mix incompatible frozen bases.' });
  }
  const basisField = motion.adaptiveBasis ? 'adaptiveBasis' : 'nodeBases';
  const bases = motion.adaptiveBasis?.parts ?? motion.nodeBases ?? [];
  const basisIds = new Set<string>();
  bases.forEach(({ target }, index) => {
    const identity = animationTargetIdentity(target);
    if (basisIds.has(identity)) {
      const path = basisField === 'adaptiveBasis' ? [basisField, 'parts', index] : [basisField, index];
      context.addIssue({ code: 'custom', path: [...path, 'target'], message: 'Duplicate target basis.' });
    }
    basisIds.add(identity);
  });
  const tracks = new Set<string>();
  motion.tracks.forEach(({ target, property }, index) => {
    const targetId = animationTargetIdentity(target);
    const identity = JSON.stringify([targetId, property]);
    if (tracks.has(identity)) {
      context.addIssue({ code: 'custom', path: ['tracks', index], message: 'Duplicate target + property track.' });
    }
    tracks.add(identity);
    const hasOwner = target.kind === 'layer' || (target.kind === 'character-bone'
      ? motion.adaptiveBasis !== undefined
      : basisIds.has(targetId));
    if (!hasOwner) {
      context.addIssue({ code: 'custom', path: ['tracks', index, 'target'], message: 'Animation track requires a matching target basis.' });
    }
  });
});

export type ShotMotion = z.infer<typeof ShotMotionSchema>;
export type AdaptiveShotMotion = ShotMotion & { adaptiveBasis: NonNullable<ShotMotion['adaptiveBasis']> };

export function hasAdaptiveBasis(motion: ShotMotion | undefined): motion is AdaptiveShotMotion {
  return motion?.adaptiveBasis !== undefined;
}

export type CharacterNodeId = z.infer<typeof CharacterNodeIdSchema>;
export type CharacterNodeTargetRef = z.infer<typeof CharacterNodeTargetRefSchema>;
export type CharacterNodeTargetBasis = z.infer<typeof CharacterNodeTargetBasisSchema>;
export type LayerTargetRef = z.infer<typeof LayerTargetRefSchema>;
export type CharacterPartTargetRef = z.infer<typeof CharacterPartTargetRefSchema>;
export type CharacterBoneTargetRef = z.infer<typeof CharacterBoneTargetRefSchema>;
export type AnimationTargetRef = z.infer<typeof AnimationTargetRefSchema>;
export type AnimationProperty = z.infer<typeof AnimationPropertySchema>;
export type AnimationInterpolation = z.infer<typeof AnimationInterpolationSchema>;
export type AnimationBezier = z.infer<typeof AnimationBezierSchema>;
export type AnimationCurve = z.infer<typeof AnimationCurveSchema>;
export type AnimationKey = z.infer<typeof AnimationKeySchema>;
export type AnimationTrack = z.infer<typeof AnimationTrackSchema>;
export type CharacterPartAnimationTrack = AnimationTrack & { target: CharacterPartTargetRef };
export type TargetLocalPivot = z.infer<typeof TargetLocalPivotSchema>;
export type CharacterPartTargetBasis = z.infer<typeof CharacterPartTargetBasisSchema>;
export type LayerTargetBasis = z.infer<typeof LayerTargetBasisSchema>;
