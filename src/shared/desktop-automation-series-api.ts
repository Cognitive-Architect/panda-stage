import { z } from 'zod';
import { CharacterActionEventSchema } from '../domain/models/character-performance-event';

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
const identityList = z.strictObject({ ...base, action: z.literal('identity-list'), episodeId: id });
const bindAppearance = z.strictObject({ ...base, action: z.literal('bind-appearance'), episodeId: id,
  identityId: id, label, objectId: id });
const correction = { ...base, episodeId: id, objectId: id, fromIdentityId: id, toIdentityId: id, toLabel: label };
const previewIdentitySplit = z.strictObject({ ...correction, action: z.literal('preview-identity-split') });
const applyIdentitySplit = z.strictObject({ ...correction, action: z.literal('apply-identity-split'), expectedImpact: z.string().regex(/^[0-9a-f]{64}$/u) });
const resolveIdentityFact = z.strictObject({ ...base, action: z.literal('resolve-identity-fact'), episodeId: id, factId: id, identityId: id });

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
const timing = CharacterActionEventSchema.shape;
const savedPlayback = z.strictObject({
  basis: z.literal('authored'),
  playbackRate: timing.playbackRate.unwrap(), reverse: z.boolean(), loop: z.boolean(),
  sourceStartMs: timing.sourceStartMs, sourceEndMs: timing.sourceEndMs,
  loopCount: timing.loopCount, sourceEndBehavior: timing.sourceEndBehavior,
});
const savedUse = useTarget.extend({
  playback: savedPlayback.optional(),
  startMs: clock, endMs: clock, projectId: id, actionId: id, definitionHash,
  characterId: id.optional(), adaptation: z.enum(['as-imported', 'modified']).optional(),
  sourceProjectId: id.optional(), sourceCharacterId: id.optional(), sourceActionId: id.optional(),
  sourceDefinitionHash: definitionHash.optional(), sourceProjectUpdatedAt: z.string().optional(),
});
const performanceSelection = z.strictObject({
  shotId: id, layerId: id, eventId: id, startMs: clock, endMs: clock,
  comparisonId: id.optional(),
});
const performanceRange = performanceSelection.refine(item => item.startMs < item.endMs, 'Expected a nonempty selected range.');
const performanceContext = performanceSelection.extend({
  reasonAuthor: label, conditions: label, usage: z.enum(['example', 'counterexample']),
}).refine(item => item.startMs < item.endMs, 'Expected a nonempty selected range.');
const recommendationScope = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('series') }), z.strictObject({ kind: z.literal('work'), episodeId: id }),
  z.strictObject({ kind: z.literal('style'), label }),
]);
const reviewHash = z.string().regex(/^[0-9a-f]{64}$/u);
const usage = z.enum(['example', 'counterexample']);
const approval = z.strictObject({ director: label, scope: recommendationScope, note: z.string().trim().max(512).optional(), performance: performanceContext.optional(),
  performanceHash: z.string().regex(/^[0-9a-f]{64}$/u).optional() });
const approvalHistory = approval.extend({
  sourcePin,
  outcome: z.enum(['source-replaced', 'withdrawn', 'superseded']),
});
export const SeriesResourceSchema = z.strictObject({
  id, episodeId: id, resourceId: id, kind: z.enum(['recipe', 'animation-segment', 'shot-template', 'whole-shot', 'motion-preset', 'character-action']),
  status: z.enum(['unused-candidate', 'used', 'director-approved']), recordedBy: label,
  suitability: z.string().trim().max(512), scope: label.optional(),
  sourcePin: sourcePin.optional(), actualUses: z.array(savedUse).max(64).optional(), approval: approval.optional(), scopedApprovals: z.array(approval).optional(), approvalHistory: z.array(approvalHistory).optional(),
  selection: performanceRange.optional(), recommendationExclusions: z.array(recommendationScope).max(32).optional(),
}).refine(item => item.status !== 'director-approved' || Boolean(item.scope), 'Director approval requires an explicit scope.');
const saveResource = z.strictObject({ ...base, action: z.literal('save-resource'), resource: SeriesResourceSchema, sourceLocation: sourceLocation.optional() });
const reviewPerformance = z.strictObject({ ...base, action: z.literal('review-performance'), resourceRecordId: id });
const recordUse = z.strictObject({ ...base, action: z.literal('record-resource-use'), resourceRecordId: id, use: useTarget });
const approve = z.strictObject({ ...base, action: z.literal('approve-resource'), resourceRecordId: id, approval,
  expectedDefinitionHash: reviewHash.optional(), expectedPerformanceHash: reviewHash.optional(),
}).refine(item => !item.approval.performance || Boolean(item.expectedDefinitionHash && item.expectedPerformanceHash && item.approval.note),
  'A selected performance requires a reviewed version and a reason.');
