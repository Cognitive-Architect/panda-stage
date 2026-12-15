import { z } from 'zod';
import { RehearsalSelectorSchema } from './desktop-automation-rehearsal-api';

export const MAX_DIRECTOR_RECEIPT_BYTES = 256 * 1024;
const ChangeSchema = z.strictObject({
  path: z.array(RehearsalSelectorSchema).min(3).max(32),
  before: z.json().optional(),
  after: z.json().optional(),
  semantics: z.strictObject({ before: z.string().nullable(), after: z.string().nullable() }).optional(),
}).refine(change => {
  const [root, shot] = change.path;
  return root && 'field' in root && root.field === 'shots' && shot && 'id' in shot &&
    change.path.every((part, index) => {
      if (!('track' in part)) return true;
      const owner = change.path[index - 1];
      return owner && 'field' in owner && owner.field === 'tracks';
    });
}, 'The receipt must target an existing Shot.');
export const DirectorReceiptSchema = z.strictObject({
  id: z.uuid(),
  title: z.string().trim().min(1).max(160),
  shotIds: z.array(z.uuid()).min(1).max(32),
  changes: z.array(ChangeSchema).min(1).max(512),
  capture: z.strictObject({
    sessionId: z.uuid(),
    instanceId: z.number().int().nonnegative(),
    beforeRevision: z.number().int().nonnegative(),
    afterRevision: z.number().int().positive(),
  }).refine(capture => capture.afterRevision > capture.beforeRevision).optional(),
}).refine(receipt => receipt.changes.every(change => {
  const shot = change.path[1];
  return shot && 'id' in shot && receipt.shotIds.includes(shot.id);
}), 'Changes must match the reviewed Shot scope.');
export type DirectorReceipt = z.infer<typeof DirectorReceiptSchema>;
const session = z.strictObject({ sessionId: z.uuid(), projectId: z.uuid(), instanceId: z.number().int().nonnegative() });
export const DesktopDirectorCommandSchema = z.strictObject({
  name: z.literal('director.review'), session, expectedRevision: z.number().int().nonnegative(),
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('detail'), reviewId: z.uuid(), comparisonJobId: z.uuid().optional(),
      includeRetainedStill: z.boolean().optional() }),
    z.strictObject({ kind: z.literal('retain-still'), reviewId: z.uuid(), comparisonJobId: z.uuid(),
      shotTimeMs: z.number().int().nonnegative() }),
    z.strictObject({ kind: z.literal('reverse'), reviewId: z.uuid() }),
  ]),
});
