import { z } from 'zod';
import { IdSchema } from './common';
import { EditorialCharacterKnowledgeStateSchema } from './editorialReveal';

export const ComicCueTimingSchema = z.strictObject({ dialogueId: IdSchema, token: z.string().trim().min(1).max(64),
  offsetFrames: z.int().min(0).max(1440), durationFrames: z.int().min(1).max(1440) });
export const ComicCueTargetSchema = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('expression'), layerId: IdSchema, expressionId: IdSchema, mouth: z.enum(['keep', 'freeze-rest']).optional() }),
    z.strictObject({ kind: z.literal('visibility'), layerId: IdSchema, visible: z.boolean(), scope: z.enum(['eyes', 'style', 'prop', 'spirit']).optional() }),
  ]);

export const ComicCueOwnershipSchema = z.strictObject({
  shotId: IdSchema, cue: ComicCueTimingSchema, target: ComicCueTargetSchema, restoreEventId: IdSchema,
  fps: z.number().positive(), dialogueDigest: z.hash('sha256'), targetDigest: z.hash('sha256'), eventDigest: z.hash('sha256'),
});

export const ComicListenerGazeSchema = z.strictObject({
  dialogueId: IdSchema, listenerLayerId: IdSchema, targetLayerId: IdSchema, originPartId: IdSchema,
  eyePartId: IdSchema.optional(), knowledge: EditorialCharacterKnowledgeStateSchema,
  holdFrames: z.int().min(1).max(120), travel: z.number().positive().max(200),
  mode: z.enum(['immediate', 'pause-two']),
});
const ComicListenerReactionSchema = z.strictObject({ dialogueId: IdSchema, listenerLayerId: IdSchema, eventId: IdSchema,
  knowledge: EditorialCharacterKnowledgeStateSchema.optional(), mode: z.enum(['delay-two', 'omit']) });
export const ComicListenerTrialAuthorizationSchema = z.discriminatedUnion('channel', [
  z.strictObject({ channel: z.literal('reaction'), shotId: IdSchema, selection: ComicListenerReactionSchema.omit({ mode: true }) }),
  z.strictObject({ channel: z.literal('gaze'), shotId: IdSchema, selection: ComicListenerGazeSchema.omit({ mode: true }) }),
]);
export const ComicListenerTrialReceiptSchema = z.strictObject({ authorization: ComicListenerTrialAuthorizationSchema,
  mode: z.enum(['original', 'delay-two', 'omit', 'immediate', 'pause-two']),
}).refine(row => row.mode === 'original' || (row.authorization.channel === 'reaction'
  ? row.mode === 'delay-two' || row.mode === 'omit' : row.mode === 'immediate' || row.mode === 'pause-two'));
export type ComicListenerTrialAuthorization = z.infer<typeof ComicListenerTrialAuthorizationSchema>;
export type ComicListenerTrialReceipt = z.infer<typeof ComicListenerTrialReceiptSchema>;
export const ComicPerfCueSchema = z.strictObject({
  cue: ComicCueTimingSchema.optional(), target: ComicCueTargetSchema.optional(),
  reeditCueId: IdSchema.optional(),
  omitReactionEventId: IdSchema.optional(),
  soundTrial: z.strictObject({ cueId: IdSchema, clipId: IdSchema, takeId: IdSchema.nullable(),
    sequenceId: IdSchema.optional(), occurrenceId: IdSchema.optional(), mode: z.enum(['early-three', 'on-beat', 'mute'])
  }).refine(row => Boolean(row.sequenceId) === Boolean(row.occurrenceId)).optional(),
  listenerGaze: ComicListenerGazeSchema.optional(),
  listenerReaction: ComicListenerReactionSchema.optional(),
  linePresentation: z.strictObject({ dialogueId: IdSchema, subtitleHidden: z.boolean().optional(),
    muteInnerVoice: z.literal(true).optional() }).refine(row => row.subtitleHidden !== undefined || row.muteInnerVoice === true).optional(),
  muteEffects: z.array(IdSchema).min(1).max(12).refine(ids => new Set(ids).size === ids.length).optional(),
}).refine(input => Boolean(input.cue) === Boolean(input.target) && Boolean(input.target || input.muteEffects || input.omitReactionEventId || input.linePresentation || input.listenerReaction || input.listenerGaze || input.soundTrial),
  'Choose an explicit dialogue cue for a visual beat, or the effects to mute.')
  .refine(input => !input.soundTrial || !input.cue && !input.target && !input.reeditCueId && !input.omitReactionEventId && !input.muteEffects && !input.linePresentation && !input.listenerReaction && !input.listenerGaze, '只试演一个明确绑定的音效。')
  .refine(input => !(input.listenerReaction || input.listenerGaze) || !input.cue && !input.target && !input.reeditCueId && !input.omitReactionEventId && !input.muteEffects && !input.linePresentation && !(input.listenerReaction && input.listenerGaze), '仅试演一个明确的听者反应。')
  .refine(input => !input.reeditCueId || !!input.cue && !!input.target && !input.muteEffects && !input.omitReactionEventId && !input.linePresentation,
    'Re-edit only the selected cue and its owned visual keys.');
export type ComicPerfCue = z.infer<typeof ComicPerfCueSchema>;
