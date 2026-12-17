import { z } from 'zod';
import { CHARACTER_ACTION_SOURCE_MAX_RATE, CHARACTER_ACTION_SOURCE_MIN_RATE } from '../constants';

export const CompositionPlaybackSchema = z.strictObject({
  startMs: z.number().int().nonnegative().safe(),
  firstFrame: z.number().int().nonnegative().safe(),
  endFrameExclusive: z.number().int().positive().safe(),
  rate: z.number().finite().min(CHARACTER_ACTION_SOURCE_MIN_RATE).max(CHARACTER_ACTION_SOURCE_MAX_RATE),
  reverse: z.boolean(),
  loop: z.boolean(),
  /** Editable frame windows preserve exact frame boundaries on either integer export/authoring grid. */
  frameWindow: z.literal(true).optional(),
  passes: z.number().int().min(1).max(10000).optional(),
  endBehavior: z.enum(['hold', 'release']),
}).superRefine((input, context) => {
  if (input.firstFrame >= input.endFrameExclusive) context.addIssue({ code: 'custom', path: ['endFrameExclusive'],
    message: 'The composition source range must contain a frame.' });
  if (input.passes !== undefined && !input.loop) context.addIssue({ code: 'custom', path: ['passes'],
    message: 'A finite pass count requires looping.' });
});
export type CompositionPlayback = z.infer<typeof CompositionPlaybackSchema>;
