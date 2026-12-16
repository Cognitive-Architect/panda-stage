import { z } from 'zod';

export const NativeBitmapTraceOptionsSchema = z.strictObject({
  colors: z.number().int().min(1).max(12).default(4),
  precision: z.number().min(0).max(1).default(0.65),
  smoothing: z.number().min(0).max(1).default(0.4),
});
export type NativeBitmapTraceOptions = z.infer<typeof NativeBitmapTraceOptionsSchema>;
