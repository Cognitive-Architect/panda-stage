import { z } from 'zod';
import { IdSchema, MillisecondsSchema } from './common';
import { ShotFinalSchema } from './shotFinal';

export const ArsenalNoteCategorySchema = z.enum(['choice', 'rejected', 'repair', 'missing', 'protect', 'next']);
const content = { category: ArsenalNoteCategorySchema, text: z.string().trim().min(1).max(1000) };
const location = { timeMs: MillisecondsSchema, layerId: IdSchema.optional() };
/** Local production notes. A matching version only means that the authored inputs still match. */
export const ArsenalNoteSchema = z.strictObject({
  id: IdSchema, source: z.enum(['agent', 'director']), ...content, ...location, version: ShotFinalSchema,
});
export type ArsenalNote = z.infer<typeof ArsenalNoteSchema>;
export const ArsenalNoteEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('add'), ...content, ...location }),
  z.strictObject({ kind: z.literal('revise'), id: IdSchema, ...content }),
  z.strictObject({ kind: z.literal('recheck'), id: IdSchema }),
  z.strictObject({ kind: z.literal('remove'), id: IdSchema }),
]);
export type ArsenalNoteEdit = z.infer<typeof ArsenalNoteEditSchema>;
