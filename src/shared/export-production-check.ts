import { z } from 'zod';

const Count = z.number().int().nonnegative();
// Actual observed work, not a prediction or a hardware speedup certification.
export const ExportProcessStageSchema = z.enum(['preparation', 'drawing-encoding', 'audio-mix', 'composition',
  'audio-composition', 'verification', 'publication']);
const ExportProcessSampleSchema = z.strictObject({ count: Count.positive(), sampledPeak: Count });
export type ExportProcessStage = z.infer<typeof ExportProcessStageSchema>;
export const ExportExecutionWorkSchema = z.strictObject({
  encoder: z.enum(['software', 'hardware', 'reused', 'software-and-reuse']),
  deviceEncoder: z.string().min(1).optional(),
  outputAverageVideoBitrateKbps: z.number().positive().optional(),
  hardwareEvaluation: z.enum(['platform-unavailable', 'not-requested', 'not-applicable',
    'probe-rejected', 'attempt-failed', 'decoded-device-output']),
  ffmpegProcessSamples: ExportProcessSampleSchema.extend({
    stages: z.partialRecord(ExportProcessStageSchema, ExportProcessSampleSchema).optional(),
  }).optional(),
  renderPressure: z.strictObject({
    peakPendingWrites: Count,
    mainMemory: z.strictObject({ heapUsedStart: Count, heapUsedPeak: Count, heapUsedEnd: Count,
      rssStart: Count, rssPeak: Count, rssEnd: Count }),
  }).optional(),
  foregroundYield: z.strictObject({
    resumedTurns: Count, requestWaitMs: z.number().nonnegative(),
    foregroundHoldMs: z.number().nonnegative(), resumePreparationMs: z.number().nonnegative(),
  }),
});
export type ExportExecutionWork = z.infer<typeof ExportExecutionWorkSchema>;

// The independent segment planner and receipt have the same actual bound.
export const MAX_EXPORT_SEGMENT_COUNT = 384;
const EditorialSegmentPlanSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unavailable'), reason: z.string() }),
  z.strictObject({ status: z.literal('planned'), sequenceId: z.uuid(), totalFrames: Count, fps: Count.positive(),
    rows: z.array(z.strictObject({ fromFrame: Count, endFrameExclusive: Count,
      occurrenceId: z.uuid(), shotId: z.uuid(), takeId: z.uuid().nullable(),
      outgoingOccurrenceId: z.uuid().optional(), outgoingShotId: z.uuid().optional(),
      outgoingTakeId: z.uuid().nullable().optional(),
      outgoingFirstSourceMs: Count.optional(), outgoingLastSourceMs: Count.optional(),
      transitionKind: z.string().optional(), transitionFirstProgress: z.number().min(0).max(1).optional(),
      transitionLastProgress: z.number().min(0).max(1).optional(),
      sourceInMs: Count, sourceOutMs: Count, rate: z.number().positive(), reverse: z.boolean(),
      firstSourceMs: Count, lastSourceMs: Count, dependencyKey: z.hash('sha256').optional(),
      eligibility: z.enum(['metadata-candidate', 'not-eligible']), reason: z.string(),
    })).min(1).max(MAX_EXPORT_SEGMENT_COUNT),
  }),
]);
export type EditorialSegmentPlan = z.infer<typeof EditorialSegmentPlanSchema>;
export const ExportReuseEstimateSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unavailable'), reason: z.string(), editorialPlan: EditorialSegmentPlanSchema.optional() }),
  z.strictObject({
    status: z.literal('estimated'), route: z.enum(['track', 'segments']),
    editorialPlan: EditorialSegmentPlanSchema.optional(),
    totalFrames: Count, encodedReuseFrames: Count, encoderInputFrames: Count,
    ranges: z.array(z.strictObject({ shotId: z.string(), shotName: z.string().optional(), fromFrame: Count, endFrameExclusive: Count,
      reason: z.enum(['slot-budget', 'no-indexed-match', 'unverified-mixed-media', 'unverified-editorial-transition']).optional() })),
  }),
]);
export type ExportReuseEstimate = z.infer<typeof ExportReuseEstimateSchema>;

