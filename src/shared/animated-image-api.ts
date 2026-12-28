import { z } from 'zod';
import { ReferenceMediaRangeSchema } from './asset-import-api';

export const AnimatedImageRequest = z.strictObject({
  format: z.enum(['apng', 'webp', 'gif']),
  bytes: z.instanceof(Uint8Array),
  mode: z.enum(['cover', 'motion', 'still', 'frames']),
  range: ReferenceMediaRangeSchema.optional(),
});
export type AnimatedImageRequest = z.infer<typeof AnimatedImageRequest>;
export const AnimatedImageFrame = z.strictObject({
  index: z.int().nonnegative(),
  startMs: z.number().nonnegative(), durationMs: z.number().positive(),
  png: z.instanceof(Uint8Array),
});
export type AnimatedImageFrame = z.infer<typeof AnimatedImageFrame>;
export const AnimatedImageInfo = z.strictObject({
  width: z.int().positive(), height: z.int().positive(),
  frameCount: z.int().positive(), playCount: z.int().nonnegative(),
  startMs: z.number().nonnegative(), endMs: z.number().positive(), durationMs: z.number().positive(),
});
export type AnimatedImageInfo = z.infer<typeof AnimatedImageInfo>;
export const AnimatedImageReply = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('frame'), frame: AnimatedImageFrame }),
  z.strictObject({ kind: z.literal('done'), info: AnimatedImageInfo }),
  z.strictObject({ kind: z.literal('error'), message: z.string().max(512) }),
]);
