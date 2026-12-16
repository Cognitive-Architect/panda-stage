import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, NameSchema } from './common';
import { CompositionParameterSchema } from './compositionParameters';
import { ShotSchema } from './shot';

export const CompositionCropSchema = z.strictObject({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative(),
  width: z.number().int().positive(), height: z.number().int().positive() });
export type CompositionCrop = z.infer<typeof CompositionCropSchema>;

/** Independent transparent stage, stored separately from the episode's output Shots. */
export const CompositionDefinitionSchema = z.strictObject({
  id: IdSchema,
  name: NameSchema,
  width: z.number().int().min(1).max(8192),
  height: z.number().int().min(1).max(8192),
  content: ShotSchema,
  crop: CompositionCropSchema.optional(),
  parameters: z.array(CompositionParameterSchema).max(64).refine(entries =>
    new Set(entries.map(entry => entry.id)).size === entries.length &&
    new Set(entries.map(entry => JSON.stringify(entry.target))).size === entries.length,
  'Composition parameter identities and targets must be unique.').optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
}).superRefine(({ crop, width, height }, context) => {
  if (crop && (crop.x + crop.width > width || crop.y + crop.height > height))
    context.addIssue({ code: 'custom', path: ['crop'], message: 'The composition crop must stay within its canvas.' });
});
export type CompositionDefinition = z.infer<typeof CompositionDefinitionSchema>;
