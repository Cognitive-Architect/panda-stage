import { z } from 'zod';

export const DeliveryMediaSchema = z.strictObject({
  width: z.number().int().positive(), height: z.number().int().positive(), fps: z.number().positive(),
  video: z.string(), audio: z.string().nullable(), durationMs: z.number().nonnegative(), frames: z.number().int().positive().nullable(),
  audioOffsetMs: z.number().optional(), audioLengthDeltaMs: z.number().optional(),
  warnings: z.array(z.enum(['AUDIO_OFFSET', 'AUDIO_LENGTH'])),
});
export type DeliveryMedia = z.infer<typeof DeliveryMediaSchema>;
