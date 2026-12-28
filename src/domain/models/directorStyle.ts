import { z } from 'zod';
import { NameSchema } from './common';

export const DirectorStyleId = z.string().trim().min(1).max(120);
export const DirectorStyleSchema = z.strictObject({
  id: DirectorStyleId, name: NameSchema,
  pace: z.number().finite().min(0.5).max(2),
  spacing: z.number().finite().min(0.45).max(2),
  cameraZoom: z.number().finite().min(1).max(2.5),
  reactionMs: z.number().int().min(0).max(900),
  intensity: z.number().finite().min(0).max(2.5),
  tailMs: z.number().int().min(0).max(2_000),
  composition: z.enum(['wide', 'speaker', 'reaction', 'offset']),
});
export type DirectorStyle = z.infer<typeof DirectorStyleSchema>;
export const DirectorBeatSchema = z.strictObject({
  ordinal: z.number().int().positive(),
  kind: z.enum(['emotion', 'conflict', 'turn', 'pause', 'punchline']),
  note: z.string().trim().max(240).optional(),
  pauseMs: z.number().int().min(0).max(3_000).optional(),
  importance: z.number().finite().min(0).max(2).optional(),
});
const DirectorExchangeActor = z.string().trim().min(1).max(120);
const DirectorExchangeTarget = z.strictObject({
  actor: DirectorExchangeActor,
  delayMs: z.int().min(0).max(2_000).optional(),
  amount: z.number().finite().min(0.1).max(1).optional(),
});
const DirectorExchangeSchema = z.strictObject({
  ordinal: z.int().positive(), listener: DirectorExchangeTarget,
  observers: z.array(DirectorExchangeTarget).max(4).optional(),
  still: z.array(DirectorExchangeActor).max(5).optional(),
});
export const DirectorIntentSchema = z.strictObject({
  focus: z.string().trim().min(1).max(240),
  mood: z.enum(['comic', 'restrained', 'tense', 'neutral']).optional(),
  rhythm: z.enum(['snappy', 'balanced', 'patient']).optional(),
  blocks: z.array(z.number().int().positive()).min(1).max(96).optional(),
  ordinals: z.array(z.number().int().positive()).min(1).max(96).optional(),
  roles: z.array(z.strictObject({
    actor: z.string().trim().min(1).max(120),
    mode: z.enum(['accent', 'lean', 'retain']),
    amount: z.number().finite().min(0.1).max(2).optional(),
  })).max(16).optional(),
  preserve: z.array(z.enum(['camera', 'blocking', 'audio', 'dialogue'])).max(4).optional(),
  simplify: z.array(z.enum(['reaction-tail', 'extra-reactions'])).max(2).optional(),
  exchanges: z.array(DirectorExchangeSchema).min(1).max(32)
    .refine(rows => new Set(rows.map(row => row.ordinal)).size === rows.length, 'Each exchange needs a distinct line.').optional(),
});
export type DirectorIntent = z.infer<typeof DirectorIntentSchema>;
export const DirectorCameraModeSchema = z.enum(['style', 'keep-native']);
const cameraChoice = z.strictObject({ block: z.int().positive(), mode: DirectorCameraModeSchema });
const cameraChoices = z.strictObject({
  episode: DirectorCameraModeSchema.optional(),
  shots: z.array(cameraChoice).max(96).refine(rows => new Set(rows.map(row => row.block)).size === rows.length,
    'Each block may have one camera choice.').optional(),
  current: cameraChoice.optional(),
});
export const DirectorPreferenceFamilySchema = z.enum(['performance', 'rhythm', 'role', 'camera', 'soundFx', 'editing']);
export type DirectorPreferenceFamily = z.infer<typeof DirectorPreferenceFamilySchema>;
export const DirectorPreferencePatchSchema = z.strictObject({
  performance: z.strictObject({ intensity: DirectorStyleSchema.shape.intensity }).optional(),
  rhythm: z.strictObject({ pace: DirectorStyleSchema.shape.pace, reactionMs: DirectorStyleSchema.shape.reactionMs }).optional(),
  role: z.strictObject({ spacing: DirectorStyleSchema.shape.spacing }).optional(),
  camera: z.strictObject({ mode: DirectorCameraModeSchema, cameraZoom: DirectorStyleSchema.shape.cameraZoom.optional(),
    composition: DirectorStyleSchema.shape.composition.optional() }).optional(),
  soundFx: z.strictObject({ mode: z.literal('keep-native') }).optional(),
  editing: z.strictObject({ tailMs: DirectorStyleSchema.shape.tailMs }).optional(),
});
export type DirectorPreferencePatch = z.infer<typeof DirectorPreferencePatchSchema>;
export const DirectorPreferenceScopeSchema = z.enum(['personal', 'series', 'episode']);
export type DirectorPreferenceScope = z.infer<typeof DirectorPreferenceScopeSchema>;
const InactivePreferenceStateSchema = z.enum(['stopped', 'withdrawn']);
const inactivePreferences = z.partialRecord(DirectorPreferenceFamilySchema, InactivePreferenceStateSchema);
export const DirectorSavedPreferencesSchema = z.strictObject({
  personal: DirectorPreferencePatchSchema.optional(), series: DirectorPreferencePatchSchema.optional(), episode: DirectorPreferencePatchSchema.optional(),
  // Missing activity metadata is the original explicitly approved state.
  inactive: z.partialRecord(DirectorPreferenceScopeSchema, inactivePreferences).optional(),
}).superRefine((saved, context) => {
  for (const scope of DirectorPreferenceScopeSchema.options) {
    for (const family of DirectorPreferenceFamilySchema.options) {
      if (saved.inactive?.[scope]?.[family] && !saved[scope]?.[family])
        context.addIssue({ code: 'custom', path: ['inactive', scope, family], message: 'An inactive state needs its retained preference.' });
    }
  }
});
export type DirectorSavedPreferences = z.infer<typeof DirectorSavedPreferencesSchema>;
export const DirectorPreferenceBackupSchema = z.strictObject({
  format: z.literal('director-preference'), version: z.literal(1), projectId: z.uuid(),
  scope: DirectorPreferenceScopeSchema, family: DirectorPreferenceFamilySchema,
  values: DirectorPreferencePatchSchema, state: z.enum(['active', 'stopped', 'withdrawn']),
}).refine(row => row.values[row.family] !== undefined &&
  Object.values(row.values).filter(value => value !== undefined).length === 1, 'A backup contains exactly one family.');
