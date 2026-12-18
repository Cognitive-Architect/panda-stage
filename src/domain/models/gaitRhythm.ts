import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, NameSchema } from './common';

export const MAX_GAIT_STEPS = 24;
export const MAX_BORROWED_GAIT_RHYTHMS = 24;

export const GaitRhythmSourceSchema = z.strictObject({ shotId: IdSchema, layerId: IdSchema, eventId: IdSchema });
export type GaitRhythmSource = z.infer<typeof GaitRhythmSourceSchema>;

export const GaitRhythmSchema = GaitRhythmSourceSchema.extend({
  sourceProjectUpdatedAt: IsoDateTimeSchema,
  label: NameSchema,
  startFrame: z.number().int().nonnegative(),
  landings: z.array(z.strictObject({ markerId: IdSchema, frame: z.number().int().positive() })).min(1).max(MAX_GAIT_STEPS),
}).refine(({ startFrame, landings }) => new Set(landings.map(row => row.markerId)).size === landings.length &&
  landings.every(({ frame }, index) => {
    const span = frame - (landings[index - 1]?.frame ?? startFrame);
    return span >= 1 && span <= 10_000;
  }), 'Gait rhythm must have an ordered start and distinct landing markers.');

export type GaitRhythm = z.infer<typeof GaitRhythmSchema>;
