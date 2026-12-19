import { z } from 'zod';
import { IdSchema } from './common';

export const KneeAuditionSchema = z.strictObject({
  layerId: IdSchema, side: z.enum(['L', 'R']), frame: z.int().min(0).max(100_000),
  bendDegrees: z.number().min(-100).max(100).refine(value => Math.abs(value) >= 5),
  donorCharacterId: IdSchema.optional(),
});
export type KneeAudition = z.infer<typeof KneeAuditionSchema>;

export const KneePlaceholderSchema = z.strictObject({
  assetId: IdSchema,
  x: z.number().finite(), y: z.number().finite(),
});
export type KneePlaceholder = z.infer<typeof KneePlaceholderSchema>;