export type DirectorPreferenceBackup = z.infer<typeof DirectorPreferenceBackupSchema>;
const preferenceTarget = { scope: DirectorPreferenceScopeSchema, family: DirectorPreferenceFamilySchema };
export const DirectorPreferenceEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('correct'), ...preferenceTarget, values: DirectorPreferencePatchSchema }),
  z.strictObject({ kind: z.literal('stop'), ...preferenceTarget }),
  z.strictObject({ kind: z.literal('resume'), ...preferenceTarget }),
  z.strictObject({ kind: z.literal('withdraw'), ...preferenceTarget }),
  z.strictObject({ kind: z.literal('recognize'), ...preferenceTarget }),
  z.strictObject({ kind: z.literal('delete'), ...preferenceTarget }),
  z.strictObject({ kind: z.literal('narrow'), ...preferenceTarget, to: DirectorPreferenceScopeSchema }),
  z.strictObject({ kind: z.literal('restore'), ...preferenceTarget, backup: DirectorPreferenceBackupSchema }),
]);
export type DirectorPreferenceEdit = z.infer<typeof DirectorPreferenceEditSchema>;
export const ScopedDirectorPreferencesSchema = z.strictObject({
  baseStyle: z.enum(['selected', 'inherit']).optional(),
  current: DirectorPreferencePatchSchema.optional(),
  shots: z.array(z.strictObject({ block: z.int().positive(), values: DirectorPreferencePatchSchema })).max(96)
    .refine(rows => new Set(rows.map(row => row.block)).size === rows.length, 'Each block may have one preference patch.').optional(),
  episode: DirectorPreferencePatchSchema.optional(),
  ignore: z.array(z.strictObject({ block: z.int().positive(), families: z.array(DirectorPreferenceFamilySchema).max(6) })).max(96)
    .refine(rows => new Set(rows.map(row => row.block)).size === rows.length, 'Each block may have one temporary ignore list.').optional(),
});
export const DirectorPreferenceReceiptSchema = z.strictObject({
  block: z.int().positive(), mode: DirectorCameraModeSchema,
  source: z.record(DirectorPreferenceFamilySchema, z.enum(['current', 'shot', 'episode', 'series', 'personal', 'system'])),
  ignored: z.array(DirectorPreferenceFamilySchema).max(6),
});
export const ScriptDirectionSchema = z.strictObject({
  styleId: DirectorStyleId,
  alternateStyleId: DirectorStyleId.optional(),
  keepTake: z.boolean().optional(),
  intent: DirectorIntentSchema.optional(),
  beats: z.array(DirectorBeatSchema).max(96).optional(),
  cameraChoices: cameraChoices.optional(),
  preferences: ScopedDirectorPreferencesSchema.optional(),
});
export type ScriptDirection = z.infer<typeof ScriptDirectionSchema>;
export const ShotDirectionSchema = z.strictObject({
  style: DirectorStyleSchema, sourceKey: z.string().min(1).max(128),
  beats: z.array(DirectorBeatSchema).max(96).optional(),
  intent: DirectorIntentSchema.optional(),
  cameraDecision: z.strictObject({ mode: DirectorCameraModeSchema,
    source: z.enum(['current', 'shot', 'episode', 'style', 'series', 'personal', 'system']), generated: z.boolean() }).optional(),
  preferenceReceipt: DirectorPreferenceReceiptSchema.optional(),
  continuityWarnings: z.array(z.string().max(240)).max(16).optional(),
});
