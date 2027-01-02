import { SeriesQuotaPolicySchema, SeriesQuotaBatchActionSchema, SeriesQuotaReceiptSchema } from './series-quota-api';
import { OriginalSeriesDeliveryProofSchema, OriginalSeriesDeliveryQuerySchema } from './series-delivery-api';
import { z } from 'zod';
import { SeriesEpisodeOptionsSchema } from '../domain/models/seriesTemplate';
import { DirectorCameraModeSchema, ScriptDirectionSchema } from '../domain/models/directorStyle';
import { AudioOverrideForSeriesSchema, GenesisRecipeSelectionsSchema, GenesisSceneOverridesSchema, GenesisScriptUpdateRequestSchema } from './genesis-script-api';
import { ProjectNameSchema } from './project-api';
import { RehearsalDeferredBeatsSchema } from './desktop-automation-rehearsal-api';
import { ProductionRecoveryBlockerSchema, ProductionRecoveryConflictSchema } from './structured-script-input';

const Location = z.string().trim().min(1).max(4096);
export const SeriesScriptInputSchema = z.strictObject({
  script: z.string().trim().min(1).max(32000),
  direction: ScriptDirectionSchema.optional(),
  episodeCamera: DirectorCameraModeSchema.optional(),
  scene: GenesisSceneOverridesSchema.optional(),
  audioByOrdinal: AudioOverrideForSeriesSchema.optional(),
  recipeByName: GenesisRecipeSelectionsSchema.optional(),
  update: GenesisScriptUpdateRequestSchema.optional(),
  allowPartial: z.boolean().default(true),
});
export const SeriesAssistantModeSchema = z.enum(['assist', 'collaborate', 'autonomous']);
export const SeriesEpisodeProductionPolicySchema = z.enum(['quality', 'balanced', 'deadline']);
export const SeriesEpisodeProductionInputSchema = z.strictObject({
  name: ProjectNameSchema, episode: SeriesEpisodeOptionsSchema, input: SeriesScriptInputSchema,
  productionPolicy: SeriesEpisodeProductionPolicySchema.optional(),
});
const BudgetMetric = z.strictObject({
  limit: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  spent: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  estimated: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  reserve: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});
