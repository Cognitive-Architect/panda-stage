import { z } from 'zod';
import { CHARACTER_PART_MAX_SCALE, CHARACTER_PART_MIN_SCALE } from '../constants';
import { AnimationKeySchema } from './animationKeys';
import { FiniteNumberSchema, IdSchema, MillisecondsSchema, NameSchema } from './common';

export const ControllerAxisRangeSchema = z
  .strictObject({
    min: FiniteNumberSchema,
    max: FiniteNumberSchema,
    defaultValue: FiniteNumberSchema,
  })
  .refine(
    (range) => range.min < range.max && range.defaultValue >= range.min && range.defaultValue <= range.max,
    'Controller axis range must have min < max and defaultValue within [min, max].',
  );

export type ControllerAxisRange = z.infer<typeof ControllerAxisRangeSchema>;

export const ControllerPartSampleValuesSchema = z.strictObject({
  offsetX: FiniteNumberSchema.optional(),
  offsetY: FiniteNumberSchema.optional(),
  rotationDeg: FiniteNumberSchema.optional(),
  scaleX: FiniteNumberSchema.min(CHARACTER_PART_MIN_SCALE).max(CHARACTER_PART_MAX_SCALE).optional(),
  scaleY: FiniteNumberSchema.min(CHARACTER_PART_MIN_SCALE).max(CHARACTER_PART_MAX_SCALE).optional(),
  opacity: FiniteNumberSchema.min(0).max(1).optional(),
  visible: z.boolean().optional(),
});

export type ControllerPartSampleValues = z.infer<typeof ControllerPartSampleValuesSchema>;

export const ControllerBoneSampleValuesSchema = z.strictObject({
  rotationDeg: FiniteNumberSchema.optional(),
  offsetX: FiniteNumberSchema.optional(),
  offsetY: FiniteNumberSchema.optional(),
  scaleX: FiniteNumberSchema.min(CHARACTER_PART_MIN_SCALE).max(CHARACTER_PART_MAX_SCALE).optional(),
  scaleY: FiniteNumberSchema.min(CHARACTER_PART_MIN_SCALE).max(CHARACTER_PART_MAX_SCALE).optional(),
});

export type ControllerBoneSampleValues = z.infer<typeof ControllerBoneSampleValuesSchema>;

export const CharacterControllerPoseSampleSchema = z.strictObject({
  id: IdSchema,
  label: NameSchema.optional(),
  x: FiniteNumberSchema,
  y: FiniteNumberSchema.optional(),
  parts: z.record(IdSchema, ControllerPartSampleValuesSchema).optional(),
  bones: z.record(IdSchema, ControllerBoneSampleValuesSchema).optional(),
  expressionId: IdSchema.optional(),
});

export type CharacterControllerPoseSample = z.infer<typeof CharacterControllerPoseSampleSchema>;

/**
 * Q57–Q60: Reusable high-level 1D or 2D Creative Controller owned by a Character definition.
 * Samples are self-contained (never broken by deleting a temporary pose).
 */
export const CharacterControllerDefinitionSchema = z
  .strictObject({
    id: IdSchema,
    name: NameSchema,
    dimension: z.enum(['1d', '2d']),
    xRange: ControllerAxisRangeSchema,
    yRange: ControllerAxisRangeSchema.optional(),
    samples: z.array(CharacterControllerPoseSampleSchema).min(2).max(64),
    priority: z.number().int().min(0).max(1000).default(0),
    builtinKind: z.enum(['head-turn', 'arm-raise', 'body-lean', 'expression-dial']).optional(),
  })
  .superRefine((ctrl, context) => {
    const sampleIds = new Set<string>();
    ctrl.samples.forEach((sample, index) => {
      if (sampleIds.has(sample.id)) {
        context.addIssue({
          code: 'custom',
          path: ['samples', index, 'id'],
          message: 'Controller sample IDs must be unique.',
        });
      }
      sampleIds.add(sample.id);
      if (ctrl.dimension === '2d' && sample.y === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['samples', index, 'y'],
          message: '2D controller sample requires a y coordinate.',
        });
      }
    });
    if (ctrl.dimension === '2d' && !ctrl.yRange) {
      context.addIssue({
        code: 'custom',
        path: ['yRange'],
        message: '2D controller requires yRange.',
      });
    }
  });

export type CharacterControllerDefinition = z.infer<typeof CharacterControllerDefinitionSchema>;

export const LayerControllerValueSchema = z.strictObject({
  x: FiniteNumberSchema,
  y: FiniteNumberSchema.optional(),
});

export type LayerControllerValue = z.infer<typeof LayerControllerValueSchema>;

export const LayerControllerTrackSchema = z
  .strictObject({
    controllerId: IdSchema,
    axis: z.enum(['x', 'y']),
    keys: z.array(AnimationKeySchema).min(1).max(4096),
  })
  .superRefine((track, context) => {
    for (let index = 1; index < track.keys.length; index += 1) {
      if (track.keys[index]!.timeMs <= track.keys[index - 1]!.timeMs) {
        context.addIssue({
          code: 'custom',
          path: ['keys', index, 'timeMs'],
          message: 'Controller track keys must be strictly ascending.',
        });
      }
    }
  });

export type LayerControllerTrack = z.infer<typeof LayerControllerTrackSchema>;

/**
 * Q65: Marks an explicit baked/unbound time range `[startMs, endMs]` on a Layer
 * where a controller stops driving its bound targets so baked ordinary keyframes
 * can be freely refined without double-evaluation or controller overwrite.
 */
export const LayerControllerUnboundRangeSchema = z
  .strictObject({
    controllerId: IdSchema,
    startMs: MillisecondsSchema,
    endMs: MillisecondsSchema,
  })
  .refine((range) => range.endMs > range.startMs, 'Unbound range endMs must exceed startMs.');

export type LayerControllerUnboundRange = z.infer<typeof LayerControllerUnboundRangeSchema>;