const withdrawApproval = z.strictObject({ ...base, action: z.literal('withdraw-approval'), resourceRecordId: id,
  approvalScope: recommendationScope.optional(), performanceUsage: usage.optional(),
}).refine(item => Boolean(item.approvalScope) === Boolean(item.performanceUsage), 'Specify scope and usage together.');
const setRecommendationExclusion = z.strictObject({ ...base, action: z.literal('exclude-resource'),
  resourceRecordId: id, scope: recommendationScope, excluded: z.boolean(),
});
const previewRemoval = z.strictObject({ ...base, action: z.literal('preview-performance-removal'), resourceRecordId: id, historyIndex: clock.optional() });
const clearPerformance = z.strictObject({ ...base, action: z.literal('clear-performance-history'), resourceRecordId: id,
  expectedHistoryHash: reviewHash, historyIndex: clock.optional(),
});
const projectContext = z.strictObject({ ...base, action: z.literal('performance-context'), projectId: z.uuid() });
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
  topic: label.optional(), resourceRecordId: id.optional(), recommendResources: z.boolean().optional(), recommendationStyle: label.optional(), resourceStatus: z.enum(['unused-candidate', 'used', 'director-approved']).optional(), storyTime: clock.optional(), offset: clock.optional(),
  limit: z.number().int().min(1).max(24).optional(),
}).refine(row => !(row.openingSession || row.openingGoal || row.continuityIntent) || Boolean(row.episodeId && row.openingShotId),
  'Opening context requires an explicit episode and Shot.');
export const DesktopSeriesCommandSchema = z.discriminatedUnion('action', [link, bind, identityList, bindAppearance, previewIdentitySplit, applyIdentitySplit, resolveIdentityFact, record, capture, withdraw, saveResource, withdrawResource, recordUse, reviewPerformance, approve, withdrawApproval, setRecommendationExclusion, previewRemoval, clearPerformance, projectContext, locateEvidence, observeEvidence, observeHistory, locateResource, assetReferences, query]);
export type DesktopSeriesCommand = z.infer<typeof DesktopSeriesCommandSchema>;

// The trusted workbench exposes only continuity operations needed for performance review.
const workbenchQuery = z.strictObject({ ...base, action: z.literal('query'), episodeId: id,
  resourceRecordId: id.optional(), recommendResources: z.literal(true), recommendationStyle: label.optional(),
  identityIds: z.array(id).max(32).optional(), offset: clock.optional(),
});
const workbenchSave = z.strictObject({ ...base, action: z.literal('save-resource'),
  resource: z.strictObject({ id, episodeId: id, resourceId: id, kind: z.literal('character-action'),
    status: z.literal('unused-candidate'), recordedBy: label, suitability: z.string().trim().max(512), selection: performanceRange }),
});
const workbenchExclude = z.strictObject({ ...base, action: z.literal('exclude-resource'), resourceRecordId: id,
  scope: z.strictObject({ kind: z.literal('work'), episodeId: id }), excluded: z.boolean(),
});
export const WorkbenchPerformanceCommandSchema = z.union([
  projectContext, identityList, bindAppearance, previewIdentitySplit, applyIdentitySplit, resolveIdentityFact, workbenchSave, recordUse, reviewPerformance, approve, withdrawApproval, workbenchExclude,
  previewRemoval, clearPerformance, workbenchQuery,
]);
export const WorkbenchPerformanceScopeSchema = z.strictObject({
  projectRoot: z.string().min(1).max(4096), projectId: z.uuid(), openInstanceId: clock, revision: clock, episodeId: id.optional(),
});
export type WorkbenchPerformanceScope = z.infer<typeof WorkbenchPerformanceScopeSchema>;
export const WorkbenchPerformanceRequestSchema = z.strictObject({
  editor: WorkbenchPerformanceScopeSchema, command: WorkbenchPerformanceCommandSchema,
});
