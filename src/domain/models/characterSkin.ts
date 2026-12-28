import { z } from 'zod';
import { CHARACTER_SEMANTIC_SLOTS } from '../character-semantic-slots';
import { FiniteNumberSchema, IdSchema, MillisecondsSchema } from './common';

export const CharacterSemanticSlotRoleSchema = z.enum([
  'head',
  'body',
  'face',
  'mouth',
  'left-arm',
  'right-arm',
  'left-leg',
  'right-leg',
  'hair',
  'clothing',
  'accessory',
  'prop-hand',
  ...CHARACTER_SEMANTIC_SLOTS,
]);

export type CharacterSemanticSlotRole = z.infer<typeof CharacterSemanticSlotRoleSchema>;

/**
 * Q70/Q75: Discrete point event switching a Character Layer's active skin at `startMs`
 * without resetting character identity, bone pose, or continuous motion.
 * `skinId: null` restores the Character's default appearance / defaultSkin.
 */
export const CharacterSkinEventSchema = z
  .strictObject({
    id: IdSchema,
    layerId: IdSchema,
    type: z.literal('character-skin'),
    startMs: MillisecondsSchema,
    endMs: MillisecondsSchema,
    skinId: IdSchema.nullable(),
  })
  .superRefine((event, context) => {
    if (event.endMs !== event.startMs) {
      context.addIssue({
        code: 'custom',
        path: ['endMs'],
        message: 'Character skin switches are point events (startMs must equal endMs).',
      });
    }
  });

export type CharacterSkinEvent = z.infer<typeof CharacterSkinEventSchema>;

/**
 * Q73/Q76: Reusable structural compatibility mapping between two AdaptiveParts Characters
 * covering parts, bones, controllers, proportion scale, and rest-pose angle offsets.
 */
export const CharacterStructureMappingSchema = z.strictObject({
  sourceCharacterId: IdSchema,
  partMap: z.record(IdSchema, IdSchema).default({}),
  boneMap: z.record(IdSchema, IdSchema).default({}),
  skippedPartIds: z.array(IdSchema).optional(),
  skippedBoneIds: z.array(IdSchema).optional(),
  controllerMap: z.record(IdSchema, IdSchema).default({}),
  scaleRatio: FiniteNumberSchema.positive().default(1),
  restRotationOffsets: z.record(IdSchema, FiniteNumberSchema).default({}),
  sourceStructureSignature: z.string().min(1).max(2000),
  targetStructureSignature: z.string().min(1).max(2000),
});

export const CharacterReplacementMappingOverridesSchema = z.strictObject({
  partMap: z.record(IdSchema, IdSchema.nullable()).optional(),
  boneMap: z.record(IdSchema, IdSchema.nullable()).optional(),
  /** Joint coordinates on the replacement part's own canvas, for this placement only. */
  targetPartPivots: z.record(IdSchema, z.strictObject({ x: FiniteNumberSchema, y: FiniteNumberSchema })).optional(),
  bakeMixedAxes: z.boolean().optional(),
});
export type CharacterReplacementMappingOverrides = z.infer<typeof CharacterReplacementMappingOverridesSchema>;

export type CharacterStructureMapping = z.infer<typeof CharacterStructureMappingSchema>;