/** Per-frame durations are nested observations, not additive wall time.
 * Omitted is unknown (legacy RAF / inseparable PNG readback / older clients). */
export const ExportCaptureStageSchema = z.enum(['evaluationMs', 'primaryDrawMs', 'outgoingDrawMs', 'stageCaptureMs',
  'outputCompositionMs', 'pixelReadbackMs', 'rgbPackMs', 'rgbReadbackAndPackMs', 'pngCaptureEncodeMs']);
export const ExportCaptureTimingSchema = z.partialRecord(ExportCaptureStageSchema, z.number().finite().nonnegative().max(3_600_000));
export type ExportCaptureTiming = z.infer<typeof ExportCaptureTimingSchema>;
// Each accepted IPC frame reports three different operations. Clipping paint
// is not a claim that Konva skipped scene traversal; output composition and
// raw pixel transport do not prove any draw savings.
export const ExportRasterPaintSchema = z.enum(['full', 'clipped', 'unchanged', 'unknown']);
export const ExportRasterCompositionSchema = z.enum(['full-output', 'observation-crop', 'aligned-region', 'actor-crop', 'unknown']);
export const ExportRasterReadbackSchema = z.enum(['png', 'full-raw', 'patch-raw', 'unchanged-raw']);
export const ExportRasterCaptureSchema = z.strictObject({
  paint: ExportRasterPaintSchema, composition: ExportRasterCompositionSchema, readback: ExportRasterReadbackSchema,
  rejectedPatchBytes: Count.optional(),
});
export type ExportRasterCapture = z.infer<typeof ExportRasterCaptureSchema>;
export const ExportRasterWorkSchema = z.strictObject({
  measured: Count, paint: z.partialRecord(ExportRasterPaintSchema, Count),
  composition: z.partialRecord(ExportRasterCompositionSchema, Count), readback: z.partialRecord(ExportRasterReadbackSchema, Count),
  fullReadFallbacks: Count.optional(), rejectedPatchBytes: Count.optional(),
});
export type ExportRasterWork = z.infer<typeof ExportRasterWorkSchema>;
export const ExportCaptureWorkSchema = z.strictObject({ acceptedCaptures: Count, raster: ExportRasterWorkSchema.optional(), stages: z.partialRecord(ExportCaptureStageSchema,
  z.strictObject({ measured: Count, elapsedMs: z.number().finite().nonnegative() })) });
export type ExportCaptureWork = z.infer<typeof ExportCaptureWorkSchema>;
// Only count native jobs belonging to the current observation lane; missing
// older receipts stay unmeasured. Callers deduplicate job IDs first.
export function mergeRasterWork(rows: readonly ExportCaptureWork[]) {
  if (!rows.some(row => row.raster)) return undefined;
  const result: ExportRasterWork & { acceptedCaptures: number } = {
    acceptedCaptures: 0, measured: 0, paint: {}, composition: {}, readback: {},
  };
  for (const row of rows) {
    result.acceptedCaptures += row.acceptedCaptures;
    if (!row.raster) continue;
    result.measured += row.raster.measured;
    if (row.raster.fullReadFallbacks !== undefined) result.fullReadFallbacks = (result.fullReadFallbacks ?? 0) + row.raster.fullReadFallbacks;
    if (row.raster.rejectedPatchBytes !== undefined) result.rejectedPatchBytes = (result.rejectedPatchBytes ?? 0) + row.raster.rejectedPatchBytes;
    for (const key of ExportRasterPaintSchema.options) if (row.raster.paint[key] !== undefined)
      result.paint[key] = (result.paint[key] ?? 0) + row.raster.paint[key]!;
    for (const key of ExportRasterCompositionSchema.options) if (row.raster.composition[key] !== undefined)
      result.composition[key] = (result.composition[key] ?? 0) + row.raster.composition[key]!;
    for (const key of ExportRasterReadbackSchema.options) if (row.raster.readback[key] !== undefined)
      result.readback[key] = (result.readback[key] ?? 0) + row.raster.readback[key]!;
  }
  return result;
}
export const ExportFrameWorkSchema = z.strictObject({
  loadMs: z.number().nonnegative(), mediaSupplyMs: z.number().nonnegative(),
  renderRoundTripMs: z.number().nonnegative(), sinkBackpressureMs: z.number().nonnegative(),
  finalDrainMs: z.number().nonnegative(), renderedPayloadBytes: Count,
});
export type ExportFrameWork = z.infer<typeof ExportFrameWorkSchema>;


