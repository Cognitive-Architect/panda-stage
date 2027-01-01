import { MuseAdaptationModeSchema, MuseRecordedAdaptationSchema, MuseSavedBindingsSchema, MuseSourceRevisionSchema, MuseCausalCutReceiptSchema, MusePropRevisionReceiptSchema, MuseCausalBindingReceiptSchema } from './museAdaptation';
import { ScriptReworkReceiptSchema, ReworkPatchSchema } from './scriptRework';
import { ScriptDirectionSchema } from './directorStyle';
import { z } from 'zod';
import { IdSchema } from './common';

const TimeSchema = z.number().int().nonnegative();
const ScriptDialogueBaselineSchema = z.object({
  dialogueId: IdSchema,
  sourceRevision: MuseSourceRevisionSchema.optional(),
  text: z.string(),
  startMs: TimeSchema,
  endMs: TimeSchema,
  characterId: IdSchema.nullable(),
  speakerType: z.enum(['character', 'narrator']).optional(),
  speakerLayerId: IdSchema.nullable().optional(),
  snapshot: z.string(),
  creationReceipt: z.string().optional(),
  confirmationReceipt: z.string().optional(),
}).strict();

const ScriptPerformanceBaselineSchema = z.object({
  id: IdSchema,
  intent: z.string(),
  dialogueId: IdSchema.nullable(),
  layerId: IdSchema.nullable(),
  events: z.array(z.object({ id: IdSchema, snapshot: z.string() }).strict()),
  keyframeDriven: z.boolean(),
  incompleteAnchors: z.boolean().optional(),
  recipeSignature: z.string().optional(),
  anchors: z.array(z.object({ id: IdSchema, snapshot: z.string() }).strict()).optional(),
  creationReceipt: z.string().optional(),
  confirmationReceipt: z.string().optional(),
}).strict();

const ScriptShotBaselineSchema = z.object({
  shotId: IdSchema,
  // Stored with the accepted shot, independent of block order and display name.
  episodeBinding: z.strictObject({
    sourceKey: z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u),
    shotKey: z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u),
    version: z.string().min(1).max(2000),
  }).optional(),
  // Explicitly adopted mode for this shot only. Historical source evidence stays immutable.
  adaptationMode: MuseAdaptationModeSchema.optional(),
  scriptName: z.string(),
  name: z.string(),
  durationMs: TimeSchema,
  scriptDurationMs: TimeSchema.nullable().optional(),
  stagingIntent: z.string(),
  // Historical planner receipt, not a live material assignment or approval.
  creationMaterialSelection: z.array(z.strictObject({
    kind: z.enum(['background', 'cast', 'prop']), index: z.number().int().nonnegative(),
    requested: z.string(), selectedName: z.string().nullable(), basis: z.enum(['manual', 'planner']),
    status: z.enum(['empty', 'matched', 'ambiguous', 'missing', 'unusable', 'skipped']),
    placed: z.boolean(), unresolved: z.boolean(), actualName: z.string().nullable().optional(),
    actualAppearanceName: z.string().optional(), message: z.string().optional(),
  })).optional(),
  background: z.object({ layerId: IdSchema, snapshot: z.string() }).strict().optional(),
  layerIds: z.array(IdSchema),
  dialogues: z.array(ScriptDialogueBaselineSchema),
  performances: z.array(ScriptPerformanceBaselineSchema),
  // Read-only provenance for multi-object groups, not ownership of individual timeline events.
  ensembleGroups: z.array(z.string()).optional(),
  /** Equality guard for an explicitly requested whole-Shot removal. */
  snapshot: z.string().optional(),
  creationReceipt: z.string().optional(),
  confirmationReceipt: z.string().optional(),
}).strict();

const RoughCutPropFillSchema = z.strictObject({
  episodeId: IdSchema, shotId: IdSchema, block: z.number().int().positive(), item: z.number().int().nonnegative(),
  layerId: IdSchema, assetId: IdSchema, takeId: IdSchema.optional(),
});
export type RoughCutPropFill = z.infer<typeof RoughCutPropFillSchema>;

