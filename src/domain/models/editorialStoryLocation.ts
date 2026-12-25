import { z } from 'zod';

export const StoryLocationSchema = z.strictObject({
  kind: z.enum(['dialogue', 'action']),
  eventId: z.uuid(), content: z.string(), shotId: z.uuid(), shotName: z.string(),
  sequenceId: z.uuid().nullable(), occurrenceId: z.uuid().nullable(), takeId: z.uuid().nullable(),
  takeName: z.string().nullable(), sourceTimeMs: z.int().nonnegative(), outputTimeMs: z.int().nonnegative(),
  available: z.boolean(),
});
export type StoryLocation = z.infer<typeof StoryLocationSchema>;
