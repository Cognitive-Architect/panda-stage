import { z } from 'zod';
import { IdSchema } from './common';

const frame = z.int().min(0).max(100_000);
export const CharacterReachInputSchema = z.strictObject({
  shotId: IdSchema, layerId: IdSchema, handBoneId: IdSchema, sourceEventId: IdSchema,
  targetLayerId: IdSchema, gripMarkId: IdSchema,
  approachFrame: frame, contactFrame: frame, recoveryFrame: frame,
  posture: z.enum(['standing', 'seated']),
  protectedBoneIds: z.array(IdSchema).max(64).optional(),
  /** Explicit body-shift allowance in character-space units, never a stretch. */
  maxBodyShift: z.number().min(0).max(240).optional(),
  /** Opt-in bounded native walk before the reach, with a return to the prior blocking. */
  walkApproach: z.strictObject({ startFrame: frame, endFrame: frame,
    distance: z.number().positive().max(240),
    /** Authored initial sole markers and explicit finite ground segment. */
    ground: z.strictObject({ layerId: IdSchema, markId: IdSchema,
      leftMarkerId: IdSchema, rightMarkerId: IdSchema }).optional() }).optional(),
});
export type CharacterReachInput = z.infer<typeof CharacterReachInputSchema>;
