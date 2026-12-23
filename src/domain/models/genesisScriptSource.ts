import { MuseAdaptationModeSchema, MuseRecordedAdaptationSchema, MuseSavedBindingsSchema, MuseSourceRevisionSchema } from './museAdaptation';
import { ScriptReworkReceiptSchema } from './scriptRework';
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
  // Explicitly adopted mode for this shot only. Historical source evidence stays immutable.
  adaptationMode: MuseAdaptationModeSchema.optional(),
  scriptName: z.string(),
  name: z.string(),
  durationMs: TimeSchema,
  scriptDurationMs: TimeSchema.nullable().optional(),
  stagingIntent: z.string(),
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

export const GenesisScriptSourceSchema = z.object({
  id: IdSchema,
  name: z.string(),
  lastOperationId: IdSchema.optional(),
  direction: ScriptDirectionSchema.optional(),
  directionBaseline: z.literal(true).optional(),
  reworkReceipts: z.array(ScriptReworkReceiptSchema).max(24).optional(),
  roughCutPropFills: z.array(RoughCutPropFillSchema).max(120).optional(),
  speechPace: z.number().min(0.5).max(2).optional(),
  shots: z.array(ScriptShotBaselineSchema),
  adaptation: MuseRecordedAdaptationSchema.optional(),
  adaptationBindings: MuseSavedBindingsSchema.optional(),
}).strict().refine(row => !row.adaptationBindings || row.adaptation &&
  row.adaptationBindings.every(link => row.adaptation!.links[link.index] !== undefined) &&
  new Set(row.adaptationBindings.map(link => link.index)).size === row.adaptationBindings.length,
'Adaptation bindings must address unique saved evidence links.');

export type GenesisScriptSource = z.infer<typeof GenesisScriptSourceSchema>;
export type GenesisScriptShotBaseline = z.infer<typeof ScriptShotBaselineSchema>;
export type GenesisScriptDialogueBaseline = z.infer<typeof ScriptDialogueBaselineSchema>;
export type GenesisScriptPerformanceBaseline = z.infer<typeof ScriptPerformanceBaselineSchema>;

export { ScriptDialogueBaselineSchema, ScriptPerformanceBaselineSchema };
