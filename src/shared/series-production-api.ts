import { z } from 'zod';
import { SeriesEpisodeOptionsSchema } from '../domain/models/seriesTemplate';
import { ScriptDirectionSchema } from '../domain/models/directorStyle';
import { AudioOverrideForSeriesSchema, GenesisRecipeSelectionsSchema, GenesisSceneOverridesSchema, GenesisScriptUpdateRequestSchema } from './genesis-script-api';
import { ProjectNameSchema } from './project-api';

const Location = z.string().trim().min(1).max(4096);
export const SeriesScriptInputSchema = z.strictObject({
  script: z.string().trim().min(1).max(32000),
  direction: ScriptDirectionSchema.optional(),
  scene: GenesisSceneOverridesSchema.optional(),
  audioByOrdinal: AudioOverrideForSeriesSchema.optional(),
  recipeByName: GenesisRecipeSelectionsSchema.optional(),
  update: GenesisScriptUpdateRequestSchema.optional(),
  allowPartial: z.boolean().default(true),
});
export const SeriesEpisodeProductionInputSchema = z.strictObject({
  name: ProjectNameSchema, episode: SeriesEpisodeOptionsSchema, input: SeriesScriptInputSchema,
});
export const SeriesBatchSubmissionSchema = z.strictObject({
  batchId: z.uuid(), parentDirectory: Location, templateRoot: Location,
  episodes: z.array(SeriesEpisodeProductionInputSchema).min(1).max(12)
    .refine(rows => new Set(rows.map(row => row.episode.episodeId)).size === rows.length &&
      new Set(rows.map(row => row.name.toLocaleLowerCase())).size === rows.length &&
      new Set(rows.map(row => row.episode.operationId)).size === rows.length, '分集名称、身份和操作身份必须各自唯一。'),
});
export const SeriesBatchContinueSchema = z.strictObject({
  batchId: z.uuid(), episodeId: z.uuid(), operationId: z.uuid(),
  expectedProjectUpdatedAt: z.string().min(1).max(80), input: SeriesScriptInputSchema,
});
export const SeriesBatchActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('submit'), value: SeriesBatchSubmissionSchema }),
  z.strictObject({ kind: z.literal('status'), batchId: z.uuid() }),
  z.strictObject({ kind: z.literal('recover'), batchId: z.uuid() }),
  z.strictObject({ kind: z.literal('inspect-episode'), batchId: z.uuid(), episodeId: z.uuid() }),
  z.strictObject({ kind: z.literal('continue'), value: SeriesBatchContinueSchema }),
]);
export type SeriesBatchAction = z.infer<typeof SeriesBatchActionSchema>;

const EpisodeResult = z.strictObject({
  name: z.string(), episodeId: z.uuid(), productionOrder: z.number().int(), storyStart: z.number().int(), storyEnd: z.number().int(),
  operationId: z.uuid(), state: z.enum(['pending', 'running', 'uncertain', 'partial', 'completed', 'failed']),
  projectRoot: z.string().optional(), projectId: z.uuid().optional(), projectUpdatedAt: z.string().optional(),
  sourceId: z.uuid().optional(), resultingShotIds: z.array(z.uuid()).optional(), notices: z.array(z.string()).optional(),
});
export const SeriesEpisodeEditingSchema = z.strictObject({
  episodeId: z.uuid(), savedAt: z.string(), sourceId: z.uuid().optional(),
  shots: z.array(z.strictObject({ id: z.uuid(), name: z.string(), dialogues: z.array(z.strictObject({
    id: z.uuid(), text: z.string(), hasRecording: z.boolean(),
  })) })),
  recordings: z.array(z.strictObject({ id: z.uuid(), name: z.string() })),
});
export type SeriesEpisodeEditing = z.infer<typeof SeriesEpisodeEditingSchema>;
export const SeriesBatchReceiptSchema = z.strictObject({ batchId: z.uuid(), templateVersionId: z.uuid(),
  episodes: z.array(EpisodeResult), editing: SeriesEpisodeEditingSchema.optional() });
export const SeriesBatchResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), value: SeriesBatchReceiptSchema }),
  z.strictObject({ ok: z.literal(false), message: z.string() }),
]);
export type SeriesBatchReceipt = z.infer<typeof SeriesBatchReceiptSchema>;
