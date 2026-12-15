import { z } from 'zod';
import { RehearsalChangeSchema } from './desktop-automation-rehearsal-api';

export const MAX_DIRECTOR_RECEIPT_BYTES = 256 * 1024;
export const DirectorReceiptSchema = z.strictObject({
  id: z.uuid(),
  title: z.string().trim().min(1).max(160),
  shotIds: z.array(z.uuid()).min(1).max(32),
  changes: z.array(RehearsalChangeSchema).min(1).max(512),
  capture: z.strictObject({
    sessionId: z.uuid(),
    instanceId: z.number().int().nonnegative(),
    beforeRevision: z.number().int().nonnegative(),
    afterRevision: z.number().int().positive(),
  }).refine(capture => capture.afterRevision > capture.beforeRevision).optional(),
}).refine(receipt => receipt.changes.every(change => {
  const [root, shot] = change.path;
  if (!root || !('field' in root)) return false;
  if (root.field !== 'shots') return true;
  return Boolean(shot && 'id' in shot && receipt.shotIds.includes(shot.id));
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
