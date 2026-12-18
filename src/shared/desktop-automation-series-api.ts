import { z } from 'zod';

const id = z.string().min(1).max(128);
const label = z.string().trim().min(1).max(256);
const clock = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const base = { name: z.literal('series.continuity'), seriesId: id };
export const SeriesTimeRangeSchema = z.strictObject({ start: clock, end: clock }).refine(
  ({ start, end }) => start < end, 'Expected a nonempty half-open story-time range.',
);
export const SeriesEpisodeSchema = z.strictObject({
  episodeId: id, projectId: id, projectRoot: z.string().min(1).max(4096),
  productionOrder: clock, label, story: SeriesTimeRangeSchema,
});
export const SeriesBindingSchema = z.strictObject({
  identityId: id, label, kind: z.enum(['character', 'prop', 'scene']),
  episodeId: id, objectId: id,
});
export const SeriesFactContextSchema = z.strictObject({
  episodeId: id, identityId: id, topic: label, story: SeriesTimeRangeSchema,
});
export const SeriesEvidenceSchema = z.strictObject({ shotId: id, layerId: id, timeMs: clock });
const link = z.strictObject({ ...base, action: z.literal('link-episode'), episode: SeriesEpisodeSchema });
const bind = z.strictObject({ ...base, action: z.literal('bind'), binding: SeriesBindingSchema });
const record = z.strictObject({
  ...base, action: z.literal('record'), factId: id, context: SeriesFactContextSchema,
  kind: z.enum(['story-declaration', 'creative-inference']),
  value: z.string().trim().min(1).max(2048), declaredBy: label,
});
const capture = z.strictObject({
  ...base, action: z.literal('capture'), factId: id, context: SeriesFactContextSchema, evidence: SeriesEvidenceSchema,
});
const sourceLocation = z.strictObject({ shotId: id, timeMs: clock });
const sourcePin = z.strictObject({ projectId: id, definitionHash: z.string().regex(/^[0-9a-f]{64}$/u), projectUpdatedAt: z.string(),
  location: sourceLocation.optional() });
const useTarget = z.strictObject({ episodeId: id, shotId: id, layerId: id, eventId: id });
const definitionHash = z.string().regex(/^[0-9a-f]{64}$/u);
const savedUse = useTarget.extend({
  startMs: clock, endMs: clock, projectId: id, actionId: id, definitionHash,
  characterId: id.optional(), adaptation: z.enum(['as-imported', 'modified']).optional(),
  sourceProjectId: id.optional(), sourceCharacterId: id.optional(), sourceActionId: id.optional(),
  sourceDefinitionHash: definitionHash.optional(), sourceProjectUpdatedAt: z.string().optional(),
});
const approval = z.strictObject({ director: label, scope: z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('series') }), z.strictObject({ kind: z.literal('work'), episodeId: id }),
  z.strictObject({ kind: z.literal('style'), label }),
]), note: z.string().trim().max(512).optional() });
export const SeriesResourceSchema = z.strictObject({
  id, episodeId: id, resourceId: id, kind: z.enum(['recipe', 'animation-segment', 'shot-template', 'whole-shot', 'motion-preset', 'character-action']),
  status: z.enum(['unused-candidate', 'used', 'director-approved']), recordedBy: label,
  suitability: z.string().trim().max(512), scope: label.optional(),
  sourcePin: sourcePin.optional(), actualUses: z.array(savedUse).max(64).optional(), approval: approval.optional(),
}).refine(item => item.status !== 'director-approved' || Boolean(item.scope), 'Director approval requires an explicit scope.');
const saveResource = z.strictObject({ ...base, action: z.literal('save-resource'), resource: SeriesResourceSchema, sourceLocation: sourceLocation.optional() });
const recordUse = z.strictObject({ ...base, action: z.literal('record-resource-use'), resourceRecordId: id, use: useTarget });
const approve = z.strictObject({ ...base, action: z.literal('approve-resource'), resourceRecordId: id, approval });
const withdrawApproval = z.strictObject({ ...base, action: z.literal('withdraw-approval'), resourceRecordId: id });
const withdrawResource = z.strictObject({ ...base, action: z.literal('withdraw-resource'), resourceRecordId: id });
const withdraw = z.strictObject({ ...base, action: z.literal('withdraw'), factId: id });
const locateEvidence = z.strictObject({ ...base, action: z.literal('locate-evidence'), factId: id });
const observeEvidence = z.strictObject({ ...base, action: z.literal('observe-evidence'), factId: id, jobId: z.uuid() });
const observeHistory = z.strictObject({ ...base, action: z.literal('observe-history'),
  episodeId: id, shotId: id, timeMs: clock, jobId: z.uuid(),
});
const locateResource = z.strictObject({ ...base, action: z.literal('locate-resource'), resourceRecordId: id,
  target: z.strictObject({ episodeId: id, characterId: id }).optional() });
const assetReferences = z.strictObject({
  ...base, action: z.literal('asset-references'), episodeId: id,
  assetIds: z.array(z.uuid()).min(1).max(12).refine(ids => new Set(ids).size === ids.length, 'Use unique asset IDs.'),
  offset: clock.max(100_000).optional(), limit: z.number().int().min(1).max(20).optional(),
});
const query = z.strictObject({
  ...base, action: z.literal('query'), episodeId: id.optional(), openingShotId: id.optional(), identityIds: z.array(id).max(32).optional(),
  openingSession: z.strictObject({ sessionId: z.uuid(), projectId: z.uuid(), instanceId: clock, expectedRevision: clock }).optional(),
  openingGoal: label.optional(), continuityIntent: z.enum(['review', 'intentional-change']).optional(),
  topic: label.optional(), resourceStatus: z.enum(['unused-candidate', 'used', 'director-approved']).optional(), storyTime: clock.optional(), offset: clock.optional(),
  limit: z.number().int().min(1).max(24).optional(),
}).refine(row => !(row.openingSession || row.openingGoal || row.continuityIntent) || Boolean(row.episodeId && row.openingShotId),
  'Opening context requires an explicit episode and Shot.');
export const DesktopSeriesCommandSchema = z.discriminatedUnion('action', [link, bind, record, capture, withdraw, saveResource, withdrawResource, recordUse, approve, withdrawApproval, locateEvidence, observeEvidence, observeHistory, locateResource, assetReferences, query]);
export type DesktopSeriesCommand = z.infer<typeof DesktopSeriesCommandSchema>;
