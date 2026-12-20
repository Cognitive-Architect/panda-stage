import { z } from 'zod';

const Count = z.number().int().nonnegative();
export const ExportReuseEstimateSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unavailable'), reason: z.string() }),
  z.strictObject({
    status: z.literal('estimated'), route: z.enum(['track', 'segments']),
    totalFrames: Count, encodedReuseFrames: Count, encoderInputFrames: Count,
    ranges: z.array(z.strictObject({ shotId: z.string(), fromFrame: Count, endFrameExclusive: Count,
      reason: z.enum(['slot-budget', 'no-indexed-match']).optional() })),
  }),
]);
export type ExportReuseEstimate = z.infer<typeof ExportReuseEstimateSchema>;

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
