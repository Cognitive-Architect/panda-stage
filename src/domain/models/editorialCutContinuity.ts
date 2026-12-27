import { z } from 'zod';
import { IdSchema } from './common';

const Time = z.number().int().nonnegative().safe();

/** Member IDs are scoped to the shared scene, even if two members use the same image. */
export const EditorialCutContinuitySubjectKeySchema = z.union([
  z.literal('camera'),
  z.templateLiteral(['asset:', IdSchema]),
  z.templateLiteral(['character:', IdSchema]),
  z.templateLiteral(['member:', IdSchema, ':', IdSchema]),
], { error: '请选择明确的机位、布景成员、同源素材或同角色跨切对象。' });

export const EditorialCutContinuityApprovalSchema = z.strictObject({
  projectId: IdSchema,
  sequenceId: IdSchema,
  leftOccurrenceId: IdSchema,
  rightOccurrenceId: IdSchema,
  leftShotId: IdSchema,
  rightShotId: IdSchema,
  leftTakeId: IdSchema.nullable(),
  rightTakeId: IdSchema.nullable(),
  leftSourceTimeMs: Time,
  rightSourceTimeMs: Time,
  subjectKey: EditorialCutContinuitySubjectKeySchema,
  scopeDigest: z.hash('sha256'),
  reason: z.string().trim().min(1).max(240),
});

export type EditorialCutContinuityApproval = z.infer<typeof EditorialCutContinuityApprovalSchema>;