export const SeriesProductionBriefSchema = z.strictObject({
  source: z.enum(['authorized-text', 'saved-episodes']),
  goal: z.string().trim().min(1).max(2000),
  freedom: z.enum(['faithful', 'adaptable']),
  assistantMode: SeriesAssistantModeSchema.optional(),
  mustKeep: z.array(z.string().trim().min(1).max(500)).max(20),
  deadline: z.iso.datetime({ offset: true }).optional(),
  deliverables: z.array(z.enum(['editable-cut', 'preview', 'final-delivery'])).min(1).max(3),
  priority: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('rough-cuts') }),
    z.strictObject({ kind: z.literal('episode'), episodeId: z.uuid() }),
    z.strictObject({ kind: z.literal('shot'), episodeId: z.uuid(), block: z.number().int().positive() }),
  ]),
  budget: z.strictObject({
    timeMs: BudgetMetric.optional(), calls: BudgetMetric.optional(), visibleQuotaUnits: BudgetMetric.optional(),
    cost: BudgetMetric.extend({ currency: z.string().regex(/^[A-Z]{3}$/) }).optional(),
  }),
});
const PresetChoices = SeriesProductionBriefSchema.pick({ freedom: true, deliverables: true }).extend({
  productionPolicy: SeriesEpisodeProductionPolicySchema,
}).strict();
export const SeriesProductionPresetSchema = z.strictObject({
  id: z.uuid(), name: z.string().trim().min(1).max(80), choices: PresetChoices,
  scope: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('personal') }),
    z.strictObject({ kind: z.literal('series'), seriesId: z.uuid() }),
  ]),
});
export type SeriesProductionBrief = z.infer<typeof SeriesProductionBriefSchema>;
const PlanningEpisode = z.strictObject({ episodeId: z.uuid(), name: z.string(), status: z.enum(['ready', 'partial', 'blocked']),
  productionPolicy: SeriesEpisodeProductionPolicySchema.optional(),
  policyNextStep: z.enum(['resolve-required-input', 'review-timing', 'protect-quality-allow-delay',
    'prioritize-key-performance', 'cover-story-preview', 'resolve-production-gaps', 'continue-refining']).optional(),
  shots: z.array(z.strictObject({ block: z.number().int(), label: z.string(), shotId: z.uuid().optional() })), notices: z.array(z.string()),
  resourceNeeds: z.array(z.strictObject({ kind: z.string(), name: z.string().nullable(), status: z.string() })),
});
export const SeriesProductionPlanSchema = z.strictObject({
  brief: SeriesProductionBriefSchema,
  budgetStatus: z.enum(['limited', 'unknown', 'within-plan']),
  refine: z.enum(['defer', 'after-rough-cuts', 'priority-first']),
  candidateLimit: z.literal(1), external: z.literal('paused'),
  commonSlots: z.array(z.strictObject({ id: z.uuid(), label: z.string(), kind: z.string(), resourceId: z.string() })),
  episodes: z.array(PlanningEpisode),
});
export type SeriesProductionPlan = z.infer<typeof SeriesProductionPlanSchema>;
const SubmissionBrief = SeriesProductionBriefSchema.partial({ freedom: true, deliverables: true });
export const SeriesBatchSubmissionSchema = z.strictObject({
  batchId: z.uuid(), parentDirectory: Location, templateRoot: Location,
  brief: SubmissionBrief.optional(),
  presetId: z.uuid().optional(), quotaPolicy: SeriesQuotaPolicySchema.optional(),
  episodes: z.array(SeriesEpisodeProductionInputSchema).min(1).max(12)
    .refine(rows => new Set(rows.map(row => row.episode.episodeId)).size === rows.length &&
      new Set(rows.map(row => row.name.toLocaleLowerCase())).size === rows.length &&
      new Set(rows.map(row => row.episode.operationId)).size === rows.length, '分集名称、身份和操作身份必须各自唯一。'),
}).refine(value => value.presetId ? Boolean(value.brief) :
  !value.brief || Boolean(value.brief.freedom && value.brief.deliverables),
'使用制作预设须填写本次制作计划；未选预设须明确改编范围与交付物。');
export const SeriesBatchContinueSchema = z.strictObject({
  batchId: z.uuid(), episodeId: z.uuid(), operationId: z.uuid(),
  expectedProjectUpdatedAt: z.string().min(1).max(80), input: SeriesScriptInputSchema,
});
const SeriesPropFillSchema = z.strictObject({
  batchId: z.uuid(), episodeId: z.uuid(), expectedProjectUpdatedAt: z.string().min(1).max(80),
  shotId: z.uuid(), block: z.number().int().positive(), item: z.number().int().nonnegative(), assetId: z.uuid(),
});
const SeriesPropFillReceiptSchema = z.strictObject({
  episodeId: z.uuid(), shotId: z.uuid(), layerId: z.uuid().optional(), savedAt: z.string(),
  assetId: z.uuid(), label: z.string(), preview: z.string(), placement: z.enum(['retain-transform', 'add-missing']),
});
export type SeriesPropFillReceipt = z.infer<typeof SeriesPropFillReceiptSchema>;
const EpisodeLocation = {
  batchId: z.uuid(), episodeId: z.uuid(), projectId: z.uuid(), projectRoot: Location,
};
const ManifestDigest = z.string().regex(/^[a-f0-9]{64}$/u);
const PortableShotIds = z.array(z.uuid()).min(1).max(16).refine(rows => new Set(rows).size === rows.length);
const PortableShotBaseline = z.strictObject({ shotId: z.uuid(), digest: ManifestDigest, assetIds: z.array(z.uuid()).max(32), dependencyIssueCount: z.number().int().nonnegative(), dependencyScope: z.literal('selected-assets-only') });
const ListedAssets = z.array(z.uuid()).max(32).refine(rows => new Set(rows).size === rows.length, '素材 ID 重复。');
export const PortableEpisodeCheckPacketSchema = z.strictObject({
  version: z.literal(1), packetId: z.uuid(), episodeId: z.uuid(), projectId: z.uuid(),
  seriesId: z.uuid(), templateId: z.uuid(), templateVersionId: z.uuid(), savedManifest: ManifestDigest,
  operation: z.strictObject({ operationId: z.uuid(), state: z.enum(['pending', 'running', 'uncertain', 'partial', 'completed', 'failed']), authority: z.literal('recorded-only') }).optional(),
  shots: z.array(PortableShotBaseline).min(1).max(16).refine(rows => new Set(rows.map(row => row.shotId)).size === rows.length).optional(),
  assets: z.array(z.strictObject({ assetId: z.uuid(), sha256: ManifestDigest.optional() })).max(32)
    .refine(rows => new Set(rows.map(row => row.assetId)).size === rows.length, '素材 ID 重复。'),
});
const PortableEpisodeCheckSchema = z.strictObject({
  authority: z.literal('metadata-comparison-only'),
  saved: z.enum(['same-saved-manifest', 'local-saved-version-differs']),
  assets: z.array(z.strictObject({ assetId: z.uuid(),
    status: z.enum(['verified-bytes', 'missing', 'different', 'not-verified']),
    incomingStatus: z.enum(['verified-bytes', 'missing', 'different', 'not-verified']).optional(),
  })).max(32),
  shots: z.array(z.strictObject({ shotId: z.uuid(), local: z.enum(['unchanged', 'changed', 'missing']),
    affectedAssetIds: z.array(z.uuid()).max(32), baselineDependencyIssueCount: z.number().int().nonnegative(),
    localDependencyIssueCount: z.number().int().nonnegative().optional(), dependencyScope: z.literal('selected-assets-only'),
    incoming: z.enum(['unchanged', 'changed', 'missing']).optional(),
    incomingAffectedAssetIds: z.array(z.uuid()).max(32).optional(),
    incomingDependencyIssueCount: z.number().int().nonnegative().optional(),
    comparisonScope: z.literal('shot-structure-only').optional(),
    comparison: z.enum(['same', 'local-only', 'incoming-only', 'divergent']).optional() })).max(16).optional(),
  wroteProject: z.literal(false),
});
const SeriesTemplateUpgrade = z.strictObject({
  batchId: z.uuid(), templateRoot: Location, expectedVersionId: z.uuid(),
  scope: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('all-unstarted') }),
    z.strictObject({ kind: z.literal('selected'), episodeIds: z.array(z.uuid()).min(1).max(12)
      .refine(ids => new Set(ids).size === ids.length) }),
  ]),
});
const SlotVersionEvidence = z.strictObject({
  resourceId: z.string(), name: z.string(), libraryVersionId: z.uuid().optional(),
  definitionDigest: ManifestDigest, mediaDigest: ManifestDigest.optional(),
  media: z.enum(['verified', 'unknown', 'not-required']),
});
// The legacy asset fields identify the two slot resources (character IDs for actor slots).
const SceneAddress = { shotId: z.uuid(), layerId: z.uuid().optional(), dialogueId: z.uuid().optional(),
  slotId: z.uuid(), oldAssetId: z.uuid(), newAssetId: z.uuid() };
