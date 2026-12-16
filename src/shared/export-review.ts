import { z } from 'zod';
import { ExportOutputTargetIdentitySchema } from './export-preparation-types';
import { DesktopLocalProjectPathSchema } from './structured-script-input';

export const DeliveryMediaSchema = z.strictObject({
  width: z.number().int().positive(), height: z.number().int().positive(), fps: z.number().positive(),
  video: z.string(), audio: z.string().nullable(), durationMs: z.number().nonnegative(), frames: z.number().int().positive().nullable(),
  audioOffsetMs: z.number().optional(), audioLengthDeltaMs: z.number().optional(),
  warnings: z.array(z.enum(['AUDIO_OFFSET', 'AUDIO_LENGTH'])),
});
export type DeliveryMedia = z.infer<typeof DeliveryMediaSchema>;

const Interval = z.strictObject({ startMs: z.number().int().nonnegative(), endMs: z.number().int().positive() })
  .refine(r => r.startMs < r.endMs, 'Expected a positive interval');
export type ReviewInterval = z.infer<typeof Interval>;
export const ReviewTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('audit') }),
  z.strictObject({ kind: z.literal('audio') }),
  z.strictObject({ kind: z.literal('still'), timeMs: z.number().int().nonnegative() }),
  z.strictObject({ kind: z.literal('compare'), previousJobId: z.uuid(), contextMs: z.number().int().nonnegative().optional(),
    ranges: z.array(Interval).min(1).optional() }),
]);
export type ReviewTarget = z.infer<typeof ReviewTargetSchema>;
export const DerivativeSchema = z.strictObject({
  jobId: z.uuid(), sourceJobId: z.uuid(), target: ReviewTargetSchema, outputPath: DesktopLocalProjectPathSchema.optional(),
});
export type Derivative = z.infer<typeof DerivativeSchema>;
const MasterSchema = z.strictObject({
  jobId: z.uuid(), identity: ExportOutputTargetIdentitySchema, media: DeliveryMediaSchema,
});
export type Master = z.infer<typeof MasterSchema>;
export const ReviewWorkSchema = z.strictObject({
  master: MasterSchema, previous: MasterSchema.optional(), target: ReviewTargetSchema,
});
export type ReviewWork = z.infer<typeof ReviewWorkSchema>;
export const ReviewResultSchema = z.strictObject({
  black: z.array(Interval).optional(), quiet: z.array(Interval).optional(), timingGapsMs: z.array(z.number()).optional(),
  visual: z.array(Interval).optional(), sound: z.array(Interval).optional(), excerpts: z.array(Interval).optional(),
  timeMs: z.number().optional(), truncated: z.boolean().optional(), noChanges: z.boolean().optional(),
});
export type ReviewResult = z.infer<typeof ReviewResultSchema>;
