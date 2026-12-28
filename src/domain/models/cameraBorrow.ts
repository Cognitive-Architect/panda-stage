import { z } from 'zod';
import { FootContactPhaseSchema } from './effectCue';
import { IdSchema } from './common';

const Time = z.int().nonnegative().max(86_400_000);
const Size = z.strictObject({ width: z.int().positive().max(32_768), height: z.int().positive().max(32_768) });
const Pair = z.tuple([Time, Time]).refine(([a, b]) => a < b, 'Two ordered cuts are required.');
const Sample = z.strictObject({ timeMs: Time, u: z.number().min(-8).max(9), v: z.number().min(-8).max(9),
  zoom: z.number().gt(0).max(32), rotationDeg: z.number().min(-360).max(360), holdToNext: z.literal(true).optional() });
const ReferenceSample = Sample.extend({ startsFullWeight: z.literal(true).optional(), hardCut: z.literal(true).optional(), beforeHardCut: z.literal(true).optional() });
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const recordId = z.string().trim().min(1).max(128);
export const ApprovedCameraSelectionSchema = z.strictObject({
  seriesId: recordId, sourceEpisodeId: recordId, resourceRecordId: recordId,
  shotId: IdSchema, layerId: IdSchema, eventId: IdSchema, startMs: Time, endMs: Time,
  token: Digest, performanceUsage: z.literal('example').optional(),
}).refine(row => row.startMs < row.endMs);
export const ApprovedCameraEvidenceSchema = z.strictObject({
  selection: ApprovedCameraSelectionSchema, sourceProjectSha256: Digest, purpose: z.string().max(512),
  reason: z.string().max(512), conditions: z.string().max(512),
  scope: z.enum(['series', 'work']),
});
export type ApprovedCameraSelection = z.infer<typeof ApprovedCameraSelectionSchema>;
export type ApprovedCameraEvidence = z.infer<typeof ApprovedCameraEvidenceSchema>;
export const SavedCameraSelectionSchema = z.strictObject({
  kind: z.literal('saved-camera'), sourceToken: IdSchema.optional(), approvedHistory: ApprovedCameraSelectionSchema.optional(), sequenceId: IdSchema.optional(),
  firstId: IdSchema, anchorEntryId: IdSchema, markerId: IdSchema,
}).refine(row => !(row.sourceToken && row.approvedHistory));
export const ManualCameraSelectionSchema = z.strictObject({
  kind: z.literal('manual-video'), assetId: IdSchema, authorizedReference: z.literal(true),
  startMs: Time, endMs: Time, eventMs: Time, cuts: Pair,
  labels: z.tuple([z.string().trim().min(1).max(60), z.string().trim().min(1).max(60), z.string().trim().min(1).max(60)]),
  samples: z.tuple([Sample, Sample, Sample]),
});
export const CameraBorrowSourceSchema = z.discriminatedUnion('kind', [SavedCameraSelectionSchema, ManualCameraSelectionSchema]);
export const CameraBorrowTargetSchema = z.strictObject({
  shotId: IdSchema, sequenceId: IdSchema.optional(), occurrenceId: IdSchema.optional(),
  markerId: IdSchema.optional(), manualTargetMs: Time.optional(),
  output: z.strictObject({ width: z.int().min(2).max(8192), height: z.int().min(2).max(8192),
    fit: z.enum(['fit', 'crop']) }).refine(row => row.width * row.height <= 32 * 1024 * 1024).optional(),
}).refine(row => !!row.sequenceId === !!row.occurrenceId && !(row.markerId && row.manualTargetMs !== undefined),
  'Use one target event or an explicit manual target frame.');

const Provenance = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('saved-camera'), projectId: IdSchema, projectName: z.string().min(1).max(300),
    updatedAt: z.string().max(60), approvedHistory: ApprovedCameraEvidenceSchema.optional(), sequenceId: IdSchema.optional(), firstId: IdSchema, anchorEntryId: IdSchema, markerId: IdSchema }),
  z.strictObject({ kind: z.literal('manual-video'), assetId: IdSchema, assetName: z.string().min(1).max(300), sha256: Digest }),
]);
export const CameraBorrowReferenceSchema = z.strictObject({
  provenance: Provenance, referenceDigest: Digest, size: Size,
  startMs: Time, endMs: Time, anchorMs: Time, cuts: Pair,
  sourceFoot: z.strictObject({ side: z.enum(['left', 'right']), phase: FootContactPhaseSchema }).optional(),
  anchors: z.tuple([IdSchema, IdSchema, IdSchema]).optional(),
  labels: z.tuple([z.string().min(1).max(300), z.string().min(1).max(300), z.string().min(1).max(300)]),
  segmentSamples: z.tuple([z.array(ReferenceSample).min(1).max(24), z.array(ReferenceSample).min(1).max(24), z.array(ReferenceSample).min(1).max(24)]),
}).refine(value => value.startMs <= value.anchorMs && value.anchorMs < value.endMs &&
  value.startMs < value.cuts[0] && value.cuts[1] < value.endMs);
export const CameraBorrowReceiptSchema = z.strictObject({
  source: Provenance, referenceDigest: Digest, sourceSize: Size, targetSize: Size, targetFit: z.enum(['fit', 'crop']),
  sourceAnchorMs: Time, sourceCuts: Pair, targetAnchorMs: Time, targetCuts: Pair,
  targetShotId: IdSchema, takeId: IdSchema, targetMarkerId: IdSchema.optional(), targetOccurrenceId: IdSchema.optional(),
  sourceEntryIds: z.tuple([IdSchema, IdSchema, IdSchema]).optional(),
  sourceLabels: z.tuple([z.string().min(1).max(300), z.string().min(1).max(300), z.string().min(1).max(300)]),
  alignment: z.enum(['exact-event', 'manual']), framing: z.literal('relative-to-target'),
});
export type SavedCameraSelection = z.infer<typeof SavedCameraSelectionSchema>;
export type CameraBorrowSource = z.infer<typeof CameraBorrowSourceSchema>;
export type CameraBorrowReference = z.infer<typeof CameraBorrowReferenceSchema>;
export type CameraBorrowTarget = z.infer<typeof CameraBorrowTargetSchema>;
