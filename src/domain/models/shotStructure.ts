import { z } from 'zod';
import { ShotSchema } from './shot';
import { IdSchema, MillisecondsSchema } from './common';

const Signature = z.string().regex(/^[0-9a-f]{64}$/);
export const ShotSplitReceiptSchema = z.strictObject({
  id: IdSchema, leftId: IdSchema, rightId: IdSchema, cutMs: MillisecondsSchema,
  original: ShotSchema, leftSignature: Signature, rightSignature: Signature,
  splitPairs: z.array(z.strictObject({ sequenceId: IdSchema, leftReferenceId: IdSchema, rightReferenceId: IdSchema })).max(4096),
});
