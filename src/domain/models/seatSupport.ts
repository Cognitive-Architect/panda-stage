import { z } from 'zod';
import { IdSchema } from './common';

const frame = z.int().min(0).max(100_000);
export const SeatSupportInputSchema = z.strictObject({
  shotId: IdSchema, layerId: IdSchema, seatLayerId: IdSchema,
  hipMarkId: IdSchema, backMarkId: IdSchema, seatMarkId: IdSchema, chairBackMarkId: IdSchema,
  approachFrame: frame, sitFrame: frame, releaseFrame: frame, recoveryFrame: frame,
  reaction: z.enum(['stumble', 'hover']),
  reactionDelayFrames: z.int().min(0).max(96),
  fallDistance: z.number().min(0).max(240).optional(),
  leanDeg: z.number().min(-50).max(50).optional(),
  limbs: z.array(z.strictObject({ boneId: IdSchema, layerId: IdSchema, markId: IdSchema,
    phase: z.enum(['seated', 'reaction']),
  })).max(4).optional(),
});
export type SeatSupportInput = z.infer<typeof SeatSupportInputSchema>;
