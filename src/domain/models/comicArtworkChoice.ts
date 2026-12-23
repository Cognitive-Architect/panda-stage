import { z } from 'zod';
import { ComicPerfCueSchema } from './comicPerfCue';

/** User-declared purpose and manually located cue, not a judgment of comedy or
 * a rights grant. Both image versions must independently have project-use evidence. */
export const ComicArtworkChoiceSchema = z.strictObject({
  purpose: z.string().trim().min(1).max(120),
  cue: ComicPerfCueSchema.shape.cue.unwrap(),
});
export type ComicArtworkChoice = z.infer<typeof ComicArtworkChoiceSchema>;
