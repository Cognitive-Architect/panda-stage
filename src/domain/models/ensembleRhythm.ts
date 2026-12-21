import { z } from 'zod';
import { IdSchema } from './common';

const MarkerId = z.string().min(1).max(64);
export const EnsembleRhythmSelectionSchema = z.strictObject({
  recipeId: IdSchema, targetDialogueId: IdSchema,
  sourceDurationMs: z.number().int().min(1).max(3_600_000),
  markerIds: z.array(MarkerId).min(1).max(24).refine(ids => new Set(ids).size === ids.length),
  lockedIntervals: z.array(z.strictObject({ fromMarkerId: MarkerId, toMarkerId: MarkerId })).max(24).default([]),
});
export type EnsembleRhythmSelection = z.input<typeof EnsembleRhythmSelectionSchema>;
