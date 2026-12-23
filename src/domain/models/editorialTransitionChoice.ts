import { z } from 'zod';
import { IdSchema } from './common';
import { EditorialMixerClipSchema } from './editorialAudioMix';
export const EditorialTransitionSchema = z.strictObject({
  kind: z.enum(['cut', 'fade', 'dissolve', 'flash', 'wipe']),
  durationMs: z.number().int().nonnegative().safe().max(30_000),
  direction: z.enum(['left', 'right']).optional(),
  preserveTiming: z.literal(true).optional(),
});
export type EditorialTransition = z.infer<typeof EditorialTransitionSchema>;



const cue = z.strictObject({ kind: z.enum(['shape', 'meaning', 'sound', 'object']), note: z.string().trim().min(1).max(160) });
const occurrence = z.strictObject({
  id: IdSchema, shotId: IdSchema, takeId: IdSchema.optional(), sourceInMs: z.int().nonnegative(),
  sourceOutMs: z.int().nonnegative(), rate: z.number().min(0.125).max(8).optional(), reverse: z.literal(true).optional(),
});
const state = z.strictObject({ transition: EditorialTransitionSchema.nullable(), clip: EditorialMixerClipSchema.nullable() });
export const EditorialTransitionPlanSchema = z.strictObject({ sequenceId: IdSchema, outgoingId: IdSchema, incomingId: IdSchema,
  transition: EditorialTransitionSchema, trigger: cue, clip: EditorialMixerClipSchema.optional(),
});
export const EditorialTransitionChoiceSchema = z.strictObject({ projectId: IdSchema, sequenceId: IdSchema,
  outgoing: occurrence, incoming: occurrence, trigger: cue, clipId: IdSchema.optional(), before: state, after: state,
}).refine(choice => (choice.clipId
  ? (choice.before.clip === null || choice.before.clip.id === choice.clipId) &&
    (choice.after.clip === null || choice.after.clip.id === choice.clipId) &&
    (choice.before.clip !== null || choice.after.clip !== null)
  : choice.before.clip === null && choice.after.clip === null), 'The audio choice must refer to a single concrete mixer clip.');
export type EditorialTransitionPlan = z.infer<typeof EditorialTransitionPlanSchema>;
export type EditorialTransitionChoice = z.infer<typeof EditorialTransitionChoiceSchema>;
export type EditorialTransitionPlacement = z.infer<typeof occurrence>;
export const EditorialTransitionReceiptSchema = z.strictObject({
  choice: EditorialTransitionChoiceSchema, applied: z.boolean(),
});
export type EditorialTransitionReceipt = z.infer<typeof EditorialTransitionReceiptSchema>;
