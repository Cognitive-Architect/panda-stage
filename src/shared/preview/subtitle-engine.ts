import { z } from 'zod';
import { SubtitleRevealMsSchema } from '../../domain/models/subtitle';

export const SubtitleCueSchema = z
  .object({
    id: z.uuid(),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
    text: z.string().trim().min(1).max(500),
    styleId: z.uuid().optional(),
    revealMs: SubtitleRevealMsSchema.optional(),
  })
  .refine((cue) => cue.endMs > cue.startMs, {
    message: 'Subtitle cue endMs must be greater than startMs.',
  });

export const SubtitleTrackSchema = z
  .array(SubtitleCueSchema)
  .superRefine((cues, context) => {
    const sorted = [...cues].sort((left, right) => left.startMs - right.startMs);
    for (let index = 1; index < sorted.length; index += 1) {
      const previous = sorted[index - 1];
      const current = sorted[index];
      if (previous && current && current.startMs < previous.endMs) {
        context.addIssue({
          code: 'custom',
          message: 'Subtitle cues cannot overlap.',
          path: [index, 'startMs'],
        });
      }
    }
  });

export type SubtitleCue = z.infer<typeof SubtitleCueSchema>;

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const cueGraphemeEnds = new WeakMap<SubtitleCue, number[]>();

export function capSubtitleAtGrapheme(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  return text.slice(0, segmenter.segment(text).containing(maxUnits)?.index ?? maxUnits);
}

export function subtitleTextAtTime(cue: SubtitleCue, timeMs: number): string {
  if (!cue.revealMs) return cue.text;
  // Leave the end of a short caption window readable rather than hiding its final glyph.
  const duration = Math.min(cue.revealMs, Math.floor((cue.endMs - cue.startMs) * 0.8));
  const elapsed = Math.max(0, timeMs - cue.startMs);
  if (elapsed >= duration) return cue.text;
  let ends = cueGraphemeEnds.get(cue);
  if (!ends) {
    ends = Array.from(segmenter.segment(cue.text), ({ index, segment }) => index + segment.length);
    cueGraphemeEnds.set(cue, ends);
  }
  const index = Math.floor((ends.length - 1) * elapsed / duration);
  return cue.text.slice(0, ends[index]);
}

/**
 * Dialogue authoring rejects new overlaps, but legacy projects can still
 * contain them. Keep one stable winner for every renderer and preview caller:
 * latest start, then latest end, then the binary id order.
 */
export function compareSubtitleCuePriority(
  left: Pick<SubtitleCue, 'startMs' | 'endMs' | 'id'>,
  right: Pick<SubtitleCue, 'startMs' | 'endMs' | 'id'>,
): number {
  const idOrder = left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  return right.startMs - left.startMs || right.endMs - left.endMs || idOrder;
}

export function evaluateSubtitleAtTime(
  cues: readonly SubtitleCue[],
  timeMs: number,
): SubtitleCue | null {
  const parsedTimeMs = z.number().int().nonnegative().parse(timeMs);
  const cue = cues.filter(value => parsedTimeMs >= value.startMs && parsedTimeMs < value.endMs)
    .sort(compareSubtitleCuePriority)[0];
  return cue ? cue.revealMs ? { ...cue, text: subtitleTextAtTime(cue, parsedTimeMs) } : cue : null;
}
