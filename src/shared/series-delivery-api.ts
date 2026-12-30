import { z } from 'zod';
import { SeriesAudioDeliveryActionSchema, SeriesAudioSpecSchema } from './series-audio-delivery';
import { ExportOutputConfigurationSchema } from './export-output-profile';

const Id = z.uuid();
const Revision = z.string().regex(/^[a-f0-9]{64}$/u);
const Path = z.string().trim().min(1).max(4096);
const Approval = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('rough-cut') }),
  z.strictObject({ kind: z.literal('master'), approved: z.literal(true) }),
]);
const ReviewEvidence = z.strictObject({
  status: z.enum(['known-gaps', 'unverified']),
  silentDialogues: z.number().int().nonnegative(),
  placeholderActors: z.number().int().nonnegative(),
  durationMs: z.number().int().positive().optional(),
  gaps: z.array(z.strictObject({ kind: z.enum(['cast', 'voice']), shotId: Id,
    shotName: z.string().max(160), occurrenceId: Id.optional(), shotNumber: z.number().int().positive(),
    dialogueId: Id.optional(), label: z.string().max(500) })).max(120).optional(),
  omittedGaps: z.number().int().nonnegative().optional(),
  // A scoped model inspection cannot certify appearance, sound quality or human approval.
  audition: z.literal('unverified'),
});
export const SeriesDeliveryPresetSchema = z.strictObject({
  id: Id, label: z.string().trim().min(1).max(90),
  format: z.enum(['mp4', 'webm', 'gif']),
  output: ExportOutputConfigurationSchema,
  profileId: Id.optional(), approval: Approval.optional(),
});
const TemporaryTake = z.strictObject({
  occurrenceId: Id, takeId: Id, reason: z.string().trim().min(1).max(180),
});
export const SeriesDeliverySourceSchema = z.strictObject({
  projectRoot: Path, projectId: Id, expectedUpdatedAt: z.string().min(1).max(80),
  expectedSourceSignature: Revision.optional(),
  sequenceId: Id.optional(), selectedRange: z.boolean().optional(), temporaryTake: TemporaryTake.optional(),
  presets: z.array(SeriesDeliveryPresetSchema).min(1).max(8)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length, '同一个源不能重复提交同一规格。'),
});
export const SeriesDeliveryBatchSchema = z.strictObject({
  batchId: Id, directory: Path, pattern: z.string().trim().min(1).max(200).default('{episode}-{sequence}-{preset}'),
  sources: z.array(SeriesDeliverySourceSchema).min(1).max(30)
    .refine(rows => new Set(rows.map(row => JSON.stringify([row.projectRoot, row.sequenceId]))).size === rows.length, '同一工程和剪法只需提交一次。'),
  startPaused: z.boolean().optional(),
});
export const SeriesDeliveryTagSchema = z.strictObject({
  batchId: Id, requestFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  projectRoot: Path, sourceUpdatedAt: z.string(), sourceSignature: z.string().regex(/^[a-f0-9]{64}$/u),
  bake: z.strictObject({ kind: z.literal('otio-occurrence'), occurrenceId: Id }).optional(),
  temporaryTake: TemporaryTake.extend({ shotId: Id, takeName: z.string(), status: z.literal('unresolved') }).optional(),
  sequenceId: Id.optional(), sequenceName: z.string(), profileId: Id.optional(), selectedRange: z.boolean().optional(), presetId: Id, presetName: z.string(),
  productionOrder: z.number().int().nonnegative(), priority: z.number().int().nonnegative(),
  output: ExportOutputConfigurationSchema,
  libraryVersions: z.array(Id).max(256),
  approval: Approval.optional(), review: ReviewEvidence.optional(),
  audioStem: SeriesAudioSpecSchema.optional(),
  redeliveryOf: Id.optional(),
  mediaFingerprint: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
});
export const SeriesRetargetSchema = z.strictObject({
  jobId: Id, operationId: Id, outputPath: Path,
  mode: z.enum(['frozen', 'reprepare']),
  expectedSavedAt: z.string().min(1).max(80).optional(),
});
export type SeriesRetarget = z.infer<typeof SeriesRetargetSchema>;
export const OriginalSeriesDeliveryQuerySchema = z.strictObject({
  episodeId: Id, deliveryBatchId: Id, jobId: Id, expectedSourceSignature: Revision.optional(),
});
export type OriginalSeriesDeliveryQuery = z.infer<typeof OriginalSeriesDeliveryQuerySchema>;
export const OriginalSeriesDeliveryProofSchema = OriginalSeriesDeliveryQuerySchema.omit({ expectedSourceSignature: true }).extend({
  state: z.enum(['not-started', 'partial', 'completed', 'unknown']),
  next: z.enum(['inspect-existing', 'skip-completed', 'verify-first']),
  reason: z.enum(['not-linked', 'queue-unavailable', 'original-version-mismatch', 'target-revised',
    'pending', 'progress-reported', 'no-terminal-proof', 'file-changed-or-unavailable', 'no-media-proof',
    'historical-version', 'temporary-sample', 'original-verified']),
  originalFileVerified: z.boolean(),
  frames: z.strictObject({ completed: z.int().nonnegative(), total: z.int().positive() }).optional(),
});
export type OriginalSeriesDeliveryProof = z.infer<typeof OriginalSeriesDeliveryProofSchema>;
export function missingOriginalSeriesDelivery(query: OriginalSeriesDeliveryQuery, reason: OriginalSeriesDeliveryProof['reason']):
  OriginalSeriesDeliveryProof {
  return { episodeId: query.episodeId, deliveryBatchId: query.deliveryBatchId, jobId: query.jobId,
    state: 'unknown', next: 'verify-first', reason, originalFileVerified: false };
}