const TemplateSceneSelection = z.strictObject({ batchId: z.uuid(), episodeId: z.uuid(), templateRoot: Location,
  expectedVersionId: z.uuid(), ...SceneAddress, expectedSavedDigest: ManifestDigest, expectedTargetSignature: ManifestDigest });
export const TemplateSceneTargetSchema = z.strictObject({ ...SceneAddress, shotName: z.string(), layerName: z.string(),
  resourceKind: z.enum(['actor', 'voice']).optional(),
  voiceClock: z.strictObject({ startMs: z.int().nonnegative(), endMs: z.int().positive(),
    sourceStartMs: z.int().nonnegative(), sourceEndMs: z.int().positive() }).optional() });
const SeriesTemplateUpgradePreview = z.strictObject({
  token: ManifestDigest, targetSignature: ManifestDigest, targetVersionId: z.uuid(),
  rows: z.array(z.strictObject({ episodeId: z.uuid(), fromVersionId: z.uuid(), disposition: z.enum(['eligible', 'read-only', 'blocked']),
    oldBindings: z.record(z.uuid(), z.string()).optional(), proposedBindings: z.record(z.uuid(), z.string()).optional(),
    notices: z.array(z.string()), savedDigest: ManifestDigest.optional(), comparisonTargets: z.array(TemplateSceneTargetSchema).max(128).optional(), slotComparisons: z.array(z.strictObject({
      slotId: z.uuid(), label: z.string(), status: z.enum(['changed', 'unchanged', 'unknown']),
      original: SlotVersionEvidence.optional(), proposed: SlotVersionEvidence.optional(),
    })).max(128) })).max(12),
});
export const EpisodeUpgradeResultSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.enum(['published', 'reused']), sourceVersion: ManifestDigest, destination: Location }),
  z.strictObject({ state: z.literal('blocked'), message: z.string().max(1000), destination: Location.optional(),
    sourceVersion: ManifestDigest.optional() }),
]);

