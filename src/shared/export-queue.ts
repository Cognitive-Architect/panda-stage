import { SeriesAudioFileSchema, SeriesAudioBusSchema } from './series-audio-delivery';
import { SeriesDeliveryTagSchema } from './series-delivery-api';
import { DeliveryProvenanceActionSchema, DeliveryProvenanceResultSchema, DeliveryReviewRangeSchema, DELIVERY_REVIEW_RANGE_CAPACITY } from './delivery-provenance';
import { z } from 'zod';
import { ActorDeliveryBatchSchema, ActorDeliverySegmentSchema } from './actor-delivery';
import { ExportOutputConfigurationSchema, ExportRenderSettingsSchema } from './export-output-profile';
import { DialogueSilenceSchema } from './dialogue-silence';
import { DeliveryCopySchema, DeliveryFormatSchema, DeliveryOptionsSchema, DeliveryPurposeSchema, DeliveryMutedRolesSchema } from './export-delivery';
import { ExportTargetSchema } from './desktop-export-target';
import { ExportExecutionWorkSchema, ExportSegmentEvidenceSchema, ExportCaptureWorkSchema, ExportDeliveryTimingSchema, ExportFrameWorkSchema, RasterDecisionsSchema, SegmentRecoveryRangesSchema, SegmentRedrawReasonsSchema } from './export-production-check';
import { DeliveryMediaSchema, ReviewResultSchema, ReviewTargetSchema, ReviewWorkSchema } from './export-review';
import { ExportPreparationCameraModeSchema, ExportScopeSchema, PngSequenceOptionsSchema, ExportOutputTargetIdentitySchema, ExportPreparationIssueSchema } from './export-preparation-types';
import { CompositionExportSelectionSchema } from './composition-export';
import { DesktopLocalProjectPathSchema } from './structured-script-input';

export const QueueSubmissionSchema = z.strictObject({
  jobId: z.uuid(), outputPath: DesktopLocalProjectPathSchema, target: ExportTargetSchema,
  cameraMode: ExportPreparationCameraModeSchema.optional(), startPaused: z.boolean().optional(),
  edition: DeliveryOptionsSchema.optional(),
  purpose: DeliveryPurposeSchema.optional(),
  actorDelivery: ActorDeliverySegmentSchema.optional(),
  series: SeriesDeliveryTagSchema.optional(),
});
export type QueueSubmission = z.infer<typeof QueueSubmissionSchema>;

export const QueueActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('list'), batchId: z.uuid().optional(), offset: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(100).optional() }),
  z.strictObject({ kind: z.literal('status'), jobId: z.uuid() }),
  z.strictObject({ kind: z.literal('move'), jobId: z.uuid(), before: z.uuid().nullable() }),
  z.strictObject({ kind: z.literal('series-urgency'), jobId: z.uuid(), batchId: z.uuid(), urgent: z.boolean() }),
  z.strictObject({ kind: z.literal('pause'), jobId: z.uuid().optional() }),
  z.strictObject({ kind: z.literal('resume'), jobId: z.uuid().optional() }),
  z.strictObject({ kind: z.literal('retry'), jobId: z.uuid(), acceptVisualChange: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal('cancel'), jobId: z.uuid() }),
  z.strictObject({ kind: z.literal('dismiss'), jobId: z.uuid() }),
  z.strictObject({ kind: z.literal('preferences'), resumeOnStartup: z.boolean() }),
]);
export type QueueAction = z.infer<typeof QueueActionSchema>;

