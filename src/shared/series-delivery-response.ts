import { z } from 'zod';
import { DELIVERY_REVIEW_RANGE_PAGE, DeliveryReviewRangeCoverageSchema } from './delivery-provenance';
import { DeliveryMediaSchema } from './export-review';
import { EditorialPresentationSchema } from '../domain/models/editorialPresentation';
import { EditorialRangeSchema } from '../domain/models/editorialSequence';
import { QueuePageSchema, QueueReceiptSchema } from './export-queue';
import { SeriesDeliveryTagSchema } from './series-delivery-api';
import { SavedReviewSceneSchema, SavedSeriesSceneSchema } from './series-saved-scene';
import { SeriesAudioFileSchema } from './series-audio-delivery';

const Id = z.uuid();
const QueueFailure = z.strictObject({ ok: z.literal(false), jobId: Id, reason: z.string() });
export const SERIES_TEMPORARY_TAKE_OPTION_LIMIT = 48;
const TemporaryTakeOption = z.strictObject({
  occurrenceId: Id, shotId: Id, takeId: Id, takeName: z.string(), shotName: z.string(),
  occurrenceNumber: z.number().int().positive(),
});
const Source = z.strictObject({
  root: z.string(), projectId: Id, name: z.string(), updatedAt: z.string(), sourceSignature: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  productionOrder: z.number().int().optional(),
  sequences: z.array(z.strictObject({
    id: Id, name: z.string(), selectedRange: EditorialRangeSchema.optional(),
    presentations: z.array(EditorialPresentationSchema).optional(),
    temporaryTakes: z.array(TemporaryTakeOption).max(SERIES_TEMPORARY_TAKE_OPTION_LIMIT).optional(),
    omittedTemporaryTakes: z.number().int().positive().optional(),
  })),
});
const BatchRow = z.union([
  QueueReceiptSchema.extend({ existing: z.literal(true).optional() }),
  z.strictObject({ jobId: Id, projectRoot: z.string(), error: z.string(),
    projectName: z.string().optional(), sequenceName: z.string().optional(), sequenceId: Id.optional(),
    presetName: z.string().optional(), format: z.string().optional(),
    diagnosticCode: z.string().regex(/^[A-Z][A-Z0-9_]{1,39}$/u).optional() }),
  z.strictObject({ jobId: Id, projectId: Id, projectName: z.string(), durationMs: z.number().nonnegative(),
    outputPath: z.string(), conflict: z.boolean(), series: SeriesDeliveryTagSchema,
    queue: z.union([QueueReceiptSchema, QueueFailure]).optional(), error: z.string().optional() }),
]);
export type SeriesDeliveryResultRow = z.infer<typeof BatchRow>;
export type SeriesDeliverySourceInfo = z.infer<typeof Source>;
const Bake = z.strictObject({
  jobId: Id, originalOccurrenceId: Id,
  results: z.array(z.strictObject({ ok: z.literal(true), jobId: Id, data: QueueReceiptSchema })).length(1),
});
export const SeriesArtifactHandbackSchema = z.strictObject({
  savedProject: z.strictObject({
    status: z.enum(['frozen-version', 'different-version', 'missing', 'unreadable', 'wrong-project', 'changed-during-check']),
    savedAt: z.string().optional(), editorHasUnsavedChanges: z.boolean().optional(),
  }),
  file: z.enum(['original-verified', 'retargeted-verified', 'missing', 'unverified', 'not-completed']),
  disposition: z.enum(['rough-cut', 'local-master', 'unspecified']),
  // Actual file and frozen scope evidence, independent from a requested approval.
  deliveryQualification: z.enum(['missing-content-sample', 'review-sample', 'technical-pending', 'technical-verified']).optional(),
  audioTrack: z.enum(['recorded-present', 'recorded-absent', 'unknown']),
  listening: z.literal('unverified'),
  unresolvedAnchors: z.literal('not-certified'),
  reviewTargets: z.array(z.strictObject({ rangeIndex: z.int().nonnegative(), scene: SavedReviewSceneSchema }))
    .max(DELIVERY_REVIEW_RANGE_PAGE).optional(),
  frozenCoverage: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('unknown') }),
    z.strictObject({ status: z.literal('frozen'), capturedAt: z.string().datetime(), revision: z.int().nonnegative(), attempts: z.int().nonnegative(), coverage: DeliveryReviewRangeCoverageSchema }),
  ]).optional(),
  /** One exact pending sample, not certification of the episode's other gaps. */
  temporaryDecision: z.strictObject({
    originalAppearance: SavedSeriesSceneSchema,
    sampleTakeId: Id, sampleTakeName: z.string(), reason: z.string(),
  }).optional(),
});
export type SeriesArtifactHandback = z.infer<typeof SeriesArtifactHandbackSchema>;

export const DeliveryAudioWindowEvidenceSchema = z.strictObject({
  startMs: z.int().nonnegative(), endMs: z.int().positive(), thresholdDbfs: z.literal(-50),
  status: z.enum(['signal', 'below-threshold', 'no-track', 'unknown']),
  reason: z.enum(['not-verified', 'outside-output', 'unavailable', 'incomplete-coverage']).optional(),
  sampleRate: z.int().positive().optional(), sampleCount: z.int().positive().optional(),
  peakDbfs: z.number().nullable().optional(),
});
export type DeliveryAudioWindowEvidence = z.infer<typeof DeliveryAudioWindowEvidenceSchema>;
export const SeriesArtifactInspectionSchema = z.strictObject({
  jobId: Id, state: QueueReceiptSchema.shape.state, outputPath: z.string(),
  verification: z.enum(['verified', 'not-completed', 'changed-or-unavailable', 'no-media-evidence']),
  series: SeriesDeliveryTagSchema, media: DeliveryMediaSchema.optional(), stemMedia: SeriesAudioFileSchema.optional(),
  handback: SeriesArtifactHandbackSchema.optional(), attempts: z.int().nonnegative().optional(), audioWindow: DeliveryAudioWindowEvidenceSchema.optional(),
});
export type SeriesArtifactInspection = z.infer<typeof SeriesArtifactInspectionSchema>;
export const SeriesDeliveryResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), value: z.union([Source, SeriesArtifactInspectionSchema, QueuePageSchema, QueueReceiptSchema,
    z.strictObject({ batchId: Id, results: z.array(BatchRow) }), Bake]) }),
  z.strictObject({ ok: z.literal(false), message: z.string() }),
]);
