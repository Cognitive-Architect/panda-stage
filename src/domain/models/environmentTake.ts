import { z } from 'zod';

const clock = { from: z.int().nonnegative(), until: z.int().positive().optional() };
const plates = z.enum(['furnishing', 'damage', 'people', 'decor']);
export const EnvironmentCueSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...clock, kind: z.literal('weather'), value: z.enum(['rain','snow']),
    x: z.number(), y: z.number(), width: z.number().positive().max(4000), height: z.number().positive().max(4000) }),
  z.strictObject({ ...clock, kind: z.literal('time'), value: z.enum(['night','morning','evening']), layerId: z.uuid() }),
  z.strictObject({ ...clock, kind: z.literal('light'), value: z.enum(['dim','bright','warm']), layerId: z.uuid() }),
  z.strictObject({ ...clock, kind: plates, layerId: z.uuid(), visible: z.boolean(), swapWith: z.uuid().optional() }),
]);
export const EnvironmentTakeSchema = z.strictObject({
  cues: z.array(EnvironmentCueSchema).min(1).max(64), protectedIds: z.array(z.uuid()).default([]),
  criticalIds: z.array(z.uuid()).default([]),
});
export const EnvironmentReceiptSchema = EnvironmentTakeSchema.extend({
  applied: z.array(z.int()), images: z.array(z.strictObject({ id: z.uuid(), version: z.string().optional(), graded: z.boolean().optional() })),
  held: z.array(z.strictObject({ index: z.int().nonnegative(), reason: z.string() })).optional(),
  reasons: z.array(z.string()),
});
export type EnvironmentCue = z.infer<typeof EnvironmentCueSchema>;
export type EnvironmentTake = z.infer<typeof EnvironmentTakeSchema>;