export const RecordingReviewRowSchema = z.strictObject({ rowId: z.string().trim().min(1).max(80), dialogueId: IdSchema.optional(),
  heard: z.strictObject({ text: z.string().trim().min(1).max(1000), sourceStartMs: TimeSchema, sourceEndMs: TimeSchema,
    speaker: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('unknown') }),
      z.strictObject({ kind: z.literal('narrator') }),
      z.strictObject({ kind: z.literal('character'), characterId: IdSchema }),
    ]), judgment: z.strictObject({ meaning: z.enum(['unchanged', 'changed', 'uncertain']),
      basis: z.string().trim().min(1).max(300) }).optional(),
  }).optional(),
});
export const RecordingReviewReceiptSchema = z.strictObject({
  shotId: IdSchema, dialogueId: IdSchema, takeId: IdSchema.nullable(),
  recordingAssetId: IdSchema, recordingHash: z.string().regex(/^[a-f0-9]{64}$/u),
  originalAudio: z.strictObject({ assetId: IdSchema, sha256: z.string().regex(/^[a-f0-9]{64}$/u) }).optional(),
  recordingEpisodeStartMs: TimeSchema, row: RecordingReviewRowSchema,
  originalText: z.string(), originalSpeaker: z.strictObject({ characterId: IdSchema.nullable(), speakerType: z.enum(['character', 'narrator']).optional() }),
  reviewStatus: z.string().min(1).max(80), decision: z.enum(['accepted', 'declined', 'withdrawn']),
  changes: z.array(ReworkPatchSchema).max(512),
  acceptedScope: z.string().optional(),
  auditionKey: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
});
export type RecordingReviewReceipt = z.infer<typeof RecordingReviewReceiptSchema>;

/** Decisions are ordered per exact authored dialogue and active Take. A
 * withdrawn/declined receipt remains historical evidence, not a live binding. */
export function latestRecordingReview(reviews: readonly RecordingReviewReceipt[] | undefined,
  shotId: string, dialogueId: string, takeId: string | null) {
  if (!reviews) return undefined;
  for (let i = reviews.length - 1; i >= 0; i--) {
    const row = reviews[i]!;
    if (row.shotId === shotId && row.dialogueId === dialogueId && row.takeId === takeId) return row;
  }
  return undefined;
}

export const GenesisScriptSourceSchema = z.object({
  id: IdSchema,
  name: z.string(),
  lastOperationId: IdSchema.optional(),
  direction: ScriptDirectionSchema.optional(),
  directionBaseline: z.literal(true).optional(),
  recordingReviews: z.array(RecordingReviewReceiptSchema).optional(),
  reworkReceipts: z.array(ScriptReworkReceiptSchema).max(24).optional(),
  roughCutPropFills: z.array(RoughCutPropFillSchema).max(120).optional(),
  speechPace: z.number().min(0.5).max(2).optional(),
  shots: z.array(ScriptShotBaselineSchema),
  adaptation: MuseRecordedAdaptationSchema.optional(),
  adaptationBindings: MuseSavedBindingsSchema.optional(),
  // Original registered media identity, not evidence that bytes are still present.
  // Kept separate from the mutable Shot comparison baseline.
  originalPictureAssets: z.array(z.strictObject({ shotId: IdSchema, layerId: IdSchema,
    assetId: IdSchema, sha256: z.hash('sha256') })).refine(rows =>
      new Set(rows.map(row => row.shotId + '/' + row.layerId)).size === rows.length, 'Original picture identities must be unique.').optional(),
  causalBindings: z.array(MuseCausalBindingReceiptSchema).max(64).refine(rows =>
    new Set(rows.map(row => row.request.operationId)).size === rows.length, 'Causal binding operation IDs must be unique.').optional(),
  causalCuts: z.array(MuseCausalCutReceiptSchema).optional(),
  propRevisions: z.array(MusePropRevisionReceiptSchema).max(24).optional(),
  withdrawnPropRevisions: z.array(MusePropRevisionReceiptSchema).optional(),
}).strict().refine(row => !row.adaptationBindings || row.adaptation &&
  row.adaptationBindings.every(link => row.adaptation!.links[link.index] !== undefined) &&
  new Set(row.adaptationBindings.map(link => link.index)).size === row.adaptationBindings.length,
'Adaptation bindings must address unique saved evidence links.').refine(row => !row.causalBindings || !!row.adaptation &&
  row.causalBindings.every(binding => binding.request.sourceId === row.id) &&
  new Set(row.causalBindings.map(({request}) => [request.sequenceId, request.binding.clueKey, request.binding.cueIndex,
    request.binding.occurrenceId, request.binding.shotId, request.binding.takeId, request.binding.targetId, request.binding.role].join('/'))).size === row.causalBindings.length,
'Causal bindings must have one exact source owner and locator.');

export type GenesisScriptSource = z.infer<typeof GenesisScriptSourceSchema>;
export type GenesisScriptShotBaseline = z.infer<typeof ScriptShotBaselineSchema>;
export type GenesisScriptDialogueBaseline = z.infer<typeof ScriptDialogueBaselineSchema>;
export type GenesisScriptPerformanceBaseline = z.infer<typeof ScriptPerformanceBaselineSchema>;

export { ScriptDialogueBaselineSchema, ScriptPerformanceBaselineSchema };
