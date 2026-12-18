import { z } from 'zod';
import { IdSchema } from './common';

const Ms = z.int().nonnegative().max(86_400_000);
export const ImpactReworkLocatorSchema = z.strictObject({
  projectId: IdSchema, sequenceId: IdSchema, occurrenceId: IdSchema, shotId: IdSchema, takeId: IdSchema.optional(),
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  sequenceTimeMs: Ms, sourceTimeMs: Ms, startMs: Ms, endMs: Ms, sourceInMs: Ms, sourceOutMs: Ms,
  rate: z.number().min(0.125).max(8), reverse: z.boolean(),
});
export type ImpactReworkLocator = z.infer<typeof ImpactReworkLocatorSchema>;
export const ImpactReworkProtectionSchema = z.strictObject({
  label: z.string().trim().min(1).max(80), kind: z.enum(['picture', 'sound', 'both']), startMs: Ms, endMs: Ms,
}).refine(row => row.endMs > row.startMs, '请指定有效的保护区间。');
export type ImpactReworkProtection = z.infer<typeof ImpactReworkProtectionSchema>;

export const ImpactReworkEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('sound'), clipId: IdSchema, expectedAssetId: IdSchema, expectedAssetSha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(), assetId: IdSchema }),
  z.strictObject({ kind: z.literal('slap'), actorLayerId: IdSchema, handBoneId: IdSchema, tableLayerId: IdSchema,
    supportMarkId: IdSchema, markerId: IdSchema, cueId: IdSchema, cupLayerId: IdSchema.optional(),
    strength: z.enum(['soft', 'medium', 'strong']), delayFrames: z.int().min(-3).max(3),
  }),
]);
export type ImpactReworkEdit = z.infer<typeof ImpactReworkEditSchema>;
