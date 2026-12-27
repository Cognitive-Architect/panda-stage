import { z } from 'zod';
import { IdSchema } from './common';

const Time = z.number().int().nonnegative().safe();

/** Stable cross-cut subject identity: camera, unique shared image asset, or unique shared character. */
export const EditorialCutContinuitySubjectKeySchema = z.string().regex(
  /^(camera|(?:asset|character):[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/u,
  '请选择明确的机位、同源素材或同角色跨切对象。',
);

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
