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
