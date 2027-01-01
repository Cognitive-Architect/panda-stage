import { z } from 'zod';
import { DesktopScriptInputSchema } from './structured-script-input';
import { GenesisAdaptationUpdateRequestSchema, GenesisSceneOverridesSchema } from './genesis-script-api';

const maxShots = 128;
const key = z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u);
const note = z.string().trim().min(1).max(2000);
const reference = z.discriminatedUnion('kind', [
  z.strictObject({ key, kind: z.literal('character'), id: z.uuid() }),
  z.strictObject({ key, kind: z.literal('asset'), id: z.uuid(), sha256: z.hash('sha256') }),
  z.strictObject({ key, kind: z.literal('assembly'), id: z.uuid(), characterId: z.uuid() }),
  z.strictObject({ key, kind: z.enum(['appearance', 'dialogue']), id: z.uuid(), shotId: z.uuid() }),
  z.strictObject({ key, kind: z.literal('occurrence'), id: z.uuid(), sequenceId: z.uuid(), shotId: z.uuid() }),
]);
const requirement = z.strictObject({ key, kind: z.enum(['background', 'composition', 'occlusion', 'camera', 'pose',
  'action', 'expression', 'mouth', 'keyframe', 'subtitle', 'effect', 'style', 'lock', 'exception',
  'speech', 'thought', 'voiceover', 'voice', 'timing', 'pause', 'reaction', 'sound', 'music', 'mix']),
detail: note, required: z.boolean() });
const distinct = (rows: readonly { key: string }[]) => new Set(rows.map(row => row.key)).size === rows.length;

/** V2 uses the existing Genesis script input for planning and guarded local source updates; no external order. */
export const EpisodeCompileMixedSheetSchema = z.strictObject({
  version: z.literal(2),
  source: z.strictObject({ key, version: note }),
  operation: z.enum(['create', 'update']),
  productionMode: z.enum(['draft', 'strict']),
  authorizationRefs: z.array(note).max(128),
  deliveryChecks: z.array(note).max(32),
  update: GenesisAdaptationUpdateRequestSchema.optional(),
  shotOrder: z.array(key).min(2).max(maxShots).optional(),
  moveOccurrence: z.strictObject({
    shotKey: key, referenceKey: key, expectedOrder: z.array(z.uuid()).min(1).max(2048),
    beforeOccurrenceId: z.uuid().nullable(),
  }).optional(),
  expectedSourceOperationId: z.uuid().nullable().optional(),
  shots: z.array(z.strictObject({
    key, fidelity: z.enum(['script-cast', 'storyboard-dialogue', 'director', 'structured']),
    script: DesktopScriptInputSchema,
    // Native Genesis explicit slot bindings for this one input block.
    scene: GenesisSceneOverridesSchema.valueType.optional(),
    targetShotId: z.uuid().nullable().optional(),
    references: z.array(reference).max(128).refine(distinct, 'Duplicate reference key.').optional(),
    requirements: z.array(requirement).max(128).refine(distinct, 'Duplicate requirement key.').optional(),
  })).min(1).max(maxShots).refine(distinct, 'Duplicate shot key.'),
  previewShotKey: key.optional(),
}).superRefine((sheet, ctx) => {
  if (sheet.operation === 'update' && (!sheet.update || sheet.expectedSourceOperationId === undefined))
    ctx.addIssue({ code: 'custom', path: ['update'], message: 'Update requires exact saved source identity and operation version.' });
  if (sheet.operation === 'create' && (sheet.update || sheet.expectedSourceOperationId !== undefined ||
      sheet.shots.some(row => row.targetShotId)))
    ctx.addIssue({ code: 'custom', path: ['operation'], message: 'Create cannot target existing shots or a saved source.' });
  if (sheet.operation === 'update') sheet.shots.forEach((row, index) => {
    if (row.targetShotId === undefined)
      ctx.addIssue({ code: 'custom', path: ['shots', index, 'targetShotId'], message: 'Choose exact saved Shot ID or null for new.' });
  });
  if (sheet.shotOrder) {
    const keys = new Set(sheet.shots.map(row => row.key));
    if (sheet.operation !== 'update' || new Set(sheet.shotOrder).size !== sheet.shotOrder.length ||
        sheet.shotOrder.some(key => !keys.has(key)))
      ctx.addIssue({ code: 'custom', path: ['shotOrder'], message: 'Order uses distinct keys from this update.' });
  }
  if (sheet.moveOccurrence) {
    const move = sheet.moveOccurrence;
    const shot = sheet.shots.find(row => row.key === move.shotKey);
    const ref = shot?.references?.find(row => row.key === move.referenceKey);
    if (sheet.operation !== 'update' || ref?.kind !== 'occurrence' || ref.shotId !== shot?.targetShotId)
      ctx.addIssue({ code: 'custom', path: ['moveOccurrence'], message: 'Move requires an exact editorial occurrence of the submitted shot.' });
  }
  if (sheet.shots.reduce((length, row) => length + row.script.length + 5, 0) > 96_000)
    ctx.addIssue({ code: 'custom', path: ['shots'], message: 'Combined script exceeds 96,000-character limit.' });
  if (sheet.previewShotKey && !sheet.shots.some(row => row.key === sheet.previewShotKey))
    ctx.addIssue({ code: 'custom', path: ['previewShotKey'], message: 'Unknown shot key.' });
});
export type EpisodeCompileMixedSheet = z.infer<typeof EpisodeCompileMixedSheetSchema>;
