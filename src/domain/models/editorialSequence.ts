import { EditorialPresentationSchema, EditorialSubtitleSchema } from './editorialPresentation';
import { EditorialAudioMixSchema } from './editorialAudioMix';
import { z } from 'zod';
import { IdSchema, NameSchema } from './common';

const Time = z.number().int().nonnegative().safe();
export const EditorialRangeSchema = z.strictObject({ startMs: Time, endMs: Time })
  .refine(range => range.endMs > range.startMs, '作品范围需要正时长。');
export const EditorialTransitionSchema = z.strictObject({
  kind: z.enum(['cut', 'fade', 'dissolve', 'flash', 'wipe']),
  durationMs: Time.max(30_000),
  direction: z.enum(['left', 'right']).optional(),
});
export type EditorialTransition = z.infer<typeof EditorialTransitionSchema>;

export const EditorialOccurrenceSchema = z.strictObject({
  id: IdSchema, shotId: IdSchema, takeId: IdSchema.optional(),
  sourceInMs: Time, sourceOutMs: Time,
  rate: z.number().finite().min(0.125).max(8).optional(), reverse: z.literal(true).optional(),
  transitionIn: EditorialTransitionSchema.optional(),
  dialogueOffsetMs: z.number().int().min(-20_000).max(20_000).optional(),
}).refine(row => row.sourceOutMs > row.sourceInMs, '引用需要正时长。');
export const EditorialMarkerSchema = z.strictObject({ id: IdSchema, timeMs: Time, label: NameSchema,
  occurrenceId: IdSchema.optional(),
});
export const EditorialSequenceSchema = z.strictObject({
  id: IdSchema, name: NameSchema,
  occurrences: z.array(EditorialOccurrenceSchema).max(2048),
  markers: z.array(EditorialMarkerSchema).max(512).optional(),
  range: EditorialRangeSchema.optional(),
  audioMix: EditorialAudioMixSchema.optional(),
  subtitleCues: z.array(EditorialSubtitleSchema).max(4096).optional(),
  presentations: z.array(EditorialPresentationSchema).max(12).optional(),
});
export type EditorialSequence = z.infer<typeof EditorialSequenceSchema>;
export type EditorialOccurrence = z.infer<typeof EditorialOccurrenceSchema>;
