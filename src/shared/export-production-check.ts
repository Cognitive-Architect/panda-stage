import { z } from 'zod';

const Count = z.number().int().nonnegative();
export const ExportReuseEstimateSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unavailable'), reason: z.string() }),
  z.strictObject({
    status: z.literal('estimated'), route: z.enum(['track', 'segments']),
    totalFrames: Count, encodedReuseFrames: Count, encoderInputFrames: Count,
    ranges: z.array(z.strictObject({ shotId: z.string(), shotName: z.string().optional(), fromFrame: Count, endFrameExclusive: Count,
      reason: z.enum(['slot-budget', 'no-indexed-match', 'unverified-mixed-media']).optional() })),
  }),
]);
export type ExportReuseEstimate = z.infer<typeof ExportReuseEstimateSchema>;

/** Per-frame durations are nested observations, not additive wall time.
 * Omitted is unknown (legacy RAF / inseparable PNG readback / older clients). */
export const ExportCaptureStageSchema = z.enum(['evaluationMs', 'primaryDrawMs', 'outgoingDrawMs', 'stageCaptureMs',
  'outputCompositionMs', 'pixelReadbackMs', 'rgbPackMs', 'rgbReadbackAndPackMs', 'pngCaptureEncodeMs']);
export const ExportCaptureTimingSchema = z.partialRecord(ExportCaptureStageSchema, z.number().finite().nonnegative().max(3_600_000));
export type ExportCaptureTiming = z.infer<typeof ExportCaptureTimingSchema>;
export const ExportCaptureWorkSchema = z.strictObject({ acceptedCaptures: Count, stages: z.partialRecord(ExportCaptureStageSchema,
  z.strictObject({ measured: Count, elapsedMs: z.number().finite().nonnegative() })) });
export type ExportCaptureWork = z.infer<typeof ExportCaptureWorkSchema>;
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
export function countExportCapture(work: ExportCaptureWork, timing?: ExportCaptureTiming): void {
  work.acceptedCaptures++;
  for (const [stage, elapsedMs] of Object.entries(timing ?? {}) as [keyof ExportCaptureTiming, number | undefined][]) {
    if (elapsedMs === undefined) continue;
    const total = work.stages[stage] ?? (work.stages[stage] = { measured: 0, elapsedMs: 0 });
    total.measured++; total.elapsedMs += elapsedMs;
  }
}

export const RasterDecisionSchema = z.enum([
  'same-job-held', 'matching-raster', 'checkpoint-raster', 'cache-miss', 'scope-unverified',
  'dimensions', 'precision', 'source', 'framing', 'clock-pose', 'color-or-alpha',
  'camera', 'subtitles-or-motion', 'effects-or-composition', 'media-unverified', 'pose-unverified', 'renderer-changed',
]);
export const RasterDecisionsSchema = z.partialRecord(RasterDecisionSchema, Count);
export type RasterDecision = z.infer<typeof RasterDecisionSchema>;
export type RasterDecisions = z.infer<typeof RasterDecisionsSchema>;

export const SegmentRedrawReasonSchema = z.enum([
  'slot-budget', 'no-indexed-match', 'unverified-mixed-media', 'checkpoint-unavailable', 'checkpoint-verification', 'repeat-link-unavailable',
]);
export const SegmentRedrawReasonsSchema = z.partialRecord(SegmentRedrawReasonSchema, Count);
export type SegmentRedrawReasons = z.infer<typeof SegmentRedrawReasonsSchema>;

// The independent segment planner and receipt have the same actual bound.
export const MAX_EXPORT_SEGMENT_COUNT = 384;
const SegmentRangeBase = z.strictObject({
  shotId: z.string().optional(), shotName: z.string().optional(), fromFrame: Count, endFrameExclusive: Count,
});
const SegmentRecoveryRangeSchema = z.discriminatedUnion('outcome', [
  SegmentRangeBase.extend({ outcome: z.literal('reused'), source: z.enum(['retained', 'same-job']) }),
  SegmentRangeBase.extend({ outcome: z.literal('encoded'), reason: SegmentRedrawReasonSchema }),
]).refine(range => range.endFrameExclusive > range.fromFrame);
export const SegmentRecoveryRangesSchema = z.array(SegmentRecoveryRangeSchema).min(1).max(MAX_EXPORT_SEGMENT_COUNT);
export type SegmentRecoveryRange = z.infer<typeof SegmentRecoveryRangeSchema>;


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
