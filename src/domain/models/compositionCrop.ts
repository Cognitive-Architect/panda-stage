import { z } from 'zod';

export const CompositionCropSchema = z.strictObject({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative(),
  width: z.number().int().positive(), height: z.number().int().positive() });
export type CompositionCrop = z.infer<typeof CompositionCropSchema>;
