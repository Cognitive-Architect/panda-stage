import { z } from 'zod';
import { IdSchema } from './common';

const frame = z.int().min(0).max(100_000);
export const DoorGripInputSchema = z.strictObject({
  shotId: IdSchema, doorLayerId: IdSchema, actorLayerId: IdSchema, sourceEventId: IdSchema,
  hingeMarkId: IdSchema, gripMarkId: IdSchema, handBoneId: IdSchema,
  gripFrame: frame, handoffFrame: frame, releaseFrame: frame, recoveryFrame: frame,
});
export type DoorGripInput = z.infer<typeof DoorGripInputSchema>;

// Authoring receipt only. Rendering reads ordinary hierarchy and action keys.
export const DoorGripReceiptSchema = DoorGripInputSchema.omit({ shotId: true, doorLayerId: true }).extend({
  actionId: IdSchema, eventId: IdSchema, releaseMarkerId: IdSchema,
  restoreKeyAdded: z.boolean(),
  generatedDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