export const ExportPreparationTimingSchema = z.strictObject({ submittedAt: z.string().datetime(), preflightMs: z.number().nonnegative(),
  freezeMs: z.number().nonnegative() });
export type ExportPreparationTiming = z.infer<typeof ExportPreparationTimingSchema>;
export const ExportDeliveryTimingSchema = z.strictObject({ submittedAt: z.string().datetime().optional(),
  preparation: ExportPreparationTimingSchema.optional(), publishedAt: z.string().datetime(), completedAt: z.string().datetime(),
  submittedToPublishedMs: z.number().nonnegative().optional(), submittedToCompletedMs: z.number().nonnegative().optional(),
  playback: z.literal('unobserved') });
export type ExportDeliveryTiming = z.infer<typeof ExportDeliveryTimingSchema>;
/** Wall-clock span intentionally includes queue/retry wait; negative spans
 * caused by a clock correction are unknown rather than clipped to zero. */
export function exportWallSpan(start: string | undefined, end: string): number | undefined {
  if (!start) return;
  const elapsed = Date.parse(end) - Date.parse(start);
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : undefined;
}
export function summarizeExportDeliveryTiming(preparation: ExportPreparationTiming | undefined,
  publishedAt: string, completedAt: string, submittedAt = preparation?.submittedAt): ExportDeliveryTiming {
  return { submittedAt, preparation, publishedAt, completedAt, playback: 'unobserved',
    submittedToPublishedMs: exportWallSpan(submittedAt, publishedAt),
    submittedToCompletedMs: exportWallSpan(submittedAt, completedAt) };
}
export function countExportCapture(work: ExportCaptureWork, timing?: ExportCaptureTiming, raster?: ExportRasterCapture): void {
  work.acceptedCaptures++;
  if (raster) {
    const counts = work.raster ?? (work.raster = { measured: 0, paint: {}, composition: {}, readback: {} });
    counts.measured++;
    if (raster.rejectedPatchBytes !== undefined) {
      counts.fullReadFallbacks = (counts.fullReadFallbacks ?? 0) + 1;
      counts.rejectedPatchBytes = (counts.rejectedPatchBytes ?? 0) + raster.rejectedPatchBytes;
    }
    counts.paint[raster.paint] = (counts.paint[raster.paint] ?? 0) + 1;
    counts.composition[raster.composition] = (counts.composition[raster.composition] ?? 0) + 1;
    counts.readback[raster.readback] = (counts.readback[raster.readback] ?? 0) + 1;
  }
  for (const [stage, elapsedMs] of Object.entries(timing ?? {}) as [keyof ExportCaptureTiming, number | undefined][]) {
    if (elapsedMs === undefined) continue;
    const total = work.stages[stage] ?? (work.stages[stage] = { measured: 0, elapsedMs: 0 });
    total.measured++; total.elapsedMs += elapsedMs;
  }
}

export const RasterDecisionSchema = z.enum([
  'same-job-held', 'matching-raster', 'checkpoint-raster', 'cache-miss', 'scope-unverified',
  'dimensions', 'precision', 'source', 'framing', 'clock-pose', 'color-or-alpha',
  'camera', 'subtitles-or-motion', 'effects-or-composition', 'media-unverified', 'pose-unverified', 'renderer-changed', 'placeholder',
]);
export const RasterDecisionsSchema = z.partialRecord(RasterDecisionSchema, Count);
export type RasterDecision = z.infer<typeof RasterDecisionSchema>;
export type RasterDecisions = z.infer<typeof RasterDecisionsSchema>;

