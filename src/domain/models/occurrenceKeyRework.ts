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
export const OccurrenceSingleKeyReworkInputSchema = z.strictObject({
  projectId: z.uuid(),
  sequenceId: z.uuid(),
  occurrenceId: z.uuid(),
  shotId: z.uuid(),
  layerId: z.uuid(),
  property: z.literal('transform.offsetX'),
  keyTimeMs: MillisecondsSchema,
  targetTimeMs: MillisecondsSchema.optional(),
  startMs: MillisecondsSchema,
  endMs: MillisecondsSchema,
  value: z.number().finite(),
  gripProof: OccurrenceGripProofSchema.optional(),
  protectedRanges: z.array(ProtectedRange).max(100).optional(),
}).refine(scope => scope.endMs > scope.startMs, '授权区间需要正时长。')
  .refine(scope => scope.targetTimeMs === undefined || !scope.gripProof, '持握滑动返工不支持改时。');
export type OccurrenceSingleKeyReworkInput = z.infer<typeof OccurrenceSingleKeyReworkInputSchema>;

const MotionReworkItem = z.strictObject({
  kind: z.literal('motion'), layerId: z.uuid(),
  keys: z.array(z.strictObject({ timeMs: MillisecondsSchema, value: z.number().finite() })).min(1).max(24)
    .refine(keys => keys.every((key, i) => i === 0 || key.timeMs > keys[i - 1]!.timeMs)),
});
const ExpressionReworkItem = z.strictObject({
  kind: z.literal('expression'), layerId: z.uuid(), eventId: z.uuid(), expressionId: z.uuid(),
});
export const OccurrenceSelectionReworkInputSchema = z.strictObject({
  projectId: z.uuid(), sequenceId: z.uuid(), occurrenceId: z.uuid(), shotId: z.uuid(),
  property: z.literal('selection'), layerId: z.uuid(), keyTimeMs: MillisecondsSchema,
  startMs: MillisecondsSchema, endMs: MillisecondsSchema,
  protectedRanges: z.array(ProtectedRange).max(100).optional(),
  gripProof: z.never().optional(), value: z.never().optional(),
  items: z.array(z.discriminatedUnion('kind', [MotionReworkItem, ExpressionReworkItem])).min(1).max(8),
}).refine(scope => scope.endMs > scope.startMs && scope.keyTimeMs >= scope.startMs && scope.keyTimeMs < scope.endMs &&
  scope.items.some(item => item.layerId === scope.layerId) && new Set(scope.items.map(item =>
    item.kind === 'motion' ? 'motion:' + item.layerId : 'expression:' + item.eventId)).size === scope.items.length,
'请选择不重复的确切对象和授权区间。');
export type OccurrenceSelectionReworkInput = z.infer<typeof OccurrenceSelectionReworkInputSchema>;
export const OccurrenceKeyReworkInputSchema = z.union([OccurrenceSingleKeyReworkInputSchema, OccurrenceSelectionReworkInputSchema]);
export type OccurrenceKeyReworkInput = z.infer<typeof OccurrenceKeyReworkInputSchema>;
