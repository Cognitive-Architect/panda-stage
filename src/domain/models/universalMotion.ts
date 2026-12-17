import { z } from 'zod';
import { CHARACTER_SEMANTIC_SLOTS } from '../character-semantic-slots';
import { CHARACTER_PART_MAX_SCALE, CHARACTER_PART_MIN_SCALE, PROJECT_FPS } from '../constants';
import { AnimationKeySchema, TransformAnimationPropertySchema } from './animationKeys';
import { FiniteNumberSchema, IdSchema, MillisecondsSchema, NameSchema } from './common';

export const CharacterSemanticSlotSchema = z.enum(CHARACTER_SEMANTIC_SLOTS);

export const UNIVERSAL_MOTION_CATEGORIES = [
  'idle',
  'walk',
  'run',
  'wave',
  'jump',
  'crouch',
  'sit',
  'turn',
  'fall',
  'point',
  'custom',
] as const;

export const UniversalMotionCategorySchema = z.enum(UNIVERSAL_MOTION_CATEGORIES);
export type UniversalMotionCategory = z.infer<typeof UniversalMotionCategorySchema>;

export const UniversalMotionReferenceBoneSchema = z.strictObject({
  slot: CharacterSemanticSlotSchema,
  parentSlot: CharacterSemanticSlotSchema.nullable(),
  restLocal: z.strictObject({
    x: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
    y: FiniteNumberSchema.min(-1_000_000).max(1_000_000),
    rotationDeg: FiniteNumberSchema.min(-3_600).max(3_600),
  }),
  length: FiniteNumberSchema.min(0.0001).max(1_000_000),
});

export const UniversalMotionChannelSchema = z
  .strictObject({
    slot: CharacterSemanticSlotSchema,
    property: TransformAnimationPropertySchema,
    keys: z.array(AnimationKeySchema).min(2),
  })
  .superRefine(({ property, keys }, context) => {
    const isScale = property === 'transform.scaleX' || property === 'transform.scaleY';
    if (keys[0]?.timeMs !== 0) {
      context.addIssue({
        code: 'custom',
        path: ['keys', 0, 'timeMs'],
        message: 'Universal motion channel must start at timeMs 0.',
      });
    }
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]!;
      if (index > 0 && key.timeMs <= keys[index - 1]!.timeMs) {
        context.addIssue({
          code: 'custom',
          path: ['keys', index, 'timeMs'],
          message: 'Universal motion key times must be strictly ascending.',
        });
      }
      if (isScale && (key.value < CHARACTER_PART_MIN_SCALE || key.value > CHARACTER_PART_MAX_SCALE)) {
        context.addIssue({
          code: 'custom',
          path: ['keys', index, 'value'],
          message: 'Universal motion scale key out of bounds.',
        });
      }
    }
  });

export const UniversalMotionRootConfigSchema = z.strictObject({
  hasTranslation: z.boolean(),
  defaultMode: z.enum(['preserve', 'in-place']),
});

/**
 * Independent Universal Motion Asset (Project AutoRig V5, Q71–Q90).
 *
 * Stored in `project.universalMotions`, decoupled from any source Character.
 * `sourceCharacterId` is optional provenance only: deleting the source Character
 * never invalidates or removes the motion asset.
 */
export const UniversalMotionAssetSchema = z
  .strictObject({
    id: IdSchema,
    name: NameSchema,
    category: UniversalMotionCategorySchema,
    durationMs: MillisecondsSchema.positive(),
    fps: z.number().int().positive().max(120).default(PROJECT_FPS),
    /** Optional provenance only — never a hard reference. */
    sourceCharacterId: IdSchema.optional(),
    sourceCharacterName: NameSchema.optional(),
    referenceSkeleton: z.array(UniversalMotionReferenceBoneSchema).min(1).max(64),
    channels: z.array(UniversalMotionChannelSchema).min(1).max(512),
    rootMotion: UniversalMotionRootConfigSchema,
    builtInKey: z.string().trim().min(1).max(64).optional(),
  })
  .superRefine((motion, context) => {
    const slots = new Set<string>();
    motion.referenceSkeleton.forEach((bone, index) => {
      if (slots.has(bone.slot)) {
        context.addIssue({
          code: 'custom',
          path: ['referenceSkeleton', index, 'slot'],
          message: `Duplicate semantic slot in reference skeleton: ${bone.slot}`,
        });
      }
      slots.add(bone.slot);
    });
    const addresses = new Set<string>();
    motion.channels.forEach((channel, index) => {
      const address = `${channel.slot}:${channel.property}`;
      if (addresses.has(address)) {
        context.addIssue({
          code: 'custom',
          path: ['channels', index],
          message: `Duplicate channel in universal motion: ${address}`,
        });
      }
      addresses.add(address);
    });
  });

export const UniversalMotionRetargetRuleSchema = z.strictObject({
  sourceSlot: CharacterSemanticSlotSchema,
  targetBoneId: IdSchema.optional(),
  mirror: z.boolean().default(false),
  translationScale: FiniteNumberSchema.min(0.01).max(100).default(1),
  translationScaleMode: z.enum(['auto-proportion', 'explicit']).default('auto-proportion'),
  amplitudeScale: FiniteNumberSchema.min(0).max(5).default(1),
});

export const CharacterUniversalMotionMappingSchema = z
  .strictObject({
    universalMotionId: IdSchema,
    generatedActionId: IdSchema,
    // A replacement has materialized a source-local channel subset. Its
    // stored tracks, not the full catalog motion, are the next retarget source.
    nativeChannelSubset: z.literal(true).optional(),
    rules: z.array(UniversalMotionRetargetRuleSchema).min(1),
    rootMotionMode: z.enum(['preserve', 'in-place']).default('preserve'),
    allowExaggeration: z.boolean().default(false),
  })
  .refine(({ rules }) => {
    const targets = rules.flatMap(({ targetBoneId }) => (targetBoneId ? [targetBoneId] : []));
    return (
      new Set(rules.map(({ sourceSlot }) => sourceSlot)).size === rules.length &&
      new Set(targets).size === targets.length
    );
  }, 'Each mapped source slot and selected target Bone must be unique.');

export type UniversalMotionReferenceBone = z.infer<typeof UniversalMotionReferenceBoneSchema>;
export type UniversalMotionChannel = z.infer<typeof UniversalMotionChannelSchema>;
export type UniversalMotionRootConfig = z.infer<typeof UniversalMotionRootConfigSchema>;
export type UniversalMotionAsset = z.infer<typeof UniversalMotionAssetSchema>;
export type UniversalMotionRetargetRule = z.infer<typeof UniversalMotionRetargetRuleSchema>;
export type CharacterUniversalMotionMapping = z.infer<typeof CharacterUniversalMotionMappingSchema>;
