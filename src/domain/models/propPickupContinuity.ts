import { z } from 'zod';
import { IdSchema } from './common';

export const PropPickupContinuitySchema = z.strictObject({
  sequenceId: IdSchema, outgoingOccurrenceId: IdSchema, incomingOccurrenceId: IdSchema,
  sourceId: IdSchema, outcomeLabel: z.string().trim().min(1).max(120),
  outgoingPropId: IdSchema, incomingPropId: IdSchema,
  landingFrame: z.int().min(2).max(100_000),
  ground: z.strictObject({ layerId: IdSchema, markId: IdSchema }),
  incomingHand: z.strictObject({ actorLayerId: IdSchema, handBoneId: IdSchema, gripMarkId: IdSchema }),
  outgoingHand: z.strictObject({ actorLayerId: IdSchema, handBoneId: IdSchema, gripMarkId: IdSchema }).optional(),
});
export type PropPickupContinuity = z.infer<typeof PropPickupContinuitySchema>;
