import { LayerSourceSchema } from '../domain/models/layer';
import { z } from 'zod';
import { ActionReferenceRegionSchema } from '../domain/models/actionReference';
import { ResourceLibraryResourceKindSchema } from '../domain/models/importProvenance';

const time = z.int().nonnegative();
const term = z.string().trim().min(1).max(80);
const recordId = z.string().trim().min(1).max(128);
export const MuseHistorySelectionSchema = z.strictObject({
  seriesId: recordId, resourceRecordId: recordId, shotId: z.uuid(), layerId: z.uuid(), eventId: z.uuid(),
  startMs: time, endMs: time,
}).refine(row => row.startMs < row.endMs, 'Select the authorized scene range.');
export const MuseSearchBasisSchema = z.strictObject({
  appearance: z.strictObject({ assetId: z.uuid(), sha256: z.string().regex(/^[a-f0-9]{64}$/u), region: ActionReferenceRegionSchema.optional() }).optional(),
  rhythm: z.strictObject({ shotId: z.uuid(), layerId: z.uuid(), startMs: time, endMs: time })
    .refine(row => row.startMs < row.endMs, 'Select a nonempty scene range.').optional(),
  history: z.array(MuseHistorySelectionSchema).max(8).refine(rows => new Set(rows.map(row => JSON.stringify(row))).size === rows.length,
    'Select each historical range at most once.').optional(),
  looseFiles: z.boolean().optional(),
});
export const MuseSearchFiltersSchema = z.strictObject({
  include: z.array(term).max(10), exclude: z.array(term).max(10), order: z.enum(['text', 'appearance', 'rhythm']),
});
export const MuseSearchRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('start'), basis: MuseSearchBasisSchema, filters: MuseSearchFiltersSchema }),
  z.strictObject({ kind: z.literal('continue'), searchId: z.uuid(), filters: MuseSearchFiltersSchema }),
]);
const timed = z.strictObject({ shotId: z.uuid(), layerId: z.uuid().optional(), layerKind: z.enum(LayerSourceSchema.options.map(option => option.shape.kind.value)).optional(), eventId: z.uuid().optional(),
  startMs: time, endMs: time, frameMs: time.optional(), shotName: z.string() });
export const MuseSearchRowSchema = z.strictObject({
  key: z.string(), name: z.string(), kind: z.union([ResourceLibraryResourceKindSchema, z.enum(['part', 'file', 'interaction'])]),
  labels: z.array(z.string()), matches: z.array(z.string()), locator: z.discriminatedUnion('scope', [
    z.strictObject({ scope: z.literal('project'), projectId: z.uuid(), objectId: z.string(), uses: z.array(timed) }),
    z.strictObject({ scope: z.literal('library'), entryId: z.uuid(), versionId: z.uuid(), definitionId: z.uuid(), subObjectId: z.string().optional(), uses: z.array(timed) }),
    z.strictObject({ scope: z.literal('history'), seriesId: recordId, resourceRecordId: recordId, episodeId: recordId,
      projectId: z.uuid(), use: timed, canOpenFrame: z.boolean() }),
    z.strictObject({ scope: z.literal('folder'), relativePath: z.string(), sourceVersion: z.string() }),
  ]),
  appearance: z.strictObject({ mode: z.enum(['same-file-version', 'color-layout', 'not-measured']), score: z.number().optional(), reason: z.string() }),
  rhythm: z.strictObject({ mode: z.enum(['marked-gaps', 'not-measured']), score: z.number().optional(), reason: z.string() }),
});
export const MuseSearchResultSchema = z.strictObject({
  searchId: z.uuid(), revision: time, filters: MuseSearchFiltersSchema, rows: z.array(MuseSearchRowSchema).max(48),
  appearanceMode: z.enum(['color-layout', 'exact-version-only', 'not-requested']),
  rhythmMode: z.enum(['marked-gaps', 'not-measured', 'not-requested']),
  historyUnavailable: time, libraryVersionsUnsearched: time.optional(), libraryVersionsUnavailable: time.optional(), historyChoices: z.array(z.strictObject({ label: z.string(), range: MuseHistorySelectionSchema })).max(24), truncated: z.boolean(),
});
export type MuseHistorySelection = z.infer<typeof MuseHistorySelectionSchema>;
export type MuseSearchBasis = z.infer<typeof MuseSearchBasisSchema>;
export type MuseSearchRequest = z.infer<typeof MuseSearchRequestSchema>;
export type MuseSearchResult = z.infer<typeof MuseSearchResultSchema>;
export type MuseSearchRow = z.infer<typeof MuseSearchRowSchema>;
