import { z } from 'zod';
import { IdSchema, NameSchema } from './common';

const method = z.enum(['cover', 'close', 'cut', 'sound', 'borrow']);
const scope = z.enum(['identity', 'look', 'place', 'acting', 'part', 'actor', 'shot']);
const pick = z.strictObject({
  layerId: IdSchema, sourceLayerId: IdSchema.optional(), partId: IdSchema.optional(),
  fields: z.array(scope.exclude(['shot'])).min(1),
});
export const ShotMixLockSchema = z.strictObject({
  layerId: IdSchema.optional(), partId: IdSchema.optional(), scope: scope.optional(),
  text: z.string().trim().min(1).max(180).optional(),
  fromFrame: z.int().nonnegative().optional(), untilFrame: z.int().positive().optional(),
});
export const ShotMixInputSchema = z.strictObject({
  source: z.strictObject({ kind: z.enum(['take','shot']), id: IdSchema }),
  all: z.boolean().optional(), picks: z.array(pick).optional(),
  locks: z.array(ShotMixLockSchema).optional(),
  missing: z.strictObject({ name: NameSchema, prefer: z.enum(['effect', 'work']).optional(),
    method: method.optional(), layerId: IdSchema.optional(), helperId: IdSchema.optional(),
    imageAssetId: IdSchema.optional(),
    audioAssetId: IdSchema.optional(), offsetMs: z.int().nonnegative().optional(), fromFrame: z.int().nonnegative().optional(), untilFrame: z.int().positive().optional(),
  }).optional(),
});
export const ShotMixReceiptSchema = ShotMixInputSchema.extend({
  sourceName: NameSchema, signature: z.string().regex(/^[a-f0-9]{64}$/), affected: z.array(IdSchema),
  sounds: z.array(z.strictObject({ id: IdSchema, version: z.string().optional() })).optional(),
  reasons: z.array(z.string()), images: z.array(z.strictObject({ id: IdSchema, version: z.string().optional() })),
});
export type ShotMixInput = z.infer<typeof ShotMixInputSchema>;
export type ShotMixLock = z.infer<typeof ShotMixLockSchema>;
export type ShotMixScope = z.infer<typeof scope>;