export const MAX_DELIVERY_AUDIO_WINDOW_MS = 5000;
export const DeliveryAudioWindowSchema = z.strictObject({
  startMs: z.int().nonnegative().max(86400000), endMs: z.int().positive().max(86400000),
}).refine(row => row.endMs > row.startMs && row.endMs - row.startMs <= MAX_DELIVERY_AUDIO_WINDOW_MS);
export type DeliveryAudioWindow = z.infer<typeof DeliveryAudioWindowSchema>;

export const SeriesDeliveryActionSchema = z.discriminatedUnion('kind', [
  SeriesAudioDeliveryActionSchema,
  z.strictObject({ kind: z.literal('list-source'), root: Path }),
  z.strictObject({ kind: z.literal('preview'), batch: SeriesDeliveryBatchSchema }),
  z.strictObject({ kind: z.literal('submit'), batch: SeriesDeliveryBatchSchema }),
  z.strictObject({ kind: z.literal('status'), batchId: Id, offset: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(100).optional() }),
  z.strictObject({ kind: z.literal('inspect-artifact'), jobId: Id, audioWindow: DeliveryAudioWindowSchema.optional(), reviewRangeOffset: z.int().nonnegative().optional() }),
  z.strictObject({ kind: z.literal('retry-item'), jobId: Id, batchId: Id, savedVersionOnly: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal('cancel-item'), jobId: Id, batchId: Id }),
  z.strictObject({ kind: z.literal('urgent-item'), jobId: Id, batchId: Id, urgent: z.boolean() }),
  z.strictObject({ kind: z.literal('redeliver-missing'), jobId: Id, batchId: Id, newJobId: Id, outputPath: Path,
    expectedSourceSignature: Revision, savedVersionOnly: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal('retarget'), request: SeriesRetargetSchema }),
  z.strictObject({ kind: z.literal('otio.bake'), jobId: Id, projectRoot: Path, projectId: Id,
    expectedSavedAt: z.string(), sequenceId: Id, occurrenceId: Id, outputPath: Path, output: ExportOutputConfigurationSchema }),
]);
export type SeriesDeliveryAction = z.infer<typeof SeriesDeliveryActionSchema>;
