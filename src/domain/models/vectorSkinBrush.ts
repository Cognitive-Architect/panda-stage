import { z } from 'zod';

export const VectorSkinBrushPointSchema = z.strictObject({
  x: z.number().finite().min(-1_000_000).max(1_000_000),
  y: z.number().finite().min(-1_000_000).max(1_000_000),
});
export const VectorSkinBrushStrokeSchema = z.strictObject({
  points: z.array(VectorSkinBrushPointSchema).min(1).max(128),
  radius: z.number().finite().positive().max(8192),
  strength: z.number().finite().min(0).max(1),
  mode: z.enum(['add', 'subtract', 'smooth', 'unbound', 'local-rebind']),
  boneId: z.uuid().optional(),
}).refine(input => (input.mode !== 'add' && input.mode !== 'subtract') || input.boneId !== undefined,
  'A paint stroke must target one bone from this skin.');
export type VectorSkinBrushStroke = z.infer<typeof VectorSkinBrushStrokeSchema>;

export const VectorSkinAnchorEditSchema = z.strictObject({
  anchorKey: z.string().trim().min(1).max(160), boneId: z.uuid(),
  weight: z.number().finite().min(0).max(1),
});
export type VectorSkinAnchorEdit = z.infer<typeof VectorSkinAnchorEditSchema>;
