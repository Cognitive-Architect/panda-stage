import { z } from 'zod';
import { ProjectSaveRequestSchema } from './project-api';

const RequestIdSchema = z.string().trim().min(1).max(200);

export const NativeCloseSyncRequestSchema = z
  .object({
    requestId: RequestIdSchema,
    // A final freshness probe belongs to the already approved sync attempt.
    recheckOf: RequestIdSchema.optional(),
    // Only Main can acknowledge a committed native save. Undo may already
    // have changed the editor, so include the exact saved snapshot.
    saved: ProjectSaveRequestSchema.extend({ openInstanceId: z.number().int().positive() }).optional(),
  })
  .strict();

export const NativeCloseSyncResponseSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      requestId: RequestIdSchema,
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      requestId: RequestIdSchema,
      error: z.string().trim().min(1).max(2_000),
    })
    .strict(),
]);

export type NativeCloseSyncRequest = z.infer<
  typeof NativeCloseSyncRequestSchema
>;
export type NativeCloseSyncResponse = z.infer<
  typeof NativeCloseSyncResponseSchema
>;
