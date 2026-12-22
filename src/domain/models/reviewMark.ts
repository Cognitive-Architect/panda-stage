import { z } from 'zod';
import { FiniteNumberSchema, IdSchema, MillisecondsSchema } from './common';

const point = z.strictObject({ x: FiniteNumberSchema, y: FiniteNumberSchema });

/** Review ink is fixed to the recorded view, never a drawing layer or an effect trigger. */
export const ReviewMarkSchema = z.strictObject({
  id: IdSchema,
  timeMs: MillisecondsSchema,
  range: z.strictObject({ startMs: MillisecondsSchema, endMs: MillisecondsSchema }).optional(),
  tool: z.enum(['ellipse', 'arrow', 'freehand', 'box']),
  points: z.array(point).min(2),
  text: z.string().trim().max(500).optional(),
  camera: z.boolean().optional(),
  target: z.strictObject({ layerId: IdSchema, name: z.string(), position: point }).optional(),
  occurrence: z.strictObject({ sequenceId: IdSchema, occurrenceId: IdSchema, takeId: IdSchema.optional() }).optional(),
}).refine(mark => !mark.range || mark.range.startMs <= mark.timeMs && mark.timeMs < mark.range.endMs);

export type ReviewMark = z.infer<typeof ReviewMarkSchema>;
