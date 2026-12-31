import { z } from 'zod';
import { ExportPreparationRequestSchema, ExportScopeSchema } from './export-preparation-types';
import { ExportCacheActionSchema, ExportCachePolicySchema } from './export-cache';
import { IdleModeSchema, IdleRenderActionSchema } from './export-idle';
import { MAX_EXPORT_SEGMENT_COUNT } from './export-production-check';

const context = ExportPreparationRequestSchema.pick({
  projectRoot: true, projectId: true, openInstanceId: true, revision: true,
});
export const ExportResourceRequestSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('drawing'), jobId: z.uuid(), mode: IdleModeSchema }),
  z.strictObject({ operation: z.literal('foreground'), context: context.omit({ revision: true }), active: z.boolean() }),
  z.strictObject({ operation: z.literal('idle'), context, action: IdleRenderActionSchema }),
  z.strictObject({ operation: z.literal('cache'), context, action: ExportCacheActionSchema }),
]);
export type ExportResourceRequest = z.infer<typeof ExportResourceRequestSchema>;
export type ExportResourceContext = z.infer<typeof context>;

const count = z.number().int().nonnegative();
// Project only fields used in the workbench. No file paths, raw diagnostics or project data.
const idle = z.object({
  enabled: z.boolean().optional(),
  phase: z.enum(['inactive', 'cancelled', 'waiting', 'preparing', 'rendering', 'paused', 'ready', 'partial', 'skipped', 'failed']),
  pressure: z.object({ memoryBytes: count.nullable(), diskBytes: count.nullable(), state: z.enum(['normal', 'low-memory', 'low-disk', 'unknown', 'recovering']) }).optional(),
  reclaimed: z.object({ expiredCandidates: count, cacheBytes: count,
    cacheStatus: z.enum(['unsupported-no-exclusive-owner', 'not-removed', 'removed-owned-pixels']) }).optional(),
  mode: IdleModeSchema.optional(), scope: ExportScopeSchema.optional(), revision: count.optional(),
  preparingScope: ExportScopeSchema.optional(), waitingRecordingShots: count.optional(),
  completedFrames: count.optional(), totalFrames: count.optional(),
  interruptions: count.optional(), journaledPrefixFrames: count.optional(),
  sealedSegmentProgress: z.object({ revision: count, verifiedFrames: count,
    basis: z.literal('last-native-cache-verification'),
    ranges: z.array(z.object({ shotId: z.uuid().optional(), fromFrame: count,
      endFrameExclusive: count, source: z.enum(['retained', 'restored']) })).max(MAX_EXPORT_SEGMENT_COUNT),
  }).optional(),
  prediction: z.object({
    limit: count.max(2), pendingSlots: count.max(2), hitSlots: count, hitFrames: count, unusedSlots: count, unusedFrames: count,
  }).optional(),
  timing: z.object({
    finishedAttemptMs: count, interruptedAttemptMs: count, skippedOrFailedMs: count,
    lastInterruptDrainMs: count.optional(),
  }).optional(),
  result: z.object({ reason: z.string().max(120).optional() }).optional(),
});
const cache = z.object({
  policy: ExportCachePolicySchema, writable: z.boolean(), rendererReady: z.boolean(),
  encodedBytes: count, projectBytes: count, frameBytes: count, pixelBytes: count, productionBytes: count.optional(),
  removedBytes: count, failed: count, availableBytes: count,
});
export const ExportResourceResponseSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('drawing'), accepted: z.boolean() }),
  z.strictObject({ kind: z.literal('foreground'), accepted: z.boolean() }),
  z.strictObject({ kind: z.literal('idle'), data: idle }),
  z.strictObject({ kind: z.literal('cache'), data: cache }),
  z.strictObject({ kind: z.literal('error'), problem: z.enum(['BUSY', 'STALE', 'UNAVAILABLE']) }),
]);
export type ExportResourceResponse = z.infer<typeof ExportResourceResponseSchema>;
export type ExportIdleStatus = z.infer<typeof idle>;
export type ExportCacheStatus = z.infer<typeof cache>;
