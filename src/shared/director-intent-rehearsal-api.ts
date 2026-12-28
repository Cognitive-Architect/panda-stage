import { z } from 'zod';
import { DirectorStyleId } from '../domain/models/directorStyle';
import { MuseHistorySelectionSchema } from './muse-search-api';

const Id = z.uuid();
const clock = z.int().nonnegative();
const range = z.strictObject({ startMs: clock, endMs: clock }).refine(r => r.startMs < r.endMs);
const intention = z.enum(['suspicion', 'shock', 'anger', 'fear', 'comedy']);
export const DirectorIntentLabels = { suspicion: '怀疑', shock: '震惊', anger: '愤怒', fear: '害怕', comedy: '喜剧' } as const;
const beat = z.strictObject({
  layerId: Id, purpose: z.string().trim().min(1).max(140), concealment: z.string().trim().max(140),
  revealMs: clock, curve: z.array(z.strictObject({ timeMs: clock, mood: intention, intensity: z.number().min(0).max(1), expressionId: Id.optional() })).min(1).max(8),
});
const variant = z.strictObject({
  intent: intention, beat, actionId: Id.optional(), delayMs: clock.max(3000).optional(),
  micro: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('keep') }), z.strictObject({ kind: z.literal('still'), eventId: Id }),
    z.strictObject({ kind: z.literal('slower'), eventId: Id, playbackRate: z.number().min(0.25).max(0.95) }),
    z.strictObject({ kind: z.literal('prop'), layerId: Id, assetId: Id }),
  ]).optional(),
});
export const IntentRehearsalStart = z.strictObject({
  kind: z.literal('intent-start'), expectedRevision: clock, shotId: Id, dialogueId: Id,
  eventId: Id, borrow: z.array(range).max(8).optional(),
  plan: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('intent'), variants: z.array(variant).length(5)
      .refine(rows => new Set(rows.map(row => row.intent)).size === 5, 'Provide the five different creative readings.') }),
    z.strictObject({ kind: z.literal('wait'), beat }),
  ]),
});
const styleTarget = {
  replaceReviewId: Id.optional(),
  privateOccurrence: z.strictObject({ sequenceId: Id, occurrenceId: Id, takeId: Id.nullable() }).optional(),
};
export const DirectorStyleCameraStart = z.strictObject({
  kind: z.literal('style-camera-start'), expectedRevision: clock, shotId: Id, timeMs: clock,
  inheritedZoom: z.number().finite().min(0.01).max(20), exceptionZoom: z.number().finite().min(0.01).max(20),
  // An optional explicitly selected, locally authored rule. The claimed zoom
  // is checked against its current native value rather than inferred from text.
  inheritedStyleId: DirectorStyleId.optional(),
  ...styleTarget,
}).refine(input => input.inheritedZoom !== input.exceptionZoom, 'Provide two distinct camera readings.');
export const DirectorStyleComparisonSchema = z.strictObject({
  selection: MuseHistorySelectionSchema, token: z.hash('sha256'),
  relationship: z.enum(['callback', 'avoid-repeat']), note: z.string().trim().min(1).max(140),
});
const styleReactionFields = {
  shotId: Id, dialogueId: Id, clipId: Id, segment: range,
  inheritedStyleId: DirectorStyleId, inheritedReactionMs: clock.max(3000), exceptionDelayMs: clock.max(3000),
  comparison: DirectorStyleComparisonSchema.optional(),
};
export const DirectorStyleSoundStart = z.strictObject({
  kind: z.literal('style-sound-start'), expectedRevision: clock, ...styleReactionFields, ...styleTarget,
}).refine(input => input.inheritedReactionMs !== input.exceptionDelayMs, 'Provide two distinct reaction delays.');
export const DirectorStyleReactionReceiptSchema = z.strictObject({ ...styleReactionFields, sourceExitMs: clock });
export type DirectorStyleReactionReceipt = z.infer<typeof DirectorStyleReactionReceiptSchema>;
export type DirectorStyleComparison = z.infer<typeof DirectorStyleComparisonSchema>;
const styleGazeFields = {
  shotId: Id, layerId: Id, targetLayerId: Id, originPartId: Id,
  headPartIds: z.array(Id).min(1).max(12), eyePartIds: z.array(Id).max(8),
  cueFrame: clock, segment: range, holdFrames: clock.min(1).max(100),
  headTravel: z.number().finite().min(0).max(200), eyeTravel: z.number().finite().min(0).max(200),
  inheritedStyleId: DirectorStyleId, inheritedReactionMs: clock.max(3000), exceptionDelayMs: clock.max(3000),
  comparison: DirectorStyleComparisonSchema.optional(),
};
export const DirectorStyleGazeStart = z.strictObject({
  kind: z.literal('style-gaze-start'), expectedRevision: clock, ...styleGazeFields, ...styleTarget,
}).refine(input => input.inheritedReactionMs !== input.exceptionDelayMs, 'Provide distinct gaze timings.');
export const DirectorStyleGazeReceiptSchema = z.strictObject(styleGazeFields);
export const DirectorStyleGazeLocationSchema = DirectorStyleGazeReceiptSchema.pick({
  layerId: true, targetLayerId: true, originPartId: true, headPartIds: true, eyePartIds: true, cueFrame: true,
});
export function gazeLocation({ layerId, targetLayerId, originPartId, headPartIds, eyePartIds, cueFrame }: DirectorStyleGazeReceipt) {
  return { layerId, targetLayerId, originPartId, headPartIds, eyePartIds, cueFrame };
}
export type DirectorStyleGazeReceipt = z.infer<typeof DirectorStyleGazeReceiptSchema>;
/** One explicitly scoped scene with two independent native variables. The
 * director may keep either variable, both, or neither after blind review. */
export const DirectorStyleSceneStart = z.strictObject({
  kind: z.literal('style-scene-start'), expectedRevision: clock, shotId: Id, ...styleTarget,
  sound: z.strictObject(styleReactionFields),
  gaze: DirectorStyleGazeReceiptSchema,
}).refine(input => input.sound.shotId === input.shotId && input.gaze.shotId === input.shotId &&
  input.sound.segment.startMs === input.gaze.segment.startMs && input.sound.segment.endMs === input.gaze.segment.endMs &&
  input.sound.inheritedStyleId === input.gaze.inheritedStyleId && input.sound.inheritedReactionMs === input.gaze.inheritedReactionMs &&
  input.sound.inheritedReactionMs !== input.sound.exceptionDelayMs && input.gaze.inheritedReactionMs !== input.gaze.exceptionDelayMs,
  'Use the same shot, segment and inherited rule, with explicit distinct exceptions.');
export const IntentRehearsalNote = z.strictObject({
  kind: z.literal('intent-note'), expectedRevision: clock, setId: Id, candidateId: Id,
  saw: z.string().trim().min(1).max(240), unclear: z.string().trim().min(1).max(240),
});
export const IntentRehearsalReveal = z.strictObject({ kind: z.literal('intent-reveal'), expectedRevision: clock, setId: Id });
export type IntentInput = z.infer<typeof IntentRehearsalStart>;
export type IntentNote = Pick<z.infer<typeof IntentRehearsalNote>, 'saw' | 'unclear'>;
