import { z } from 'zod';
import { IdSchema } from './common';

const Frame = z.int().nonnegative().max(100_000);
export const AppearanceTurnInputSchema = z.strictObject({
  layerId: IdSchema, skinId: IdSchema.optional(), switchFrame: Frame, endFrame: Frame,
  supports: z.array(z.strictObject({ boneId: IdSchema, layerId: IdSchema, markId: IdSchema })).min(1).max(2),
  grip: z.strictObject({ handBoneId: IdSchema, propLayerId: IdSchema, markId: IdSchema }),
  look: z.strictObject({ headBoneId: IdSchema, targetLayerId: IdSchema,
    frontAxisDeg: z.number().min(-180).max(180), turnedAxisDeg: z.number().min(-180).max(180) }),
  retime: z.strictObject({ switchEventId: IdSchema, restoreEventId: IdSchema,
    oldSwitchFrame: Frame, oldEndFrame: Frame }).optional(),
});
export type AppearanceTurnInput = z.infer<typeof AppearanceTurnInputSchema>;
