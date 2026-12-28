import { MuseAdaptationSchema, MuseSourceRevisionSchema } from '../domain/models/museAdaptation';
import { ScriptReworkScopeSchema } from '../domain/models/scriptRework';
import { ScriptDirectionSchema } from '../domain/models/directorStyle';
import { z } from 'zod';
import { ProjectSchema } from '../domain/models/project';
import type { GenesisScriptUpdatePlan } from '../domain/scene/genesisScriptUpdate';
import type { ScriptPerformancePlan } from '../domain/scene/scriptPerformancePlanner';
import { AssetImportProjectRequestSchema } from './asset-import-api';

const Id = z.uuid();
const Ms = z.number().int().nonnegative().max(86400000);
const RowId = z.string().min(1).max(128);
export const GenesisScriptUpdateRequestSchema = z.strictObject({
  sourceId: Id,
  blocks: z.record(RowId, Id.nullable()).optional(),
  dialogues: z.record(RowId, Id.nullable()).optional(),
  performances: z.record(RowId, Id.nullable()).optional(),
  removals: z.array(Id).max(1024).optional(),
  selected: z.array(RowId).max(4000).optional(),
  reestimateDialogueTiming: z.boolean().optional(),
  scope: ScriptReworkScopeSchema.optional(),
});
export const GenesisAdaptationUpdateRequestSchema = GenesisScriptUpdateRequestSchema.extend({
  sourceRevision: MuseSourceRevisionSchema.optional(),
}).refine(row => !row.sourceRevision || !row.scope && !row.removals?.length && !row.reestimateDialogueTiming,
'Source revision supplies its own text-only scope; preview unrelated edits separately.');
export type GenesisScriptUpdateSelection = z.infer<typeof GenesisAdaptationUpdateRequestSchema>;
const Name = z.string().max(160);
const RowIndex = z.string().regex(/^\d{1,6}$/u);
const SceneBackground = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('empty') }).strict(),
  z.object({ kind: z.literal('image'), assetId: Id }).strict(),
  z.object({ kind: z.literal('graphic'), animationId: Id }).strict(),
]);
const SceneProp = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('image'), assetId: Id }).strict(),
  z.object({ kind: z.literal('animation'), animationId: Id }).strict(),
]);
const ScenePoint = z.object({ x: z.number().finite(), y: z.number().finite() }).strict();
export const GenesisSceneOverridesSchema = z.record(RowIndex, z.object({
  included: z.boolean().optional(),
  templateId: Id.optional(),
  shotName: Name.optional(),
  durationMs: Ms.optional(),
  background: z.union([z.literal('skip'), SceneBackground]).optional(),
  cast: z.record(RowIndex, z.union([z.literal('skip'), z.object({ characterId: Id, expressionId: Id.optional() }).strict()])).optional(),
  props: z.record(RowIndex, z.union([z.literal('skip'), SceneProp])).optional(),
  castPositions: z.record(RowIndex, ScenePoint).optional(),
  propPositions: z.record(RowIndex, ScenePoint).optional(),
  stance: z.string().max(1000).optional(),
}).strict());
export const GenesisSharedBackgroundSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  blocks: z.array(z.number().int().min(1).max(4000)).min(2).max(64)
    .refine(blocks => new Set(blocks).size === blocks.length, 'Choose different shot blocks.'),
});
const AudioOverride = z.object({
  audioAssetId: Id.nullable().optional(),
  sourceStartMs: Ms.optional(),
  sourceEndMs: Ms.optional(),
  speakerKey: z.string().max(300).optional(),
}).strict();
export const AudioOverrideForSeriesSchema = z.record(RowIndex, AudioOverride);
export const GenesisRecipeSelectionsSchema = z.record(z.string().trim().min(1).max(200), Id)
  .refine(rows => Object.keys(rows).length <= 128, '操作配方绑定最多 128 项。');
const DraftRow = z.object({
  sourceLineNumber: z.number().int().positive(),
  logicalOrdinal: z.number().int().positive().optional(),
  text: z.string().max(32000),
  speakerType: z.enum(['character', 'narrator']),
  characterId: Id.optional(),
  speakerName: z.string().max(32000),
  existingDialogueId: Id.optional(),
  lineKey: RowId.optional(),
  explicitAudioUnselected: z.boolean().optional(),
  confirmedAudioAssetId: Id.optional(),
  confirmedSpeakerKey: z.string().max(32000).optional(),
  sourceStartMs: Ms.optional(),
  sourceEndMs: Ms.optional(),
  draftRowId: RowId,
}).strict();

