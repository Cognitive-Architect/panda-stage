import { z } from 'zod';
import { MillisecondsSchema } from './common';

const ProtectedRange = z.strictObject({ startMs: MillisecondsSchema, endMs: MillisecondsSchema })
  .refine(range => range.endMs > range.startMs, '保护区间需要正时长。');

/** Source-local timing; an exact editorial occurrence fixes its output mapping. */
export const OccurrenceKeyReworkInputSchema = z.strictObject({
  projectId: z.uuid(),
  sequenceId: z.uuid(),
  occurrenceId: z.uuid(),
  shotId: z.uuid(),
  layerId: z.uuid(),
  property: z.literal('transform.offsetX'),
  keyTimeMs: MillisecondsSchema,
  startMs: MillisecondsSchema,
  endMs: MillisecondsSchema,
  value: z.number().finite(),
  protectedRanges: z.array(ProtectedRange).max(100).optional(),
}).refine(scope => scope.endMs > scope.startMs, '授权区间需要正时长。');
export type OccurrenceKeyReworkInput = z.infer<typeof OccurrenceKeyReworkInputSchema>;
