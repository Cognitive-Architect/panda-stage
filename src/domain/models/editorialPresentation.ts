import { z } from 'zod';
import { IdSchema, NameSchema } from './common';

export const EditorialSubtitleSchema = z.strictObject({
  id: IdSchema, text: z.string().trim().min(1).max(6000), startMs: z.int().nonnegative(),
  endMs: z.int().positive(), styleId: IdSchema.optional(), anchorY: z.number().min(0).max(1).optional(),
}).refine(row => row.endMs > row.startMs, '字幕必须有合法正时长。');

export const EditorialPresentationSchema = z.strictObject({
  id: IdSchema, name: NameSchema,
  width: z.number().int().min(2).max(8192).multipleOf(2), height: z.number().int().min(2).max(8192).multipleOf(2),
  fit: z.enum(['contain', 'cover']).default('cover'),
  cropPosition: z.number().min(0).max(1).optional(),
  centerX: z.number().min(0).max(1).optional(), centerY: z.number().min(0).max(1).optional(),
  subtitleAnchorY: z.number().min(0).max(1).optional(),
  subtitleFit: z.literal('viewport').optional(),
  hideSubtitles: z.boolean().optional(),
  introShotId: IdSchema.optional(), outroShotId: IdSchema.optional(),
  watermark: z.strictObject({ assetId: IdSchema, opacity: z.number().min(0).max(1),
    scale: z.number().min(0.01).max(0.35) }).optional(),
  grade: z.strictObject({ saturation: z.number().min(0).max(4), contrast: z.number().min(0).max(4),
    brightness: z.number().min(0).max(4) }).optional(),
});
export type EditorialSubtitle = z.infer<typeof EditorialSubtitleSchema>;
export type EditorialPresentation = z.infer<typeof EditorialPresentationSchema>;
