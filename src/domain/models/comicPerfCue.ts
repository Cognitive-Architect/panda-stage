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

const ComicListenerEventTriggerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('action'), eventId: IdSchema }),
  z.strictObject({ kind: z.literal('sfx'), clipId: IdSchema, anchor: z.enum(['clip-start', 'sync-point']) }),
]);
export type ComicListenerEventTrigger = z.infer<typeof ComicListenerEventTriggerSchema>;
const listenerTriggerShape = { dialogueId: IdSchema.optional(), eventTrigger: ComicListenerEventTriggerSchema.optional() };
const explicitListenerTrigger = (input: { dialogueId?: string; eventTrigger?: ComicListenerEventTrigger; knowledge?: unknown }) =>
  Boolean(input.dialogueId) !== Boolean(input.eventTrigger) && (!input.eventTrigger || !!input.knowledge);

export const ComicListenerGazeSchema = z.strictObject({
  ...listenerTriggerShape, listenerLayerId: IdSchema, targetLayerId: IdSchema, originPartId: IdSchema,
  eyePartId: IdSchema.optional(), knowledge: EditorialCharacterKnowledgeStateSchema,
  holdFrames: z.int().min(1).max(120), travel: z.number().positive().max(200),
  mode: z.enum(['immediate', 'pause-two']),
});
export const ComicGazeOwnershipSchema = z.strictObject({
  id: IdSchema, shotId: IdSchema, input: ComicListenerGazeSchema, fps: z.number().positive(),
  digest: z.hash('sha256'),
});
export type ComicGazeOwnership = z.infer<typeof ComicGazeOwnershipSchema>;
const ComicListenerReactionSchema = z.strictObject({ ...listenerTriggerShape, listenerLayerId: IdSchema, eventId: IdSchema,
  knowledge: EditorialCharacterKnowledgeStateSchema.optional(), mode: z.enum(['delay-two', 'omit']) });
const ComicListenerExpressionSchema = z.strictObject({ ...listenerTriggerShape, listenerLayerId: IdSchema,
  expressionId: IdSchema, knowledge: EditorialCharacterKnowledgeStateSchema, holdFrames: z.int().min(1).max(120),
  beforeEndFrames: z.int().min(1).max(120).optional(), mode: z.enum(['immediate', 'pause-two']) });
export const ComicListenerTrialAuthorizationSchema = z.discriminatedUnion('channel', [
  z.strictObject({ channel: z.literal('reaction'), shotId: IdSchema, selection: ComicListenerReactionSchema.omit({ mode: true }) }),
  z.strictObject({ channel: z.literal('gaze'), shotId: IdSchema, selection: ComicListenerGazeSchema.omit({ mode: true }) }),
  z.strictObject({ channel: z.literal('expression'), shotId: IdSchema, selection: ComicListenerExpressionSchema.omit({ mode: true }) }),
]).refine(row => explicitListenerTrigger(row.selection), '选择一个明确的听者触发源。')
  .refine(row => row.channel !== 'expression' || row.selection.beforeEndFrames === undefined || !!row.selection.dialogueId,
    '句尾提前只适用于明确对白。');
export const ComicListenerTrialReceiptSchema = z.strictObject({ authorization: ComicListenerTrialAuthorizationSchema,
  mode: z.enum(['original', 'delay-two', 'omit', 'immediate', 'pause-two']),
}).refine(row => row.mode === 'original' || (row.authorization.channel === 'reaction'
  ? row.mode === 'delay-two' || row.mode === 'omit' : row.mode === 'immediate' || row.mode === 'pause-two'));
export type ComicListenerTrialAuthorization = z.infer<typeof ComicListenerTrialAuthorizationSchema>;
export type ComicListenerTrialReceipt = z.infer<typeof ComicListenerTrialReceiptSchema>;
/** A single author-declared beat with independent member channels on the
 * editable source clock. Non-participation is not omission of authored keys. */
const ensembleIdentity = { listenerLayerId: IdSchema, knowledge: EditorialCharacterKnowledgeStateSchema };
const ensembleExpression = z.strictObject({ ...ensembleIdentity, channel: z.literal('expression'), expressionId: IdSchema,
  holdFrames: z.int().min(1).max(120), offsetFrames: z.int().min(0).max(120) });
/** A native generated switch owns exactly its restoration event, not an entire
 * expression track. Values and trigger remain available for exact re-edit checks. */
export const ComicListenerExpressionPairSchema = z.strictObject({
  ...listenerTriggerShape, shotId: IdSchema, restoreEventId: IdSchema,
  expressionId: IdSchema, restoreExpressionId: IdSchema, startMs: z.int().nonnegative(),
  restoreMs: z.int().positive(), sourceFps: z.number().positive(),
}).refine(row => Boolean(row.dialogueId) !== Boolean(row.eventTrigger) && row.restoreMs > row.startMs);
const ensembleLook = { ...ensembleIdentity, targetLayerId: IdSchema, originPartId: IdSchema,
  holdFrames: z.int().min(1).max(120), travel: z.number().positive().max(200), offsetFrames: z.int().min(0).max(120) };