export const SeriesBatchActionSchema = z.discriminatedUnion('kind', [
  SeriesQuotaBatchActionSchema,
  z.strictObject({ kind: z.literal('plan'), value: SeriesBatchSubmissionSchema.safeExtend({
    brief: SubmissionBrief,
  }) }),
  z.strictObject({ kind: z.literal('save-preset'), templateRoot: Location,
    preset: SeriesProductionPresetSchema }),
  z.strictObject({ kind: z.literal('read-preset'), templateRoot: Location, presetId: z.uuid() }),
  z.strictObject({ kind: z.literal('plan-existing'), batchId: z.uuid(), brief: SeriesProductionBriefSchema }),
  z.strictObject({ kind: z.literal('submit'), value: SeriesBatchSubmissionSchema }),
  z.strictObject({ kind: z.literal('status'), batchId: z.uuid() }),
  z.strictObject({ kind: z.literal('upgrade-projects'), batchId: z.uuid(),
    episodeIds: z.array(z.uuid()).min(1).max(12).refine(ids => new Set(ids).size === ids.length) }),
  z.strictObject({ kind: z.literal('preview-template-upgrade'), ...SeriesTemplateUpgrade.shape }),
  z.strictObject({ kind: z.literal('apply-template-upgrade'), ...SeriesTemplateUpgrade.shape, token: ManifestDigest }),
  z.strictObject({ kind: z.literal('copy-template-scene'), ...TemplateSceneSelection.shape, candidateName: ProjectNameSchema }),
  z.strictObject({ kind: z.literal('adopt-template-scene'), ...TemplateSceneSelection.shape, candidateProjectId: z.uuid().optional() }),
  z.strictObject({ kind: z.literal('check-template-scene-import'), batchId: z.uuid(), operationId: z.uuid() }),
  z.strictObject({ kind: z.literal('urgent-episode'), batchId: z.uuid(), episodeId: z.uuid().nullable() }),
  z.strictObject({ kind: z.literal('recover'), batchId: z.uuid() }),
  z.strictObject({ kind: z.literal('pause'), batchId: z.uuid() }),
  z.strictObject({ kind: z.literal('takeover'), ...EpisodeLocation }),
  z.strictObject({ kind: z.literal('prepare-portable-episode-check'), ...EpisodeLocation, shareMetadata: z.literal(true), assetIds: ListedAssets, shotIds: PortableShotIds.optional(), shareOperation: z.literal(true).optional() }),
  z.strictObject({ kind: z.literal('inspect-portable-episode-check'), projectRoot: Location, packet: PortableEpisodeCheckPacketSchema, incomingProjectRoot: Location.optional() }),
  z.strictObject({ kind: z.literal('review-cuts'), batchId: z.uuid(), sceneEpisodeId: z.uuid().optional(),
    operations: z.array(z.strictObject({ episodeId: z.uuid(), operationId: z.uuid() })).max(12).optional(),
    deliveries: z.array(OriginalSeriesDeliveryQuerySchema).max(12).refine(rows =>
      new Set(rows.map(row => row.jobId)).size === rows.length, '原交付任务不能重复核对。').optional() }),
  z.strictObject({ kind: z.literal('preview-prop'), value: SeriesPropFillSchema }),
  z.strictObject({ kind: z.literal('fill-prop'), value: SeriesPropFillSchema.extend({ preview: z.string().regex(/^[0-9a-f]{64}$/u) }) }),
  z.strictObject({ kind: z.literal('preview-continue'), value: SeriesBatchContinueSchema }),
  z.strictObject({ kind: z.literal('inspect-episode'), batchId: z.uuid(), episodeId: z.uuid() }),
  z.strictObject({ kind: z.literal('continue'), value: SeriesBatchContinueSchema }),
]);
export type SeriesBatchAction = z.infer<typeof SeriesBatchActionSchema>;

