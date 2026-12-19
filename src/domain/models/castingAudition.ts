import { z } from 'zod';
import { IdSchema, MillisecondsSchema } from './common';

const beatKinds = ['table-slam', 'kneel', 'grip'] as const;
const beat = z.strictObject({
  kind: z.enum(beatKinds),
  startMs: MillisecondsSchema, contactMs: MillisecondsSchema, endMs: MillisecondsSchema,
  target: z.strictObject({ layerId: IdSchema, markId: IdSchema }).optional(),
}).refine(row => row.startMs < row.contactMs && row.contactMs < row.endMs, 'Choose a lead-in and a contact frame inside each beat.');
const candidate = z.strictObject({
  characterId: IdSchema,
  styleNote: z.string().trim().min(1).max(120).optional(),
  try: z.array(z.strictObject({
    kind: z.enum(beatKinds), actionId: IdSchema,
    /** Explicit hand/knee Part; choosing an action's name is not calibration. */
    partId: IdSchema.optional(),
    pointConfirmed: z.literal(true).optional(),
    offset: z.strictObject({ x: z.number().finite(), y: z.number().finite() }).optional(),
  })).max(3).refine(rows => new Set(rows.map(row => row.kind)).size === rows.length),
});
export const CastingAuditionInputSchema = z.strictObject({
  shotId: IdSchema, actorLayerId: IdSchema,
  requiredBeats: z.array(beat).min(1).max(3).refine(rows => new Set(rows.map(row => row.kind)).size === rows.length),
  dialogueId: IdSchema.optional(),
  stylePreference: z.string().trim().min(1).max(120).optional(),
  table: z.strictObject({ backgroundLayerId: IdSchema, propName: z.string().trim().min(1).max(80) }).optional(),
  candidates: z.array(candidate).min(1).max(3).refine(rows => new Set(rows.map(row => row.characterId)).size === rows.length),
});
export type CastingAuditionInput = z.infer<typeof CastingAuditionInputSchema>;
