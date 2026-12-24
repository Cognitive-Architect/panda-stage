import { z } from 'zod';
import { MillisecondsSchema } from './common';

const ProtectedRange = z.strictObject({ startMs: MillisecondsSchema, endMs: MillisecondsSchema })
  .refine(range => range.endMs > range.startMs, '保护区间需要正时长。');

const GripPoint = z.strictObject({
  layerId: z.uuid(), partId: z.string().min(1), x: z.number().min(0).max(1), y: z.number().min(0).max(1),
});
export const OccurrenceGripProofSchema = z.strictObject({
  baselineTakeId: z.uuid(), candidateTakeId: z.uuid(),
  handPoint: GripPoint, propPoint: GripPoint,
  gripStartFrame: z.number().int().nonnegative(), releaseFrame: z.number().int().positive(),
  checkDigest: z.string().regex(/^[a-f0-9]{64}$/),
  manualVisibleMark: z.literal(true),
  visibleHandMarkId: z.uuid().optional(),
}).refine(row => row.releaseFrame > row.gripStartFrame && row.baselineTakeId !== row.candidateTakeId);
export type OccurrenceGripProof = z.infer<typeof OccurrenceGripProofSchema>;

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
  gripProof: OccurrenceGripProofSchema.optional(),
  protectedRanges: z.array(ProtectedRange).max(100).optional(),
}).refine(scope => scope.endMs > scope.startMs, '授权区间需要正时长。');
export type OccurrenceKeyReworkInput = z.infer<typeof OccurrenceKeyReworkInputSchema>;