export const SeriesPinnedMediaUnverifiedSchema = z.strictObject({
  count: z.number().int().positive(), paths: z.array(z.string().max(500)).max(16),
});
const EpisodeResult = z.strictObject({
  projectUpgrade: EpisodeUpgradeResultSchema.optional(),
  name: z.string(), episodeId: z.uuid(), productionOrder: z.number().int(), storyStart: z.number().int(), storyEnd: z.number().int(),
  operationId: z.uuid(), templateVersionId: z.uuid().optional(), state: z.enum(['pending', 'running', 'uncertain', 'partial', 'completed', 'failed']),
  productionPolicy: SeriesEpisodeProductionPolicySchema.optional(),
  pinnedMediaUnverified: SeriesPinnedMediaUnverifiedSchema.optional(),
  projectRoot: z.string().optional(), projectId: z.uuid().optional(), projectUpdatedAt: z.string().optional(),
  sourceId: z.uuid().optional(), resultingShotIds: z.array(z.uuid()).optional(), notices: z.array(z.string()).optional(),
});
export const SeriesEpisodeEditingSchema = z.strictObject({
  episodeId: z.uuid(), savedAt: z.string(), sourceId: z.uuid().optional(),
  shots: z.array(z.strictObject({ id: z.uuid(), name: z.string(), dialogues: z.array(z.strictObject({
    id: z.uuid(), text: z.string(), hasRecording: z.boolean(), recordingIssue: z.string().max(500).optional(),
  })) })),
  recordings: z.array(z.strictObject({ id: z.uuid(), name: z.string() })),
});
export type SeriesEpisodeEditing = z.infer<typeof SeriesEpisodeEditingSchema>;
export const SeriesCutGapSchema = z.strictObject({
  kind: z.enum(['voice', 'prop', 'cast', 'background', 'performance', 'scene']),
  status: z.enum(['missing', 'silent-draft', 'substitute', 'decision', 'unchecked']),
  label: z.string().max(500), detail: z.string().max(500).optional(), shotId: z.uuid().optional(), layerId: z.uuid().optional(), dialogueId: z.uuid().optional(),
  block: z.number().int().positive().optional(), item: z.number().int().nonnegative().optional(),
  substituteAssetId: z.uuid().optional(), position: z.strictObject({ x: z.number(), y: z.number() }).optional(),
});
export type SeriesCutGap = z.infer<typeof SeriesCutGapSchema>;
const SeriesSceneCoverage = z.strictObject({
  clock: z.enum(['saved-active-cut', 'saved-default-cut']), audioReview: z.literal('not-listened'), sequenceId: z.uuid().optional(),
  savedModel: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  omittedScenes: z.number().int().nonnegative(), omittedOccurrences: z.number().int().nonnegative(),
  scenes: z.array(z.strictObject({
    shotId: z.uuid(), label: z.string(), status: z.enum(['missing-shot', 'off-cut', 'on-cut', 'gap-only']),
    occurrences: z.array(z.strictObject({
      occurrenceId: z.uuid().optional(), takeId: z.uuid().optional(),
      startMs: z.number().int().nonnegative(), endMs: z.number().int().nonnegative(),
      sourceInMs: z.number().int().nonnegative(), sourceOutMs: z.number().int().nonnegative(),
      voice: z.enum(['positioned', 'pending', 'no-scripted-lines', 'take-unavailable', 'gap']),
      positionedLines: z.number().int().nonnegative(), pendingLineIds: z.array(z.uuid()).max(24),
      omittedPendingLines: z.number().int().nonnegative(),
    })).max(240),
  })).max(120),
});
export type SeriesSceneCoverage = z.infer<typeof SeriesSceneCoverage>;
const SeriesCutReview = z.strictObject({ episodes: z.array(z.strictObject({
  episodeId: z.uuid(), name: z.string(), state: EpisodeResult.shape.state,
  recovery: z.enum(['resume-local', 'verify-first', 'not-pending']),
  cut: z.strictObject({ projectRoot: z.string(), projectId: z.uuid(), savedAt: z.string(),
    kind: z.literal('editable-rough-cut'), shotIds: z.array(z.uuid()).min(1) }).optional(),
  coverage: z.enum(['tracked', 'unverified']), sceneCoverage: SeriesSceneCoverage.optional(),
  gaps: z.array(SeriesCutGapSchema), omittedGaps: z.number().int().nonnegative().optional(),
  historicalOmittedGaps: z.number().int().nonnegative().optional(),
  localProps: z.array(z.strictObject({ id: z.uuid(), name: z.string() })).optional(),
})), localProviderCalls: z.literal(0), untrackedSpend: z.literal('unknown'),
  deliveries: z.array(OriginalSeriesDeliveryProofSchema).max(12).optional(),
  restart: z.array(z.strictObject({ episodeId: z.uuid(), operationId: z.uuid(),
    status: z.enum(['unverified', 'completed', 'partial', 'unknown', 'interrupted', 'cancelled']),
    units: z.array(z.strictObject({ id: z.string(), state: z.enum(['verified', 'unknown', 'pending', 'failed', 'cancelled']),
      shotIds: z.array(z.uuid()).optional(), jobId: z.uuid().optional(),
      blockedBy: ProductionRecoveryBlockerSchema.optional(), conflict: ProductionRecoveryConflictSchema.optional(),
      exportEvidence: z.enum(['verified-file', 'historical-file', 'file-unavailable']).optional(),
    })), eligible: z.array(z.string()), conditional: z.array(z.string()).optional() })),
});
export type SeriesCutReview = z.infer<typeof SeriesCutReview>;
const SeriesContinuePreview = z.strictObject({ episodeId: z.uuid(), savedAt: z.string(),
  rows: z.array(z.strictObject({ kind: z.enum(['shot', 'dialogue', 'performance']), label: z.string(), status: z.string(),
    shotId: z.uuid().nullable(), targetId: z.uuid().nullable(), details: z.array(z.string()).optional() })),
  hasConflicts: z.boolean(), changed: z.boolean(),
});
export type SeriesContinuePreview = z.infer<typeof SeriesContinuePreview>;
const EpisodeTakeover = z.strictObject({
  authority: z.literal('local-desktop'), episodeId: z.uuid(), projectId: z.uuid(), originalOperationId: z.uuid(),
  originalInput: SeriesScriptInputSchema, latestRequest: z.strictObject({ operationId: z.uuid(), input: SeriesScriptInputSchema,
    expectedProjectUpdatedAt: z.string().optional() }).optional(),
  priorOperationIds: z.array(z.uuid()).max(32),
  brief: SeriesProductionBriefSchema.pick({ source: true, goal: true, mustKeep: true, freedom: true, deadline: true, deliverables: true, assistantMode: true }).optional(),
  plan: PlanningEpisode.optional(), bindings: z.record(z.uuid(), z.string()).optional(),
  state: EpisodeResult.shape.state,
  next: z.enum(['verify-original-first', 'await-running', 'review-saved-edits', 'review-local-gaps', 'skip-completed', 'review-pending']),
  saved: z.strictObject({ updatedAt: z.string(), previousReceiptAt: z.string().optional(),
    state: z.enum(['matches-receipt', 'changed-since-receipt', 'legacy-unverified', 'no-receipt']),
    sourceId: z.uuid().optional(), shotIds: z.array(z.uuid()).max(1000) }),
  historicalGaps: z.array(SeriesCutGapSchema).max(1000),
  candidates: z.strictObject({
    scope: z.literal('retained-preview-only'), adoption: z.literal('unverified'), entries: z.array(z.strictObject({
      id: z.uuid(), label: z.string(), source: z.strictObject({ candidateId: z.uuid(), candidateVersion: z.int().positive() }).optional(),
      shotIds: z.array(z.uuid()).max(32).optional(),
    })).max(20),
    total: z.number().int().nonnegative(), unreadableCount: z.number().int().nonnegative(),
  }).optional(),
  directorChoices: z.strictObject({
    scope: z.literal('original-confirmations-only'), status: z.enum(['page', 'unavailable']),
    entries: z.array(z.strictObject({ reviewId: z.uuid(), title: z.string().max(160), shotIds: z.array(z.uuid()).max(32),
      selection: z.strictObject({ setId: z.uuid(), candidateId: z.uuid(), candidateVersion: z.int().positive() }),
      changedProperties: z.int().positive(), savedTargets: z.enum(['match', 'not-verified']),
      deferredCount: z.int().nonnegative(), deferredBeats: RehearsalDeferredBeatsSchema.optional(),
    })).max(20), nextReviewId: z.uuid().nullable(), unreadableCount: z.int().nonnegative(),
  }).optional(),
  quota: z.strictObject({ authority: SeriesQuotaReceiptSchema.shape.authority, external: SeriesQuotaReceiptSchema.shape.external,
    totals: SeriesQuotaReceiptSchema.shape.episodes.element.shape.totals, operations: SeriesQuotaReceiptSchema.shape.operations }).optional(),
});
export type SeriesEpisodeTakeover = z.infer<typeof EpisodeTakeover>;
const TemplateSceneCopy = z.strictObject({ episodeId: z.uuid(), originalProjectId: z.uuid(), originalSavedDigest: ManifestDigest,
    targetVersionId: z.uuid(), targetSignature: ManifestDigest, target: TemplateSceneTargetSchema, candidateProjectRoot: Location, candidateProjectId: z.uuid(),
    originalWritten: z.literal(false), qualification: z.literal('isolated-editable-scene-not-rendered') });