export const SegmentRedrawReasonSchema = z.enum([
  'slot-budget', 'no-indexed-match', 'unverified-mixed-media', 'unverified-editorial-transition', 'checkpoint-unavailable', 'checkpoint-verification', 'repeat-link-unavailable',
]);
export const SegmentRedrawReasonsSchema = z.partialRecord(SegmentRedrawReasonSchema, Count);
export type SegmentRedrawReasons = z.infer<typeof SegmentRedrawReasonsSchema>;

// Bounded two decoded checksum streams (picture and alpha) and packet table.
export const MAX_VERIFIED_WEBM_SEGMENT_FRAMES = 9600;
const SegmentRangeBase = z.strictObject({
  shotId: z.string().optional(), shotName: z.string().optional(), fromFrame: Count, endFrameExclusive: Count,
});
const SegmentRecoveryRangeSchema = z.discriminatedUnion('outcome', [
  SegmentRangeBase.extend({ outcome: z.literal('reused'), source: z.enum(['retained', 'same-job']) }),
  SegmentRangeBase.extend({ outcome: z.literal('encoded'), reason: SegmentRedrawReasonSchema }),
]).refine(range => range.endFrameExclusive > range.fromFrame);
export const SegmentRecoveryRangesSchema = z.array(SegmentRecoveryRangeSchema).min(1).max(MAX_EXPORT_SEGMENT_COUNT);
export type SegmentRecoveryRange = z.infer<typeof SegmentRecoveryRangeSchema>;

const SegmentRetentionSchema = z.enum(['retained-read', 'retained-written', 'same-job-only', 'slot-budget', 'write-budget',
  'size-limit', 'cache-unavailable', 'write-failed', 'not-eligible']);
const SegmentHistoryDifferenceSchema = z.enum(['output-specification', 'camera-declaration', 'output-cut-position',
  'segment-boundary-clock', 'boundary-drawing', 'previous-not-retained', 'previous-retained-not-indexed']);
