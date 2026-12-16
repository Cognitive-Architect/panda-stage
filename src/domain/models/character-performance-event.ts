import { z } from 'zod';
import { CHARACTER_ACTION_SOURCE_MAX_RATE, CHARACTER_ACTION_SOURCE_MIN_RATE } from '../constants';
import { CharacterPartInstanceVisualSchema } from './character';
import { FiniteNumberSchema, IdSchema, MillisecondsSchema, NameSchema } from './common';

const TimelineEventBaseShape = {
  id: IdSchema,
  layerId: IdSchema,
  startMs: MillisecondsSchema,
  endMs: MillisecondsSchema,
};

export const CharacterActionEventSchema = z.object({
  ...TimelineEventBaseShape,
  type: z.literal('character-action'),
  actionId: IdSchema,
  /** Share of a Part channel at this priority; absent is full weight. */
  weight: FiniteNumberSchema.min(0).max(1).optional(),
  /** Optional editorial label retained when an action arrangement is bound. */
  name: NameSchema.optional(),
  /**
   * #1492 additive, optional source-time window inside the referenced layered
   * action. Absent fields keep the historical behaviour where the Shot-relative
   * `shotTimeMs - startMs` clock is the action-local clock.
   */
  sourceStartMs: MillisecondsSchema.optional(),
  /** Exclusive source window end; defaults to the referenced action extent. */
  sourceEndMs: MillisecondsSchema.optional(),
  /** Positive source-to-Shot playback rate (2 = twice as fast). */
  playbackRate: FiniteNumberSchema
    .min(CHARACTER_ACTION_SOURCE_MIN_RATE)
    .max(CHARACTER_ACTION_SOURCE_MAX_RATE)
    .optional(),
  /** Half-open loop over the source window while the event is on screen. */
  loop: z.boolean().optional(),
  /** Q53: Optional finite cycle termination count for rule-based loops. */
  loopCount: z.number().int().positive().max(1_000).optional(),
  /** Q63: Optional instance-level motion amplitude multiplier (never mutates shared source action). */
  amplitudeScale: FiniteNumberSchema.min(0).max(5).optional(),
  /** Q63: Optional instance-level direction sign (+1 forward, -1 mirrored/reversed). */
  directionSign: z.union([z.literal(1), z.literal(-1)]).optional(),
}).strict().superRefine((event, context) => {
  if (event.endMs <= event.startMs) {
    context.addIssue({ code: 'custom', path: ['endMs'], message: 'Character action ranges must have positive duration.' });
  }
  if (event.sourceEndMs !== undefined) {
    const sourceStartMs = event.sourceStartMs ?? 0;
    if (event.sourceEndMs <= sourceStartMs) {
      context.addIssue({
        code: 'custom',
        path: ['sourceEndMs'],
        message: 'Character action source ranges must have positive duration.',
      });
    }
  }
});


export const CharacterPartAttachmentSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('source'), visual: CharacterPartInstanceVisualSchema }),
  z.strictObject({ kind: z.literal('inherit') }),
]);

export const CharacterPartAttachmentEventSchema = z.strictObject({
  ...TimelineEventBaseShape,
  type: z.literal('character-part-attachment'),
  partId: IdSchema,
  attachment: CharacterPartAttachmentSchema,
}).superRefine((event, context) => {
  if (event.startMs !== event.endMs) {
    context.addIssue({ code: 'custom', path: ['endMs'], message: 'Character Part attachment switches are point events.' });
  }
});
