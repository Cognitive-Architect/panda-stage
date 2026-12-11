import { z } from 'zod';
import { IdSchema, MillisecondsSchema, NameSchema } from './common';

const StepRange = { name: NameSchema, startMs: MillisecondsSchema, endMs: MillisecondsSchema };
const CreativeActionBindingStepSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('event'), ...StepRange, eventId: IdSchema }),
  z.strictObject({ kind: z.literal('keyframes'), ...StepRange, restoreAtMs: MillisecondsSchema.nullable() }),
]).refine(step => step.startMs < step.endMs &&
  (step.kind !== 'keyframes' || step.restoreAtMs === null || step.restoreAtMs > step.endMs));

/**
 * Read-only provenance of one accepted motion/recipe arrangement on its owner Layer.
 * Steps record what was written at confirmation; later key or event edits still own
 * playback. IDs are historical, not dependencies on a live event or reusable source.
 */
export const CreativeActionBindingSchema = z.strictObject({
  id: IdSchema,
  name: NameSchema,
  sourceName: NameSchema,
  requestedStartMs: MillisecondsSchema,
  requestedEndMs: MillisecondsSchema,
  steps: z.array(CreativeActionBindingStepSchema).min(1).max(32),
}).refine(binding => binding.requestedStartMs < binding.requestedEndMs && binding.steps.every(step =>
  step.startMs >= binding.requestedStartMs && step.endMs <= binding.requestedEndMs &&
  (step.kind !== 'keyframes' || step.restoreAtMs === null || step.restoreAtMs <= binding.requestedEndMs)));

export type CreativeActionBinding = z.infer<typeof CreativeActionBindingSchema>;
