import { z } from 'zod';
import { FiniteNumberSchema, IdSchema, NameSchema } from './common';

export const LayerContactPointSchema = z.strictObject({ x: FiniteNumberSchema, y: FiniteNumberSchema });
export const LayerContactKindSchema = z.enum(['ground', 'seat', 'hinge', 'grip']);
export const LayerContactMarkSchema = z.strictObject({
  id: IdSchema, name: NameSchema, kind: LayerContactKindSchema,
  start: LayerContactPointSchema, end: LayerContactPointSchema.optional(),
}).refine(mark => mark.kind === 'ground' || mark.kind === 'seat'
  ? !!mark.end && Math.hypot(mark.end.x - mark.start.x, mark.end.y - mark.start.y) >= 1
  : mark.end === undefined, 'Draw two distinct endpoints for a support line; hinges and grips use one point.');
export const LayerContactMarksSchema = z.array(LayerContactMarkSchema).max(32)
  .refine(marks => new Set(marks.map(mark => mark.id)).size === marks.length, 'Duplicate contact mark ID.');
export type LayerContactMark = z.infer<typeof LayerContactMarkSchema>;
export type LayerContactKind = z.infer<typeof LayerContactKindSchema>;
