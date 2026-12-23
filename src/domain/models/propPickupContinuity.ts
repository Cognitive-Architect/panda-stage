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


export const PropPickupComparisonSchema = PropPickupContinuitySchema.extend({
  outgoingHand: PropPickupContinuitySchema.shape.incomingHand,
  pickupFrame: z.int().min(3).max(86_400),
}).refine(input => input.pickupFrame > input.landingFrame, 'The authored pickup must follow the missed landing.');
export type PropPickupComparison = z.infer<typeof PropPickupComparisonSchema>;

/** Identifies one separately adopted native take; no second motion/history store. */
export const PropPickupSelectionSchema = z.strictObject({
  input: PropPickupComparisonSchema,
  takeId: IdSchema,
  originalTakeId: IdSchema,
  takeDigest: z.string().regex(/^[a-f0-9]{64}$/),
  sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
