import { z } from 'zod';
import { IdSchema } from './common';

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

export const ComicPerfCueSchema = z.strictObject({
  cue: ComicCueTimingSchema.optional(), target: ComicCueTargetSchema.optional(),
  reeditCueId: IdSchema.optional(),
  omitReactionEventId: IdSchema.optional(),
  soundTrial: z.strictObject({ cueId: IdSchema, clipId: IdSchema, takeId: IdSchema.nullable(),
    sequenceId: IdSchema.optional(), occurrenceId: IdSchema.optional(), mode: z.enum(['early-three', 'on-beat', 'mute'])
  }).refine(row => Boolean(row.sequenceId) === Boolean(row.occurrenceId)).optional(),
  listenerReaction: z.strictObject({ dialogueId: IdSchema, listenerLayerId: IdSchema, eventId: IdSchema, mode: z.enum(['delay-two', 'omit']) }).optional(),
  linePresentation: z.strictObject({ dialogueId: IdSchema, subtitleHidden: z.boolean().optional(),
    muteInnerVoice: z.literal(true).optional() }).refine(row => row.subtitleHidden !== undefined || row.muteInnerVoice === true).optional(),
  muteEffects: z.array(IdSchema).min(1).max(12).refine(ids => new Set(ids).size === ids.length).optional(),
}).refine(input => Boolean(input.cue) === Boolean(input.target) && Boolean(input.target || input.muteEffects || input.omitReactionEventId || input.linePresentation || input.listenerReaction || input.soundTrial),
  'Choose an explicit dialogue cue for a visual beat, or the effects to mute.')
  .refine(input => !input.soundTrial || !input.cue && !input.target && !input.reeditCueId && !input.omitReactionEventId && !input.muteEffects && !input.linePresentation && !input.listenerReaction, '只试演一个明确绑定的音效。')
  .refine(input => !input.listenerReaction || !input.cue && !input.target && !input.reeditCueId && !input.omitReactionEventId && !input.muteEffects && !input.linePresentation, '仅试演一个明确的听者反应。')
  .refine(input => !input.reeditCueId || !!input.cue && !!input.target && !input.muteEffects && !input.omitReactionEventId && !input.linePresentation,
    'Re-edit only the selected cue and its owned visual keys.');
export type ComicPerfCue = z.infer<typeof ComicPerfCueSchema>;