export const GenesisScriptPlanRequestSchema = AssetImportProjectRequestSchema.extend({
  openInstanceId: z.number().int().positive(),
  script: z.string().max(32000).refine(script => Boolean(script.trim()), '剧本不能为空。'),
  defaultDurationMs: Ms.optional(),
  direction: ScriptDirectionSchema.optional(),
  inheritDirectorPreferences: z.literal(false).optional(),
  directorBaseline: z.boolean().optional(),
  speechPace: z.number().min(0.5).max(2).optional(),
  extendShotForPerformance: z.boolean().optional(),
  pendingUnvoiced: z.boolean().optional(),
  retainInvalidHeaderDrafts: z.boolean().optional(),
  scene: GenesisSceneOverridesSchema.optional(),
  audioByDraftRowId: z.record(RowId, AudioOverride).optional(),
  dialogueDurationByDraftRowId: z.record(RowId, Ms.min(1)).optional(),
  audioByOrdinal: z.record(RowIndex, AudioOverride).optional(),
  recipeByName: GenesisRecipeSelectionsSchema.optional(),
  dialogueDurationByOrdinal: z.record(RowIndex, Ms.min(1)).optional(),
  excludedDirectiveIds: z.array(RowId).max(1024).optional(),
  previousDialogueRows: z.array(DraftRow).max(4000).optional(),
  previousDialogueRowsAreMapped: z.boolean().optional(),
  adaptation: MuseAdaptationSchema.optional(),
  update: GenesisAdaptationUpdateRequestSchema.optional(),
  sharedBackground: GenesisSharedBackgroundSchema.optional(),
}).strict().transform(request => request.retainInvalidHeaderDrafts
  // Quick draft bindings address actual source lines, including leading blanks.
  ? request : { ...request, script: request.script.trim() });

export const GenesisScriptCommitRequestSchema = AssetImportProjectRequestSchema.extend({
  openInstanceId: z.number().int().positive(),
  token: Id,
  script: z.string().trim().max(32000).optional(),
  allowPartialConfirm: z.boolean(),
  updateSourceId: Id.optional(),
  sharedBackground: GenesisSharedBackgroundSchema.optional(),
  checkOnly: z.boolean().optional(),
}).strict();

const Failure = z.object({ ok: z.literal(false), message: z.string(), uncertain: z.boolean().optional() }).strict();

export const GenesisScriptCompareRequestSchema = AssetImportProjectRequestSchema.extend({
  openInstanceId: z.number().int().positive(), tokenA: Id, tokenB: Id,
  blockIndex: z.number().int().min(1).max(4000),
}).strict().refine(row => row.tokenA !== row.tokenB, 'Choose two distinct retained plans.');
const CompareBinding = z.union([
  z.strictObject({ kind: z.literal('empty') }),
  z.strictObject({ kind: z.literal('image'), assetId: Id }),
  z.strictObject({ kind: z.enum(['graphic', 'animation']), animationId: Id }),
  z.strictObject({ characterId: Id, expressionId: Id.optional(), mode: z.string() }),
]);
const CompareSlot = z.strictObject({
  kind: z.enum(['background', 'cast', 'prop']), index: z.number().int().nonnegative(),
  name: z.string().nullable(), selectedName: z.string().nullable(), status: z.string(), selected: CompareBinding.nullable(),
  provisional: z.boolean(), layerId: Id.nullable(),
  basis: z.enum(['manual', 'planner']).optional(),
  actualName: z.string().nullable().optional(), actualAppearanceName: z.string().optional(),
  placed: z.boolean().optional(), unresolved: z.boolean().optional(), message: z.string().optional(),
  workState: z.enum(['placed','missing','locked','unverified','intentionally-empty','not-applicable']).optional(),
  layout: z.strictObject({ x: z.number().finite(), y: z.number().finite(), scaleX: z.number().finite(), scaleY: z.number().finite(),
    rotationDeg: z.number().finite(), flipX: z.boolean(), zIndex: z.number().int().nonnegative() }).nullable(),
  sourceSize: z.strictObject({ width: z.number().positive(), height: z.number().positive(), basis: z.literal('registered-image') }).nullable(),
  alternatives: z.strictObject({ basis: z.literal('registered-candidates'),
    message: z.string().optional(), candidateCount: z.number().int().nonnegative(),
    candidates: z.array(z.strictObject({ name: z.string(), ref: CompareBinding })).max(6),
    options: z.array(z.strictObject({ kind: z.enum(['borrow', 'adapt', 'supply', 'stage']),
      basis: z.string(), work: z.string(), risk: z.string() })).max(4),
  }).optional(),
});
const CompareSide = z.strictObject({ shotName: z.string(), included: z.boolean(), applicable: z.boolean(),
  templateId: Id.optional(), planHasIssues: z.boolean(),
  parseIssues: z.array(z.strictObject({ code: z.string(), message: z.string(), blockIndex: z.number().int().optional() })),
  durationMs: z.number().nonnegative(), slots: z.array(CompareSlot),
  sceneIssues: z.array(z.strictObject({ severity: z.enum(['warning','error']), scope: z.string(), itemIndex: z.number().int().nonnegative().optional(), message: z.string() })),
  dialogueIssues: z.array(z.strictObject({ ordinal: z.number().int().positive(), status: z.string(), issueCode: z.string().nullable() })),
  performanceIssues: z.array(z.strictObject({ action: z.string().nullable(), status: z.string(), issueCode: z.string().nullable() })),
  directorStyle: z.string().nullable(),
  workEvidence: z.strictObject({ basis: z.literal('retained-plan'),
    steps: z.array(z.strictObject({ kind: z.enum(['material','locked','parse','scene','dialogue','performance','overlap','geometry']),
      subject: z.string(), evidence: z.string() })).max(64),
    omitted: z.int().nonnegative(), elapsed: z.literal('unknown'), totalWork: z.literal('unknown'),
  }).optional(),
  cameraKeys: z.array(z.strictObject({ timeMs: z.number().nonnegative(), zoom: z.number().finite(), centerX: z.number().finite(), centerY: z.number().finite() })),
  trial: z.strictObject({ shotId: Id, timeMs: z.literal(0),
    camera: z.strictObject({ centerX: z.number().finite(), centerY: z.number().finite(), zoom: z.literal(1), rotationDeg: z.literal(0) }),
    overlaps: z.array(z.strictObject({ foreground: z.string(), behind: z.string() })).max(32),
    geometryIncomplete: z.boolean(),
  }).optional(),
});
export const GenesisScriptCompareResponseSchema = z.discriminatedUnion('ok', [
  Failure, z.strictObject({ ok: z.literal(true), tokenA: Id, tokenB: Id, blockIndex: z.number().int().positive(),
    a: CompareSide, b: CompareSide, risk: z.literal('unknown'), cost: z.literal('unknown'),
    pixelsChecked: z.literal(false), mediaFilesChecked: z.literal(false), changed: z.literal(false) }),
]);
export type GenesisScriptCompareRequest = z.infer<typeof GenesisScriptCompareRequestSchema>;
export type GenesisScriptCompareResponse = z.infer<typeof GenesisScriptCompareResponseSchema>;