export const ComicListenerEnsembleSchema = z.strictObject({
  ...listenerTriggerShape,
  scope: z.strictObject({ sequenceId: IdSchema.nullable(), occurrenceId: IdSchema.nullable(), takeId: IdSchema.nullable(),
    sourceFps: z.number().positive(), privateOccurrence: z.literal(true).optional() }).refine(row => (!row.occurrenceId || !!row.sequenceId) && (!row.privateOccurrence || !!row.occurrenceId)),
  members: z.array(z.discriminatedUnion('channel', [
    z.strictObject({ ...ensembleLook, channel: z.literal('gaze'), eyePartId: IdSchema }),
    z.strictObject({ ...ensembleLook, channel: z.literal('head') }),
    ensembleExpression,
    z.strictObject({ ...ensembleIdentity, channel: z.literal('reaction'), eventId: IdSchema, offsetFrames: z.int().min(0).max(120) }),
    z.strictObject({ ...ensembleIdentity, channel: z.literal('none') }),
  ])).min(2).max(8),
}).refine(row => Boolean(row.dialogueId) !== Boolean(row.eventTrigger), '选择同一个明确节拍。')
  .refine(row => {
    const active = row.members.filter(member => member.channel !== 'none');
    return new Set(row.members.map(member => member.listenerLayerId)).size === row.members.length &&
      active.length > 0 && active.every((member, i) => i === 0 || member.offsetFrames >= active[i - 1]!.offsetFrames);
  }, '每名听者只声明一次，按反应先后排列。');
export type ComicListenerEnsemble = z.infer<typeof ComicListenerEnsembleSchema>;
export const ComicListenerOccurrenceProjectionSchema = z.strictObject({
  scope: ComicListenerEnsembleSchema.shape.scope, takeId: IdSchema, activeTakeId: IdSchema,
}).refine(row => row.scope.privateOccurrence === true && row.takeId !== row.activeTakeId);
export type ComicListenerOccurrenceProjection = z.infer<typeof ComicListenerOccurrenceProjectionSchema>;
/** The parent ensemble candidate is not permission to adopt its subset. */
export const ComicListenerLocalReceiptSchema = z.strictObject({
  candidateId: IdSchema, candidateVersion: z.int().positive(), listenerLayerId: IdSchema,
  channel: z.enum(['gaze', 'head', 'reaction', 'expression']),
});
export type ComicListenerLocalReceipt = z.infer<typeof ComicListenerLocalReceiptSchema>;


export const ComicPerfCueSchema = z.strictObject({
  cue: ComicCueTimingSchema.optional(), target: ComicCueTargetSchema.optional(),
  reeditCueId: IdSchema.optional(),
  omitReactionEventId: IdSchema.optional(),
  soundTrial: z.strictObject({ cueId: IdSchema, clipId: IdSchema, takeId: IdSchema.nullable(),
    sequenceId: IdSchema.optional(), occurrenceId: IdSchema.optional(), mode: z.enum(['early-three', 'on-beat', 'mute'])
  }).refine(row => Boolean(row.sequenceId) === Boolean(row.occurrenceId)).optional(),
  listenerEnsemble: ComicListenerEnsembleSchema.optional(),
  listenerGaze: ComicListenerGazeSchema.optional(),
  listenerReaction: ComicListenerReactionSchema.optional(),
  listenerExpression: ComicListenerExpressionSchema.optional(),
  linePresentation: z.strictObject({ dialogueId: IdSchema, subtitleHidden: z.boolean().optional(),
    muteInnerVoice: z.literal(true).optional() }).refine(row => row.subtitleHidden !== undefined || row.muteInnerVoice === true).optional(),
  muteEffects: z.array(IdSchema).min(1).max(12).refine(ids => new Set(ids).size === ids.length).optional(),
}).refine(input => Boolean(input.cue) === Boolean(input.target) && Boolean(input.target || input.muteEffects || input.omitReactionEventId || input.linePresentation || input.listenerReaction || input.listenerGaze || input.listenerExpression || input.soundTrial || input.listenerEnsemble),
  'Choose an explicit dialogue cue for a visual beat, or the effects to mute.')
  .refine(input => !input.listenerEnsemble || !input.cue && !input.target && !input.muteEffects && !input.omitReactionEventId &&
    !input.linePresentation && !input.reeditCueId && !input.listenerGaze && !input.listenerReaction && !input.listenerExpression && !input.soundTrial,
    '多人节拍只试演明确声明的独立通道。')
  .refine(input => !input.soundTrial || !input.cue && !input.target && !input.reeditCueId && !input.omitReactionEventId && !input.muteEffects && !input.linePresentation && !input.listenerReaction && !input.listenerGaze && !input.listenerExpression, '只试演一个明确绑定的音效。')
  .refine(input => {
    const channels = [input.listenerReaction, input.listenerGaze, input.listenerExpression].filter(row => row !== undefined);
    return !channels.length || channels.length === 1 && explicitListenerTrigger(channels[0]!) && !input.cue && !input.target && !input.reeditCueId && !input.omitReactionEventId && !input.muteEffects && !input.linePresentation;
  }, '仅试演一个明确触发的独立听者通道。')
  .refine(input => input.listenerExpression?.beforeEndFrames === undefined || !!input.listenerExpression.dialogueId,
    '句尾提前只适用于明确对白。')
  .refine(input => !input.reeditCueId || !!input.cue && !!input.target && !input.muteEffects && !input.omitReactionEventId && !input.linePresentation,
    'Re-edit only the selected cue and its owned visual keys.');
export type ComicPerfCue = z.infer<typeof ComicPerfCueSchema>;
