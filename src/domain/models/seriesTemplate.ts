import { z } from 'zod';
import { IdSchema, NameSchema } from './common';
import { ResourceLibraryModeSchema } from './importProvenance';

const Version = z.number().int().min(1).max(100000);
const clock = z.number().int().nonnegative().safe();
export const SeriesTemplateSlotSchema = z.strictObject({
  id: IdSchema,
  label: NameSchema,
  kind: z.enum(['actor', 'background', 'prop', 'voice', 'recipe', 'director']),
  defaultId: z.string().trim().min(1).max(160).optional(),
  /** A recording is put on a named script row, never guessed by slot order. */
  dialogueOrdinal: z.number().int().min(1).max(4000).optional(),
  required: z.boolean().default(false),
}).refine(slot => slot.dialogueOrdinal === undefined || slot.kind === 'voice', '只有配音槽可以指定对白行。');

export const SeriesTemplateOptionsSchema = z.strictObject({
  seriesId: IdSchema,
  templateId: IdSchema,
  versionId: IdSchema,
  version: Version,
  retain: z.strictObject({
    actors: z.boolean(), sets: z.boolean(), recipes: z.boolean(), director: z.boolean(),
    subtitles: z.boolean(), delivery: z.boolean(),
  }),
  slots: z.array(SeriesTemplateSlotSchema).max(64),
});

const SeriesEpisodeOptionsShape = {
  episodeId: IdSchema, operationId: IdSchema,
  templateVersionId: IdSchema.optional(),
  productionOrder: clock, storyStart: clock, storyEnd: clock,
  resourceMode: ResourceLibraryModeSchema,
  bindings: z.record(IdSchema, z.string().trim().min(1).max(160)).optional(),
  storyNote: z.string().max(4000).optional(),
  previousEpisodeIds: z.array(IdSchema).max(32).optional(),
};
const validStoryRange = (data: { storyEnd: number; storyStart: number }) => data.storyEnd > data.storyStart;
export const SeriesEpisodeOptionsSchema = z.strictObject(SeriesEpisodeOptionsShape)
  .refine(validStoryRange, '剧情时间要有明确起止。');
/** Single episode only: omitted mode uses the approved actor default while
 * otherwise retaining frozen resources. Saved episodes and batches remain explicit. */
export const SeriesSingleEpisodeOptionsSchema = z.strictObject({ ...SeriesEpisodeOptionsShape, resourceMode: ResourceLibraryModeSchema.optional() })
  .refine(validStoryRange, '剧情时间要有明确起止。');
export type SeriesSingleEpisodeOptions = z.infer<typeof SeriesSingleEpisodeOptionsSchema>;
export function normalizeSingleSeriesEpisodeOptions(input: SeriesSingleEpisodeOptions): SeriesEpisodeOptions {
  return SeriesEpisodeOptionsSchema.parse({ ...input, resourceMode: input.resourceMode ?? 'frozen' });
}

export const SeriesTemplateStateSchema = z.strictObject({
  kind: z.enum(['template', 'episode']),
  spec: SeriesTemplateOptionsSchema,
  source: z.strictObject({ projectId: IdSchema, projectName: NameSchema, updatedAt: z.string() }),
  episode: SeriesEpisodeOptionsSchema.optional(),
  resolved: z.record(IdSchema, z.string()).optional(),
});
export type SeriesTemplateOptions = z.infer<typeof SeriesTemplateOptionsSchema>;
export type SeriesEpisodeOptions = z.infer<typeof SeriesEpisodeOptionsSchema>;
export type SeriesTemplateSlot = z.infer<typeof SeriesTemplateSlotSchema>;