export const QueueItemSchema = z.strictObject({
  visualContract: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  jobId: z.uuid(), signature: z.string().regex(/^[a-f0-9]{64}$/u), snapshotId: z.uuid().optional(),
  projectId: z.uuid(), projectName: z.string(), revision: z.number().int().nonnegative(),
  capturedAt: z.string().datetime(), submittedAt: z.string().datetime().optional(), dirty: z.boolean(), outputPath: z.string(), format: z.string(),
  state: z.enum(['preparing', 'queued', 'paused', 'running', 'failed', 'completed', 'cancelled', 'attention']),
  purpose: DeliveryPurposeSchema.optional(),
  // A preparing receipt has no frozen specification yet. Old receipts remain readable.
  deliverySpec: z.strictObject({
    scope: ExportScopeSchema,
    renderSettings: ExportRenderSettingsSchema,
    cameraMode: ExportPreparationCameraModeSchema,
    presentationId: z.uuid().optional(),
    pngSequence: PngSequenceOptionsSchema.optional(),
    composition: CompositionExportSelectionSchema.optional(),
    audioBus: SeriesAudioBusSchema.optional(),
    mutedRoles: DeliveryMutedRolesSchema.optional(),
    mediaFiles: z.number().int().nonnegative(),
  }).optional(),
  series: SeriesDeliveryTagSchema.optional(),
  actorDelivery: ActorDeliverySegmentSchema.optional(),
  actorProjectRoot: DesktopLocalProjectPathSchema.optional(),
  actorOutput: ExportOutputConfigurationSchema.optional(),
  actorPreparationIssue: ExportPreparationIssueSchema.optional(),
  seriesUrgentNext: z.literal(true).optional(),
  retargets: z.array(z.strictObject({ operationId: z.uuid(), fingerprint: z.string(), requestedPath: z.string(),
    sourceMode: z.enum(['frozen', 'reprepare']), state: z.enum(['applying', 'applied', 'failed']),
    sourceUpdatedAt: z.string().optional(), message: z.string().optional(),
  })).max(32).optional(),
  preparationFailures: z.array(z.strictObject({ reason: z.string().max(500),
    recoveredAt: z.string().datetime() })).optional(),
  released: z.boolean().optional(), attempts: z.number().int().nonnegative(), reason: z.string().max(500).optional(),
  hasStarted: z.boolean().optional(),
  work: ReviewWorkSchema.optional(), sourceJobId: z.uuid().optional(), review: ReviewResultSchema.optional(),
  deliveryRangeReview: z.strictObject({ version: z.number().int().nonnegative(), declarations: z.array(DeliveryReviewRangeSchema).max(DELIVERY_REVIEW_RANGE_CAPACITY) }).optional(),
  sourceIdentity: ExportOutputTargetIdentitySchema.optional(), stemMedia: SeriesAudioFileSchema.optional(), media: DeliveryMediaSchema.optional(),
  completedAt: z.string().datetime().optional(), totalFrames: z.number().int().nonnegative().optional(),
  completedFrames: z.number().int().nonnegative().optional(),
  stats: z.strictObject({ elapsedMs: z.number(), renderedFrames: z.number(), encoderInputFrames: z.number(),
    encodedReuseFrames: z.number(), route: z.string(),
    visualReuseFrames: z.number().int().nonnegative().optional(),
    shotDrawCounts: z.array(z.strictObject({ shotId: z.string(), shotName: z.string().optional(),
      paintedFrames: z.number().int().nonnegative() })).max(64).optional(),
    rasterDecisions: RasterDecisionsSchema.optional(), checkpointFrames: z.number().int().nonnegative().optional(),
    encodedSegmentsReused: z.number().int().nonnegative().optional(), segmentRedrawReasons: SegmentRedrawReasonsSchema.optional(),
    segmentEvidence: ExportSegmentEvidenceSchema.optional(), segmentRecoveryRanges: SegmentRecoveryRangesSchema.optional(), repeatedSegmentFrames: z.number().int().nonnegative().optional(),
    discardedCaptures: z.number().int().nonnegative().optional(), encoderInputBytes: z.number().nonnegative().optional(),
    soundtrack: z.enum(['reused', 'mixed']).optional(),
    avMux: z.enum(['performed', 'unchanged-edition', 'not-needed']).optional(),
    checkpoint: z.string().optional(), fallbacks: z.array(z.string()).optional(),
    intervals: z.record(z.string(), z.number().nonnegative()).optional(),
    publishedMs: z.number().nonnegative().optional(),
    captureWork: ExportCaptureWorkSchema.optional(), deliveryTiming: ExportDeliveryTimingSchema.optional(),
    frameWork: ExportFrameWorkSchema.optional(), executionWork: ExportExecutionWorkSchema.optional(),
  }).optional(),
});
export type QueueItem = z.infer<typeof QueueItemSchema>;
export const QueueReceiptSchema = QueueItemSchema.omit({ visualContract: true, signature: true, sourceIdentity: true, work: true, deliveryRangeReview: true }).extend({ canReview: z.boolean().optional(), phase: z.string().optional() });
export type QueueReceipt = z.infer<typeof QueueReceiptSchema>;
export const QueuePageSchema = z.strictObject({
  paused: z.boolean(), resumeOnStartup: z.boolean(), storageError: z.boolean(),
  counts: z.record(z.string(), z.number().int().nonnegative()), total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(), items: z.array(QueueReceiptSchema),
});
export type QueuePage = z.infer<typeof QueuePageSchema>;
export const QueueControlSchema = z.union([QueueActionSchema, DeliveryProvenanceActionSchema,
  z.strictObject({ kind: z.literal('derive'), sourceJobId: z.uuid(), target: ReviewTargetSchema }),
  z.strictObject({ kind: z.literal('accept'), snapshotId: z.uuid(), purpose: DeliveryPurposeSchema.optional(), edition: DeliveryOptionsSchema.optional(),
    copies: z.array(DeliveryCopySchema).optional(), portraitProfileId: z.uuid().optional(), formats: z.array(DeliveryFormatSchema).max(2).optional() }),
  z.strictObject({ kind: z.literal('reveal'), jobId: z.uuid() }),
  z.strictObject({ kind: z.literal('actor-retry'), jobId: z.uuid(), projectRoot: DesktopLocalProjectPathSchema,
    revision: z.number().int().nonnegative(), openInstanceId: z.number().int().nonnegative(), dialogueSilence: DialogueSilenceSchema.optional() }),
  z.strictObject({ kind: z.literal('actor-batch'), selectionId: z.uuid(), revision: z.number().int().nonnegative(),
    batch: ActorDeliveryBatchSchema, output: ExportOutputConfigurationSchema, dialogueSilence: DialogueSilenceSchema.optional() }),
]);
export const QueueResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), data: z.union([QueuePageSchema, QueueReceiptSchema, DeliveryProvenanceResultSchema]) }),
  z.strictObject({ ok: z.literal(false), problem: z.string().max(120) }),
]);
export const QueueIndexSchema = z.strictObject({
  version: z.literal(1), resumeOnStartup: z.boolean(), paused: z.boolean(), items: z.array(QueueItemSchema),
});
export type QueueIndex = z.infer<typeof QueueIndexSchema>;
