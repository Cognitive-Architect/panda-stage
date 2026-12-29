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
  z.strictObject({ kind: z.literal('dialogue'), ...ShotRef, dialogueId: IdSchema, channel: z.enum(['dialogue', 'narration']) }),
  z.strictObject({ kind: z.literal('subtitle'), ...ShotRef, dialogueId: IdSchema }),
  z.strictObject({ kind: z.literal('sequence-subtitle'), cueId: IdSchema }),
]);
export const EditorialCharacterKnowledgeStateSchema = z.enum(['saw', 'heard', 'misread', 'pretends', 'unaware']);
// Character rehearsal recipes have a narrower vocabulary. A witness seeing
// a prop does not imply recognition, let alone knowing its origin.
export const StoryKnowledgeStateSchema = EditorialCharacterKnowledgeStateSchema.or(z.enum([
  'no-contact', 'opportunity', 'noticed', 'recognized', 'suspects', 'confirmed', 'concealed',
]));
export const StoryFunctionSchema = z.enum(['information', 'first-sight', 'handover', 'action', 'setup', 'misdirection', 'reversal']);
export const DisclosureSchema = z.enum(['hint', 'strong-inference', 'explicit']);
const Knowledge = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('character'), characterId: IdSchema,
    state: StoryKnowledgeStateSchema, inference: z.literal(true).optional(),
    at: RevealPointSchema, note: Note.optional() }),
  z.strictObject({ kind: z.literal('narrator'), at: RevealPointSchema, note: Note.optional() }),
]);
export const EditorialRevealSchema = z.strictObject({
  id: IdSchema, name: NameSchema, happens: RevealPointSchema,
  sourceClue: z.strictObject({ sourceId: IdSchema, clueKey: z.string().trim().min(1).max(120) }).optional(),
  audienceTargetMs: Time,
  directorNote: Note.optional(), audienceFeedback: Note.optional(),
  knowledge: z.array(Knowledge).max(48),
  evidence: z.array(z.strictObject({ id: IdSchema, at: RevealPointSchema, note: Note, channel: z.enum(['picture', 'sound']).optional(),
    storyFunction: StoryFunctionSchema.optional(), disclosure: DisclosureSchema.optional(),
    disposition: z.enum(['review', 'intentional-early']) })).max(48)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length && rows.every(row => !row.channel ||
      (row.channel === 'picture' ? row.at.kind === 'frame' || row.at.kind === 'driver' : row.at.kind === 'audio' || row.at.kind === 'mix-audio'))),
  reactions: z.array(z.strictObject({ id: IdSchema, at: RevealPointSchema, note: Note, characterId: IdSchema.optional(),
    storyFunction: StoryFunctionSchema.optional(), disclosure: DisclosureSchema.optional(),
    disposition: z.enum(['review', 'intentional-early']).optional() })).max(48)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length),
});
export type EditorialReveal = z.infer<typeof EditorialRevealSchema>;
export type RevealPoint = z.infer<typeof RevealPointSchema>;

/** Explicit correspondence: only the order of these two dedicated effect cues. */
export const EditorialRevealOrderSelectionSchema = z.strictObject({
  sourceSequenceId: IdSchema,
  mappings: z.tuple([
    z.strictObject({ sourceClueId: IdSchema, targetClueId: IdSchema }),
    z.strictObject({ sourceClueId: IdSchema, targetClueId: IdSchema }),
  ]),
}).refine(({ mappings: [a, b] }) => a.sourceClueId !== b.sourceClueId && a.targetClueId !== b.targetClueId,
  '请选择两条不同的来源线索及两条不同的目标线索。');
export type EditorialRevealOrderSelection = z.infer<typeof EditorialRevealOrderSelectionSchema>;