// The structured plan is produced exclusively by the trusted Main planner.
// Only the outer envelope crosses back into Main for confirmation.
const ReadonlyScriptPlan = z.custom<ScriptPerformancePlan>(value =>
  value !== null && typeof value === 'object' && 'candidateProject' in value &&
  'parsed' in value && 'blocks' in value && Array.isArray(value.blocks));
export type GenesisScriptUpdatePreview = Pick<GenesisScriptUpdatePlan,
  'rows' | 'createdShotIds' | 'changedShotIds' | 'sourceId' | 'changed' | 'hasIssues' | 'receiptId' | 'replayed'>;
const ReadonlyUpdate = z.custom<GenesisScriptUpdatePreview>(value =>
  value !== null && typeof value === 'object' && 'rows' in value && Array.isArray(value.rows));
export const GenesisScriptPlanResponseSchema = z.discriminatedUnion('ok', [
  Failure, z.object({ ok: z.literal(true), token: Id, plan: ReadonlyScriptPlan, update: ReadonlyUpdate.optional(),
    sharedBackground: z.strictObject({ name: Name, shotIds: z.array(Id).max(64) }).optional(),
  }).strict(),
]);
const PerformanceLink = z.object({
  status: z.literal('ready'),
  shotId: Id,
  dialogueId: Id,
  layerId: Id.nullable(),
  eventIds: z.array(Id),
  motionKeyTimes: z.array(Ms).optional(),
  motionKeys: z.array(z.object({ timeMs: Ms, properties: z.array(z.string()) }).strict()).optional(),
  anchorCoverage: z.object({
    linked: z.number().int().nonnegative(), total: z.number().int().positive(), protectedBase: z.number().int().nonnegative(),
  }).strict().optional(),
}).strict();

export const GenesisScriptCommitResponseSchema = z.discriminatedUnion('ok', [
  Failure, z.object({ ok: z.literal(true), operationId: Id, firstShotId: Id, createdShotIds: z.array(Id),
    updateSourceId: Id.optional(), changed: z.literal(false).optional(), changedShotIds: z.array(Id).optional(),
    receiptId: Id.optional(), replayed: z.literal(true).optional(),
    savedRevision: z.number().int().nonnegative(), project: ProjectSchema, performanceLinks: z.array(PerformanceLink) }).strict(),
]);

export type GenesisScriptPlanRequest = z.infer<typeof GenesisScriptPlanRequestSchema>;
export type GenesisScriptPlanResponse = z.infer<typeof GenesisScriptPlanResponseSchema>;
export type GenesisScriptCommitRequest = z.infer<typeof GenesisScriptCommitRequestSchema>;
export type GenesisScriptCommitResponse = z.infer<typeof GenesisScriptCommitResponseSchema>;
