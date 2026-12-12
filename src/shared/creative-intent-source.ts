import { z } from 'zod';

export const CreativeIntentSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('audio'), assetId: z.uuid(), offsetMs: z.number().int().nonnegative().optional(), shorten: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('action'), actionId: z.uuid() }),
  z.strictObject({ kind: z.literal('preset'), presetId: z.enum(['enter-left', 'enter-right', 'scale-emphasis', 'shake', 'fade-in', 'fade-out']) }),
  z.strictObject({ kind: z.literal('motion'), presetId: z.uuid() }),
  z.strictObject({ kind: z.literal('recipe'), recipeId: z.uuid() }),
  z.strictObject({ kind: z.literal('segment'), segmentId: z.uuid() }),
]);
export type CreativeIntentSource = z.infer<typeof CreativeIntentSourceSchema>;
