import { z } from 'zod';
import { IdSchema, NameSchema } from './common';
import { EffectDriverSchema } from './effectCue';
const VisualDriver = EffectDriverSchema.refine(row => row.kind === 'marker' || row.kind === 'event');

const Time = z.number().int().nonnegative().safe();
const Note = z.string().trim().min(1).max(240);
const ShotRef = { occurrenceId: IdSchema, shotId: IdSchema };
export const RevealPointSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('frame'), ...ShotRef, sourceTimeMs: Time }),
  z.strictObject({ kind: z.literal('driver'), ...ShotRef, driver: VisualDriver }),
  z.strictObject({ kind: z.literal('audio'), ...ShotRef, clipId: IdSchema }),
  z.strictObject({ kind: z.literal('mix-audio'), clipId: IdSchema }),
]);
const Knowledge = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('character'), characterId: IdSchema,
    state: z.enum(['saw', 'heard', 'misread', 'pretends', 'unaware']),
    at: RevealPointSchema, note: Note.optional() }),
  z.strictObject({ kind: z.literal('narrator'), at: RevealPointSchema, note: Note.optional() }),
]);
export const EditorialRevealSchema = z.strictObject({
  id: IdSchema, name: NameSchema, happens: RevealPointSchema,
  audienceTargetMs: Time,
  knowledge: z.array(Knowledge).max(48),
  evidence: z.array(z.strictObject({ id: IdSchema, at: RevealPointSchema, note: Note,
    disposition: z.enum(['review', 'intentional-early']) })).max(48)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
  reactions: z.array(z.strictObject({ id: IdSchema, at: RevealPointSchema, note: Note, characterId: IdSchema.optional() })).max(48)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
});
export type EditorialReveal = z.infer<typeof EditorialRevealSchema>;
export type RevealPoint = z.infer<typeof RevealPointSchema>;
