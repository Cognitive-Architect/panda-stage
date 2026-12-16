import { z } from 'zod';
import { IdSchema, IsoDateTimeSchema, NameSchema } from './common';
import { ShotSchema } from './shot';

/** Independent transparent stage, stored separately from the episode's output Shots. */
export const CompositionDefinitionSchema = z.strictObject({
  id: IdSchema,
  name: NameSchema,
  width: z.number().int().min(1).max(8192),
  height: z.number().int().min(1).max(8192),
  content: ShotSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type CompositionDefinition = z.infer<typeof CompositionDefinitionSchema>;
