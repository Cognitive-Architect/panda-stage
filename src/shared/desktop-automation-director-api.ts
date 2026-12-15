import { z } from 'zod';

export const MAX_DIRECTOR_RECEIPT_BYTES = 256 * 1024;
const SelectorSchema = z.union([
  z.strictObject({ field: z.string().min(1).max(100).refine(field => !['__proto__', 'constructor', 'prototype'].includes(field)) }),
  z.strictObject({ id: z.string().min(1).max(100) }),
  z.strictObject({ timeMs: z.number().nonnegative() }),
]);
const ChangeSchema = z.strictObject({
  path: z.array(SelectorSchema).min(3).max(32),
  before: z.json().optional(),
  after: z.json().optional(),
}).refine(change => {
  const [root, shot] = change.path;
  return root && 'field' in root && root.field === 'shots' && shot && 'id' in shot;
}, 'The receipt must target an existing Shot.');
export const DirectorReceiptSchema = z.strictObject({
  id: z.uuid(),
  title: z.string().trim().min(1).max(160),
  shotIds: z.array(z.uuid()).min(1).max(32),
  changes: z.array(ChangeSchema).min(1).max(512),
}).refine(receipt => receipt.changes.every(change => {
  const shot = change.path[1];
  return shot && 'id' in shot && receipt.shotIds.includes(shot.id);
}), 'Changes must match the reviewed Shot scope.');
export type DirectorReceipt = z.infer<typeof DirectorReceiptSchema>;
const session = z.strictObject({ sessionId: z.uuid(), projectId: z.uuid(), instanceId: z.number().int().nonnegative() });
export const DesktopDirectorCommandSchema = z.strictObject({
  name: z.literal('director.review'), session, expectedRevision: z.number().int().nonnegative(),
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('detail'), reviewId: z.uuid() }),
    z.strictObject({ kind: z.literal('reverse'), reviewId: z.uuid() }),
  ]),
});