export const SceneComparisonSchema = TemplateSceneCopy.extend({ templateRoot: Location, candidateSavedDigest: ManifestDigest });

export const SeriesBatchReceiptSchema = z.strictObject({ batchId: z.uuid(), templateVersionId: z.uuid(), urgentEpisodeId: z.uuid().optional(), paused: z.literal(true).optional(), quota: SeriesQuotaReceiptSchema.optional(),
  episodes: z.array(EpisodeResult), preset: SeriesProductionPresetSchema.optional(), planning: SeriesProductionPlanSchema.optional(), review: SeriesCutReview.optional(), propFill: SeriesPropFillReceiptSchema.optional(), continuation: SeriesContinuePreview.optional(), editing: SeriesEpisodeEditingSchema.optional(), takeover: EpisodeTakeover.optional(),
  templateUpgrade: SeriesTemplateUpgradePreview.optional(),
  pendingTemplateSceneImports: z.array(z.strictObject({ operationId: z.uuid(), episodeId: z.uuid(),
    destination: Location, kind: z.enum(['copy-template-scene', 'adopt-template-scene']) })).max(12).optional(),
  templateSceneImportCheck: z.strictObject({ operationId: z.uuid(), status: z.enum(['unknown', 'not-committed', 'committed']),
    message: z.string() }).optional(),
  templateSceneCopy: TemplateSceneCopy.optional(),
  sceneComparisons: z.array(SceneComparisonSchema).optional(),
  templateSceneAdoption: z.strictObject({ episodeId: z.uuid(), projectId: z.uuid(), target: TemplateSceneTargetSchema,
    originalSavedDigest: ManifestDigest, savedDigest: ManifestDigest, originalTakeId: z.uuid(), adoptedTakeId: z.uuid(), originalWritten: z.literal(true) }).optional(),
  portablePacket: PortableEpisodeCheckPacketSchema.optional(), portableCheck: PortableEpisodeCheckSchema.optional(),
});
export const SeriesBatchResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), value: SeriesBatchReceiptSchema }),
  z.strictObject({ ok: z.literal(false), message: z.string() }),
]);
export type SeriesBatchReceipt = z.infer<typeof SeriesBatchReceiptSchema>;