const SegmentComparisonBasisSchema = z.strictObject({
  shotId: z.uuid(), localStartMs: z.number().nonnegative(), sourceShotStartMs: z.number().nonnegative(), cameraKey: z.string().regex(/^[a-f0-9]{64}$/u),
  clockKey: z.string().regex(/^[a-f0-9]{64}$/u), boundaryDrawingKey: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
});
// These are the actual planner exclusions, not a claim of changed pixels.
const EditorialSegmentConservativeReasonSchema = z.enum([
  'sequence-captions', 'presentation', 'unresolved-occurrence', 'unresolved-take', 'dialogue',
  'shared-scene', 'effect-cue', 'recurring-rule', 'retained-duration', 'camera',
  'complex-timeline-event', 'complex-layer', 'audio-driven-particle', 'visual-manifest-unavailable',
]);
export type EditorialSegmentConservativeReason = z.infer<typeof EditorialSegmentConservativeReasonSchema>;
const EditorialSegmentEvidenceSchema = z.strictObject({
  sequenceId: z.uuid(), occurrenceId: z.uuid(), shotId: z.uuid(), takeId: z.uuid().nullable(),
  sourceInMs: Count, sourceOutMs: Count, firstSourceMs: Count, lastSourceMs: Count,
  rate: z.number().positive(), reverse: z.boolean(),
  identityBasis: z.enum(['resolved-occurrence-picture', 'resolved-sequence-picture', 'conservative-document', 'private-transition']),
  conservativeReasons: z.array(EditorialSegmentConservativeReasonSchema).max(EditorialSegmentConservativeReasonSchema.options.length),
  frozenImageSources: Count, frozenAudioSources: Count,
});
const SegmentEvidenceRowSchema = SegmentRangeBase.extend({
  estimated: z.enum(['retained', 'same-job', 'no-indexed-match', 'slot-budget', 'unverified-mixed-media', 'unverified-editorial-transition']),
  outcome: z.enum(['encoded', 'retained', 'same-job']),
  redrawReason: SegmentRedrawReasonSchema.optional(),
  cacheIdentity: z.string().max(128), readCacheIdentity: z.string().max(128).optional(),
  bytes: Count.positive().optional(),
  averageVideoBitrateKbps: z.number().positive().optional(),
  retention: SegmentRetentionSchema,
  legacyMigration: z.enum(['write-budget', 'written', 'write-failed']).optional(),
  comparisonBasis: SegmentComparisonBasisSchema.optional(),
  editorial: EditorialSegmentEvidenceSchema.optional(),
  history: z.strictObject({ previousCacheIdentity: z.string().max(128), previousRetention: SegmentRetentionSchema,
    previousFromFrame: Count, previousEndFrameExclusive: Count,
    differences: z.array(SegmentHistoryDifferenceSchema).max(7),
    previousTargetVideoBitrateKbps: z.number().int().positive().optional(),
  }).optional(),
}).refine(row => row.endFrameExclusive > row.fromFrame);
// Bounded process-local diagnostic tokens. Equality describes each observed
// input basis, not decoded-picture equivalence or permission to restore.
const EditorialDiagnosticToken = z.string().regex(/^[a-f0-9]{24}$/u);
const EditorialDependencyEvidenceSchema = z.strictObject({
  sessionId: z.uuid(),
  scope: EditorialDiagnosticToken,
  visualSources: EditorialDiagnosticToken,
  soundSources: EditorialDiagnosticToken,
  renderer: EditorialDiagnosticToken,
  encoder: EditorialDiagnosticToken,
  soundMix: z.union([EditorialDiagnosticToken, z.literal('none')]).optional(),
});
export const ExportSegmentEvidenceSchema = z.strictObject({
  targetVideoBitrateKbps: z.number().int().positive().optional(),
  outputAverageVideoBitrateKbps: z.number().positive().optional(),
  segmentByteLimit: Count.positive(),
  profileKey: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  editorialDependencies: EditorialDependencyEvidenceSchema.optional(),
  segments: z.array(SegmentEvidenceRowSchema).min(1).max(MAX_EXPORT_SEGMENT_COUNT),
});
export type ExportSegmentEvidence = z.infer<typeof ExportSegmentEvidenceSchema>;
export type SegmentEvidenceRow = z.infer<typeof SegmentEvidenceRowSchema>;


export const ProductionCheckSchema = z.strictObject({
  shots: Count, assets: Count, audioAssets: Count, captions: Count,
  fonts: z.enum(['checked', 'unavailable', 'not-needed']),
  space: z.strictObject({
    availableBytes: Count.optional(), estimatedBytes: Count.optional(),
    basis: z.enum(['target-bitrate', 'approximation', 'unknown']),
  }),
  notes: z.array(z.strictObject({
    code: z.enum(['SUBTITLE_TRUNCATED', 'SUBTITLE_CROPPED', 'SUBTITLE_OVERLAP', 'FONT_FALLBACK',
      'FONT_CHECK_UNAVAILABLE', 'PLACEHOLDER', 'VOICE_NOT_PLACED', 'ACTION_PENDING', 'DISK_LOW', 'DISK_UNKNOWN',
      'INSPECTION_INCOMPLETE', 'FLA_FILTER', 'EMPTY_CHARACTER_PART']),
    location: z.string(), problem: z.string(), nextStep: z.string(),
    shotId: z.string().optional(), dialogueId: z.string().optional(), timeMs: Count.optional(),
  })),
  reuse: ExportReuseEstimateSchema.optional(),
});
export type ProductionCheck = z.infer<typeof ProductionCheckSchema>;
